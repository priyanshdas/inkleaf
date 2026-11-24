// SPDX-License-Identifier: GPL-3.0-or-later
// The ribbon: tabs of labelled groups along the top, like Word's, in place
// of the tool rail and the command bar. Its tabs, groups and buttons are
// the ones 3.x had (src/renderer/ribbon.ts). It can fold down to just the
// tab names (Ctrl+F1, or double-click a tab); clicking a tab then opens it
// over the page for a moment.

#pragma once

#include <QWidget>

class Commands;
class QButtonGroup;
class QFrame;
class QHBoxLayout;
class QToolButton;

class Ribbon : public QWidget {
    Q_OBJECT

public:
    Ribbon(Commands &commands, QWidget *parent = nullptr);

    // where the buttons at the end of the tab row go
    QHBoxLayout *tabEnd() const { return endRow; }
    bool collapsed() const { return folded; }
    void setCollapsed(bool collapsed);

protected:
    bool eventFilter(QObject *watched, QEvent *event) override;

private:
    void choose(const QString &id);
    void build(const QString &id);
    void endPeek();

    Commands &commands;
    QWidget *panel;
    QFrame *peek;  // holds the panel while a folded ribbon is opened over the page
    QHBoxLayout *endRow;
    QToolButton *fold;
    QButtonGroup *tabButtons;
    QString current;
    bool folded = false;
};
