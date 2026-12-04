package com.shortsleevestudio.gamescript.mcp

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.net.InetAddress
import java.net.InetSocketAddress
import java.security.MessageDigest
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

/** Result of running a tool in the GameScript webview. */
data class McpOutcome(val ok: Boolean, val data: JsonElement? = null, val error: String? = null) {
    companion object {
        fun success(data: JsonElement?) = McpOutcome(true, data = data)
        fun failure(error: String) = McpOutcome(false, error = error)
    }
}

/** The tools and instructions GameScript offers (from @gamescript/shared, bundled as /mcp/tools.json). */
class McpManifest(val instructions: String, val tools: JsonArray) {
    val toolNames: Set<String> = tools.map { it.asJsonObject.get("name").asString }.toSet()

    companion object {
        fun parse(json: String): McpManifest {
            val root = JsonParser.parseString(json).asJsonObject
            return McpManifest(root.get("instructions").asString, root.getAsJsonArray("tools"))
        }

        fun load(): McpManifest {
            val stream = McpManifest::class.java.getResourceAsStream("/mcp/tools.json")
                ?: error("GameScript MCP tool definitions (/mcp/tools.json) are missing from the plugin")
            return stream.bufferedReader(Charsets.UTF_8).use { parse(it.readText()) }
        }
    }
}

/**
 * GameScript's MCP server for Claude Code: Streamable HTTP in stateless mode with JSON
 * responses (no sessions, no server-sent events), the same protocol surface as the VS Code
 * extension's server (plugins/vscode/src/mcp/server.ts).
 *
 * Security, as in VS Code: listens on 127.0.0.1 only; requires the bearer token; refuses
 * requests with an Origin header (browsers send one, MCP clients do not) and requests whose
 * Host is not this loopback address (DNS rebinding).
 *
 * Tool calls are handed to [callTool], which runs them in the GameScript webview.
 * Plain Kotlin and JDK classes only, so it can be tested without the IDE.
 */
class McpHttpServer(
    val port: Int,
    private val token: String,
    private val version: String,
    private val project: String?,
    private val manifest: McpManifest,
    private val callTool: (name: String, args: JsonObject) -> McpOutcome,
) {
    private var http: HttpServer? = null
    private var executor: ExecutorService? = null

    val url: String get() = "http://127.0.0.1:$port$MCP_PATH"

    /** Start listening. Throws java.net.BindException when the port is taken. */
    fun start() {
        val server = HttpServer.create(InetSocketAddress(InetAddress.getLoopbackAddress(), port), 0)
        // Calls wait for the webview, which runs them one at a time; pings and lists must not queue behind them
        val pool = Executors.newCachedThreadPool { runnable ->
            Thread(runnable, "GameScript MCP").apply { isDaemon = true }
        }
        server.executor = pool
        server.createContext("/") { exchange ->
            try {
                handle(exchange)
            } catch (e: Exception) {
                runCatching { reject(exchange, 500, "Internal error") }
            } finally {
                exchange.close()
            }
        }
        server.start()
        http = server
        executor = pool
    }

    fun stop() {
        http?.stop(0)
        http = null
        executor?.shutdownNow()
        executor = null
    }

    private fun handle(exchange: HttpExchange) {
        if (exchange.requestURI.path != MCP_PATH) return reject(exchange, 404, "Not found")

        val headers = exchange.requestHeaders
        if (headers.getFirst("Origin") != null) return reject(exchange, 403, "Browser requests are not allowed")
        val host = headers.getFirst("Host") ?: ""
        if (host != "127.0.0.1:$port" && host != "localhost:$port") return reject(exchange, 403, "Unexpected Host header")

        val auth = headers.getFirst("Authorization") ?: ""
        val given = if (auth.startsWith("Bearer ")) auth.removePrefix("Bearer ").trim() else ""
        if (given.isEmpty() || !sameSecret(given, token)) return reject(exchange, 401, "Missing or invalid token")

        // Stateless: there is no server-to-client stream (GET) and no session to end (DELETE)
        if (exchange.requestMethod != "POST") {
            exchange.responseHeaders.add("Allow", "POST")
            return reject(exchange, 405, "Method not allowed")
        }
        val contentType = headers.getFirst("Content-Type") ?: ""
        if (!contentType.lowercase().startsWith("application/json")) {
            return reject(exchange, 415, "Unsupported Media Type: Content-Type must be application/json")
        }

        val body = exchange.requestBody.readBytes().toString(Charsets.UTF_8)
        val parsed = try {
            JsonParser.parseString(body)
        } catch (e: Exception) {
            return reject(exchange, 400, "Parse error: Invalid JSON", PARSE_ERROR)
        }

        val messages = if (parsed.isJsonArray) parsed.asJsonArray.toList() else listOf(parsed)
        if (messages.isEmpty() || messages.any { !it.isJsonObject }) {
            return reject(exchange, 400, "Invalid Request", INVALID_REQUEST)
        }
        val responses = messages.mapNotNull { respond(it.asJsonObject) }
        when {
            // Only notifications or responses: accepted, nothing to return
            responses.isEmpty() -> exchange.sendResponseHeaders(202, -1)
            parsed.isJsonArray -> sendJson(exchange, 200, JsonArray().apply { responses.forEach(::add) })
            else -> sendJson(exchange, 200, responses.single())
        }
    }

    /** The JSON-RPC response to one message, or null for notifications and responses. */
    private fun respond(message: JsonObject): JsonObject? {
        val id = message.get("id")
        val method = message.get("method")?.takeIf { it.isJsonPrimitive }?.asString
        if (id == null || id.isJsonNull) return null // notification (e.g. notifications/initialized)
        if (method == null) {
            // A response to a server request (this server sends none): accepted, nothing to answer
            if (message.has("result") || message.has("error")) return null
            return error(id, INVALID_REQUEST, "Invalid Request")
        }
        val params = message.get("params")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()

        return when (method) {
            "initialize" -> result(id, initializeResult(params))
            "ping" -> result(id, JsonObject())
            "tools/list" -> result(id, JsonObject().apply { add("tools", manifest.tools.deepCopy()) })
            "tools/call" -> {
                val name = params.get("name")?.takeIf { it.isJsonPrimitive }?.asString
                    ?: return error(id, INVALID_PARAMS, "Missing tool name")
                val args = params.get("arguments")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()
                result(id, toolResult(name, args))
            }
            else -> error(id, METHOD_NOT_FOUND, "Method not found: $method")
        }
    }

    private fun initializeResult(params: JsonObject): JsonObject {
        val requested = params.get("protocolVersion")?.takeIf { it.isJsonPrimitive }?.asString
        val instructions = if (project.isNullOrEmpty()) manifest.instructions
        else "${manifest.instructions} This server is the GameScript editor in the Rider project \"$project\"."
        return JsonObject().apply {
            addProperty("protocolVersion", if (requested in SUPPORTED_PROTOCOL_VERSIONS) requested else SUPPORTED_PROTOCOL_VERSIONS.first())
            add("capabilities", JsonObject().apply { add("tools", JsonObject().apply { addProperty("listChanged", false) }) })
            add("serverInfo", JsonObject().apply {
                addProperty("name", "gamescript")
                addProperty("title", "GameScript")
                addProperty("version", version)
            })
            addProperty("instructions", instructions)
        }
    }

    private fun toolResult(name: String, args: JsonObject): JsonObject {
        val outcome = if (name in manifest.toolNames) {
            try {
                callTool(name, args)
            } catch (e: Exception) {
                McpOutcome.failure(e.message ?: e.toString())
            }
        } else {
            McpOutcome.failure("Unknown tool \"$name\"")
        }
        return JsonObject().apply {
            val content = JsonArray()
            content.add(JsonObject().apply {
                addProperty("type", "text")
                addProperty("text", if (outcome.ok) PRETTY.toJson(outcome.data ?: JsonNull.INSTANCE) else outcome.error ?: "Unknown error")
            })
            add("content", content)
            if (!outcome.ok) addProperty("isError", true)
            else if (outcome.data?.isJsonObject == true) add("structuredContent", outcome.data)
        }
    }

    companion object {
        const val MCP_PATH = "/mcp"

        /** Newest first; the client's version is used when listed, otherwise the newest. */
        val SUPPORTED_PROTOCOL_VERSIONS = listOf("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")

        private const val PARSE_ERROR = -32700
        private const val INVALID_REQUEST = -32600
        private const val METHOD_NOT_FOUND = -32601
        private const val INVALID_PARAMS = -32602
        private const val SERVER_ERROR = -32000

        private val PRETTY = com.google.gson.GsonBuilder().setPrettyPrinting().serializeNulls().create()

        private fun sameSecret(a: String, b: String): Boolean =
            MessageDigest.isEqual(a.toByteArray(Charsets.UTF_8), b.toByteArray(Charsets.UTF_8))

        private fun result(id: JsonElement, result: JsonObject) = JsonObject().apply {
            addProperty("jsonrpc", "2.0")
            add("id", id)
            add("result", result)
        }

        private fun error(id: JsonElement, code: Int, message: String) = JsonObject().apply {
            addProperty("jsonrpc", "2.0")
            add("id", id)
            add("error", JsonObject().apply {
                addProperty("code", code)
                addProperty("message", message)
            })
        }

        private fun sendJson(exchange: HttpExchange, status: Int, body: JsonElement) {
            val bytes = body.toString().toByteArray(Charsets.UTF_8)
            exchange.responseHeaders.add("Content-Type", "application/json")
            exchange.sendResponseHeaders(status, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        }

        private fun reject(exchange: HttpExchange, status: Int, message: String, code: Int = SERVER_ERROR) {
            sendJson(exchange, status, error(JsonNull.INSTANCE, code, message))
        }
    }
}
