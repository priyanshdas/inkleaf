// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.MediaStore
import io.github.priyanshdas.inkleaf.ui.FileAccess
import io.github.priyanshdas.inkleaf.ui.PhoneFile
import java.io.File
import java.io.FileInputStream
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream

/**
 * The PDFs already on the phone: listing them, showing their first pages, and reading and saving
 * the ones the person opens.
 *
 * What can be listed depends on what they allowed: every PDF ("All files access" on Android 11
 * and later, the storage permission before that), one folder they picked, or nothing.
 *
 * A file's id is how the editor knows it, as the document's path. It starts with "phone:" and
 * ends in "/<name>.pdf", so the editor finds the name where it finds any other file's:
 *
 *     phone:/storage/emulated/0/Download/Invoice.pdf
 *     phone:content://…/document/primary%3ABills%2FInvoice.pdf#/Invoice.pdf
 *
 * The editor only gets to read and save files the person has tapped in the list ([allow]). It
 * can't ask this class what else is on the phone.
 */
class PhoneFiles(private val context: Context) {
    private val prefs: SharedPreferences = context.getSharedPreferences("phone-files", Context.MODE_PRIVATE)

    // --- what's allowed -------------------------------------------------------------------------

    fun access(): FileAccess = when {
        everything() -> FileAccess.All
        folder() != null -> FileAccess.Folder
        else -> FileAccess.None
    }

    private fun everything(): Boolean =
        if (Build.VERSION.SDK_INT >= 30) Environment.isExternalStorageManager()
        else OLD_PERMISSIONS.all { context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED }

    /** The picked folder, while Android still lets us into it. */
    private fun folder(): Uri? {
        val uri = prefs.getString("folder", null)?.let(Uri::parse) ?: return null
        return uri.takeIf { context.contentResolver.persistedUriPermissions.any { p -> p.uri == uri && p.isReadPermission } }
    }

    fun folderName(): String? = folder()?.let { DocumentsContract.getTreeDocumentId(it).substringAfterLast(':').substringAfterLast('/').ifEmpty { null } }

    fun useFolder(uri: Uri) {
        val both = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        folder()?.takeIf { it != uri }?.let { old -> runCatching { context.contentResolver.releasePersistableUriPermission(old, both) } }
        context.contentResolver.takePersistableUriPermission(uri, both)
        prefs.edit().putString("folder", uri.toString()).apply()
    }

    /** Set at the first launch, until the person has answered the question about their files. */
    var asking: Boolean
        get() = prefs.getBoolean("asking", false)
        set(value) = prefs.edit().putBoolean("asking", value).apply()

    // --- listing ----------------------------------------------------------------------------------

    /** Every PDF that may be listed, newest first. Slow on a full phone: not for the main thread. */
    fun list(): List<PhoneFile> = when (access()) {
        FileAccess.All -> listAll()
        FileAccess.Folder -> listFolder(folder()!!)
        FileAccess.None -> emptyList()
    }.sortedByDescending { it.changedAt }.take(MOST)

    /** Android keeps an index of the files on the phone and its memory card; it's quick to ask. */
    private fun listAll(): List<PhoneFile> {
        @Suppress("DEPRECATION") val path = MediaStore.MediaColumns.DATA
        val found = LinkedHashMap<String, PhoneFile>()
        context.contentResolver.query(
            MediaStore.Files.getContentUri("external"), arrayOf(path),
            "${MediaStore.MediaColumns.MIME_TYPE} = ? OR $path LIKE ?", arrayOf("application/pdf", "%.pdf"), null,
        )?.use { rows ->
            while (rows.moveToNext()) {
                val file = File(rows.getString(0) ?: continue)
                // the index can lag behind, and it also knows files in the bin and apps' own caches
                if (!isPdf(file.name) || "/." in file.path || !file.isFile || file.length() == 0L) continue
                val parent = file.parentFile
                val folder = if (parent == null || parent == Environment.getExternalStorageDirectory()) "" else parent.name
                found["$PREFIX${file.path}"] = PhoneFile("$PREFIX${file.path}", file.name, folder, file.length(), file.lastModified())
            }
        }
        return found.values.toList()
    }

    private fun listFolder(tree: Uri): List<PhoneFile> {
        val found = ArrayList<PhoneFile>()
        val columns = arrayOf(
            DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE,
            DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED,
        )
        fun look(id: String, name: String, depth: Int) {
            if (depth > 12 || found.size >= MOST) return
            val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, id)
            runCatching { context.contentResolver.query(children, columns, null, null, null) }.getOrNull()?.use { rows ->
                while (rows.moveToNext()) {
                    val child = rows.getString(0) ?: continue
                    val title = rows.getString(1) ?: continue
                    if (title.startsWith(".")) continue
                    if (rows.getString(2) == DocumentsContract.Document.MIME_TYPE_DIR) look(child, title, depth + 1)
                    else if (isPdf(title)) {
                        val uri = DocumentsContract.buildDocumentUriUsingTree(tree, child)
                        found += PhoneFile("$PREFIX$uri#/$title", title, name, rows.getLong(3), rows.getLong(4))
                    }
                }
            }
        }
        look(DocumentsContract.getTreeDocumentId(tree), folderName() ?: "", 0)
        return found
    }

    // --- one file ------------------------------------------------------------------------------------

    /** The person tapped this one: from now on the editor may read it and save to it. */
    fun allow(id: String) {
        if (!id.startsWith(PREFIX)) return
        val now = prefs.getStringSet("opened", emptySet()).orEmpty()
        if (id in now) return
        // an unordered set is fine: it only has to outlast the thirty recent files
        prefs.edit().putStringSet("opened", (now.toList().takeLast(REMEMBERED - 1) + id).toSet()).apply()
    }

    fun exists(id: String): Boolean = runCatching { open(id).use { true } }.getOrDefault(false)

    fun size(id: String): Long = when (val place = place(id)) {
        is Place.OnDisk -> place.file.length()
        is Place.InFolder -> context.contentResolver.openFileDescriptor(place.uri, "r")?.use { it.statSize } ?: throw FileNotFoundException(id)
    }

    /** Up to [length] bytes from [offset]. The editor asks piece by piece, so a big PDF doesn't have to fit in memory twice. */
    fun read(id: String, offset: Long, length: Int): ByteArray = open(id).use { input ->
        var left = offset
        while (left > 0) {
            val skipped = input.skip(left)
            if (skipped <= 0) return ByteArray(0)
            left -= skipped
        }
        val out = ByteArray(length)
        var filled = 0
        while (filled < length) {
            val n = input.read(out, filled, length - filled)
            if (n < 0) break
            filled += n
        }
        if (filled == length) out else out.copyOf(filled)
    }

    private fun open(id: String): InputStream = when (val place = place(id)) {
        is Place.OnDisk -> FileInputStream(place.file)
        is Place.InFolder -> context.contentResolver.openInputStream(place.uri) ?: throw FileNotFoundException(id)
    }

    /**
     * Saves over a file with the finished [content]. On the phone's own storage the new version is
     * written beside the old one and swapped in once it's complete, so a phone that dies half-way
     * leaves the old version whole.
     */
    fun replace(id: String, content: File) {
        when (val place = place(id)) {
            is Place.OnDisk -> {
                val part = File(place.file.parentFile, ".${place.file.name}.inkleaf-part")
                try {
                    FileOutputStream(part).use { out ->
                        content.inputStream().use { it.copyTo(out) }
                        out.fd.sync()
                    }
                    if (part.length() != content.length() || !part.renameTo(place.file)) throw IOException("The file couldn’t be replaced")
                } finally {
                    part.delete()
                }
                MediaScannerConnection.scanFile(context, arrayOf(place.file.path), arrayOf("application/pdf"), null)
            }
            is Place.InFolder -> context.contentResolver.openOutputStream(place.uri, "wt").use { out ->
                content.inputStream().use { it.copyTo(out ?: throw FileNotFoundException(id)) }
            }
        }
    }

    private sealed interface Place {
        data class OnDisk(val file: File) : Place
        data class InFolder(val uri: Uri) : Place
    }

    /** Where an id points, if it's a PDF the person opened. Anything else is refused. */
    private fun place(id: String): Place {
        if (id !in prefs.getStringSet("opened", emptySet()).orEmpty()) throw SecurityException("Not a file you opened")
        val where = id.removePrefix(PREFIX)
        if (!isPdf(where)) throw SecurityException("Not a PDF")
        if (where.startsWith("content:")) return Place.InFolder(Uri.parse(where.substringBeforeLast("#/")))
        val file = File(where).canonicalFile
        // the shared storage only, never the app's own private files
        val shared = listOf(Environment.getExternalStorageDirectory().canonicalFile, File("/storage"))
        if (shared.none { file.startsWith(it) } || !isPdf(file.name)) throw SecurityException("Not on the phone’s storage")
        if (!file.isFile) throw FileNotFoundException(where)
        return Place.OnDisk(file)
    }

    // --- pictures ---------------------------------------------------------------------------------------

    /** The first page, [width] pixels wide. Null for a PDF with a password, or one that's damaged. */
    fun picture(id: String, width: Int): Bitmap? = runCatching {
        val where = id.removePrefix(PREFIX)
        val file: ParcelFileDescriptor =
            if (where.startsWith("content:")) context.contentResolver.openFileDescriptor(Uri.parse(where.substringBeforeLast("#/")), "r")!!
            else ParcelFileDescriptor.open(File(where), ParcelFileDescriptor.MODE_READ_ONLY)
        file.use {
            PdfRenderer(it).use { pdf ->
                pdf.openPage(0).use { page ->
                    val height = (width.toLong() * page.height / page.width).coerceIn(1, width * 3L).toInt()
                    Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).apply {
                        eraseColor(Color.WHITE)
                        page.render(this, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                    }
                }
            }
        }
    }.getOrNull()

    companion object {
        const val PREFIX = "phone:"
        private const val MOST = 10_000
        private const val REMEMBERED = 300

        /** What Android asked for before "All files access" existed (Android 10 and earlier). */
        val OLD_PERMISSIONS = arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.WRITE_EXTERNAL_STORAGE)

        private fun isPdf(name: String) = name.endsWith(".pdf", ignoreCase = true)
    }
}
