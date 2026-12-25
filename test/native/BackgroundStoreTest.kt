package dev.wefter.bridge

import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** The rules of the job store. `main.swift` checks the same ones on iOS's store. */
class BackgroundStoreTest {
    private var time = 1_000_000L
    private val file = File.createTempFile("jobs", ".json").also { it.delete() }
    private var store = open()

    private fun open() = BackgroundStore(file) { time }

    private fun job(
            id: String,
            kind: String,
            every: Long = 0,
            delay: Long = 0,
            event: String = "",
            backoff: String = "exponential",
            data: Any = JSONObject.NULL
    ) =
            JSONObject()
                    .put("id", id)
                    .put("kind", kind)
                    .put("everyMs", every)
                    .put("delayMs", delay)
                    .put("event", event)
                    .put("network", "none")
                    .put("charging", false)
                    .put("timeoutMs", 25_000)
                    .put("attempts", 3)
                    .put("backoff", backoff)
                    .put("backoffMs", 30_000)
                    .put("action", JSONObject().put("type", "task").put("task", "t").put("data", data))

    private fun begin(id: String) = checkNotNull(store.begin(id))
    private fun fail(run: BackgroundPendingRun, retry: Boolean = true, retryAfter: Long = 0) =
            store.finish(run, BackgroundOutcome.failure("X", "x", retry, retryAfterMs = retryAfter))
    private fun ok(run: BackgroundPendingRun, result: Any? = null) = store.finish(run, BackgroundOutcome(true, result = result))

    @Test
    fun repeatingJobs() {
        assertTrue(store.save(job("e", "every", every = 900_000)))
        assertFalse(store.save(job("e", "every", every = 900_000)))
        store = open()
        assertFalse("unchanged after a restart", store.save(job("e", "every", every = 900_000)))
        var run = begin("e")
        assertEquals("schedule", run.trigger)
        assertNull("never overlaps", store.begin("e"))
        time += 5000
        assertEquals(1, ok(run, JSONObject().put("n", 1)).getJSONObject("result").getInt("n"))
        assertEquals(1_900_000, store.pending().single().notBefore)
        assertNull(store.begin("e"))
        store.save(job("e", "every", every = 3_600_000))
        assertEquals("keeps its place", 1_900_000, store.pending().single().notBefore)
        store.save(job("e", "every", every = 890_000))
        assertEquals("comes sooner", 1_895_000, store.pending().single().notBefore)
        assertTrue(store.list().getJSONObject(0).getJSONObject("lastRun").getBoolean("ok"))

        time = 1_895_000
        run = begin("e")
        store.save(job("e", "every", every = 1_000_000))
        assertEquals("changed while working", 1, store.pending().size)
        ok(run)
        assertEquals(2_895_000, store.pending().single().notBefore)
    }

    @Test
    fun theSystemsClockCounts() {
        store.save(job("e", "every", every = 900_000))
        ok(begin("e"))
        val next = store.pending().single()
        time -= 500_000
        assertNull(store.begin("e"))
        assertNull("another try", store.begin("e", Pair(next.runId, 2)))
        assertEquals(next.runId, store.begin("e", Pair(next.runId, 1))?.runId)
    }

    @Test
    fun oneTimeJobsAndRetries() {
        store.save(job("o", "once", delay = 1000))
        assertNull(store.begin("o"))
        time += 1000
        val first = begin("o")
        assertTrue(fail(first).getBoolean("willRetry"))
        assertEquals(time + 30_000, store.pending("o").single().notBefore)
        assertEquals(first.runId, store.pending("o").single().runId)
        time += 30_000
        fail(begin("o").also { assertEquals(2, it.attempt) }, retryAfter = 90_000)
        assertEquals(time + 90_000, store.pending("o").single().notBefore)
        time += 90_000
        assertFalse(fail(begin("o")).getBoolean("willRetry"))
        assertEquals(0, store.list().length())
        assertEquals(3, store.history("o").length())

        store.save(job("f", "once", backoff = "fixed"))
        fail(begin("f"))
        time += 30_000
        fail(begin("f"))
        assertEquals(time + 30_000, store.pending("f").single().notBefore)
        time += 30_000
        assertFalse(fail(begin("f"), retry = false).getBoolean("willRetry"))
    }

    @Test
    fun replacedWhileWorking() {
        store.save(job("p", "once", data = 1))
        val old = begin("p")
        store.save(job("p", "once", data = 2))
        assertEquals(2, store.pending("p").size)
        assertTrue(store.pending("p").first().isWorking)
        ok(old)
        val new = begin("p")
        assertEquals(2, new.job.getJSONObject("action").getInt("data"))
        ok(new)
        assertEquals(0, store.list().length())
    }

    @Test
    fun events() {
        store.save(job("v", "event", event = "go"))
        assertEquals(listOf("v"), store.trigger("go", JSONObject().put("a", 1)))
        assertEquals(emptyList<String>(), store.trigger("no", null))
        assertEquals(emptyList<String>(), store.trigger("go", 2, system = true))
        repeat(60) { store.trigger("go", null) }
        assertEquals(50, store.pending("v").size)
        assertThrows(BackgroundQueueFullException::class.java) { store.run("v", null) }
        assertNull(store.run("none", null))
        val run = begin("v")
        assertEquals(1, run.run.getJSONObject("event").getInt("a"))
        ok(run)
        assertEquals(49, store.pending("v").size)

        val working = begin("v")
        assertTrue(store.cancel("v"))
        assertFalse(store.cancel("v"))
        assertFalse(fail(working).getBoolean("willRetry"))
        assertEquals(0, store.pending("v").size)
    }

    @Test
    fun cutOffRuns() {
        store.save(job("c", "once"))
        repeat(10) {
            assertEquals(1, begin("c").attempt)
            store = open()
        }
        assertNull(store.begin("c"))
        assertEquals("INTERRUPTED", store.history("c").getJSONObject(0).getJSONObject("error").getString("code"))
        store.save(job("i", "once"))
        repeat(15) { store.interrupted(begin("i")) }
        assertEquals(1, store.pending("i").size)
    }

    @Test
    fun limitsAndBrokenFiles() {
        store.save(job("h", "event", event = "h"))
        store.run("h", null)
        assertFalse(ok(begin("h"), "x".repeat(5000)).has("result"))
        repeat(120) {
            store.run("h", null)
            ok(begin("h"))
        }
        assertEquals(100, store.history(null).length())
        assertEquals(listOf("h"), store.cancelAll())
        file.writeText("{oops")
        store = open()
        assertEquals(0, store.list().length())
        assertTrue(File(file.path + ".broken").exists())
        assertNotNull(store.save(job("h", "once")))
    }

    @Test
    fun retryAfterHeader() {
        assertEquals(0, BackgroundHttp.retryAfterMs(null))
        assertEquals(120_000, BackgroundHttp.retryAfterMs(" 120 "))
        assertEquals(60_000, BackgroundHttp.retryAfterMs("Thu, 01 Jan 1970 00:01:00 GMT", 0))
        assertEquals(0, BackgroundHttp.retryAfterMs("soon"))
    }
}
