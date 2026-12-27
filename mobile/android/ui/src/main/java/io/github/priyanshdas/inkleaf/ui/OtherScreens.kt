// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

// --- first run --------------------------------------------------------------------------------

/**
 * A first-run page: what it says scrolls when it has to (large text, a small phone); its buttons
 * stay in view at the bottom.
 */
@Composable
private fun FirstRunPage(modifier: Modifier, buttons: @Composable ColumnScope.() -> Unit, content: @Composable ColumnScope.() -> Unit) {
    Column(
        modifier.fillMaxSize().ownTouches().windowInsetsPadding(WindowInsets.statusBars).windowInsetsPadding(WindowInsets.navigationBars),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        BoxWithConstraints(Modifier.weight(1f), contentAlignment = Alignment.TopCenter) {
            Column(
                Modifier.verticalScroll(rememberScrollState()).heightIn(min = maxHeight).widthIn(max = 520.dp).fillMaxWidth().padding(horizontal = 28.dp, vertical = 24.dp),
                verticalArrangement = Arrangement.Center, content = content,
            )
        }
        Column(
            Modifier.widthIn(max = 520.dp).fillMaxWidth().padding(start = 28.dp, end = 28.dp, top = 8.dp, bottom = 16.dp),
            horizontalAlignment = Alignment.CenterHorizontally, content = buttons,
        )
    }
}

/** A second choice. Its edge is drawn strongly enough to see (Material's own is very faint). */
@Composable
private fun SecondButton(text: String, modifier: Modifier = Modifier, onClick: () -> Unit) =
    OutlinedButton(
        onClick, modifier.heightIn(min = 52.dp), shape = RoundedCornerShape(18.dp),
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outline),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = MaterialTheme.colorScheme.onSurface),
    ) { Text(text, style = MaterialTheme.typography.labelLarge, textAlign = TextAlign.Center) }

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun WelcomeScreen(actions: Actions) {
    val colors = Inkleaf.colors
    FirstRunPage(
        Modifier.background(colors.frame),
        buttons = {
            Button(
                onClick = actions::agree,
                modifier = Modifier.fillMaxWidth().heightIn(min = 58.dp),
                colors = ButtonDefaults.buttonColors(containerColor = colors.leaf, contentColor = androidx.compose.ui.graphics.Color(0xFF06261A)),
                shape = RoundedCornerShape(18.dp),
            ) { Text(tr("Agree and continue"), style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center) }
            Spacer(Modifier.height(8.dp))
            FlowRow(horizontalArrangement = Arrangement.Center) {
                for ((label, kind) in listOf(tr("Terms of use") to "terms", tr("Privacy policy") to "privacy")) {
                    TextButton({ actions.showLegal(kind) }, Modifier.heightIn(min = 48.dp)) {
                        Text(label, style = MaterialTheme.typography.labelLarge, color = colors.onFrame)
                    }
                }
            }
        },
    ) {
        LeafMark(76.dp)
        Spacer(Modifier.height(28.dp))
        Text(tr("Your PDFs, on your phone."), Modifier.semantics { heading() }, style = MaterialTheme.typography.displaySmall, color = colors.onFrame)
        Spacer(Modifier.height(14.dp))
        Text(tr("Edit, sign, fill and organise PDFs. Everything stays on this phone."), style = MaterialTheme.typography.bodyLarge, color = colors.onFrameMuted)
        Spacer(Modifier.height(26.dp))
        for ((icon, line) in listOf(
            R.drawable.lc_shield_check to tr("No account, no ads, no tracking."),
            R.drawable.lc_monitor_smartphone to tr("Send PDFs back and forth over your Wi-Fi"),
            R.drawable.lc_heart to tr("Free and open source"),
        )) {
            Row(Modifier.padding(vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Lc(icon, null, tint = colors.leaf, size = 23.dp)
                Spacer(Modifier.width(14.dp))
                Text(line, style = MaterialTheme.typography.bodyMedium, color = colors.onFrame)
            }
        }
    }
}

/** Right after the welcome: why Android is about to ask, what to press there, and two ways out. */
@Composable
fun FilesAccessScreen(actions: Actions) {
    val scheme = MaterialTheme.colorScheme
    FirstRunPage(
        Modifier.background(scheme.background),
        buttons = {
            Button(actions::allowAllFiles, Modifier.fillMaxWidth().heightIn(min = 58.dp), shape = RoundedCornerShape(18.dp)) {
                Text(tr("Show my PDFs"), style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
            }
            Spacer(Modifier.height(10.dp))
            SecondButton(tr("Choose a folder instead"), Modifier.fillMaxWidth(), actions::chooseFolder)
            Spacer(Modifier.height(4.dp))
            TextButton(actions::skipFiles, Modifier.heightIn(min = 48.dp)) { Text(tr("Not now"), style = MaterialTheme.typography.labelLarge) }
        },
    ) {
        Text(tr("See every PDF on this phone"), Modifier.semantics { heading() }, style = MaterialTheme.typography.displaySmall)
        Spacer(Modifier.height(14.dp))
        Text(tr("InkLeaf PDF can list all your PDFs, so you don’t have to look for them. Android asks for your permission first."), style = MaterialTheme.typography.bodyLarge, color = scheme.onSurfaceVariant)
        Spacer(Modifier.height(26.dp))
        // what to look for on Android's own screen, drawn the way it looks there
        val card = RoundedCornerShape(20.dp)
        Column(Modifier.fillMaxWidth().clip(card).background(scheme.surfaceContainer).contrastEdge(card).padding(18.dp)) {
            Text(tr("On the next screen, turn on the switch for InkLeaf PDF."), style = MaterialTheme.typography.titleSmall)
            Spacer(Modifier.height(14.dp))
            Row(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).border(1.dp, scheme.outline, RoundedCornerShape(14.dp)).padding(horizontal = 14.dp, vertical = 8.dp)
                    .clearAndSetSemantics {},
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.size(34.dp).clip(RoundedCornerShape(10.dp)).background(Inkleaf.colors.frame), contentAlignment = Alignment.Center) { LeafMark(20.dp) }
                Spacer(Modifier.width(12.dp))
                Text("InkLeaf PDF", Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
                Switch(true, null, colors = SwitchDefaults.colors(checkedTrackColor = scheme.primary))
            }
        }
        Spacer(Modifier.height(20.dp))
        Point(R.drawable.lc_shield_check, tr("InkLeaf PDF only looks for PDFs. The list is made on this phone and never leaves it."))
        Point(R.drawable.lc_history, tr("Changes are saved to the same file. The version from before is kept in Backups."))
    }
}

@Composable
private fun Point(icon: Int, text: String) {
    Row(Modifier.padding(vertical = 8.dp)) {
        Lc(icon, null, Modifier.padding(top = 1.dp), tint = MaterialTheme.colorScheme.primary, size = 23.dp)
        Spacer(Modifier.width(14.dp))
        Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

// --- phone ↔ computer -------------------------------------------------------------------------

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun DevicesScreen(state: UiState, actions: Actions, modifier: Modifier = Modifier) {
    val computer = state.computer
    val doc = state.engine.activeDoc
    Column(modifier.fillMaxSize()) {
        ScreenHeader(tr("Your computer"))
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(bottom = 24.dp)) {
            Text(
                tr("Files go straight between your devices over your Wi-Fi, encrypted. Nothing goes through the internet."),
                Modifier.padding(horizontal = EDGE),
                style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Spacer(Modifier.height(16.dp))
            if (computer == null) {
                Group {
                    Column(Modifier.padding(20.dp)) {
                        Text(tr("Connect to a computer"), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium)
                        Spacer(Modifier.height(4.dp))
                        Step(1, tr("On your computer, open InkLeaf PDF and choose Tools › Connect a Phone."))
                        Step(2, tr("Connect the phone to the same Wi-Fi as the computer."))
                        Step(3, tr("Tap the button below and scan the code on the computer’s screen."))
                        Spacer(Modifier.height(20.dp))
                        BigButton(R.drawable.lc_scan_line, tr("Scan the code")) { actions.run("link-pair") }
                    }
                }
            } else {
                Group {
                    ListRow(R.drawable.lc_monitor, computer.name, if (computer.online) tr("Connected") else tr("Not connected right now"))
                }
                Column(Modifier.padding(horizontal = EDGE)) {
                    Spacer(Modifier.height(16.dp))
                    BigButton(R.drawable.lc_send, if (doc != null) tr("Send “{name}”", "name" to doc.name) else tr("Open a PDF to send it"), enabled = doc != null) { actions.run("link-send") }
                    Spacer(Modifier.height(12.dp))
                    Text(
                        tr("Files you send arrive on the computer straight away. Files sent from the computer open here while InkLeaf PDF is open."),
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Spacer(Modifier.height(18.dp))
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        SecondButton(tr("Connect a different computer")) { actions.run("link-pair") }
                        SecondButton(tr("Remove")) { actions.forgetComputer(computer.id) }
                    }
                }
            }
        }
    }
}

@Composable
private fun BigButton(icon: Int, text: String, enabled: Boolean = true, onClick: () -> Unit) {
    Button(onClick, Modifier.fillMaxWidth().heightIn(min = 56.dp), enabled = enabled, shape = RoundedCornerShape(18.dp)) {
        Lc(icon, null, size = 20.dp)
        Spacer(Modifier.width(10.dp))
        Text(text, style = MaterialTheme.typography.labelLarge, textAlign = TextAlign.Center)
    }
}

@Composable
private fun Step(n: Int, text: String) {
    Row(Modifier.padding(top = 14.dp).semantics(mergeDescendants = true) {}) {
        Box(Modifier.size(26.dp).clip(CircleShape).background(MaterialTheme.colorScheme.secondaryContainer), contentAlignment = Alignment.Center) {
            Text("$n", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSecondaryContainer)
        }
        Spacer(Modifier.width(14.dp))
        Text(text, Modifier.weight(1f).padding(top = 1.dp), style = MaterialTheme.typography.bodyMedium)
    }
}

// --- settings ----------------------------------------------------------------------------------

@Composable
fun SettingsScreen(state: UiState, actions: Actions, onBack: () -> Unit) {
    Column(Modifier.fillMaxSize()) {
        // the title stays put, so the list never slides up under the clock and Back is always there
        ScreenHeader(tr("Settings"), leading = { IconTap(R.drawable.lc_arrow_left, tr("Back"), onClick = onBack) })
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).windowInsetsPadding(WindowInsets.navigationBars)) {
            SectionLabel(tr("Appearance"))
            Group {
                for ((choice, icon, label) in listOf(
                    Triple(ThemeChoice.System, R.drawable.lc_sun_moon, tr("Match system")),
                    Triple(ThemeChoice.Light, R.drawable.lc_sun, tr("Light")),
                    Triple(ThemeChoice.Dark, R.drawable.lc_moon, tr("Dark")),
                )) {
                    val on = state.theme == choice
                    Row(
                        Modifier.fillMaxWidth().choice(on, RoundedCornerShape(16.dp)) { actions.setTheme(choice) }.heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Lc(icon, null, tint = MaterialTheme.colorScheme.primary, size = 24.dp)
                        Spacer(Modifier.width(16.dp))
                        Text(label, Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
                        if (on) Lc(R.drawable.lc_check, null, tint = MaterialTheme.colorScheme.primary, size = 24.dp)
                    }
                }
                ListRow(R.drawable.lc_contrast, tr("High contrast"), tr("Stronger colours and clear outlines."), switch = state.highContrast) { actions.setHighContrast(!state.highContrast) }
                ListRow(R.drawable.lc_globe, tr("Language"), state.languageName) { actions.chooseLanguage() }
            }

            SectionLabel(tr("Files"))
            Group {
                ListRow(
                    R.drawable.lc_files, tr("PDFs on this phone"),
                    when (state.access) {
                        FileAccess.All -> tr("All of them are listed.")
                        FileAccess.Folder -> tr("Only the folder “{name}” is listed.", "name" to (state.folderName ?: ""))
                        FileAccess.None -> tr("Not listed. Tap to show them.")
                    },
                ) { actions.allowAllFiles() }
                if (state.access != FileAccess.All) ListRow(R.drawable.lc_folder, tr("Choose a folder…")) { actions.chooseFolder() }
                ListRow(R.drawable.lc_save, tr("Auto-save"), tr("Documents you’ve saved before are kept saved as you work."), switch = state.engine.autosave) { actions.run("toggle-autosave") }
                ListRow(R.drawable.lc_history, tr("Backups"), tr("Copies of documents from before they were saved over.")) { actions.run("open-backups") }
            }

            SectionLabel(tr("Tools"))
            Group {
                ListRow(R.drawable.lc_sparkles, tr("AI settings"), tr("Summarize, translate and ask questions with the AI you choose.")) { actions.run("ai-settings") }
                ListRow(R.drawable.lc_key_round, tr("My receive code"), tr("Let people lock PDFs just for you.")) { actions.run("receive-code") }
            }

            SectionLabel(tr("About"))
            Group {
                ListRow(R.drawable.lc_info, "InkLeaf PDF", tr("Version {version}", "version" to state.version))
                ListRow(R.drawable.lc_refresh_cw, tr("Check for updates")) { actions.run("check-updates") }
                ListRow(R.drawable.lc_heart, tr("Buy me a coffee"), tr("InkLeaf PDF is free. If it helps you, you can buy me a coffee on Ko-fi")) { actions.run("donate") }
                ListRow(R.drawable.lc_book_open, tr("Source code"), "github.com/priyanshdas/inkleaf") { actions.run("open-github") }
                ListRow(R.drawable.lc_alert_circle, tr("Report a problem")) { actions.run("report-problem") }
                ListRow(R.drawable.lc_file_text, tr("Terms of use")) { actions.showLegal("terms") }
                ListRow(R.drawable.lc_shield_check, tr("Privacy policy")) { actions.showLegal("privacy") }
            }
            Text(
                tr("Built by EPD (Priyansh Das). Licensed under the GNU GPL, version 3 or later: you’re free to use, study, share and change it."),
                Modifier.padding(EDGE), style = MaterialTheme.typography.bodySmall, color = Inkleaf.colors.muted,
            )
        }
    }
}
