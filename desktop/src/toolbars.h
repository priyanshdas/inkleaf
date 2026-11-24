// SPDX-License-Identifier: GPL-3.0-or-later
// The classic layout's command bar and tool rail, the status bar that goes
// with the ribbon, and the page and zoom boxes that move between them.

#pragma once

#include <QToolButton>
#include <QWidget>

class Commands;
class QBoxLayout;
class QHBoxLayout;
class QLabel;
class QLineEdit;

// A flat button for a command, in the command bar's style.
QToolButton *commandButton(Commands &commands, const QString &name, QWidget *parent, bool withText = false);
// A thin upright line between groups of buttons.
QWidget *separator(QWidget *parent, const char *name = "cmdSep", int height = 22);

// "◀ [ 3 ] of 12 ▶"
class Pager : public QWidget {
    Q_OBJECT

public:
    Pager(Commands &commands, QWidget *parent = nullptr);
    void show(int page, int count);  // page counts from 1

signals:
    void goTo(int page);  // from 1

private:
    QLineEdit *input;
    QLabel *countLabel;
    int pages = 0;
};

// "− [ 100% ] +", the middle one opening a menu of zoom levels.
class ZoomBox : public QWidget {
    Q_OBJECT

public:
    ZoomBox(Commands &commands, QWidget *parent = nullptr);
    void show(double zoom);

signals:
    void chosen(double zoom);

private:
    QToolButton *label;
};

// Classic layout, under the title bar: file on the left, page and zoom in
// the middle, panels on the right.
class CommandBar : public QWidget {
    Q_OBJECT

public:
    CommandBar(Commands &commands, QWidget *parent = nullptr);
    // where the pager and zoom box go when this bar is showing
    QHBoxLayout *middle() const { return centre; }
    QToolButton *openButton() const { return open; }

private:
    QHBoxLayout *centre;
    QToolButton *open;
};

// Classic layout, down the left: the tools.
class Rail : public QWidget {
    Q_OBJECT

public:
    Rail(Commands &commands, QWidget *parent = nullptr);
};

// With the ribbon: the page, panels and zoom along the bottom.
class StatusBar : public QWidget {
    Q_OBJECT

public:
    StatusBar(Commands &commands, QWidget *parent = nullptr);
    QHBoxLayout *start() const { return startRow; }
    QHBoxLayout *end() const { return endRow; }

private:
    QHBoxLayout *startRow;
    QHBoxLayout *endRow;
};
