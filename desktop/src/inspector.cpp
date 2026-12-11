// SPDX-License-Identifier: GPL-3.0-or-later

#include "inspector.h"

#include <QButtonGroup>
#include <QColorDialog>
#include <QComboBox>
#include <QHBoxLayout>
#include <QLabel>
#include <QPainter>
#include <QPushButton>
#include <QSlider>
#include <QSpinBox>
#include <QToolButton>
#include <QVBoxLayout>

#include "commands.h"
#include "styles.h"
#include "theme.h"

namespace {

// 3.x's words for each tool and kind of mark
struct Words {
    const char *title;
    const char *hint;
};

const QHash<QString, Words> &toolWords() {
    static const QHash<QString, Words> words = {
        {"select", {"Select", "Click a mark to select it. Double-click text to edit it."}},
        {"hand", {"Pan", "Drag to move around. You can also hold Space with any tool."}},
        {"text", {"Add text", "Click anywhere on a page to start typing."}},
        {"pen", {"Draw", "Draw freehand on the page."}},
        {"highlight", {"Highlight", "Drag across text to highlight it."}},
        {"rect", {"Shapes", "Drag to draw. Hold Shift for a perfect square or circle."}},
        {"ellipse", {"Shapes", "Drag to draw. Hold Shift for a perfect square or circle."}},
        {"line", {"Shapes", "Drag to draw. Hold Shift to snap to 45°."}},
        {"arrow", {"Shapes", "Drag to draw. Hold Shift to snap to 45°."}},
        {"whiteout", {"White-out", "Covers what’s underneath. To remove text from the file for good, use Redact."}},
        {"redact", {"Redact", "Drag over sensitive text. It’s permanently removed from the file when you save."}},
        {"eraser", {"Erase", "Click or drag across marks to remove them."}},
    };
    return words;
}

const QHash<QString, QString> &markNames() {
    static const QHash<QString, QString> names = {
        {"ink", "Drawing"}, {"line", "Line"}, {"arrow", "Arrow"}, {"rect", "Rectangle"}, {"ellipse", "Ellipse"},
        {"highlight", "Highlight"}, {"whiteout", "White-out"}, {"redact", "Redaction"}, {"text", "Text"},
        {"replace", "Edited text"}, {"image", "Image"}, {"note", "Comment"}, {"stamp", "Stamp"}, {"field", "Form field"},
    };
    return names;
}

// A round colour swatch.
QIcon swatch(const QString &colour) {
    QIcon icon;
    for (int scale : {1, 2}) {
        QPixmap pixmap(20 * scale, 20 * scale);
        pixmap.fill(Qt::transparent);
        QPainter p(&pixmap);
        p.setRenderHint(QPainter::Antialiasing);
        p.scale(scale, scale);
        p.setPen(QPen(QColor(0, 0, 0, 50), 1));
        p.setBrush(QColor(colour));
        p.drawEllipse(QRectF(2.5, 2.5, 15, 15));
        p.end();
        pixmap.setDevicePixelRatio(scale);
        icon.addPixmap(pixmap);
    }
    return icon;
}

QLabel *heading(const QString &text, QWidget *parent) {
    auto *l = new QLabel(text, parent);
    l->setObjectName("inspectorLabel");
    return l;
}

QToolButton *pickButton(QWidget *parent) {
    auto *b = new QToolButton(parent);
    b->setProperty("pick", true);
    b->setCheckable(true);
    b->setAutoRaise(true);
    b->setCursor(Qt::PointingHandCursor);
    b->setFixedSize(28, 28);
    b->setIconSize({20, 20});
    return b;
}

}  // namespace

Inspector::Inspector(Commands &app, QWidget *parent) : QWidget(parent), commands(app) {
    setObjectName("inspector");
    setAttribute(Qt::WA_StyledBackground);
    setFixedWidth(264);

    auto *column = new QVBoxLayout(this);
    column->setContentsMargins(16, 16, 16, 16);
    column->setSpacing(6);
    title = new QLabel(this);
    title->setObjectName("inspectorTitle");
    hint = new QLabel(this);
    hint->setObjectName("inspectorHint");
    hint->setWordWrap(true);
    body = new QWidget(this);
    bodyLayout = new QVBoxLayout(body);
    bodyLayout->setContentsMargins(0, 10, 0, 0);
    bodyLayout->setSpacing(8);
    column->addWidget(title);
    column->addWidget(hint);
    column->addWidget(body);
    column->addStretch(1);

    connect(&Theme::instance(), &Theme::changed, this, &Inspector::rebuild);
    rebuild();
}

void Inspector::showTool(const QString &t) {
    tool = t;
    mark = {};
    rebuild();
}

void Inspector::showMark(const QJsonObject &m) {
    mark = m;
    rebuild();
}

QJsonObject Inspector::values() const {
    // the selected mark's own settings, or the tool's
    const QJsonObject defaults = Styles::instance().group(group);
    if (mark.isEmpty()) return defaults;
    QJsonObject out = defaults;
    for (auto it = defaults.begin(); it != defaults.end(); ++it)
        if (mark.contains(it.key())) out[it.key()] = mark[it.key()];
    return out;
}

void Inspector::set(const QString &key, const QJsonValue &value) {
    Styles::instance().set(group, key, value);
    if (!mark.isEmpty()) {
        mark[key] = value;
        emit restyle(QJsonObject{{key, value}});
    }
}

void Inspector::rebuild() {
    // the old controls go, the right ones come
    while (QLayoutItem *item = bodyLayout->takeAt(0)) {
        if (QWidget *w = item->widget()) w->deleteLater();
        if (QLayout *l = item->layout()) {
            while (QLayoutItem *inner = l->takeAt(0)) {
                if (inner->widget()) inner->widget()->deleteLater();
                delete inner;
            }
        }
        delete item;
    }

    const QString kind = mark.isEmpty() ? tool : mark["type"].toString();
    group = Styles::groupFor(kind);
    if (!mark.isEmpty()) {
        title->setText(markNames().value(kind, "Mark"));
        hint->setText(kind == "text" ? "Double-click to change the words. Delete removes it."
                                     : "Drag to move it; the arrow keys nudge it. Delete removes it.");
    } else {
        const Words w = toolWords().value(tool, {"", ""});
        title->setText(QString::fromUtf8(w.title));
        hint->setText(QString::fromUtf8(w.hint));
    }

    if (mark.isEmpty() && (tool == "rect" || tool == "ellipse" || tool == "line" || tool == "arrow")) addShapes();
    if (group == "pen") {
        addColours("Colour", "color", Styles::inkColours, false);
        addWidths("width");
        addOpacity();
    } else if (group == "highlight") {
        addColours("Colour", "color", Styles::highlightColours, false);
    } else if (group == "shape") {
        addColours("Outline", "color", Styles::inkColours, false);
        addWidths("width");
        addColours("Fill", "fill", Styles::inkColours, true);
    } else if (group == "line") {
        addColours("Colour", "color", Styles::inkColours, false);
        addWidths("width");
    } else if (group == "text") {
        addText();
    }

    if (!mark.isEmpty()) {
        auto *remove = new QPushButton("Delete", body);
        remove->setProperty("btn", true);
        remove->setCursor(Qt::PointingHandCursor);
        Theme::setIcon(remove, "trash-2");
        connect(remove, &QPushButton::clicked, this, &Inspector::deleteMark);
        bodyLayout->addSpacing(6);
        bodyLayout->addWidget(remove, 0, Qt::AlignLeft);
    }
}

void Inspector::addColours(const QString &label, const QString &key, const QStringList &colours, bool none) {
    bodyLayout->addWidget(heading(label, body));
    auto *row = new QHBoxLayout;
    row->setSpacing(2);
    auto *swatches = new QButtonGroup(body);
    const QJsonValue now = values()[key];
    auto add = [&](QToolButton *b) {
        swatches->addButton(b);
        row->addWidget(b);
    };
    if (none) {
        QToolButton *b = pickButton(body);
        Theme::setIcon(b, "x", Theme::Tint::Muted);
        b->setToolTip("None");
        b->setChecked(now.isNull() || now.isUndefined());
        connect(b, &QToolButton::clicked, this, [this, key] { set(key, QJsonValue::Null); });
        add(b);
    }
    bool matched = false;
    for (const QString &c : colours) {
        QToolButton *b = pickButton(body);
        b->setIcon(swatch(c));
        b->setToolTip(c);
        const bool on = now.toString().compare(c, Qt::CaseInsensitive) == 0;
        matched = matched || on;
        b->setChecked(on);
        connect(b, &QToolButton::clicked, this, [this, key, c] { set(key, c); });
        add(b);
    }
    // any other colour
    QToolButton *more = pickButton(body);
    more->setCheckable(false);
    more->setToolTip("Another colour…");
    if (!matched && now.isString()) more->setIcon(swatch(now.toString()));
    else Theme::setIcon(more, "plus", Theme::Tint::Muted);
    connect(more, &QToolButton::clicked, this, [this, key, now] {
        const QColor picked = QColorDialog::getColor(QColor(now.toString("#000000")), this, "Choose a colour");
        if (picked.isValid()) {
            set(key, picked.name());
            rebuild();
        }
    });
    row->addWidget(more);
    row->addStretch(1);
    // eight swatches and the extras don't fit one row in the panel: wrap after six
    auto *box = new QWidget(body);
    auto *grid = new QVBoxLayout(box);
    grid->setContentsMargins(0, 0, 0, 0);
    grid->setSpacing(2);
    auto *first = new QHBoxLayout;
    auto *second = new QHBoxLayout;
    first->setSpacing(2);
    second->setSpacing(2);
    int n = 0;
    while (QLayoutItem *item = row->takeAt(0)) {
        if (item->widget()) (n++ < 7 ? first : second)->addWidget(item->widget());
        delete item;
    }
    delete row;
    first->addStretch(1);
    second->addStretch(1);
    grid->addLayout(first);
    if (second->count() > 1) grid->addLayout(second);
    bodyLayout->addWidget(box);
}

void Inspector::addWidths(const QString &key) {
    bodyLayout->addWidget(heading("Thickness", body));
    auto *box = new QWidget(body);
    auto *row = new QHBoxLayout(box);
    row->setContentsMargins(0, 0, 0, 0);
    row->setSpacing(2);
    auto *buttons = new QButtonGroup(box);
    const double now = values()[key].toDouble();
    for (double w : Styles::widths) {
        auto *b = new QToolButton(box);
        b->setProperty("pick", true);
        b->setCheckable(true);
        b->setAutoRaise(true);
        b->setCursor(Qt::PointingHandCursor);
        b->setText(w < 1 ? "½" : QString::number(w));
        b->setToolTip(QString("%1 pt").arg(w));
        b->setFixedSize(34, 28);
        b->setChecked(std::abs(now - w) < 0.01);
        buttons->addButton(b);
        connect(b, &QToolButton::clicked, this, [this, key, w] { set(key, w); });
        row->addWidget(b);
    }
    row->addStretch(1);
    bodyLayout->addWidget(box);
}

void Inspector::addOpacity() {
    bodyLayout->addWidget(heading("Opacity", body));
    auto *slider = new QSlider(Qt::Horizontal, body);
    slider->setRange(10, 100);
    slider->setValue(int(std::round(values()["opacity"].toDouble(1) * 100)));
    // one change when let go, so it's one undo step
    connect(slider, &QSlider::sliderReleased, this, [this, slider] { set("opacity", slider->value() / 100.0); });
    connect(slider, &QSlider::valueChanged, this, [this, slider] {
        if (!slider->isSliderDown()) set("opacity", slider->value() / 100.0);
    });
    bodyLayout->addWidget(slider);
}

void Inspector::addShapes() {
    bodyLayout->addWidget(heading("Shape", body));
    auto *box = new QWidget(body);
    auto *row = new QHBoxLayout(box);
    row->setContentsMargins(0, 0, 0, 0);
    row->setSpacing(2);
    const QList<QPair<QString, QString>> shapes = {
        {"rect", "square"}, {"ellipse", "circle"}, {"line", "minus"}, {"arrow", "move-up-right"}};
    for (const auto &[name, icon] : shapes) {
        QToolButton *b = pickButton(box);
        Theme::setIcon(b, icon);
        b->setIconSize({18, 18});
        b->setToolTip(commands.info("tool:" + name).label);
        Commands::bind(b, commands["tool:" + name]);
        row->addWidget(b);
    }
    row->addStretch(1);
    bodyLayout->addWidget(box);
}

void Inspector::addText() {
    const QJsonObject v = values();

    bodyLayout->addWidget(heading("Font", body));
    auto *fontRow = new QHBoxLayout;
    auto *font = new QComboBox(body);
    font->addItem("Sans", "sans");
    font->addItem("Serif", "serif");
    font->addItem("Mono", "mono");
    font->setCurrentIndex(std::max(0, font->findData(v["font"].toString("sans"))));
    connect(font, &QComboBox::activated, this, [this, font] { set("font", font->currentData().toString()); });
    auto *size = new QSpinBox(body);
    size->setRange(4, 200);
    size->setSuffix(" pt");
    size->setValue(int(std::round(v["size"].toDouble(14))));
    connect(size, &QSpinBox::editingFinished, this, [this, size] { set("size", size->value()); });
    fontRow->addWidget(font, 1);
    fontRow->addWidget(size);
    bodyLayout->addLayout(fontRow);

    auto *styleBox = new QWidget(body);
    auto *styleRow = new QHBoxLayout(styleBox);
    styleRow->setContentsMargins(0, 0, 0, 0);
    styleRow->setSpacing(2);
    const QList<QPair<QString, QString>> toggles = {{"bold", "bold"}, {"italic", "italic"}, {"underline", "underline"}};
    for (const auto &[key, icon] : toggles) {
        QToolButton *b = pickButton(styleBox);
        Theme::setIcon(b, icon);
        b->setIconSize({16, 16});
        b->setToolTip(key == "bold" ? "Bold" : key == "italic" ? "Italic" : "Underline");
        b->setChecked(v[key].toBool());
        connect(b, &QToolButton::toggled, this, [this, key = key](bool on) { set(key, on); });
        styleRow->addWidget(b);
    }
    styleRow->addSpacing(8);
    auto *alignGroup = new QButtonGroup(styleBox);
    const QList<QPair<QString, QString>> aligns = {{"left", "align-left"}, {"center", "align-center"}, {"right", "align-right"}};
    for (const auto &[key, icon] : aligns) {
        QToolButton *b = pickButton(styleBox);
        Theme::setIcon(b, icon);
        b->setIconSize({16, 16});
        b->setToolTip(key == "left" ? "Align left" : key == "center" ? "Centre" : "Align right");
        b->setChecked(v["align"].toString("left") == key);
        alignGroup->addButton(b);
        connect(b, &QToolButton::clicked, this, [this, key = key] { set("align", key); });
        styleRow->addWidget(b);
    }
    styleRow->addStretch(1);
    bodyLayout->addWidget(styleBox);

    addColours("Colour", "color", Styles::inkColours, false);
}
