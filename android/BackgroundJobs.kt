package dev.wefter.bridge

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.pm.ApplicationInfo
import android.os.Build
import android.os.Bundle
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONObject

/**
 * Connects the job store to WorkManager. Each waiting run is one piece of work, named after the run and its try,
 * so scheduling what is already scheduled changes nothing. WorkManager keeps the work over restarts, waits for
 * the network and the charger, and starts the app's process when it is time.
 */
object BackgroundJobs {
    private const val TAG = "WefterBackground"
    private const val WORK_TAG = "wefter.background"
    /** Android gives a worker ten minutes; no new run starts after this. */
    private const val MAX_WORK_MS = 60_000L

    private lateinit var app: Context
    private var opened: BackgroundStore? = null
    private val executions = ConcurrentHashMap<String, BackgroundExecution>()
    /** File and WorkManager calls, kept off the main thread and in order. */
    private val executor = Executors.newSingleThreadExecutor { Thread(it, "WefterBackgroundJobs") }

    /** The job store, opened on first use. */
    @Synchronized
    fun store(context: Context): BackgroundStore {
        app = context.applicationContext
        return opened ?: BackgroundStore(File(app.noBackupFilesDir, "wefter-background.json")).also { opened = it }
    }

    /** Runs [work] on the jobs' own thread. */
    fun async(work: () -> Unit) = executor.execute {
        try {
            work()
        } catch (e: Exception) {
            Log.e(TAG, "Background jobs failed", e)
        }
    }

    /**
     * Hands every waiting run, or those of one job, to WorkManager. With [changed], work that waits already gets
     * the job's new needs; a run that is working is left alone.
     */
    fun schedule(context: Context, jobId: String? = null, changed: Boolean = false) {
        val manager = WorkManager.getInstance(context.applicationContext)
        for (run in store(context).pending(jobId)) {
            val policy = if (changed && !run.isWorking) ExistingWorkPolicy.REPLACE else ExistingWorkPolicy.KEEP
            manager.enqueueUniqueWork("$WORK_TAG.${run.runId}.${run.attempt}", policy, workFor(run))
        }
    }

    private fun workFor(run: BackgroundPendingRun): OneTimeWorkRequest {
        val charging = run.job.getBoolean("charging")
        val network =
                when (run.job.getString("network")) {
                    "any" -> NetworkType.CONNECTED
                    "unmetered" -> NetworkType.UNMETERED
                    else -> NetworkType.NOT_REQUIRED
                }
        val delay = run.notBefore - System.currentTimeMillis()
        val builder =
                OneTimeWorkRequest.Builder(BackgroundWorker::class.java)
                        .setInputData(workDataOf("jobId" to run.jobId, "runId" to run.runId, "attempt" to run.attempt))
                        .setConstraints(
                                Constraints.Builder().setRequiredNetworkType(network).setRequiresCharging(charging).build()
                        )
                        .setBackoffCriteria(BackoffPolicy.LINEAR, 10, TimeUnit.SECONDS)
                        .addTag(WORK_TAG)
                        .addTag(tagOf(run.jobId))
        if (delay > 0) {
            builder.setInitialDelay(delay, TimeUnit.MILLISECONDS)
        } else if (Build.VERSION.SDK_INT >= 31 && !charging && run.trigger != BackgroundStore.SCHEDULE) {
            // Something just asked for it, so it shouldn't wait for the next maintenance window. Before Android 12
            // this needs a foreground service with a notification.
            builder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
        }
        return builder.build()
    }

    private fun tagOf(jobId: String) = "$WORK_TAG.job.$jobId"

    /** Drops the work of a job that was removed, and stops it when it is running. */
    fun drop(context: Context, jobId: String) {
        stop(jobId)
        WorkManager.getInstance(context.applicationContext).cancelAllWorkByTag(tagOf(jobId))
    }

    /** Starts the jobs that wait for [event]. */
    fun trigger(context: Context, event: String, data: Any?, system: Boolean = false): List<String> {
        val started = store(context).trigger(event, data, system)
        started.forEach { schedule(context, it) }
        return started
    }

    /** Runs what is due for a job. Returns `false` when it should be asked again soon. */
    fun work(context: Context, jobId: String, runId: String, attempt: Int, isStopped: () -> Boolean): Boolean {
        val store = store(context)
        val started = System.currentTimeMillis()
        while (!isStopped()) {
            val claimed = store.begin(jobId, Pair(runId, attempt))
            if (claimed == null) {
                // The job may be working for another run; then that worker takes this run too, or this one later.
                return store.pending(jobId).none { it.runId == runId && it.attempt == attempt }
            }
            val execution = BackgroundExecution(context.applicationContext, claimed)
            executions[jobId] = execution
            val outcome =
                    try {
                        if (isStopped()) null else execution.execute()
                    } catch (e: Exception) {
                        Log.e(TAG, "Job \"$jobId\" failed", e)
                        BackgroundOutcome.failure("RUN_FAILED", e.message ?: e.toString())
                    } finally {
                        executions.remove(jobId, execution)
                    }
            if (outcome == null) {
                store.interrupted(claimed)
                return false
            }
            val record = store.finish(claimed, outcome)
            if (!outcome.ok) Log.w(TAG, "Job \"$jobId\" failed: ${outcome.code}: ${outcome.message}")
            emit("background:finished", record)
            // Another name than the running work, so the next run or try isn't mistaken for this one.
            schedule(context, jobId)
            if (System.currentTimeMillis() - started > MAX_WORK_MS) break
        }
        return true
    }

    /** Stops the run a stopped worker was working on. */
    fun stop(jobId: String) {
        executions[jobId]?.stop()
    }

    /** Sends an event to the page, when the app is open. */
    fun emit(name: String, data: JSONObject) {
        (WefterBridge.getPlugin("background") as? BackgroundPlugin)?.send(name, data)
    }

    fun isDebug(context: Context) = context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0

    /** Follows the app's screens for `appStart`, `appForeground` and `appBackground`, and repairs lost work. */
    fun start(app: Application) {
        async { schedule(app) }
        app.registerActivityLifecycleCallbacks(
                object : Application.ActivityLifecycleCallbacks {
                    private var created = false
                    private var visible = 0

                    override fun onActivityCreated(activity: Activity, state: Bundle?) {
                        if (!created && state == null) event("appStart")
                        created = true
                    }
                    override fun onActivityStarted(activity: Activity) {
                        if (visible++ == 0 && !turning) event("appForeground")
                        turning = false
                    }
                    override fun onActivityStopped(activity: Activity) {
                        turning = activity.isChangingConfigurations
                        if (--visible == 0 && !turning) event("appBackground")
                    }
                    /** The screen is rebuilt for a new size or language; the app doesn't leave the front. */
                    private var turning = false

                    private fun event(name: String) = async { trigger(app, name, null, system = true) }

                    override fun onActivityResumed(activity: Activity) {}
                    override fun onActivityPaused(activity: Activity) {}
                    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
                    override fun onActivityDestroyed(activity: Activity) {}
                }
        )
    }
}

/** Runs one job when WorkManager says it is time. */
class BackgroundWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    private val jobId = params.inputData.getString("jobId").orEmpty()

    override fun doWork(): Result {
        val runId = inputData.getString("runId").orEmpty()
        val done = BackgroundJobs.work(applicationContext, jobId, runId, inputData.getInt("attempt", 1)) { isStopped }
        return if (done) Result.success() else Result.retry()
    }

    override fun onStopped() = BackgroundJobs.stop(jobId)
}
