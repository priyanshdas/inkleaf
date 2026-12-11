// SPDX-License-Identifier: GPL-3.0-or-later

#include "pageview.h"

#include <QKeyEvent>
#include <QPainter>
#include <QPainterPath>
#include <QScrollBar>
#include <QWheelEvent>
#include <QtMath>

#include <algorithm>
#include <cmath>

#include "renderer.h"
#include "theme.h"

namespace {

// the room around and between pages, as in 3.x
const double PAD_TOP = 28, PAD_SIDE = 32, PAD_BOTTOM = 72, GAP = 20;
const int TILE = 512;
// how wide the quick stand-in drawing of a page is, in pixels
const double PREVIEW_WIDTH = 320;
const int PREVIEWS_KEPT = 80;
const double ZOOM_STEPS[] = {0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5};
const double MIN_ZOOM = 0.1, MAX_ZOOM = 8;

QString tileKey(const QString &page, double pixelScale, int tx, int ty) {
    return QString("t|%1|%2|%3|%4").arg(page).arg(qRound64(pixelScale * 10000)).arg(tx).arg(ty);
}

}  // namespace

PageView::PageView(std::shared_ptr<ik::Document> document, QWidget *parent)
    : QAbstractScrollArea(parent), doc(std::move(document)) {
    setFrameShape(QFrame::NoFrame);
    setFocusPolicy(Qt::StrongFocus);
    viewport()->setAttribute(Qt::WA_OpaquePaintEvent);
    viewport()->setMouseTracking(true);
    verticalScrollBar()->setSingleStep(40);
    horizontalScrollBar()->setSingleStep(40);

    requestSoon.setSingleShot(true);
    requestSoon.setInterval(0);
    connect(&requestSoon, &QTimer::timeout, this, &PageView::requestPictures);
    connect(&Renderer::instance(), &Renderer::drawn, this, &PageView::onDrawn);
    connect(&Theme::instance(), &Theme::changed, viewport(), qOverload<>(&QWidget::update));

    layoutPages();
}

PageView::~PageView() { Renderer::instance().forget(this); }

// --- layout -----------------------------------------------------------------------------------------

double PageView::pixelScale() const { return scale * viewport()->devicePixelRatioF(); }

void PageView::layoutPages() {
    const QVector<ik::Page> &pages = doc->pages();
    double widest = 0;
    for (const ik::Page &p : pages) widest = std::max(widest, p.size.width() * scale);
    const double width = std::max(widest + 2 * PAD_SIDE, double(viewport()->width()));

    rects.resize(pages.size());
    double y = PAD_TOP;
    for (int i = 0; i < pages.size(); ++i) {
        const QSizeF size = pages[i].size * scale;
        rects[i] = QRectF(std::round((width - size.width()) / 2), std::round(y), size.width(), size.height());
        y += size.height() + GAP;
    }
    content = QSizeF(width, (pages.isEmpty() ? PAD_TOP : y - GAP) + PAD_BOTTOM);
    updateScrollBars();
}

void PageView::updateScrollBars() {
    const QSize view = viewport()->size();
    // a pixel or two over is rounding, not a reason for a scroll bar
    const int over = int(std::ceil(content.width())) - view.width();
    horizontalScrollBar()->setRange(0, over > 2 ? over : 0);
    verticalScrollBar()->setRange(0, std::max(0, int(std::ceil(content.height())) - view.height()));
    horizontalScrollBar()->setPageStep(view.width());
    verticalScrollBar()->setPageStep(view.height());
}

QPointF PageView::origin() const {
    return QPointF(-horizontalScrollBar()->value(), -verticalScrollBar()->value());
}

QRectF PageView::pageRect(int index) const { return rects[index].translated(origin()); }

double PageView::fitScale(Fit fit) const {
    const QVector<ik::Page> &pages = doc->pages();
    if (pages.isEmpty()) return 1;
    double widest = 0;
    for (const ik::Page &p : pages) widest = std::max(widest, p.size.width());
    // leave room for the scroll bar either way, so fitting doesn't flicker it on and off
    const double room = viewport()->width() - 2 * PAD_SIDE - (verticalScrollBar()->isVisible() ? 0 : 10);
    double s = room / widest;
    if (fit == Fit::Page) {
        const QSizeF here = pages[std::clamp(current, 0, int(pages.size()) - 1)].size;
        s = std::min(s, (viewport()->height() - 2 * GAP) / here.height());
    }
    return std::clamp(s, MIN_ZOOM, MAX_ZOOM);
}

// --- zoom ---------------------------------------------------------------------------------------------

void PageView::setZoom(double zoom, Fit fit) {
    zoomAround(zoom, QPointF(viewport()->width() / 2.0, viewport()->height() / 3.0), fit);
}

void PageView::zoomBy(int direction) {
    double next = scale;
    if (direction > 0) {
        next = 5;
        for (double z : ZOOM_STEPS)
            if (z > scale + 0.001) {
                next = z;
                break;
            }
    } else {
        next = 0.25;
        for (auto it = std::rbegin(ZOOM_STEPS); it != std::rend(ZOOM_STEPS); ++it)
            if (*it < scale - 0.001) {
                next = *it;
                break;
            }
    }
    setZoom(next);
}

void PageView::zoomAround(double zoom, const QPointF &fixedPoint, Fit fit) {
    zoom = std::clamp(zoom, MIN_ZOOM, MAX_ZOOM);
    finishTyping();
    fitMode = fit;
    if (rects.isEmpty()) {
        scale = zoom;
        layoutPages();
        emit zoomChanged(scale);
        return;
    }

    // the spot under the fixedPoint stays put: remember it in page points
    const QPointF at = fixedPoint - origin();
    int page = 0;
    double best = 1e18;
    for (int i = 0; i < rects.size(); ++i) {
        const double d = rects[i].contains(at) ? 0 : std::abs(rects[i].center().y() - at.y());
        if (d < best) {
            best = d;
            page = i;
        }
    }
    const QPointF inPage = (at - rects[page].topLeft()) / scale;

    if (std::abs(zoom - scale) > 1e-9) {
        // keep what's drawn, stretched, until the sharp tiles for the new zoom come
        if (!tiles.isEmpty()) {
            staleTiles = tiles;
            staleScale = pixelScale();
        }
        tiles.clear();
    }
    scale = zoom;
    layoutPages();
    const QPointF now = rects[page].topLeft() + inPage * scale - fixedPoint;
    horizontalScrollBar()->setValue(qRound(now.x()));
    verticalScrollBar()->setValue(qRound(now.y()));
    viewport()->update();
    requestSoon.start();
    updateCurrent();
    emit zoomChanged(scale);
}

// --- moving around -----------------------------------------------------------------------------------

void PageView::goToPage(int index) {
    if (index < 0 || index >= rects.size()) return;
    verticalScrollBar()->setValue(qRound(rects[index].top() - GAP));
    current = index;
    emit pageChanged(current, int(rects.size()));
}

void PageView::updateCurrent() {
    // the page under a line a third of the way down the window
    const double line = verticalScrollBar()->value() + viewport()->height() / 3.0;
    int found = current;
    for (int i = 0; i < rects.size(); ++i) {
        if (rects[i].bottom() + GAP / 2 >= line) {
            found = i;
            break;
        }
    }
    if (found != current || rects.isEmpty()) {
        current = found;
    }
    emit pageChanged(current, int(rects.size()));
}

void PageView::scrollContentsBy(int, int) {
    placeTyping();
    viewport()->update();
    requestSoon.start();
    updateCurrent();
}

void PageView::resizeEvent(QResizeEvent *e) {
    QAbstractScrollArea::resizeEvent(e);
    if (fitMode != Fit::None) {
        const double want = fitScale(fitMode);
        if (std::abs(want - scale) > 0.002) {
            zoomAround(want, QPointF(viewport()->width() / 2.0, 0), fitMode);
            return;
        }
    }
    layoutPages();
    requestSoon.start();
}

void PageView::setPanning(bool on) {
    panning = on;
    const bool drawing = currentTool != "select" && currentTool != "hand";
    viewport()->setCursor(panning || spaceHeld ? Qt::OpenHandCursor : drawing ? Qt::CrossCursor : Qt::ArrowCursor);
}

// --- input ----------------------------------------------------------------------------------------------

void PageView::wheelEvent(QWheelEvent *e) {
    if (e->modifiers() & Qt::ControlModifier) {
        // smooth: a notch of the wheel is about 15% either way
        const double factor = std::pow(1.0012, e->angleDelta().y());
        zoomAround(scale * factor, e->position());
        e->accept();
        return;
    }
    QAbstractScrollArea::wheelEvent(e);
}

bool PageView::viewportEvent(QEvent *e) {
    if (e->type() == QEvent::NativeGesture) {
        auto *g = static_cast<QNativeGestureEvent *>(e);
        if (g->gestureType() == Qt::ZoomNativeGesture) {
            zoomAround(scale * (1 + g->value()), g->position());
            return true;
        }
    }
    return QAbstractScrollArea::viewportEvent(e);
}

void PageView::mousePressEvent(QMouseEvent *e) {
    if ((panning || spaceHeld || e->button() == Qt::MiddleButton) &&
        (e->button() == Qt::LeftButton || e->button() == Qt::MiddleButton)) {
        dragging = true;
        dragFrom = e->globalPosition().toPoint();
        scrollFrom = QPoint(horizontalScrollBar()->value(), verticalScrollBar()->value());
        viewport()->setCursor(Qt::ClosedHandCursor);
        return;
    }
    if (editPress(e)) return;
    if (e->button() == Qt::LeftButton) {
        setFocus();
        const Spot spot = spotAt(e->position(), false);
        if (spot.page >= 0) {
            // Shift-click stretches what's selected; a plain click starts afresh
            if (!(e->modifiers() & Qt::ShiftModifier) || anchor.page < 0) anchor = spot;
            setSelection(anchor, spot);
            selecting = true;
        } else {
            clearSelection();
        }
        return;
    }
    QAbstractScrollArea::mousePressEvent(e);
}

void PageView::mouseDoubleClickEvent(QMouseEvent *e) {
    if (panning || spaceHeld || e->button() != Qt::LeftButton) return;
    if (editDoubleClick(e)) return;
    const int page = pageAt(e->position(), false);
    if (page < 0) return;
    int start = 0, end = 0;
    if (doc->wordAt(doc->pages()[page].id, toUser(page, e->position()), &start, &end)) {
        anchor = {page, start};
        setSelection(anchor, {page, end});
    }
}

void PageView::contextMenuEvent(QContextMenuEvent *e) { emit contextMenuWanted(e->globalPos()); }

void PageView::mouseMoveEvent(QMouseEvent *e) {
    if (dragging) {
        const QPoint moved = e->globalPosition().toPoint() - dragFrom;
        horizontalScrollBar()->setValue(scrollFrom.x() - moved.x());
        verticalScrollBar()->setValue(scrollFrom.y() - moved.y());
        return;
    }
    if (editMove(e)) return;
    if (selecting) {
        // past the top or bottom edge, the pages scroll along
        const int y = int(e->position().y());
        if (y < 0) verticalScrollBar()->setValue(verticalScrollBar()->value() + y / 2);
        if (y > viewport()->height()) verticalScrollBar()->setValue(verticalScrollBar()->value() + (y - viewport()->height()) / 2);
        const Spot spot = spotAt(e->position(), true);
        if (spot.page >= 0 && !(spot == focus)) setSelection(anchor, spot);
        return;
    }
    if (!panning && !spaceHeld && currentTool == "select")
        viewport()->setCursor(overText(e->position()) ? Qt::IBeamCursor : Qt::ArrowCursor);
    QAbstractScrollArea::mouseMoveEvent(e);
}

void PageView::mouseReleaseEvent(QMouseEvent *e) {
    if (dragging) {
        dragging = false;
        setPanning(panning);
        return;
    }
    if (editRelease(e)) return;
    selecting = false;
    QAbstractScrollArea::mouseReleaseEvent(e);
}

void PageView::keyPressEvent(QKeyEvent *e) {
    if (e->key() == Qt::Key_Space && !e->isAutoRepeat() && e->modifiers() == Qt::NoModifier) {
        spaceHeld = true;
        setPanning(panning);
        return;
    }
    if (e->key() == Qt::Key_Space && e->isAutoRepeat()) return;
    if (editKey(e)) return;
    if (e->matches(QKeySequence::SelectAll)) {
        selectAll();
        return;
    }
    if (e->modifiers() == Qt::NoModifier || e->modifiers() == Qt::ShiftModifier) {
        static const QHash<int, QString> keys = {
            {Qt::Key_V, "select"}, {Qt::Key_H, "hand"}, {Qt::Key_E, "edit-text"}, {Qt::Key_T, "text"},
            {Qt::Key_P, "pen"}, {Qt::Key_M, "highlight"}, {Qt::Key_R, "rect"}, {Qt::Key_W, "whiteout"},
            {Qt::Key_B, "redact"}, {Qt::Key_X, "eraser"}, {Qt::Key_N, "note"}, {Qt::Key_K, "stamp"},
        };
        if (e->modifiers() == Qt::NoModifier && keys.contains(e->key())) {
            emit toolKey(keys[e->key()]);
            return;
        }
        switch (e->key()) {
        case Qt::Key_Escape:
            if (hasSelection()) {
                clearSelection();
                return;
            }
            break;
        case Qt::Key_Home: goToPage(0); return;
        case Qt::Key_End: goToPage(int(rects.size()) - 1); return;
        default: break;
        }
    }
    QAbstractScrollArea::keyPressEvent(e);
}

void PageView::keyReleaseEvent(QKeyEvent *e) {
    if (e->key() == Qt::Key_Space && !e->isAutoRepeat()) {
        spaceHeld = false;
        if (!dragging) setPanning(panning);
        return;
    }
    QAbstractScrollArea::keyReleaseEvent(e);
}

// --- drawing ----------------------------------------------------------------------------------------------

void PageView::requestPictures() {
    const QVector<ik::Page> &pages = doc->pages();
    const QRectF view(QPointF(horizontalScrollBar()->value(), verticalScrollBar()->value()), viewport()->size());
    // a little past the window either way is drawn too, so scrolling finds it ready
    const QRectF near = view.adjusted(0, -view.height() / 2, 0, view.height() / 2);
    const double ps = pixelScale();
    const QPointF middle = view.center();

    QVector<Renderer::Job> previewJobs, sharp, ahead;
    QSet<QString> wanted;
    bool allVisibleReady = true;

    for (int i = 0; i < rects.size(); ++i) {
        const QRectF r = rects[i];
        if (!r.intersects(near) && !r.intersects(view.adjusted(0, -3 * view.height(), 0, 3 * view.height()))) continue;
        const ik::Page &page = pages[i];

        if (!previews.contains(page.id)) {
            const double s = std::min(0.75, PREVIEW_WIDTH / std::max(1.0, page.size.width()));
            previewJobs.push_back({doc, page.id, s, {}, "p|" + page.id});
        }
        if (!r.intersects(near)) continue;

        // the page's tiles that are on (or near) the screen, nearest the middle first
        const int w = std::max(1, int(std::round(page.size.width() * ps)));
        const int h = std::max(1, int(std::round(page.size.height() * ps)));
        const double dpr = viewport()->devicePixelRatioF();
        struct Want {
            double distance;
            Renderer::Job job;
            bool onScreen;
        };
        QVector<Want> list;
        for (int ty = 0; ty * TILE < h; ++ty) {
            for (int tx = 0; tx * TILE < w; ++tx) {
                const QRect pixels(tx * TILE, ty * TILE, std::min(TILE, w - tx * TILE), std::min(TILE, h - ty * TILE));
                const QRectF onPage(r.left() + pixels.x() / dpr, r.top() + pixels.y() / dpr, pixels.width() / dpr,
                                    pixels.height() / dpr);
                if (!onPage.intersects(near)) continue;
                const QString key = tileKey(page.id, ps, tx, ty);
                wanted.insert(key);
                const bool onScreen = onPage.intersects(view);
                if (tiles.contains(key)) continue;
                if (onScreen) allVisibleReady = false;
                const QPointF d = onPage.center() - middle;
                list.push_back({d.x() * d.x() + d.y() * d.y(), {doc, page.id, ps, pixels, key}, onScreen});
            }
        }
        std::sort(list.begin(), list.end(), [](const Want &a, const Want &b) { return a.distance < b.distance; });
        for (const Want &want : list) (want.onScreen ? sharp : ahead).push_back(want.job);
    }

    // tiles far from the screen are let go
    for (auto it = tiles.begin(); it != tiles.end();) {
        if (wanted.contains(it.key())) ++it;
        else it = tiles.erase(it);
    }
    if (allVisibleReady) staleTiles.clear();

    // a page's quick drawing first (it's cheap and fills the gap), then what's on screen
    QVector<Renderer::Job> jobs;
    jobs << previewJobs.mid(0, 4) << sharp << previewJobs.mid(4) << ahead;
    Renderer::instance().request(this, 0, jobs);
}

void PageView::onDrawn(const void *owner, const QString &key, const QImage &image) {
    if (owner != this || image.isNull()) return;
    if (key.startsWith("p|")) {
        const QString id = key.mid(2);
        previews.insert(id, image);
        previewOrder.removeAll(id);
        previewOrder.push_back(id);
        while (previewOrder.size() > PREVIEWS_KEPT) previews.remove(previewOrder.takeFirst());
    } else {
        // only keep what's for the zoom we're at now
        if (!key.contains(QString("|%1|").arg(qRound64(pixelScale() * 10000)))) return;
        tiles.insert(key, image);
    }
    viewport()->update();
    requestSoon.start();
}

void PageView::paintEvent(QPaintEvent *e) {
    const Palette &c = Theme::colors();
    QPainter p(viewport());
    p.fillRect(e->rect(), c.desk);
    p.setRenderHint(QPainter::SmoothPixmapTransform);

    const QVector<ik::Page> &pages = doc->pages();
    const double dpr = viewport()->devicePixelRatioF();
    const double ps = pixelScale();
    const QRectF dirty = e->rect();

    for (int i = 0; i < rects.size(); ++i) {
        const QRectF r = pageRect(i);
        if (!r.adjusted(-20, -20, 20, 40).intersects(dirty)) continue;
        const ik::Page &page = pages[i];

        // a soft shadow, like 3.x's --page-shadow
        p.setPen(Qt::NoPen);
        const int shadowAlpha = c.dark ? 40 : 10;
        for (int k = 1; k <= 6; ++k) {
            p.setBrush(QColor(0, 0, 0, shadowAlpha - k * (shadowAlpha / 8)));
            p.drawRoundedRect(r.adjusted(-k * 0.6, -k * 0.2 + 1, k * 0.6, k * 1.4 + 1), k, k);
        }
        p.fillRect(r.adjusted(-1, -1, 1, 1), QColor(20, 32, 27, c.dark ? 100 : 16));
        p.fillRect(r, Qt::white);

        p.save();
        p.setClipRect(r);
        // the quick drawing, stretched to size
        const auto preview = previews.constFind(page.id);
        if (preview != previews.cend()) p.drawImage(r, *preview);

        // last zoom's tiles, stretched, until this zoom's are in
        if (staleScale > 0) {
            const double ratio = ps / staleScale;
            const QString prefix = "t|" + page.id + "|";
            for (auto it = staleTiles.cbegin(); it != staleTiles.cend(); ++it) {
                if (!it.key().startsWith(prefix)) continue;
                const QStringList parts = it.key().split('|');
                const int tx = parts[3].toInt(), ty = parts[4].toInt();
                const QRectF target(r.left() + tx * TILE * ratio / dpr, r.top() + ty * TILE * ratio / dpr,
                                    it->width() * ratio / dpr, it->height() * ratio / dpr);
                if (target.intersects(dirty)) p.drawImage(target, *it);
            }
        }

        // this zoom's sharp tiles, drawn pixel for pixel: the page's corner is put
        // on a whole screen pixel, or scaled screens (125%, 150%) would blur them
        const QPointF o(std::round(r.left() * dpr) / dpr, std::round(r.top() * dpr) / dpr);
        const int w = std::max(1, int(std::round(page.size.width() * ps)));
        const int h = std::max(1, int(std::round(page.size.height() * ps)));
        for (int ty = 0; ty * TILE < h; ++ty) {
            for (int tx = 0; tx * TILE < w; ++tx) {
                const auto tile = tiles.constFind(tileKey(page.id, ps, tx, ty));
                if (tile == tiles.cend()) continue;
                const QRectF target(o.x() + tx * TILE / dpr, o.y() + ty * TILE / dpr, tile->width() / dpr,
                                    tile->height() / dpr);
                if (target.intersects(dirty)) p.drawImage(target, *tile);
            }
        }
        paintEditing(p, i);
        paintHighlights(p, i, dirty);
        p.restore();
    }
}

// --- the PDF's own text ------------------------------------------------------------------------------------

int PageView::pageAt(const QPointF &p, bool nearest) const {
    const QPointF at = p - origin();
    int best = -1;
    double bestDistance = 1e18;
    for (int i = 0; i < rects.size(); ++i) {
        if (rects[i].contains(at)) return i;
        if (!nearest) continue;
        const double d = at.y() < rects[i].top() ? rects[i].top() - at.y()
                         : at.y() > rects[i].bottom() ? at.y() - rects[i].bottom() : 0;
        if (d < bestDistance) {
            bestDistance = d;
            best = i;
        }
    }
    return best;
}

QPointF PageView::toUser(int page, const QPointF &p) const {
    const QPointF shown = (p - pageRect(page).topLeft()) / scale;
    return doc->pages()[page].toShown.inverted().map(shown);
}

QPointF PageView::fromUser(int page, const QPointF &user) const {
    return pageRect(page).topLeft() + doc->pages()[page].toShown.map(user) * scale;
}

bool PageView::overText(const QPointF &p) {
    const int page = pageAt(p, false);
    if (page < 0) return false;
    const QPointF user = toUser(page, p);
    for (const QRectF &box : doc->charBoxes(doc->pages()[page].id))
        if (box.adjusted(-1.5, -1.5, 1.5, 1.5).contains(user)) return true;
    return false;
}

PageView::Spot PageView::spotAt(const QPointF &p, bool nearest) {
    const int page = pageAt(p, nearest);
    if (page < 0) return {};
    const QString &id = doc->pages()[page].id;
    const int caret = doc->caretAt(id, toUser(page, p));
    if (caret >= 0) return {page, caret};
    if (!nearest) return {};
    // dragged off the text: above a page's middle counts as its start, below as its end
    const QRectF r = pageRect(page);
    if (p.y() < r.top()) return {page, 0};
    if (p.y() > r.bottom()) return {page, doc->textLength(id)};
    return {};
}

void PageView::setSelection(const Spot &from, const Spot &to) {
    anchor = from;
    focus = to;
    selectionCache.clear();
    viewport()->update();
    emit selectionChanged(hasSelection());
}

bool PageView::hasSelection() const { return anchor.page >= 0 && focus.page >= 0 && !(anchor == focus); }

void PageView::clearSelection() {
    if (anchor.page < 0 && focus.page < 0) return;
    setSelection({}, {});
}

void PageView::selectAll() {
    const QVector<ik::Page> &pages = doc->pages();
    if (pages.isEmpty()) return;
    setSelection({0, 0}, {int(pages.size()) - 1, doc->textLength(pages.last().id)});
}

QString PageView::selectedText() {
    if (!hasSelection()) return {};
    const Spot a = std::min(anchor, focus), b = std::max(anchor, focus);
    QStringList parts;
    for (int page = a.page; page <= b.page; ++page) {
        const QString &id = doc->pages()[page].id;
        const int from = page == a.page ? a.caret : 0;
        const int to = page == b.page ? b.caret : doc->textLength(id);
        if (to > from) parts << doc->selectedText(id, from, to);
    }
    return parts.join('\n');
}

QVector<QPolygonF> PageView::selectionOn(int page) {
    if (!hasSelection()) return {};
    const Spot a = std::min(anchor, focus), b = std::max(anchor, focus);
    if (page < a.page || page > b.page) return {};
    auto cached = selectionCache.constFind(page);
    if (cached != selectionCache.cend()) return *cached;
    const QString &id = doc->pages()[page].id;
    const int from = page == a.page ? a.caret : 0;
    const int to = page == b.page ? b.caret : doc->textLength(id);
    const QVector<QPolygonF> quads = to > from ? doc->selectionQuads(id, from, to) : QVector<QPolygonF>();
    selectionCache.insert(page, quads);
    return quads;
}

void PageView::setMatches(const QVector<ik::Match> &found, int showing) {
    matches = found;
    currentMatch = showing;
    viewport()->update();
}

void PageView::revealMatch(int index) {
    currentMatch = index;
    if (index < 0 || index >= matches.size() || matches[index].quads.isEmpty()) {
        viewport()->update();
        return;
    }
    const int page = doc->indexOf(matches[index].pageId);
    if (page < 0) return;
    const QPointF at = fromUser(page, matches[index].quads.first().first()) - origin();
    // into the middle third of the window, unless it's well in sight already
    const double pad = 120;
    const int top = verticalScrollBar()->value();
    if (at.y() < top + pad || at.y() > top + viewport()->height() - pad)
        verticalScrollBar()->setValue(qRound(at.y() - viewport()->height() / 3.0));
    const int left = horizontalScrollBar()->value();
    if (at.x() < left || at.x() > left + viewport()->width() - 60)
        horizontalScrollBar()->setValue(qRound(at.x() - viewport()->width() / 3.0));
    viewport()->update();
}

void PageView::paintHighlights(QPainter &p, int page, const QRectF &dirty) {
    const QString &id = doc->pages()[page].id;
    auto outline = [&](const QPolygonF &quad) {
        QPolygonF shown;
        for (const QPointF &corner : quad) shown << fromUser(page, corner);
        return shown;
    };

    p.save();
    p.setRenderHint(QPainter::Antialiasing);
    // search hits, as 3.x: soft yellow, the isCurrent one orange with a ring
    if (!matches.isEmpty()) {
        p.setCompositionMode(QPainter::CompositionMode_Multiply);
        for (int m = 0; m < matches.size(); ++m) {
            if (matches[m].pageId != id) continue;
            const bool isCurrent = m == currentMatch;
            for (const QPolygonF &quad : matches[m].quads) {
                const QPolygonF shown = outline(quad);
                if (!shown.boundingRect().intersects(dirty)) continue;
                p.setPen(Qt::NoPen);
                p.setBrush(isCurrent ? QColor(255, 120, 0, 128) : QColor(255, 200, 0, 90));
                p.drawPolygon(shown);
            }
        }
        p.setCompositionMode(QPainter::CompositionMode_SourceOver);
        if (currentMatch >= 0 && currentMatch < matches.size() && matches[currentMatch].pageId == id) {
            p.setPen(QPen(QColor(255, 120, 0, 216), 2));
            p.setBrush(Qt::NoBrush);
            for (const QPolygonF &quad : matches[currentMatch].quads) p.drawPolygon(outline(quad));
        }
    }
    // selected text, in InkLeaf green
    const QVector<QPolygonF> selected = selectionOn(page);
    if (!selected.isEmpty()) {
        p.setPen(Qt::NoPen);
        p.setBrush(QColor(43, 115, 86, 77));
        for (const QPolygonF &quad : selected) {
            const QPolygonF shown = outline(quad);
            if (shown.boundingRect().intersects(dirty)) p.drawPolygon(shown);
        }
    }
    p.restore();
}
