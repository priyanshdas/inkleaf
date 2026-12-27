// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.MediaStore
import io.github.priyanshdas.inkleaf.ui.FileAccess
import java.io.File
import java.io.FileNotFoundException
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** The PDFs on the phone: what's listed, what may be opened, and that saving never leaves half a file. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29]) // the last Android with the plain storage permission, which a test can grant
class PhoneFilesTest {
    private val app get() = RuntimeEnvironment.getApplication()
    private val storage get() = Environment.getExternalStorageDirectory()
    private lateinit var files: PhoneFiles

    /** Android's index of files: whatever is in [paths], there or not. */
    class Index : ContentProvider() {
        override fun onCreate() = true
        override fun query(uri: Uri, p: Array<String>?, s: String?, a: Array<String>?, o: String?): Cursor =
            MatrixCursor(arrayOf(MediaStore.MediaColumns.DATA)).apply { paths.forEach { addRow(arrayOf(it)) } }
        override fun getType(uri: Uri): String? = null
        override fun insert(uri: Uri, v: ContentValues?): Uri? = null
        override fun delete(uri: Uri, s: String?, a: Array<String>?) = 0
        override fun update(uri: Uri, v: ContentValues?, s: String?, a: Array<String>?) = 0
        companion object { val paths = ArrayList<String>() }
    }

    /** A folder picked by hand: Bills, with one PDF, a picture, and a folder inside with another. */
    class Folder : ContentProvider() {
        override fun onCreate() = true
        override fun query(uri: Uri, p: Array<String>?, s: String?, a: Array<String>?, o: String?): Cursor {
            val c = MatrixCursor(p!!)
            val dir = DocumentsContract.Document.MIME_TYPE_DIR
            when (DocumentsContract.getDocumentId(uri)) {
                "primary:Bills" -> {
                    c.addRow(arrayOf<Any>("primary:Bills/Power #3.pdf", "Power #3.pdf", "application/pdf", 5L, 2000L))
                    c.addRow(arrayOf<Any>("primary:Bills/cat.jpg", "cat.jpg", "image/jpeg", 5L, 2000L))
                    c.addRow(arrayOf<Any>("primary:Bills/2025", "2025", dir, 0L, 0L))
                }
                "primary:Bills/2025" -> c.addRow(arrayOf<Any>("primary:Bills/2025/Gas.PDF", "Gas.PDF", "application/pdf", 7L, 3000L))
            }
            return c
        }
        override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor =
            ParcelFileDescriptor.open(content, ParcelFileDescriptor.parseMode(mode.replace("wt", "rwt")))
        override fun getType(uri: Uri): String? = null
        override fun insert(uri: Uri, v: ContentValues?): Uri? = null
        override fun delete(uri: Uri, s: String?, a: Array<String>?) = 0
        override fun update(uri: Uri, v: ContentValues?, s: String?, a: Array<String>?) = 0
        companion object { lateinit var content: File }
    }

    @Before fun setUp() {
        app.getSharedPreferences("phone-files", Context.MODE_PRIVATE).edit().clear().commit()
        Index.paths.clear()
        Robolectric.buildContentProvider(Index::class.java).create("media")
        files = PhoneFiles(app)
    }

    private fun allowEverything() = shadowOf(app).grantPermissions(*PhoneFiles.OLD_PERMISSIONS)

    private fun pdf(path: String, text: String = "%PDF-1.7 test"): File =
        File(storage, path).apply { parentFile!!.mkdirs(); writeText(text); Index.paths += this.path }

    private fun id(file: File) = "phone:${file.path}"

    @Test fun nothingIsListedWithoutPermission() {
        pdf("Download/a.pdf")
        assertEquals(FileAccess.None, files.access())
        assertTrue(files.list().isEmpty())
    }

    @Test fun listsRealPdfsNewestFirst() {
        allowEverything()
        val old = pdf("Download/Old.pdf").apply { setLastModified(1_000_000) }
        val new = pdf("Documents/New.PDF").apply { setLastModified(2_000_000) }
        pdf("Root.pdf").setLastModified(500_000)
        pdf("Pictures/.trashed/bin.pdf")
        pdf("Download/empty.pdf", "")
        Index.paths += File(storage, "Download/deleted.pdf").path
        Index.paths += pdf("Download/notes.txt").path
        val list = files.list()
        assertEquals(listOf(id(new), id(old), id(File(storage, "Root.pdf"))), list.map { it.id })
        assertEquals(listOf("Documents", "Download", ""), list.map { it.folder })
        assertEquals("New.PDF", list[0].name)
    }

    @Test fun onlyFilesTheUserOpenedCanBeRead() {
        allowEverything()
        val mine = pdf("Download/mine.pdf", "hello")
        val other = pdf("Download/other.pdf", "secret")
        files.allow(id(mine))
        assertEquals("hello", String(files.read(id(mine), 0, 100)))
        assertThrows(SecurityException::class.java) { files.read(id(other), 0, 100) }
        assertThrows(SecurityException::class.java) { files.replace(id(other), mine) }
        assertFalse(files.exists(id(other)))
        assertEquals("secret", other.readText())
    }

    @Test fun appsOwnFilesAndOtherKindsAreRefused() {
        allowEverything()
        val private = File(app.filesDir, "library/private.pdf").apply { parentFile!!.mkdirs(); writeText("x") }
        val photo = File(storage, "photo.jpg").apply { writeText("x") }
        val sneaky = "phone:${storage.path}/../../${private.path}"
        for (bad in listOf(id(private), id(photo), sneaky)) {
            files.allow(bad)
            assertThrows(bad, Exception::class.java) { files.read(bad, 0, 10) }
        }
    }

    @Test fun readsInPieces() {
        allowEverything()
        val bytes = ByteArray(10_000) { (it * 7).toByte() }
        val file = pdf("Download/big.pdf").apply { writeBytes(bytes) }
        files.allow(id(file))
        assertEquals(10_000, files.size(id(file)))
        assertArrayEquals(bytes, files.read(id(file), 0, 6_000) + files.read(id(file), 6_000, 6_000))
        assertEquals(0, files.read(id(file), 10_000, 10).size)
    }

    @Test fun savingReplacesTheWholeFileAndLeavesNothingBehind() {
        allowEverything()
        val file = pdf("Download/edit.pdf", "a much longer version from before")
        files.allow(id(file))
        val new = File(app.cacheDir, "new").apply { writeText("short") }
        files.replace(id(file), new)
        assertEquals("short", file.readText())
        assertEquals(listOf("edit.pdf"), file.parentFile!!.list()!!.filter { "edit" in it })
    }

    @Test fun aFailedSaveKeepsTheOldVersion() {
        allowEverything()
        val file = pdf("Download/keep.pdf", "precious")
        files.allow(id(file))
        assertThrows(Exception::class.java) { files.replace(id(file), File(app.cacheDir, "never-written")) }
        assertEquals("precious", file.readText())
        assertEquals(1, file.parentFile!!.list()!!.count { "keep" in it })
    }

    @Test fun aDeletedFileSaysSo() {
        allowEverything()
        val file = pdf("Download/gone.pdf")
        files.allow(id(file))
        file.delete()
        assertFalse(files.exists(id(file)))
        assertThrows(FileNotFoundException::class.java) { files.read(id(file), 0, 10) }
    }

    @Test fun openedFilesAreStillAllowedAfterARestart() {
        allowEverything()
        val file = pdf("Download/again.pdf", "again")
        files.allow(id(file))
        assertEquals("again", String(PhoneFiles(app).read(id(file), 0, 100)))
    }

    @Test fun aPickedFolderIsListedReadAndSaved() {
        Robolectric.buildContentProvider(Folder::class.java).create("docs")
        Folder.content = File(app.cacheDir, "bill").apply { writeText("%PDF bill, the first version") }
        val tree = DocumentsContract.buildTreeDocumentUri("docs", "primary:Bills")
        app.grantUriPermission(app.packageName, tree, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
        files.useFolder(tree)
        assertEquals(FileAccess.Folder, files.access())
        assertEquals("Bills", files.folderName())
        val list = files.list()
        assertEquals(listOf("Gas.PDF", "Power #3.pdf"), list.map { it.name })
        assertEquals(listOf("2025", "Bills"), list.map { it.folder })
        // the editor takes a document's name from the end of its path
        assertEquals("Power #3.pdf", list[1].id.substringAfterLast('/'))
        files.allow(list[1].id)
        assertEquals("%PDF bill", String(files.read(list[1].id, 0, 9)))
        files.replace(list[1].id, File(app.cacheDir, "v2").apply { writeText("v2") })
        assertEquals("v2", Folder.content.readText())
    }
}
