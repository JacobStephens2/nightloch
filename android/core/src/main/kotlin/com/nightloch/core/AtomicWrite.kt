package com.nightloch.core

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING

internal fun File.writeAtomically(text: String, sync: Boolean = true) {
    val staging = File(parentFile, "$name.new")
    FileOutputStream(staging).use { output ->
        output.write(text.toByteArray(Charsets.UTF_8))
        if (sync) output.fd.sync()
    }
    Files.move(staging.toPath(), toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
}
