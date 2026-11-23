// SPDX-License-Identifier: GPL-3.0-or-later
// Drives the JNI layer in an ordinary Java VM, through the same Native class
// the Kotlin app uses (made into Java by stand_in.py). See run.sh.

import io.github.priyanshdas.inkleaf.engine.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

public class EngineCheck {
    static int failures = 0;

    static void check(boolean ok, String what) {
        System.out.println((ok ? "ok   " : "FAIL ") + what);
        if (!ok) failures++;
    }

    interface Call { void run() throws Exception; }

    /** The engine's error code from a call that should fail, or 0 if it didn't. */
    static int code(Call call) {
        try {
            call.run();
            return 0;
        } catch (EngineException e) {
            return e.code;
        } catch (Exception e) {
            return 1;
        }
    }

    static String firstPageId(String pages) {
        int start = pages.indexOf("\"id\":\"") + 6;
        return pages.substring(start, pages.indexOf('"', start));
    }

    public static void main(String[] args) throws Exception {
        String pdfium = args[0];
        Path fixtures = Path.of(args[1]);
        byte[] sample = Files.readAllBytes(fixtures.resolve("sample.pdf"));

        Native.start(pdfium);
        check(Native.version().startsWith("4."), "says its version");

        // --- a PDF ---
        long pdf = Native.pdfOpen(sample, null);
        check(Native.pdfPageCount(pdf) == 3, "opens a PDF and counts its pages");
        double[] g = Native.pdfPageGeometry(pdf, 0);
        check(Math.abs(g[2] - 595.28) < 0.1 && Math.abs(g[3] - 841.89) < 0.1, "knows a page's size");
        Output drawn = Native.pdfDraw(pdf, 0, -1, 0.25, 0, 0, 0, 0, 0, 0);
        long w = drawn.number >>> 32, h = drawn.number & 0xffffffffL;
        check(w == 149 && h == 210 && drawn.bytes.length == w * h * 4 && drawn.bytes[3] == (byte) 255, "draws a page as RGBA pixels");
        List<Integer> told = new ArrayList<>();
        byte[] markdown = Native.pdfExport(pdf, Native.FORMAT_MARKDOWN, "Sample", (done, total) -> { told.add(done); return true; });
        check(new String(markdown, StandardCharsets.UTF_8).startsWith("Invoice number: INV-2041") && told.contains(3), "exports Markdown, telling how it goes");
        check(code(() -> Native.pdfExport(pdf, Native.FORMAT_WORD, null, (done, total) -> done < 1)) == Native.ERR_FAILED, "and stops when told to");
        check(code(() -> Native.pdfExport(pdf, Native.FORMAT_TEXT, null, (done, total) -> { throw new IllegalStateException("from Kotlin"); })) == 1,
              "an exception in a callback comes through as itself");
        Native.pdfClose(pdf);

        byte[] locked = Files.readAllBytes(fixtures.resolve("password.pdf"));
        check(code(() -> Native.pdfOpen(locked, null)) == Native.ERR_PASSWORD, "a locked PDF throws ERR_PASSWORD");
        check(code(() -> Native.pdfOpen(new byte[] {1, 2, 3}, null)) == Native.ERR_DAMAGED, "a broken one ERR_DAMAGED");
        int[] about = Native.fileInspect(sample);
        check(about[0] == 0 && about[1] == 1 && about[2] == 3, "inspects a file");
        Output smaller = Native.fileCompress(sample, 1);
        check(smaller.bytes.length > 0 && smaller.text.contains("{"), "compresses, with a report");

        // --- the editor ---
        long editor = Native.editorOpen(sample, "sample.pdf", null);
        String page = firstPageId(Native.editorPages(editor));
        int[] size = Native.editorPagePixels(editor, page, 1.0);
        check(size[0] == 595 && size[1] == 842, "an editor knows its page sizes");
        String edit = Native.editorReplacementAt(editor, page, 100, 764);
        check(edit.contains("\"type\":\"replace\""), "clicking a line gives a ready edit");
        check(Native.editorAddMark(editor, page, edit) && Native.editorCommit(editor), "which can be added");
        check(Native.editorCanUndo(editor) && Native.editorIsDirty(editor), "as an undo step");
        check(Native.editorUndo(editor) && Native.editorMarks(editor, page).equals("[]") && Native.editorRedo(editor), "undo and redo");
        check(Native.editorFind(editor, "priya sharma", false).contains("\"quads\""), "finds words");
        int[] word = Native.editorWordAt(editor, page, 380, 764);
        check(word != null && Native.editorSelectedText(editor, page, word[0], word[1]).equals("Aurora"), "selects and copies a word");
        check(Native.editorCaretAt(editor, page, 400, 150) == -1 && Native.editorWordAt(editor, page, 400, 150) == null, "nothing where there's no text");
        long point = Native.editorSavePoint(editor);
        Output saved = Native.editorSave(editor, null);
        check(new String(saved.bytes, 0, 5, StandardCharsets.US_ASCII).equals("%PDF-") && saved.text.equals("[]"), "saves, with no warnings");
        Native.editorMarkSaved(editor, "sample.pdf", null, point);
        Native.savePointFree(point);
        check(!Native.editorIsDirty(editor), "and knows it's saved");
        check(code(() -> Native.editorDecorTexts(editor, "no such page")) == Native.ERR_ARGUMENT, "an unknown page is ERR_ARGUMENT, not a crash");

        // translating, with a stand-in for the AI
        long translation = Native.translationNew(editor, null, "Italian", 20000, false);
        String batch;
        while ((batch = Native.translationNext(translation)) != null) {
            long id = Long.parseLong(batch.replaceAll(".*\"id\":(\\d+).*", "$1"));
            int lines = batch.split("\\| ", -1).length - 1;
            StringBuilder reply = new StringBuilder();
            for (int k = 1; k <= lines; k++) reply.append(k).append("| tradotto ").append(k).append('\n');
            Native.translationAnswer(translation, id, reply.toString());
        }
        int[] result = Native.translationFinish(translation, editor);
        Native.translationFree(translation);
        check(result[0] > 0 && result[1] == 0 && Native.editorMarks(editor, page).contains("tradotto"), "translates the pages");
        Native.editorFree(editor);

        // --- share securely ---
        byte[] key = Native.deviceKeyNew();
        String receive = Native.deviceReceiveCode(key);
        check(Native.receiveCodeCheck(receive) == 1, "makes a device key and its receive code");
        byte[] lockedPdf = Native.lockForDevice(sample, receive, "Bill.pdf");
        Output opened = Native.openDeviceLocked(lockedPdf, key);
        check(Native.isDeviceLocked(lockedPdf) && opened.text.equals("Bill.pdf") && opened.bytes.length == sample.length, "locks a PDF for a device and opens it there");
        check(code(() -> Native.openDeviceLocked(lockedPdf, Native.deviceKeyNew())) == Native.ERR_OTHER_DEVICE, "but not on someone else's");
        check("K7QF2-M4TDX-8WNAP-3RJ9C".equals(Native.shareCheckCode("k7qf2 m4tdx 8wnap 3rj9c")) && Native.shareCheckCode("nope") == null, "reads share codes");

        // sending a pickup over this network; the relay is out of reach on purpose
        Native.relaySet("http://127.0.0.1:9");
        long sending = Native.pickupNew();
        byte[] sealed = Native.pickupSeal(sending, "Bill.pdf", sample);
        AtomicInteger failed = new AtomicInteger();
        String nearby = Native.pickupSend(sending, sealed, (id, state, percent, message) -> {
            if (state == Native.SEND_UPLOAD_FAILED) failed.set(1);
        });
        Output read = Native.pickupRead(Native.pickupLink(sending, nearby));
        long receiving = read.number;
        Output fetched = Native.pickupFetch(receiving, read.text);
        Output file = Native.pickupOpen(receiving, fetched.bytes);
        check(fetched.number == 0 && file.text.equals("Bill.pdf") && file.bytes.length == sample.length, "another device gets it over Wi-Fi");
        for (int i = 0; i < 750 && failed.get() == 0; i++) Thread.sleep(20);
        check(failed.get() == 1, "events arrive from the engine's own threads");
        Native.pickupStop(sending);
        long unknown = Native.pickupNew();
        check(code(() -> Native.pickupFetch(unknown, null)) == Native.ERR_OFFLINE, "an unreachable relay is ERR_OFFLINE");
        Native.pickupFree(unknown);
        Native.pickupFree(sending);
        Native.pickupFree(receiving);
        Native.relaySet(null);

        // --- converting and enhancing ---
        Output converted = Native.convertToPdf("rates.csv", "Room,Rate\nDeluxe,8500\n".getBytes(StandardCharsets.UTF_8));
        check(converted.number == Native.CONVERTED_HTML && converted.text.contains("<th>Room</th>"), "a CSV becomes a page to print");
        check(code(() -> Native.convertToPdf("old.doc", new byte[] {1})) == Native.ERR_FAILED, "an old Word file says it needs LibreOffice");
        byte[] faded = Files.readAllBytes(fixtures.resolve("faded.pdf"));
        AtomicInteger pages = new AtomicInteger();
        byte[] copy = Native.enhancedCopy(faded, "{\"whiten\":true}", (done, total) -> { pages.set(total); return true; });
        check(copy.length > 0 && pages.get() == 2, "makes an enhanced copy");

        System.out.println(failures == 0 ? "\nall good" : "\n" + failures + " failed");
        System.exit(failures == 0 ? 0 : 1);
    }
}
