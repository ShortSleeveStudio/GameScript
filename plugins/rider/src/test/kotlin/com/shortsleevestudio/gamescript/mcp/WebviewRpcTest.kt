package com.shortsleevestudio.gamescript.mcp

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.junit.jupiter.api.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class WebviewRpcTest {
    /** A stand-in webview: records what it is sent (as the JSON text the bridge would post) and answers. */
    private class FakePanel(val rpc: WebviewRpc, val answer: Boolean = true) {
        val received = CopyOnWriteArrayList<String>()
        fun post(message: JsonObject) {
            received += message.toString()
            if (!answer) return
            val type = message.get("type").asString
            val reply = JsonObject().apply {
                addProperty("type", "mcp:result")
                addProperty("requestId", message.get("requestId").asString)
                addProperty("ok", true)
                add("data", if (type == "mcp:call") JsonParser.parseString("""{"done":true}""") else JsonParser.parseString("[]"))
            }
            thread { rpc.handleResult(reply) }
        }
    }

    private fun rpc(openEditor: () -> Unit = {}) =
        WebviewRpc(openEditor, panelStartTimeoutMs = 2_000, callTimeoutMs = 500, pingTimeoutMs = 200)

    @Test
    fun `passes explicit nulls in arguments through to the webview`() {
        val rpc = rpc()
        val panel = FakePanel(rpc)
        rpc.attach(panel, panel::post)
        val args = JsonParser.parseString("""{"changes":[{"textId":1,"text":null}],"notes":null}""").asJsonObject

        val outcome = rpc.call("set_text", args)

        assertTrue(outcome.ok, outcome.error)
        val call = JsonParser.parseString(panel.received.last()).asJsonObject
        assertEquals("mcp:call", call.get("type").asString)
        assertEquals(args, call.getAsJsonObject("args"))
        assertTrue(panel.received.last().contains("\"text\":null"), panel.received.last())
    }

    @Test
    fun `opens the editor when no panel is open and uses the panel that attaches`() {
        lateinit var rpc: WebviewRpc
        val opened = AtomicInteger()
        rpc = rpc(openEditor = {
            opened.incrementAndGet()
            thread {
                Thread.sleep(300)
                val panel = FakePanel(rpc)
                rpc.attach(panel, panel::post)
            }
        })
        assertTrue(rpc.call("list_conversations", JsonObject()).ok)
        assertEquals(1, opened.get())
    }

    @Test
    fun `fails clearly when the editor does not start`() {
        val outcome = rpc().call("list_conversations", JsonObject())
        assertFalse(outcome.ok)
        assertTrue(outcome.error!!.contains("did not start"), outcome.error)
    }

    @Test
    fun `keeps working when one of two panels closes`() {
        val rpc = rpc()
        val first = FakePanel(rpc)
        val second = FakePanel(rpc)
        rpc.attach(first, first::post)
        rpc.attach(second, second::post)

        rpc.detach(second)
        assertTrue(rpc.call("list_conversations", JsonObject()).ok)
        assertTrue(first.received.isNotEmpty())
    }

    @Test
    fun `sends calls to the newest panel, and falls back to an older one that answers`() {
        val rpc = rpc()
        val older = FakePanel(rpc)
        val newer = FakePanel(rpc)
        rpc.attach(older, older::post)
        rpc.attach(newer, newer::post)
        assertTrue(rpc.call("list_conversations", JsonObject()).ok)
        assertTrue(newer.received.any { it.contains("mcp:call") })
        assertFalse(older.received.any { it.contains("mcp:call") })

        val silent = FakePanel(rpc, answer = false)
        rpc.attach(silent, silent::post)
        assertTrue(rpc.call("list_conversations", JsonObject()).ok)
        assertFalse(silent.received.any { it.contains("mcp:call") })
        assertEquals(2, newer.received.count { it.contains("mcp:call") })
    }

    @Test
    fun `closing the panel handling a call fails it at once, even with another panel open`() {
        val rpc = WebviewRpc({}, callTimeoutMs = 30_000, pingTimeoutMs = 200)
        val other = FakePanel(rpc)
        rpc.attach(other, other::post)
        val sent = CountDownLatch(1)
        val busy = object {
            fun post(message: JsonObject) {
                if (message.get("type").asString == "mcp:listTools") FakePanel(rpc).post(message) else sent.countDown()
            }
        }
        rpc.attach(busy, busy::post)
        val result = AtomicReference<McpOutcome>()
        val started = System.currentTimeMillis()
        val caller = thread { result.set(rpc.call("add_nodes", JsonObject())) }
        assertTrue(sent.await(5, TimeUnit.SECONDS))
        rpc.detach(busy)
        caller.join(5_000)
        assertEquals("The GameScript panel was closed.", result.get().error)
        assertTrue(System.currentTimeMillis() - started < 5_000)
        assertEquals(0, rpc.pendingCount)
    }

    @Test
    fun `times out without leaving the request pending`() {
        val rpc = rpc()
        val answersPings = object {
            fun post(message: JsonObject) {
                if (message.get("type").asString == "mcp:listTools") FakePanel(rpc).post(message)
            }
        }
        rpc.attach(answersPings, answersPings::post)
        val outcome = rpc.call("add_nodes", JsonObject())
        assertFalse(outcome.ok)
        assertTrue(outcome.error!!.contains("may still have been applied"), outcome.error)
        assertEquals(0, rpc.pendingCount)
    }

    @Test
    fun `a stopped server's waiting call ends without leaving the request pending`() {
        val rpc = WebviewRpc({}, callTimeoutMs = 30_000, pingTimeoutMs = 200)
        val sent = CountDownLatch(1)
        val pingsOnly = object {
            fun post(message: JsonObject) {
                if (message.get("type").asString == "mcp:listTools") FakePanel(rpc).post(message) else sent.countDown()
            }
        }
        rpc.attach(pingsOnly, pingsOnly::post)
        val pool = Executors.newSingleThreadExecutor()
        val result = AtomicReference<McpOutcome>()
        pool.submit { result.set(rpc.call("add_nodes", JsonObject())) }
        assertTrue(sent.await(5, TimeUnit.SECONDS))
        pool.shutdownNow() // what McpHttpServer.stop() does to its threads
        assertTrue(pool.awaitTermination(5, TimeUnit.SECONDS))
        assertFalse(result.get().ok)
        assertEquals(0, rpc.pendingCount)
    }

    @Test
    fun `fails pending calls when the last panel closes`() {
        val rpc = WebviewRpc({}, callTimeoutMs = 30_000, pingTimeoutMs = 200)
        val sent = CountDownLatch(1)
        val pingsOnly = object {
            fun post(message: JsonObject) {
                if (message.get("type").asString == "mcp:listTools") FakePanel(rpc).post(message) else sent.countDown()
            }
        }
        rpc.attach(pingsOnly, pingsOnly::post)
        val result = AtomicReference<McpOutcome>()
        val caller = thread { result.set(rpc.call("add_nodes", JsonObject())) }
        assertTrue(sent.await(5, TimeUnit.SECONDS))
        rpc.detach(pingsOnly)
        caller.join(5_000)
        assertEquals("The GameScript panel was closed.", result.get().error)
    }
}
