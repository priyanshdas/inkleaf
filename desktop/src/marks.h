// SPDX-License-Identifier: GPL-3.0-or-later
// Marks are what people add to a page: drawings, shapes, highlights, text,
// white-out and the rest. The engine keeps them and bakes them in on save;
// the app draws them on top of the page while editing. They're drawn here
// the same way the engine writes them (engine/src/export), so the screen
// and the saved file agree.
//
// A mark is JSON, the same shape as 3.x's, in the page's user space:
// points, origin bottom-left, y going up.

#pragma once

#include <QJsonObject>
#include <QPainterPath>
#include <QRectF>
#include <QTransform>
#include <QVector>

class QPainter;

namespace marks {

// Draws one mark. `toView` takes the page's user space to the screen;
// `scale` is screen pixels per point.
void paint(QPainter &painter, const QJsonObject &mark, const QTransform &toView, double scale);

// The mark's outline in user space, for picking it with the pointer and
// drawing the selection around it.
QRectF bounds(const QJsonObject &mark);

// True if `point` (user space) is on the mark, `slack` points either side
// counting as a hit, so thin lines are easy to catch.
bool hit(const QJsonObject &mark, const QPointF &point, double slack);

// The same mark moved by `by` points.
QJsonObject moved(const QJsonObject &mark, const QPointF &by);

// The grab handles of a mark, in user space: the two ends of a line or
// arrow, the four corners of a box (bottom-left, bottom-right, top-left,
// top-right). Marks that can't be resized have none.
QVector<QPointF> handles(const QJsonObject &mark);

// The mark with handle `index` (from handles()) dragged to `to`. The
// opposite corner stays put; `keepRatio` keeps the box's shape.
QJsonObject dragHandle(const QJsonObject &mark, int index, const QPointF &to, bool keepRatio);

// The text frame of a text mark: x along the line, y down the lines, in
// points, from its top-left corner.
QTransform textFrame(const QJsonObject &mark);

// The fonts the screen uses for the standard PDF ones. These have the same
// letter widths, so lines break and end where the saved file has them.
QFont screenFont(const QJsonObject &style);

}  // namespace marks
