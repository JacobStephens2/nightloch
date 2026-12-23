package com.nightloch.android

import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import com.nightloch.core.AppFacts
import com.nightloch.core.ExistingApp
import com.nightloch.core.PackageChanges
import com.nightloch.core.PhoneProbe
import com.nightloch.core.PhoneSnapshot
import com.nightloch.core.WebLinkHandler
import java.security.MessageDigest
import java.time.Instant

@Suppress("DEPRECATION") // The int flag overloads also work on Android 11 and 12.
internal class AndroidPhoneProbe(private val context: Context) : PhoneProbe {
    private val packages = context.packageManager

    override fun existingApps(): List<ExistingApp> {
        val browsers = browsers()
        return packages.getInstalledPackages(PackageManager.GET_SIGNING_CERTIFICATES).mapNotNull { info ->
            val app = info.applicationInfo ?: return@mapNotNull null
            ExistingApp(facts(info, info.packageName in browsers), app.enabled)
        }
    }

    override fun appFacts(packageName: String): AppFacts? = try {
        val info = packages.getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        facts(info, packageName in browsers(packageName))
    } catch (_: PackageManager.NameNotFoundException) {
        null
    }

    private fun facts(info: PackageInfo, opensWebLinks: Boolean) = AppFacts(
        packageName = info.packageName,
        displayName = info.applicationInfo?.loadLabel(packages)?.toString(),
        opensWebLinks = opensWebLinks,
        installSource = installSource(info.packageName),
        signingCertificateFingerprint = info.signingInfo?.apkContentsSigners?.singleOrNull()?.let { certificate ->
            MessageDigest.getInstance("SHA-256").digest(certificate.toByteArray()).joinToString("") { "%02x".format(it) }
        },
    )

    private fun installSource(packageName: String): String? {
        val installer = try {
            packages.getInstallSourceInfo(packageName).installingPackageName
        } catch (_: PackageManager.NameNotFoundException) {
            null
        } ?: return null
        return try {
            packages.getApplicationInfo(installer, 0).loadLabel(packages).toString()
        } catch (_: PackageManager.NameNotFoundException) {
            installer
        }
    }

    private fun browsers(packageName: String? = null): Set<String> {
        // Include other browsers even when Android has a default handler for web links.
        val flags = PackageManager.MATCH_ALL or PackageManager.MATCH_DISABLED_COMPONENTS or
            PackageManager.MATCH_DEFAULT_ONLY or PackageManager.GET_RESOLVED_FILTER
        return listOf("http", "https").flatMap { scheme ->
            val link = Intent(Intent.ACTION_VIEW, Uri.parse("$scheme://example.invalid/"))
                .addCategory(Intent.CATEGORY_BROWSABLE)
                .setPackage(packageName)
            packages.queryIntentActivities(link, flags).mapNotNull { match ->
                val filter = match.filter ?: return@mapNotNull null
                val handler = WebLinkHandler(
                    exported = match.activityInfo.exported,
                    requiresPermission = match.activityInfo.permission != null,
                    restrictsUri = filter.countDataAuthorities() > 0 || filter.countDataSchemeSpecificParts() > 0 ||
                        (Build.VERSION.SDK_INT >= 35 && filter.countUriRelativeFilterGroups() > 0),
                )
                match.activityInfo.packageName.takeIf { handler.opensAnyWebLink }
            }
        }.toSet()
    }

    override fun changedPackages(since: Int): PackageChanges? =
        packages.getChangedPackages(since)?.let { PackageChanges(it.sequenceNumber, it.packageNames.toSet()) }

    override fun bootCount(): Int = Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, 0)

    override fun now(): Instant = Instant.now()

    override fun elapsedRealtimeMillis(): Long = SystemClock.elapsedRealtime()

    override fun heartbeatSnapshot() = PhoneSnapshot(
        observedAt = now(),
        uptimeSeconds = elapsedRealtimeMillis() / 1_000,
        agentVersion = BuildConfig.VERSION_NAME,
        nightlochBatteryExempt = isBatteryExempt(),
    )

    fun isBatteryExempt(): Boolean =
        context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)
}
