package com.nightloch.android

import android.annotation.SuppressLint
import android.app.ActivityManager
import android.app.admin.DevicePolicyManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.provider.Settings
import com.nightloch.core.AppFacts
import com.nightloch.core.ExistingApp
import com.nightloch.core.LastStop
import com.nightloch.core.PackageChanges
import com.nightloch.core.PhoneProbe
import com.nightloch.core.PhoneSnapshot
import com.nightloch.core.WebLinkHandler
import java.security.MessageDigest
import java.time.Instant

@Suppress("DEPRECATION") // The int flag overloads also work on Android 11 and 12.
internal class AndroidPhoneProbe(private val context: Context) : PhoneProbe {
    private val packages = context.packageManager
    private val clockPreferences by lazy { context.getSharedPreferences("clocks", Context.MODE_PRIVATE) }
    @Volatile private var deactivationConfirmed = false
    @Volatile private var bootCompleted = false

    override fun existingApps(): List<ExistingApp> =
        packages.getInstalledPackages(PackageManager.GET_SIGNING_CERTIFICATES).mapNotNull { info ->
            val app = info.applicationInfo ?: return@mapNotNull null
            ExistingApp(facts(info), app.enabled)
        }

    override fun appFacts(packageName: String): AppFacts? = try {
        facts(packages.getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES))
    } catch (_: PackageManager.NameNotFoundException) {
        null
    }

    private fun facts(info: PackageInfo) = AppFacts(
        packageName = info.packageName,
        displayName = info.applicationInfo?.loadLabel(packages)?.toString(),
        opensWebLinks = opensWebLinks(info.packageName),
        installSource = installSource(info.packageName),
        signingCertificateFingerprint = info.signingInfo?.apkContentsSigners?.singleOrNull()?.let { certificate ->
            MessageDigest.getInstance("SHA-256").digest(certificate.toByteArray()).joinToString("") { "%02x".format(it) }
        },
    )

    private fun installSource(packageName: String): String? {
        val source = try {
            packages.getInstallSourceInfo(packageName)
        } catch (_: PackageManager.NameNotFoundException) {
            return null
        }
        val installer = source.installingPackageName?.let { name ->
            try {
                packages.getApplicationInfo(name, 0).loadLabel(packages).toString()
            } catch (_: PackageManager.NameNotFoundException) {
                name
            }
        }
        if (Build.VERSION.SDK_INT < 33) return installer
        val category = when (source.packageSource) {
            PackageInstaller.PACKAGE_SOURCE_STORE -> "App store"
            PackageInstaller.PACKAGE_SOURCE_LOCAL_FILE -> "Local file"
            PackageInstaller.PACKAGE_SOURCE_DOWNLOADED_FILE -> "Downloaded file"
            PackageInstaller.PACKAGE_SOURCE_OTHER -> "Other source"
            else -> return installer
        }
        return installer?.let { "$category ($it)" } ?: category
    }

    private fun opensWebLinks(packageName: String): Boolean {
        // Package-scoped resolution includes handlers Android omits from its
        // unscoped results after choosing a default browser or App Link handler.
        val flags = PackageManager.MATCH_ALL or PackageManager.MATCH_DISABLED_COMPONENTS or
            PackageManager.MATCH_DEFAULT_ONLY or PackageManager.GET_RESOLVED_FILTER
        return listOf("http", "https").any { scheme ->
            val link = Intent(Intent.ACTION_VIEW, Uri.parse("$scheme://example.invalid/"))
                .addCategory(Intent.CATEGORY_BROWSABLE)
                .setPackage(packageName)
            packages.queryIntentActivities(link, flags).any handler@{ match ->
                val filter = match.filter ?: return@handler false
                val hasAuthorities = filter.countDataAuthorities() > 0
                val anyHost = (0 until filter.countDataAuthorities()).any { index ->
                    val authority = filter.getDataAuthority(index)
                    authority.host == "*" && authority.port == -1
                }
                val restrictsAuthority = hasAuthorities && (!anyHost || filter.countDataPaths() > 0)
                WebLinkHandler(
                    exported = match.activityInfo.exported,
                    requiresPermission = match.activityInfo.permission != null,
                    restrictsUri = restrictsAuthority || filter.countDataSchemeSpecificParts() > 0 ||
                        (Build.VERSION.SDK_INT >= 35 && filter.countUriRelativeFilterGroups() > 0),
                ).opensAnyWebLink
            }
        }
    }

    override fun changedPackages(since: Int): PackageChanges? =
        packages.getChangedPackages(since)?.let { PackageChanges(it.sequenceNumber, it.packageNames.toSet()) }

    override fun bootCount(): Int = Settings.Global.getInt(context.contentResolver, Settings.Global.BOOT_COUNT, 0)

    override fun now(): Instant = Instant.now()

    override fun elapsedRealtimeMillis(): Long = SystemClock.elapsedRealtime()

    override fun uptimeMillis(): Long = SystemClock.uptimeMillis()

    /**
     * Looks at every connection the Phone has. The active network would be missing whenever
     * Nightloch alone is blocked from using it, and that isn't the Phone being offline.
     */
    override fun hasNetwork(): Boolean {
        val connectivity = context.getSystemService(ConnectivityManager::class.java)
        // If Android won't say, don't excuse the time as offline.
        return runCatching {
            connectivity.allNetworks.mapNotNull(connectivity::getNetworkCapabilities).any { network ->
                CONNECTED.all(network::hasCapability)
            }
        }.getOrDefault(true)
    }

    override fun lastStop(): LastStop {
        val activities = context.getSystemService(ActivityManager::class.java)
        // From Android 15, opening a force-stopped app also sends it BOOT_COMPLETED. The Phone wasn't
        // waiting to be unlocked then.
        val forceStopped = Build.VERSION.SDK_INT >= 35 &&
            activities.getHistoricalProcessStartReasons(1).firstOrNull()?.wasForceStopped() == true
        return LastStop(
            shutdownAt = clockPreferences.getLong(SHUTDOWN_AT, 0).takeIf { it != 0L }?.let(Instant::ofEpochMilli),
            exitsAt = activities.getHistoricalProcessExitReasons(null, 0, 0).map { Instant.ofEpochMilli(it.timestamp) },
            startedAtUnlock = bootCompleted && !forceStopped,
        )
    }

    fun onBootCompleted() {
        bootCompleted = true
    }

    @SuppressLint("ApplySharedPref") // The Phone is about to go off, so don't leave the write for later.
    fun onShutdown() {
        clockPreferences.edit().putLong(SHUTDOWN_AT, now().toEpochMilli()).commit()
    }

    override fun heartbeatSnapshot() = PhoneSnapshot(
        observedAt = now(),
        uptimeSeconds = elapsedRealtimeMillis() / 1_000,
        agentVersion = BuildConfig.VERSION_NAME,
        nightlochBatteryExempt = isBatteryExempt(),
        deviceAdminEnabled = isDeviceAdminEnabled(),
    )

    fun onDeviceAdminChanged(enabled: Boolean) {
        deactivationConfirmed = !enabled
    }

    // The platform can retain the admin entry until the disable broadcast finishes.
    fun isDeviceAdminEnabled(): Boolean = !deactivationConfirmed &&
        context.getSystemService(DevicePolicyManager::class.java).isAdminActive(NightlochDeviceAdmin.component(context))

    fun isBatteryExempt(): Boolean =
        context.getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(context.packageName)

    private companion object {
        const val SHUTDOWN_AT = "shutdown-at"
        // A VPN can stay up with no connection under it, and a mobile one can be suspended without signal.
        val CONNECTED = listOf(
            NetworkCapabilities.NET_CAPABILITY_INTERNET,
            NetworkCapabilities.NET_CAPABILITY_NOT_VPN,
            NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED,
        )
    }
}
