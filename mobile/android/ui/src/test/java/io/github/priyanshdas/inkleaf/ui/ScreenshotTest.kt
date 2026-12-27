// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import com.github.takahirom.roborazzi.captureRoboImage
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

// Pictures of every screen, made without a phone:
//   ./gradlew :ui:testDebugUnitTest -Droborazzi.test.record=true
// They land in ui/build/shots/. The reader's page is drawn by the editor engine on a real
// phone; here a plain sheet stands in for it.

private val now = System.currentTimeMillis()
private val docs = listOf(
    OpenDoc("t1", "Invoice-2041.pdf", "library/Invoice-2041.pdf", dirty = false, pages = 3, saveState = "saved"),
    OpenDoc("t2", "Untitled.pdf", null, dirty = true, pages = 1, saveState = "new"),
)
private val sample = UiState(
    engine = EngineState(ready = true, docs = docs, active = "t1", page = 1, pages = 3, canUndo = true),
    recents = listOf(
        RecentFile("library/Invoice-2041.pdf", "Invoice-2041.pdf", now - 120_000),
        RecentFile("library/Lease agreement.pdf", "Lease agreement.pdf", now - 26 * 3_600_000),
        RecentFile("library/CV - Priyansh.pdf", "CV - Priyansh.pdf", now - 3 * 86_400_000),
        RecentFile("library/Menu draft.pdf", "Menu draft.pdf", now - 8 * 86_400_000),
    ),
    access = FileAccess.All,
    phoneFiles = listOf(
        PhoneFile("p1", "Boarding pass BLR-FCO.pdf", "Download", 182_000, now - 40 * 60_000),
        PhoneFile("p2", "Winter menu, final with prices and allergens (approved).pdf", "Documents", 2_460_000, now - 5 * 3_600_000),
        PhoneFile("library/Invoice-2041.pdf", "Invoice-2041.pdf", "Download", 96_000, now - 26 * 3_600_000),
        PhoneFile("p4", "Lease agreement.pdf", "WhatsApp Documents", 1_120_000, now - 3 * 86_400_000L),
        PhoneFile("p5", "CV - Priyansh.pdf", "Documents", 240_000, now - 8 * 86_400_000L),
        PhoneFile("p6", "Kitchen safety handbook.pdf", "Download", 18_700_000, now - 20 * 86_400_000L),
        PhoneFile("p7", "Electricity bill November.pdf", "Bills", 310_000, now - 31 * 86_400_000L),
        PhoneFile("p8", "Course syllabus.pdf", "College", 760_000, now - 60 * 86_400_000L),
    ),
    computer = LinkedComputer("pc", "Priyansh-Laptop", online = true),
    version = "3.0.0",
)
private val atHome = sample.copy(engine = sample.engine.copy(active = null, docs = docs.take(1)))

@RunWith(RobolectricTestRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w411dp-h891dp-xxhdpi")
class ScreenshotTest {
    private fun shot(name: String, dark: Boolean = false, content: @Composable () -> Unit) =
        captureRoboImage("build/shots/$name.png") { InkleafTheme(dark) { content() } }

    private val none = object : Actions {}

    @Composable
    private fun App(state: UiState, dark: Boolean = false, catalog: Catalog = Catalog.English) = InkleafApp(state, none, catalog, dark)

    /** One screen on its own, on the app's background. */
    @Composable
    private fun On(content: @Composable () -> Unit) = Box(Modifier.fillMaxSize().background(androidx.compose.material3.MaterialTheme.colorScheme.background)) { content() }

    @Test fun welcome() = shot("01-welcome") { App(sample.copy(needsAgreement = true)) }

    @Test fun files() = shot("02-files-access") { App(sample.copy(askForFiles = true)) }

    @Test fun home() = shot("03-home") { App(atHome) }

    @Test fun homeDark() = shot("04-home-dark", dark = true) { App(atHome, dark = true) }

    @Test fun homeNoAccess() = shot("05-home-no-access") { App(atHome.copy(access = FileAccess.None, phoneFiles = null)) }

    @Test fun homeUnsaved() = shot("06-home-unsaved") { App(atHome.copy(engine = atHome.engine.copy(docs = docs))) }

    @Test fun tools() = shot("07-tools") { On { ToolsScreen(sample, {}) } }

    @Test fun devices() = shot("08-computer") { On { DevicesScreen(sample, none) } }

    @Test fun devicesNone() = shot("09-computer-none") { On { DevicesScreen(sample.copy(computer = null), none) } }

    @Test fun settings() = shot("10-settings") { On { SettingsScreen(sample, none) {} } }

    @Test fun reader() = shot("11-reader") { Reader(sample) }

    @Test fun readerEditing() = shot("12-reader-draw") { Reader(sample.copy(engine = sample.engine.copy(tool = "pen")), editing = EditTab.Annotate) }

    @Test fun readerText() = shot("13-reader-text") { Reader(sample.copy(engine = sample.engine.copy(tool = "text")), editing = EditTab.Text) }

    @Test fun readerStamp() = shot("14-reader-stamp") { Reader(sample.copy(engine = sample.engine.copy(tool = "stamp")), editing = EditTab.Sign) }

    @Test fun readerPages() = shot("15-reader-pages") { Reader(sample, editing = EditTab.Pages) }

    @Test fun readerSelection() = shot("16-reader-selected") { Reader(sample.copy(engine = sample.engine.copy(selection = "text"))) }

    @Test fun readerDark() = shot("17-reader-dark", dark = true) { Reader(sample.copy(engine = sample.engine.copy(tool = "pen")), editing = EditTab.Annotate) }

    @Test fun contrastHome() = shot("20-contrast-home") { App(atHome.copy(highContrast = true)) }

    @Test fun contrastHomeDark() = shot("21-contrast-home-dark", dark = true) { App(atHome.copy(highContrast = true), dark = true) }

    @Test fun contrastReader() = captureRoboImage("build/shots/22-contrast-reader.png") {
        InkleafTheme(dark = false, highContrast = true) { Reader(sample.copy(engine = sample.engine.copy(tool = "pen")), editing = EditTab.Annotate) }
    }

    // the phone's largest text size
    @Test @Config(fontScale = 2f) fun bigWelcome() = shot("30-big-welcome") { App(sample.copy(needsAgreement = true)) }

    @Test @Config(fontScale = 2f) fun bigFiles() = shot("31-big-files-access") { App(sample.copy(askForFiles = true)) }

    @Test @Config(fontScale = 2f) fun bigHome() = shot("32-big-home") { App(atHome) }

    @Test @Config(fontScale = 2f) fun bigTools() = shot("33-big-tools") { On { ToolsScreen(sample, {}) } }

    @Test @Config(fontScale = 2f) fun bigReader() = shot("34-big-reader") { Reader(sample) }

    @Test @Config(fontScale = 2f) fun bigReaderEditing() = shot("35-big-reader-draw") { Reader(sample.copy(engine = sample.engine.copy(tool = "pen")), editing = EditTab.Annotate) }

    @Test @Config(fontScale = 2f) fun bigSettings() = shot("36-big-settings") { On { SettingsScreen(sample, none) {} } }

    @Test @Config(qualifiers = "w1100dp-h700dp-land-xhdpi") fun tabletHome() = shot("40-tablet-home") { App(atHome) }

    @Test @Config(qualifiers = "w1100dp-h700dp-land-xhdpi") fun tabletTools() = shot("41-tablet-tools") { On { ToolsScreen(sample, {}) } }

    @Test @Config(qualifiers = "w320dp-h533dp-xhdpi") fun smallFiles() = shot("42-small-files-access") { App(sample.copy(askForFiles = true)) }

    /** A language's real catalog, the same file the editor uses. */
    private fun catalog(code: String): Catalog {
        val json = org.json.JSONObject(java.io.File("../../../src/renderer/i18n/$code.json").readText()).getJSONObject("strings")
        return Catalog(code, json.keys().asSequence().associateWith { json.getString(it) })
    }

    @Test fun hindi() = shot("50-home-hindi") { App(atHome, catalog = catalog("hi")) }

    @Test fun german() = shot("51-files-access-german") { App(sample.copy(askForFiles = true), catalog = catalog("de")) }

    @Test fun arabicHome() = shot("52-home-arabic") { App(atHome, catalog = catalog("ar")) }

    @Test fun arabicReader() = shot("53-reader-arabic") {
        androidx.compose.runtime.CompositionLocalProvider(LocalCatalog provides catalog("ar"),
            androidx.compose.ui.platform.LocalLayoutDirection provides androidx.compose.ui.unit.LayoutDirection.Rtl) {
            Reader(sample, editing = EditTab.Annotate)
        }
    }

    /** The reader over a stand-in page, the way the engine draws it underneath. */
    @Composable
    private fun Reader(state: UiState, editing: EditTab? = null) {
        Box(Modifier.fillMaxSize().background(Inkleaf.colors.reader)) {
            Box(Modifier.fillMaxSize().padding(start = 26.dp, end = 26.dp, top = 130.dp, bottom = 150.dp).background(Color.White))
            ReaderScreen(state, none, startEditing = editing) {}
        }
    }
}
