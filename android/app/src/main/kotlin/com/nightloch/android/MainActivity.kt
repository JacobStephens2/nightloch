package com.nightloch.android

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.NotificationManager
import android.app.admin.DevicePolicyManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.view.WindowInsets
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

internal class MainActivity : Activity() {
    private val app by lazy { application as NightlochApplication }
    private val refresh = { render() }
    private lateinit var phoneName: EditText
    private lateinit var code: EditText
    private lateinit var join: Button

    @Suppress("DEPRECATION") // The window call enables the same insets handling on Android 11 to 14.
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.setDecorFitsSystemWindows(false)
        setContentView(R.layout.main)
        findViewById<View>(R.id.content).setOnApplyWindowInsetsListener { view, insets ->
            val padding = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
            view.setPadding(padding.left, padding.top, padding.right, padding.bottom)
            insets
        }

        phoneName = findViewById(R.id.device_name)
        code = findViewById(R.id.enrollment_code)
        join = findViewById(R.id.join)
        join.setOnClickListener { joinAccount() }
        findViewById<Button>(R.id.enable_device_admin).setOnClickListener { askForDeviceAdmin() }
        findViewById<Button>(R.id.restricted_settings).setOnClickListener {
            startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
        }
        findViewById<Button>(R.id.battery).setOnClickListener { askForBatteryExemption() }
        findViewById<Button>(R.id.notifications).setOnClickListener { askForNotificationPermission() }
    }

    override fun onStart() {
        super.onStart()
        app.observers.add(refresh)
    }

    override fun onResume() {
        super.onResume()
        app.startCheckIns()
        render()
    }

    override fun onStop() {
        app.observers.remove(refresh)
        super.onStop()
    }

    private fun render() {
        val enrolled = app.enrollment.exists()
        val deviceAdminEnabled = app.probe.isDeviceAdminEnabled()
        val batteryExempt = app.probe.isBatteryExempt()
        val notificationsEnabled = notificationsEnabled()
        findViewById<View>(R.id.setup).shown(!enrolled)
        findViewById<View>(R.id.status).shown(enrolled)
        join.shown(!enrolled)
        findViewById<View>(R.id.device_admin_options).shown(!deviceAdminEnabled)
        findViewById<View>(R.id.restricted_settings_help).shown(Build.VERSION.SDK_INT >= 33)
        findViewById<View>(R.id.battery_options).shown(!batteryExempt)
        findViewById<View>(R.id.notification_options).shown(!notificationsEnabled)
        if (enrolled) code.text.clear()
        join.setText(if (app.enrolling) R.string.joining else R.string.join)
        join.isEnabled = !app.enrolling && deviceAdminEnabled && batteryExempt && notificationsEnabled
        phoneName.isEnabled = !app.enrolling
        code.isEnabled = !app.enrolling
        findViewById<TextView>(R.id.enrollment_error).message(app.enrollmentError)
        findViewById<TextView>(R.id.check_in_error).message(app.checkInError)

        findViewById<TextView>(R.id.running).setText(if (app.running) R.string.running else R.string.stopped)
        val last = app.lastCheckIn?.atZone(ZoneId.systemDefault())?.let(CHECK_IN_FORMAT::format)
        findViewById<TextView>(R.id.last_check_in).text = last ?: getString(R.string.waiting_for_check_in)
    }

    private fun askForDeviceAdmin() {
        startActivity(Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
            .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, NightlochDeviceAdmin.component(this))
            .putExtra(DevicePolicyManager.EXTRA_ADD_EXPLANATION, getString(R.string.device_admin_explainer)))
    }

    private fun joinAccount() {
        val name = phoneName.text.toString().trim()
        val enteredCode = code.text.toString().trim()
        if (name.isEmpty() || name.any { it.isISOControl() || it == '\u2028' || it == '\u2029' }) {
            phoneName.error = getString(R.string.phone_name_required)
            phoneName.requestFocus()
            return
        }
        if (enteredCode.isEmpty()) {
            code.error = getString(R.string.enrollment_code_required)
            code.requestFocus()
            return
        }
        getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(join.windowToken, 0)
        app.enroll(enteredCode, name)
    }

    @SuppressLint("BatteryLife") // Opt-in setup for a five-minute check-in cadence. See ADR 0011 for distribution.
    private fun askForBatteryExemption() {
        try {
            startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
        } catch (_: ActivityNotFoundException) {
            startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
        }
    }

    private fun notificationsEnabled(): Boolean {
        val manager = getSystemService(NotificationManager::class.java)
        return manager.areNotificationsEnabled() &&
            manager.getNotificationChannel(NightlochApplication.CHECK_IN_CHANNEL).importance != NotificationManager.IMPORTANCE_NONE
    }

    private fun askForNotificationPermission() {
        val preferences = getPreferences(MODE_PRIVATE)
        if (Build.VERSION.SDK_INT >= 33 && !preferences.getBoolean("asked-for-notifications", false)) {
            preferences.edit().putBoolean("asked-for-notifications", true).apply()
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIFICATION_PERMISSION)
        } else {
            startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == NOTIFICATION_PERMISSION) render()
    }

    private fun View.shown(show: Boolean) {
        visibility = if (show) View.VISIBLE else View.GONE
    }

    private fun TextView.message(value: String?) {
        text = value
        shown(value != null)
    }

    private companion object {
        const val NOTIFICATION_PERMISSION = 1
        val CHECK_IN_FORMAT: DateTimeFormatter = DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM)
    }
}
