// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.ui

import androidx.annotation.DrawableRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlin.math.roundToInt

/** The parts of the edit sheet. */
enum class EditTab(val title: String) { Annotate(msg("Annotate")), Text(msg("Text")), Sign(msg("Sign")), Pages(msg("Pages")) }

private data class ToolButton(val tool: String, val title: String, @DrawableRes val icon: Int)

private val TOOLS = mapOf(
    EditTab.Annotate to listOf(
        ToolButton("pen", msg("Draw"), R.drawable.lc_pen_line),
        ToolButton("highlight", msg("Highlight"), R.drawable.lc_highlighter),
        ToolButton("rect", msg("Rectangle"), R.drawable.lc_square),
        ToolButton("ellipse", msg("Ellipse"), R.drawable.lc_circle),
        ToolButton("arrow", msg("Arrow"), R.drawable.lc_move_up_right),
        ToolButton("line", msg("Line"), R.drawable.lc_minus),
        ToolButton("note", msg("Comment"), R.drawable.lc_message_square),
        ToolButton("eraser", msg("Erase"), R.drawable.lc_eraser),
        ToolButton("whiteout", msg("White-out"), R.drawable.lc_rectangle_horizontal),
        ToolButton("redact", msg("Redact"), R.drawable.lc_eye_off),
    ),
    EditTab.Text to listOf(
        ToolButton("text", msg("Add text"), R.drawable.lc_type),
        ToolButton("edit-text", msg("Edit text"), R.drawable.lc_text_cursor_input),
        ToolButton("field", msg("Form field"), R.drawable.lc_text_cursor),
    ),
    EditTab.Sign to listOf(
        ToolButton("sign", msg("Sign"), R.drawable.lc_signature),
        ToolButton("stamp", msg("Stamp"), R.drawable.lc_stamp),
        ToolButton("image", msg("Image"), R.drawable.lc_image),
    ),
)

// the same colours as the desktop's options panel (src/renderer/styles.ts)
private val INK_COLORS = listOf("#1a1a1a", "#1d3f91", "#2b7bd6", "#1f8a5b", "#d1345b", "#e8590c", "#7c3aed", "#ffffff")
private val HIGHLIGHT_COLORS = listOf("#ffe169", "#b8f28b", "#9fe3ff", "#ffb3d1", "#ffc37a")
private val NOTE_COLORS = listOf("#ffd166", "#9be38a", "#8fd3ff", "#ffadc8", "#c9b6ff")
private val STAMP_COLORS = listOf("#1f8a5b", "#1d3f91", "#c4314b", "#b9620f", "#555555")
private val STAMPS = listOf("APPROVED", "PAID", "RECEIVED", "REVIEWED", "REJECTED", "CONFIDENTIAL", "DRAFT", "VOID")

@Composable
fun ReaderScreen(state: UiState, actions: Actions, startEditing: EditTab? = null, onBack: () -> Unit) {
    val engine = state.engine
    val doc = engine.activeDoc ?: return
    val colors = Inkleaf.colors
    var editing by remember { mutableStateOf(startEditing != null) }
    var tab by remember { mutableStateOf(startEditing ?: EditTab.Annotate) }

    // closing the sheet goes back to plain reading
    val stopEditing = {
        editing = false
        if (engine.tool != "select") actions.setTool("select")
        actions.deselect()
    }
    DisposableEffect(Unit) { onDispose { actions.hidePage() } }

    Column(Modifier.fillMaxSize()) {
        ReaderBar(doc, engine, actions, onBack)
        Box(
            Modifier
                .weight(1f)
                .fillMaxWidth()
                // the page itself is drawn underneath, by the editor engine, in exactly this space
                .onGloballyPositioned { c ->
                    val r = c.boundsInWindow()
                    actions.pageArea(r.left.roundToInt(), r.top.roundToInt(), r.right.roundToInt(), r.bottom.roundToInt())
                },
        ) {
            if (engine.selection != null && !engine.editingText) {
                SelectionBar(engine.selection, actions, Modifier.align(Alignment.TopCenter).padding(top = 12.dp))
            }
            if (engine.pages > 0) PagePill(engine, actions, Modifier.align(Alignment.BottomCenter).padding(bottom = 8.dp)) { editing = true; tab = EditTab.Pages }
            if (engine.busy != null) BusyChip(engine.busy, Modifier.align(Alignment.TopCenter).padding(top = 12.dp))
        }
        AnimatedVisibility(editing, enter = expandVertically() + fadeIn(), exit = shrinkVertically() + fadeOut()) {
            EditSheet(state, tab, { tab = it }, actions, onDone = stopEditing)
        }
        if (!editing) ReaderActions(actions) { tab = it; editing = true }
    }
}

/** What people come to do with an open document, in words as well as pictures. */
@Composable
private fun ReaderActions(actions: Actions, onEdit: (EditTab) -> Unit) {
    val scheme = MaterialTheme.colorScheme
    Column(Modifier.fillMaxWidth().background(scheme.surfaceContainer).ownTouches()) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(scheme.outlineVariant))
        Row(Modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.navigationBars).padding(horizontal = 8.dp, vertical = 6.dp)) {
            for ((icon, label, run) in listOf<Triple<Int, String, () -> Unit>>(
                Triple(R.drawable.lc_pencil, tr("Edit")) { onEdit(EditTab.Annotate) },
                Triple(R.drawable.lc_signature, tr("Sign")) { onEdit(EditTab.Sign) },
                Triple(R.drawable.lc_layout_grid, tr("Pages")) { onEdit(EditTab.Pages) },
                Triple(R.drawable.lc_message_circle_question, tr("Ask")) { actions.run("ai-ask") },
            )) {
                Column(
                    Modifier.weight(1f).press(RoundedCornerShape(16.dp), onClick = run).padding(vertical = 8.dp, horizontal = 2.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Lc(icon, null, tint = scheme.primary, size = 24.dp)
                    Spacer(Modifier.height(4.dp))
                    Text(label, style = MaterialTheme.typography.labelMedium, color = scheme.onSurface, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}

/**
 * "2 / 14". Tapping it shows the pages; screen readers hear it as a sentence, are told when it
 * changes, and can turn the page from its actions menu.
 */
@Composable
private fun PagePill(engine: EngineState, actions: Actions, modifier: Modifier, onPages: () -> Unit) {
    val colors = Inkleaf.colors
    val spoken = tr("Page {page} of {total}", "page" to engine.page, "total" to engine.pages)
    val next = tr("Next page")
    val previous = tr("Previous page")
    Box(
        modifier.press(CircleShape, ring = colors.leaf, onClick = onPages).semantics {
            contentDescription = spoken
            liveRegion = LiveRegionMode.Polite
            customActions = listOfNotNull(
                CustomAccessibilityAction(next) { actions.goToPage(engine.page + 1); true }.takeIf { engine.page < engine.pages },
                CustomAccessibilityAction(previous) { actions.goToPage(engine.page - 1); true }.takeIf { engine.page > 1 },
            )
        },
        contentAlignment = Alignment.Center,
    ) {
        Text(
            // kept left to right, so "1 / 3" doesn't read "3 / 1" in Arabic or Hebrew
            "\u2066${engine.page} / ${engine.pages}\u2069",
            Modifier.clip(CircleShape).background(colors.frame.copy(alpha = 0.92f)).padding(horizontal = 16.dp, vertical = 6.dp).clearAndSetSemantics {},
            style = MaterialTheme.typography.labelLarge, color = colors.onFrame,
        )
    }
}

@Composable
private fun ReaderBar(doc: OpenDoc, engine: EngineState, actions: Actions, onBack: () -> Unit) {
    val colors = Inkleaf.colors
    var menu by remember { mutableStateOf(false) }
    Row(
        Modifier
            .fillMaxWidth()
            .background(colors.frame)
            .ownTouches()
            .windowInsetsPadding(WindowInsets.statusBars)
            .heightIn(min = 64.dp)
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        BarTap(R.drawable.lc_arrow_left, tr("Back"), onClick = onBack)
        Column(Modifier.weight(1f).padding(horizontal = 4.dp, vertical = 6.dp)) {
            Text(doc.name.removeSuffix(".pdf"), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleMedium, color = colors.onFrame, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(saveLabel(doc.saveState), style = MaterialTheme.typography.bodySmall, color = colors.onFrameMuted, maxLines = 1)
        }
        // only once there's something to undo: until then it's one less thing to look at
        if (engine.canUndo || engine.canRedo) {
            BarTap(R.drawable.lc_undo_2, tr("Undo"), enabled = engine.canUndo, onClick = actions::undo)
            BarTap(R.drawable.lc_redo_2, tr("Redo"), enabled = engine.canRedo, onClick = actions::redo)
        }
        Box {
            BarTap(R.drawable.lc_ellipsis_vertical, tr("More"), onClick = { menu = true })
            DropdownMenu(menu, { menu = false }) {
                val item = @Composable { icon: Int, label: String, run: () -> Unit ->
                    DropdownMenuItem(text = { Text(label, style = MaterialTheme.typography.bodyMedium) }, leadingIcon = { Lc(icon, null, size = 22.dp) }, onClick = { menu = false; run() })
                }
                item(R.drawable.lc_save, tr("Save")) { actions.save() }
                item(R.drawable.lc_share_2, tr("Share…")) { actions.run("share") }
                item(R.drawable.lc_download, tr("Save a copy…")) { actions.run("save-as") }
                item(R.drawable.lc_qr_code, tr("Share securely…")) { actions.run("secure-share") }
                item(R.drawable.lc_send, tr("Send to computer")) { actions.run("link-send") }
                item(R.drawable.lc_printer, tr("Print…")) { actions.run("print") }
                item(R.drawable.lc_search, tr("Find")) { actions.run("find") }
                item(R.drawable.lc_contrast, tr("Enhance pages")) { actions.run("enhance") }
                item(R.drawable.lc_maximize_2, tr("Fit width")) { actions.run("zoom-fit-width") }
                item(R.drawable.lc_x, tr("Close")) { actions.close(doc.id, discard = false) }
            }
        }
    }
}

/** An icon button on the deep green bars. */
@Composable
private fun BarTap(@DrawableRes icon: Int, label: String, enabled: Boolean = true, onClick: () -> Unit) =
    IconTap(icon, label, enabled = enabled, tint = Inkleaf.colors.onFrame, ring = Inkleaf.colors.leaf, onClick = onClick)

@Composable
internal fun saveLabel(state: String): String = when (state) {
    "saved" -> tr("Saved")
    "saving" -> tr("Saving…")
    "new" -> tr("Not saved yet")
    "error" -> tr("Couldn’t auto-save")
    else -> tr("Not saved")
}

/** What you can do with the mark you've tapped. */
@Composable
private fun SelectionBar(kind: String, actions: Actions, modifier: Modifier) {
    val colors = Inkleaf.colors
    Row(
        modifier
            .shadow(8.dp, RoundedCornerShape(18.dp))
            .clip(RoundedCornerShape(18.dp))
            .background(colors.frame)
            .padding(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (kind == "text" || kind == "replace") BarTap(R.drawable.lc_pencil, tr("Edit text"), onClick = actions::editText)
        BarTap(R.drawable.lc_copy, tr("Duplicate"), onClick = actions::duplicate)
        BarTap(R.drawable.lc_trash_2, tr("Delete"), onClick = actions::deleteSelection)
        Box(Modifier.width(1.dp).height(24.dp).background(colors.onFrame.copy(alpha = 0.2f)))
        BarTap(R.drawable.lc_check, tr("Done"), onClick = actions::deselect)
    }
}

@Composable
private fun BusyChip(text: String, modifier: Modifier) {
    val colors = Inkleaf.colors
    Row(
        modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }.clip(RoundedCornerShape(24.dp)).background(colors.frame).padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        androidx.compose.material3.CircularProgressIndicator(Modifier.size(16.dp), color = colors.leaf, strokeWidth = 2.dp)
        Spacer(Modifier.width(10.dp))
        Text(text, style = MaterialTheme.typography.labelLarge, color = colors.onFrame, maxLines = 2)
    }
}

// --- the edit sheet ----------------------------------------------------------------------------
// On paper, not green: the page above it stays the thing to look at.

@Composable
fun EditSheet(state: UiState, tab: EditTab, onTab: (EditTab) -> Unit, actions: Actions, onDone: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val engine = state.engine
    val sheet = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp)
    Column(
        Modifier
            .fillMaxWidth()
            .shadow(12.dp, sheet)
            .clip(sheet)
            .background(scheme.surfaceContainer)
            .contrastEdge(sheet)
            .ownTouches()
            .windowInsetsPadding(WindowInsets.navigationBars)
            // very large text can need more room than the screen has: the page keeps at least half
            .heightIn(max = (LocalConfiguration.current.screenHeightDp * 0.55f).dp)
            .verticalScroll(rememberScrollState())
            .padding(start = 12.dp, end = 12.dp, top = 8.dp, bottom = 12.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()).selectableGroup()) {
                for (t in EditTab.entries) {
                    val on = t == tab
                    Column(
                        Modifier.width(IntrinsicSize.Max).choice(on, RoundedCornerShape(12.dp), Role.Tab) { onTab(t) }.padding(horizontal = 10.dp),
                        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center,
                    ) {
                        Text(tr(t.title), Modifier.padding(top = 11.dp, bottom = 7.dp), style = MaterialTheme.typography.labelLarge, color = if (on) scheme.primary else scheme.onSurfaceVariant, maxLines = 1)
                        // a line under the open one: it shows without relying on colour
                        Box(Modifier.fillMaxWidth().height(3.dp).clip(CircleShape).background(if (on) scheme.primary else Color.Transparent))
                        Spacer(Modifier.height(4.dp))
                    }
                }
            }
            Spacer(Modifier.width(4.dp))
            Box(Modifier.press(CircleShape, onClick = onDone), contentAlignment = Alignment.Center) {
                Text(tr("Done"), Modifier.clip(CircleShape).background(scheme.primary).padding(horizontal = 16.dp, vertical = 8.dp), style = MaterialTheme.typography.labelLarge, color = scheme.onPrimary)
            }
        }
        Spacer(Modifier.height(8.dp))
        if (tab == EditTab.Pages) {
            PagesPanel(state, actions)
        } else {
            Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).selectableGroup(), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                for (b in TOOLS.getValue(tab)) {
                    ToolTile(b, on = engine.tool == b.tool) { actions.setTool(if (engine.tool == b.tool) "select" else b.tool) }
                }
            }
            ToolOptions(engine, actions)
        }
    }
}

/** A tool to pick ([on] says whether it's in hand), or with [on] left out, something to do once. */
@Composable
private fun ToolTile(b: ToolButton, on: Boolean? = null, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(16.dp)
    val inner = RoundedCornerShape(14.dp)
    Column(
        Modifier.widthIn(min = 76.dp).then(if (on != null) Modifier.choice(on, shape, onClick = onClick) else Modifier.press(shape, onClick = onClick)).padding(vertical = 4.dp, horizontal = 4.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            Modifier.size(width = 58.dp, height = 48.dp).clip(inner).background(if (on == true) scheme.primary else scheme.secondaryContainer).contrastEdge(inner),
            contentAlignment = Alignment.Center,
        ) { Lc(b.icon, null, tint = if (on == true) scheme.onPrimary else scheme.onSecondaryContainer, size = 24.dp) }
        Spacer(Modifier.height(5.dp))
        Text(tr(b.title), style = MaterialTheme.typography.labelSmall, color = if (on == true) scheme.onSurface else scheme.onSurfaceVariant, maxLines = 1)
    }
}

/** Colours, sizes and the like for the tool in hand (or the mark that's selected). */
@Composable
private fun ToolOptions(engine: EngineState, actions: Actions) {
    val scheme = MaterialTheme.colorScheme
    val s = engine.styles
    val group = when (engine.selection ?: engine.tool) {
        "pen", "ink" -> "pen"
        "highlight" -> "highlight"
        "rect", "ellipse" -> "shape"
        "line", "arrow" -> "line"
        "text", "replace" -> "text"
        "note" -> "note"
        "stamp" -> "stamp"
        else -> null
    } ?: run {
        val hint = when (engine.tool) {
            "eraser" -> tr("Tap or drag across marks to remove them.")
            "whiteout" -> tr("Drag over anything to cover it.")
            "redact" -> tr("Drag over anything private. It’s removed for good when you save.")
            "edit-text" -> tr("Tap a line of text on the page to change it.")
            "field" -> tr("Drag a box on the page to add a fillable field.")
            else -> tr("Pick a tool, then draw or tap on the page. Pinch to zoom.")
        }
        Text(hint, Modifier.padding(start = 8.dp, top = 12.dp, end = 8.dp, bottom = 4.dp).semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant)
        return
    }
    Box(Modifier.padding(top = 10.dp, bottom = 6.dp).fillMaxWidth().height(1.dp).background(scheme.outlineVariant))
    val swatches = @Composable { list: List<String>, current: String, key: String ->
        Row(Modifier.horizontalScroll(rememberScrollState()).selectableGroup()) {
            for (c in list) Swatch(c, c.equals(current, ignoreCase = true)) { actions.setStyle(group, mapOf(key to c)) }
        }
    }
    when (group) {
        "pen" -> {
            swatches(INK_COLORS, s.pen.color, "color")
            WidthSlider(s.pen.width, 1f..12f) { actions.setStyle("pen", mapOf("width" to it)) }
        }
        "highlight" -> swatches(HIGHLIGHT_COLORS, s.highlight, "color")
        "shape" -> {
            swatches(INK_COLORS.take(7), s.shape.color, "color")
            WidthSlider(s.shape.width, 1f..10f) { actions.setStyle("shape", mapOf("width" to it)) }
        }
        "line" -> {
            swatches(INK_COLORS.take(7), s.line.color, "color")
            WidthSlider(s.line.width, 1f..10f) { actions.setStyle("line", mapOf("width" to it)) }
        }
        "note" -> swatches(NOTE_COLORS, s.note, "color")
        "text" -> {
            Row(verticalAlignment = Alignment.CenterVertically) {
                StyleToggle(R.drawable.lc_bold, tr("Bold"), s.text.bold) { actions.setStyle("text", mapOf("bold" to !s.text.bold)) }
                StyleToggle(R.drawable.lc_italic, tr("Italic"), s.text.italic) { actions.setStyle("text", mapOf("italic" to !s.text.italic)) }
                StyleToggle(R.drawable.lc_underline, tr("Underline"), s.text.underline) { actions.setStyle("text", mapOf("underline" to !s.text.underline)) }
                Spacer(Modifier.weight(1f))
                IconTap(R.drawable.lc_minus, tr("Smaller")) { actions.setStyle("text", mapOf("size" to (s.text.size - 1).coerceAtLeast(6f))) }
                Text("${s.text.size.roundToInt()}", style = MaterialTheme.typography.titleSmall, modifier = Modifier.widthIn(min = 30.dp), textAlign = androidx.compose.ui.text.style.TextAlign.Center)
                IconTap(R.drawable.lc_plus, tr("Bigger")) { actions.setStyle("text", mapOf("size" to (s.text.size + 1).coerceAtMost(96f))) }
            }
            swatches(INK_COLORS, s.text.color, "color")
        }
        "stamp" -> {
            Row(Modifier.horizontalScroll(rememberScrollState()).selectableGroup(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                for (label in STAMPS) {
                    val on = label == s.stamp.label
                    val shape = RoundedCornerShape(10.dp)
                    Box(Modifier.choice(on, shape) { actions.setStyle("stamp", mapOf("label" to label)) }, contentAlignment = Alignment.Center) {
                        Text(
                            label,
                            Modifier.clip(shape).background(if (on) scheme.primary else Color.Transparent).border(1.5.dp, if (on) scheme.primary else scheme.outline, shape).padding(horizontal = 12.dp, vertical = 7.dp),
                            style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Bold),
                            color = if (on) scheme.onPrimary else scheme.onSurface,
                        )
                    }
                }
            }
            Spacer(Modifier.height(6.dp))
            swatches(STAMP_COLORS, s.stamp.color, "color")
        }
    }
}

@Composable
private fun WidthSlider(value: Float, range: ClosedFloatingPointRange<Float>, onDone: (Float) -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val label = tr("Thickness")
    var v by remember(value) { mutableFloatStateOf(value) }
    Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(horizontal = 8.dp)) {
        Text(label, Modifier.clearAndSetSemantics {}, style = MaterialTheme.typography.labelLarge, color = scheme.onSurfaceVariant)
        Spacer(Modifier.width(14.dp))
        Slider(
            v, { v = it }, Modifier.weight(1f).semantics { contentDescription = label }, valueRange = range,
            onValueChangeFinished = { onDone((v * 2).roundToInt() / 2f) },
            colors = SliderDefaults.colors(thumbColor = scheme.primary, activeTrackColor = scheme.primary, inactiveTrackColor = scheme.surfaceContainerHighest),
        )
        Box(Modifier.width(38.dp), contentAlignment = Alignment.Center) {
            Box(Modifier.size(width = 24.dp, height = (v.coerceIn(1f, 12f)).dp).clip(CircleShape).background(scheme.onSurface))
        }
    }
}

@Composable
private fun StyleToggle(@DrawableRes icon: Int, label: String, on: Boolean, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    val shape = RoundedCornerShape(14.dp)
    Box(
        Modifier.size(48.dp).onOff(on, shape, Role.Checkbox) { onClick() }.background(if (on) scheme.primary else Color.Transparent),
        contentAlignment = Alignment.Center,
    ) { Lc(icon, label, tint = if (on) scheme.onPrimary else scheme.onSurface, size = 22.dp) }
}

// --- pages ---------------------------------------------------------------------------------------

@Composable
private fun PagesPanel(state: UiState, actions: Actions) {
    val scheme = MaterialTheme.colorScheme
    val engine = state.engine
    val strip = rememberLazyListState((engine.page - 2).coerceAtLeast(0))
    LazyRow(Modifier.selectableGroup(), strip, horizontalArrangement = Arrangement.spacedBy(6.dp), contentPadding = PaddingValues(horizontal = 4.dp)) {
        itemsIndexed(List(engine.pages) { it }) { _, index ->
            LaunchedEffect(index, engine.canUndo, engine.pages) { actions.requestPageImage(index) }
            val current = index + 1 == engine.page
            val spoken = tr("Page {n}", "n" to index + 1)
            val shape = RoundedCornerShape(12.dp)
            Column(
                Modifier.choice(current, shape) { actions.goToPage(index + 1) }.semantics { contentDescription = spoken }.padding(4.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Box(Modifier.width(74.dp).then(if (current) Modifier.border(3.dp, scheme.primary, RoundedCornerShape(10.dp)) else Modifier).padding(5.dp)) {
                    PagePicture(state.pageImages[index], Modifier.fillMaxWidth(), corner = 5.dp)
                }
                Text(
                    "${index + 1}", Modifier.clearAndSetSemantics {}, color = if (current) scheme.primary else scheme.onSurfaceVariant,
                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = if (current) FontWeight.Bold else FontWeight.Medium),
                )
            }
        }
    }
    Spacer(Modifier.height(10.dp))
    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        for ((icon, label, command) in listOf(
            Triple(R.drawable.lc_rotate_ccw, msg("Turn left"), "rotate-left"),
            Triple(R.drawable.lc_rotate_cw, msg("Turn right"), "rotate-right"),
            Triple(R.drawable.lc_file_plus, msg("Add page"), "insert-blank"),
            Triple(R.drawable.lc_files, msg("Merge"), "insert-pdf"),
            Triple(R.drawable.lc_file_output, msg("Extract"), "extract"),
            Triple(R.drawable.lc_crop, msg("Crop"), "crop"),
            Triple(R.drawable.lc_trash_2, msg("Delete"), "delete-pages"),
        )) {
            ToolTile(ToolButton(command, label, icon)) { actions.run(command) }
        }
    }
}
