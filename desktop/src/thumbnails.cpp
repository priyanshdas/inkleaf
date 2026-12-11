// SPDX-License-Identifier: GPL-3.0-or-later

#include "thumbnails.h"

#include <QMouseEvent>
#include <QPainter>
#include <QScrollBar>

#include <algorithm>
#include <cmath>

#include "marks.h"
#include "renderer.h"
#include "theme.h"

namespace {

// sizes from 3.x's .thumb rules
const int ITEM_WIDTH = 168;
const int PICTURE_WIDTH = 132;
const int ITEM_PAD_TOP = 8, ITEM_PAD_BOTTOM = 6, LABEL_GAP = 7, LABEL_HEIGHT = 16;
const int LIST_TOP = 16, LIST_BOTTOM = 24, ITEM_GAP = 12;

}  // namespace

Thumbnails::Thumbnails(std::shared_ptr<ik::Document> document, QWidget *parent)
    : QAbstractScrollArea(parent), doc(std::move(document)) {
    setFrameShape(QFrame::NoFrame);
    setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
    viewport()->setMouseTracking(true);
    viewport()->setCursor(Qt::PointingHandCursor);
    verticalScrollBar()->setSingleStep(40);
    requestSoon.setSingleShot(true);
    requestSoon.setInterval(30);
    connect(&requestSoon, &QTimer::timeout, this, &Thumbnails::requestPictures);
    connect(&Renderer::instance(), &Renderer::drawn, this, &Thumbnails::onDrawn);
    connect(&Theme::instance(), &Theme::changed, viewport(), qOverload<>(&QWidget::update));
    layoutThumbs();
}

Thumbnails::~Thumbnails() { Renderer::instance().forget(this); }

void Thumbnails::layoutThumbs() {
    const QVector<ik::Page> &pages = doc->pages();
    items.resize(pages.size());
    const int x = std::max(0, (viewport()->width() - ITEM_WIDTH) / 2);
    int y = LIST_TOP;
    for (int i = 0; i < pages.size(); ++i) {
        const QSizeF size = pages[i].size;
        const int pictureHeight = int(std::round(PICTURE_WIDTH * size.height() / std::max(1.0, size.width())));
        const int h = ITEM_PAD_TOP + pictureHeight + LABEL_GAP + LABEL_HEIGHT + ITEM_PAD_BOTTOM;
        items[i] = QRect(x, y, ITEM_WIDTH, h);
        y += h + ITEM_GAP;
    }
    contentHeight = y - ITEM_GAP + LIST_BOTTOM;
    verticalScrollBar()->setRange(0, std::max(0, contentHeight - viewport()->height()));
    verticalScrollBar()->setPageStep(viewport()->height());
}

QRect Thumbnails::itemRect(int index) const { return items[index].translated(0, -verticalScrollBar()->value()); }

int Thumbnails::itemAt(const QPoint &p) const {
    for (int i = 0; i < items.size(); ++i)
        if (itemRect(i).contains(p)) return i;
    return -1;
}

void Thumbnails::setCurrent(int index) {
    if (index == current || index < 0 || index >= items.size()) return;
    current = index;
    // keep the current page's thumbnail in sight
    const QRect r = items[index];
    const int top = verticalScrollBar()->value(), bottom = top + viewport()->height();
    if (r.top() < top) verticalScrollBar()->setValue(r.top() - LIST_TOP);
    else if (r.bottom() > bottom) verticalScrollBar()->setValue(r.bottom() - viewport()->height() + LIST_BOTTOM);
    viewport()->update();
}

void Thumbnails::marksChanged() {
    marks.clear();
    viewport()->update();
}

void Thumbnails::resizeEvent(QResizeEvent *e) {
    QAbstractScrollArea::resizeEvent(e);
    layoutThumbs();
    requestSoon.start();
}

void Thumbnails::scrollContentsBy(int, int) {
    viewport()->update();
    requestSoon.start();
}

void Thumbnails::mousePressEvent(QMouseEvent *e) {
    const int i = itemAt(e->position().toPoint());
    if (i >= 0 && e->button() == Qt::LeftButton) {
        current = i;
        viewport()->update();
        emit chosen(i);
    }
}

void Thumbnails::mouseMoveEvent(QMouseEvent *e) {
    const int i = itemAt(e->position().toPoint());
    if (i != hover) {
        hover = i;
        viewport()->update();
    }
}

void Thumbnails::leaveEvent(QEvent *) {
    hover = -1;
    viewport()->update();
}

void Thumbnails::requestPictures() {
    if (!isVisible()) return;
    const QVector<ik::Page> &pages = doc->pages();
    const double dpr = viewport()->devicePixelRatioF();
    const int top = verticalScrollBar()->value() - viewport()->height() / 2;
    const int bottom = verticalScrollBar()->value() + viewport()->height() * 3 / 2;
    QVector<Renderer::Job> jobs;
    for (int i = 0; i < items.size(); ++i) {
        if (items[i].bottom() < top || items[i].top() > bottom) continue;
        const ik::Page &page = pages[i];
        if (pictures.contains(page.id)) continue;
        const double scale = PICTURE_WIDTH * dpr / std::max(1.0, page.size.width());
        jobs.push_back({doc, page.id, scale, {}, page.id});
    }
    Renderer::instance().request(this, 1, jobs);
}

void Thumbnails::onDrawn(const void *owner, const QString &key, const QImage &image) {
    if (owner != this || image.isNull()) return;
    QImage picture = image;
    picture.setDevicePixelRatio(viewport()->devicePixelRatioF());
    pictures.insert(key, picture);
    viewport()->update();
}

void Thumbnails::paintEvent(QPaintEvent *e) {
    const Palette &c = Theme::colors();
    QPainter p(viewport());
    p.fillRect(e->rect(), c.panel);
    p.setRenderHint(QPainter::Antialiasing);
    p.setRenderHint(QPainter::SmoothPixmapTransform);
    const QVector<ik::Page> &pages = doc->pages();

    for (int i = 0; i < items.size(); ++i) {
        const QRect r = itemRect(i);
        if (!r.intersects(e->rect())) continue;
        if (i == current || i == hover) {
            p.setPen(Qt::NoPen);
            p.setBrush(c.panel2);
            p.drawRoundedRect(r, 8, 8);
        }
        const int pictureHeight = r.height() - ITEM_PAD_TOP - LABEL_GAP - LABEL_HEIGHT - ITEM_PAD_BOTTOM;
        const QRect frame(r.left() + (r.width() - PICTURE_WIDTH) / 2, r.top() + ITEM_PAD_TOP, PICTURE_WIDTH, pictureHeight);

        // the frame's soft edge
        p.setPen(Qt::NoPen);
        p.setBrush(QColor(20, 32, 27, c.dark ? 60 : 14));
        p.drawRoundedRect(QRectF(frame).adjusted(-1.5, -0.5, 1.5, 2.5), 3, 3);
        p.setBrush(QColor(20, 32, 27, c.dark ? 80 : 26));
        p.drawRoundedRect(QRectF(frame).adjusted(-1, -1, 1, 1), 2.5, 2.5);
        p.fillRect(frame, Qt::white);
        const auto picture = pictures.constFind(pages[i].id);
        if (picture != pictures.cend()) p.drawImage(frame, *picture);

        // what's been added to the page, small
        const ik::Page &page = pages[i];
        auto list = marks.constFind(page.id);
        if (list == marks.cend()) list = marks.insert(page.id, doc->marks(page.id));
        if (!list->isEmpty()) {
            const double k = frame.width() / std::max(1.0, page.size.width());
            const QTransform toFrame = page.toShown * QTransform::fromScale(k, k) * QTransform::fromTranslate(frame.left(), frame.top());
            p.save();
            p.setClipRect(frame);
            for (const QJsonValue &m : *list) marks::paint(p, m.toObject(), toFrame, k);
            p.restore();
        }

        QFont f = font();
        f.setPixelSize(12);
        f.setWeight(i == current ? QFont::Weight(650) : QFont::Weight(520));
        p.setFont(f);
        p.setPen(i == current ? c.ink : c.ink3);
        p.drawText(QRect(r.left(), frame.bottom() + LABEL_GAP, r.width(), LABEL_HEIGHT), Qt::AlignCenter,
                   QString::number(i + 1));
    }
}
