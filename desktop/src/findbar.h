// SPDX-License-Identifier: GPL-3.0-or-later
// Find in document, as in 3.x: a small bar floating at the top right of the
// pages. Typing searches (after a short pause), every hit is marked, Enter
// and Shift+Enter step through them, Esc closes it. The search runs away
// from the window's thread, so a long document doesn't freeze anything.

#pragma once

#include <QPointer>
#include <QTimer>
#include <QVector>
#include <QWidget>

#include "engine.h"

class PageView;
class QLabel;
class QLineEdit;
class QToolButton;

class FindBar : public QWidget {
    Q_OBJECT

public:
    explicit FindBar(QWidget *parent);

    // Opens on `view`, starting with `text` if given.
    void open(PageView *view, const QString &text = {});
    void close();
    // The tab changed: search that document instead (if the bar is open).
    void follow(PageView *view);
    // Keeps the bar in the top right corner of its parent.
    void place();

protected:
    bool eventFilter(QObject *watched, QEvent *event) override;

private:
    void search();
    void step(int delta);
    void show(int index);

    QPointer<PageView> view;
    QLineEdit *input;
    QLabel *count;
    QToolButton *caseButton;
    QTimer typing;
    QVector<ik::Match> matches;
    int current = -1;
    int searchId = 0;
};
