// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridScope
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.grid.rememberLazyGridState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import java.text.DateFormat
import java.util.Date

/** Which list the Files tab shows. */
private enum class Shelf { Phone, Recent }

private enum class Order(val title: String) { Newest(msg("Newest first")), Name(msg("Name")), Size(msg("Size")) }

@Composable
fun HomeScreen(
    state: UiState,
    actions: Actions,
    onSettings: () -> Unit,
    onOpenDoc: (OpenDoc) -> Unit,
    modifier: Modifier = Modifier,
    searchFocus: FocusRequester = remember { FocusRequester() },
) {
    var query by rememberSaveable { mutableStateOf("") }
    var creating by remember { mutableStateOf(false) }
    var chosen by rememberSaveable { mutableStateOf(Shelf.Phone) }
    var order by rememberSaveable { mutableStateOf(Order.Newest) }
    val shelf = if (state.access == FileAccess.None) Shelf.Recent else chosen

    val q = query.trim().lowercase()
    val recents = remember(state.recents, q) { state.recents.filter { q.isEmpty() || it.name.lowercase().contains(q) } }
    val phone = remember(state.phoneFiles, q, order) {
        val found = state.phoneFiles.orEmpty().filter { q.isEmpty() || it.name.lowercase().contains(q) || it.folder.lowercase().contains(q) }
        when (order) {
            Order.Newest -> found.sortedByDescending { it.changedAt }
            Order.Name -> found.sortedWith(compareBy(String.CASE_INSENSITIVE_ORDER) { it.name })
            Order.Size -> found.sortedByDescending { it.size }
        }
    }
    // documents open in the editor right now that aren't in the recent list yet (new, not saved)
    val openUnsaved = state.engine.docs.filter { d -> d.path == null || state.recents.none { it.path == d.path } }
    fun openDoc(path: String) = state.engine.docs.firstOrNull { it.path == path }

    // another list or order starts at its top
    val list = rememberLazyGridState()
    LaunchedEffect(shelf, order) { list.scrollToItem(0) }

    Box(modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize()) {
            ScreenHeader(tr("Files"), actions = { IconTap(R.drawable.lc_settings, tr("Settings"), onClick = onSettings) }) {
                SearchField(query, { query = it }, tr("Search your PDFs"), searchFocus)
            }
            LazyVerticalGrid(
                // one column on a phone, more on a tablet or a phone on its side
                GridCells.Adaptive(330.dp),
                Modifier.fillMaxSize(),
                state = list,
                contentPadding = PaddingValues(start = INSET, end = INSET, bottom = 104.dp),
            ) {
                if (state.access == FileAccess.None) {
                    if (q.isEmpty()) wide("offer") { FilesOffer(actions) }
                } else {
                    wide("shelves") {
                        Shelves(shelf, { chosen = it }, order, { order = it })
                    }
                }
                if (openUnsaved.isNotEmpty() && q.isEmpty()) {
                    wide("open-title") { ListTitle(tr("Open now")) }
                    items(openUnsaved, key = { "open:" + it.id }) { doc ->
                        FileRow(doc.name, saveLabel(doc.saveState), state.thumbs[doc.path], onOpen = { onOpenDoc(doc) })
                    }
                    if (shelf == Shelf.Phone) wide("phone-title") { ListTitle(tr("On this phone")) }
                }
                if (shelf == Shelf.Phone) {
                    if (state.phoneFiles == null) {
                        wide("looking") { Looking() }
                    } else if (phone.isEmpty()) {
                        wide("none") {
                            if (q.isNotEmpty()) Empty(R.drawable.lc_search, tr("No PDFs match that."))
                            else Empty(R.drawable.lc_files, tr("No PDFs found here yet. Tap New to scan or make one."))
                        }
                    }
                    items(phone, key = { it.id }, contentType = { "file" }) { file ->
                        LaunchedEffect(file.id, file.changedAt) { actions.requestThumb(file.id) }
                        val open = openDoc(file.id)
                        FileRow(
                            file.name,
                            detail = listOf(file.folder, sizeText(file.size), whenText(file.changedAt)).filter { it.isNotEmpty() }.joinToString("  ·  "),
                            image = state.thumbs[file.id],
                            open = open != null,
                            onOpen = { if (open != null) onOpenDoc(open) else actions.openPhoneFile(file.id) },
                        )
                    }
                } else {
                    if (state.access == FileAccess.None || openUnsaved.isNotEmpty() && q.isEmpty()) wide("recent-title") { ListTitle(tr("Recent files")) }
                    if (recents.isEmpty()) {
                        wide("no-recent") {
                            if (q.isNotEmpty()) Empty(R.drawable.lc_search, tr("No PDFs match that."))
                            else Empty(R.drawable.lc_history, tr("Files you open will show up here, along with PDFs you share to InkLeaf PDF from other apps or send from your computer."))
                        }
                    }
                    items(recents, key = { "recent:" + it.path }, contentType = { "file" }) { file ->
                        val open = openDoc(file.path)
                        FileRow(
                            file.name, whenText(file.openedAt), state.thumbs[file.path], open = open != null,
                            onOpen = { if (open != null) onOpenDoc(open) else actions.openRecent(file.path) },
                            onForget = { actions.forgetRecent(file.path) },
                        )
                    }
                }
            }
        }
        NewButton(Modifier.align(Alignment.BottomEnd).padding(EDGE)) { creating = true }
        if (creating) NewSheet(onDismiss = { creating = false }) { choice ->
            creating = false
            when (choice) {
                "open" -> actions.openFile()
                "new" -> actions.newBlank()
                else -> actions.run(choice)
            }
        }
    }
}

/** An item as wide as the whole list. */
private fun LazyGridScope.wide(key: String, content: @Composable () -> Unit) =
    item(key = key, span = { GridItemSpan(maxLineSpan) }) { content() }

/** The list starts 8 dp in and rows add 12 more, so they can light up a little past their text. */
private val INSET = 8.dp

@Composable
private fun ListTitle(text: String) = SectionLabel(text, Modifier.layout { m, c ->
    // SectionLabel brings the screen's full side space; the list has already used some of it
    val back = INSET.roundToPx()
    val p = m.measure(c.copy(minWidth = 0, maxWidth = c.maxWidth + back * 2))
    layout(c.maxWidth, p.height) { p.place(-back, 0) }
})

/** "On this phone" and "Recent", with the order beside them. */
@Composable
private fun Shelves(shelf: Shelf, onShelf: (Shelf) -> Unit, order: Order, onOrder: (Order) -> Unit) {
    var sorting by remember { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(start = 12.dp, top = 4.dp, bottom = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Row(Modifier.weight(1f).horizontalScroll(rememberScrollState()).selectableGroup(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Pill(tr("On this phone"), shelf == Shelf.Phone) { onShelf(Shelf.Phone) }
            Pill(tr("Recent"), shelf == Shelf.Recent) { onShelf(Shelf.Recent) }
        }
        if (shelf == Shelf.Phone) {
            Box {
                IconTap(R.drawable.lc_arrow_down_up, tr("Sort by") + ": " + tr(order.title)) { sorting = true }
                DropdownMenu(sorting, { sorting = false }) {
                    for (o in Order.entries) {
                        DropdownMenuItem(
                            text = { Text(tr(o.title), style = MaterialTheme.typography.bodyMedium) },
                            trailingIcon = { if (o == order) Lc(R.drawable.lc_check, null, tint = MaterialTheme.colorScheme.primary, size = 20.dp) },
                            modifier = Modifier.semantics { selected = o == order },
                            onClick = { sorting = false; onOrder(o) },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun Pill(text: String, on: Boolean, onClick: () -> Unit) {
    val scheme = MaterialTheme.colorScheme
    Box(Modifier.choice(on, CircleShape, Role.Tab, onClick = onClick), contentAlignment = Alignment.Center) {
        Text(
            text,
            Modifier
                .clip(CircleShape)
                .background(if (on) scheme.primaryContainer else Color.Transparent)
                .border(1.dp, if (on) scheme.primaryContainer else scheme.outline, CircleShape)
                .padding(horizontal = 16.dp, vertical = 8.dp),
            style = MaterialTheme.typography.labelLarge,
            color = if (on) scheme.onPrimaryContainer else scheme.onSurfaceVariant, maxLines = 1,
        )
    }
}

/** One PDF: a small picture of its first page, its name in full where it fits, and where and when. */
@Composable
private fun FileRow(name: String, detail: String, image: ImageBitmap?, open: Boolean = false, onOpen: () -> Unit, onForget: (() -> Unit)? = null) {
    var menu by remember { mutableStateOf(false) }
    val scheme = MaterialTheme.colorScheme
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Row(
            Modifier.weight(1f).press(RoundedCornerShape(16.dp), onClick = onOpen).heightIn(min = 80.dp).padding(horizontal = 12.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            PagePicture(image, Modifier.width(44.dp))
            Spacer(Modifier.width(16.dp))
            Column(Modifier.weight(1f)) {
                Text(name.removeSuffix(".pdf").removeSuffix(".PDF"), style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis)
                if (open) Text(tr("Open now"), style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Bold), color = scheme.primary)
                Text(detail, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
        }
        if (onForget != null) {
            Box {
                IconTap(R.drawable.lc_ellipsis_vertical, tr("More") + ": " + name, tint = scheme.onSurfaceVariant) { menu = true }
                DropdownMenu(menu, { menu = false }) {
                    DropdownMenuItem(text = { Text(tr("Remove from recent files"), style = MaterialTheme.typography.bodyMedium) }, onClick = { menu = false; onForget() })
                }
            }
        }
    }
}

/** On the home screen after "Not now": the offer stays, without getting in the way. */
@Composable
private fun FilesOffer(actions: Actions) {
    val shape = RoundedCornerShape(20.dp)
    Column(
        Modifier.padding(horizontal = 8.dp).padding(top = 8.dp).fillMaxWidth().clip(shape)
            .background(MaterialTheme.colorScheme.secondaryContainer).contrastEdge(shape).padding(start = 18.dp, end = 18.dp, top = 18.dp, bottom = 8.dp),
    ) {
        Text(tr("See every PDF on this phone"), style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.onSecondaryContainer)
        Spacer(Modifier.size(4.dp))
        Text(tr("InkLeaf PDF only looks for PDFs. The list is made on this phone and never leaves it."), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSecondaryContainer)
        Spacer(Modifier.size(12.dp))
        Button(actions::allowAllFiles, Modifier.heightIn(min = 48.dp), shape = RoundedCornerShape(14.dp)) { Text(tr("Show my PDFs"), style = MaterialTheme.typography.labelLarge) }
        TextButton(actions::chooseFolder, Modifier.heightIn(min = 48.dp), contentPadding = PaddingValues(horizontal = 4.dp)) { Text(tr("Choose a folder instead"), style = MaterialTheme.typography.labelLarge) }
    }
}

@Composable
private fun Looking() {
    Row(
        Modifier.fillMaxWidth().padding(vertical = 40.dp).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically,
    ) {
        CircularProgressIndicator(Modifier.size(20.dp), strokeWidth = 2.5.dp)
        Spacer(Modifier.width(14.dp))
        Text(tr("Looking for PDFs…"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@Composable
private fun Empty(@DrawableRes icon: Int, text: String) {
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 36.dp, vertical = 40.dp).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Lc(icon, null, tint = Inkleaf.colors.muted, size = 32.dp)
        Spacer(Modifier.size(14.dp))
        Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
    }
}

@Composable
private fun NewButton(modifier: Modifier, onClick: () -> Unit) {
    val shape = RoundedCornerShape(20.dp)
    Row(
        modifier
            .shadow(6.dp, shape, ambientColor = Color(0x552B7356), spotColor = Color(0x552B7356))
            .clip(shape)
            .background(MaterialTheme.colorScheme.primary)
            .press(shape, ring = MaterialTheme.colorScheme.onSurface, onClick = onClick)
            .heightIn(min = 60.dp)
            .padding(start = 20.dp, end = 24.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Lc(R.drawable.lc_plus, null, tint = MaterialTheme.colorScheme.onPrimary, size = 24.dp)
        Spacer(Modifier.width(10.dp))
        Text(tr("New"), style = MaterialTheme.typography.titleMedium, color = MaterialTheme.colorScheme.onPrimary)
    }
}

/** "2.3 MB", in the phone's own way of writing it. */
@Composable
internal fun sizeText(bytes: Long): String = android.text.format.Formatter.formatShortFileSize(LocalContext.current, bytes)

@Composable
internal fun whenText(at: Long): String {
    val minutes = (System.currentTimeMillis() - at) / 60_000
    return when {
        at <= 0 -> ""
        minutes < 1 -> tr("Just now")
        minutes < 60 -> tr("{n} min ago", "n" to minutes)
        minutes < 60 * 24 -> tr("{n} h ago", "n" to minutes / 60)
        // in the app's language, which can differ from the phone's
        else -> DateFormat.getDateInstance(DateFormat.MEDIUM, java.util.Locale.forLanguageTag(LocalCatalog.current.locale)).format(Date(at))
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun NewSheet(onDismiss: () -> Unit, onChoose: (String) -> Unit) {
    ModalBottomSheet(onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = MaterialTheme.colorScheme.surface) {
        Column(Modifier.padding(start = 4.dp, end = 4.dp, bottom = 24.dp)) {
            ListRow(R.drawable.lc_scan_line, tr("Scan to PDF"), tr("Use your camera or phone photos.")) { onChoose("scan-to-pdf") }
            ListRow(R.drawable.lc_file_plus, tr("New blank PDF"), tr("Start from an empty page")) { onChoose("new") }
            ListRow(R.drawable.lc_folder_open, tr("Open file"), tr("From your phone or cloud storage")) { onChoose("open") }
            ListRow(R.drawable.lc_file_input, tr("Convert to PDF"), tr("Word, Excel, PowerPoint, pictures…")) { onChoose("convert-to-pdf") }
            ListRow(R.drawable.lc_images, tr("JPG to PDF"), tr("Pictures, one per page.")) { onChoose("images-to-pdf") }
        }
    }
}
