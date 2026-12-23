package com.nightloch.android

import android.app.Notification
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import com.nightloch.core.PhoneCore
import com.nightloch.core.PhoneEnrollment
import java.util.concurrent.Executors

internal class HeartbeatService : Service() {
    private val app by lazy { application as NightlochApplication }
    private val core by lazy { PhoneCore(app.probe) }
    private val executor = Executors.newSingleThreadExecutor()
    private val timer = Handler(Looper.getMainLooper())
    private val wakeLock by lazy {
        getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Nightloch:Heartbeat")
            .apply { setReferenceCounted(false) }
    }
    private var started = false
    private var appChanges: AppChangeReporter? = null

    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (started) return START_STICKY
        startForeground(NOTIFICATION_ID, notification())
        if (!app.enrollment.exists()) {
            stopSelf()
            return START_NOT_STICKY
        }

        started = true
        app.setRunning(true)
        executor.execute {
            val phone = runCatching { app.enrollment.read() }.getOrNull()
            mainExecutor.execute finishLoading@{
                if (!started) return@finishLoading
                if (phone == null) {
                    app.reportCheckIn(getString(R.string.enrollment_unavailable))
                    stopSelf()
                } else {
                    appChanges = AppChangeReporter(app, phone, executor).also { it.start() }
                    checkIn(phone)
                }
            }
        }
        return START_STICKY
    }

    private fun checkIn(phone: PhoneEnrollment) {
        // The foreground service needs CPU between check-ins even when the display sleeps.
        wakeLock.acquire(WAKE_LOCK_TIMEOUT_MILLIS)
        // A check-in also recovers notices whose job could not be scheduled.
        app.deviceAdminReporter.deliver()
        executor.execute {
            val accepted = runCatching { core.heartbeatIfDue(phone)?.let(app.worker::submitReport) }.getOrDefault(false)
            mainExecutor.execute finishCheckIn@{
                if (!started) return@finishCheckIn
                when (accepted) {
                    true -> app.reportCheckIn(null)
                    false -> app.reportCheckIn(getString(R.string.check_in_failed))
                    null -> Unit // The timer fired before a Heartbeat was due.
                }
                timer.postDelayed({ checkIn(phone) }, core.millisUntilHeartbeat())
            }
        }
    }

    private fun notification(): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, NightlochApplication.CHECK_IN_CHANNEL)
            .setSmallIcon(R.drawable.ic_nightloch)
            .setContentTitle(getString(R.string.running))
            .setContentText(getString(R.string.notification_body))
            .setContentIntent(open)
            .setOngoing(true)
            .build()
    }

    override fun onDestroy() {
        started = false
        appChanges?.stop()
        timer.removeCallbacksAndMessages(null)
        executor.shutdownNow()
        if (wakeLock.isHeld) wakeLock.release()
        app.setRunning(false)
        super.onDestroy()
    }

    private companion object {
        const val NOTIFICATION_ID = 1
        const val WAKE_LOCK_TIMEOUT_MILLIS = 10 * 60 * 1_000L
    }
}

internal class RestartReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            (context.applicationContext as NightlochApplication).startCheckIns()
        }
    }
}
