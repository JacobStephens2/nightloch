package com.nightloch.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.AtomicFile
import android.util.Base64
import com.nightloch.core.PhoneEnrollment
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal class EnrollmentStore(context: Context) {
    private val file = AtomicFile(File(context.noBackupFilesDir, "enrollment.json"))

    fun exists(): Boolean = file.baseFile.exists()

    fun prepare() {
        if (keyStore().containsAlias(KEY_ALIAS)) return
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE).apply {
            init(KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build())
            generateKey()
        }
    }

    fun write(enrollment: PhoneEnrollment) {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, encryptionKey())
        val data = JSONObject()
            .put("phoneName", enrollment.phoneName)
            .put("macId", enrollment.phoneId)
            .put("signingKey", enrollment.signingKey)
        val encrypted = cipher.doFinal(data.toString().toByteArray(Charsets.UTF_8))
        val envelope = JSONObject()
            .put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
            .put("encrypted", Base64.encodeToString(encrypted, Base64.NO_WRAP))

        val stream = file.startWrite()
        try {
            stream.write(envelope.toString().toByteArray(Charsets.UTF_8))
            file.finishWrite(stream)
        } catch (failure: Exception) {
            file.failWrite(stream)
            throw failure
        }
    }

    fun read(): PhoneEnrollment {
        val envelope = JSONObject(file.readFully().toString(Charsets.UTF_8))
        val iv = Base64.decode(envelope.getString("iv"), Base64.NO_WRAP)
        val encrypted = Base64.decode(envelope.getString("encrypted"), Base64.NO_WRAP)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, encryptionKey(), GCMParameterSpec(128, iv))
        val data = JSONObject(cipher.doFinal(encrypted).toString(Charsets.UTF_8))
        return PhoneEnrollment(data.getString("phoneName"), data.getString("macId"), data.getString("signingKey"))
    }

    private fun keyStore() = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }

    private fun encryptionKey(): SecretKey = keyStore().getKey(KEY_ALIAS, null) as SecretKey

    private companion object {
        const val ANDROID_KEYSTORE = "AndroidKeyStore"
        const val KEY_ALIAS = "nightloch.enrollment"
        const val TRANSFORMATION = "AES/GCM/NoPadding"
    }
}
