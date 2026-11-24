// SPDX-License-Identifier: GPL-3.0-or-later
// What the window shows with nothing open: ways to start, and the files
// opened lately, each with a small picture of its first page.

#pragma once

#include <QDateTime>
#include <QScrollArea>
#include <QString>
#include <QVector>

class Commands;
class QGridLayout;
class QLabel;

struct RecentFile {
    QString path;
    QDateTime openedAt;
};

// The recent files list, kept in the settings.
namespace recent {
QVector<RecentFile> list();
void add(const QString &path);
void forget(const QString &path);
// where a file's first-page picture is kept
QString picturePath(const QString &path);
}  // namespace recent

class Welcome : public QScrollArea {
    Q_OBJECT

public:
    Welcome(Commands &commands, QWidget *parent = nullptr);
    void refresh();

signals:
    void openRecent(const QString &path);

protected:
    void resizeEvent(QResizeEvent *) override;
    bool eventFilter(QObject *watched, QEvent *event) override;

private:
    void fillRecent();

    Commands &commands;
    QGridLayout *grid;
    QWidget *gridBox;
    QLabel *empty;
    int columns = 0;
};
