// SPDX-License-Identifier: GPL-3.0-or-later

#include "toolbars.h"

#include <QHBoxLayout>
#include <QIntValidator>
#include <QLabel>
#include <QLineEdit>
#include <QMenu>
#include <QVBoxLayout>

#include "commands.h"
#include "theme.h"

QToolButton *commandButton(Commands &commands, const QString &name, QWidget *parent, bool withText) {
    const CommandInfo info = commands.info(name);
    auto *b = new QToolButton(parent);
    b->setProperty("cmd", true);
    b->setAutoRaise(true);
    b->setIconSize({18, 18});
    b->setToolTip(Commands::tooltip(info));
    b->setCursor(Qt::PointingHandCursor);
    Theme::setIcon(b, info.icon);
    if (withText) {
        b->setProperty("labelled", true);
        b->setText(info.label);
        b->setToolButtonStyle(Qt::ToolButtonTextBesideIcon);
    }
    Commands::bind(b, commands[name]);
    return b;
}

QWidget *separator(QWidget *parent, const char *name, int height) {
    auto *line = new QWidget(parent);
    line->setObjectName(name);
    line->setAttribute(Qt::WA_StyledBackground);
    line->setFixedSize(1, height);
    auto *box = new QWidget(parent);
    auto *row = new QHBoxLayout(box);
    row->setContentsMargins(6, 0, 6, 0);
    row->addWidget(line);
    return box;
}

// --- pager -------------------------------------------------------------------------------------------

Pager::Pager(Commands &commands, QWidget *parent) : QWidget(parent) {
    input = new QLineEdit(this);
    input->setObjectName("pageInput");
    input->setAlignment(Qt::AlignCenter);
    input->setFixedWidth(40);
    input->setAccessibleName("Page number");
    input->setValidator(new QIntValidator(1, 99999, input));

    countLabel = new QLabel("of 0", this);
    countLabel->setObjectName("pageCount");
    countLabel->setMinimumWidth(38);

    auto *row = new QHBoxLayout(this);
    row->setContentsMargins(0, 0, 0, 0);
    row->setSpacing(4);
    row->addWidget(commandButton(commands, "prev-page", this));
    row->addWidget(input);
    row->addWidget(countLabel);
    row->addWidget(commandButton(commands, "next-page", this));

    connect(input, &QLineEdit::editingFinished, this, [this] {
        const int page = input->text().toInt();
        if (page >= 1 && page <= pages) emit goTo(page);
    });
}

void Pager::show(int page, int count) {
    pages = count;
    if (!input->hasFocus()) input->setText(count ? QString::number(page) : QString());
    countLabel->setText(QString("of %1").arg(count));
}

// --- zoom --------------------------------------------------------------------------------------------

ZoomBox::ZoomBox(Commands &commands, QWidget *parent) : QWidget(parent) {
    label = new QToolButton(this);
    label->setObjectName("zoomLabel");
    label->setText("100%");
    label->setPopupMode(QToolButton::InstantPopup);
    label->setCursor(Qt::PointingHandCursor);

    auto *menu = new QMenu(label);
    menu->addAction(commands["zoom-fit-width"]);
    menu->addAction(commands["zoom-fit-page"]);
    menu->addSeparator();
    for (int percent : {50, 75, 100, 125, 150, 200, 300, 400})
        menu->addAction(QString("%1%").arg(percent), this, [this, percent] { emit chosen(percent / 100.0); });
    label->setMenu(menu);

    auto *row = new QHBoxLayout(this);
    row->setContentsMargins(0, 0, 0, 0);
    row->setSpacing(2);
    row->addWidget(commandButton(commands, "zoom-out", this));
    row->addWidget(label);
    row->addWidget(commandButton(commands, "zoom-in", this));
}

void ZoomBox::show(double zoom) { label->setText(QString("%1%").arg(qRound(zoom * 100))); }

// --- command bar -------------------------------------------------------------------------------------------

CommandBar::CommandBar(Commands &commands, QWidget *parent) : QWidget(parent) {
    setObjectName("commandbar");
    setAttribute(Qt::WA_StyledBackground);
    setFixedHeight(46);

    auto *row = new QHBoxLayout(this);
    row->setContentsMargins(10, 0, 10, 0);
    row->setSpacing(10);

    auto *left = new QHBoxLayout;
    left->setSpacing(2);
    open = commandButton(commands, "open", this);
    open->setPopupMode(QToolButton::MenuButtonPopup);
    open->setToolTip("Open, recent files and new PDFs");
    left->addWidget(open);
    left->addWidget(commandButton(commands, "save", this));
    left->addWidget(commandButton(commands, "print", this));
    left->addWidget(separator(this));
    left->addWidget(commandButton(commands, "undo", this));
    left->addWidget(commandButton(commands, "redo", this));
    left->addStretch(1);

    centre = new QHBoxLayout;
    centre->setSpacing(10);
    centre->addWidget(separator(this));  // between the pager and the zoom box

    auto *right = new QHBoxLayout;
    right->setSpacing(2);
    right->addStretch(1);
    right->addWidget(commandButton(commands, "link-send", this));
    right->addWidget(commandButton(commands, "find", this));
    right->addWidget(separator(this));
    right->addWidget(commandButton(commands, "toggle-sidebar", this));
    right->addWidget(commandButton(commands, "toggle-inspector", this));

    // the middle stays in the middle: both sides get the same room
    row->addLayout(left, 1);
    row->addLayout(centre, 0);
    row->addLayout(right, 1);
}

// --- rail --------------------------------------------------------------------------------------------------

Rail::Rail(Commands &commands, QWidget *parent) : QWidget(parent) {
    setObjectName("rail");
    setAttribute(Qt::WA_StyledBackground);
    setFixedWidth(72);

    auto *column = new QVBoxLayout(this);
    column->setContentsMargins(5, 8, 5, 12);
    column->setSpacing(2);

    const QList<QStringList> groups = {
        {"select", "hand"},
        {"edit-text", "text"},
        {"pen", "highlight", "rect"},
        {"whiteout", "redact", "eraser"},
        {"note", "stamp", "sign", "image"},
    };
    for (int g = 0; g < groups.size(); ++g) {
        if (g) {
            auto *line = new QWidget(this);
            line->setObjectName("railSep");
            line->setAttribute(Qt::WA_StyledBackground);
            line->setFixedSize(36, 1);
            column->addSpacing(5);
            column->addWidget(line, 0, Qt::AlignHCenter);
            column->addSpacing(5);
        }
        for (const QString &tool : groups[g]) {
            const QString name = "tool:" + tool;
            const CommandInfo info = commands.info(name);
            auto *b = new QToolButton(this);
            b->setText(info.label);
            b->setToolTip(Commands::tooltip(info));
            b->setToolButtonStyle(Qt::ToolButtonTextUnderIcon);
            b->setIconSize({20, 20});
            b->setFixedSize(62, 52);
            b->setAutoRaise(true);
            b->setCursor(Qt::PointingHandCursor);
            Theme::setIcon(b, info.icon, Theme::Tint::Frame);
            Commands::bind(b, commands[name]);
            column->addWidget(b, 0, Qt::AlignHCenter);
        }
    }
    column->addStretch(1);
}

// --- status bar -----------------------------------------------------------------------------------------

StatusBar::StatusBar(Commands &commands, QWidget *parent) : QWidget(parent) {
    setObjectName("statusbar");
    setAttribute(Qt::WA_StyledBackground);
    setFixedHeight(34);

    auto *row = new QHBoxLayout(this);
    row->setContentsMargins(10, 0, 10, 0);
    row->setSpacing(8);
    startRow = new QHBoxLayout;
    startRow->setSpacing(2);
    startRow->addStretch(1);
    endRow = new QHBoxLayout;
    endRow->setSpacing(2);
    endRow->addStretch(1);
    endRow->addWidget(commandButton(commands, "toggle-sidebar", this));
    endRow->addWidget(commandButton(commands, "toggle-inspector", this));
    endRow->addWidget(separator(this, "cmdSep", 18));
    row->addLayout(startRow, 1);
    row->addLayout(endRow, 1);
}
