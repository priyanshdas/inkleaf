// SPDX-License-Identifier: GPL-3.0-or-later
// The pages of one open document, one under another, as in 3.x.
//
// Pages are drawn in the background in square tiles at the exact zoom, so
// even a poster at 400% only draws what's on screen. While the sharp tiles
// are on their way, a small quick drawing of the whole page stands in.

#pragma once

#include <QAbstractScrollArea>
#include <QElapsedTimer>
#include <QHash>
#include <QImage>
#include <QJsonArray>
#include <QJsonObject>
#include <QTimer>
#include <QVector>

#include <memory>

#include "engine.h"

class QPlainTextEdit;

class PageView : public QAbstractScrollArea {
    Q_OBJECT

public:
    enum class Fit { None, Width, Page };

    explicit PageView(std::shared_ptr<ik::Document> doc, QWidget *parent = nullptr);
    ~PageView() override;

    std::shared_ptr<ik::Document> document() const { return doc; }

    double zoom() const { return scale; }
    Fit fit() const { return fitMode; }
    void setZoom(double zoom, Fit fit = Fit::None);
    void zoomBy(int direction);  // one of 3.x's steps in or out
    void fitWidth() { setZoom(fitScale(Fit::Width), Fit::Width); }
    void fitPage() { setZoom(fitScale(Fit::Page), Fit::Page); }

    int currentPage() const { return current; }  // from 0
    void goToPage(int index);

    // The pan tool, or Space held: dragging moves the pages.
    void setPanning(bool on);

    // --- the PDF's own text -------------------------------------------------------
    bool hasSelection() const;
    QString selectedText();
    void selectAll();
    void clearSelection();

    // --- editing (editing.cpp) -------------------------------------------------
    // select, hand, text, pen, highlight, rect, ellipse, line, arrow, whiteout, redact, eraser
    void setTool(const QString &tool);
    QString tool() const { return currentTool; }
    bool hasSelectedMark() const { return !selectedId.isEmpty(); }
    QJsonObject selectedMark();
    // Restyles the selected mark (from the properties panel), as one undo step.
    void restyleSelected(const QJsonObject &values);
    void deleteSelected();
    // Undo or redo changed the document: drop what's cached and draw again.
    void documentChanged();
    // Ends any typing in a text box, keeping what was typed.
    void finishTyping();

    // Search hits to mark, and which one is current (-1 for none).
    void setMatches(const QVector<ik::Match> &found, int showing);
    // Scrolls so the current hit is in sight.
    void revealMatch(int index);

signals:
    void pageChanged(int index, int count);
    void zoomChanged(double zoom);
    // a tool's single-letter key, pressed while the pages have the keyboard
    void toolKey(const QString &tool);
    void selectionChanged(bool any);
    // right-click on the pages
    void contextMenuWanted(const QPoint &global);
    // the document changed (a mark added, moved, restyled or removed)
    void edited();
    // a mark was selected or let go (an empty object then)
    void markSelected(const QJsonObject &mark);

protected:
    void paintEvent(QPaintEvent *) override;
    void resizeEvent(QResizeEvent *) override;
    void scrollContentsBy(int dx, int dy) override;
    void wheelEvent(QWheelEvent *) override;
    void mousePressEvent(QMouseEvent *) override;
    void mouseMoveEvent(QMouseEvent *) override;
    void mouseReleaseEvent(QMouseEvent *) override;
    void mouseDoubleClickEvent(QMouseEvent *) override;
    void contextMenuEvent(QContextMenuEvent *) override;
    void keyPressEvent(QKeyEvent *) override;
    void keyReleaseEvent(QKeyEvent *) override;
    bool viewportEvent(QEvent *) override;

private:
    void layoutPages();
    void updateScrollBars();
    double fitScale(Fit fit) const;
    void zoomAround(double zoom, const QPointF &fixedPoint, Fit fit = Fit::None);
    QRectF pageRect(int index) const;  // in the viewport's coordinates
    QPointF origin() const;            // where the content's (0, 0) is in the viewport
    void requestPictures();
    void onDrawn(const void *owner, const QString &key, const QImage &image);
    void updateCurrent();
    double pixelScale() const;  // pixels per point, sharp screens included

    // between the window and a page's own user space
    int pageAt(const QPointF &p, bool nearest) const;
    QPointF toUser(int page, const QPointF &p) const;
    QPointF fromUser(int page, const QPointF &user) const;
    bool overText(const QPointF &p);
    void paintHighlights(QPainter &painter, int page, const QRectF &dirty);

    // editing (editing.cpp)
    QTransform userToView(int page) const;
    QJsonArray marksOn(int page);
    int markAt(int page, const QPointF &user);  // index in marksOn, or -1
    bool editPress(QMouseEvent *e);
    bool editMove(QMouseEvent *e);
    bool editRelease(QMouseEvent *e);
    bool editDoubleClick(QMouseEvent *e);
    bool editKey(QKeyEvent *e);
    void paintEditing(QPainter &painter, int page);
    QJsonObject draftMark() const;
    void addMark(int page, const QJsonObject &mark);
    void select(int page, const QString &id);
    void startTyping(int page, const QPointF &user, const QJsonObject &existing);
    void placeTyping();
    void styleTyping();
    void changed(int page);

    // A spot in the text: a page and a caret on it.
    struct Spot {
        int page = -1;
        int caret = 0;
        bool operator<(const Spot &o) const { return page < o.page || (page == o.page && caret < o.caret); }
        bool operator==(const Spot &o) const { return page == o.page && caret == o.caret; }
    };
    Spot spotAt(const QPointF &p, bool nearest);
    void setSelection(const Spot &from, const Spot &to);
    QVector<QPolygonF> selectionOn(int page);

    std::shared_ptr<ik::Document> doc;
    double scale = 1;
    Fit fitMode = Fit::Width;
    // where each page sits in the content, in logical pixels
    QVector<QRectF> rects;
    QSizeF content;
    int current = 0;

    // sharp tiles at the current zoom, by key
    QHash<QString, QImage> tiles;
    // the previous zoom's tiles, shown stretched until the new ones are in
    QHash<QString, QImage> staleTiles;
    double staleScale = 0;
    // a quick small drawing of each page, standing in while tiles come
    QHash<QString, QImage> previews;
    QVector<QString> previewOrder;  // oldest first, to keep only so many

    // selected text runs from `anchor` to `focus` (either way round)
    Spot anchor, focus;
    bool selecting = false;
    QHash<int, QVector<QPolygonF>> selectionCache;
    QVector<ik::Match> matches;
    int currentMatch = -1;

    // editing
    QString currentTool = "select";
    QHash<QString, QJsonArray> markCache;
    enum class Gesture { None, Drawing, Boxing, Moving, Resizing, Erasing, Highlighting };
    Gesture gesture = Gesture::None;
    int gesturePage = -1;
    QPointF gestureFrom, gestureTo;  // user space
    bool gestureShift = false;
    QVector<QPointF> inkPoints;
    int selectedPage = -1;
    QString selectedId;
    QJsonObject moveOriginal;
    int grabbedHandle = -1;
    int handleAt(const QPointF &viewPos);
    Qt::CursorShape handleCursor(int handle);
    void showMark(int page, const QJsonObject &mark);
    QPlainTextEdit *typing = nullptr;
    int typingPage = -1;
    QJsonObject typingMark;  // what's being typed: a new text mark, or one being changed

    QTimer requestSoon;
    bool panning = false;
    bool spaceHeld = false;
    bool dragging = false;
    QPoint dragFrom;
    QPoint scrollFrom;
};
