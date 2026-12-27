// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.ui

import androidx.activity.compose.BackHandler
import androidx.activity.compose.LocalActivity
import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow

enum class Tab(val title: String, @DrawableRes val icon: Int) {
    Files(msg("Files"), R.drawable.lc_files),
    Tools(msg("Tools"), R.drawable.lc_wrench),
    Devices(msg("Computer"), R.drawable.lc_monitor_smartphone),
}

private enum class Screen { Main, Settings, Reader }

/** A message to show briefly (what the desktop shows as a toast). */
data class Notice(val text: String, val error: Boolean = false)

/**
 * The whole phone app. [state] comes from the engine and storage; [actions] does the work.
 * The page itself is drawn by the engine underneath, wherever [Actions.pageArea] says.
 */
@Composable
fun InkleafApp(
    state: UiState,
    actions: Actions,
    catalog: Catalog,
    dark: Boolean,
    notices: Flow<Notice> = emptyFlow(),
    /** the back button: true when the engine had a dialog of its own open and closed it */
    onBackToEngine: () -> Unit = {},
    /** a connected keyboard's shortcuts, which arrive at the activity */
    keys: Keys = remember { Keys() },
) {
    CompositionLocalProvider(
        LocalCatalog provides catalog,
        LocalLayoutDirection provides if (catalog.locale in RTL_LOCALES) LayoutDirection.Rtl else LayoutDirection.Ltr,
    ) {
        InkleafTheme(dark, state.highContrast) {
            val snackbar = remember { SnackbarHostState() }
            LaunchedEffect(notices) { notices.collect { snackbar.showSnackbar(it.text, duration = if (it.error || it.text.length > 60) SnackbarDuration.Long else SnackbarDuration.Short) } }
            Box(Modifier.fillMaxSize()) {
                when {
                    state.needsAgreement -> WelcomeScreen(actions)
                    state.askForFiles -> {
                        BackHandler { actions.skipFiles() }
                        FilesAccessScreen(actions)
                    }
                    else -> Main(state, actions, dark, keys)
                }
                if (state.needsAgreement) SystemBars(darkStatus = false, darkNavigation = false) else if (state.askForFiles) SystemBars(!dark, !dark)
                SnackbarHost(snackbar, Modifier.align(Alignment.BottomCenter).windowInsetsPadding(WindowInsets.navigationBars).padding(bottom = 72.dp))
            }
            // the editor's own dialogs sit on top; back closes them first
            BackHandler(state.engine.overlay) { onBackToEngine() }
        }
    }
}

@Composable
private fun Main(state: UiState, actions: Actions, dark: Boolean, keys: Keys) {
    var tab by rememberSaveable { mutableStateOf(Tab.Files) }
    var screen by rememberSaveable { mutableStateOf(Screen.Main) }
    var lastActive by remember { mutableStateOf<String?>(null) }

    // whenever a document is opened (from here, another app, or the computer), show it
    val active = state.engine.active
    LaunchedEffect(active) {
        if (active != null && active != lastActive) screen = Screen.Reader
        if (active == null && screen == Screen.Reader) screen = Screen.Main
        lastActive = active
    }
    BackHandler(screen != Screen.Main) { screen = Screen.Main }
    BackHandler(screen == Screen.Main && tab != Tab.Files) { tab = Tab.Files }

    val searchFocus = remember { FocusRequester() }
    val reading = screen == Screen.Reader
    // the clock and battery are dark on paper, and light on the reader's green bar
    SystemBars(darkStatus = !dark && (!reading || state.engine.overlay), darkNavigation = !dark)
    DisposableEffect(keys, state.engine, screen, tab) {
        keys.handler = { key ->
            shortcut(
                key, state.engine, reading, actions,
                onTab = { tab = it; screen = Screen.Main },
                onSearch = { if (screen == Screen.Main && tab != Tab.Devices) runCatching { searchFocus.requestFocus() }.isSuccess else false },
            )
        }
        onDispose { keys.handler = null }
    }

    val background = MaterialTheme.colorScheme.background
    AnimatedContent(screen, transitionSpec = { fadeIn() togetherWith fadeOut() }, label = "screen") { shown ->
        when (shown) {
            // the reader leaves its middle clear for the page drawn underneath
            Screen.Reader -> ReaderScreen(state, actions, onBack = { screen = Screen.Main })
            Screen.Settings -> Box(Modifier.fillMaxSize().background(background).ownTouches()) {
                SettingsScreen(state, actions, onBack = { screen = Screen.Main })
            }
            Screen.Main -> Column(Modifier.fillMaxSize().background(background).ownTouches()) {
                Box(Modifier.weight(1f)) {
                    when (tab) {
                        Tab.Files -> HomeScreen(
                            state, actions,
                            onSettings = { screen = Screen.Settings },
                            onOpenDoc = { doc ->
                                if (doc.id == state.engine.active) screen = Screen.Reader else actions.activate(doc.id)
                            },
                            searchFocus = searchFocus,
                        )
                        Tab.Tools -> ToolsScreen(state, onTool = { tool ->
                            // tools that work on a document need one; the engine asks for a file first if there isn't
                            actions.runTool(tool.command, needsDoc = !tool.standalone)
                        }, searchFocus = searchFocus)
                        Tab.Devices -> DevicesScreen(state, actions)
                    }
                }
                BottomBar(tab) { tab = it }
            }
        }
    }
}

@Composable
private fun BottomBar(current: Tab, onSelect: (Tab) -> Unit) {
    val scheme = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().background(scheme.surfaceContainer)) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(scheme.outlineVariant))
        Row(
            Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.navigationBars).padding(horizontal = 8.dp, vertical = 6.dp).selectableGroup(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            for (t in Tab.entries) {
                val on = t == current
                Column(
                    Modifier.weight(1f).choice(on, RoundedCornerShape(16.dp), Role.Tab) { onSelect(t) }.padding(vertical = 5.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Box(
                        Modifier.size(width = 62.dp, height = 32.dp).clip(CircleShape).background(if (on) scheme.primaryContainer else Color.Transparent),
                        contentAlignment = Alignment.Center,
                    ) {
                        Lc(t.icon, null, tint = if (on) scheme.onPrimaryContainer else scheme.onSurfaceVariant, size = 23.dp)
                    }
                    Spacer(Modifier.height(3.dp))
                    Text(
                        tr(t.title), color = if (on) scheme.onSurface else scheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis,
                        style = MaterialTheme.typography.labelMedium.copy(fontWeight = if (on) FontWeight.Bold else FontWeight.Medium),
                    )
                }
            }
        }
    }
}

/** Whether the phone's own icons, at the top and bottom of the screen, are drawn dark. */
@Composable
private fun SystemBars(darkStatus: Boolean, darkNavigation: Boolean) {
    val view = LocalView.current
    val window = LocalActivity.current?.window ?: return
    SideEffect {
        WindowCompat.getInsetsController(window, view).apply {
            isAppearanceLightStatusBars = darkStatus
            isAppearanceLightNavigationBars = darkNavigation
        }
    }
}
