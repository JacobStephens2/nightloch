package com.nightloch.android

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Intent
import com.nightloch.core.AppChanges
import com.nightloch.core.PhoneCore
import java.io.File
import java.io.IOException
import java.time.Instant

internal class NightlochApplication : Application() {
    val probe by lazy { AndroidPhoneProbe(this) }
    val enrollment by lazy { EnrollmentStore(this) }
    val appChanges by lazy { AppChanges(probe, File(noBackupFilesDir, "app-changes.json")) }
    val deviceAdminReporter by lazy { DeviceAdminReporter(this) }
    val worker = WorkerClient()
    val observers = mutableSetOf<() -> Unit>()
    private val checkInPreferences by lazy { getSharedPreferences("check-in", MODE_PRIVATE) }

    var enrolling = false
        private set
    var enrollmentError: String? = null
        private set
    var running = false
        private set
    var checkInError: String? = null
        private set
    val lastCheckIn: Instant?
        get() = checkInPreferences.getLong("last-success", 0).takeIf { it != 0L }?.let(Instant::ofEpochMilli)

    override fun onCreate() {
        super.onCreate()
        val channel = NotificationChannel(CHECK_IN_CHANNEL, getString(R.string.check_in_channel), NotificationManager.IMPORTANCE_LOW)
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    fun startCheckIns() {
        if (enrollment.exists() && !running) startForegroundService(Intent(this, HeartbeatService::class.java))
    }

    fun enroll(code: String, phoneName: String) {
        if (enrolling || enrollment.exists()) return
        enrolling = true
        enrollmentError = null
        notifyObservers()
        Thread {
            val error = try {
                enrollment.prepare()
                val request = PhoneCore(probe).enroll(code, phoneName, appChanges.baselineForEnrollment())
                enrollment.write(worker.enroll(request, phoneName))
                null
            } catch (rejection: EnrollmentRejected) {
                rejection.reason
            } catch (_: IOException) {
                getString(R.string.enrollment_connection_error)
            } catch (_: Exception) {
                getString(R.string.enrollment_setup_error)
            }
            mainExecutor.execute {
                enrolling = false
                enrollmentError = error
                if (error == null) startCheckIns()
                notifyObservers()
            }
        }.start()
    }

    fun setRunning(value: Boolean) {
        running = value
        notifyObservers()
    }

    fun reportCheckIn(error: String?) {
        if (error == null) checkInPreferences.edit().putLong("last-success", System.currentTimeMillis()).apply()
        checkInError = error
        notifyObservers()
    }

    private fun notifyObservers() = observers.forEach { it() }

    companion object {
        const val CHECK_IN_CHANNEL = "nightloch-check-in"
    }
}
