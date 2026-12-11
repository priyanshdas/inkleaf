// SPDX-License-Identifier: GPL-3.0-or-later

#include "marks.h"

#include <QFont>
#include <QFontMetricsF>
#include <QJsonArray>
#include <QPainter>
#include <QtMath>

#include <cmath>

#include "engine.h"

namespace marks {

namespace {

// the size fonts are drawn at before scaling, in pixels
const double FONT_BASE = 100;

// From engine/src/text/mod.rs: how text blocks are laid out.
const double LINE_HEIGHT = 1.2;
const double BASELINE = 0.94;
const double TEXT_PAD = 0.18;
const double UNDERLINE_OFFSET = 0.11;
const double UNDERLINE_THICKNESS = 0.06;

QString type(const QJsonObject &m) { return m["type"].toString(); }
double num(const QJsonObject &m, const char *key) { return m[key].toDouble(); }

QColor colour(const QJsonValue &v, double alpha = 1) {
    QColor c(v.toString());
    if (!c.isValid()) c = Qt::black;
    c.setAlphaF(alpha);
    return c;
}

// The x, y, w, h box most marks have, in user space.
QRectF box(const QJsonObject &m) { return QRectF(num(m, "x"), num(m, "y"), num(m, "w"), num(m, "h")).normalized(); }

// A line width on screen: never thinner than a hair, so it stays visible zoomed out.
QPen pen(const QColor &c, double width, double scale) {
    QPen p(c, std::max(width * scale, 0.75));
    p.setCapStyle(Qt::RoundCap);
    p.setJoinStyle(Qt::RoundJoin);
    p.setCosmetic(true);  // width is in screen pixels, worked out above
    return p;
}

// The same smooth curve through the stroke's midpoints the engine writes.
QPainterPath inkPath(const QJsonArray &points) {
    QPainterPath path;
    if (points.isEmpty()) return path;
    auto at = [&](int i) { return QPointF(points[i][0].toDouble(), points[i][1].toDouble()); };
    path.moveTo(at(0));
    if (points.size() == 1) {
        path.lineTo(at(0) + QPointF(0.01, 0));
        return path;
    }
    for (int i = 1; i < points.size() - 1; ++i) {
        const QPointF c = at(i), end = (at(i) + at(i + 1)) / 2;
        path.quadTo(c, end);
    }
    path.lineTo(at(int(points.size()) - 1));
    return path;
}

void paintText(QPainter &p, const QJsonObject &m, const QTransform &toView) {
    const QString text = m["text"].toString();
    const double size = num(m, "size");
    if (size <= 0) return;
    const QSizeF block = ik::Document::measureText(m);
    const QStringList lines = text.split('\n');

    p.save();
    p.setTransform(textFrame(m) * toView);
    p.setOpacity(m["opacity"].isDouble() ? m["opacity"].toDouble() : 1.0);
    if (m["background"].isString()) {
        const double pad = size * TEXT_PAD;
        p.fillRect(QRectF(-pad, -pad, block.width() + 2 * pad, block.height() + 2 * pad), colour(m["background"]));
    }
    const QFont font = screenFont(m);
    const QFontMetricsF metrics(font);
    const double k = size / FONT_BASE;  // from the drawing size to points
    const QColor ink = colour(m["color"]);
    const QString align = m["align"].toString("left");
    for (int i = 0; i < lines.size(); ++i) {
        const double width = metrics.horizontalAdvance(lines[i]) * k;
        double x = 0;
        if (align == "center") x = (block.width() - width) / 2;
        else if (align == "right") x = block.width() - width;
        const double baseline = i * size * LINE_HEIGHT + size * BASELINE;
        p.save();
        p.translate(x, baseline);
        p.scale(k, k);
        p.setFont(font);
        p.setPen(ink);
        p.drawText(QPointF(0, 0), lines[i]);
        p.restore();
        if (m["underline"].toBool() && !lines[i].isEmpty()) {
            const double y = i * size * LINE_HEIGHT + size * (BASELINE + UNDERLINE_OFFSET + UNDERLINE_THICKNESS / 2);
            p.setPen(QPen(ink, std::max(size * UNDERLINE_THICKNESS, 0.5)));
            p.drawLine(QPointF(x, y), QPointF(x + width, y));
        }
    }
    p.restore();
}

}  // namespace

QFont screenFont(const QJsonObject &style) {
    QFont f;
    const QString font = style["font"].toString("sans");
    // metric twins of Helvetica, Times and Courier on Windows and Linux
    if (font == "serif") f.setFamilies({"Times New Roman", "Liberation Serif", "Tinos", "serif"});
    else if (font == "mono") f.setFamilies({"Courier New", "Liberation Mono", "Cousine", "monospace"});
    else f.setFamilies({"Arial", "Liberation Sans", "Arimo", "Helvetica"});
    if (style["family"].isString()) f.setFamilies(QStringList{style["family"].toString()} + f.families());
    // drawn at a fixed size and scaled by the painter, so 11.5 pt is exactly 11.5 pt
    f.setPixelSize(int(FONT_BASE));
    f.setStyleStrategy(QFont::PreferOutline);
    f.setHintingPreference(QFont::PreferNoHinting);
    f.setKerning(false);  // the saved file doesn't kern either
    f.setBold(style["bold"].toBool());
    f.setItalic(style["italic"].toBool());
    return f;
}

QTransform textFrame(const QJsonObject &m) {
    const double a = qDegreesToRadians(num(m, "angle"));
    const double c = std::cos(a), s = std::sin(a);
    // frame (x along the line, y down the lines) to user space, as engine/src/export/text.rs
    return QTransform(c, s, s, -c, num(m, "x"), num(m, "y"));
}

void paint(QPainter &p, const QJsonObject &m, const QTransform &toView, double scale) {
    const QString t = type(m);
    p.save();
    p.setRenderHint(QPainter::Antialiasing);

    if (t == "ink") {
        const QPainterPath path = toView.map(inkPath(m["points"].toArray()));
        p.setOpacity(m["opacity"].toDouble(1));
        p.strokePath(path, pen(colour(m["color"]), num(m, "width"), scale));
    } else if (t == "line" || t == "arrow") {
        const QPointF a(num(m, "x1"), num(m, "y1")), b(num(m, "x2"), num(m, "y2"));
        const double width = num(m, "width");
        QPointF end = b;
        QPolygonF head;
        if (t == "arrow") {
            const double len = std::max(width * 4, 8.0);
            const double angle = std::atan2(b.y() - a.y(), b.x() - a.x());
            const double spread = qDegreesToRadians(26.0);
            head << b << QPointF(b.x() - len * std::cos(angle - spread), b.y() - len * std::sin(angle - spread))
                 << QPointF(b.x() - len * std::cos(angle + spread), b.y() - len * std::sin(angle + spread));
            end = QPointF(b.x() - len * 0.7 * std::cos(angle), b.y() - len * 0.7 * std::sin(angle));
        }
        p.setPen(pen(colour(m["color"]), width, scale));
        p.drawLine(toView.map(a), toView.map(end));
        if (!head.isEmpty()) {
            p.setPen(Qt::NoPen);
            p.setBrush(colour(m["color"]));
            p.drawPolygon(toView.map(head));
        }
    } else if (t == "rect" || t == "ellipse") {
        QPainterPath path;
        if (t == "rect") path.addRect(box(m));
        else path.addEllipse(box(m));
        path = toView.map(path);
        if (m["fill"].isString()) p.fillPath(path, colour(m["fill"]));
        if (num(m, "width") > 0) p.strokePath(path, pen(colour(m["color"]), num(m, "width"), scale));
    } else if (t == "highlight") {
        p.setCompositionMode(QPainter::CompositionMode_Multiply);
        p.fillPath([&] { QPainterPath path; path.addRect(box(m)); return toView.map(path); }(), colour(m["color"]));
    } else if (t == "whiteout" || t == "redact") {
        QPainterPath path;
        path.addRect(box(m));
        p.fillPath(toView.map(path), colour(m["color"]));
    } else if (t == "text") {
        paintText(p, m, toView);
    } else if (t == "replace") {
        const QJsonObject cover = m["cover"].toObject();
        QPainterPath path;
        path.addRect(box(cover));
        p.fillPath(toView.map(path), colour(cover["color"]));
        paintText(p, m, toView);
    } else {
        // pictures, notes, stamps and form fields come later: show where they are
        QPainterPath path;
        path.addRect(box(m));
        p.setPen(QPen(QColor(43, 115, 86), 1, Qt::DashLine));
        p.drawPath(toView.map(path));
    }
    p.restore();
}

QRectF bounds(const QJsonObject &m) {
    const QString t = type(m);
    if (t == "ink") {
        const double half = num(m, "width") / 2;
        return inkPath(m["points"].toArray()).boundingRect().adjusted(-half, -half, half, half);
    }
    if (t == "line" || t == "arrow") {
        const double half = std::max(num(m, "width") * 2, 4.0);
        return QRectF(QPointF(num(m, "x1"), num(m, "y1")), QPointF(num(m, "x2"), num(m, "y2")))
            .normalized()
            .adjusted(-half, -half, half, half);
    }
    if (t == "text" || t == "replace") {
        const QSizeF size = ik::Document::measureText(m);
        return textFrame(m).mapRect(QRectF(QPointF(0, 0), size));
    }
    return box(m);
}

bool hit(const QJsonObject &m, const QPointF &at, double slack) {
    const QString t = type(m);
    if (t == "ink") {
        QPainterPathStroker stroker;
        stroker.setWidth(num(m, "width") + 2 * slack);
        stroker.setCapStyle(Qt::RoundCap);
        return stroker.createStroke(inkPath(m["points"].toArray())).contains(at);
    }
    if (t == "line" || t == "arrow") {
        QPainterPath path(QPointF(num(m, "x1"), num(m, "y1")));
        path.lineTo(num(m, "x2"), num(m, "y2"));
        QPainterPathStroker stroker;
        stroker.setWidth(num(m, "width") + 2 * slack);
        return stroker.createStroke(path).contains(at);
    }
    if ((t == "rect" || t == "ellipse") && !m["fill"].isString()) {
        // an outline only counts near its edge, so things inside stay clickable
        QPainterPath path;
        if (t == "rect") path.addRect(box(m));
        else path.addEllipse(box(m));
        QPainterPathStroker stroker;
        stroker.setWidth(num(m, "width") + 2 * slack);
        return stroker.createStroke(path).contains(at);
    }
    if (t == "ellipse") {
        QPainterPath path;
        path.addEllipse(box(m).adjusted(-slack, -slack, slack, slack));
        return path.contains(at);
    }
    if (t == "text" || t == "replace") {
        const QSizeF size = ik::Document::measureText(m);
        const QPointF local = textFrame(m).inverted().map(at);
        return QRectF(QPointF(0, 0), size).adjusted(-slack, -slack, slack, slack).contains(local);
    }
    return bounds(m).adjusted(-slack, -slack, slack, slack).contains(at);
}

QVector<QPointF> handles(const QJsonObject &m) {
    const QString t = type(m);
    if (t == "line" || t == "arrow") return {{num(m, "x1"), num(m, "y1")}, {num(m, "x2"), num(m, "y2")}};
    static const QStringList boxes{"rect", "ellipse", "highlight", "whiteout", "redact", "image", "stamp", "field"};
    if (!boxes.contains(t)) return {};
    const QRectF b = box(m);
    return {b.topLeft(), b.topRight(), b.bottomLeft(), b.bottomRight()};
}

QJsonObject dragHandle(const QJsonObject &m, int index, const QPointF &to, bool keepRatio) {
    QJsonObject out = m;
    const QString t = type(m);
    if (t == "line" || t == "arrow") {
        out[index == 0 ? "x1" : "x2"] = to.x();
        out[index == 0 ? "y1" : "y2"] = to.y();
        return out;
    }
    const QVector<QPointF> corners = handles(m);
    if (index < 0 || index >= corners.size()) return out;
    const QPointF fixed = corners[3 - index];  // the opposite corner stays put
    QRectF b = QRectF(fixed, to).normalized();

    const QRectF was = box(m);
    if (keepRatio && was.width() > 0 && was.height() > 0) {
        const double ratio = was.width() / was.height();
        const double w = std::max(b.width(), b.height() * ratio);
        const double h = w / ratio;
        const double sx = to.x() >= fixed.x() ? 1 : -1, sy = to.y() >= fixed.y() ? 1 : -1;
        b = QRectF(fixed, QPointF(fixed.x() + sx * w, fixed.y() + sy * h)).normalized();
    }
    const double least = 2;  // points; never so small it can't be grabbed again
    out["x"] = b.x();
    out["y"] = b.y();
    out["w"] = std::max(b.width(), least);
    out["h"] = std::max(b.height(), least);
    return out;
}

QJsonObject moved(const QJsonObject &m, const QPointF &by) {
    QJsonObject out = m;
    auto shift = [&](const char *kx, const char *ky) {
        if (out.contains(kx)) out[kx] = out[kx].toDouble() + by.x();
        if (out.contains(ky)) out[ky] = out[ky].toDouble() + by.y();
    };
    const QString t = type(m);
    if (t == "ink") {
        QJsonArray points;
        for (const QJsonValue &pt : m["points"].toArray())
            points.append(QJsonArray{pt[0].toDouble() + by.x(), pt[1].toDouble() + by.y()});
        out["points"] = points;
    } else if (t == "line" || t == "arrow") {
        shift("x1", "y1");
        shift("x2", "y2");
    } else {
        // edited text moves its new words; the cover stays over the old ones
        shift("x", "y");
    }
    return out;
}

}  // namespace marks
