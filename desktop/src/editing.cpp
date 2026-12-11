// SPDX-License-Identifier: GPL-3.0-or-later
// The page view's editing: the tools that add marks (pen, highlighter,
// shapes, lines, text, white-out, redaction), the eraser, and picking,
// moving and deleting marks with Select. Each finished gesture is one undo
// step in the engine.

#include <QApplication>
#include <QFontInfo>
#include <QKeyEvent>
#include <QPainter>
#include <QPlainTextEdit>
#include <QScrollBar>
#include <QTextDocument>
#include <QtMath>

#include <cmath>

#include "marks.h"
#include "pageview.h"
#include "styles.h"
#include "theme.h"

namespace {

// Typing a text mark. Esc throws the change away; clicking elsewhere,
// or Ctrl+Enter, keeps it.
class TextBox : public QPlainTextEdit {
    Q_OBJECT

public:
    explicit TextBox(QWidget *parent) : QPlainTextEdit(parent) {
        setFrameShape(QFrame::NoFrame);
        setHorizontalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
        setVerticalScrollBarPolicy(Qt::ScrollBarAlwaysOff);
        setLineWrapMode(QPlainTextEdit::NoWrap);
        setTabChangesFocus(true);
        document()->setDocumentMargin(0);
        setContentsMargins(0, 0, 0, 0);
        setViewportMargins(0, 0, 0, 0);
        viewport()->setAutoFillBackground(false);
    }

signals:
    void done(bool keep);

protected:
    void keyPressEvent(QKeyEvent *e) override {
        if (e->key() == Qt::Key_Escape) {
            emit done(false);
            return;
        }
        if ((e->key() == Qt::Key_Return || e->key() == Qt::Key_Enter) && (e->modifiers() & Qt::ControlModifier)) {
            emit done(true);
            return;
        }
        QPlainTextEdit::keyPressEvent(e);
    }
    void focusOutEvent(QFocusEvent *e) override {
        QPlainTextEdit::focusOutEvent(e);
        // a menu, the colour picker or the properties panel taking the keyboard
        // isn't the end of typing: the panel's changes apply to these words
        if (e->reason() == Qt::PopupFocusReason || e->reason() == Qt::ActiveWindowFocusReason) return;
        for (QWidget *w = QApplication::focusWidget(); w; w = w->parentWidget())
            if (w->objectName() == "inspector") return;
        emit done(true);
    }
};

const double MIN_SIZE = 2;  // points: smaller drags are taken as clicks

bool isBoxTool(const QString &t) {
    return t == "rect" || t == "ellipse" || t == "line" || t == "arrow" || t == "whiteout" || t == "redact";
}

}  // namespace

// --- set-up -------------------------------------------------------------------------------------

void PageView::setTool(const QString &tool) {
    finishTyping();
    gesture = Gesture::None;
    currentTool = tool;
    if (tool != "select") select(-1, {});
    if (tool != "select" && tool != "hand") clearSelection();
    setPanning(tool == "hand");
    if (tool == "text") viewport()->setCursor(Qt::IBeamCursor);
    viewport()->update();
}

QTransform PageView::userToView(int page) const {
    const QRectF r = pageRect(page);
    return doc->pages()[page].toShown * QTransform::fromScale(scale, scale) * QTransform::fromTranslate(r.left(), r.top());
}

QJsonArray PageView::marksOn(int page) {
    const QString &id = doc->pages()[page].id;
    auto cached = markCache.constFind(id);
    if (cached != markCache.cend()) return *cached;
    const QJsonArray list = doc->marks(id);
    markCache.insert(id, list);
    return list;
}

int PageView::markAt(int page, const QPointF &user) {
    const QJsonArray list = marksOn(page);
    const double slack = 4 / scale;  // four screen pixels either side
    for (int i = int(list.size()) - 1; i >= 0; --i)  // the top one first
        if (marks::hit(list[i].toObject(), user, slack)) return i;
    return -1;
}

void PageView::changed(int page) {
    if (page >= 0 && page < doc->pages().size()) markCache.remove(doc->pages()[page].id);
    viewport()->update();
    emit edited();
}

void PageView::addMark(int page, const QJsonObject &mark) {
    if (!doc->addMark(doc->pages()[page].id, mark)) return;
    doc->commit();
    changed(page);
}

void PageView::documentChanged() {
    markCache.clear();
    if (!selectedId.isEmpty() && selectedMark().isEmpty()) select(-1, {});
    else if (!selectedId.isEmpty()) emit markSelected(selectedMark());
    viewport()->update();
}

// --- the selected mark --------------------------------------------------------------------------

void PageView::select(int page, const QString &id) {
    if (page == selectedPage && id == selectedId) return;
    selectedPage = id.isEmpty() ? -1 : page;
    selectedId = id;
    viewport()->update();
    emit markSelected(selectedMark());
}

QJsonObject PageView::selectedMark() {
    if (selectedPage < 0 || selectedPage >= doc->pages().size()) return {};
    for (const QJsonValue &m : marksOn(selectedPage))
        if (m["id"].toString() == selectedId) return m.toObject();
    return {};
}

void PageView::restyleSelected(const QJsonObject &values) {
    QJsonObject mark = selectedMark();
    if (mark.isEmpty()) return;
    for (auto it = values.begin(); it != values.end(); ++it) mark[it.key()] = it.value();
    if (doc->updateMark(doc->pages()[selectedPage].id, mark)) {
        doc->commit();
        changed(selectedPage);
        emit markSelected(selectedMark());
    }
}

void PageView::deleteSelected() {
    if (selectedId.isEmpty()) return;
    const int page = selectedPage;
    if (doc->removeMark(doc->pages()[page].id, selectedId)) {
        doc->commit();
        select(-1, {});
        changed(page);
    }
}

// --- typing ---------------------------------------------------------------------------------------

void PageView::startTyping(int page, const QPointF &user, const QJsonObject &existing) {
    finishTyping();
    typingPage = page;
    if (!existing.isEmpty()) {
        typingMark = existing;
    } else {
        typingMark = Styles::instance().group("text");
        typingMark["type"] = "text";
        typingMark["id"] = doc->newMarkId();
        typingMark["x"] = user.x();
        typingMark["y"] = user.y();
        // turned with the page, so it reads upright on screen
        typingMark["angle"] = double(doc->pages()[page].rotation);
        typingMark["text"] = QString();
    }

    auto *box = new TextBox(viewport());
    typing = box;
    styleTyping();
    // the properties panel's font, size, colour… apply to what's being typed
    connect(&Styles::instance(), &Styles::changed, box, [this](const QString &group) {
        if (group != "text" || !typing) return;
        const QJsonObject style = Styles::instance().group("text");
        for (auto it = style.begin(); it != style.end(); ++it) typingMark[it.key()] = it.value();
        styleTyping();
        placeTyping();
    });
    box->setPlainText(typingMark["text"].toString());
    connect(box, &QPlainTextEdit::textChanged, this, [this] { placeTyping(); });
    connect(box, &TextBox::done, this, [this](bool keep) {
        if (keep) {
            finishTyping();
            return;
        }
        // Esc: as it was before typing started
        QPlainTextEdit *old = typing;
        typing = nullptr;
        typingPage = -1;
        typingMark = {};
        old->deleteLater();
        viewport()->update();
        setFocus();
    });
    placeTyping();
    box->show();
    box->setFocus();
    box->moveCursor(QTextCursor::End);
    viewport()->update();
}

void PageView::styleTyping() {
    if (!typing) return;
    // The box shows the words at the size and in the font they'll have on the
    // page, so nothing jumps when typing ends. The window's stylesheet sets one
    // size for every widget, so the box gets its own stylesheet to beat it.
    QFont font = marks::screenFont(typingMark);
    const double px = std::max(1.0, typingMark["size"].toDouble() * scale);
    font.setPixelSize(std::max(1, int(std::lround(px))));
    const QString family = QFontInfo(font).family();
    typing->setStyleSheet(QString("QPlainTextEdit { background: transparent; border: 1px dashed %1; padding: 0;"
                                  " font-family: \"%2\"; font-size: %3px; font-weight: %4; font-style: %5; color: %6; }")
                              .arg(Theme::colors().accent.name(), family)
                              .arg(font.pixelSize())
                              .arg(typingMark["bold"].toBool() ? 700 : 400)
                              .arg(typingMark["italic"].toBool() ? "italic" : "normal", typingMark["color"].toString("#1a1a1a")));
    typing->setFont(font);
}

void PageView::placeTyping() {
    if (!typing) return;
    // the box sits where the text's top-left corner is on screen
    const QPointF corner = userToView(typingPage).map(QPointF(typingMark["x"].toDouble(), typingMark["y"].toDouble()));
    const QFontMetrics metrics(typing->font());
    int width = 24;
    const QStringList lines = typing->toPlainText().split('\n');
    for (const QString &line : lines) width = std::max(width, metrics.horizontalAdvance(line) + metrics.averageCharWidth() * 2);
    const int height = std::max(1, int(lines.size())) * metrics.lineSpacing() + 4;
    typing->setGeometry(int(std::round(corner.x())) - 1, int(std::round(corner.y())) - 1, width + 2, height + 2);
}

void PageView::finishTyping() {
    if (!typing) return;
    QPlainTextEdit *box = typing;
    typing = nullptr;
    const QString text = box->toPlainText();
    box->deleteLater();
    const int page = typingPage;
    QJsonObject mark = typingMark;
    typingPage = -1;
    typingMark = {};

    const QString &pageId = doc->pages()[page].id;
    // one copy of the list, looked through once (two separate copies' begin
    // and end don't belong together, and Windows' compiler crashes on that)
    const QJsonArray onPage = marksOn(page);
    bool existing = false;
    for (const QJsonValue &m : onPage)
        if (m.toObject()["id"] == mark["id"]) existing = true;
    bool did = false;
    if (existing) {
        if (text.trimmed().isEmpty()) did = doc->removeMark(pageId, mark["id"].toString());
        else if (text != mark["text"].toString()) {
            mark["text"] = text;
            did = doc->updateMark(pageId, mark);
        }
    } else if (!text.trimmed().isEmpty()) {
        mark["text"] = text;
        did = doc->addMark(pageId, mark);
    }
    if (did) {
        doc->commit();
        changed(page);
        if (existing && !text.trimmed().isEmpty() && currentTool == "select") select(page, mark["id"].toString());
    }
    viewport()->update();
    setFocus();
}

// --- the gestures -----------------------------------------------------------------------------

bool PageView::editPress(QMouseEvent *e) {
    if (e->button() != Qt::LeftButton) return false;
    if (typing) {
        // clicking away ends typing; it doesn't start anything new
        finishTyping();
        return true;
    }
    const int page = pageAt(e->position(), false);
    if (page < 0) {
        if (currentTool == "select") select(-1, {});
        return false;
    }
    setFocus();
    const QPointF user = toUser(page, e->position());
    gesturePage = page;
    gestureFrom = gestureTo = user;
    gestureShift = e->modifiers() & Qt::ShiftModifier;

    if (currentTool == "hand") return false;
    if (currentTool == "select") {
        // a grab handle of the picked mark comes before anything under it
        const int handle = handleAt(e->position());
        if (handle >= 0) {
            moveOriginal = selectedMark();
            grabbedHandle = handle;
            gesturePage = selectedPage;
            gestureFrom = gestureTo = toUser(selectedPage, e->position());
            gesture = Gesture::Resizing;
            return true;
        }
        const int hit = markAt(page, user);
        if (hit < 0) {
            select(-1, {});
            return false;  // on to selecting the PDF's own text
        }
        const QJsonObject mark = marksOn(page)[hit].toObject();
        clearSelection();
        select(page, mark["id"].toString());
        moveOriginal = mark;
        gesture = Gesture::Moving;
        viewport()->setCursor(Qt::SizeAllCursor);
        return true;
    }
    if (currentTool == "text") {
        // clicking existing text edits it; anywhere else starts new text
        const int hit = markAt(page, user);
        const QJsonObject mark = hit >= 0 ? marksOn(page)[hit].toObject() : QJsonObject();
        if (mark["type"] == "text") startTyping(page, user, mark);
        else startTyping(page, user, {});
        return true;
    }
    if (currentTool == "pen") {
        gesture = Gesture::Drawing;
        inkPoints = {user};
        return true;
    }
    if (currentTool == "highlight" && overText(e->position())) {
        // highlighting follows the words, like selecting them
        const Spot spot = spotAt(e->position(), false);
        anchor = spot;
        setSelection(anchor, spot);
        gesture = Gesture::Highlighting;
        return true;
    }
    if (currentTool == "highlight" || isBoxTool(currentTool)) {
        gesture = Gesture::Boxing;
        return true;
    }
    if (currentTool == "eraser") {
        gesture = Gesture::Erasing;
        moveOriginal = {};
        editMove(e);
        return true;
    }
    return false;
}

bool PageView::editMove(QMouseEvent *e) {
    if (gesture == Gesture::None) {
        // the pointer shows what a click would do
        if (currentTool == "select" && !panning && !spaceHeld) {
            const int handle = handleAt(e->position());
            if (handle >= 0) {
                viewport()->setCursor(handleCursor(handle));
                return true;
            }
            const int page = pageAt(e->position(), false);
            if (page >= 0 && markAt(page, toUser(page, e->position())) >= 0) {
                viewport()->setCursor(Qt::SizeAllCursor);
                return true;
            }
        }
        return false;
    }
    const QPointF user = toUser(gesturePage, e->position());
    gestureTo = user;
    gestureShift = e->modifiers() & Qt::ShiftModifier;

    switch (gesture) {
    case Gesture::Drawing:
        // a new point only when the pen has moved a little, so strokes stay light
        if (QLineF(inkPoints.last(), user).length() * scale >= 1.5) inkPoints.push_back(user);
        break;
    case Gesture::Moving:
        // shown moved straight away; told to the engine when let go
        showMark(gesturePage, marks::moved(moveOriginal, user - gestureFrom));
        break;
    case Gesture::Resizing:
        // pictures keep their shape unless Shift is held; everything else, the other way round
        showMark(gesturePage, marks::dragHandle(moveOriginal, grabbedHandle, user,
                                                (moveOriginal["type"] == "image") != gestureShift));
        break;
    case Gesture::Erasing: {
        const int hit = markAt(gesturePage, user);
        if (hit >= 0) {
            doc->removeMark(doc->pages()[gesturePage].id, marksOn(gesturePage)[hit].toObject()["id"].toString());
            markCache.remove(doc->pages()[gesturePage].id);
            moveOriginal["erased"] = true;  // something to commit when let go
        }
        break;
    }
    case Gesture::Highlighting: {
        const Spot spot = spotAt(e->position(), true);
        if (spot.page >= 0 && !(spot == focus)) setSelection(anchor, spot);
        break;
    }
    default: break;
    }
    viewport()->update();
    return true;
}

bool PageView::editRelease(QMouseEvent *e) {
    if (gesture == Gesture::None) return false;
    editMove(e);
    const Gesture was = gesture;
    gesture = Gesture::None;
    const int page = gesturePage;

    switch (was) {
    case Gesture::Drawing: {
        QJsonObject mark = draftMark();
        addMark(page, mark);
        inkPoints.clear();
        break;
    }
    case Gesture::Boxing: {
        const QJsonObject mark = draftMark();
        if (!mark.isEmpty()) addMark(page, mark);
        break;
    }
    case Gesture::Moving: {
        const QJsonObject now = marks::moved(moveOriginal, gestureTo - gestureFrom);
        if (QLineF(gestureFrom, gestureTo).length() * scale >= 1) {
            doc->updateMark(doc->pages()[page].id, now);
            doc->commit();
            changed(page);
            emit markSelected(now);
        }
        setPanning(panning);
        break;
    }
    case Gesture::Resizing: {
        const QJsonObject now = marks::dragHandle(moveOriginal, grabbedHandle, gestureTo,
                                                  (moveOriginal["type"] == "image") != gestureShift);
        grabbedHandle = -1;
        if (QLineF(gestureFrom, gestureTo).length() * scale >= 1) {
            doc->updateMark(doc->pages()[page].id, now);
            doc->commit();
            changed(page);
            emit markSelected(now);
        } else {
            markCache.remove(doc->pages()[page].id);
        }
        setPanning(panning);
        break;
    }
    case Gesture::Erasing:
        if (moveOriginal["erased"].toBool()) {
            doc->commit();
            changed(page);
        }
        moveOriginal = {};
        break;
    case Gesture::Highlighting: {
        // one highlight box for each line of the words picked, on each page
        const Spot a = std::min(anchor, focus), b = std::max(anchor, focus);
        const QString colour = Styles::instance().group("highlight")["color"].toString();
        bool any = false;
        for (int p = a.page; hasSelection() && p <= b.page; ++p) {
            for (const QPolygonF &quad : selectionOn(p)) {
                const QRectF r = quad.boundingRect();
                QJsonObject mark{{"type", "highlight"}, {"id", doc->newMarkId()}, {"x", r.x()}, {"y", r.y()},
                                 {"w", r.width()}, {"h", r.height()}, {"color", colour}};
                any = doc->addMark(doc->pages()[p].id, mark) || any;
                markCache.remove(doc->pages()[p].id);
            }
        }
        clearSelection();
        if (any) {
            doc->commit();
            changed(page);
        }
        break;
    }
    default: break;
    }
    viewport()->update();
    return true;
}

bool PageView::editDoubleClick(QMouseEvent *e) {
    if (currentTool != "select" && currentTool != "text") return false;
    const int page = pageAt(e->position(), false);
    if (page < 0) return false;
    const QPointF user = toUser(page, e->position());
    const int hit = markAt(page, user);
    if (hit >= 0) {
        const QJsonObject mark = marksOn(page)[hit].toObject();
        if (mark["type"] == "text") {
            gesture = Gesture::None;
            startTyping(page, user, mark);
            return true;
        }
        return false;
    }
    // Select tool: double-clicking an empty spot starts a text box (3.x's #47)
    int start = 0, end = 0;
    if (currentTool == "select" && !doc->wordAt(doc->pages()[page].id, user, &start, &end)) {
        startTyping(page, user, {});
        return true;
    }
    return false;
}

bool PageView::editKey(QKeyEvent *e) {
    if (selectedId.isEmpty()) return false;
    switch (e->key()) {
    case Qt::Key_Delete:
    case Qt::Key_Backspace:
        deleteSelected();
        return true;
    case Qt::Key_Escape:
        select(-1, {});
        return true;
    case Qt::Key_Left:
    case Qt::Key_Right:
    case Qt::Key_Up:
    case Qt::Key_Down: {
        // nudge: a point at a time, ten with Shift, in the direction it looks on screen
        const double step = (e->modifiers() & Qt::ShiftModifier) ? 10 : 1;
        QPointF onScreen(e->key() == Qt::Key_Left ? -step : e->key() == Qt::Key_Right ? step : 0,
                         e->key() == Qt::Key_Up ? -step : e->key() == Qt::Key_Down ? step : 0);
        const QTransform back = doc->pages()[selectedPage].toShown.inverted();
        const QPointF by = back.map(onScreen) - back.map(QPointF(0, 0));
        const QJsonObject now = marks::moved(selectedMark(), by);
        if (doc->updateMark(doc->pages()[selectedPage].id, now)) {
            doc->commit();
            changed(selectedPage);
        }
        return true;
    }
    case Qt::Key_Return:
    case Qt::Key_Enter: {
        const QJsonObject mark = selectedMark();
        if (mark["type"] == "text") {
            startTyping(selectedPage, {}, mark);
            return true;
        }
        return false;
    }
    default: return false;
    }
}

// --- drawing what's being made -------------------------------------------------------------------

QJsonObject PageView::draftMark() const {
    const Styles &styles = Styles::instance();
    if (gesture == Gesture::Drawing || (!inkPoints.isEmpty() && currentTool == "pen")) {
        QJsonObject mark = styles.group("pen");
        QJsonArray points;
        for (const QPointF &p : inkPoints) points.append(QJsonArray{std::round(p.x() * 100) / 100, std::round(p.y() * 100) / 100});
        mark["type"] = "ink";
        mark["id"] = doc->newMarkId();
        mark["points"] = points;
        return mark;
    }
    QPointF from = gestureFrom, to = gestureTo;
    const QString tool = currentTool;
    if (tool == "line" || tool == "arrow") {
        if (gestureShift) {
            // straight across, straight up or a clean 45°
            const QLineF l(from, to);
            const double angle = std::round(l.angle() / 45) * 45;
            QLineF snapped = QLineF::fromPolar(l.length(), angle);
            to = from + (snapped.p2() - snapped.p1());
        }
        if (QLineF(from, to).length() < MIN_SIZE) return {};
        QJsonObject mark = styles.group("line");
        mark["type"] = tool;
        mark["id"] = doc->newMarkId();
        mark["x1"] = from.x();
        mark["y1"] = from.y();
        mark["x2"] = to.x();
        mark["y2"] = to.y();
        return mark;
    }
    if (gestureShift && (tool == "rect" || tool == "ellipse")) {
        // a square or a circle
        const double side = std::max(std::abs(to.x() - from.x()), std::abs(to.y() - from.y()));
        to = QPointF(from.x() + std::copysign(side, to.x() - from.x()), from.y() + std::copysign(side, to.y() - from.y()));
    }
    const QRectF r = QRectF(from, to).normalized();
    if (r.width() < MIN_SIZE || r.height() < MIN_SIZE) return {};
    QJsonObject mark = styles.group(Styles::groupFor(tool));
    mark["type"] = tool;
    mark["id"] = doc->newMarkId();
    mark["x"] = r.x();
    mark["y"] = r.y();
    mark["w"] = r.width();
    mark["h"] = r.height();
    return mark;
}

void PageView::showMark(int page, const QJsonObject &mark) {
    QJsonArray list = marksOn(page);
    for (int i = 0; i < list.size(); ++i)
        if (list[i].toObject()["id"] == mark["id"]) list[i] = mark;
    markCache.insert(doc->pages()[page].id, list);
}

namespace {
const double HANDLE = 8;  // the grab handles' size on screen, in pixels
}

int PageView::handleAt(const QPointF &viewPos) {
    if (currentTool != "select" || selectedPage < 0 || selectedId.isEmpty()) return -1;
    const QVector<QPointF> spots = marks::handles(selectedMark());
    const QTransform toView = userToView(selectedPage);
    for (int i = 0; i < spots.size(); ++i) {
        const QPointF d = toView.map(spots[i]) - viewPos;
        if (std::abs(d.x()) <= HANDLE - 1 && std::abs(d.y()) <= HANDLE - 1) return i;
    }
    return -1;
}

Qt::CursorShape PageView::handleCursor(int handle) {
    const QJsonObject mark = selectedMark();
    const QVector<QPointF> spots = marks::handles(mark);
    if (handle < 0 || handle >= spots.size()) return Qt::ArrowCursor;
    if (spots.size() == 2) return Qt::CrossCursor;  // a line's end goes anywhere
    // which way the corner sits on screen, from the box's middle (the page may be turned)
    const QTransform toView = userToView(selectedPage);
    const QPointF d = toView.map(spots[handle]) - toView.map(marks::bounds(mark).center());
    return (d.x() > 0) == (d.y() > 0) ? Qt::SizeFDiagCursor : Qt::SizeBDiagCursor;
}

void PageView::paintEditing(QPainter &p, int page) {
    const QTransform toView = userToView(page);
    const QJsonArray list = marksOn(page);
    const QString hidden = typingPage == page ? typingMark["id"].toString() : QString();

    // highlights under everything else, as the saved file has them
    for (int pass = 0; pass < 2; ++pass)
        for (const QJsonValue &m : list) {
            if ((m["type"] == "highlight") != (pass == 0) || m["id"].toString() == hidden) continue;
            marks::paint(p, m.toObject(), toView, scale);
        }

    // what's being drawn right now
    if (gesturePage == page && (gesture == Gesture::Drawing || gesture == Gesture::Boxing)) {
        const QJsonObject draft = draftMark();
        if (!draft.isEmpty()) {
            p.save();
            p.setOpacity(0.85);
            marks::paint(p, draft, toView, scale);
            p.restore();
        }
    }

    // the selected mark: a dashed green outline
    if (selectedPage == page && !selectedId.isEmpty()) {
        for (const QJsonValue &m : list) {
            if (m["id"].toString() != selectedId) continue;
            const QPolygonF outline = toView.map(QPolygonF(marks::bounds(m.toObject())));
            p.save();
            p.setRenderHint(QPainter::Antialiasing);
            QPen pen(Theme::colors().accent, 1.5, Qt::DashLine);
            pen.setCosmetic(true);
            p.setPen(pen);
            p.setBrush(Qt::NoBrush);
            const QJsonObject mark = m.toObject();
            if (mark["type"] != "line" && mark["type"] != "arrow") p.drawPolygon(outline.boundingRect().adjusted(-3, -3, 3, 3));
            if (currentTool == "select") {
                // white squares to grab, as in 3.x
                QPen edge(Theme::colors().accent, 1.25);
                edge.setCosmetic(true);
                p.setPen(edge);
                p.setBrush(Qt::white);
                for (const QPointF &spot : marks::handles(mark)) {
                    const QPointF at = toView.map(spot);
                    p.drawRect(QRectF(at.x() - HANDLE / 2, at.y() - HANDLE / 2, HANDLE, HANDLE));
                }
            }
            p.restore();
        }
    }
}

#include "editing.moc"
