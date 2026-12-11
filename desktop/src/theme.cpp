// SPDX-License-Identifier: GPL-3.0-or-later

#include "theme.h"

#include <QAbstractButton>
#include <QApplication>
#include <QFile>
#include <QGuiApplication>
#include <QHash>
#include <QPainter>
#include <QPixmap>
#include <QSettings>
#include <QStyleHints>
#include <QSvgRenderer>
#include <QWidget>

namespace {

Palette light() {
    Palette p;
    p.frame = QColor("#123b2f");
    p.frameHi = QColor("#1a4a3b");
    p.frameLine = QColor(255, 255, 255, 20);
    p.frameInk = QColor("#e6f1ec");
    p.frameInk2 = QColor("#a3c3b6");
    p.frameActive = QColor(255, 255, 255, 33);
    p.leaf = QColor("#93e6c1");
    p.desk = QColor("#e4e8e5");
    p.panel = QColor("#fbfcfb");
    p.panel2 = QColor("#f0f3f1");
    p.panel3 = QColor("#e7ece9");
    p.line = QColor("#dbe1dd");
    p.lineStrong = QColor("#c2cbc5");
    p.ink = QColor("#14201b");
    p.ink2 = QColor("#4a5852");
    p.ink3 = QColor("#7c8983");
    p.accent = QColor("#2b7356");
    p.accentSoft = QColor("#dbeee5");
    p.accentInk = QColor("#ffffff");
    p.danger = QColor("#c4314b");
    p.dangerSoft = QColor("#fbe3e7");
    p.gold = QColor("#b9850f");
    p.goldSoft = QColor("#fbf0d4");
    p.goldInk = QColor("#6f4f05");
    return p;
}

Palette dark() {
    Palette p;
    p.frame = QColor("#0d241d");
    p.frameHi = QColor("#163429");
    p.frameLine = QColor(255, 255, 255, 15);
    p.frameInk = QColor("#dcebe4");
    p.frameInk2 = QColor("#8fae9f");
    p.frameActive = QColor(255, 255, 255, 26);
    p.leaf = QColor("#7fdcb2");
    p.desk = QColor("#111614");
    p.panel = QColor("#1a201d");
    p.panel2 = QColor("#222926");
    p.panel3 = QColor("#2a322e");
    p.line = QColor("#2a322e");
    p.lineStrong = QColor("#3a4540");
    p.ink = QColor("#e6ece9");
    p.ink2 = QColor("#aab6b0");
    p.ink3 = QColor("#7d8a84");
    p.accent = QColor("#5cc49a");
    p.accentSoft = QColor("#1d3a2f");
    p.accentInk = QColor("#082116");
    p.danger = QColor("#ff7a8f");
    p.dangerSoft = QColor("#3a1f26");
    p.gold = QColor("#e2b23d");
    p.goldSoft = QColor("#352b14");
    p.goldInk = QColor("#f2d27e");
    p.dark = true;
    return p;
}

// #rrggbb, or rgba() when it's see-through
QString css(const QColor &c) {
    if (c.alpha() == 255) return c.name();
    return QString("rgba(%1, %2, %3, %4)").arg(c.red()).arg(c.green()).arg(c.blue()).arg(c.alpha());
}

QColor faded(QColor c, double alpha) {
    c.setAlphaF(alpha);
    return c;
}

const QString TINT_PROPERTY = QStringLiteral("inkleafIcon");

}  // namespace

Theme &Theme::instance() {
    static Theme *one = new Theme;
    return *one;
}

Theme::Theme() {
    const QString saved = QSettings().value("theme", "system").toString();
    chosen = saved == "light" ? Choice::Light : saved == "dark" ? Choice::Dark : Choice::System;
    connect(QGuiApplication::styleHints(), &QStyleHints::colorSchemeChanged, this, [this] {
        if (chosen == Choice::System) apply();
    });
    apply();
}

void Theme::choose(Choice choice) {
    chosen = choice;
    QSettings().setValue("theme", choice == Choice::Light ? "light" : choice == Choice::Dark ? "dark" : "system");
    apply();
}

void Theme::apply() {
    bool useDark = chosen == Choice::Dark;
    if (chosen == Choice::System) useDark = QGuiApplication::styleHints()->colorScheme() == Qt::ColorScheme::Dark;
    const bool first = palette.frame == QColor();
    if (!first && useDark == palette.dark) return;
    palette = useDark ? dark() : light();
    if (first) return;  // the window isn't there yet; it asks for the stylesheet itself

    qApp->setStyleSheet(styleSheet());
    // icons follow: every button that got its icon from setIcon gets it again
    for (QWidget *w : QApplication::allWidgets()) {
        auto *button = qobject_cast<QAbstractButton *>(w);
        if (!button) continue;
        const QVariant mark = button->property(TINT_PROPERTY.toUtf8());
        if (!mark.isValid()) continue;
        const QStringList parts = mark.toString().split('|');
        button->setIcon(icon(parts[0], Tint(parts[1].toInt())));
    }
    emit changed();
}

QIcon Theme::icon(const QString &name, Tint tint) {
    static QHash<QString, QIcon> cache;
    static bool darkCache = false;
    if (darkCache != instance().palette.dark) {
        cache.clear();
        darkCache = instance().palette.dark;
    }
    const QString key = name + '|' + QString::number(int(tint));
    auto it = cache.find(key);
    if (it == cache.end()) it = cache.insert(key, instance().makeIcon(name, tint));
    return *it;
}

void Theme::setIcon(QAbstractButton *button, const QString &name, Tint tint) {
    button->setProperty(TINT_PROPERTY.toUtf8(), name + '|' + QString::number(int(tint)));
    button->setIcon(icon(name, tint));
}

QIcon Theme::makeIcon(const QString &name, Tint tint) const {
    QFile file(":/assets/icons/" + name + ".svg");
    if (!file.open(QIODevice::ReadOnly)) {
        qWarning("No icon called %s", qPrintable(name));
        return {};
    }
    const QByteArray svg = file.readAll().replace("stroke-width=\"2\"", "stroke-width=\"1.75\"");

    const Palette &p = palette;
    QColor normal, hover, on;
    switch (tint) {
    case Tint::Panel: normal = p.ink2; hover = p.ink; on = p.accent; break;
    case Tint::Frame: normal = p.frameInk2; hover = p.frameInk; on = p.leaf; break;
    case Tint::Accent: normal = hover = on = p.accent; break;
    case Tint::Muted: normal = p.ink3; hover = p.ink2; on = p.accent; break;
    case Tint::Leaf: normal = hover = on = p.leaf; break;
    case Tint::OnAccent: normal = hover = on = p.accentInk; break;
    }

    // drawn crisp at the sizes buttons use, at 1x and 2x for sharp screens
    QIcon icon;
    auto add = [&](const QColor &colour, QIcon::Mode mode, QIcon::State state) {
        QByteArray tinted = svg;
        tinted.replace("currentColor", colour.name(QColor::HexRgb).toUtf8());
        QSvgRenderer renderer(tinted);
        for (int size : {12, 14, 15, 16, 17, 18, 20, 24, 30}) {
            for (int scale : {1, 2}) {
                QPixmap pixmap(size * scale, size * scale);
                pixmap.fill(Qt::transparent);
                QPainter painter(&pixmap);
                painter.setOpacity(colour.alphaF());
                renderer.render(&painter);
                painter.end();
                pixmap.setDevicePixelRatio(scale);
                icon.addPixmap(pixmap, mode, state);
            }
        }
    };
    add(normal, QIcon::Normal, QIcon::Off);
    add(hover, QIcon::Active, QIcon::Off);
    add(on, QIcon::Normal, QIcon::On);
    add(on, QIcon::Active, QIcon::On);
    add(on, QIcon::Selected, QIcon::On);
    add(faded(normal, 0.38), QIcon::Disabled, QIcon::Off);
    add(faded(normal, 0.38), QIcon::Disabled, QIcon::On);
    return icon;
}

QString Theme::styleSheet() const {
    const Palette &p = palette;
    QString s = R"(
* { font-family: "Instrument Sans", "Instrument Sans Ext", "Segoe UI", sans-serif; font-size: 13px; }
QMainWindow, #workspace { background: @desk; }
QToolTip { background: @panel; color: @ink; border: 1px solid @line; padding: 5px 8px; border-radius: 6px; }

/* --- title bar ------------------------------------------------------------ */
#titlebar { background: @frame; }
#brand { background: transparent; color: @frameInk; border: 0; border-radius: 6px; padding: 0 8px 0 6px;
         font-size: 13.5px; font-weight: 650; }
#brand:hover, #brand:pressed, #brand[open="true"] { background: @frameHi; }
#tabAdd { background: transparent; border: 0; border-radius: 6px; }
#tabAdd:hover { background: @frameHi; }
#coffee { background: transparent; color: @frameInk2; border: 0; border-radius: 6px; padding: 0 9px; font-weight: 560; }
#coffee:hover { background: @frameHi; color: @frameInk; }

/* --- command bar ---------------------------------------------------------------- */
#commandbar { background: @panel; border-bottom: 1px solid @line; }
QToolButton[cmd="true"] { background: transparent; border: 0; border-radius: 6px; color: @ink2;
                          min-width: 32px; min-height: 32px; padding: 0 7px; }
QToolButton[cmd="true"]:hover { background: @panel2; color: @ink; }
QToolButton[cmd="true"]:checked { color: @accent; }
QToolButton[cmd="true"][labelled="true"] { padding: 0 10px; font-weight: 560; }
QToolButton[cmd="true"]::menu-indicator { image: none; width: 0; }
QToolButton[small="true"] { min-width: 26px; min-height: 26px; padding: 0 4px; }
#cmdSep { background: @line; }
#pageInput { background: @panel; border: 1px solid @line; border-radius: 6px; color: @ink; font-weight: 560;
             min-height: 26px; max-height: 26px; }
#pageInput:focus { border-color: @accent; }
#pageCount { color: @ink3; }
#zoomLabel { background: @panel; border: 1px solid @line; border-radius: 6px; color: @ink; font-weight: 560;
             min-height: 26px; min-width: 58px; padding: 0 4px; }
#zoomLabel:hover { border-color: @lineStrong; }
#zoomLabel::menu-indicator { image: none; width: 0; }

/* --- tool rail ------------------------------------------------------------------------ */
#rail { background: @frame; border-top: 1px solid @frameLine; }
#rail QToolButton { background: transparent; border: 0; border-radius: 8px; color: @frameInk2;
                    font-size: 10.5px; font-weight: 560; padding: 4px 0 3px; }
#rail QToolButton:hover { background: @frameHi; color: @frameInk; }
#rail QToolButton:checked { background: @frameActive; color: #ffffff; }
#rail QToolButton:disabled { color: @frameInk2faded; }
#railSep { background: @frameLine; }

/* --- ribbon -------------------------------------------------------------------------------- */
#ribbon { background: @panel; border-bottom: 1px solid @line; }
#ribbonTabs QPushButton { background: transparent; border: 0; border-top-left-radius: 6px; border-top-right-radius: 6px;
                          color: @ink2; font-weight: 560; padding: 0 12px; min-height: 32px; max-height: 32px; }
#ribbonTabs QPushButton:hover { background: @panel2; color: @ink; }
#ribbonTabs QPushButton:checked { color: @accent; border-bottom: 3px solid @accent; padding-top: 3px; }
#ribbonPanel { border-top: 1px solid @line; background: @panel; }
#ribbonGroupLabel { color: @ink3; font-size: 11px; }
#ribbonGroupLine { background: @line; }
QToolButton[rb="large"], QToolButton[rb="small"] { background: transparent; border: 0; border-radius: 6px; color: @ink; font-size: 12px; }
QToolButton[rb="large"] { padding: 6px 6px 4px; min-width: 56px; max-width: 84px; min-height: 70px; max-height: 70px; }
QToolButton[rb="small"] { padding: 0 8px 0 6px; min-height: 23px; max-height: 23px; }
QToolButton[rb="large"]:hover, QToolButton[rb="small"]:hover { background: @panel2; }
QToolButton[rb="large"]:checked, QToolButton[rb="small"]:checked { background: @accentSoft; color: @accent; }
QToolButton[rb="large"]:disabled, QToolButton[rb="small"]:disabled, QToolButton[cmd="true"]:disabled { color: @ink3faded; }
QToolButton[rb="large"]::menu-indicator, QToolButton[rb="small"]::menu-indicator { image: none; width: 0; }
#ribbonFold { background: transparent; border: 0; border-radius: 6px; }
#ribbonFold:hover { background: @panel2; }

/* --- status bar (with the ribbon) -------------------------------------------------------------- */
#statusbar { background: @panel; border-top: 1px solid @line; }
#statusbar QToolButton[cmd="true"] { min-height: 28px; min-width: 28px; }
#statusbar #pageInput { min-height: 22px; max-height: 22px; }

/* --- sidebar ---------------------------------------------------------------------------------- */
#sidebar { background: @panel; border-right: 1px solid @line; }
#panelHead { border-bottom: 1px solid @line; }
QToolButton[sideTab="true"] { background: transparent; border: 0; border-radius: 6px; color: @ink2;
                              min-height: 28px; padding: 0 9px 0 6px; font-size: 11.5px; font-weight: 600; }
QToolButton[sideTab="true"]:hover { background: @panel2; }
QToolButton[sideTab="true"]:checked { background: @panel2; color: @ink; }
#inspector { background: @panel; border-left: 1px solid @line; }
#inspectorTitle { font-weight: 650; color: @ink; }
#inspectorHint { color: @ink3; }
#inspectorLabel { color: @ink2; font-size: 11.5px; font-weight: 600; padding-top: 4px; }
QToolButton[pick="true"] { background: transparent; border: 1px solid transparent; border-radius: 6px; color: @ink; font-weight: 560; }
QToolButton[pick="true"]:hover { background: @panel2; }
QToolButton[pick="true"]:checked { background: @accentSoft; border-color: @accent; }
QComboBox, QSpinBox { background: @panel; border: 1px solid @lineStrong; border-radius: 6px; padding: 3px 6px; color: @ink; min-height: 22px; }
QComboBox:focus, QSpinBox:focus { border-color: @accent; }
QComboBox QAbstractItemView { background: @panel; color: @ink; border: 1px solid @line; selection-background-color: @panel2; selection-color: @ink; }
QSlider::groove:horizontal { height: 4px; background: @line; border-radius: 2px; }
QSlider::sub-page:horizontal { background: @accent; border-radius: 2px; }
QSlider::handle:horizontal { background: @panel; border: 2px solid @accent; width: 12px; height: 12px; margin: -6px 0; border-radius: 8px; }

/* --- scroll bars --------------------------------------------------------------------------------- */
QScrollBar:vertical { background: transparent; width: 10px; margin: 0; }
QScrollBar:horizontal { background: transparent; height: 10px; margin: 0; }
QScrollBar::handle { background: @lineStrong; border: 3px solid transparent; border-radius: 5px; }
QScrollBar::handle:vertical { min-height: 32px; }
QScrollBar::handle:horizontal { min-width: 32px; }
QScrollBar::handle:hover { background: @ink3; }
QScrollBar::add-line, QScrollBar::sub-line, QScrollBar::add-page, QScrollBar::sub-page { background: none; border: 0; width: 0; height: 0; }

/* --- menus ---------------------------------------------------------------------------------------------- */
QMenu { background: @panel; border: 1px solid @line; border-radius: 8px; padding: 5px; color: @ink; }
QMenu::item { padding: 7px 26px 7px 10px; border-radius: 6px; }
QMenu::item:selected { background: @panel2; }
QMenu::item:disabled { color: @ink3; }
QMenu::icon { padding-left: 8px; }
QMenu::separator { height: 1px; background: @line; margin: 5px 6px; }
QMenu::right-arrow { width: 12px; height: 12px; }

/* --- welcome ---------------------------------------------------------------------------------------------- */
#welcome, #welcomeBody { background: @desk; }
#welcomeTitle { font-size: 30px; font-weight: 650; color: @ink; }
#welcomeLead { font-size: 14.5px; color: @ink2; }
QPushButton[start="true"] { background: @panel; border: 1px solid @line; border-radius: 12px; text-align: left; }
QPushButton[start="true"]:hover { border-color: @lineStrong; }
QPushButton[start="primary"] { background: @frame; border: 1px solid @frame; border-radius: 12px; text-align: left; }
#startTitle { font-size: 14px; font-weight: 620; color: @ink; }
#startSub { font-size: 12px; color: @ink3; }
QPushButton[start="primary"] #startTitle { color: @frameInk; }
QPushButton[start="primary"] #startSub { color: @frameInk2; }
#startIcon { background: @panel2; border-radius: 10px; }
QPushButton[start="primary"] #startIcon { background: @frameActive; }
#recentHead { font-size: 15px; font-weight: 650; color: @ink; }
QPushButton[recent="true"] { background: @panel; border: 1px solid @line; border-radius: 12px; }
QPushButton[recent="true"]:hover { border-color: @lineStrong; }
#recentThumb { background: @panel2; border-top-left-radius: 12px; border-top-right-radius: 12px; }
#recentMeta { border-top: 1px solid @line; }
#recentName { font-weight: 620; color: @ink; }
#recentSub { font-size: 12px; color: @ink3; }
#recentEmpty { color: @ink3; }
#homeFoot { color: @ink3; }
#coffeeLink { background: transparent; border: 0; color: @accent; font-weight: 560; }
#coffeeLink:hover { text-decoration: underline; }

#findBar { background: @panel; border-radius: 8px; }
#findIcon { background: transparent; border: 0; }
#findInput { background: transparent; border: 0; padding: 0; font-size: 14px; min-height: 28px; }
#findCount { color: @ink3; font-size: 12.5px; }
#findSep { background: @line; }
QToolButton[findBtn="true"] { background: transparent; border: 0; border-radius: 6px; }
QToolButton[findBtn="true"]:hover { background: @panel2; }
QToolButton[findBtn="true"]:checked { background: @accentSoft; }

QLineEdit { background: @panel; border: 1px solid @lineStrong; border-radius: 6px; padding: 5px 8px; color: @ink;
            selection-background-color: @accent; selection-color: @accentInk; }
QLineEdit:focus { border-color: @accent; }
QPushButton[btn="true"] { background: @panel; border: 1px solid @lineStrong; border-radius: 6px; color: @ink;
                          font-weight: 580; min-height: 32px; padding: 0 14px; }
QPushButton[btn="true"]:hover { background: @panel2; }
QPushButton[btn="primary"] { background: @accent; border: 1px solid @accent; border-radius: 6px; color: @accentInk;
                             font-weight: 580; min-height: 32px; padding: 0 14px; }
QLabel { color: @ink; }
QDialog { background: @panel; }
QMessageBox { background: @panel; }
)";
    const QList<QPair<QString, QColor>> colours = {
        {"@ink3faded", faded(p.ink, 0.38)}, {"@frameInk2faded", faded(p.frameInk2, 0.45)},
        {"@frameActive", p.frameActive}, {"@frameLine", p.frameLine}, {"@frameInk2", p.frameInk2},
        {"@frameInk", p.frameInk}, {"@frameHi", p.frameHi}, {"@frame", p.frame}, {"@leaf", p.leaf},
        {"@desk", p.desk}, {"@panel3", p.panel3}, {"@panel2", p.panel2}, {"@panel", p.panel},
        {"@lineStrong", p.lineStrong}, {"@line", p.line}, {"@ink3", p.ink3}, {"@ink2", p.ink2}, {"@ink", p.ink},
        {"@accentSoft", p.accentSoft}, {"@accentInk", p.accentInk}, {"@accent", p.accent},
        {"@dangerSoft", p.dangerSoft}, {"@danger", p.danger},
    };
    // longest names first, so @frameHi isn't read as @frame + "Hi"
    for (const auto &[name, colour] : colours) s.replace(name, css(colour));
    return s;
}
