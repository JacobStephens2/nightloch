package com.nightloch.android

import android.app.admin.DeviceAdminReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent

internal class NightlochDeviceAdmin : DeviceAdminReceiver() {
    override fun onDisableRequested(context: Context, intent: Intent): CharSequence =
        context.getText(R.string.device_admin_disable_warning)

    override fun onDisabled(context: Context, intent: Intent) {
        (context.applicationContext as NightlochApplication).deviceAdminReporter.recordDisabled()
    }

    companion object {
        fun component(context: Context) = ComponentName(context, NightlochDeviceAdmin::class.java)
    }
}
