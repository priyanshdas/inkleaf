// SPDX-License-Identifier: GPL-3.0-or-later
// InkLeaf's look, taken from 3.x's styles.css: a deep leaf-green frame (the
// title bar and tool rail) around a calm, neutral workspace, so the white
// page is always the brightest thing on screen. Green means "active".
//
// Colours live here once; the stylesheet and the icons are made from them,
// and remade when the theme changes.

#pragma once

#include <QColor>
#include <QIcon>
#include <QObject>
#include <QString>

class QAbstractButton;

struct Palette {
    // the frame
    QColor frame, frameHi, frameLine, frameInk, frameInk2, frameActive, leaf;
    // the workspace
    QColor desk, panel, panel2, panel3, line, lineStrong, ink, ink2, ink3;
    QColor accent, accentSoft, accentInk, danger, dangerSoft, gold, goldSoft, goldInk;
    bool dark = false;
};

class Theme : public QObject {
    Q_OBJECT

public:
    enum class Choice { System, Light, Dark };

    // How an icon is coloured, after where it sits.
    enum class Tint {
        Panel,        // on the light panels: grey, darker on hover, green when on
        Frame,        // on the green frame: pale, white on hover, leaf green when on
        Accent,       // always green (the ribbon's big buttons)
        Muted,        // the faintest grey
        Leaf,         // the bright leaf green
        OnAccent,     // on a green button
    };

    static Theme &instance();
    static const Palette &colors() { return instance().palette; }

    Choice choice() const { return chosen; }
    void choose(Choice choice);
    bool isDark() const { return palette.dark; }

    // A Lucide icon, coloured for where it goes.
    static QIcon icon(const QString &name, Tint tint = Tint::Panel);
    // Gives a button an icon that follows theme changes.
    static void setIcon(QAbstractButton *button, const QString &name, Tint tint = Tint::Panel);

    // The whole window's stylesheet.
    QString styleSheet() const;

signals:
    void changed();

private:
    Theme();
    void apply();
    QIcon makeIcon(const QString &name, Tint tint) const;

    Choice chosen = Choice::System;
    Palette palette;
};
