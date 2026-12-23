package com.nightloch.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.util.Log
import com.nightloch.core.PhoneEnrollment
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException

internal class AppChangeReporter(
    private val app: NightlochApplication,
    private val phone: PhoneEnrollment,
    private val network: Executor,
) {
    private val thread = HandlerThread("Nightloch App Changes").apply { start() }
    private val handler = Handler(thread.looper)
    private var sending = false
    private val send = Runnable { sendNext() }

    private val receiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val name = intent.data?.schemeSpecificPart ?: return
            val added = when (intent.action) {
                Intent.ACTION_PACKAGE_ADDED -> true
                Intent.ACTION_PACKAGE_REMOVED -> false
                else -> return
            }
            runCatching {
                app.appChanges.record(
                    name, added, intent.getBooleanExtra(Intent.EXTRA_REPLACING, false),
                    intent.getBooleanExtra(Intent.EXTRA_ARCHIVAL, false),
                )
            }.onFailure { Log.e(TAG, "Could not save the App Change", it) }
            scheduleDelivery()
        }
    }

    @Suppress("DEPRECATION") // The older overload receives the same protected system broadcasts.
    fun start() {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_PACKAGE_ADDED)
            addAction(Intent.ACTION_PACKAGE_REMOVED)
            addDataScheme("package")
        }
        handler.post {
            // Dispatch broadcasts on this same handler, after the initial scan.
            if (Build.VERSION.SDK_INT >= 33) {
                app.registerReceiver(receiver, filter, null, handler, Context.RECEIVER_NOT_EXPORTED)
            } else {
                app.registerReceiver(receiver, filter, null, handler)
            }
            runCatching { app.appChanges.reconcile() }
                .onSuccess { scheduleDelivery() }
                .onFailure { Log.e(TAG, "Could not reconcile the installed apps", it) }
        }
    }

    fun stop() {
        handler.post {
            app.unregisterReceiver(receiver)
            handler.removeCallbacksAndMessages(null)
            thread.quitSafely()
        }
    }

    private fun scheduleDelivery(delay: Long = 0) {
        if (!sending && !handler.hasCallbacks(send)) handler.postDelayed(send, delay)
    }

    private fun sendNext() {
        val request = runCatching { app.appChanges.nextRequest(phone) }.getOrElse {
            Log.e(TAG, "Could not read queued App Changes", it)
            scheduleDelivery(RETRY_DELAY_MILLIS)
            return
        } ?: return
        sending = true
        try {
            network.execute {
                val accepted = runCatching { app.worker.submitReport(request) }.getOrDefault(false)
                handler.post {
                    sending = false
                    val saved = accepted && runCatching { app.appChanges.accept(request) }
                        .onFailure { Log.e(TAG, "Could not save the App Change receipt", it) }.isSuccess
                    scheduleDelivery(if (saved) 0 else RETRY_DELAY_MILLIS)
                }
            }
        } catch (_: RejectedExecutionException) {
            // The service is stopping. The unsent report stays in the journal.
            sending = false
        }
    }

    private companion object {
        const val TAG = "NightlochAppChanges"
        const val RETRY_DELAY_MILLIS = 30_000L
    }
}
