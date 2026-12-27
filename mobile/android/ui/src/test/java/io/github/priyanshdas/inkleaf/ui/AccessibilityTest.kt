// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.ui

import android.view.KeyEvent
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.state.ToggleableState
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotDisplayed
import androidx.compose.ui.test.assertIsSelected
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/** What people who can't see the screen well, can't touch it precisely, or don't touch it at all rely on. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w411dp-h891dp-xxhdpi")
class AccessibilityTest {
    @get:Rule val rule = createComposeRule()

    private val asked = mutableListOf<String>()
    private val actions = object : Actions {
        override fun openFile() { asked += "open" }
        override fun save() { asked += "save" }
        override fun undo() { asked += "undo" }
        override fun redo() { asked += "redo" }
        override fun goToPage(page: Int) { asked += "page $page" }
        override fun run(command: String) { asked += command }
        override fun openPhoneFile(id: String) { asked += "file $id" }
        override fun setHighContrast(on: Boolean) { asked += "contrast $on" }
        override fun allowAllFiles() { asked += "allow" }
        override fun skipFiles() { asked += "skip" }
    }
    private val doc = OpenDoc("t1", "Invoice.pdf", "library/Invoice.pdf", dirty = false, pages = 3, saveState = "saved")
    private val reading = UiState(
        engine = EngineState(ready = true, docs = listOf(doc), active = "t1", page = 2, pages = 3, tool = "pen", canUndo = true),
        recents = listOf(RecentFile("library/Invoice.pdf", "Invoice.pdf", 1)),
        access = FileAccess.All,
        phoneFiles = listOf(PhoneFile("phone:/a/Menu.pdf", "Menu.pdf", "Download", 1000, 2000), PhoneFile("phone:/a/Lease.pdf", "Lease.pdf", "Home", 5000, 1000)),
        computer = LinkedComputer("pc", "Laptop", online = true),
    )
    private val home = reading.copy(engine = reading.engine.copy(active = null, docs = emptyList()))

    private fun show(content: @Composable () -> Unit) = rule.setContent { InkleafTheme(false) { content() } }

    private fun name(node: SemanticsNode): String {
        val c = node.config
        return (c.getOrNull(SemanticsProperties.ContentDescription).orEmpty() + c.getOrNull(SemanticsProperties.Text).orEmpty().map { it.text }).joinToString(" ").trim()
    }

    /** Everything to press on the screen has a name to read out, and room for a finger. */
    private fun check(screen: String) {
        rule.waitForIdle()
        val nodes = rule.onAllNodes(hasClickAction()).fetchSemanticsNodes()
        assertTrue("$screen has something to press", nodes.isNotEmpty())
        val least = with(rule.density) { 47.5.toFloat() * density }
        for (n in nodes) {
            assertTrue("$screen: something to press has no name (${n.config})", name(n).isNotEmpty())
            // touch bounds, whole even where a list cuts the last row off
            assertTrue("$screen: “${name(n)}” is only ${n.size} px", n.size.width >= least && n.size.height >= least)
        }
    }

    @Test fun welcome() { show { WelcomeScreen(actions) }; check("Welcome") }
    @Test fun filesAccess() { show { FilesAccessScreen(actions) }; check("Files access") }
    @Test fun files() { show { HomeScreen(home, actions, {}, {}) }; check("Files") }
    @Test fun filesWithoutAccess() { show { HomeScreen(home.copy(access = FileAccess.None, phoneFiles = null), actions, {}, {}) }; check("Files, no access") }
    @Test fun tools() { show { ToolsScreen(home, {}) }; check("Tools") }
    @Test fun computer() { show { DevicesScreen(reading, actions) }; check("Computer") }
    @Test fun settings() { show { SettingsScreen(reading, actions) {} }; check("Settings") }
    @Test fun reader() { show { ReaderScreen(reading, actions) {} }; check("Reader") }
    @Test fun annotate() { show { ReaderScreen(reading, actions, EditTab.Annotate) {} }; check("Annotate") }
    @Test fun text() { show { ReaderScreen(reading.copy(engine = reading.engine.copy(tool = "text")), actions, EditTab.Text) {} }; check("Text") }
    @Test fun stamp() { show { ReaderScreen(reading.copy(engine = reading.engine.copy(tool = "stamp")), actions, EditTab.Sign) {} }; check("Stamp") }
    @Test fun pages() { show { ReaderScreen(reading, actions, EditTab.Pages) {} }; check("Pages") }

    @Test fun chosenThingsSaySo() {
        show { ReaderScreen(reading, actions, EditTab.Annotate) {} }
        rule.onNodeWithText("Annotate").assertIsSelected()
        rule.onNodeWithText("Draw").assertIsSelected()
        // colours are named, not just shown
        rule.onNodeWithContentDescription("Dark blue").assertIsSelected()
    }

    @Test fun thePageCanBeTurnedWithoutTouchingThePage() {
        show { ReaderScreen(reading, actions) {} }
        val pill = rule.onNodeWithContentDescription("Page 2 of 3").fetchSemanticsNode()
        val turns = pill.config[SemanticsActions.CustomActions]
        assertEquals(listOf("Next page", "Previous page"), turns.map { it.label })
        turns.forEach { it.action() }
        assertEquals(listOf("page 3", "page 1"), asked)
    }

    @Test fun switchesAreSwitches() {
        show { SettingsScreen(reading, actions) {} }
        val row = rule.onNodeWithText("High contrast").fetchSemanticsNode()
        assertEquals(ToggleableState.Off, row.config[SemanticsProperties.ToggleableState])
        rule.onNodeWithText("High contrast").performClick()
        assertEquals(listOf("contrast true"), asked)
    }

    @Test fun screensHaveHeadings() {
        show { SettingsScreen(reading, actions) {} }
        val headings = rule.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading)).fetchSemanticsNodes().map(::name)
        assertEquals(listOf("Settings", "Appearance", "Files", "Tools", "About"), headings)
    }

    @Test fun theTitleAndBackStayWhenSettingsIsScrolled() {
        show { SettingsScreen(reading, actions) { asked += "back" } }
        val before = rule.onNodeWithText("Settings").fetchSemanticsNode().boundsInRoot
        rule.onNodeWithText("Privacy policy").performScrollTo().assertIsDisplayed()
        rule.onNodeWithText("Appearance").assertIsNotDisplayed()
        assertEquals(before, rule.onNodeWithText("Settings").fetchSemanticsNode().boundsInRoot)
        rule.onNodeWithContentDescription("Back").assertIsDisplayed().performClick()
        assertEquals(listOf("back"), asked)
    }

    // --- first launch -------------------------------------------------------------------------------

    @Test fun firstLaunchAsksThenShowsThePdfs() {
        val state = androidx.compose.runtime.mutableStateOf(home.copy(access = FileAccess.None, phoneFiles = null, askForFiles = true))
        rule.setContent { InkleafApp(state.value, actions, Catalog.English, dark = false) }
        rule.onNodeWithText("Show my PDFs").performClick()
        assertEquals(listOf("allow"), asked)
        // back from Android's settings with access: the phone's PDFs are the first thing there
        state.value = home
        rule.onNodeWithText("Menu").performClick()
        assertEquals("file phone:/a/Menu.pdf", asked.last())
    }

    // --- keyboard -------------------------------------------------------------------------------------

    @Test fun shortcutsWhileReading() {
        fun press(code: Int, ctrl: Boolean = true, shift: Boolean = false, engine: EngineState = reading.engine, open: Boolean = true) =
            shortcut(Key(code, ctrl, shift), engine, open, actions, {}, { asked += "search"; true })
        assertTrue(press(KeyEvent.KEYCODE_S))
        assertTrue(press(KeyEvent.KEYCODE_Z))
        assertTrue(press(KeyEvent.KEYCODE_Z, shift = true))
        assertTrue(press(KeyEvent.KEYCODE_F))
        assertTrue(press(KeyEvent.KEYCODE_PAGE_DOWN, ctrl = false))
        assertEquals(listOf("save", "undo", "redo", "find", "page 3"), asked)
        asked.clear()
        // on the Files tab they mustn't touch a document out of sight; Ctrl+F searches the list
        assertFalse(press(KeyEvent.KEYCODE_Z, open = false))
        assertFalse(press(KeyEvent.KEYCODE_S, open = false))
        assertTrue(press(KeyEvent.KEYCODE_F, open = false))
        // and typing on the page, or in one of the editor's dialogs, is left alone
        assertFalse(press(KeyEvent.KEYCODE_Z, engine = reading.engine.copy(editingText = true)))
        assertFalse(press(KeyEvent.KEYCODE_O, engine = reading.engine.copy(overlay = true)))
        assertEquals(listOf("search"), asked)
    }

    // --- contrast --------------------------------------------------------------------------------------

    private fun ratio(a: Color, b: Color): Float {
        val (hi, lo) = listOf(a.luminance(), b.luminance()).sortedDescending()
        return (hi + 0.05f) / (lo + 0.05f)
    }

    @Test fun textAndEdgesStandOut() {
        for (dark in listOf(false, true)) for (high in listOf(false, true)) {
            val (m, c) = inkleafColors(dark, high)
            val text = if (high) 7f else 4.5f
            for ((what, pair) in mapOf(
                "text" to (m.onBackground to m.background), "text on a sheet" to (m.onSurface to m.surfaceContainer),
                "small print" to (m.onSurfaceVariant to m.background), "small print on a sheet" to (m.onSurfaceVariant to m.surfaceContainer),
                "muted" to (c.muted to m.background), "muted in the search box" to (c.muted to m.surfaceContainer),
                "a button" to (m.onPrimary to m.primary), "a link" to (m.primary to m.background), "an open tab" to (m.primary to m.surfaceContainer),
                "a chosen pill" to (m.onPrimaryContainer to m.primaryContainer), "a tool" to (m.onSecondaryContainer to m.secondaryContainer),
                "the green bar" to (c.onFrame to c.frame), "the green bar's small print" to (c.onFrameMuted to c.frame),
            )) assertTrue("$what (dark $dark, high contrast $high) is only ${ratio(pair.first, pair.second)}", ratio(pair.first, pair.second) >= text)
            for (behind in listOf(m.background, m.surfaceContainer)) {
                assertTrue("edges (dark $dark, high $high) are only ${ratio(m.outline, behind)}", ratio(m.outline, behind) >= 3f)
            }
        }
    }
}
