package com.shortsleevestudio.gamescript.mcp

import com.google.gson.JsonObject
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicLong

/**
 * Request/response channel from the MCP server to the GameScript webview of one project
 * (same protocol as the VS Code extension's plugins/vscode/src/mcp/webview-rpc.ts).
 *
 * The webview runs the tools (ui/src/lib/mcp). This sends `mcp:call` / `mcp:listTools`
 * messages and completes each with the matching `mcp:result`. Calls block the calling
 * (server) thread until answered or timed out.
 *
 * Plain Kotlin (no IntelliJ APIs), so it can be tested on its own: panels attach with a
 * function that posts a message to their webview, and [openEditor] asks the IDE to open the
 * GameScript editor (without waiting for it).
 */
class WebviewRpc(
    private val openEditor: () -> Unit,
    private val panelStartTimeoutMs: Long = 20_000L,
    private val callTimeoutMs: Long = 60_000L,
    private val pingTimeoutMs: Long = 1_000L,
) {
    private class Attached(val owner: Any, val post: (JsonObject) -> Unit)
    private class Pending(val owner: Any, val future: CompletableFuture<McpOutcome>)

    private val pending = ConcurrentHashMap<String, Pending>()
    private val nextId = AtomicLong(1)

    /** Open GameScript panels, oldest first. Calls go to the newest one that answers. */
    private val panels = CopyOnWriteArrayList<Attached>()

    /** Called by a panel once it can post to its webview. */
    fun attach(owner: Any, post: (JsonObject) -> Unit) {
        panels.add(Attached(owner, post))
    }

    /** Called when a panel closes: requests it was handling will not be answered. */
    fun detach(owner: Any) {
        panels.removeIf { it.owner === owner }
        for ((id, request) in pending) {
            if (request.owner === owner) pending.remove(id)?.future?.complete(McpOutcome.failure("The GameScript panel was closed."))
        }
    }

    /** Called by a panel when its webview answers (`mcp:result`). */
    fun handleResult(message: JsonObject) {
        val requestId = message.get("requestId")?.takeIf { it.isJsonPrimitive }?.asString ?: return
        val request = pending.remove(requestId) ?: return // timed out already
        val ok = message.get("ok")?.takeIf { it.isJsonPrimitive }?.asBoolean == true
        request.future.complete(
            if (ok) McpOutcome.success(message.get("data"))
            else McpOutcome.failure(message.get("error")?.takeIf { it.isJsonPrimitive }?.asString ?: "Unknown error")
        )
    }

    fun failAll(reason: String) {
        for (id in pending.keys.toList()) pending.remove(id)?.future?.complete(McpOutcome.failure(reason))
    }

    /** Run a tool in the webview, opening the GameScript editor first if needed. */
    fun call(tool: String, args: JsonObject): McpOutcome {
        val target = when (val found = findPanel()) {
            is Found.Panel -> found.panel
            is Found.Failed -> return found.outcome
        }
        return send(target, callTimeoutMs) { requestId ->
            message("mcp:call", requestId).apply {
                addProperty("tool", tool)
                add("args", args) // a JsonObject keeps explicit nulls ("null clears it")
            }
        }
    }

    private fun message(type: String, requestId: String) = JsonObject().apply {
        addProperty("type", type)
        addProperty("requestId", requestId)
    }

    private fun send(target: Attached, timeoutMs: Long, build: (requestId: String) -> JsonObject): McpOutcome {
        val requestId = "mcp_${nextId.getAndIncrement()}"
        val future = CompletableFuture<McpOutcome>()
        pending[requestId] = Pending(target.owner, future)
        try {
            if (panels.none { it === target }) return McpOutcome.failure("The GameScript panel was closed.")
            target.post(build(requestId))
            return future.get(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (e: TimeoutException) {
            return McpOutcome.failure(
                "GameScript did not answer in time. The change may still have been applied: read the current state before retrying."
            )
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
            return McpOutcome.failure(STOPPED)
        } catch (e: ExecutionException) {
            return McpOutcome.failure(e.cause?.message ?: e.toString())
        } finally {
            pending.remove(requestId)
        }
    }

    private sealed class Found {
        class Panel(val panel: Attached) : Found()
        class Failed(val outcome: McpOutcome) : Found()
    }

    /**
     * A panel whose webview answers, newest first. Asks the IDE to open the editor if none is
     * open (a tool call is an explicit request to work in GameScript) and waits for it to load.
     * Never blocks on the UI thread, so an open modal dialog cannot hang it.
     */
    private fun findPanel(): Found {
        fun fail(reason: String): Found = Found.Failed(McpOutcome.failure(reason))
        if (panels.isEmpty()) openEditor()
        var hadPanel = false
        val deadline = System.currentTimeMillis() + panelStartTimeoutMs
        while (System.currentTimeMillis() < deadline) {
            val candidates = panels.reversed()
            if (candidates.isEmpty()) {
                if (hadPanel) return fail("The GameScript panel was closed.")
                try {
                    Thread.sleep(200)
                } catch (e: InterruptedException) {
                    Thread.currentThread().interrupt()
                    return fail(STOPPED)
                }
                continue
            }
            hadPanel = true
            for (candidate in candidates) {
                val ping = send(candidate, pingTimeoutMs) { requestId -> message("mcp:listTools", requestId) }
                if (ping.ok) return Found.Panel(candidate)
                if (Thread.currentThread().isInterrupted) return fail(STOPPED)
            }
        }
        return fail("The GameScript editor did not start. Ask the user to open GameScript.")
    }

    /** Requests waiting for an answer (for tests). */
    internal val pendingCount: Int get() = pending.size

    private companion object {
        const val STOPPED = "The GameScript MCP server was stopped."
    }
}
