// SPDX-License-Identifier: GPL-3.0-or-later

#include "mainwindow.h"

#include <QAction>
#include <QActionGroup>
#include <QClipboard>
#include <QApplication>
#include <QCloseEvent>
#include <QDesktopServices>
#include <QDir>
#include <QDragEnterEvent>
#include <QFileDialog>
#include <QFileInfo>
#include <QHBoxLayout>
#include <QInputDialog>
#include <QLabel>
#include <QMenu>
#include <QMessageBox>
#include <QMimeData>
#include <QProcess>
#include <QPushButton>
#include <QSettings>
#include <QStackedWidget>
#include <QToolButton>
#include <QUrl>
#include <QVBoxLayout>

#include "commands.h"
#include "findbar.h"
#include "inspector.h"
#include "printing.h"
#include "pageview.h"
#include "ribbon.h"
#include "theme.h"
#include "thumbnails.h"
#include "titlebar.h"
#include "toolbars.h"
#include "welcome.h"

namespace {

const char *DONATE_URL = "https://ko-fi.com/inkleaf";

// what works with no document open
const QStringList NO_DOC_NEEDED = {
    "open", "new", "quit", "about", "donate", "theme-system", "theme-light", "theme-dark", "toggle-ribbon",
    "fullscreen", "new-window", "convert-to-pdf", "all-tools", "language",
};

}  // namespace

MainWindow::MainWindow() {
    setWindowTitle("InkLeaf PDF");
    setAcceptDrops(true);
    resize(1280, 820);
    setMinimumSize(720, 480);

    commands = new Commands(this);
    for (QAction *a : commands->findChildren<QAction *>()) addAction(a);  // so their shortcuts work everywhere

    titleBar = new TitleBar(this);
    commandBar = new CommandBar(*commands, this);
    ribbon = new Ribbon(*commands, this);
    statusBar = new StatusBar(*commands, this);
    rail = new Rail(*commands, this);
    pager = new Pager(*commands, this);
    zoomBox = new ZoomBox(*commands, this);
    sidebar = makeSidebar();
    inspector = new Inspector(*commands, this);
    views = new QStackedWidget(this);
    welcome = new Welcome(*commands, this);
    views->addWidget(welcome);
    findBar = new FindBar(views);
    views->installEventFilter(this);  // keeps the find bar in its corner

    auto *workspace = new QWidget(this);
    workspace->setObjectName("workspace");
    auto *row = new QHBoxLayout(workspace);
    row->setContentsMargins(0, 0, 0, 0);
    row->setSpacing(0);
    row->addWidget(rail);
    row->addWidget(sidebar);
    row->addWidget(views, 1);
    row->addWidget(inspector);

    auto *central = new QWidget(this);
    auto *column = new QVBoxLayout(central);
    column->setContentsMargins(0, 0, 0, 0);
    column->setSpacing(0);
    column->addWidget(titleBar);
    column->addWidget(commandBar);
    column->addWidget(ribbon);
    column->addWidget(workspace, 1);
    column->addWidget(statusBar);
    setCentralWidget(central);

    // --- the title bar ---------------------------------------------------------------------
    connect(titleBar->tabs(), &DocTabs::currentChanged, this, &MainWindow::showTab);
    connect(titleBar->tabs(), &DocTabs::closeRequested, this, &MainWindow::closeTab);
    titleBar->addButton()->setToolTip(Commands::tooltip({"Open a PDF in a new tab", "", "Ctrl+O", ""}));
    connect(titleBar->addButton(), &QToolButton::clicked, this, &MainWindow::chooseOpen);
    titleBar->coffee()->setToolTip(commands->info("donate").tip);
    connect(titleBar->coffee(), &QToolButton::clicked, (*commands)["donate"], &QAction::trigger);

    auto *appMenu = new QMenu(this);
    connect(appMenu, &QMenu::aboutToShow, this, [this, appMenu] {
        appMenu->clear();
        appMenu->addAction((*commands)["open"]);
        fillRecentMenu(appMenu->addMenu(Theme::icon("clock"), "Open recent"));
        appMenu->addAction((*commands)["close-tab"]);
        appMenu->addSeparator();
        auto *layoutMenu = appMenu->addMenu(Theme::icon("panel-left"), "Layout");
        QAction *useRibbon = layoutMenu->addAction("Ribbon", this, [this] { setRibbon(true); });
        QAction *useClassic = layoutMenu->addAction("Classic toolbar", this, [this] { setRibbon(false); });
        useRibbon->setCheckable(true);
        useClassic->setCheckable(true);
        useRibbon->setChecked(usingRibbon);
        useClassic->setChecked(!usingRibbon);
        auto *themeMenu = appMenu->addMenu(Theme::icon("sun"), "Theme");
        themeMenu->addAction((*commands)["theme-system"]);
        themeMenu->addAction((*commands)["theme-light"]);
        themeMenu->addAction((*commands)["theme-dark"]);
        appMenu->addSeparator();
        appMenu->addAction((*commands)["about"]);
        appMenu->addAction((*commands)["quit"]);
    });
    titleBar->brand()->setMenu(appMenu);

    auto *openMenu = new QMenu(this);
    connect(openMenu, &QMenu::aboutToShow, this, [this, openMenu] {
        openMenu->clear();
        openMenu->addAction((*commands)["open"]);
        openMenu->addAction((*commands)["new"]);
        openMenu->addSeparator();
        fillRecentMenu(openMenu);
    });
    commandBar->openButton()->setMenu(openMenu);

    connect(pager, &Pager::goTo, this, [this](int page) {
        if (view()) view()->goToPage(page - 1);
    });
    connect(zoomBox, &ZoomBox::chosen, this, [this](double zoom) {
        if (view()) view()->setZoom(zoom);
    });
    connect(welcome, &Welcome::openRecent, this, &MainWindow::openFile);

    wireCommands();

    QSettings settings;
    restoreGeometry(settings.value("window/geometry").toByteArray());
    (*commands)["toggle-sidebar"]->setChecked(settings.value("window/sidebar", true).toBool());
    (*commands)["toggle-inspector"]->setChecked(settings.value("window/inspector", true).toBool());
    setRibbon(settings.value("window/layout", "ribbon").toString() == "ribbon");
    updateChrome();
}

// --- commands --------------------------------------------------------------------------------------------

void MainWindow::wireCommands() {
    Commands &c = *commands;
    auto on = [this, &c](const QString &name, auto &&slot) {
        c.ready(name);
        connect(c[name], &QAction::triggered, this, slot);
    };

    on("open", [this] { chooseOpen(); });
    on("close-tab", [this] { closeTab(titleBar->tabs()->current()); });
    on("quit", [this] { close(); });
    on("donate", [] { QDesktopServices::openUrl(QUrl(DONATE_URL)); });
    on("about", [this] {
        QMessageBox::about(this, "About InkLeaf PDF",
                           QString("<b>InkLeaf PDF %1</b><br>Edit, sign, fill and organise PDFs. Everything stays on "
                                   "this computer.<br><br>Built by EPD, free and open source (GPL-3.0).<br>"
                                   "Engine %2, Qt %3.")
                               .arg(QApplication::applicationVersion(), QString::fromUtf8(ik_version()), qVersion()));
    });
    on("new-window", [] { QProcess::startDetached(QApplication::applicationFilePath(), {}); });
    on("fullscreen", [this](bool full) { full ? showFullScreen() : showNormal(); });
    on("toggle-ribbon", [this] { setRibbon(!usingRibbon); });

    on("theme-system", [] { Theme::instance().choose(Theme::Choice::System); });
    on("theme-light", [] { Theme::instance().choose(Theme::Choice::Light); });
    on("theme-dark", [] { Theme::instance().choose(Theme::Choice::Dark); });
    auto *themes = new QActionGroup(this);
    for (const char *name : {"theme-system", "theme-light", "theme-dark"}) themes->addAction(c[name]);
    const Theme::Choice chosen = Theme::instance().choice();
    c[chosen == Theme::Choice::Light ? "theme-light" : chosen == Theme::Choice::Dark ? "theme-dark" : "theme-system"]
        ->setChecked(true);

    on("toggle-sidebar", [this](bool shown) {
        QSettings().setValue("window/sidebar", shown);
        updateChrome();
    });
    on("toggle-inspector", [this](bool shown) {
        QSettings().setValue("window/inspector", shown);
        updateChrome();
    });

    on("zoom-in", [this] { if (view()) view()->zoomBy(1); });
    on("zoom-out", [this] { if (view()) view()->zoomBy(-1); });
    on("zoom-reset", [this] { if (view()) view()->setZoom(1); });
    on("zoom-fit-width", [this] { if (view()) view()->fitWidth(); });
    on("zoom-fit-page", [this] { if (view()) view()->fitPage(); });
    on("prev-page", [this] { if (view()) view()->goToPage(view()->currentPage() - 1); });
    on("next-page", [this] { if (view()) view()->goToPage(view()->currentPage() + 1); });

    on("find", [this] {
        if (view()) findBar->open(view(), view()->selectedText().simplified().left(200));
    });
    on("copy", [this] {
        if (view() && view()->hasSelection()) QApplication::clipboard()->setText(view()->selectedText());
    });
    on("print", [this] {
        if (view()) printDocument(this, view()->document(), view()->currentPage());
    });

    // only continuous scrolling so far; the other two come later
    c.ready("mode-continuous");
    c["mode-continuous"]->setChecked(true);
    connect(c["mode-continuous"], &QAction::triggered, this, [&c] { c["mode-continuous"]->setChecked(true); });

    // the tools that work so far
    for (const char *tool : {"tool:select", "tool:hand", "tool:text", "tool:pen", "tool:highlight", "tool:rect",
                             "tool:ellipse", "tool:line", "tool:arrow", "tool:whiteout", "tool:redact", "tool:eraser"})
        c.ready(tool);
    c["tool:select"]->setChecked(true);
    connect(c.tools(), &QActionGroup::triggered, this, [this] {
        for (const Tab &t : tabs) t.view->setTool(commands->currentTool());
        inspector->showTool(commands->currentTool());
    });

    // the properties panel restyles or deletes the selected mark
    connect(inspector, &Inspector::restyle, this, [this](const QJsonObject &values) {
        if (view()) view()->restyleSelected(values);
    });
    connect(inspector, &Inspector::deleteMark, this, [this] {
        if (view()) view()->deleteSelected();
    });

    on("undo", [this] { undoRedo(false); });
    on("redo", [this] { undoRedo(true); });
    on("save", [this] { save(titleBar->tabs()->current(), false); });
    on("save-as", [this] { save(titleBar->tabs()->current(), true); });
}

void MainWindow::updateCommands() {
    const bool open = !tabs.isEmpty();
    for (QAction *a : commands->findChildren<QAction *>()) {
        const QString name = a->objectName();
        if (name.isEmpty()) continue;
        bool enabled = commands->built(name) && (open || NO_DOC_NEEDED.contains(name));
        if (enabled && view()) {
            if (name == "prev-page") enabled = view()->currentPage() > 0;
            if (name == "next-page") enabled = view()->currentPage() + 1 < view()->document()->pages().size();
            if (name == "copy") enabled = view()->hasSelection();
            if (name == "undo") enabled = view()->document()->canUndo();
            if (name == "redo") enabled = view()->document()->canRedo();
        }
        a->setEnabled(enabled);
    }
}

// --- opening and closing --------------------------------------------------------------------------------------

void MainWindow::chooseOpen() {
    QSettings settings;
    const QStringList paths = QFileDialog::getOpenFileNames(this, "Open a PDF", settings.value("lastFolder").toString(),
                                                            "PDF files (*.pdf);;All files (*)");
    if (paths.isEmpty()) return;
    settings.setValue("lastFolder", QFileInfo(paths.first()).absolutePath());
    for (const QString &path : paths) openFile(path);
}

void MainWindow::openFile(const QString &path) {
    const QString full = QFileInfo(path).absoluteFilePath();
    // already open: just go to it
    for (int i = 0; i < tabs.size(); ++i) {
        if (QFileInfo(tabs[i].doc->path()) == QFileInfo(full)) {
            titleBar->tabs()->setCurrent(i);
            return;
        }
    }

    QApplication::setOverrideCursor(Qt::WaitCursor);
    QString error;
    const QString name = QFileInfo(full).fileName();
    auto ask = [this, &name](bool again) {
        QApplication::restoreOverrideCursor();
        bool ok = false;
        const QString word = QInputDialog::getText(
            this, "Password needed",
            again ? QString("That password didn't work. Try again for “%1”:").arg(name)
                  : QString("“%1” is protected. Type its password to open it:").arg(name),
            QLineEdit::Password, {}, &ok);
        QApplication::setOverrideCursor(Qt::WaitCursor);
        return ok ? word : QString();
    };
    std::shared_ptr<ik::Document> doc = ik::Document::open(full, ask, &error);
    QApplication::restoreOverrideCursor();
    if (!doc) {
        if (!error.isEmpty()) QMessageBox::warning(this, "Couldn’t open this file", QString("%1\n\n%2").arg(name, error));
        return;
    }

    Tab tab{doc, new PageView(doc, views), new Thumbnails(doc, thumbStack)};
    views->addWidget(tab.view);
    thumbStack->addWidget(tab.thumbs);
    tab.view->setTool(commands->currentTool());
    connect(tab.view, &PageView::edited, tab.thumbs, &Thumbnails::marksChanged);
    connect(tab.view, &PageView::edited, this, [this, doc = tab.doc.get()] {
        for (int i = 0; i < tabs.size(); ++i)
            if (tabs[i].doc.get() == doc) titleBar->tabs()->setDirty(i, doc->isDirty());
        updateCommands();
    });
    connect(tab.view, &PageView::markSelected, this, [this, view = tab.view](const QJsonObject &mark) {
        if (view != this->view()) return;
        if (mark.isEmpty()) inspector->showTool(commands->currentTool());
        else inspector->showMark(mark);
    });

    connect(tab.view, &PageView::pageChanged, this, [this, view = tab.view, thumbs = tab.thumbs](int index, int count) {
        thumbs->setCurrent(index);
        if (view != this->view()) return;
        pager->show(index + 1, count);
        updateCommands();
    });
    connect(tab.view, &PageView::zoomChanged, this, [this, view = tab.view](double zoom) {
        if (view == this->view()) zoomBox->show(zoom);
    });
    connect(tab.view, &PageView::toolKey, this, [this](const QString &tool) {
        QAction *a = (*commands)["tool:" + tool];
        if (a->isEnabled()) a->trigger();
    });
    connect(tab.thumbs, &Thumbnails::chosen, tab.view, &PageView::goToPage);
    connect(tab.view, &PageView::selectionChanged, this, [this] { updateCommands(); });
    connect(tab.view, &PageView::contextMenuWanted, this, [this](const QPoint &at) {
        QMenu menu(this);
        menu.addAction((*commands)["copy"]);
        menu.addAction(Theme::icon("text-cursor"), "Select all text", this, [this] { if (view()) view()->selectAll(); });
        menu.addSeparator();
        menu.addAction((*commands)["find"]);
        menu.addAction((*commands)["print"]);
        menu.exec(at);
    });

    tabs.push_back(tab);
    titleBar->tabs()->add(doc->name(), QDir::toNativeSeparators(doc->path()));
    recent::add(full);
    savePicture(tab);
    titleBar->tabs()->setCurrent(int(tabs.size()) - 1);
    // start at the page's full width, but not huge on a wide screen
    QMetaObject::invokeMethod(tab.view, [view = tab.view] {
        view->fitWidth();
        if (view->zoom() > 1.5) view->setZoom(1.5);
    }, Qt::QueuedConnection);
}

void MainWindow::closeTab(int index) {
    if (index < 0 || index >= tabs.size()) return;
    if (!settle(index)) return;
    Tab tab = tabs.takeAt(index);
    titleBar->tabs()->remove(index);
    views->removeWidget(tab.view);
    thumbStack->removeWidget(tab.thumbs);
    tab.view->deleteLater();
    tab.thumbs->deleteLater();
    const int next = std::min(index, int(tabs.size()) - 1);
    // the tab strip has moved on by itself; show what it shows
    titleBar->tabs()->setCurrent(-1);
    titleBar->tabs()->setCurrent(next);
    if (tabs.isEmpty()) welcome->refresh();
}

void MainWindow::showTab(int index) {
    if (index >= 0 && index < tabs.size()) {
        views->setCurrentWidget(tabs[index].view);
        thumbStack->setCurrentWidget(tabs[index].thumbs);
        const ik::Document &doc = *tabs[index].doc;
        setWindowTitle(doc.name() + " – InkLeaf PDF");
        pager->show(tabs[index].view->currentPage() + 1, int(doc.pages().size()));
        zoomBox->show(tabs[index].view->zoom());
        auto *pagesTab = sidebar->findChild<QToolButton *>("pagesTab");
        pagesTab->setText(QString::number(doc.pages().size()));
        // icon, gap, number, and the padding either side
        pagesTab->setMinimumWidth(16 + 6 + pagesTab->fontMetrics().horizontalAdvance(pagesTab->text()) + 15 + 4);
        tabs[index].view->setFocus();
        findBar->follow(tabs[index].view);
    } else {
        findBar->follow(nullptr);
        views->setCurrentWidget(welcome);
        setWindowTitle("InkLeaf PDF");
    }
    updateChrome();
}

PageView *MainWindow::view() const {
    const int i = titleBar->tabs()->current();
    return i >= 0 && i < tabs.size() ? tabs[i].view : nullptr;
}

void MainWindow::savePicture(const Tab &tab) {
    // a small picture of page one for the welcome screen's recent files
    const QVector<ik::Page> &pages = tab.doc->pages();
    if (pages.isEmpty()) return;
    const double scale = 2 * 140.0 / std::max(1.0, pages.first().size.width());
    QImage picture = tab.doc->draw(pages.first().id, scale, {});
    if (!picture.isNull()) picture.copy(0, 0, picture.width(), std::min(picture.height(), 2 * 136)).save(recent::picturePath(tab.doc->path()));
}

void MainWindow::fillRecentMenu(QMenu *menu) {
    const QVector<RecentFile> files = recent::list();
    if (files.isEmpty()) {
        menu->addAction("No recent files")->setEnabled(false);
        return;
    }
    for (const RecentFile &f : files.mid(0, 12)) {
        QAction *a = menu->addAction(Theme::icon("file-text"), QFileInfo(f.path).fileName(), this,
                                     [this, path = f.path] { openFile(path); });
        a->setToolTip(QDir::toNativeSeparators(f.path));
    }
    menu->setToolTipsVisible(true);
}

// --- layout -------------------------------------------------------------------------------------------------

void MainWindow::setRibbon(bool on) {
    usingRibbon = on;
    QSettings().setValue("window/layout", on ? "ribbon" : "classic");
    // the page and zoom boxes live in the command bar, or along the bottom with the ribbon
    if (on) {
        statusBar->start()->insertWidget(0, pager);
        statusBar->end()->addWidget(zoomBox);
    } else {
        commandBar->middle()->insertWidget(0, pager);
        commandBar->middle()->addWidget(zoomBox);
    }
    (*commands)["toggle-ribbon"]->setText(on ? "Classic toolbar" : "Ribbon");
    updateChrome();
}

void MainWindow::updateChrome() {
    const bool open = !tabs.isEmpty();
    ribbon->setVisible(usingRibbon);
    statusBar->setVisible(usingRibbon && open);
    commandBar->setVisible(!usingRibbon && open);
    rail->setVisible(!usingRibbon && open);
    sidebar->setVisible(open && (*commands)["toggle-sidebar"]->isChecked());
    inspector->setVisible(open && (*commands)["toggle-inspector"]->isChecked());
    updateCommands();
    updateInspector();
}

QWidget *MainWindow::makeSidebar() {
    auto *panel = new QWidget(this);
    panel->setObjectName("sidebar");
    panel->setAttribute(Qt::WA_StyledBackground);
    panel->setFixedWidth(212);

    auto *head = new QWidget(panel);
    head->setObjectName("panelHead");
    head->setAttribute(Qt::WA_StyledBackground);
    head->setFixedHeight(42);
    auto *row = new QHBoxLayout(head);
    row->setContentsMargins(10, 0, 8, 0);
    row->setSpacing(4);

    auto sideTab = [head](const QString &icon, const QString &tip) {
        auto *b = new QToolButton(head);
        b->setProperty("sideTab", true);
        b->setToolTip(tip);
        b->setIconSize({16, 16});
        b->setAutoRaise(true);
        b->setToolButtonStyle(Qt::ToolButtonTextBesideIcon);
        Theme::setIcon(b, icon);
        return b;
    };
    QToolButton *pagesTab = sideTab("files", "Pages");
    pagesTab->setCheckable(true);
    pagesTab->setChecked(true);
    QToolButton *marksTab = sideTab("bookmark", "Bookmarks");
    QToolButton *notesTab = sideTab("message-square", "Comments");
    marksTab->setEnabled(false);
    notesTab->setEnabled(false);
    pagesTab->setObjectName("pagesTab");
    row->addWidget(pagesTab);
    row->addWidget(marksTab);
    row->addWidget(notesTab);
    row->addStretch(1);
    for (const char *name : {"insert-blank", "insert-pdf"}) {
        QToolButton *b = commandButton(*commands, name, head);
        b->setProperty("small", true);
        b->setIconSize({16, 16});
        row->addWidget(b);
    }

    thumbStack = new QStackedWidget(panel);
    auto *column = new QVBoxLayout(panel);
    column->setContentsMargins(0, 0, 0, 0);
    column->setSpacing(0);
    column->addWidget(head);
    column->addWidget(thumbStack, 1);
    return panel;
}

void MainWindow::updateInspector() {
    // the selected mark if there is one, otherwise what the tool will do
    if (view() && view()->hasSelectedMark()) inspector->showMark(view()->selectedMark());
    else inspector->showTool(commands->currentTool());
}

// --- the window -----------------------------------------------------------------------------------------------

void MainWindow::closeEvent(QCloseEvent *e) {
    for (int i = 0; i < tabs.size(); ++i) {
        if (!tabs[i].doc->isDirty()) continue;
        titleBar->tabs()->setCurrent(i);
        if (!settle(i)) {
            e->ignore();
            return;
        }
    }
    QSettings().setValue("window/geometry", saveGeometry());
    e->accept();
}

// --- undo and saving ----------------------------------------------------------------------------------------------

void MainWindow::undoRedo(bool redo) {
    PageView *v = view();
    if (!v) return;
    v->finishTyping();
    const bool did = redo ? v->document()->redo() : v->document()->undo();
    if (!did) return;
    v->documentChanged();
    tabs[titleBar->tabs()->current()].thumbs->marksChanged();
    titleBar->tabs()->setDirty(titleBar->tabs()->current(), v->document()->isDirty());
    updateCommands();
}

bool MainWindow::settle(int index) {
    const Tab &tab = tabs[index];
    tab.view->finishTyping();
    if (!tab.doc->isDirty()) return true;
    QMessageBox ask(this);
    ask.setWindowTitle("Unsaved changes");
    ask.setText(QString("Save the changes to “%1” before closing?").arg(tab.doc->name()));
    ask.setInformativeText("If you don’t, they’ll be lost.");
    QPushButton *saveButton = ask.addButton("Save", QMessageBox::AcceptRole);
    QPushButton *dropButton = ask.addButton("Don’t save", QMessageBox::DestructiveRole);
    ask.addButton(QMessageBox::Cancel);
    ask.setDefaultButton(saveButton);
    ask.exec();
    if (ask.clickedButton() == saveButton) return save(index, false);
    return ask.clickedButton() == dropButton;
}

bool MainWindow::save(int index, bool choose) {
    if (index < 0 || index >= tabs.size()) return false;
    Tab &tab = tabs[index];
    tab.view->finishTyping();
    ik::Document &doc = *tab.doc;

    // a file that had a password is saved without one; say so first
    if (doc.wasProtected() && !doc.protectionWarned()) {
        const auto answer = QMessageBox::question(
            this, "Save without the password?",
            QString("“%1” was protected with a password. It will be saved without one, so anyone can open the saved copy.")
                .arg(doc.name()),
            QMessageBox::Save | QMessageBox::Cancel, QMessageBox::Cancel);
        if (answer != QMessageBox::Save) return false;
        doc.setProtectionWarned();
    }

    QString path = doc.path();
    if (choose || path.isEmpty() || !QFileInfo(path).isWritable()) {
        QString suggested = path.isEmpty() ? QDir(QSettings().value("lastFolder").toString()).filePath(doc.name()) : path;
        path = QFileDialog::getSaveFileName(this, "Save as", suggested, "PDF files (*.pdf)");
        if (path.isEmpty()) return false;
        if (!path.endsWith(".pdf", Qt::CaseInsensitive)) path += ".pdf";
    }

    QApplication::setOverrideCursor(Qt::WaitCursor);
    QString error;
    const bool saved = doc.saveTo(path, &error);
    QApplication::restoreOverrideCursor();
    if (!saved) {
        QMessageBox::warning(this, "Couldn’t save", QString("%1\n\n%2").arg(QDir::toNativeSeparators(path), error));
        return false;
    }
    titleBar->tabs()->setName(index, doc.name(), QDir::toNativeSeparators(doc.path()));
    titleBar->tabs()->setDirty(index, doc.isDirty());
    if (index == titleBar->tabs()->current()) setWindowTitle(doc.name() + " – InkLeaf PDF");
    recent::add(doc.path());
    savePicture(tab);
    updateCommands();
    return true;
}

bool MainWindow::eventFilter(QObject *watched, QEvent *event) {
    if (watched == views && event->type() == QEvent::Resize && findBar->isVisible()) findBar->place();
    return QMainWindow::eventFilter(watched, event);
}

void MainWindow::dragEnterEvent(QDragEnterEvent *e) {
    if (e->mimeData()->hasUrls()) e->acceptProposedAction();
}

void MainWindow::dropEvent(QDropEvent *e) {
    for (const QUrl &url : e->mimeData()->urls())
        if (url.isLocalFile()) openFile(url.toLocalFile());
}
