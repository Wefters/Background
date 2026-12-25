package dev.wefter.bridge

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Starts the jobs that wait for `boot`, after the phone has started and been unlocked. */
class BackgroundBootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        val pending = goAsync()
        BackgroundJobs.async {
            try {
                BackgroundJobs.trigger(context, "boot", null, system = true)
            } finally {
                pending.finish()
            }
        }
    }
}
