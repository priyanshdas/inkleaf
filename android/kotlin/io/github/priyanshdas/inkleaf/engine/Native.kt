// SPDX-License-Identifier: GPL-3.0-or-later
package io.github.priyanshdas.inkleaf.engine

import android.graphics.Bitmap

/**
 * InkLeaf's PDF engine, for the Android app: each function here is one of the engine's C
 * functions (engine/include/inkleaf_engine.h), through the JNI layer in android/src/lib.rs.
 *
 * - Documents and other open things are `Long` handles; free each with its `…Free`/`…Close`.
 * - Text and JSON are `String`s, file data is `ByteArray`.
 * - A failure throws [EngineException] with the engine's own code and message.
 * - Calls that give back more than one thing return an [Output].
 *
 * Drawing, OCR, conversion and sending take time: call them off the main thread. The engine
 * keeps PDFium on a thread of its own, so any thread may call it.
 */
object Native {
    init {
        System.loadLibrary("inkleaf")
    }

    // error codes, as EngineException.code
    const val ERR_FAILED = -1
    const val ERR_PASSWORD = -2
    const val ERR_DAMAGED = -3
    const val ERR_SECURITY = -4
    const val ERR_NO_PDFIUM = -5
    const val ERR_CANCELLED = -6
    const val ERR_ARGUMENT = -7
    const val ERR_OTHER_DEVICE = -8
    const val ERR_GONE = -9
    const val ERR_OFFLINE = -10

    // drawing flags
    const val DRAW_NO_ANNOTATIONS = 1
    const val DRAW_LCD_TEXT = 2
    const val DRAW_GRAYSCALE = 4
    const val DRAW_PRINTING = 8
    const val DRAW_ENHANCED = 16

    // pictures of pages, and pictures as pages
    const val PICTURE_PNG = 0
    const val PICTURE_JPEG = 1
    const val FIT_A4 = 0
    const val FIT_NATURAL = 1

    // PDF to other formats
    const val FORMAT_WORD = 0
    const val FORMAT_EXCEL = 1
    const val FORMAT_POWERPOINT = 2
    const val FORMAT_MARKDOWN = 3
    const val FORMAT_HTML = 4
    const val FORMAT_TEXT = 5

    // what convertToPdf gave (Output.number)
    const val CONVERTED_PDF = 0L
    const val CONVERTED_HTML = 1L

    // pickup sending (SendEvents.state)
    const val SEND_UPLOADING = 0
    const val SEND_UPLOADED = 1
    const val SEND_UPLOAD_FAILED = 2
    const val SEND_TAKEN = 3

    // --- general ---------------------------------------------------------------------------

    @JvmStatic external fun version(): String

    /** Loads PDFium from the app's own libraries. Safe to call again. */
    @JvmStatic external fun start(library: String?)

    /** Another relay for pickups, or null for InkLeaf's own. */
    @JvmStatic external fun relaySet(url: String?)

    /** A flag to call off drawing a page that's been scrolled past. */
    @JvmStatic external fun cancelNew(): Long
    @JvmStatic external fun cancelSet(cancel: Long)
    @JvmStatic external fun cancelFree(cancel: Long)

    // --- a PDF, read only ------------------------------------------------------------------

    @JvmStatic external fun pdfOpen(data: ByteArray, password: String?): Long
    @JvmStatic external fun pdfClose(pdf: Long)
    @JvmStatic external fun pdfPageCount(pdf: Long): Int

    /** [x, y, width, height, rotate] of a page's visible area, in points. */
    @JvmStatic external fun pdfPageGeometry(pdf: Long, page: Int): DoubleArray

    /**
     * A page (or the tile x, y, width, height of it; 0 sizes for the whole page) as RGBA pixels:
     * Output.bytes, with the width in Output.number's top 32 bits and the height in its bottom
     * 32. Null when cancelled. Rotation -1 keeps the file's own.
     */
    @JvmStatic external fun pdfDraw(pdf: Long, page: Int, rotation: Int, scale: Double, x: Int, y: Int, width: Int, height: Int, flags: Int, cancel: Long): Output?

    /** The same, straight into an ARGB_8888 Bitmap the size of the tile. False when cancelled. */
    @JvmStatic external fun pdfDrawInto(pdf: Long, page: Int, rotation: Int, scale: Double, x: Int, y: Int, flags: Int, cancel: Long, target: Bitmap): Boolean

    @JvmStatic external fun pdfPagePicture(pdf: Long, page: Int, dpi: Double, format: Int, quality: Int): ByteArray

    /** The PDF as Word, Excel, PowerPoint, Markdown, HTML or text (FORMAT_*). */
    @JvmStatic external fun pdfExport(pdf: Long, format: Int, title: String?, progress: Progress?): ByteArray

    // --- whole files -----------------------------------------------------------------------

    /** PNG and JPEG pictures as pages (FIT_*). */
    @JvmStatic external fun imagesToPdf(images: Array<ByteArray>, fit: Int): ByteArray

    /** [encrypted, opens without a password, page count], each 0 or 1 but the count. */
    @JvmStatic external fun fileInspect(data: ByteArray): IntArray
    @JvmStatic external fun fileDecrypt(data: ByteArray, password: String?): ByteArray
    @JvmStatic external fun fileRepair(data: ByteArray): ByteArray

    /** Output(the smaller file, a JSON report). */
    @JvmStatic external fun fileCompress(data: ByteArray, level: Int): Output
    @JvmStatic external fun fileProtect(data: ByteArray, request: String): ByteArray

    /** Output(the redacted file, a JSON report). */
    @JvmStatic external fun fileRedact(data: ByteArray, jobs: String): Output

    /** Output(the PDF/A copy, a JSON report). `fonts` is the folder of Liberation fonts. */
    @JvmStatic external fun filePdfa(data: ByteArray, title: String?, fonts: String): Output

    /** The differences, as JSON. */
    @JvmStatic external fun compare(first: ByteArray, second: ByteArray): String

    // --- fonts and text --------------------------------------------------------------------

    @JvmStatic external fun fontsAdd(key: String, name: String, source: Int, bold: Boolean, italic: Boolean, path: String, index: Int)
    @JvmStatic external fun fontsAddData(key: String, name: String, source: Int, bold: Boolean, italic: Boolean, data: ByteArray, index: Int)
    @JvmStatic external fun fontsAddScript(script: String, bold: Boolean, italic: Boolean, path: String, index: Int)
    @JvmStatic external fun fontsSetHan(script: String)
    @JvmStatic external fun fontsList(): String

    /** [width, height] of a text style (JSON), in points. */
    @JvmStatic external fun textMeasure(style: String): DoubleArray
    @JvmStatic external fun textMissingScripts(style: String): String

    // --- the editor ------------------------------------------------------------------------

    @JvmStatic external fun editorOpen(data: ByteArray, name: String, path: String?): Long
    @JvmStatic external fun editorFree(editor: Long)

    @JvmStatic external fun editorPages(editor: Long): String
    @JvmStatic external fun editorMarks(editor: Long, page: String): String
    @JvmStatic external fun editorForms(editor: Long): String
    @JvmStatic external fun editorDecor(editor: Long): String
    @JvmStatic external fun editorOutline(editor: Long): String
    @JvmStatic external fun editorSources(editor: Long): String

    /** [width, height] a page comes out at this scale. */
    @JvmStatic external fun editorPagePixels(editor: Long, page: String, scale: Double): IntArray

    /** As [pdfDraw], for a page of the document as edited (its marks aren't drawn). */
    @JvmStatic external fun editorDraw(editor: Long, page: String, scale: Double, x: Int, y: Int, width: Int, height: Int, flags: Int, cancel: Long): Output?
    @JvmStatic external fun editorDrawInto(editor: Long, page: String, scale: Double, x: Int, y: Int, flags: Int, cancel: Long, target: Bitmap): Boolean

    /** True when the mark (JSON, or its id for remove and front) was found. */
    @JvmStatic external fun editorAddMark(editor: Long, page: String, mark: String): Boolean
    @JvmStatic external fun editorUpdateMark(editor: Long, page: String, mark: String): Boolean
    @JvmStatic external fun editorRemoveMark(editor: Long, page: String, markId: String): Boolean
    @JvmStatic external fun editorBringToFront(editor: Long, page: String, markId: String): Boolean

    @JvmStatic external fun editorSetForm(editor: Long, name: String, value: String): Int
    @JvmStatic external fun editorSetDecor(editor: Long, decor: String): Int
    @JvmStatic external fun editorSetOutline(editor: Long, outline: String): Int
    @JvmStatic external fun editorSetCrop(editor: Long, pages: String, crop: String?): Int
    @JvmStatic external fun editorRotatePages(editor: Long, pages: String, degrees: Int): Int
    @JvmStatic external fun editorDeletePages(editor: Long, pages: String): Int
    @JvmStatic external fun editorMovePages(editor: Long, pages: String, to: Int): Int
    @JvmStatic external fun editorAddSource(editor: Long, data: ByteArray, name: String): String
    @JvmStatic external fun editorInsertPages(editor: Long, at: Int, pages: String): String
    @JvmStatic external fun editorInsertBlankPages(editor: Long, at: Int, count: Int, width: Double, height: Double): String
    @JvmStatic external fun editorAddPicture(editor: Long, data: ByteArray): String
    @JvmStatic external fun editorSetDateText(editor: Long, date: String?): Int
    @JvmStatic external fun editorDecorTexts(editor: Long, page: String): String

    @JvmStatic external fun editorTextRuns(editor: Long, page: String): String
    @JvmStatic external fun editorReplacementAt(editor: Long, page: String, x: Double, y: Double): String
    @JvmStatic external fun editorFind(editor: Long, query: String, matchCase: Boolean): String

    /** The caret nearest a point, or -1 when there's no text near it. */
    @JvmStatic external fun editorCaretAt(editor: Long, page: String, x: Double, y: Double): Int

    /** [start, end] of the word under a point, or null. */
    @JvmStatic external fun editorWordAt(editor: Long, page: String, x: Double, y: Double): IntArray?
    @JvmStatic external fun editorSelectedText(editor: Long, page: String, from: Int, to: Int): String
    @JvmStatic external fun editorSelectionQuads(editor: Long, page: String, from: Int, to: Int): String

    @JvmStatic external fun editorFileBookmarks(editor: Long): String
    @JvmStatic external fun editorAdoptNotes(editor: Long): Int
    @JvmStatic external fun editorFormWidgets(editor: Long): String

    @JvmStatic external fun editorCommit(editor: Long): Boolean
    @JvmStatic external fun editorRevert(editor: Long)
    @JvmStatic external fun editorUndo(editor: Long): Boolean
    @JvmStatic external fun editorRedo(editor: Long): Boolean
    @JvmStatic external fun editorCanUndo(editor: Long): Boolean
    @JvmStatic external fun editorCanRedo(editor: Long): Boolean
    @JvmStatic external fun editorIsDirty(editor: Long): Boolean

    @JvmStatic external fun editorSavePoint(editor: Long): Long
    @JvmStatic external fun savePointFree(point: Long)

    /** Output(the PDF with every edit baked in, a JSON list of warnings). `pages` null for all. */
    @JvmStatic external fun editorSave(editor: Long, pages: String?): Output
    @JvmStatic external fun editorMarkSaved(editor: Long, name: String, path: String?, point: Long)

    // --- OCR and enhance -------------------------------------------------------------------

    @JvmStatic external fun ocrStart(library: String, tessdata: String)
    @JvmStatic external fun editorHasText(editor: Long, page: String): Boolean

    /** [pages read, words found]. */
    @JvmStatic external fun editorRecognise(editor: Long, pages: String, languages: String, progress: Progress?): IntArray

    @JvmStatic external fun enhancePresets(): String
    @JvmStatic external fun editorSetEnhance(editor: Long, settings: String?): Int
    @JvmStatic external fun enhancedCopy(data: ByteArray, settings: String, progress: Progress?): ByteArray

    // --- share securely --------------------------------------------------------------------

    @JvmStatic external fun shareNewCode(): String

    /** The code written the standard way, or null if it isn't one. */
    @JvmStatic external fun shareCheckCode(typed: String): String?
    @JvmStatic external fun codeGroup(code: String): String

    /** A new device key, to keep sealed with Android Keystore. */
    @JvmStatic external fun deviceKeyNew(): ByteArray
    @JvmStatic external fun deviceReceiveCode(key: ByteArray): String

    /** 1 right, 2 a receive code mistyped or cut short, 0 not one. */
    @JvmStatic external fun receiveCodeCheck(code: String): Int
    @JvmStatic external fun lockForDevice(data: ByteArray, receiveCode: String, name: String): ByteArray
    @JvmStatic external fun isDeviceLocked(data: ByteArray): Boolean

    /** Output(the PDF inside, the name it was sent with). ERR_OTHER_DEVICE when it isn't for this phone. */
    @JvmStatic external fun openDeviceLocked(data: ByteArray, key: ByteArray): Output

    @JvmStatic external fun pickupNew(): Long

    /** A code or QR link: Output(number = the pickup's handle, text = Wi-Fi addresses as JSON). */
    @JvmStatic external fun pickupRead(typed: String): Output
    @JvmStatic external fun pickupInfo(pickup: Long): String
    @JvmStatic external fun pickupLink(pickup: Long, nearby: String?): String
    @JvmStatic external fun pickupSeal(pickup: Long, name: String, data: ByteArray): ByteArray

    /** Output(the file, its name). */
    @JvmStatic external fun pickupOpen(pickup: Long, data: ByteArray): Output
    @JvmStatic external fun pickupFree(pickup: Long)

    /** Offers sealed data on this network and uploads it; this phone's addresses as JSON. */
    @JvmStatic external fun pickupSend(pickup: Long, sealed: ByteArray, events: SendEvents?): String
    @JvmStatic external fun pickupStop(pickup: Long)

    /** Output(the sealed data, number = 0 over Wi-Fi or 1 over the internet). */
    @JvmStatic external fun pickupFetch(pickup: Long, nearby: String?): Output
    @JvmStatic external fun pickupForget(pickup: Long)

    // --- translate PDF ---------------------------------------------------------------------

    @JvmStatic external fun translationNew(editor: Long, pages: String?, language: String, budget: Long, small: Boolean): Long

    /** The next request for the AI as JSON, or null when there are no more. */
    @JvmStatic external fun translationNext(translation: Long): String?
    @JvmStatic external fun translationAnswer(translation: Long, id: Long, reply: String?)

    /** [lines changed, lines missed]. */
    @JvmStatic external fun translationFinish(translation: Long, editor: Long): IntArray
    @JvmStatic external fun translationFree(translation: Long)

    // --- other files to PDF ----------------------------------------------------------------

    /**
     * Output(number = CONVERTED_PDF with the PDF in bytes, or CONVERTED_HTML with a page for the
     * WebView to print in text: {"html", "page", "notes"}). Phones have no LibreOffice.
     */
    @JvmStatic external fun convertToPdf(name: String, data: ByteArray): Output
}

/** A failure inside the engine: [code] is one of Native.ERR_*. */
class EngineException(@JvmField val code: Int, message: String) : Exception(message)

/** What calls that give back more than one thing return; which parts are set depends on the call. */
class Output(@JvmField val bytes: ByteArray?, @JvmField val text: String?, @JvmField val number: Long)

/** Told how many of `total` are done; return false to stop. */
fun interface Progress {
    fun report(done: Int, total: Int): Boolean
}

/** Told what happens to a file being sent (Native.SEND_*), from the engine's own threads. */
fun interface SendEvents {
    fun event(id: String, state: Int, percent: Int, message: String)
}
