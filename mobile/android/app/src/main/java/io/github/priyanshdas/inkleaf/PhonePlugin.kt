// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf

import android.util.Base64
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import java.io.File
import java.io.FileOutputStream

/**
 * How the editor reads and saves a PDF that's on the phone (src/mobile/bridge.ts calls these).
 * It can't list anything, and [PhoneFiles] turns away files the person hasn't opened.
 */
@CapacitorPlugin(name = "InkleafPhone")
class PhonePlugin : Plugin() {
    private val files by lazy { PhoneFiles(context.applicationContext) }
    private val writing = HashMap<String, File>()

    /** Runs [work], and passes a failure on as a plain word the editor can turn into a sentence. */
    private fun answer(call: PluginCall, work: () -> JSObject) {
        try {
            call.resolve(work())
        } catch (e: java.io.FileNotFoundException) {
            call.reject("gone", "gone", e)
        } catch (e: Exception) {
            call.reject(e.message ?: "failed", "failed", e)
        }
    }

    @PluginMethod
    fun exists(call: PluginCall) = answer(call) { JSObject().put("exists", files.exists(call.getString("id") ?: "")) }

    @PluginMethod
    fun read(call: PluginCall) = answer(call) {
        val id = call.getString("id") ?: ""
        val bytes = files.read(id, call.getLong("offset") ?: 0L, (call.getInt("length") ?: PIECE).coerceIn(1, PIECE))
        JSObject().put("data", Base64.encodeToString(bytes, Base64.NO_WRAP)).put("size", files.size(id))
    }

    // a save arrives in pieces, collected in a private file; nothing touches the real one until the last
    @PluginMethod
    fun writePiece(call: PluginCall) = answer(call) {
        val id = call.getString("id") ?: ""
        val first = call.getBoolean("first", false) == true
        val part = synchronized(writing) {
            if (first) writing.remove(id)?.delete()
            writing.getOrPut(id) { File.createTempFile("save-", ".part", context.cacheDir) }
        }
        FileOutputStream(part, true).use { it.write(Base64.decode(call.getString("data") ?: "", Base64.DEFAULT)) }
        if (call.getBoolean("last", false) == true) {
            synchronized(writing) { writing.remove(id) }
            try {
                files.replace(id, part)
            } finally {
                part.delete()
            }
        }
        JSObject()
    }

    companion object {
        const val PIECE = 4 * 1024 * 1024
    }
}
