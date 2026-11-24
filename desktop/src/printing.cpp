// SPDX-License-Identifier: GPL-3.0-or-later

#include "printing.h"

#include <QApplication>
#include <QMessageBox>
#include <QPainter>
#include <QPrintDialog>
#include <QPrinter>
#include <QProgressDialog>

#include <algorithm>

namespace {

// pages are drawn at the printer's sharpness, up to this much (more only
// makes the job bigger, not the paper sharper)
const double MOST_DPI = 300;

}  // namespace

void printDocument(QWidget *parent, const std::shared_ptr<ik::Document> &doc, int currentPage) {
    const int count = int(doc->pages().size());
    if (!count) return;

    QPrinter printer(QPrinter::HighResolution);
    printer.setDocName(doc->name());
    printer.setFromTo(1, count);
    QPrintDialog dialog(&printer, parent);
    dialog.setWindowTitle("Print");
    dialog.setOption(QAbstractPrintDialog::PrintPageRange);
    dialog.setOption(QAbstractPrintDialog::PrintCurrentPage);
    dialog.setMinMax(1, count);
    if (dialog.exec() != QDialog::Accepted) return;

    QVector<int> pages;
    switch (printer.printRange()) {
    case QPrinter::CurrentPage: pages = {currentPage}; break;
    case QPrinter::PageRange:
        for (int p = std::max(1, printer.fromPage()); p <= std::min(count, printer.toPage()); ++p) pages << p - 1;
        break;
    default:
        for (int p = 0; p < count; ++p) pages << p;
    }
    if (pages.isEmpty()) return;

    // print what would be saved, so everything added to the pages is on paper too
    QApplication::setOverrideCursor(Qt::WaitCursor);
    QString error;
    const QByteArray bytes = doc->save(&error);
    QApplication::restoreOverrideCursor();
    if (bytes.isEmpty()) {
        QMessageBox::warning(parent, "Couldn’t print", error);
        return;
    }
    printPages(printer, bytes, pages, parent);
}

bool printPages(QPrinter &printer, const QByteArray &bytes, const QList<int> &pages, QWidget *parent) {
    int code = IK_OK;
    IkPdf *pdf = ik_pdf_open(reinterpret_cast<const uint8_t *>(bytes.constData()), size_t(bytes.size()), nullptr, &code);
    if (!pdf) {
        QMessageBox::warning(parent, "Couldn’t print", ik::lastError());
        return false;
    }

    QProgressDialog progress("Printing…", "Cancel", 0, int(pages.size()), parent);
    progress.setWindowModality(Qt::WindowModal);
    progress.setMinimumDuration(400);

    QPainter painter;
    if (!painter.begin(&printer)) {
        ik_pdf_close(pdf);
        QMessageBox::warning(parent, "Couldn’t print", "The printer couldn’t be started.");
        return false;
    }
    painter.setRenderHint(QPainter::SmoothPixmapTransform);
    const double dpi = std::min<double>(printer.resolution(), MOST_DPI);
    const QRectF paper = printer.pageLayout().paintRectPixels(printer.resolution()).translated(
        -printer.pageLayout().paintRectPixels(printer.resolution()).topLeft());

    bool cancelled = false;
    for (int n = 0; n < pages.size(); ++n) {
        progress.setValue(n);
        if (progress.wasCanceled()) {
            cancelled = true;
            break;
        }
        if (n > 0) printer.newPage();

        IkBitmap bitmap{};
        if (ik_pdf_draw(pdf, pages[n], -1, dpi / 72.0, 0, 0, 0, 0, IK_BGRA, IK_DRAW_PRINTING, nullptr, &bitmap) != IK_OK)
            continue;
        QImage image(bitmap.pixels, int(bitmap.width), int(bitmap.height), int(bitmap.width) * 4, QImage::Format_RGB32);

        // a sideways page turns to fit upright paper (and the other way round)
        const bool pageWide = image.width() > image.height();
        const bool paperWide = paper.width() > paper.height();
        painter.save();
        if (pageWide != paperWide) {
            painter.translate(paper.center());
            painter.rotate(90);
            painter.translate(-paper.center().y(), -paper.center().x());
        }
        const QRectF room = pageWide != paperWide ? QRectF(0, 0, paper.height(), paper.width()) : paper;
        // as big as fits, never stretched, in the middle
        const double fit = std::min(room.width() / image.width(), room.height() / image.height());
        const QSizeF drawn(image.width() * fit, image.height() * fit);
        const QRectF target(room.left() + (room.width() - drawn.width()) / 2,
                            room.top() + (room.height() - drawn.height()) / 2, drawn.width(), drawn.height());
        painter.drawImage(target, image);
        painter.restore();
        ik_bitmap_free(bitmap);
    }
    if (cancelled) printer.abort();
    painter.end();
    progress.setValue(int(pages.size()));
    ik_pdf_close(pdf);
    return !cancelled;
}
