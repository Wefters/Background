package dev.wefter.bridge

import android.app.ActivityManager
import android.app.Application
import android.app.usage.UsageStatsManager
import android.content.Context
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject

/** Keeps the app's background jobs. Works with no screen too, so tasks can add and start jobs. */
class BackgroundPlugin(context: Context, dispatcher: BridgeDispatcher) : WefterPlugin(context, dispatcher) {
    private val app = context.applicationContext

    /** Adds or changes a job; its form is `JobRecord` in `src/jobs.ts`. */
    @WefterMethod
    fun save(payload: JSONObject, callback: (Result<Any>) -> Unit) = answer(callback) {
        val job = payload.getJSONObject("job")
        val id = job.getString("id")
        check(job.getJSONObject("action"))
        val changed = BackgroundJobs.store(app).save(job)
        if (changed) BackgroundJobs.schedule(app, id, changed = true)
        JSONObject().put("id", id).put("changed", changed)
    }

    /** Refuses what could never work, while the developer is looking. */
    private fun check(action: JSONObject) {
        fun need(plugin: String, method: String, why: String) {
            if (!BackgroundBridge.supports(plugin, method)) {
                throw WefterError("NOT_AVAILABLE_IN_BACKGROUND", "$why needs $plugin.$method, which this app can't call in the background.")
            }
        }
        when (action.getString("type")) {
            "task" ->
                    if (!BackgroundScript.exists(app)) {
                        throw WefterError(
                                "NO_BACKGROUND_SCRIPT",
                                "Tasks need a background script: set \"background.entry\" in wefter.config.json and sync."
                        )
                    }
            "plugin" -> need(action.getString("plugin"), action.getString("method"), "The job")
            "request" -> {
                if (action.getString("url").startsWith("http:") && !BackgroundJobs.isDebug(app)) {
                    throw WefterError("INVALID_URL", "Only https addresses can be used in a release build.")
                }
                if (!action.isNull("saveTo")) need("storage", "set", "\"saveTo\"")
                val headers = action.getJSONObject("headers")
                if (headers.keys().asSequence().any { headers.optJSONObject(it) != null }) {
                    need("secure-storage", "get", "A secret header")
                }
            }
        }
    }

    /** Runs a job now, next to its schedule. */
    @WefterMethod
    fun run(payload: JSONObject, callback: (Result<Any>) -> Unit) = answer(callback) {
        val id = payload.optString("id")
        val runId =
                try {
                    BackgroundJobs.store(app).run(id, payload.opt("data"))
                } catch (e: BackgroundQueueFullException) {
                    throw WefterError("QUEUE_FULL", e.message.orEmpty())
                } ?: throw WefterError("UNKNOWN_JOB", "There is no job \"$id\".")
        BackgroundJobs.schedule(app, id)
        JSONObject().put("runId", runId)
    }

    /** Starts the jobs that wait for an event. */
    @WefterMethod
    fun trigger(payload: JSONObject, callback: (Result<Any>) -> Unit) = answer(callback) {
        JSONObject().put("jobs", JSONArray(BackgroundJobs.trigger(app, payload.getString("event"), payload.opt("data"))))
    }

    /** Removes a job and stops it. */
    @WefterMethod
    fun cancel(payload: JSONObject, callback: (Result<Any>) -> Unit) = answer(callback) {
        val id = payload.optString("id")
        val cancelled = BackgroundJobs.store(app).cancel(id)
        if (cancelled) BackgroundJobs.drop(app, id)
        JSONObject().put("cancelled", cancelled)
    }

    /** Removes every job. */
    @WefterMethod
    fun cancelAll(payload: JSONObject, callback: (Result<Any>) -> Unit) = answer(callback) {
        BackgroundJobs.store(app).cancelAll().forEach { BackgroundJobs.drop(app, it) }
        JSONObject().put("success", true)
    }

    /** Every job with its next and last run. */
    @WefterMethod
    fun list(payload: JSONObject, callback: (Result<Any>) -> Unit) = answer(callback) {
        JSONObject().put("jobs", BackgroundJobs.store(app).list())
    }

    /** The last runs, newest first. */
    @WefterMethod
    fun history(payload: JSONObject, callback: (Result<Any>) -> Unit) = answer(callback) {
        val id = if (payload.isNull("id")) null else payload.getString("id")
        JSONObject().put("runs", BackgroundJobs.store(app).history(id))
    }

    /** Whether Android lets the app work in the background. */
    @WefterMethod
    fun getStatus(payload: JSONObject, callback: (Result<Any>) -> Unit) = answer(callback) {
        val activities = app.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val usage = app.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager
        val reason =
                when {
                    Build.VERSION.SDK_INT >= 28 && activities.isBackgroundRestricted -> "backgroundRestricted"
                    Build.VERSION.SDK_INT >= 30 &&
                            (usage?.appStandbyBucket ?: 0) >= UsageStatsManager.STANDBY_BUCKET_RESTRICTED -> "standby"
                    else -> null
                }
        JSONObject()
                .put("state", if (reason == null) "available" else "restricted")
                .apply { reason?.let { put("reason", it) } }
                .put("hasScript", BackgroundScript.exists(app))
    }

    /** Sends an event to the page. */
    internal fun send(name: String, data: JSONObject) = emit(name, data)

    /** Works out an answer on the jobs' thread. */
    private fun answer(callback: (Result<Any>) -> Unit, work: () -> JSONObject) = BackgroundJobs.async {
        try {
            resolve(callback, work())
        } catch (e: WefterError) {
            reject(callback, e.code, e.message.orEmpty())
        } catch (e: Exception) {
            reject(callback, "BACKGROUND_ERROR", e.message ?: e.toString())
        }
    }

    companion object {
        fun onApplicationCreate(app: Application) = BackgroundJobs.start(app)
    }
}
