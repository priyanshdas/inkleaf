// SPDX-License-Identifier: GPL-3.0-or-later
// The green bar along the top: the InkLeaf menu, a tab for each open PDF,
// a + to open another, and the coffee chip.
//
// The tabs are "folder tabs": the open one is the colour of the toolbar
// under it, so it reads as one sheet pulled forward.

#pragma once

#include <QString>
#include <QVector>
#include <QWidget>

class QToolButton;
class QPushButton;

class DocTabs : public QWidget {
    Q_OBJECT

public:
    explicit DocTabs(QWidget *parent = nullptr);

    int count() const { return tabs.size(); }
    int current() const { return active; }
    void add(const QString &name, const QString &tip);
    void remove(int index);
    void setCurrent(int index);
    void setName(int index, const QString &name, const QString &tip);
    void setDirty(int index, bool dirty);

    QSize sizeHint() const override;
    QSize minimumSizeHint() const override;

signals:
    void currentChanged(int index);
    void closeRequested(int index);

protected:
    void paintEvent(QPaintEvent *) override;
    void mousePressEvent(QMouseEvent *) override;
    void mouseReleaseEvent(QMouseEvent *) override;
    void mouseMoveEvent(QMouseEvent *) override;
    void leaveEvent(QEvent *) override;
    bool event(QEvent *) override;

private:
    struct Tab {
        QString name;
        QString tip;
        bool dirty = false;
    };
    QRect tabRect(int index) const;
    QRect closeRect(int index) const;
    int tabAt(const QPoint &p) const;

    QVector<Tab> tabs;
    int active = -1;
    int hover = -1;
    bool hoverClose = false;
    int pressedClose = -1;
};

class TitleBar : public QWidget {
    Q_OBJECT

public:
    explicit TitleBar(QWidget *parent = nullptr);

    DocTabs *tabs() const { return docTabs; }
    QPushButton *brand() const { return brandButton; }
    QToolButton *addButton() const { return add; }
    QToolButton *coffee() const { return coffeeChip; }

private:
    DocTabs *docTabs;
    QPushButton *brandButton;
    QToolButton *add;
    QToolButton *coffeeChip;
};
