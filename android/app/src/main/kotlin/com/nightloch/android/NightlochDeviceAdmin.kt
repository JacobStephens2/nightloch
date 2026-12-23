package com.nightloch.android

import android.app.admin.DeviceAdminReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper

internal class NightlochDeviceAdmin : DeviceAdminReceiver() {
    override fun onEnabled(context: Context, intent: Intent) {
        val app = context.applicationContext as NightlochApplication
        app.probe.onDeviceAdminChanged(enabled = true)
        app.deviceAdminReporter.recordEnabled()
    }

    override fun onDisableRequested(context: Context, intent: Intent): CharSequence =
        context.getText(R.string.device_admin_disable_warning)

    override fun onDisabled(context: Context, intent: Intent) {
        val app = context.applicationContext as NightlochApplication
        app.probe.onDeviceAdminChanged(enabled = false)
        val handler = Handler(Looper.getMainLooper())
        var pending = goAsync()
        val finish = Runnable {
            pending?.finish()
            pending = null
        }
        handler.postDelayed(finish, DISABLE_NOTICE_WINDOW_MILLIS)
        app.deviceAdminReporter.recordDisabled {
            handler.removeCallbacks(finish)
            finish.run()
        }
    }

    companion object {
        // Give the immediate attempt a chance to finish before Settings allows removal.
        // Android still completes deactivation if the Worker or network is slow.
        private const val DISABLE_NOTICE_WINDOW_MILLIS = 4_000L

        fun component(context: Context) = ComponentName(context, NightlochDeviceAdmin::class.java)
    }
}
