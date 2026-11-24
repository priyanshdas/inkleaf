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
#include <QTimer>
#include <QVector>

#include <memory>

#include "engine.h"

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

signals:
    void pageChanged(int index, int count);
    void zoomChanged(double zoom);
    // a tool's single-letter key, pressed while the pages have the keyboard
    void toolKey(const QString &tool);

protected:
    void paintEvent(QPaintEvent *) override;
    void resizeEvent(QResizeEvent *) override;
    void scrollContentsBy(int dx, int dy) override;
    void wheelEvent(QWheelEvent *) override;
    void mousePressEvent(QMouseEvent *) override;
    void mouseMoveEvent(QMouseEvent *) override;
    void mouseReleaseEvent(QMouseEvent *) override;
    void keyPressEvent(QKeyEvent *) override;
    void keyReleaseEvent(QKeyEvent *) override;
    bool viewportEvent(QEvent *) override;

private:
    void layoutPages();
    void updateScrollBars();
    double fitScale(Fit fit) const;
    void zoomAround(double zoom, const QPointF &anchor, Fit fit = Fit::None);
    QRectF pageRect(int index) const;  // in the viewport's coordinates
    QPointF origin() const;            // where the content's (0, 0) is in the viewport
    void requestPictures();
    void onDrawn(const void *owner, const QString &key, const QImage &image);
    void updateCurrent();
    double pixelScale() const;  // pixels per point, sharp screens included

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

    QTimer requestSoon;
    bool panning = false;
    bool spaceHeld = false;
    bool dragging = false;
    QPoint dragFrom;
    QPoint scrollFrom;
};
