package dev.wefter.bridge

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * Runs one task of the app's background script in a web view nobody sees. The web view is only the JavaScript
 * engine: it loads an empty page, can't reach the network itself, and is new for every run. The script sends
 * JSON messages through `__wefterHost.post` (see `src/protocol.ts`) and gets answers through `__wefterReceive`.
 */
class BackgroundScript(private val context: Context, private val claimed: BackgroundPendingRun) {
    private val main = Handler(Looper.getMainLooper())
    private val finished = CountDownLatch(1)
    @Volatile private var outcome: BackgroundOutcome? = null
    private val requests = ConcurrentHashMap<Int, BackgroundHttp>()
    private val network = Executors.newCachedThreadPool()
    private val debug = BackgroundJobs.isDebug(context)
    private val timeoutMs = claimed.job.getLong("timeoutMs")
    private var deadline = 0L

    /** Used on the main thread only. */
    private var view: WebView? = null
    private var ready = false
    private val timers = HashMap<Int, Runnable>()

    /** Runs the task and waits for it. Returns `null` when [stop] ended it. */
    fun run(): BackgroundOutcome? {
        val code =
                try {
                    context.assets.open(FILE).use { String(it.readBytes()) }
                } catch (_: IOException) {
                    return BackgroundOutcome.failure("NO_BACKGROUND_SCRIPT", "The app has no background script.", retry = false)
                }
        deadline = System.currentTimeMillis() + timeoutMs
        main.post { load(code) }
        if (!finished.await(timeoutMs, TimeUnit.MILLISECONDS)) {
            // Tells the task to stop, and gives it a moment to put things in order.
            main.post { send(JSONObject().put("type", "abort")) }
            finished.await(GRACE_MS, TimeUnit.MILLISECONDS)
            end(BackgroundOutcome.failure("TIMEOUT", "The task took longer than ${timeoutMs / 1000} seconds."))
        }
        return outcome
    }

    /** Ends the run from any thread. */
    fun stop() = end(null)

    @Synchronized
    private fun end(result: BackgroundOutcome?) {
        if (finished.count == 0L) return
        outcome = result
        finished.countDown()
        requests.values.forEach { it.stop() }
        network.shutdown()
        main.post(::close)
    }

    private fun close() {
        timers.values.forEach(main::removeCallbacks)
        timers.clear()
        view?.destroy()
        view = null
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun load(code: String) {
        if (finished.count == 0L) return
        val web =
                try {
                    WebView(context)
                } catch (e: Exception) {
                    // The web view is being updated, or is missing.
                    end(BackgroundOutcome.failure("ENGINE_UNAVAILABLE", e.message ?: "The web view could not start."))
                    return
                }
        view = web
        web.settings.javaScriptEnabled = true
        web.settings.allowFileAccess = false
        web.settings.allowContentAccess = false
        web.settings.blockNetworkLoads = true
        web.addJavascriptInterface(Host(), "__wefterNative")
        web.webViewClient =
                object : WebViewClient() {
                    private var loaded = false

                    override fun onPageFinished(view: WebView, url: String?) {
                        if (loaded) return
                        loaded = true
                        val host = JSONObject().put("platform", "android").put("environment", BuildConfig.FLAVOR)
                        view.evaluateJavascript(
                                "(function(n){var h=$host;h.post=function(m){n.post(m)};" +
                                        "globalThis.__wefterHost=h;delete globalThis.__wefterNative})(__wefterNative);\n$code",
                                null
                        )
                    }

                    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                            WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), "".byteInputStream())

                    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                        end(BackgroundOutcome.failure("ENGINE_GONE", "Android ended the script's process."))
                        return true
                    }
                }
        web.loadDataWithBaseURL(ORIGIN, "<!doctype html><title></title>", "text/html", "utf-8", null)
        main.postDelayed({
            if (!ready) end(BackgroundOutcome.failure("SCRIPT_FAILED", "The background script did not start."))
        }, START_MS)
    }

    private fun send(message: JSONObject) {
        view?.evaluateJavascript("__wefterReceive(${JSONObject.quote(message.toString())})", null)
    }

    /** What the script can call. Its methods run on a thread of the web view. */
    private inner class Host {
        @JavascriptInterface
        fun post(text: String) {
            main.post { if (finished.count > 0) receive(JSONObject(text)) }
        }
    }

    private fun receive(message: JSONObject) {
        when (message.getString("type")) {
            "ready" -> start()
            "call" -> call(message)
            "fetch" -> fetch(message)
            "fetchAbort" -> requests.remove(message.getInt("id"))?.stop()
            "timer" -> {
                val id = message.getInt("id")
                val fire = Runnable {
                    timers.remove(id)
                    send(JSONObject().put("type", "timer").put("id", id))
                }
                timers[id] = fire
                main.postDelayed(fire, message.getDouble("ms").toLong())
            }
            "timerClear" -> timers.remove(message.getInt("id"))?.let(main::removeCallbacks)
            "log" -> log(message.getString("level"), message.getString("message"))
            "event" ->
                    BackgroundJobs.emit(
                            "background:event",
                            JSONObject().put("name", message.getString("name")).put("data", message.opt("data") ?: JSONObject.NULL)
                    )
            "done" -> end(BackgroundOutcome(true, result = message.opt("result")))
            "failed" ->
                    end(
                            BackgroundOutcome.failure(
                                    message.getString("code"),
                                    message.getString("message"),
                                    message.getBoolean("retry")
                            )
                    )
            "crash" ->
                    end(
                            BackgroundOutcome.failure(
                                    "SCRIPT_FAILED",
                                    "The background script failed to load: ${message.getString("message")}",
                                    retry = false
                            )
                    )
        }
    }

    private fun start() {
        ready = true
        val run = claimed.run
        val action = claimed.job.getJSONObject("action")
        val taskContext =
                JSONObject()
                        .put("runId", claimed.runId)
                        .put("jobId", claimed.jobId)
                        .put("trigger", claimed.trigger)
                        .put("attempt", claimed.attempt)
                        .put("data", action.opt("data") ?: JSONObject.NULL)
                        .put("event", run.opt("event") ?: JSONObject.NULL)
                        .put("deadline", deadline)
        send(JSONObject().put("type", "run").put("task", action.getString("task")).put("context", taskContext))
    }

    private fun call(message: JSONObject) {
        val payload = message.optJSONObject("payload") ?: JSONObject()
        BackgroundBridge.call(context, message.getString("plugin"), message.getString("method"), payload) { result ->
            val answer = JSONObject().put("type", "callResult").put("id", message.getInt("id")).put("ok", result.isSuccess)
            result.fold(
                    { answer.put("value", it) },
                    {
                        answer.put("code", (it as? WefterError)?.code ?: "PLUGIN_THREW").put("message", it.message.orEmpty())
                    }
            )
            main.post { send(answer) }
        }
    }

    private fun fetch(message: JSONObject) {
        val id = message.getInt("id")
        val http = BackgroundHttp(debug)
        requests[id] = http
        network.execute {
            val answer = JSONObject().put("type", "fetchResult").put("id", id)
            try {
                val headers = message.getJSONObject("headers")
                val response =
                        http.send(
                                message.getString("url"),
                                message.getString("method"),
                                headers.keys().asSequence().associateWith(headers::getString),
                                if (message.isNull("body")) null else Base64.decode(message.getString("body"), Base64.DEFAULT),
                                (deadline - System.currentTimeMillis()).coerceAtLeast(1),
                                message.getString("redirect")
                        )
                answer.put("ok", true)
                        .put("status", response.status)
                        .put("statusText", response.statusText)
                        .put("url", response.url)
                        .put("headers", JSONObject(response.headers))
                        .put("body", Base64.encodeToString(response.body, Base64.NO_WRAP))
            } catch (e: Exception) {
                answer.put("ok", false).put("message", e.message ?: "The request failed.")
            }
            if (requests.remove(id) != null) main.post { send(answer) }
        }
    }

    private fun log(level: String, message: String) {
        val priority =
                when (level) {
                    "error" -> Log.ERROR
                    "warn" -> Log.WARN
                    else -> Log.DEBUG
                }
        if (!debug && priority == Log.DEBUG) return
        Log.println(priority, "WefterBackground", "[${claimed.jobId}] $message")
        if (debug) {
            BackgroundJobs.emit(
                    "background:log",
                    JSONObject().put("jobId", claimed.jobId).put("level", level).put("message", message)
            )
        }
    }

    companion object {
        /** The bundled script in the app's assets. */
        const val FILE = "wefter-background.js"
        /** An address nobody can own, so the empty page counts as secure but belongs to no site. */
        private const val ORIGIN = "https://background.wefter.invalid/"
        private const val GRACE_MS = 1000L
        private const val START_MS = 15_000L

        fun exists(context: Context) = context.assets.list("")?.contains(FILE) == true
    }
}
