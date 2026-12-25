package dev.wefter.bridge

import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/** How one try of a run ended. */
class BackgroundOutcome(
        val ok: Boolean,
        /** Whether a failed try may be repeated. */
        val retry: Boolean = false,
        val status: Int? = null,
        val result: Any? = null,
        val code: String = "",
        val message: String = "",
        /** The shortest wait a server asked for. */
        val retryAfterMs: Long = 0
) {
    companion object {
        fun failure(code: String, message: String, retry: Boolean = true, status: Int? = null, retryAfterMs: Long = 0) =
                BackgroundOutcome(false, retry, status, null, code, message, retryAfterMs)
    }
}

/** A run that waits for its time, its needs or a retry. */
class BackgroundPendingRun(val run: JSONObject, val job: JSONObject, val isWorking: Boolean = false) {
    val runId: String = run.getString("runId")
    val jobId: String = run.getString("jobId")
    val trigger: String = run.getString("trigger")
    val attempt: Int = run.getInt("attempt")
    val notBefore: Long = run.getLong("notBefore")
}

/** Thrown when a job can't take another run. */
class BackgroundQueueFullException(message: String) : Exception(message)

/**
 * The jobs, their waiting runs and the last results, in one file. The rules here are the same as in
 * `BackgroundStore.swift`; change both together.
 *
 * A repeating job always has one waiting `schedule` run, and finishing it adds the next. A one-time job has one
 * `enqueue` run and is removed when that ends. An event adds a run to each job that waits for it. A run stays in
 * the file until its last try has ended, so one that was cut off is found again. Thread-safe.
 */
class BackgroundStore(private val file: File, private val now: () -> Long = System::currentTimeMillis) {
    /** Jobs by id: `{ job, lastRun? }`. */
    private val jobs = LinkedHashMap<String, JSONObject>()
    private val queue = ArrayList<JSONObject>()
    private var history = ArrayList<JSONObject>()
    /** The runs that are working now, by job. Only in memory: nothing works after a restart. */
    private val running = HashMap<String, String>()

    init {
        load()
    }

    /** Adds or changes a job. Returns `false` when the same job is already there and nothing changed. */
    @Synchronized
    fun save(job: JSONObject): Boolean {
        val id = job.getString("id")
        val kind = job.getString("kind")
        val existing = jobs[id]
        if (existing != null && existing.getJSONObject("job").toString() == job.toString()) return false

        val entry = JSONObject().put("job", job)
        existing?.optJSONObject("lastRun")?.let { entry.put("lastRun", it) }
        jobs[id] = entry

        // A changed repeating job keeps its place, unless its new interval is shorter.
        val planned = queue.firstOrNull { it.getString("jobId") == id && it.getString("trigger") == SCHEDULE }
        queue.removeAll {
            it.getString("jobId") == id && it.getString("trigger") in setOf(SCHEDULE, ENQUEUE) && !isRunning(it)
        }
        when (kind) {
            "every" ->
                    if (planned == null || !isRunning(planned)) {
                        val soonest = now() + job.getLong("everyMs")
                        add(id, SCHEDULE, null, planned?.getLong("notBefore")?.coerceAtMost(soonest) ?: now())
                    }
            "once" -> add(id, ENQUEUE, null, now() + job.getLong("delayMs"))
        }
        write()
        return true
    }

    /** Adds a run of one job. Returns `null` when there is no such job. */
    @Synchronized
    fun run(id: String, data: Any?): String? {
        if (id !in jobs) return null
        if (waiting(id) >= MAX_WAITING) throw BackgroundQueueFullException("\"$id\" already has $MAX_WAITING runs waiting.")
        val runId = add(id, MANUAL, data, now())
        write()
        return runId
    }

    /**
     * Adds a run to every job that waits for [event]. A [system] event that comes again before its last run has
     * started doesn't add another, and neither does any event for a job with too many runs waiting.
     */
    @Synchronized
    fun trigger(event: String, data: Any?, system: Boolean = false): List<String> {
        val started = ArrayList<String>()
        for ((id, entry) in jobs) {
            val job = entry.getJSONObject("job")
            if (job.getString("kind") != "event" || job.getString("event") != event) continue
            val waits = system && queue.any {
                it.getString("jobId") == id && it.getString("trigger") == event && !isRunning(it)
            }
            if (waits || waiting(id) >= MAX_WAITING) continue
            add(id, event, data, now())
            started.add(id)
        }
        if (started.isNotEmpty()) write()
        return started
    }

    /** Removes a job and its waiting runs. */
    @Synchronized
    fun cancel(id: String): Boolean {
        if (jobs.remove(id) == null) return false
        queue.removeAll { it.getString("jobId") == id }
        write()
        return true
    }

    /** Removes every job, and returns their ids. */
    @Synchronized
    fun cancelAll(): List<String> {
        val ids = jobs.keys.toList()
        jobs.clear()
        queue.clear()
        write()
        return ids
    }

    /** Every run that hasn't ended, oldest first. */
    @Synchronized
    fun pending(jobId: String? = null): List<BackgroundPendingRun> =
            queue.filter { jobId == null || it.getString("jobId") == jobId }
                    .mapNotNull { run -> jobs[run.getString("jobId")]?.let { copyOf(run, it) } }

    @Synchronized
    fun isJobRunning(jobId: String): Boolean = jobId in running

    /**
     * Takes the next run of a job that is due and marks it as working, or returns `null` when there is none or
     * the job is working already: a job never overlaps itself. [called] names a run (its id and try) the system
     * says is due, which counts more than the clock: the user may have turned it back.
     */
    @Synchronized
    fun begin(jobId: String, called: Pair<String, Int>? = null): BackgroundPendingRun? {
        if (jobId in running) return null
        val entry = jobs[jobId] ?: return null
        while (true) {
            val run =
                    queue.filter { it.getString("jobId") == jobId }
                            .filter {
                                it.getLong("notBefore") <= now() ||
                                        called == Pair(it.getString("runId"), it.getInt("attempt"))
                            }
                            .minByOrNull { it.getLong("notBefore") }
                            ?: return null
            running[jobId] = run.getString("runId")
            // Counts tries that never ended, because the app was stopped or crashed while working.
            val starts = run.optInt("starts") + 1
            run.put("starts", starts).put("startedAt", now())
            if (starts <= MAX_CUT_OFF) {
                write()
                return copyOf(run, entry)
            }
            finish(
                    copyOf(run, entry),
                    BackgroundOutcome.failure("INTERRUPTED", "The run was cut off $MAX_CUT_OFF times.", retry = false)
            )
            if (jobId !in jobs) return null
        }
    }

    /** Puts a run back that the system stopped before it could end. It doesn't count as a try. */
    @Synchronized
    fun interrupted(claimed: BackgroundPendingRun) {
        if (running[claimed.jobId] == claimed.runId) running.remove(claimed.jobId)
        val run = queue.firstOrNull { it.getString("runId") == claimed.runId } ?: return
        run.put("starts", (run.optInt("starts") - 1).coerceAtLeast(0))
        write()
    }

    /** Records how a try ended and plans what comes next. Returns the history entry. */
    @Synchronized
    fun finish(claimed: BackgroundPendingRun, outcome: BackgroundOutcome): JSONObject {
        val id = claimed.jobId
        if (running[id] == claimed.runId) running.remove(id)
        val run = queue.firstOrNull { it.getString("runId") == claimed.runId }
        val entry = jobs[id]
        val job = entry?.getJSONObject("job") ?: claimed.job
        val willRetry = !outcome.ok && outcome.retry && run != null && claimed.attempt < job.getInt("attempts")

        val startedAt = (run ?: claimed.run).optLong("startedAt", now())
        val record =
                JSONObject()
                        .put("runId", claimed.runId)
                        .put("jobId", id)
                        .put("trigger", claimed.trigger)
                        .put("attempt", claimed.attempt)
                        .put("ok", outcome.ok)
                        .put("willRetry", willRetry)
                        .put("startedAt", startedAt)
                        .put("finishedAt", now())
        outcome.status?.let { record.put("status", it) }
        if (outcome.ok) {
            val result = outcome.result
            if (result != null && result != JSONObject.NULL && JSONObject.wrap(result).toString().length <= MAX_RESULT) {
                record.put("result", result)
            }
        } else {
            record.put("error", JSONObject().put("code", outcome.code).put("message", outcome.message.take(1000)))
        }
        history.add(record)
        if (history.size > MAX_HISTORY) history = ArrayList(history.takeLast(MAX_HISTORY))
        entry?.put("lastRun", record)

        if (run != null && willRetry) {
            run.put("attempt", claimed.attempt + 1)
                    .put("starts", 0)
                    .put("notBefore", now() + retryDelay(job, claimed.attempt, outcome.retryAfterMs))
        } else if (run != null) {
            queue.remove(run)
            if (claimed.trigger == SCHEDULE && job.getString("kind") == "every") {
                add(id, SCHEDULE, null, startedAt + job.getLong("everyMs"))
            } else if (job.getString("kind") == "once" && queue.none { it.getString("jobId") == id }) {
                jobs.remove(id)
            }
        }
        write()
        return record
    }

    /** Every job, as `Background.list()` gives it. */
    @Synchronized
    fun list(): JSONArray {
        val list = JSONArray()
        for ((id, entry) in jobs) {
            val job = entry.getJSONObject("job")
            val runs = queue.filter { it.getString("jobId") == id }
            val item =
                    JSONObject()
                            .put("id", id)
                            .put("kind", job.getString("kind"))
                            .put("state", if (id in running) "running" else "waiting")
                            .put("pendingRuns", runs.count { !isRunning(it) })
            if (job.getString("kind") == "every") item.put("every", job.getLong("everyMs"))
            if (job.getString("kind") == "event") item.put("event", job.getString("event"))
            runs.filter { !isRunning(it) }.minOfOrNull { it.getLong("notBefore") }?.let { item.put("nextRunAt", it) }
            entry.optJSONObject("lastRun")?.let { item.put("lastRun", it) }
            list.put(item)
        }
        return list
    }

    /** The last runs, newest first. */
    @Synchronized
    fun history(jobId: String?): JSONArray =
            JSONArray(history.filter { jobId == null || it.getString("jobId") == jobId }.reversed())

    private fun isRunning(run: JSONObject) = running[run.getString("jobId")] == run.getString("runId")

    private fun waiting(id: String) = queue.count { it.getString("jobId") == id }

    private fun add(jobId: String, trigger: String, event: Any?, notBefore: Long): String {
        val runId = UUID.randomUUID().toString()
        queue.add(
                JSONObject()
                        .put("runId", runId)
                        .put("jobId", jobId)
                        .put("trigger", trigger)
                        .put("event", event ?: JSONObject.NULL)
                        .put("notBefore", notBefore)
                        .put("attempt", 1)
        )
        return runId
    }

    private fun copyOf(run: JSONObject, entry: JSONObject) =
            BackgroundPendingRun(
                    JSONObject(run.toString()),
                    JSONObject(entry.getJSONObject("job").toString()),
                    isRunning(run)
            )

    private fun retryDelay(job: JSONObject, attempt: Int, retryAfterMs: Long): Long {
        val base = job.getLong("backoffMs")
        val delay = if (job.getString("backoff") == "fixed") base else base shl (attempt - 1).coerceAtMost(20)
        return maxOf(delay, retryAfterMs).coerceAtMost(MAX_RETRY_DELAY_MS)
    }

    private fun load() {
        if (!file.exists()) return
        try {
            val saved = JSONObject(file.readText())
            saved.getJSONArray("jobs").objects().forEach { jobs[it.getJSONObject("job").getString("id")] = it }
            queue.addAll(saved.getJSONArray("queue").objects())
            history.addAll(saved.getJSONArray("history").objects())
        } catch (e: Exception) {
            // Kept for a look; the app saves its jobs again at the next start.
            jobs.clear()
            queue.clear()
            history.clear()
            file.renameTo(File(file.path + ".broken"))
        }
    }

    /** Writes a new file and swaps it in, so a crash leaves the old or the new one, never half of one. */
    private fun write() {
        val state =
                JSONObject()
                        .put("version", 1)
                        .put("jobs", JSONArray(jobs.values))
                        .put("queue", JSONArray(queue))
                        .put("history", JSONArray(history))
        val next = File(file.path + ".new")
        FileOutputStream(next).use {
            it.write(state.toString().toByteArray())
            it.fd.sync()
        }
        if (!next.renameTo(file)) throw java.io.IOException("Could not save the background jobs.")
    }

    private fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }

    companion object {
        const val SCHEDULE = "schedule"
        const val ENQUEUE = "enqueue"
        const val MANUAL = "manual"
        const val MAX_WAITING = 50
        private const val MAX_HISTORY = 100
        private const val MAX_RESULT = 4096
        private const val MAX_CUT_OFF = 10
        private const val MAX_RETRY_DELAY_MS = 5 * 3_600_000L
    }
}
