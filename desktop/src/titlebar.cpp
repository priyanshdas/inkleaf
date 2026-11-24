// SPDX-License-Identifier: GPL-3.0-or-later

#include "titlebar.h"

#include <QHBoxLayout>
#include <QHelpEvent>
#include <QMouseEvent>
#include <QPainter>
#include <QPainterPath>
#include <QPushButton>
#include <QSvgRenderer>
#include <QToolButton>
#include <QToolTip>

#include "theme.h"

namespace {

const int TITLE_HEIGHT = 40;
const int TAB_HEIGHT = 33;
const int TAB_WIDTH = 210;
const int TAB_MIN = 96;
const int TAB_GAP = 2;
const int CORNER = 9;  // the curve where an open tab meets the toolbar

// InkLeaf's leaf, drawn in the theme's colours.
QIcon brandMark() {
    const Palette &p = Theme::colors();
    const QByteArray svg = QString(R"(<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<path fill="%1" d="M32 4C18 16 12 28 12 38a20 20 0 0 0 40 0C52 28 46 16 32 4Z"/>
<path fill="none" stroke="%2" stroke-width="4" stroke-linecap="round" d="M32 18v30M32 48l-5 6M32 48l5 6"/>
<circle fill="%2" cx="32" cy="30" r="3"/></svg>)")
                               .arg(p.leaf.name(), p.frame.name())
                               .toUtf8();
    QSvgRenderer renderer(svg);
    QIcon icon;
    for (int scale : {1, 2}) {
        QPixmap pixmap(20 * scale, 20 * scale);
        pixmap.fill(Qt::transparent);
        QPainter painter(&pixmap);
        renderer.render(&painter);
        painter.end();
        pixmap.setDevicePixelRatio(scale);
        icon.addPixmap(pixmap);
    }
    return icon;
}

}  // namespace

// --- tabs -------------------------------------------------------------------------------------

DocTabs::DocTabs(QWidget *parent) : QWidget(parent) {
    setMouseTracking(true);
    setFixedHeight(TITLE_HEIGHT);
    setSizePolicy(QSizePolicy::Preferred, QSizePolicy::Fixed);
}

QSize DocTabs::sizeHint() const {
    return {int(tabs.size()) * (TAB_WIDTH + TAB_GAP) + CORNER * 2, TITLE_HEIGHT};
}

QSize DocTabs::minimumSizeHint() const { return {0, TITLE_HEIGHT}; }

void DocTabs::add(const QString &name, const QString &tip) {
    tabs.push_back({name, tip});
    updateGeometry();
    update();
}

void DocTabs::remove(int index) {
    if (index < 0 || index >= tabs.size()) return;
    tabs.remove(index);
    if (active >= tabs.size()) active = int(tabs.size()) - 1;
    hover = -1;
    updateGeometry();
    update();
}

void DocTabs::setCurrent(int index) {
    if (index == active) return;
    active = index;
    update();
    emit currentChanged(index);
}

void DocTabs::setName(int index, const QString &name, const QString &tip) {
    if (index < 0 || index >= tabs.size()) return;
    tabs[index].name = name;
    tabs[index].tip = tip;
    update();
}

void DocTabs::setDirty(int index, bool dirty) {
    if (index < 0 || index >= tabs.size() || tabs[index].dirty == dirty) return;
    tabs[index].dirty = dirty;
    update();
}

QRect DocTabs::tabRect(int index) const {
    // tabs shrink together when there isn't room, down to a minimum
    const int n = int(tabs.size());
    const int room = width() - CORNER * 2;
    const int w = n ? std::clamp((room - (n - 1) * TAB_GAP) / n, TAB_MIN, TAB_WIDTH) : TAB_WIDTH;
    return {CORNER + index * (w + TAB_GAP), TITLE_HEIGHT - TAB_HEIGHT, w, TAB_HEIGHT};
}

QRect DocTabs::closeRect(int index) const {
    const QRect r = tabRect(index);
    return {r.right() - 6 - 22 + 1, r.top() + (r.height() - 22) / 2, 22, 22};
}

int DocTabs::tabAt(const QPoint &p) const {
    for (int i = 0; i < tabs.size(); ++i)
        if (tabRect(i).contains(p)) return i;
    return -1;
}

void DocTabs::paintEvent(QPaintEvent *) {
    const Palette &c = Theme::colors();
    QPainter p(this);
    p.setRenderHint(QPainter::Antialiasing);

    for (int i = 0; i < tabs.size(); ++i) {
        const QRect r = tabRect(i);
        const bool isActive = i == active;
        const bool isHover = i == hover;

        if (isActive || isHover) {
            QPainterPath shape;
            shape.addRoundedRect(QRectF(r).adjusted(0, 0, 0, 10), CORNER, CORNER);
            p.save();
            p.setClipRect(r);
            p.fillPath(shape, isActive ? c.panel : c.frameHi);
            p.restore();
        }
        if (isActive) {
            // the inward curves at the foot, so the tab flows into the toolbar
            QPainterPath left;
            left.moveTo(r.left() - CORNER, r.bottom() + 1);
            left.arcTo(QRectF(r.left() - 2 * CORNER, r.bottom() + 1 - 2 * CORNER, 2 * CORNER, 2 * CORNER), 270, 90);
            left.lineTo(r.left(), r.bottom() + 1);
            left.closeSubpath();
            QPainterPath right;
            right.moveTo(r.right() + 1, r.bottom() + 1 - CORNER);
            right.arcTo(QRectF(r.right() + 1, r.bottom() + 1 - 2 * CORNER, 2 * CORNER, 2 * CORNER), 180, 90);
            right.lineTo(r.right() + 1, r.bottom() + 1);
            right.closeSubpath();
            p.fillPath(left, c.panel);
            p.fillPath(right, c.panel);
        }

        const QColor ink = isActive ? c.ink : isHover ? c.frameInk : c.frameInk2;
        int x = r.left() + 12;
        const QIcon fileIcon = Theme::icon("file-text", isActive ? Theme::Tint::Accent : Theme::Tint::Frame);
        fileIcon.paint(&p, QRect(x, r.top() + (r.height() - 15) / 2, 15, 15), Qt::AlignCenter,
                       isHover && !isActive ? QIcon::Active : QIcon::Normal);
        x += 15 + 7;

        const bool showClose = isActive || isHover;
        const QRect close = closeRect(i);
        QFont f = font();
        f.setWeight(QFont::Weight(520));
        p.setFont(f);
        p.setPen(ink);
        const QRect textRect(x, r.top(), close.left() - 4 - x, r.height());
        p.drawText(textRect, Qt::AlignVCenter | Qt::AlignLeft,
                   p.fontMetrics().elidedText(tabs[i].name, Qt::ElideRight, textRect.width()));

        if (tabs[i].dirty && !(isHover)) {
            // unsaved: a dot where the close button goes
            QColor dot = ink;
            dot.setAlphaF(0.7);
            p.setPen(Qt::NoPen);
            p.setBrush(dot);
            p.drawEllipse(QPointF(close.center()) + QPointF(0.5, 0.5), 3.5, 3.5);
        } else if (showClose) {
            if (isHover && hoverClose) {
                QColor wash = ink;
                wash.setAlphaF(0.14);
                p.setPen(Qt::NoPen);
                p.setBrush(wash);
                p.drawRoundedRect(close, 5, 5);
            }
            p.setOpacity(isHover && hoverClose ? 1.0 : 0.75);
            Theme::icon("x", isActive ? Theme::Tint::Panel : Theme::Tint::Frame)
                .paint(&p, close.adjusted(4, 4, -4, -4), Qt::AlignCenter, isActive ? QIcon::Active : QIcon::Active);
            p.setOpacity(1);
        }
    }
}

void DocTabs::mousePressEvent(QMouseEvent *e) {
    const int i = tabAt(e->position().toPoint());
    if (i < 0) return;
    if (e->button() == Qt::MiddleButton) {
        emit closeRequested(i);
        return;
    }
    if (e->button() != Qt::LeftButton) return;
    if (closeRect(i).contains(e->position().toPoint()) && (i == active || i == hover)) {
        pressedClose = i;
        return;
    }
    setCurrent(i);
}

void DocTabs::mouseReleaseEvent(QMouseEvent *e) {
    if (pressedClose >= 0 && closeRect(pressedClose).contains(e->position().toPoint())) emit closeRequested(pressedClose);
    pressedClose = -1;
}

void DocTabs::mouseMoveEvent(QMouseEvent *e) {
    const int i = tabAt(e->position().toPoint());
    const bool onClose = i >= 0 && closeRect(i).contains(e->position().toPoint());
    if (i != hover || onClose != hoverClose) {
        hover = i;
        hoverClose = onClose;
        update();
    }
}

void DocTabs::leaveEvent(QEvent *) {
    hover = -1;
    hoverClose = false;
    update();
}

bool DocTabs::event(QEvent *e) {
    if (e->type() == QEvent::ToolTip) {
        auto *help = static_cast<QHelpEvent *>(e);
        const int i = tabAt(help->pos());
        if (i >= 0) QToolTip::showText(help->globalPos(), tabs[i].tip, this, tabRect(i));
        else QToolTip::hideText();
        return true;
    }
    return QWidget::event(e);
}

// --- the bar ------------------------------------------------------------------------------------

TitleBar::TitleBar(QWidget *parent) : QWidget(parent) {
    setObjectName("titlebar");
    setAttribute(Qt::WA_StyledBackground);
    setFixedHeight(TITLE_HEIGHT);

    brandButton = new QPushButton("InkLeaf PDF", this);
    brandButton->setObjectName("brand");
    brandButton->setFixedHeight(30);
    brandButton->setIconSize({20, 20});
    brandButton->setCursor(Qt::PointingHandCursor);
    brandButton->setToolTip("Menu");
    brandButton->setLayoutDirection(Qt::LeftToRight);
    auto setMark = [this] { brandButton->setIcon(brandMark()); };
    setMark();
    connect(&Theme::instance(), &Theme::changed, this, setMark);

    docTabs = new DocTabs(this);

    add = new QToolButton(this);
    add->setObjectName("tabAdd");
    add->setFixedSize(28, 28);
    add->setIconSize({17, 17});
    add->setAutoRaise(true);
    add->setCursor(Qt::PointingHandCursor);
    Theme::setIcon(add, "plus", Theme::Tint::Frame);

    coffeeChip = new QToolButton(this);
    coffeeChip->setObjectName("coffee");
    coffeeChip->setText("Buy me a coffee");
    coffeeChip->setToolButtonStyle(Qt::ToolButtonTextBesideIcon);
    coffeeChip->setFixedHeight(28);
    coffeeChip->setIconSize({16, 16});
    coffeeChip->setAutoRaise(true);
    coffeeChip->setCursor(Qt::PointingHandCursor);
    Theme::setIcon(coffeeChip, "coffee", Theme::Tint::Frame);

    auto *row = new QHBoxLayout(this);
    row->setContentsMargins(8, 0, 8, 0);
    row->setSpacing(2);
    row->addWidget(brandButton, 0, Qt::AlignVCenter);
    row->addSpacing(8 - CORNER);
    row->addWidget(docTabs, 1);
    row->addWidget(add, 0, Qt::AlignVCenter);
    row->addStretch(0);
    row->addWidget(coffeeChip, 0, Qt::AlignVCenter);

    // the tabs take what they need and no more, so + sits right after them
    docTabs->setSizePolicy(QSizePolicy::Maximum, QSizePolicy::Fixed);
    row->setStretch(row->indexOf(docTabs), 0);
    row->insertStretch(row->indexOf(add) + 1, 1);
}
