// SPDX-License-Identifier: GPL-3.0-or-later
// Uses the engine the way the desktop app will: only through
// inkleaf_engine.h, from C++. Run by engine/tests/c/run.sh.
//
//   smoke <pdfium library> <fixtures folder>

#include "inkleaf_engine.h"

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <iterator>
#include <string>
#include <thread>
#include <vector>

static int failures = 0;

static void check(bool ok, const char *what) {
    std::printf("%s %s\n", ok ? "ok  " : "FAIL", what);
    if (!ok) {
        std::printf("     last error: %s\n", ik_last_error());
        failures++;
    }
}

static std::vector<uint8_t> read(const std::string &path) {
    std::ifstream in(path, std::ios::binary);
    return std::vector<uint8_t>(std::istreambuf_iterator<char>(in), {});
}

/** Takes a JSON string from the engine, frees it, and hands back a copy. */
static std::string take(char *json) {
    std::string copy = json ? json : "";
    ik_string_free(json);
    return copy;
}

/** The first page id in a pages list, the cheap way (the app uses a JSON library). */
static std::string first_page_id(const std::string &pages) {
    auto start = pages.find("\"id\":\"") + 6;
    return pages.substr(start, pages.find('"', start) - start);
}

int main(int argc, char **argv) {
    if (argc < 3) {
        std::fprintf(stderr, "usage: smoke <pdfium library> <fixtures folder>\n");
        return 2;
    }
    std::string fixtures = argv[2];
    std::printf("engine %s\n", ik_version());

    // before PDFium is started, opening says so instead of crashing
    auto sample = read(fixtures + "/sample.pdf");
    int error = 0;
    check(ik_pdf_open(sample.data(), sample.size(), nullptr, &error) == nullptr && error == IK_ERR_NO_PDFIUM,
          "asks for PDFium to be started first");
    check(ik_start(argv[1]) == IK_OK, "starts PDFium");
    check(ik_start(argv[1]) == IK_OK, "starting twice is fine");

    // --- whole-file tools ---
    auto locked = read(fixtures + "/password.pdf");
    IkInspection info{};
    check(ik_file_inspect(locked.data(), locked.size(), &info) == IK_OK && info.encrypted && !info.opens_without_password,
          "sees that password.pdf needs a password");
    check(ik_pdf_open(locked.data(), locked.size(), nullptr, &error) == nullptr && error == IK_ERR_PASSWORD,
          "won't open it without one");
    IkBytes unlocked{};
    check(ik_file_decrypt(locked.data(), locked.size(), "wrong", &unlocked) == IK_ERR_PASSWORD, "rejects a wrong password");
    check(std::strlen(ik_last_error()) > 0, "and says why");
    check(ik_file_decrypt(locked.data(), locked.size(), "open-sesame", &unlocked) == IK_OK && unlocked.len > 0,
          "unlocks it with the right one");

    // --- viewing ---
    IkPdf *pdf = ik_pdf_open(unlocked.data, unlocked.len, nullptr, &error);
    ik_bytes_free(unlocked);
    check(pdf != nullptr && error == IK_OK, "opens the unlocked copy");
    check(ik_pdf_page_count(pdf) == 3, "three pages");
    IkPageGeometry g{};
    check(ik_pdf_page_geometry(pdf, 0, &g) == IK_OK && g.width > 500 && g.height > 800, "A4-ish page");
    IkBitmap bitmap{};
    check(ik_pdf_draw(pdf, 0, -1, 1.0, 0, 0, 0, 0, IK_BGRA, 0, nullptr, &bitmap) == IK_OK, "draws page 1");
    check(bitmap.width == static_cast<uint32_t>(g.width + 0.5) && bitmap.height == static_cast<uint32_t>(g.height + 0.5),
          "at one pixel per point");
    ik_bitmap_free(bitmap);
    check(ik_pdf_draw(pdf, 99, -1, 1.0, 0, 0, 0, 0, IK_BGRA, 0, nullptr, &bitmap) == IK_ERR_FAILED, "page 100 doesn't exist");

    IkCancel *cancel = ik_cancel_new();
    ik_cancel_set(cancel);
    check(ik_pdf_draw(pdf, 0, -1, 1.0, 0, 0, 0, 0, IK_BGRA, 0, cancel, &bitmap) == IK_ERR_CANCELLED, "a cancelled draw is skipped");
    ik_cancel_free(cancel);

    IkText *text = nullptr;
    check(ik_pdf_text(pdf, 0, &text) == IK_OK && ik_text_count(text) > 20, "reads page 1's text");
    std::string words;
    for (size_t i = 0; i < ik_text_count(text); i++) words += static_cast<char>(ik_text_chars(text)[i].ch & 0x7f);
    check(words.find("Invoice number") != std::string::npos, "and finds \"Invoice number\" in it");
    check(ik_text_font(text, 0) != nullptr && ik_text_font(text, 1000) == nullptr, "names its fonts");
    ik_text_free(text);
    ik_pdf_close(pdf);

    // --- editing ---
    IkEditor *editor = ik_editor_open(sample.data(), sample.size(), "sample.pdf", nullptr, &error);
    check(editor != nullptr, "opens sample.pdf for editing");
    std::string page = first_page_id(take(ik_editor_pages(editor)));
    uint32_t w = 0, h = 0;
    ik_editor_page_pixels(editor, page.c_str(), 1.0, &w, &h);
    std::string ids = "[\"" + page + "\"]";
    check(ik_editor_rotate_pages(editor, ids.c_str(), 90) == 1, "turns page 1 a quarter");
    check(ik_editor_draw(editor, page.c_str(), 1.0, 0, 0, 0, 0, IK_RGBA, 0, nullptr, &bitmap) == IK_OK &&
              bitmap.width == h && bitmap.height == w,
          "and draws it turned");
    ik_bitmap_free(bitmap);

    std::string mark = R"({"id":"w1","type":"whiteout","x":10,"y":10,"w":50,"h":20,"color":"#ffffff"})";
    check(ik_editor_add_mark(editor, page.c_str(), mark.c_str()) == 1 && ik_editor_commit(editor) == 1, "adds a whiteout");
    check(take(ik_editor_marks(editor, page.c_str())).find("\"whiteout\"") != std::string::npos, "and lists it");
    check(ik_editor_add_mark(editor, page.c_str(), "{\"type\":\"nonsense\"}") == IK_ERR_ARGUMENT, "rejects a mark that doesn't fit");
    check(ik_editor_is_dirty(editor) == 1 && ik_editor_undo(editor) == 1 && ik_editor_undo(editor) == 1, "undoes both steps");
    check(ik_editor_is_dirty(editor) == 0 && ik_editor_can_redo(editor) == 1, "back to as opened");
    check(ik_editor_delete_pages(editor, "[]") == 0, "deleting nothing changes nothing");

    // --- saving ---
    check(ik_editor_redo(editor) == 1 && ik_editor_redo(editor) == 1, "redoes the turn and the whiteout");
    IkSavePoint *point = ik_editor_save_point(editor);
    IkBytes saved{};
    char *warnings = nullptr;
    check(ik_editor_save(editor, nullptr, &saved, &warnings) == IK_OK && saved.len > 1000, "saves the document");
    check(take(warnings) == "[]", "with nothing to warn about");
    IkPdf *reopened = ik_pdf_open(saved.data, saved.len, nullptr, &error);
    IkPageGeometry turned{};
    check(reopened && ik_pdf_page_geometry(reopened, 0, &turned) == IK_OK && turned.rotate == 90, "the saved page 1 is turned");
    ik_pdf_close(reopened);
    ik_bytes_free(saved);
    check(ik_editor_mark_saved(editor, "sample.pdf", "/tmp/sample.pdf", point) == IK_OK && ik_editor_is_dirty(editor) == 0,
          "and is marked saved");
    ik_save_point_free(point);
    std::string text_mark = R"({"id":"t1","type":"text","text":"Hi","size":12,"font":"sans","bold":false,"italic":false,"color":"#000","x":50,"y":50,"angle":0})";
    ik_editor_add_mark(editor, page.c_str(), text_mark.c_str());
    check(ik_editor_save(editor, nullptr, &saved, nullptr) == IK_OK, "text saves");
    ik_bytes_free(saved);

    // --- fonts and text ---
    std::string fonts = std::string(argv[2]) + "/../fonts/";
    check(ik_fonts_add("liberation", "Liberation Sans", IK_FONT_SYSTEM, 0, 0, (fonts + "LiberationSans-Regular.ttf").c_str(), 0) == IK_OK,
          "adds an installed font");
    check(take(ik_fonts_list()).find("Liberation Sans") != std::string::npos, "and lists it");
    check(ik_fonts_add_script("klingon", 0, 0, "x.ttf", 0) == IK_ERR_ARGUMENT, "rejects a writing system it doesn't know");
    check(ik_fonts_set_han("jp") == IK_OK && ik_fonts_set_han("latin") == IK_ERR_ARGUMENT, "Chinese forms are sc, tc, jp or kr");
    double width = 0, height = 0;
    std::string style = R"({"text":"Hello\nworld","size":10,"font":"sans","bold":false,"italic":false,"color":"#000"})";
    check(ik_text_measure(style.c_str(), &width, &height) == IK_OK && width > 20 && width < 30 && height == 24, "measures two lines of text");
    std::string thai = R"({"text":"สวัสดี","size":10,"font":"sans","bold":false,"italic":false,"color":"#000"})";
    check(take(ik_text_missing_scripts(thai.c_str())) == "[\"thai\"]", "knows Thai needs its language pack");

    // --- page numbers and the like ---
    std::string decor = R"({"watermark":null,"numbers":{"style":"page-n-of-total","vertical":"bottom","align":"center","size":10,"start":1,"skipFirst":false},"header":{"left":"{file}","center":"","right":"{date}","size":9},"footer":null})";
    check(ik_editor_set_decor(editor, decor.c_str()) == 1, "sets page numbers and a header");
    check(ik_editor_set_date_text(editor, "23/11/2026") == IK_OK, "takes the user's date format");
    std::string texts = take(ik_editor_decor_texts(editor, page.c_str()));
    check(texts.find("Page 1 of 3") != std::string::npos && texts.find("23/11/2026") != std::string::npos && texts.find("\"sample\"") != std::string::npos,
          "lays out the page's number and header for the screen");
    check(ik_editor_save(editor, nullptr, &saved, nullptr) == IK_OK, "and saves them");
    ik_bytes_free(saved);

    // --- reading ---
    check(take(ik_editor_text_runs(editor, page.c_str())).find("Invoice number") != std::string::npos, "lists the page's lines");
    std::string edit = take(ik_editor_replacement_at(editor, page.c_str(), 100, 764));
    check(edit.find("\"type\":\"replace\"") != std::string::npos && edit.find("\"original\":\"Invoice number") != std::string::npos,
          "clicking a line gives a ready edit");
    check(ik_editor_add_mark(editor, page.c_str(), edit.c_str()) == 1, "which can be added as it is");
    check(take(ik_editor_replacement_at(editor, page.c_str(), 300, 100)) == "null", "and nothing on empty paper");
    check(take(ik_editor_find(editor, "priya sharma", 0)).find("\"quads\"") != std::string::npos, "finds words");
    check(take(ik_editor_file_bookmarks(editor)) == "[]", "this file has no bookmarks");
    check(ik_editor_adopt_notes(editor) == 0, "nor notes");
    auto form_bytes = read(fixtures + "/form.pdf");
    IkEditor *form = ik_editor_open(form_bytes.data(), form_bytes.size(), "form.pdf", nullptr, &error);
    std::string widgets = take(ik_editor_form_widgets(form));
    check(widgets.find("\"name\":\"room_type\"") != std::string::npos && widgets.find("\"kind\":\"dropdown\"") != std::string::npos,
          "lists a form's fields for the form layer");
    ik_editor_free(form);

    // --- selecting, blank pages, pictures ---
    int caret_a = 0, caret_b = 0;
    check(ik_editor_word_at(editor, page.c_str(), 380, 764, &caret_a, &caret_b) == 1, "finds the word under a point");
    check(take(ik_editor_selected_text(editor, page.c_str(), caret_a, caret_b)) == "Aurora", "and copies it");
    check(ik_editor_caret_at(editor, page.c_str(), 400, 150, &caret_a) == 0, "no caret far from text");
    check(take(ik_editor_insert_blank_pages(editor, 0, 2, 595.28, 841.89)).find("\"p_") != std::string::npos, "adds blank pages");
    IkBytes pictures[2] = {};
    IkPdf *pages_pdf = ik_pdf_open(sample.data(), sample.size(), nullptr, &error);
    check(ik_pdf_page_picture(pages_pdf, 0, 72, IK_PICTURE_PNG, 0, &pictures[0]) == IK_OK && pictures[0].data[1] == 'P', "a page as a PNG");
    check(ik_pdf_page_picture(pages_pdf, 1, 96, IK_PICTURE_JPEG, 90, &pictures[1]) == IK_OK && pictures[1].data[0] == 0xFF, "and as a JPEG");
    IkBytes made{};
    check(ik_images_to_pdf(pictures, 2, IK_FIT_A4, &made) == IK_OK, "pictures back into a PDF");
    IkPdf *remade = ik_pdf_open(made.data, made.len, nullptr, &error);
    check(remade && ik_pdf_page_count(remade) == 2, "one page each");
    ik_pdf_close(remade);
    ik_bytes_free(made);
    ik_bytes_free(pictures[0]);
    ik_bytes_free(pictures[1]);
    ik_pdf_close(pages_pdf);

    // --- PDF/A and compare ---
    IkBytes archived{};
    char *report = nullptr;
    std::string liberation = std::string(argv[2]) + "/../../assets/fonts/liberation";
    check(ik_file_pdfa(sample.data(), sample.size(), "Sample", liberation.c_str(), &archived, &report) == IK_OK &&
              take(report).find("\"fontsEmbedded\":") != std::string::npos,
          "makes a PDF/A copy");
    char *differences = nullptr;
    check(ik_compare(sample.data(), sample.size(), archived.data, archived.len, &differences) == IK_OK && take(differences) == "[]",
          "and it has the same words as the original");
    ik_bytes_free(archived);

    // --- enhance pages ---
    check(take(ik_enhance_presets()).find("\"id\":\"faded\"") != std::string::npos, "lists the enhance presets");
    auto faded_bytes = read(fixtures + "/faded.pdf");
    IkEditor *faded = ik_editor_open(faded_bytes.data(), faded_bytes.size(), "faded.pdf", nullptr, &error);
    std::string faded_page = first_page_id(take(ik_editor_pages(faded)));
    IkBitmap plain{}, enhanced{};
    check(ik_editor_draw(faded, faded_page.c_str(), 0.3, 0, 0, 0, 0, IK_RGBA, 0, nullptr, &plain) == IK_OK, "draws a faded page");
    check(ik_editor_set_enhance(faded, "{\"contrast\":45,\"brightness\":-6,\"sharpness\":40,\"whiten\":true}") == IK_OK, "takes enhance settings");
    check(ik_editor_draw(faded, faded_page.c_str(), 0.3, 0, 0, 0, 0, IK_RGBA, IK_DRAW_ENHANCED, nullptr, &enhanced) == IK_OK &&
              enhanced.pixels[0] > plain.pixels[0] && enhanced.pixels[2] > plain.pixels[2],
          "and draws it with whiter paper");
    ik_bitmap_free(plain);
    ik_bitmap_free(enhanced);
    ik_editor_free(faded);
    IkBytes copy{};
    int steps = 0;
    auto step = [](void *context, int, int) -> int { ++*static_cast<int *>(context); return 1; };
    check(ik_enhanced_copy(faded_bytes.data(), faded_bytes.size(), "{\"whiten\":true}", step, &steps, &copy) == IK_OK && steps >= 2,
          "makes an enhanced copy");
    IkPdf *copied = ik_pdf_open(copy.data, copy.len, nullptr, &error);
    check(copied && ik_pdf_page_count(copied) == 2, "with every page");
    ik_pdf_close(copied);
    ik_bytes_free(copy);

    // --- share securely ---
    std::string share_code = take(ik_share_new_code());
    check(share_code.size() == 23 && take(ik_share_check_code("k7qf2 m4tdx 8wnap 3rj9c")) == "K7QF2-M4TDX-8WNAP-3RJ9C", "makes and reads share codes");
    IkBytes device{};
    check(ik_device_key_new(&device) == IK_OK && device.len == 32, "makes a device key");
    std::string receive = take(ik_device_receive_code(device.data, device.len));
    check(ik_receive_code_check(receive.c_str()) == 1 && ik_receive_code_check(receive.substr(0, 54).append("Z").c_str()) == 2,
          "checks receive codes");
    IkBytes locked_pdf{};
    check(ik_lock_for_device(sample.data(), sample.size(), receive.c_str(), "Bill.pdf", &locked_pdf) == IK_OK &&
              ik_is_device_locked(locked_pdf.data, locked_pdf.len) == 1 && ik_is_device_locked(sample.data(), sample.size()) == 0,
          "locks a PDF for a device");
    char *sent_as = nullptr;
    IkBytes unlocked_pdf{};
    check(ik_open_device_locked(locked_pdf.data, locked_pdf.len, device.data, device.len, &sent_as, &unlocked_pdf) == IK_OK &&
              take(sent_as) == "Bill.pdf" && unlocked_pdf.len == sample.size(),
          "and opens it there");
    IkBytes stranger{};
    ik_device_key_new(&stranger);
    check(ik_open_device_locked(locked_pdf.data, locked_pdf.len, stranger.data, stranger.len, nullptr, &unlocked_pdf) == IK_ERR_OTHER_DEVICE,
          "but not on someone else's");
    ik_bytes_free(unlocked_pdf);
    ik_bytes_free(locked_pdf);
    ik_bytes_free(stranger);
    ik_bytes_free(device);
    IkPickup *sending = ik_pickup_new();
    IkBytes sealed{};
    check(ik_pickup_seal(sending, "Bill.pdf", sample.data(), sample.size(), &sealed) == IK_OK, "seals a file for a pickup code");
    std::string link = take(ik_pickup_link(sending, "[\"192.168.1.20:52114\"]"));
    char *nearby = nullptr;
    IkPickup *receiving = ik_pickup_read(link.c_str(), &nearby);
    IkBytes got{};
    check(receiving && take(nearby) == "[\"192.168.1.20:52114\"]" &&
              ik_pickup_open(receiving, sealed.data, sealed.len, nullptr, &got) == IK_OK && got.len == sample.size(),
          "and its QR link opens it");
    check(take(ik_pickup_info(receiving)).find("\"deleteToken\"") != std::string::npos, "with what the relay needs");
    // sending it over this network; the relay is out of reach on purpose
    ik_relay_set("http://127.0.0.1:9");
    struct Told { std::atomic<int> failed{0}; } told;
    auto on_event = [](void *context, const char *, int state, int, const char *) {
        if (state == IK_SEND_UPLOAD_FAILED) static_cast<Told *>(context)->failed = 1;
    };
    char *addresses = nullptr;
    check(ik_pickup_send(sending, sealed.data, sealed.len, on_event, &told, &addresses) == IK_OK, "offers it on this network");
    IkBytes fetched{};
    int via = -1;
    check(ik_pickup_fetch(receiving, addresses, &fetched, &via) == IK_OK && via == 0 && fetched.len == sealed.len,
          "and another device gets it over Wi-Fi");
    ik_string_free(addresses);
    ik_bytes_free(fetched);
    for (int i = 0; i < 200 && !told.failed; i++) std::this_thread::sleep_for(std::chrono::milliseconds(20));
    check(told.failed == 1, "says when the relay can't be reached");
    ik_pickup_stop(sending);
    IkPickup *unknown = ik_pickup_new();
    check(ik_pickup_fetch(unknown, nullptr, &fetched, &via) == IK_ERR_OFFLINE, "an unreachable relay is offline, not a crash");
    ik_pickup_free(unknown);
    ik_relay_set(nullptr);
    ik_bytes_free(got);
    ik_bytes_free(sealed);
    ik_pickup_free(sending);
    ik_pickup_free(receiving);

    // --- translate PDF, with a stand-in for the AI ---
    IkEditor *to_translate = ik_editor_open(sample.data(), sample.size(), "sample.pdf", nullptr, &error);
    IkTranslation *translation = ik_translation_new(to_translate, nullptr, "Italian", 20000, 0);
    int batches = 0;
    while (char *raw = ik_translation_next(translation)) {
        std::string batch = take(raw);
        size_t id = std::stoul(batch.substr(batch.find("\"id\":") + 5));
        int lines = 0;
        for (size_t at = batch.find("| "); at != std::string::npos; at = batch.find("| ", at + 1)) lines++;
        std::string reply;
        for (int k = 1; k <= lines; k++) reply += std::to_string(k) + "| tradotto " + std::to_string(k) + "\n";
        ik_translation_answer(translation, id, reply.c_str());
        batches++;
    }
    int missed = -1;
    check(batches == 1 && ik_translation_finish(translation, to_translate, &missed) == 7 && missed == 0, "translates a document's lines");
    ik_translation_free(translation);
    check(take(ik_editor_marks(to_translate, first_page_id(take(ik_editor_pages(to_translate))).c_str())).find("tradotto") != std::string::npos,
          "and puts them on its pages");
    ik_editor_free(to_translate);

    // --- converting to PDF ---
    std::string csv = "Room,Rate\nDeluxe,8500\n";
    IkBytes converted{};
    char *details = nullptr;
    check(ik_convert_to_pdf("rates.csv", reinterpret_cast<const uint8_t *>(csv.data()), csv.size(), nullptr, nullptr, &converted, &details) ==
                  IK_CONVERTED_HTML &&
              converted.len == 0 && take(details).find("<th>Room</th>") != std::string::npos,
          "turns a CSV file into a page to print");
    check(ik_convert_to_pdf("a.pdf", sample.data(), sample.size(), nullptr, nullptr, &converted, nullptr) == IK_CONVERTED_PDF && converted.len == sample.size(),
          "and a PDF stays as it is");
    ik_bytes_free(converted);
    check(ik_convert_to_pdf("old.xls", sample.data(), 10, nullptr, nullptr, &converted, nullptr) == IK_ERR_FAILED &&
              std::string(ik_last_error()).find("LibreOffice") != std::string::npos,
          "and says when LibreOffice is needed");

    // --- PDF to other formats ---
    IkPdf *to_export = ik_pdf_open(sample.data(), sample.size(), nullptr, &error);
    IkBytes exported{};
    check(ik_pdf_export(to_export, IK_FORMAT_MARKDOWN, "Sample", nullptr, nullptr, &exported) == IK_OK &&
              std::string(reinterpret_cast<char *>(exported.data), exported.len).rfind("Invoice number", 0) == 0,
          "exports Markdown");
    ik_bytes_free(exported);
    check(ik_pdf_export(to_export, IK_FORMAT_WORD, "Sample", nullptr, nullptr, &exported) == IK_OK && exported.data[0] == 'P' && exported.data[1] == 'K',
          "and Word");
    ik_bytes_free(exported);
    check(ik_pdf_export(to_export, 99, nullptr, nullptr, nullptr, &exported) == IK_ERR_ARGUMENT, "but not a format it doesn't know");
    ik_pdf_close(to_export);

    // --- OCR, when Tesseract is around (INKLEAF_TESSERACT and INKLEAF_TESSDATA) ---
    const char *tesseract = std::getenv("INKLEAF_TESSERACT");
    const char *tessdata = std::getenv("INKLEAF_TESSDATA");
    if (tesseract && tessdata) {
        check(ik_ocr_start(tesseract, tessdata) == IK_OK, "loads Tesseract");
        auto scan_bytes = read(fixtures + "/scan.pdf");
        IkEditor *scan = ik_editor_open(scan_bytes.data(), scan_bytes.size(), "scan.pdf", nullptr, &error);
        std::string scan_page = first_page_id(take(ik_editor_pages(scan)));
        check(ik_editor_has_text(scan, scan_page.c_str()) == 0, "a scan has no words");
        int calls = 0, words = 0;
        std::string ids = "[\"" + scan_page + "\"]";
        auto count = [](void *context, int, int) -> int { ++*static_cast<int *>(context); return 1; };
        check(ik_editor_recognise(scan, ids.c_str(), "eng", count, &calls, &words) == 1 && words > 10 && calls >= 2,
              "reads a scan, telling how it's going");
        check(take(ik_editor_find(scan, "Rohan Verma", 0)).find("\"quads\"") != std::string::npos, "and its words can be found");
        ik_editor_free(scan);
    } else {
        std::printf("skipped OCR: set INKLEAF_TESSERACT and INKLEAF_TESSDATA\n");
    }

    // drawing from several threads at once, as a thumbnail strip and the main view would
    std::vector<std::thread> threads;
    int drawn = 0;
    for (int t = 0; t < 4; t++) {
        threads.emplace_back([&sample, &drawn] {
            int err = 0;
            IkPdf *own = ik_pdf_open(sample.data(), sample.size(), nullptr, &err);
            for (int i = 0; i < 5; i++) {
                IkBitmap b{};
                if (ik_pdf_draw(own, i % 3, -1, 0.5, 0, 0, 0, 0, IK_BGRA, 0, nullptr, &b) == IK_OK) {
                    __atomic_add_fetch(&drawn, 1, __ATOMIC_RELAXED);
                    ik_bitmap_free(b);
                }
            }
            ik_pdf_close(own);
        });
    }
    for (auto &t : threads) t.join();
    check(drawn == 20, "draws from four threads at once");

    ik_editor_free(editor);
    check(ik_editor_undo(nullptr) == IK_ERR_ARGUMENT, "a missing document is an error, not a crash");

    std::printf(failures ? "\n%d failed\n" : "\nall good\n", failures);
    return failures ? 1 : 0;
}
