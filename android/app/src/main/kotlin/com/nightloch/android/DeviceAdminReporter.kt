package com.nightloch.android

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.util.Log
import com.nightloch.core.DeviceAdminQueue
import com.nightloch.core.PhoneEnrollment
import java.io.File
import java.util.concurrent.Executor
import java.util.concurrent.Executors

internal class DeviceAdminReporter(private val app: NightlochApplication) {
    private val queue = DeviceAdminQueue(app.probe, File(app.noBackupFilesDir, "device-admin-notices"))
    private val retries = Executors.newSingleThreadExecutor()
    private val immediateNotices = Executors.newCachedThreadPool()

    fun recordEnabled() {
        if (!app.enrollment.exists() || saveObservation(queue::recordEnabled) == null) return
        scheduleRetry()
        deliver()
    }

    fun recordDisabled(onComplete: () -> Unit) {
        if (!app.enrollment.exists()) {
            onComplete()
            return
        }
        val observedAt = saveObservation { queue.recordDisabled(reserveForImmediateDelivery = true) }
        if (observedAt == null) {
            onComplete()
            return
        }

        scheduleRetry()
        // An earlier Heartbeat can be slow or unavailable while the disable route works.
        deliverOn(
            immediateNotices,
            submit = { phone -> queue.sendDisabled(observedAt, phone, app.worker::submitReport) },
            onComplete = {
                queue.releaseImmediateNotice(observedAt)
                onComplete()
            },
        )
    }

    private fun <T> saveObservation(save: () -> T): T? =
        runCatching(save).onFailure { Log.e(TAG, "Could not save the device admin observation", it) }.getOrNull()

    private fun scheduleRetry() {
        // Leave a network-constrained retry even if the process dies during the first send.
        runCatching {
            val retry = JobInfo.Builder(RETRY_JOB_ID, ComponentName(app, DeviceAdminDeliveryJob::class.java))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPersisted(true)
                .build()
            check(app.getSystemService(JobScheduler::class.java).schedule(retry) == JobScheduler.RESULT_SUCCESS)
        }.onFailure { Log.e(TAG, "Could not schedule a device admin retry", it) }
    }

    fun deliver(onComplete: (Boolean) -> Unit = {}) =
        deliverOn(retries, { phone -> queue.sendPending(phone, app.worker::submitReport) }, onComplete)

    private fun deliverOn(executor: Executor, submit: (PhoneEnrollment) -> Boolean, onComplete: (Boolean) -> Unit) {
        executor.execute {
            val sent = runCatching { submit(app.enrollment.read()) }
                .onFailure { Log.w(TAG, "Could not deliver the device admin observation", it) }.getOrDefault(false)
            app.mainExecutor.execute { onComplete(sent) }
        }
    }

    private companion object {
        const val TAG = "NightlochDeviceAdmin"
        const val RETRY_JOB_ID = 1
    }
}

internal class DeviceAdminDeliveryJob : JobService() {
    private var active: JobParameters? = null

    override fun onStartJob(params: JobParameters): Boolean {
        active = params
        (application as NightlochApplication).deviceAdminReporter.deliver { sent ->
            if (active === params) {
                active = null
                jobFinished(params, !sent)
            }
        }
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        if (active === params) active = null
        return true
    }
}
