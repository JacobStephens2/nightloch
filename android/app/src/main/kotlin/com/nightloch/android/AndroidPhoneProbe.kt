package com.nightloch.android

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.PowerManager
import android.os.SystemClock
import com.nightloch.core.ExistingApp
import com.nightloch.core.PhoneProbe
import com.nightloch.core.PhoneSnapshot
import java.time.Instant

internal class AndroidPhoneProbe(private val context: Context) : PhoneProbe {
    @Suppress("DEPRECATION") // The int flag overload also works on Android 11 and 12.
    override fun existingApps(): List<ExistingApp> {
        val packages = context.packageManager
        // Include other browsers even when Android has a default handler for web links.
        val flags = PackageManager.MATCH_ALL or PackageManager.MATCH_DISABLED_COMPONENTS or
            PackageManager.MATCH_DEFAULT_ONLY or PackageManager.GET_RESOLVED_FILTER
        val browsers = listOf("http", "https").flatMap { scheme ->
            val link = Intent(Intent.ACTION_VIEW, Uri.parse("$scheme://example.invalid/"))
                .addCategory(Intent.CATEGORY_BROWSABLE)
            packages.queryIntentActivities(link, flags).mapNotNull { match ->
                val filter = match.filter ?: return@mapNotNull null
                match.activityInfo.packageName.takeIf { match.activityInfo.exported && filter.countDataAuthorities() == 0 }
            }
        }.toSet()
        return packages.getInstalledApplications(0).map { app ->
            ExistingApp(app.packageName, app.loadLabel(packages).toString(), app.packageName in browsers, app.enabled)
        }
    }

    override fun elapsedRealtimeMillis(): Long = SystemClock.elapsedRealtime()

    override fun heartbeatSnapshot() = PhoneSnapshot(
        observedAt = Instant.now(),
        uptimeSeconds = elapsedRealtimeMillis() / 1_000,
        agentVersion = BuildConfig.VERSION_NAME,
        nightlochBatteryExempt = isBatteryExempt(),
    )

    fun isBatteryExempt(): Boolean =
        context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)
}
