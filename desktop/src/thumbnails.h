// SPDX-License-Identifier: GPL-3.0-or-later
// The sidebar's page thumbnails: a small picture of each page with its
// number under it. Clicking one goes to that page; the page you're on is
// marked. Only the thumbnails in sight are drawn.

#pragma once

#include <QAbstractScrollArea>
#include <QHash>
#include <QImage>
#include <QJsonArray>
#include <QTimer>
#include <QVector>

#include <memory>

#include "engine.h"

class Thumbnails : public QAbstractScrollArea {
    Q_OBJECT

public:
    explicit Thumbnails(std::shared_ptr<ik::Document> doc, QWidget *parent = nullptr);
    ~Thumbnails() override;

    void setCurrent(int index);
    // Marks were added, changed or removed: draw them again.
    void marksChanged();

signals:
    void chosen(int index);

protected:
    void paintEvent(QPaintEvent *) override;
    void resizeEvent(QResizeEvent *) override;
    void scrollContentsBy(int dx, int dy) override;
    void mousePressEvent(QMouseEvent *) override;
    void mouseMoveEvent(QMouseEvent *) override;
    void leaveEvent(QEvent *) override;

private:
    void layoutThumbs();
    void requestPictures();
    void onDrawn(const void *owner, const QString &key, const QImage &image);
    QRect itemRect(int index) const;  // in the viewport
    int itemAt(const QPoint &p) const;

    std::shared_ptr<ik::Document> doc;
    QVector<QRect> items;  // in the content
    int contentHeight = 0;
    int current = 0;
    int hover = -1;
    QHash<QString, QImage> pictures;
    QHash<QString, QJsonArray> marks;  // each page's marks, drawn over its picture
    QTimer requestSoon;
};
