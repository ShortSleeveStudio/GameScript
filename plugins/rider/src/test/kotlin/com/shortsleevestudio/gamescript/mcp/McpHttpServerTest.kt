package com.shortsleevestudio.gamescript.mcp

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.io.File
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class McpHttpServerTest {
    private val token = "test-token-123"
    private val calls = mutableListOf<Pair<String, JsonObject>>()
    private lateinit var server: McpHttpServer
    private val client = HttpClient.newHttpClient()

    private val manifest = McpManifest.parse(
        """
        {"instructions": "GameScript is a dialogue editor.",
         "tools": [
           {"name": "list_conversations", "description": "List", "inputSchema": {"type": "object"}, "annotations": {"readOnlyHint": true}},
           {"name": "delete_actor", "description": "Delete", "inputSchema": {"type": "object", "required": ["actorId", "confirmed"]}, "annotations": {"destructiveHint": true}}
         ]}
        """.trimIndent()
    )

    @BeforeEach
    fun start() {
        val port = ServerSocket(0, 0, InetAddress.getLoopbackAddress()).use { it.localPort }
        server = McpHttpServer(port, token, "9.9.9", "Demo Game", manifest) { name, args ->
            calls += name to args
            if (name == "list_conversations") McpOutcome.success(JsonParser.parseString("""{"conversations":[{"id":1,"name":"Intro"}]}"""))
            else McpOutcome.failure("Actor 999 not found")
        }
        server.start()
    }

    @AfterEach
    fun stop() = server.stop()

    private fun post(body: String, headers: Map<String, String> = mapOf("Authorization" to "Bearer $token"), path: String = "/mcp"): HttpResponse<String> {
        val request = HttpRequest.newBuilder(URI("http://127.0.0.1:${server.port}$path"))
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .apply { headers.forEach { (k, v) -> header(k, v) } }
            .POST(HttpRequest.BodyPublishers.ofString(body))
            .build()
        return client.send(request, HttpResponse.BodyHandlers.ofString())
    }

    private fun rpc(method: String, params: String = "{}", id: Int = 1): JsonObject {
        val response = post("""{"jsonrpc":"2.0","id":$id,"method":"$method","params":$params}""")
        assertEquals(200, response.statusCode(), response.body())
        return JsonParser.parseString(response.body()).asJsonObject
    }

    @Test
    fun `initializes, lists tools and calls them`() {
        val init = rpc("initialize", """{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}""")
            .getAsJsonObject("result")
        assertEquals("2025-06-18", init.get("protocolVersion").asString)
        assertEquals("gamescript", init.getAsJsonObject("serverInfo").get("name").asString)
        assertTrue(init.get("instructions").asString.contains("Rider project \"Demo Game\""))

        val unknownVersion = rpc("initialize", """{"protocolVersion":"1999-01-01"}""").getAsJsonObject("result")
        assertEquals(McpHttpServer.SUPPORTED_PROTOCOL_VERSIONS.first(), unknownVersion.get("protocolVersion").asString)

        val tools = rpc("tools/list").getAsJsonObject("result").getAsJsonArray("tools")
        assertEquals(listOf("list_conversations", "delete_actor"), tools.map { it.asJsonObject.get("name").asString })

        val ok = rpc("tools/call", """{"name":"list_conversations","arguments":{"includeDeleted":true}}""").getAsJsonObject("result")
        assertFalse(ok.has("isError"))
        assertEquals("Intro", ok.getAsJsonObject("structuredContent").getAsJsonArray("conversations")[0].asJsonObject.get("name").asString)
        assertEquals("list_conversations" to JsonParser.parseString("""{"includeDeleted":true}"""), calls.last())

        val failed = rpc("tools/call", """{"name":"delete_actor","arguments":{"actorId":999}}""").getAsJsonObject("result")
        assertTrue(failed.get("isError").asBoolean)
        assertEquals("Actor 999 not found", failed.getAsJsonArray("content")[0].asJsonObject.get("text").asString)

        val unknown = rpc("tools/call", """{"name":"drop_database","arguments":{}}""").getAsJsonObject("result")
        assertTrue(unknown.get("isError").asBoolean)
        assertEquals(2, calls.size, "unknown tools never reach the webview")

        assertEquals(-32601, rpc("resources/list").getAsJsonObject("error").get("code").asInt)
        assertEquals(JsonObject(), rpc("ping").getAsJsonObject("result"))
    }

    @Test
    fun `accepts notifications and batches, rejects bad requests`() {
        assertEquals(202, post("""{"jsonrpc":"2.0","method":"notifications/initialized"}""").statusCode())
        val batch = post("""[{"jsonrpc":"2.0","id":1,"method":"ping"},{"jsonrpc":"2.0","method":"notifications/initialized"}]""")
        assertEquals(1, JsonParser.parseString(batch.body()).asJsonArray.size())
        assertEquals(400, post("{not json").statusCode())
        // Only responses (to requests this server never sends): accepted
        assertEquals(202, post("""{"jsonrpc":"2.0","id":7,"result":{}}""").statusCode())

        val get = client.send(
            HttpRequest.newBuilder(URI(server.url)).header("Authorization", "Bearer $token").GET().build(),
            HttpResponse.BodyHandlers.ofString()
        )
        assertEquals(405, get.statusCode())
    }

    @Test
    fun `refuses missing tokens, browsers, other hosts and other paths`() {
        val body = """{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}"""
        assertEquals(401, post(body, headers = emptyMap()).statusCode())
        assertEquals(401, post(body, headers = mapOf("Authorization" to "Bearer wrong")).statusCode())
        assertEquals(403, post(body, headers = mapOf("Authorization" to "Bearer $token", "Origin" to "https://evil.example")).statusCode())
        assertEquals(404, post(body, path = "/other").statusCode())

        // The JDK client will not send a custom Host header: write the request by hand
        Socket(InetAddress.getLoopbackAddress(), server.port).use { socket ->
            val request = "POST /mcp HTTP/1.1\r\nHost: evil.example:${server.port}\r\nAuthorization: Bearer $token\r\n" +
                "Content-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n$body"
            socket.getOutputStream().write(request.toByteArray())
            val status = socket.getInputStream().bufferedReader().readLine()
            assertTrue(status.contains(" 403 "), status)
        }
    }

    @Test
    fun `listens on loopback only`() {
        val external = NetworkInterface.getNetworkInterfaces().toList()
            .filter { it.isUp && !it.isLoopback }
            .flatMap { it.inetAddresses.toList() }
            .firstOrNull { it is java.net.Inet4Address }
        assumeTrue(external != null, "no non-loopback IPv4 address")
        val reached = runCatching { Socket(external, server.port).close() }.isSuccess
        assertFalse(reached, "reachable from $external")
    }

    @Test
    fun `bundles the tool definitions from the shared package`() {
        val bundled = McpManifest.load()
        assertTrue("list_conversations" in bundled.toolNames && "import_texts" in bundled.toolNames, bundled.toolNames.toString())
        assertTrue(bundled.instructions.startsWith("GameScript is a dialogue editor"))
    }

    /** The official MCP TypeScript client (as used by Claude Code) against this server, when Node is available. */
    @Test
    fun `works with the MCP TypeScript SDK client`() {
        val script = File("src/test/resources/mcp-sdk-client.mjs").absoluteFile
        val sdk = File("../vscode/node_modules/@modelcontextprotocol/sdk")
        assumeTrue(sdk.isDirectory, "MCP SDK not installed (pnpm install in plugins/vscode)")
        val node = runCatching { ProcessBuilder("node", "--version").start().waitFor(10, TimeUnit.SECONDS) }.getOrDefault(false)
        assumeTrue(node, "node not on PATH")

        val process = ProcessBuilder("node", script.path, server.url, token)
            .directory(File("../vscode").absoluteFile)
            .redirectErrorStream(true)
            .start()
        assertTrue(process.waitFor(60, TimeUnit.SECONDS), "client timed out")
        val output = process.inputStream.bufferedReader().readText()
        assertEquals(0, process.exitValue(), output)
        assertTrue(output.contains("SDK CLIENT OK"), output)
    }
}
