package com.nightloch.android

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.util.Log
import com.nightloch.core.DeviceAdminReports
import java.io.File
import java.util.concurrent.Executors

internal class DeviceAdminReporter(private val app: NightlochApplication) {
    private val reports = DeviceAdminReports(app.probe, File(app.noBackupFilesDir, "device-admin-notices"))
    private val executor = Executors.newSingleThreadExecutor()

    fun recordDisabled() {
        if (!app.enrollment.exists()) return
        runCatching {
            reports.recordDisabled()
        }.onFailure {
            Log.e(TAG, "Could not save the device admin notice", it)
            return
        }

        // Leave a network-constrained retry even if the process dies during the first send.
        // Android can finish deactivation as soon as the receiver returns.
        runCatching {
            val retry = JobInfo.Builder(RETRY_JOB_ID, ComponentName(app, DeviceAdminDeliveryJob::class.java))
                .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                .setPersisted(true)
                .build()
            check(app.getSystemService(JobScheduler::class.java).schedule(retry) == JobScheduler.RESULT_SUCCESS)
        }.onFailure { Log.e(TAG, "Could not schedule a device admin retry", it) }
        deliver()
    }

    fun deliver(onComplete: (Boolean) -> Unit = {}) {
        executor.execute {
            val sent = runCatching {
                val phone = app.enrollment.read()
                reports.sendPending(phone, app.worker::submitReport)
            }.onFailure { Log.w(TAG, "Could not deliver the device admin notice", it) }.getOrDefault(false)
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
