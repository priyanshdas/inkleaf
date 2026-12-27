// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.KeyEvent
import android.view.KeyboardShortcutGroup
import android.view.KeyboardShortcutInfo
import android.view.Menu
import android.graphics.Color
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.runtime.collectAsState
import com.getcapacitor.BridgeActivity
import io.github.priyanshdas.inkleaf.ui.InkleafApp
import io.github.priyanshdas.inkleaf.ui.Key
import io.github.priyanshdas.inkleaf.ui.Keys
import io.github.priyanshdas.inkleaf.ui.SHORTCUTS
import io.github.priyanshdas.inkleaf.ui.ThemeChoice
import kotlinx.coroutines.Job

/**
 * Inkleaf on Android: native screens (Kotlin + Compose, in the ui module) on top, and the
 * editor engine underneath in Capacitor's web view. The reader leaves its middle clear, so the
 * page the engine draws shows through there and gets the touches; everywhere else the native
 * screens cover it. While one of the editor's own dialogs is open (the options of an advanced
 * tool, pairing with a computer), the native screens step aside so it can be used.
 */
class MainActivity : BridgeActivity() {
    private lateinit var screens: ComposeView
    private var linkWatch: Job? = null
    private val keys = Keys()

    // Android's own questions about files. Coming back from "All files access" needs no answer
    // here: onResume looks again anyway.
    private val pickFolder = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri -> if (uri != null) Engine.folderChosen(uri) }
    private val askStorage = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { answers ->
        // "don't ask again" was ticked: the app's own page in Settings is the only way left
        if (answers.values.any { !it } && PhoneFiles.OLD_PERMISSIONS.none { shouldShowRequestPermissionRationale(it) }) open(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
        Engine.refreshFiles()
    }

    private fun askForEverything() {
        if (Build.VERSION.SDK_INT < 30) return askStorage.launch(PhoneFiles.OLD_PERMISSIONS)
        // straight to Inkleaf's switch; a few phones only have the list of every app
        if (!open(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION)) runCatching { startActivity(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)) }
    }

    /** Opens one of Android's settings pages about this app. */
    private fun open(page: String): Boolean = runCatching { startActivity(Intent(page, Uri.parse("package:$packageName"))) }.isSuccess

    override fun onCreate(savedInstanceState: Bundle?) {
        registerPlugin(InkleafFilesPlugin::class.java)
        registerPlugin(EnginePlugin::class.java)
        registerPlugin(InkleafAiPlugin::class.java)
        registerPlugin(PhonePlugin::class.java)
        super.onCreate(savedInstanceState)
        // transparent bars; the screens say whether the icons on them are dark (see SystemBars)
        enableEdgeToEdge(SystemBarStyle.dark(Color.TRANSPARENT), SystemBarStyle.dark(Color.TRANSPARENT))

        Engine.attach(bridge.webView, resources.displayMetrics.density)
        Engine.askForEverything = ::askForEverything
        Engine.askForFolder = { runCatching { pickFolder.launch(null) } }
        Engine.useFiles(this)

        // the back button when nothing on screen wants it: leave the app but keep it running,
        // so open documents are still there when you come back
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                moveTaskToBack(true)
            }
        })

        screens = ComposeView(this).apply {
            setViewCompositionStrategy(ViewCompositionStrategy.DisposeOnViewTreeLifecycleDestroyed)
            setContent {
                val state by Engine.state.collectAsState()
                val catalog by Engine.catalog.collectAsState()
                val dark = when (state.theme) {
                    ThemeChoice.Light -> false
                    ThemeChoice.Dark -> true
                    ThemeChoice.System -> isSystemInDarkTheme()
                }
                // step aside while the editor shows a dialog of its own
                LaunchedEffect(state.engine.overlay) {
                    visibility = if (state.engine.overlay) View.INVISIBLE else View.VISIBLE
                }
                InkleafApp(state, Engine, catalog, dark, Engine.notices, onBackToEngine = Engine::back, keys = keys)
            }
        }
        (findViewById<ViewGroup>(android.R.id.content)).addView(
            screens, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )

        // a PDF opened with Inkleaf, or shared to it, from another app
        InkleafFilesPlugin.handleIntent(this, intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        InkleafFilesPlugin.handleIntent(this, intent)
    }

    override fun onResume() {
        super.onResume()
        linkWatch = Engine.watchLink()
        // something may have been downloaded, moved or allowed in the meantime
        Engine.refreshFiles()
    }

    // --- a connected keyboard ------------------------------------------------------------------

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0 && !event.isAltPressed && !event.isMetaPressed &&
            keys.press(Key(event.keyCode, event.isCtrlPressed, event.isShiftPressed))
        ) return true
        return super.dispatchKeyEvent(event)
    }

    /** Fills in the list Android shows with Meta+/ */
    override fun onProvideKeyboardShortcuts(data: MutableList<KeyboardShortcutGroup>, menu: Menu?, deviceId: Int) {
        super.onProvideKeyboardShortcuts(data, menu, deviceId)
        val catalog = Engine.catalog.value
        data += KeyboardShortcutGroup("InkLeaf PDF", SHORTCUTS.map {
            KeyboardShortcutInfo(catalog.translate(it.title), it.code, KeyEvent.META_CTRL_ON or if (it.shift) KeyEvent.META_SHIFT_ON else 0)
        })
    }

    override fun onPause() {
        linkWatch?.cancel()
        super.onPause()
    }
}
