// SPDX-License-Identifier: GPL-3.0-or-later

#include "commands.h"

#include <QAbstractButton>
#include <QActionGroup>
#include <QKeySequence>

namespace {

// Every command, in the words 3.x used.
struct Entry {
    const char *name;
    CommandInfo info;
    bool checkable = false;
};

const Entry COMMANDS[] = {
    // file
    {"open", {"Open", "folder-open", "Ctrl+O", "Open a PDF, a recent file, or make a new one."}},
    {"new", {"New blank PDF", "file-text", "Ctrl+N", ""}},
    {"save", {"Save", "save", "Ctrl+S", ""}},
    {"save-as", {"Save as", "file-down", "Ctrl+Shift+S", ""}},
    {"print", {"Print", "printer", "Ctrl+P", ""}},
    {"close-tab", {"Close tab", "x", "Ctrl+W", ""}},
    {"quit", {"Quit", "", "Ctrl+Q", ""}},
    {"about", {"About InkLeaf PDF", "info", "", ""}},
    {"donate", {"Buy me a coffee", "coffee", "", "InkLeaf PDF is free. If it helps you, you can buy me a coffee on Ko-fi"}},
    {"convert-to-pdf", {"Convert to PDF", "file-input", "", "Word, Excel, PowerPoint, pictures and more."}},
    {"all-tools", {"All tools", "layout-grid", "", "Merge, scan, compress, translate…"}},

    // editing
    {"undo", {"Undo", "undo-2", "Ctrl+Z", ""}},
    {"redo", {"Redo", "redo-2", "Ctrl+Y", ""}},
    {"cut", {"Cut", "scissors", "Ctrl+X", ""}},
    {"copy", {"Copy", "copy", "Ctrl+C", ""}},
    {"paste", {"Paste", "clipboard-paste", "Ctrl+V", ""}},
    {"duplicate", {"Duplicate", "layers", "Ctrl+D", ""}},
    {"find", {"Find", "search", "Ctrl+F", ""}},

    // pages
    {"prev-page", {"Previous page", "chevron-left", "PgUp", ""}},
    {"next-page", {"Next page", "chevron-right", "PgDown", ""}},
    {"insert-blank", {"Blank page", "file-plus-2", "", ""}},
    {"insert-pdf", {"Another PDF", "file-plus", "", ""}},
    {"insert-scan", {"From scanner", "printer", "", ""}},
    {"form-builder", {"Form fields", "text-cursor", "", ""}},
    {"decor", {"Watermark & numbers", "droplets", "", "Watermarks, page numbers, headers and footers."}},
    {"rotate-left", {"Rotate left", "rotate-ccw", "", ""}},
    {"rotate-right", {"Rotate right", "rotate-cw", "", ""}},
    {"delete-pages", {"Delete pages", "trash-2", "", ""}},
    {"extract", {"Extract pages", "file-output", "", ""}},
    {"split", {"Split document", "scissors", "", ""}},
    {"crop", {"Crop pages", "crop", "", ""}},
    {"uncrop-all", {"Remove crop", "maximize-2", "", ""}},
    {"enhance", {"Enhance pages", "contrast", "Ctrl+Shift+E", ""}},

    // review
    {"show-comments", {"Show comments", "message-square", "", ""}},
    {"compare", {"Compare", "git-compare", "", ""}},
    {"protect", {"Password", "shield-check", "", ""}},
    {"secure-share", {"Share securely", "qr-code", "", ""}},
    {"link-send", {"Send to phone", "smartphone", "", ""}},

    // convert
    {"images-to-pdf", {"Pictures", "images", "", ""}},
    {"web-to-pdf", {"Web page", "globe", "", ""}},
    {"scan-to-pdf", {"Scan", "scan-line", "", ""}},
    {"convert-from-pdf", {"Convert PDF to…", "file-output", "", "Word, Excel, PowerPoint, pictures and more."}},
    {"ocr", {"Recognise text", "scan-text", "", "Makes scans searchable and copyable (OCR)."}},
    {"compress", {"Compress", "file-archive", "", ""}},
    {"pdf-to-pdfa", {"PDF/A", "archive", "", ""}},
    {"repair", {"Repair", "wrench", "", ""}},

    // AI
    {"ai-summarize", {"Summarize", "sparkles", "", ""}},
    {"ai-translate", {"Translate", "languages", "", ""}},
    {"ai-ask", {"Ask this PDF", "message-circle-question", "", ""}},
    {"ai-settings", {"AI settings", "settings-2", "", ""}},

    // view
    {"zoom-in", {"Zoom in", "zoom-in", "Ctrl+=", ""}},
    {"zoom-out", {"Zoom out", "zoom-out", "Ctrl+-", ""}},
    {"zoom-reset", {"Actual size", "ratio", "Ctrl+0", ""}},
    {"zoom-fit-width", {"Fit width", "maximize-2", "Ctrl+1", ""}},
    {"zoom-fit-page", {"Fit page", "file-text", "Ctrl+2", ""}},
    {"mode-continuous", {"Continuous scroll", "rectangle-vertical", "", ""}, true},
    {"mode-spread", {"Two pages side by side", "columns-2", "", ""}, true},
    {"mode-single", {"One page at a time", "book-open", "", ""}, true},
    {"reading-rtl", {"Read right to left", "arrow-right-left", "", ""}, true},
    {"toggle-sidebar", {"Pages", "panel-left", "Ctrl+B", "Show or hide pages"}, true},
    {"show-bookmarks", {"Bookmarks", "bookmark", "", ""}},
    {"toggle-inspector", {"Properties", "panel-right", "Ctrl+I", "Show or hide properties"}, true},
    {"theme-system", {"Match system", "monitor", "", ""}, true},
    {"theme-light", {"Light", "sun", "", ""}, true},
    {"theme-dark", {"Dark", "moon", "", ""}, true},
    {"new-window", {"New window", "app-window", "Ctrl+Shift+N", ""}},
    {"fullscreen", {"Full screen", "fullscreen", "F11", ""}, true},
    {"language", {"Language", "languages", "", ""}},
    {"toggle-ribbon", {"Classic toolbar", "panel-left", "", "Go back to the tool rail and toolbar InkLeaf PDF had before."}},

    // tools: one is on at a time
    {"tool:select", {"Select", "mouse-pointer-2", "V", "Pick, move and resize anything you’ve added. Drag across the PDF’s own words to copy them."}, true},
    {"tool:hand", {"Pan", "hand", "H", "Drag the page around. Hold Space to do this with any tool."}, true},
    {"tool:edit-text", {"Edit text", "text-cursor-input", "E", "Click a line in the PDF and retype it. The old words are removed from the file when you save."}, true},
    {"tool:text", {"Add text", "type", "T", "Click anywhere on the page and type."}, true},
    {"tool:pen", {"Draw", "pen-line", "P", "Draw freehand, like with a pen."}, true},
    {"tool:highlight", {"Highlight", "highlighter", "M", "Drag across text to highlight it."}, true},
    {"tool:rect", {"Shapes", "shapes", "R", "Rectangles, ellipses, lines and arrows."}, true},
    {"tool:ellipse", {"Ellipse", "circle", "", ""}, true},
    {"tool:line", {"Line", "minus", "", ""}, true},
    {"tool:arrow", {"Arrow", "move-up-right", "", ""}, true},
    {"tool:whiteout", {"White-out", "rectangle-horizontal", "W", "Cover part of the page with white, to hide it or write over it."}, true},
    {"tool:redact", {"Redact", "eye-off", "B", "Black out private text. It’s deleted from the file when you save."}, true},
    {"tool:eraser", {"Erase", "eraser", "X", "Click things you’ve added to remove them."}, true},
    {"tool:note", {"Comment", "message-square", "N", "Pin a comment to the page. Other PDF apps show it too."}, true},
    {"tool:stamp", {"Stamp", "stamp", "K", "Approved, Paid, Confidential and more, with the date if you like."}, true},
    {"tool:sign", {"Sign", "signature", "", "Draw, type or upload your signature."}, true},
    {"tool:image", {"Image", "image", "", "Place a picture on the page."}, true},
};

const char *BUILT = "inkleafBuilt";

}  // namespace

Commands::Commands(QObject *parent) : QObject(parent), toolGroup(new QActionGroup(this)) {
    toolGroup->setExclusive(true);
    for (const Entry &e : COMMANDS) {
        QAction *a = add(QString::fromUtf8(e.name), e.info, e.checkable);
        if (QString::fromUtf8(e.name).startsWith("tool:")) toolGroup->addAction(a);
    }
}

QAction *Commands::add(const QString &name, const CommandInfo &info, bool checkable) {
    auto *a = new QAction(info.label, this);
    a->setObjectName(name);
    a->setCheckable(checkable);
    a->setToolTip(tooltip(info));
    // single-letter tool keys only work while the pages have the keyboard;
    // the page view handles those itself
    if (!info.key.isEmpty() && info.key.size() > 1) {
        a->setShortcut(QKeySequence(info.key));
        a->setShortcutContext(Qt::WindowShortcut);
    }
    a->setProperty(BUILT, false);
    a->setEnabled(false);
    actions.insert(name, a);
    infos.insert(name, info);
    return a;
}

QAction *Commands::operator[](const QString &name) const {
    QAction *a = actions.value(name);
    if (!a) qFatal("There's no command called \"%s\"", qPrintable(name));
    return a;
}

QString Commands::currentTool() const {
    QAction *on = toolGroup->checkedAction();
    return on ? on->objectName().mid(5) : QStringLiteral("select");
}

bool Commands::built(const QString &name) const { return (*this)[name]->property(BUILT).toBool(); }

void Commands::ready(const QString &name, bool on) {
    QAction *a = (*this)[name];
    a->setProperty(BUILT, on);
    a->setEnabled(on);
}

QString Commands::tooltip(const CommandInfo &info) {
    QString head = info.label;
    if (!info.key.isEmpty()) head += QString(" (%1)").arg(QKeySequence(info.key).toString(QKeySequence::NativeText));
    return info.tip.isEmpty() ? head : head + "\n" + info.tip;
}

void Commands::bind(QAbstractButton *button, QAction *action) {
    auto sync = [button, action] {
        button->setEnabled(action->isEnabled());
        button->setCheckable(action->isCheckable());
        if (action->isCheckable()) button->setChecked(action->isChecked());
    };
    sync();
    QObject::connect(action, &QAction::changed, button, sync);
    QObject::connect(button, &QAbstractButton::clicked, action, [action, sync] {
        // a checkable action flips itself; a tool that's already on stays on
        action->trigger();
        sync();
    });
}
