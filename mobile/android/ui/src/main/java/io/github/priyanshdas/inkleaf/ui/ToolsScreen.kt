// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.ui

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.staggeredgrid.LazyVerticalStaggeredGrid
import androidx.compose.foundation.lazy.staggeredgrid.StaggeredGridCells
import androidx.compose.foundation.lazy.staggeredgrid.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/** One tool. The English titles are the desktop's "All tools" names, so they share translations. */
data class HubTool(
    val title: String,
    val detail: String,
    @DrawableRes val icon: Int,
    val command: String,
    /** works without a document open (it opens or makes one itself) */
    val standalone: Boolean = false,
)

data class HubGroup(val name: String, val tools: List<HubTool>)

val HUB = listOf(
    HubGroup(msg("Organize"), listOf(
        HubTool(msg("Merge PDF"), msg("Add another PDF’s pages to this one."), R.drawable.lc_file_plus, "insert-pdf"),
        HubTool(msg("Split PDF"), msg("Break it into several files."), R.drawable.lc_scissors, "split"),
        HubTool(msg("Extract pages"), msg("Save some pages as a new PDF."), R.drawable.lc_file_output, "extract"),
        HubTool(msg("Scan to PDF"), msg("Use your camera or phone photos."), R.drawable.lc_scan_line, "scan-to-pdf", standalone = true),
    )),
    HubGroup(msg("Optimize"), listOf(
        HubTool(msg("Compress PDF"), msg("Make the file smaller."), R.drawable.lc_file_archive, "compress"),
        HubTool(msg("Repair PDF"), msg("Rescue a damaged file."), R.drawable.lc_wrench, "repair", standalone = true),
        HubTool(msg("OCR PDF"), msg("Make scanned text searchable."), R.drawable.lc_scan_text, "ocr"),
        HubTool(msg("Enhance PDF"), msg("Sharper, clearer scans and faded pages."), R.drawable.lc_contrast, "enhance"),
    )),
    HubGroup(msg("Convert to PDF"), listOf(
        HubTool(msg("JPG to PDF"), msg("Pictures, one per page."), R.drawable.lc_file_image, "images-to-pdf", standalone = true),
        HubTool(msg("Word to PDF"), ".docx, .doc, .odt, .rtf", R.drawable.lc_file_text, "convert-to-pdf", standalone = true),
        HubTool(msg("PowerPoint to PDF"), ".pptx, .ppt, .odp", R.drawable.lc_presentation, "convert-to-pdf", standalone = true),
        HubTool(msg("Excel to PDF"), ".xlsx, .xls, .ods, .csv", R.drawable.lc_sheet, "convert-to-pdf", standalone = true),
        HubTool(msg("HTML to PDF"), msg("A web address or an .html file."), R.drawable.lc_globe, "web-to-pdf", standalone = true),
    )),
    HubGroup(msg("Convert from PDF"), listOf(
        HubTool(msg("PDF to JPG"), msg("Each page as a picture."), R.drawable.lc_file_image, "pdf-to-images"),
        HubTool(msg("PDF to Word"), msg("Editable text and pictures."), R.drawable.lc_file_text, "pdf-to-word"),
        HubTool(msg("PDF to PowerPoint"), msg("One slide per page."), R.drawable.lc_presentation, "pdf-to-pptx"),
        HubTool(msg("PDF to Excel"), msg("Tables into rows and columns."), R.drawable.lc_sheet, "pdf-to-xlsx"),
        HubTool(msg("PDF to PDF/A"), msg("For long-term archiving."), R.drawable.lc_archive, "pdf-to-pdfa"),
    )),
    HubGroup(msg("Edit"), listOf(
        HubTool(msg("Add page numbers"), msg("Numbers, headers and footers."), R.drawable.lc_list_ordered, "decor"),
        HubTool(msg("Add watermark"), msg("Text across every page."), R.drawable.lc_droplets, "decor"),
        HubTool(msg("Crop PDF"), msg("Trim the edges of pages."), R.drawable.lc_crop, "crop"),
        HubTool(msg("Edit PDF"), msg("Change the text that’s already there."), R.drawable.lc_square_pen, "edit-text"),
        HubTool(msg("PDF forms"), msg("Add fields people can fill in."), R.drawable.lc_text_cursor, "form-builder"),
    )),
    HubGroup(msg("Security"), listOf(
        HubTool(msg("Unlock PDF"), msg("Remove a password you know."), R.drawable.lc_lock_open, "unlock", standalone = true),
        HubTool(msg("Protect PDF"), msg("Add a password."), R.drawable.lc_shield_check, "protect"),
        HubTool(msg("Sign PDF"), msg("Draw, type or add your signature."), R.drawable.lc_signature, "sign"),
        HubTool(msg("Redact PDF"), msg("Black out and remove private text."), R.drawable.lc_eye_off, "redact"),
        HubTool(msg("Compare PDF"), msg("See what changed between two."), R.drawable.lc_git_compare, "compare"),
        HubTool(msg("Share securely"), msg("Lock it with a code, or to one person’s device."), R.drawable.lc_qr_code, "secure-share"),
        HubTool(msg("Receive a file"), msg("Enter or scan a pickup code someone gave you."), R.drawable.lc_download, "receive-file", standalone = true),
        HubTool(msg("My receive code"), msg("Let people lock PDFs just for you."), R.drawable.lc_key_round, "receive-code", standalone = true),
    )),
    HubGroup(msg("Intelligence"), listOf(
        HubTool(msg("Ask this PDF"), msg("Questions answered, with the pages they came from."), R.drawable.lc_message_circle_question, "ai-ask"),
        HubTool(msg("AI Summarizer"), msg("The key points, in seconds."), R.drawable.lc_sparkles, "ai-summarize"),
        HubTool(msg("Translate PDF"), msg("Into 56 languages, layout kept."), R.drawable.lc_languages, "ai-translate"),
        HubTool(msg("PDF to Markdown"), msg("Text with headings and lists."), R.drawable.lc_hash, "pdf-to-md"),
        HubTool(msg("AI settings"), msg("Built-in AI, or your own key for a cloud service."), R.drawable.lc_wrench, "ai-settings", standalone = true),
    )),
)

@Composable
fun ToolsScreen(state: UiState, onTool: (HubTool) -> Unit, modifier: Modifier = Modifier, searchFocus: FocusRequester = remember { FocusRequester() }) {
    var query by rememberSaveable { mutableStateOf("") }
    val catalog = LocalCatalog.current
    val doc = state.engine.activeDoc
    Column(modifier.fillMaxSize()) {
        ScreenHeader(tr("Tools")) {
            SearchField(query, { query = it }, tr("Find a tool…"), searchFocus)
            if (doc != null) {
                Text(
                    tr("Working on {name}", "name" to doc.name), Modifier.padding(top = 4.dp, bottom = 2.dp),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis,
                )
            }
        }
        val q = query.trim().lowercase()
        val groups = HUB.map { g ->
            g to g.tools.filter { t ->
                q.isEmpty() || "${catalog.translate(t.title)} ${catalog.translate(t.detail)} ${t.title}".lowercase().contains(q)
            }
        }.filter { it.second.isNotEmpty() }
        if (groups.isEmpty()) {
            Text(tr("No tool matches that."), Modifier.padding(horizontal = EDGE, vertical = 24.dp), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        // one column of groups on a phone, side by side on a tablet
        LazyVerticalStaggeredGrid(StaggeredGridCells.Adaptive(340.dp), Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 24.dp)) {
            items(groups, key = { it.first.name }) { (group, tools) ->
                Column {
                    SectionLabel(tr(group.name))
                    Group {
                        for (tool in tools) {
                            val hint = if (!tool.standalone && doc == null) tr("Opens a PDF first") else null
                            ListRow(
                                tool.icon, tr(tool.title), tr(tool.detail),
                                Modifier.semantics { if (hint != null) onClick(label = hint, action = null) },
                            ) { onTool(tool) }
                        }
                    }
                }
            }
        }
    }
}
