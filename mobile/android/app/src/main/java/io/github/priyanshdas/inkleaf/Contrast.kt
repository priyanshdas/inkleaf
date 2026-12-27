// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf

import android.app.UiModeManager
import android.content.Context
import android.os.Build
import android.provider.Settings

/** High contrast: Inkleaf's own switch, or until that's been touched, whatever the phone is set to. */
object Contrast {
    private fun prefs(context: Context) = context.getSharedPreferences("look", Context.MODE_PRIVATE)

    fun choose(context: Context, on: Boolean) = prefs(context).edit().putBoolean("contrast", on).apply()

    fun wanted(context: Context): Boolean =
        if (prefs(context).contains("contrast")) prefs(context).getBoolean("contrast", false) else phoneWantsIt(context)

    private fun phoneWantsIt(context: Context): Boolean {
        // Android 14's "Contrast" setting (standard, medium, high), and the older "High contrast text"
        val level = if (Build.VERSION.SDK_INT >= 34) context.getSystemService(UiModeManager::class.java)?.contrast ?: 0f else 0f
        val text = runCatching { Settings.Secure.getInt(context.contentResolver, "high_text_contrast_enabled", 0) == 1 }.getOrDefault(false)
        return level >= 0.5f || text
    }
}
