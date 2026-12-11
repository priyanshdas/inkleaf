// SPDX-License-Identifier: GPL-3.0-or-later
// The window: title bar and tabs, the ribbon or the classic toolbar and
// rail, the sidebar, the pages, and the properties panel. It owns the open
// documents and wires the commands to them.

#pragma once

#include <QMainWindow>
#include <QVector>

#include <memory>

#include "engine.h"

class Commands;
class FindBar;
class Inspector;
class CommandBar;
class Pager;
class PageView;
class QLabel;
class QMenu;
class QStackedWidget;
class Rail;
class Ribbon;
class StatusBar;
class Thumbnails;
class TitleBar;
class Welcome;
class ZoomBox;

class MainWindow : public QMainWindow {
    Q_OBJECT

public:
    MainWindow();
    void openFile(const QString &path);

protected:
    void closeEvent(QCloseEvent *) override;
    void dragEnterEvent(QDragEnterEvent *) override;
    void dropEvent(QDropEvent *) override;
    bool eventFilter(QObject *watched, QEvent *event) override;

private:
    struct Tab {
        std::shared_ptr<ik::Document> doc;
        PageView *view;
        Thumbnails *thumbs;
    };

    void wireCommands();
    void chooseOpen();
    void closeTab(int index);
    void showTab(int index);
    void setRibbon(bool on);
    void updateCommands();
    void updateChrome();
    void updateInspector();
    // Saves the tab's document; asks where when it's new or `choose` is set.
    bool save(int index, bool choose);
    // Asks what to do with unsaved changes; false if the person cancelled.
    bool settle(int index);
    void undoRedo(bool redo);
    void fillRecentMenu(QMenu *menu);
    void savePicture(const Tab &tab);
    QWidget *makeSidebar();
    PageView *view() const;

    Commands *commands;
    TitleBar *titleBar;
    CommandBar *commandBar;
    Ribbon *ribbon;
    StatusBar *statusBar;
    Rail *rail;
    QWidget *sidebar;
    Inspector *inspector;
    QStackedWidget *views;
    QStackedWidget *thumbStack;
    Welcome *welcome;
    FindBar *findBar;
    Pager *pager;
    ZoomBox *zoomBox;
    QVector<Tab> tabs;
    bool usingRibbon = true;
};
