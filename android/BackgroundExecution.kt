package dev.wefter.bridge

import android.content.Context
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/** Does the work of one try: a request, a plugin call or a task. */
class BackgroundExecution(private val context: Context, private val claimed: BackgroundPendingRun) {
    private val job = claimed.job
    private val timeoutMs = job.getLong("timeoutMs")
    private val http = BackgroundHttp(BackgroundJobs.isDebug(context))
    @Volatile private var stopped = false
    @Volatile private var script: BackgroundScript? = null
    /** Released when the plugin call that is waited for ends. */
    @Volatile private var waiting: CountDownLatch? = null

    /** Stops the work; [execute] then returns `null`. */
    fun stop() {
        stopped = true
        http.stop()
        script?.stop()
        waiting?.countDown()
    }

    /** Works on the calling thread until the try has ended. Returns `null` when it was stopped. */
    fun execute(): BackgroundOutcome? {
        val action = job.getJSONObject("action")
        val outcome =
                when (action.getString("type")) {
                    "request" -> request(action)
                    "plugin" ->
                            call(action.getString("plugin"), action.getString("method"), action.getJSONObject("payload"))
                                    .fold({ BackgroundOutcome(true, result = it) }, ::failureOf)
                    else -> BackgroundScript(context, claimed).also { script = it }.run { if (stopped) null else run() }
                }
        return if (stopped) null else outcome
    }

    private fun request(action: JSONObject): BackgroundOutcome {
        val headers = LinkedHashMap<String, String>()
        val secrets = HashSet<String>()
        val wanted = action.getJSONObject("headers")
        for (name in wanted.keys()) {
            val secret = wanted.optJSONObject(name)
            if (secret == null) {
                headers[name] = wanted.getString(name)
                continue
            }
            val key = secret.getString("secret")
            val value = call("secure-storage", "get", JSONObject().put("key", key)).getOrNull() as? JSONObject
            if (value == null || value.isNull("value")) {
                return BackgroundOutcome.failure("SECRET_UNAVAILABLE", "SecureStorage has no \"$key\" for the header \"$name\".")
            }
            headers[name] = secret.optString("prefix") + value.getString("value")
            secrets.add(name.lowercase())
        }
        if (headers.keys.none { it.equals("Idempotency-Key", ignoreCase = true) }) {
            headers["Idempotency-Key"] = claimed.runId
        }

        // The read timeout only limits silence, so a slow answer is ended here.
        val timer = java.util.Timer(true)
        var late = false
        timer.schedule(
                object : java.util.TimerTask() {
                    override fun run() {
                        late = true
                        http.stop()
                    }
                },
                timeoutMs
        )
        val response =
                try {
                    val body = if (action.isNull("body")) null else action.getString("body").toByteArray()
                    http.send(action.getString("url"), action.getString("method"), headers, body, timeoutMs, private = secrets)
                } catch (e: BackgroundAddressException) {
                    return BackgroundOutcome.failure("REQUEST_FAILED", e.message.orEmpty(), retry = false)
                } catch (e: java.net.SocketTimeoutException) {
                    return BackgroundOutcome.failure("TIMEOUT", "The server took too long to answer.")
                } catch (e: IOException) {
                    if (late) return BackgroundOutcome.failure("TIMEOUT", "The server took too long to answer.")
                    return BackgroundOutcome.failure("NETWORK_ERROR", e.message ?: "The server could not be reached.")
                } finally {
                    timer.cancel()
                }

        if (response.status !in 200..299) {
            return BackgroundOutcome.failure(
                    "HTTP_ERROR",
                    "The server answered ${response.status}.",
                    BackgroundHttp.isTemporary(response.status),
                    response.status,
                    BackgroundHttp.retryAfterMs(response.headers["retry-after"])
            )
        }
        if (!action.isNull("saveTo")) {
            val saved =
                    call(
                            "storage",
                            "set",
                            JSONObject().put("key", action.getString("saveTo")).put("value", String(response.body))
                    )
            saved.exceptionOrNull()?.let {
                return BackgroundOutcome.failure("SAVE_FAILED", it.message.orEmpty(), status = response.status)
            }
        }
        return BackgroundOutcome(true, status = response.status)
    }

    /** Calls a plugin and waits for its answer. */
    private fun call(plugin: String, method: String, payload: JSONObject): Result<Any> {
        val latch = CountDownLatch(1)
        waiting = latch
        if (stopped) latch.countDown()
        var result: Result<Any>? = null
        BackgroundBridge.call(context, plugin, method, payload) {
            result = it
            latch.countDown()
        }
        latch.await(timeoutMs, TimeUnit.MILLISECONDS)
        return result ?: Result.failure(WefterError("TIMEOUT", "$plugin.$method took too long."))
    }

    companion object {
        /** A plugin's error as an outcome. */
        fun failureOf(error: Throwable): BackgroundOutcome {
            val code = (error as? WefterError)?.code ?: "PLUGIN_THREW"
            return BackgroundOutcome.failure(code, error.message.orEmpty(), retry = code != "NOT_AVAILABLE_IN_BACKGROUND")
        }
    }
}
