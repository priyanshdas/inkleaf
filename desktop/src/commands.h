// SPDX-License-Identifier: GPL-3.0-or-later
// Every command the window has, by name, as in 3.x (the names match its
// data-command and data-tool marks). The ribbon, the classic toolbar, the
// rail and the menus all make buttons for these, so a command is wired up
// once and works from wherever it's clicked.
//
// Commands that aren't built yet still get their button, greyed out, so the
// window has its full shape while the rest is filled in.

#pragma once

#include <QAction>
#include <QHash>
#include <QObject>
#include <QString>

class QAbstractButton;
class QActionGroup;

struct CommandInfo {
    QString label;
    QString icon;
    QString key;  // shortcut, as Qt writes it ("Ctrl+S")
    QString tip;  // longer words for the tooltip
};

class Commands : public QObject {
    Q_OBJECT

public:
    explicit Commands(QObject *parent);

    // A command; the program stops with a clear message for a misspelt name.
    QAction *operator[](const QString &name) const;
    bool has(const QString &name) const { return actions.contains(name); }
    CommandInfo info(const QString &name) const { return infos.value(name); }

    // Tools are commands too ("tool:pen"); one is on at a time.
    QActionGroup *tools() const { return toolGroup; }
    QString currentTool() const;

    // Makes `button` act as the command: clicking runs it, and it greys out,
    // checks and unchecks along with it.
    static void bind(QAbstractButton *button, QAction *action);

    // The tooltip 3.x showed: the label, its shortcut, then the longer tip.
    static QString tooltip(const CommandInfo &info);

    // Marks a command as working; until then its buttons stay grey.
    void ready(const QString &name, bool on = true);
    bool built(const QString &name) const;

private:
    QAction *add(const QString &name, const CommandInfo &info, bool checkable = false);

    QHash<QString, QAction *> actions;
    QHash<QString, CommandInfo> infos;
    QActionGroup *toolGroup;
};
