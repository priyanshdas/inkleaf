/* SPDX-License-Identifier: GPL-3.0-or-later */
/*
 * InkLeaf's PDF engine, as the apps see it.
 *
 * The desktop app (Qt) includes this directly; the Android app reaches the
 * same functions through a thin JNI layer. Everything else about InkLeaf
 * 4.0's PDF handling lives behind these calls.
 *
 * A few rules hold throughout:
 *
 * - Text going in and out is UTF-8. Strings the engine hands back are freed
 *   with ik_string_free, byte buffers with ik_bytes_free, pictures with
 *   ik_bitmap_free, page text with ik_text_free.
 * - Calls that can fail return IK_OK (0) or a negative IK_ERR_* code.
 *   ik_last_error() then says what went wrong, in words fit to show the user.
 *   It belongs to the thread that made the failing call.
 * - Anything structured (marks, page lists, decor, bookmarks) goes in and out
 *   as JSON, in the same shape InkLeaf 3.x used (see engine/src/model.rs).
 *   Drawing and page text, which happen constantly, use plain structs.
 * - Coordinates on a page are PDF points in the page's own user space:
 *   origin bottom-left, y going up, before any rotation.
 * - Every function may be called from any thread. Drawing is queued on the
 *   engine's own PDFium thread. A single IkEditor must not be changed from
 *   two threads at once, though; give each tab one owner.
 */

#ifndef INKLEAF_ENGINE_H
#define INKLEAF_ENGINE_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* --- errors ------------------------------------------------------------------- */

enum {
    IK_OK = 0,
    /* Something went wrong; ik_last_error() says what. */
    IK_ERR_FAILED = -1,
    /* The PDF needs a password, or the one given is wrong. */
    IK_ERR_PASSWORD = -2,
    /* Not a PDF, or too damaged to open. ik_pdf_repair may help. */
    IK_ERR_DAMAGED = -3,
    /* Protected in a way the engine can't open. */
    IK_ERR_SECURITY = -4,
    /* PDFium hasn't been started (ik_start), or couldn't be. */
    IK_ERR_NO_PDFIUM = -5,
    /* A request was cancelled before it began. Not really an error. */
    IK_ERR_CANCELLED = -6,
    /* A bad argument: a null pointer, an unknown id, JSON that doesn't fit. */
    IK_ERR_ARGUMENT = -7,
    /* A locked PDF meant for someone else's device. */
    IK_ERR_OTHER_DEVICE = -8,
    /* A pickup that isn't there any more: picked up, deleted, or past 7 days. */
    IK_ERR_GONE = -9,
    /* No connection to the internet. */
    IK_ERR_OFFLINE = -10
};

/* What went wrong in this thread's last failed call. Valid until its next call. */
const char *ik_last_error(void);

/* The code (IK_ERR_*) of this thread's last failed call: for calls that give back NULL. */
int ik_last_error_code(void);

/* The engine's version, such as "4.0.0-dev". */
const char *ik_version(void);

/* --- memory the engine hands back --------------------------------------------- */

typedef struct IkBytes {
    uint8_t *data;
    size_t len;
} IkBytes;

void ik_bytes_free(IkBytes bytes);
void ik_string_free(char *text);

/* --- starting up -------------------------------------------------------------- */

/*
 * Loads PDFium and starts its thread. `library` is the path to pdfium.dll or
 * libpdfium.so, or NULL to look beside the program (on Android, among the
 * app's own libraries). Safe to call more than once; later calls do nothing.
 */
int ik_start(const char *library);

/* --- cancelling ---------------------------------------------------------------- */

/*
 * A flag to call off drawing that hasn't started yet: when someone scrolls
 * past a page, cancel its request so the page they stop on comes sooner.
 */
typedef struct IkCancel IkCancel;

IkCancel *ik_cancel_new(void);
void ik_cancel_set(IkCancel *cancel);
void ik_cancel_free(IkCancel *cancel);

/* --- pictures and text ----------------------------------------------------------- */

/* Pixel byte order. Qt's ARGB32 images want BGRA; Android's bitmaps want RGBA. */
enum { IK_BGRA = 0, IK_RGBA = 1 };

/* Flags for drawing. */
enum {
    /* Leave out the annotations saved in the file. */
    IK_DRAW_NO_ANNOTATIONS = 1 << 0,
    /* Text smoothed for an LCD screen. */
    IK_DRAW_LCD_TEXT = 1 << 1,
    IK_DRAW_GRAYSCALE = 1 << 2,
    /* For a printer: annotations marked "don't print" stay off. */
    IK_DRAW_PRINTING = 1 << 3,
    /* With the document's page enhancement (ik_editor_set_enhance) applied. */
    IK_DRAW_ENHANCED = 1 << 4
};

/* A drawn page: 4 bytes a pixel, rows top first, `width * 4` bytes each, opaque. */
typedef struct IkBitmap {
    uint8_t *pixels;
    uint32_t width;
    uint32_t height;
} IkBitmap;

void ik_bitmap_free(IkBitmap bitmap);

/* One character on a page. */
typedef struct IkChar {
    /* The Unicode code point. */
    uint32_t ch;
    /* Where it sits, in user space. */
    float left, bottom, right, top;
    float font_size;
    /* Degrees counter-clockwise, as the text runs. */
    float angle;
    /* Index of its font in ik_text_font. */
    uint32_t font;
    /* 1 for a space or line break PDFium added to keep words apart. */
    uint8_t generated;
} IkChar;

typedef struct IkText IkText;

size_t ik_text_count(const IkText *text);
/* All the characters, in reading order; `ik_text_count` of them. */
const IkChar *ik_text_chars(const IkText *text);
/* A font's name as embedded, such as "ABCDEF+Calibri-Bold". NULL past the end. */
const char *ik_text_font(const IkText *text, size_t index);
void ik_text_free(IkText *text);

/* --- a PDF on its own, for viewing ----------------------------------------------- */

typedef struct IkPdf IkPdf;

/* Where a page sits and how it's turned, as the file says. */
typedef struct IkPageGeometry {
    /* The visible area (crop box inside media box), in user space. */
    double x, y, width, height;
    /* The file's own turn, in degrees clockwise: 0, 90, 180 or 270. */
    int32_t rotate;
} IkPageGeometry;

/*
 * Opens a PDF for drawing. The engine copies `data`. `password` may be NULL.
 * On failure, returns NULL and puts the IK_ERR_* code in `*error` (if given).
 */
IkPdf *ik_pdf_open(const uint8_t *data, size_t len, const char *password, int *error);
void ik_pdf_close(IkPdf *pdf);
int ik_pdf_page_count(const IkPdf *pdf);
int ik_pdf_page_geometry(const IkPdf *pdf, int page, IkPageGeometry *out);

/*
 * Draws a page (0-based) turned `rotation` degrees clockwise in total (or -1
 * for the file's own turn), at `scale` pixels per point. Only the
 * `tile_width` × `tile_height` part starting at (tile_x, tile_y) is drawn;
 * pass 0 for both sizes to draw it all. `cancel` may be NULL.
 */
int ik_pdf_draw(const IkPdf *pdf, int page, int rotation, double scale, int tile_x, int tile_y, int tile_width,
                int tile_height, int order, int flags, const IkCancel *cancel, IkBitmap *out);

int ik_pdf_text(const IkPdf *pdf, int page, IkText **out);

enum { IK_PICTURE_PNG = 0, IK_PICTURE_JPEG = 1 };

/*
 * A page as a picture file at `dpi` (36 to 1200): PNG, or JPEG at `quality`
 * (1 to 100; 3.x used 90). For PDF to JPG, save the document first
 * (ik_editor_save) and open the result, so the pictures carry every edit.
 */
int ik_pdf_page_picture(const IkPdf *pdf, int page, double dpi, int format, int quality, IkBytes *out);

/* --- whole-file tools ------------------------------------------------------------ */

enum { IK_FIT_A4 = 0, IK_FIT_NATURAL = 1 };

/*
 * JPG to PDF: a new PDF with one picture per page, in order. Pictures are
 * PNG or JPEG (turn WebP, GIF and BMP into PNG first). IK_FIT_A4 centres
 * each on an A4 page turned to suit it; IK_FIT_NATURAL makes each page
 * exactly the picture (taken as 96 dpi).
 */
int ik_images_to_pdf(const IkBytes *images, size_t count, int fit, IkBytes *out);

/* What a file is like before opening it. */
typedef struct IkInspection {
    uint8_t encrypted;
    /* Protected, but only against changes: opens without asking for a password. */
    uint8_t opens_without_password;
    uint32_t page_count;
} IkInspection;

int ik_file_inspect(const uint8_t *data, size_t len, IkInspection *out);
/* An unprotected copy. `password` may be "" for owner-only protection. */
int ik_file_decrypt(const uint8_t *data, size_t len, const char *password, IkBytes *out);
/* Rebuilds a damaged file from whatever can be found in it. */
int ik_file_repair(const uint8_t *data, size_t len, IkBytes *out);

enum { IK_COMPRESS_LIGHT = 0, IK_COMPRESS_BALANCED = 1, IK_COMPRESS_STRONG = 2 };

/* A smaller copy. `report` (may be NULL) gets JSON saying what changed. */
int ik_file_compress(const uint8_t *data, size_t len, int level, IkBytes *out, char **report);

/*
 * A copy locked with AES-256. `request` is JSON:
 * {"userPassword": "...", "ownerPassword": "...", "allowPrint": true, "allowCopy": false, "allowEdit": false}
 */
int ik_file_protect(const uint8_t *data, size_t len, const char *request, IkBytes *out);

/*
 * True redaction: removes the text under the boxes from the file itself.
 * `jobs` is JSON: [{"page": 0, "rects": [{"x0": 0, "y0": 0, "x1": 100, "y1": 20}]}].
 * `report` (may be NULL) gets JSON with what was removed and any warnings.
 */
int ik_file_redact(const uint8_t *data, size_t len, const char *jobs, IkBytes *out, char **report);

/* --- fonts and text ------------------------------------------------------------------- */

/*
 * The fonts text can be set in, beyond the 14 every PDF reader has. Font
 * files are only read when text first needs them. The list is shared by the
 * whole program.
 */

enum { IK_FONT_SYSTEM = 0, IK_FONT_DOCUMENT = 1 };

/*
 * Adds a face to a family the person can choose (making the family if new).
 * `key` is what text styles use in their "family" field; `name` is shown.
 * `index` picks the font inside a .ttc collection (0 otherwise).
 */
int ik_fonts_add(const char *key, const char *name, int source, int bold, int italic, const char *path, int index);
int ik_fonts_add_data(const char *key, const char *name, int source, int bold, int italic, const uint8_t *data, size_t len, int index);

/*
 * Sets a writing system's fallback font, for characters the chosen font
 * lacks: "latin", "arabic", "devanagari", "bengali", ... "sc", "tc", "jp",
 * "kr", and "symbols" for everything else (InkLeaf uses DejaVu Sans).
 */
int ik_fonts_add_script(const char *script, int bold, int italic, const char *path, int index);

/* Which forms Chinese characters take when the text doesn't say: "sc", "tc", "jp" or "kr". */
int ik_fonts_set_han(const char *script);

/* The families to offer, as JSON: [{"key", "name", "source", "styles": [[bold, italic], ...]}]. */
char *ik_fonts_list(void);

/* The size of a block of text, in points, as the editor and the saved PDF lay it out. `style` is a TextStyle as JSON. */
int ik_text_measure(const char *style, double *width, double *height);

/*
 * Writing systems the text needs whose fonts haven't been added (their
 * language packs aren't installed), as a JSON array of names. Text in them
 * is left out of a saved file, with a warning.
 */
char *ik_text_missing_scripts(const char *style);

/*
 * PDF/A-2b, for archiving. Fonts the file only names are embedded using the
 * Liberation fonts in `fonts_dir` (the repo's assets/fonts/liberation), which
 * have the same widths, so nothing moves. `title` is used if the file has
 * none. `report` (may be NULL) gets JSON: {"warnings": [...], "fontsEmbedded": n}.
 */
int ik_file_pdfa(const uint8_t *data, size_t len, const char *title, const char *fonts_dir, IkBytes *out, char **report);

/*
 * Compares two PDFs word by word (both unlocked). `changes` gets JSON:
 * [{"removed": [Word], "added": [Word]}], where a Word is
 * {"text", "page" (index in its file), "quad": [[x, y] × 4]}. Fails with a
 * message when the files are too different to compare this way.
 */
int ik_compare(const uint8_t *first, size_t first_len, const uint8_t *second, size_t second_len, char **changes);

/* --- editing ---------------------------------------------------------------------- */

/*
 * An open document: its pages, the marks on them, form values, decor and
 * bookmarks, with undo. Nothing is written to a file until it's saved.
 */
typedef struct IkEditor IkEditor;

/*
 * Opens unlocked PDF bytes for editing (run ik_file_decrypt first on a
 * protected file). `name` is shown to the user; `path` may be NULL.
 */
IkEditor *ik_editor_open(const uint8_t *data, size_t len, const char *name, const char *path, int *error);
void ik_editor_free(IkEditor *editor);

/* Reading. Each returns JSON to free with ik_string_free, or NULL on failure. */
char *ik_editor_pages(const IkEditor *editor);         /* [PageRef] */
char *ik_editor_marks(const IkEditor *editor, const char *page_id); /* [Annot] */
char *ik_editor_forms(const IkEditor *editor);         /* {name: value} */
char *ik_editor_decor(const IkEditor *editor);         /* Decor */
char *ik_editor_outline(const IkEditor *editor);       /* [OutlineItem] or null */
/* {"id", "name", "pages": [{"view": [x0, y0, x1, y1], "rotate"}]} for each source file. */
char *ik_editor_sources(const IkEditor *editor);

/* The size in pixels a whole page comes out at `scale`, as the editor shows it. */
int ik_editor_page_pixels(const IkEditor *editor, const char *page_id, double scale, uint32_t *width, uint32_t *height);

/* Draws a page as the editor shows it (its crop and turns included). Tiles as in ik_pdf_draw. */
int ik_editor_draw(IkEditor *editor, const char *page_id, double scale, int tile_x, int tile_y, int tile_width,
                   int tile_height, int order, int flags, const IkCancel *cancel, IkBitmap *out);
int ik_editor_text(IkEditor *editor, const char *page_id, IkText **out);

/*
 * Marks. These change what's shown but don't make an undo step by themselves:
 * call ik_editor_commit when a gesture ends, or ik_editor_revert to drop it.
 * Each returns 1 if something changed, 0 if not, or a negative error.
 */
int ik_editor_add_mark(IkEditor *editor, const char *page_id, const char *annot);
int ik_editor_update_mark(IkEditor *editor, const char *page_id, const char *annot);
int ik_editor_remove_mark(IkEditor *editor, const char *page_id, const char *annot_id);
int ik_editor_bring_to_front(IkEditor *editor, const char *page_id, const char *annot_id);
/* `value` is JSON: a string, or true/false for a tick box. */
int ik_editor_set_form(IkEditor *editor, const char *name, const char *value);

/* Each of these is its own undo step. Same return values as above. */
int ik_editor_set_decor(IkEditor *editor, const char *decor);
/* JSON bookmarks, or "null" to go back to the file's own. */
int ik_editor_set_outline(IkEditor *editor, const char *outline);
/* `page_ids` is a JSON array; `crop` a JSON {x, y, w, h}, or "null" to uncrop. */
int ik_editor_set_crop(IkEditor *editor, const char *page_ids, const char *crop);
int ik_editor_rotate_pages(IkEditor *editor, const char *page_ids, int degrees);
int ik_editor_delete_pages(IkEditor *editor, const char *page_ids);
/* Moves pages so they start at `to`, counting with them still in place. */
int ik_editor_move_pages(IkEditor *editor, const char *page_ids, int to);

/* Adds another PDF to take pages from. Returns its id (ik_string_free), or NULL. */
char *ik_editor_add_source(IkEditor *editor, const uint8_t *data, size_t len, const char *name);
/*
 * Puts pages in at `at`. `pages` is JSON: [["source id", page index], ...].
 * Their sticky notes come along as notes. Returns the new pages' ids as
 * JSON (ik_string_free), or NULL.
 */
char *ik_editor_insert_pages(IkEditor *editor, int at, const char *pages);
/*
 * Puts `count` blank pages of `width` × `height` points in at `at`. One undo
 * step. Returns the new pages' ids as JSON, or NULL.
 */
char *ik_editor_insert_blank_pages(IkEditor *editor, int at, int count, double width, double height);
/* Adds a PNG or JPEG for image marks and signatures. Returns its id, or NULL. */
char *ik_editor_add_picture(IkEditor *editor, const uint8_t *data, size_t len);

/*
 * How {date} reads in headers and footers, in the user's own format (say
 * "23/11/2026"). NULL goes back to the engine's "23 Nov 2026".
 */
int ik_editor_set_date_text(IkEditor *editor, const char *date);

/*
 * The watermark, page number, header and footer on a page, as JSON text
 * blocks ([Text], the same shape as text marks), for drawing on screen
 * exactly where the saved file will have them.
 */
char *ik_editor_decor_texts(const IkEditor *editor, const char *page_id);

/* --- reading what's on the pages ----------------------------------------------------------- */

/*
 * The text on a page as runs (one line in one font), as JSON:
 * [{"text", "x", "y", "width", "size", "angle", "font", "bold", "italic", "fontName", "colour", "start", "end"}].
 * (x, y) is where the baseline starts, in user space.
 */
char *ik_editor_text_runs(IkEditor *editor, const char *page_id);

/*
 * Clicking existing text at (x, y) in user space: a ready "replace" mark
 * for that line as JSON (add it with ik_editor_add_mark), or "null" when
 * there's no text there. It covers the old words in the colour around them
 * and starts with their size and colour, and with the file's own font when
 * that's safe to type with.
 */
char *ik_editor_replacement_at(IkEditor *editor, const char *page_id, double x, double y);

/*
 * Every place `query` appears, in page order, as JSON:
 * [{"pageId", "quads": [[[x, y] top-left, top-right, bottom-right, bottom-left], ...]}].
 * A space in the query matches any spaces and line breaks.
 */
char *ik_editor_find(IkEditor *editor, const char *query, int match_case);

/*
 * Selecting text. A caret is a position between characters of a page's
 * text (as ik_editor_text gives it). Each returns 1 when found, 0 when the
 * point is nowhere near text, or a negative error.
 */
int ik_editor_caret_at(IkEditor *editor, const char *page_id, double x, double y, int *caret);
/* The word under a point (a double click), as carets. */
int ik_editor_word_at(IkEditor *editor, const char *page_id, double x, double y, int *start, int *end);
/* The text between two carets, for copying (lines end with \n). */
char *ik_editor_selected_text(IkEditor *editor, const char *page_id, int from, int to);
/* Outlines around the text between two carets, one per line, as JSON quads. */
char *ik_editor_selection_quads(IkEditor *editor, const char *page_id, int from, int to);

/* --- what the file already holds ------------------------------------------------------------- */

/* The main file's own bookmarks as JSON OutlineItems pointing at editor pages, ready for ik_editor_set_outline. */
char *ik_editor_file_bookmarks(const IkEditor *editor);

/*
 * Reads the main file's sticky notes in as notes, so they can be edited and
 * deleted. Call once, right after opening. Returns how many, or an error.
 */
int ik_editor_adopt_notes(IkEditor *editor);

/*
 * The main file's form fields, one entry per widget, as JSON:
 * [{"pageId", "name", "kind", "rect": [x0, y0, x1, y1], "value", "onValue", "options": [[value, shown]],
 *   "multiline", "readOnly", "required", "maxLength", "fontSize", "rotation"}].
 * "kind" is text, checkbox, radio, dropdown, list, button or signature.
 */
char *ik_editor_form_widgets(const IkEditor *editor);

/* Undo. */
int ik_editor_commit(IkEditor *editor);
void ik_editor_revert(IkEditor *editor);
int ik_editor_undo(IkEditor *editor);
int ik_editor_redo(IkEditor *editor);
int ik_editor_can_undo(const IkEditor *editor);
int ik_editor_can_redo(const IkEditor *editor);
/* 1 when there are changes not yet saved. */
int ik_editor_is_dirty(const IkEditor *editor);

/* --- saving --------------------------------------------------------------------------- */

/*
 * Which state of the document a save was made from. Saving and writing the
 * file take a moment; edits made meanwhile mustn't be marked as saved.
 */
typedef struct IkSavePoint IkSavePoint;

IkSavePoint *ik_editor_save_point(const IkEditor *editor);
void ik_save_point_free(IkSavePoint *point);

/*
 * Builds the PDF with every edit baked in. `page_ids` is NULL for the whole
 * document, or a JSON array of page ids to save just those (Extract), kept in
 * document order. `warnings` (may be NULL) gets a JSON array of things the
 * user should hear about; the file was still made.
 *
 * Fields designed in the editor become real, fillable form fields, and
 * values typed into the PDF's own form are filled in.
 */
int ik_editor_save(const IkEditor *editor, const char *page_ids, IkBytes *out, char **warnings);

/* After the file is written: the document as of `point` is now saved as `name` (at `path`, which may be NULL). */
int ik_editor_mark_saved(IkEditor *editor, const char *name, const char *path, const IkSavePoint *point);

/* --- text recognition (OCR) ---------------------------------------------------- */

/*
 * Loads Tesseract (libtesseract.so, or its .dll on Windows) with the
 * language models (.traineddata, unpacked) in `tessdata`. Loading again
 * replaces it, say after a language pack is added to a new folder.
 */
int ik_ocr_start(const char *library, const char *tessdata);

/* 1 when a page already has words of its own, so it needn't be read; 0 when it's a scan. */
int ik_editor_has_text(IkEditor *editor, const char *page_id);

/*
 * Told how many pages of `total` are done, from any thread the call runs
 * on. Return 0 to stop: the pages read so far keep their words.
 */
typedef int (*IkProgress)(void *context, int done, int total);

/*
 * Reads scanned pages (a JSON array of page ids) and lays their words over
 * them as invisible text, so they can be found, selected and copied while
 * looking just the same. `languages` is like "eng" or "eng+hin". `progress`
 * may be NULL. Returns the number of pages read, and the words found in
 * `words` (may be NULL). This changes the scan's file itself and isn't an
 * undo step, but the document needs saving. It takes a few seconds a page,
 * so run it away from the interface thread.
 */
int ik_editor_recognise(IkEditor *editor, const char *page_ids, const char *languages,
                        IkProgress progress, void *context, int *words);

/* --- enhance pages --------------------------------------------------------------- */

/*
 * Settings are JSON, the same as 3.x's:
 * {"contrast": -50..100, "brightness": -50..50, "sharpness": 0..100,
 *  "whiten": bool, "greyscale": bool, "night": bool}
 * Missing ones are off.
 */

/* The ready-made settings, as [{"id": "auto"|"scan"|"faded"|"ink"|"night", "settings"}]. */
char *ik_enhance_presets(void);

/*
 * How this document's pages look when drawn with IK_DRAW_ENHANCED. Only
 * the page from the file changes: draw the user's marks on top afterwards.
 * Each page's paper and ink are measured once and remembered. NULL turns it off.
 */
int ik_editor_set_enhance(IkEditor *editor, const char *settings);

/*
 * A new PDF with every page drawn enhanced (night reading is screen only),
 * at the same page sizes. Save the document first and pass those bytes, so
 * edits are included. Pages that had text keep it, invisibly over the
 * picture, so the copy can still be searched; scanned pages can be read
 * with ik_editor_recognise afterwards. Returning 0 from `progress` stops it.
 */
int ik_enhanced_copy(const uint8_t *data, size_t len, const char *settings,
                     IkProgress progress, void *context, IkBytes *out);

/* --- share securely ------------------------------------------------------------- */

/*
 * The same codes and file formats as 3.x, so files locked or sent with 3.x
 * open in 4.0 and the other way round.
 *
 * Anyone with the code: ik_share_new_code makes a code, and the PDF is
 * protected with it as its password (ik_file_protect), so it opens in any
 * PDF app. Only one person's device: locked to their receive code, so it
 * opens only in InkLeaf on their device.
 */

/* A new code for "anyone with the code", like "K7QF2-M4TDX-8WNAP-3RJ9C". */
char *ik_share_new_code(void);

/* A typed share code written the standard way, or NULL if it isn't one. */
char *ik_share_check_code(const char *typed);

/* A code in groups of five, for showing. */
char *ik_code_group(const char *code);

/*
 * This device's key, made once and kept by the app sealed with the system
 * keychain (Windows DPAPI, the Secret Service on Linux, Android Keystore).
 * 32 bytes; 3.x's PKCS#8 form (48 bytes) is accepted too, so a key brought
 * across from 3.x keeps its receive code.
 */
int ik_device_key_new(IkBytes *private_key);

/* This device's receive code (55 characters), to give to people who send it locked PDFs. */
char *ik_device_receive_code(const uint8_t *private_key, size_t len);

/* 1 when a typed receive code is right, 2 when it looks like one but is mistyped or cut short, 0 otherwise. */
int ik_receive_code_check(const char *code);

/*
 * A PDF locked so only the device with this receive code can open it, as
 * a normal PDF file: other apps show a page saying what it is. `name` is the
 * file name it opens as.
 */
int ik_lock_for_device(const uint8_t *data, size_t len, const char *receive_code, const char *name, IkBytes *out);

/* 1 when a file is a PDF locked to a device. Quick even for big files. */
int ik_is_device_locked(const uint8_t *data, size_t len);

/*
 * The PDF inside a device-locked file, and the name it was sent with
 * (`name` may be NULL). IK_ERR_OTHER_DEVICE when it was locked for someone
 * else; IK_ERR_DAMAGED when it's broken.
 */
int ik_open_device_locked(const uint8_t *data, size_t len, const uint8_t *private_key, size_t key_len,
                          char **name, IkBytes *out);

/*
 * Pickup codes: a file sealed with a code, so the other person needs only
 * the code (or its QR code) to get it.
 */
typedef struct IkPickup IkPickup;

IkPickup *ik_pickup_new(void);

/*
 * A pickup code as typed or pasted, or the link from its QR code; NULL if
 * it isn't one. `nearby` (may be NULL) gets the Wi-Fi addresses in the
 * link, as a JSON array.
 */
IkPickup *ik_pickup_read(const char *text, char **nearby);

/* {"code", "id", "check", "deleteToken"}: the code to show, and what the relay needs. */
char *ik_pickup_info(const IkPickup *pickup);

/* The link for its QR code; `nearby` is a JSON array of "address:port", or NULL. */
char *ik_pickup_link(const IkPickup *pickup, const char *nearby);

int ik_pickup_seal(const IkPickup *pickup, const char *name, const uint8_t *data, size_t len, IkBytes *sealed);

/* The file and its name; IK_ERR_DAMAGED when it wasn't sealed with this code or was damaged. */
int ik_pickup_open(const IkPickup *pickup, const uint8_t *data, size_t len, char **name, IkBytes *file);

void ik_pickup_free(IkPickup *pickup);

/* --- sending pickups ------------------------------------------------------------- */

/*
 * A sealed pickup travels straight over the same Wi-Fi when the other
 * device is on it, and through the relay otherwise. Works with 3.x on the
 * other end. The relay only ever sees scrambled bytes.
 */

/* Uses another relay (someone's own, or a test one); NULL goes back to InkLeaf's. */
int ik_relay_set(const char *url);

enum { IK_SEND_UPLOADING = 0, IK_SEND_UPLOADED = 1, IK_SEND_UPLOAD_FAILED = 2, IK_SEND_TAKEN = 3 };

/*
 * Told what happens to a file being sent, from the engine's own threads:
 * uploading (with `percent`), uploaded, upload failed (with `message`), or
 * taken by someone on the same Wi-Fi.
 */
typedef void (*IkSendEvent)(void *context, const char *id, int state, int percent, const char *message);

/*
 * Offers sealed data (from ik_pickup_seal) on this network straight away
 * and uploads it to the relay in the background. `nearby` (may be NULL)
 * gets this device's Wi-Fi addresses as JSON, for ik_pickup_link's QR code.
 * Keep `context` alive until the upload has finished or failed and
 * ik_pickup_stop has been called.
 */
int ik_pickup_send(const IkPickup *pickup, const uint8_t *sealed, size_t len, IkSendEvent events, void *context, char **nearby);

/* Stops offering it on this network (it stays on the relay until picked up). */
int ik_pickup_stop(const IkPickup *pickup);

/*
 * Gets sealed data: from the same Wi-Fi if it's there (by `nearby`, the
 * addresses ik_pickup_read found, which may be NULL, or by asking around),
 * otherwise from the relay. `via` (may be NULL) is 0 for Wi-Fi, 1 for the
 * internet. IK_ERR_GONE or IK_ERR_OFFLINE when it can't. Takes up to a few
 * seconds, longer for big files: run it away from the interface thread.
 */
int ik_pickup_fetch(const IkPickup *pickup, const char *nearby, IkBytes *sealed, int *via);

/* Once it's opened: removes it from the relay, so nobody else can fetch even the scrambled copy. */
int ik_pickup_forget(const IkPickup *pickup);

/* --- translate PDF ---------------------------------------------------------------- */

/*
 * Everything but the call to the AI, which the app makes with the service
 * and key the user chose. The same steps and instructions as 3.x:
 *
 *   IkTranslation *t = ik_translation_new(editor, NULL, "Italian", budget, small);
 *   while ((batch = ik_translation_next(t))) {
 *       reply = ask the AI (batch's "system", "prompt", "maxTokens");
 *       ik_translation_answer(t, batch's "id", reply);   // "" if the AI failed
 *   }
 *   changed = ik_translation_finish(t, editor, &missed);
 *   ik_translation_free(t);
 *
 * Make a copy of the document first (as 3.x did: the translation opens in a
 * new tab) and translate that. Before finishing, check the translated text's
 * scripts have fonts (ik_text_missing_scripts), so lines are fitted right.
 */
typedef struct IkTranslation IkTranslation;

/*
 * Reads the lines on these pages (a JSON array of page ids, or NULL for all).
 * `budget` is how many characters the AI takes at once; `small` is 1 for a
 * model on this device, which gets fewer lines at a time.
 */
IkTranslation *ik_translation_new(IkEditor *editor, const char *page_ids, const char *language, size_t budget, int small);

/*
 * The next request for the AI as JSON, or NULL when there are no more:
 * {"id", "system", "prompt", "maxTokens", "retry", "number", "of"}.
 * "retry" is true for the second go at lines the AI missed; "number" of "of"
 * is for the progress message.
 */
char *ik_translation_next(IkTranslation *t);

/* The AI's reply to a request. If the very first request fails, stop and say why. */
int ik_translation_answer(IkTranslation *t, size_t id, const char *reply);

/*
 * Puts the translated lines over the originals, as one undo step: each on
 * the background around it, in its ink, squeezed to fit. Returns how many
 * lines changed; `missed` (may be NULL) gets how many the AI never
 * translated (left as they were). Fails when the AI sent nothing back at all.
 */
int ik_translation_finish(IkTranslation *t, IkEditor *editor, int *missed);

void ik_translation_free(IkTranslation *t);

/* --- converting other files to PDF --------------------------------------------------- */

/*
 * Word, Excel, PowerPoint, OpenDocument, CSV, text, Markdown, HTML and
 * pictures to PDF, as 3.x did. With LibreOffice installed, office files go
 * through it and keep their exact layout. Otherwise InkLeaf's own
 * converters make a print-ready HTML page, which the app prints with the
 * system's web engine (WebView2 on Windows, WebView on Android, Qt
 * WebEngine on Linux).
 */

/* Where LibreOffice's program is, or NULL when it isn't installed. Desktop only. */
char *ik_office_find(void);

enum { IK_CONVERTED_PDF = 0, IK_CONVERTED_HTML = 1 };

/*
 * Converts one file (`name` says its type, by extension). `soffice` is
 * LibreOffice's program (from ik_office_find) or NULL not to use it, and
 * `office_profile` a folder of the app's own for LibreOffice's settings.
 *
 * Returns IK_CONVERTED_PDF with the PDF in `pdf`, or IK_CONVERTED_HTML with
 * `pdf` empty and the page to print in `details`:
 *   {"html", "page": {"width"?, "height"? (inches; A4 when missing),
 *    "landscape", "margin"? (inches; 0.8 when missing), "backgrounds",
 *    "cssPageSize", "offline"}, "notes": [{"code", "text"}]}
 * With "offline", print with scripts off and nothing loaded but the page
 * itself and data: pictures. `details` (may be NULL) has "notes" either way:
 * things to tell the user about how faithful the result is, each with a
 * code ("built-in", "simplified", "web-offline") for showing it translated.
 * Pictures other than PNG and JPEG should be made PNG first.
 */
int ik_convert_to_pdf(const char *name, const uint8_t *data, size_t len, const char *soffice, const char *office_profile,
                      IkBytes *pdf, char **details);

/* --- PDF to other formats ------------------------------------------------------------ */

enum {
    IK_FORMAT_WORD = 0,       /* .docx: headings, paragraphs, scanned pages as pictures */
    IK_FORMAT_EXCEL = 1,      /* .xlsx: each page's table on a sheet, numbers as numbers */
    IK_FORMAT_POWERPOINT = 2, /* .pptx: a slide showing each page, its text in the notes */
    IK_FORMAT_MARKDOWN = 3,   /* .md */
    IK_FORMAT_HTML = 4,       /* .html, one file with its pictures inside */
    IK_FORMAT_TEXT = 5        /* .txt */
};

/*
 * A PDF as another format, as 3.x made them. Save the document first and
 * open those bytes, so edits are included. A PDF only knows where text is
 * drawn, so the structure is worked out: lines, paragraphs, headings by
 * size, and pages with almost no text (scans) kept as pictures. `progress`
 * (may be NULL) is told pages done; returning 0 stops it. `title` may be NULL.
 */
int ik_pdf_export(const IkPdf *pdf, int format, const char *title, IkProgress progress, void *context, IkBytes *out);

#ifdef __cplusplus
}
#endif

#endif /* INKLEAF_ENGINE_H */
