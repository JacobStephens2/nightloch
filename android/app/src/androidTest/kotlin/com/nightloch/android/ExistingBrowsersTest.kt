package com.nightloch.android

import android.app.Activity
import android.app.Instrumentation
import android.os.Bundle
import com.nightloch.core.PhoneCore
import org.json.JSONObject

/** Run with the synthetic browser fixtures installed by android/test-enrollment-browsers. */
class ExistingBrowsersTest : Instrumentation() {
    override fun onCreate(arguments: Bundle?) {
        super.onCreate(arguments)
        start()
    }

    override fun onStart() {
        val result = runCatching {
            val request = PhoneCore(AndroidPhoneProbe(targetContext)).enroll("synthetic-code", "Pocket")
            val apps = JSONObject(request.body).getJSONArray("existingApps")
            val byPackage = (0 until apps.length()).map(apps::getJSONObject).associateBy { it.getString("packageName") }
            for (browser in listOf("harbor", "lookout", "shore")) {
                val app = checkNotNull(byPackage["com.example.nightlochtest.$browser"]) { "Missing $browser fixture" }
                check(app.getBoolean("opensWebLinks")) { "$browser was omitted from the web link handlers" }
                check(app.getBoolean("enabled") == (browser != "shore")) { "Wrong enabled state for $browser" }
            }
            for (site in listOf("site", "exacturi")) {
                val app = checkNotNull(byPackage["com.example.nightlochtest.$site"]) { "Missing $site fixture" }
                check(!app.getBoolean("opensWebLinks")) { "$site handles specific URLs only" }
            }
        }
        val details = Bundle().apply {
            putString("stream", result.fold({ "\nPASS: Phone enrollment includes default, nondefault, and disabled browsers\n" }, {
                "\nFAIL: ${it.message}\n"
            }))
        }
        finish(if (result.isSuccess) Activity.RESULT_OK else Activity.RESULT_CANCELED, details)
    }
}
