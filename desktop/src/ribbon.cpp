// SPDX-License-Identifier: GPL-3.0-or-later

#include "ribbon.h"

#include <QApplication>
#include <QButtonGroup>
#include <QFrame>
#include <QHBoxLayout>
#include <QKeyEvent>
#include <QLabel>
#include <QPushButton>
#include <QSettings>
#include <QShortcut>
#include <QToolButton>
#include <QVBoxLayout>

#include "commands.h"
#include "theme.h"

namespace {

struct Group {
    QString label;
    QStringList large;  // big buttons, icon above the label
    QStringList small;  // small buttons, stacked three to a column
};

struct Tab {
    QString id;
    QString label;
    QList<Group> groups;
};

// The same tabs and groups as 3.x. Tools are written "tool:name".
const QList<Tab> &tabs() {
    static const QList<Tab> list = {
        {"home", "Home", {
            {"File", {"open"}, {"save", "save-as", "print"}},
            {"Clipboard", {"paste"}, {"cut", "copy", "duplicate"}},
            {"Tools", {"tool:select", "tool:edit-text", "tool:text"}, {"tool:hand"}},
            {"Editing", {}, {"find", "undo", "redo"}},
        }},
        {"insert", "Insert", {
            {"Text", {"tool:text"}, {"tool:note", "tool:stamp", "form-builder"}},
            {"Pictures", {"tool:image", "tool:sign"}, {}},
            {"Shapes", {}, {"tool:rect", "tool:ellipse", "tool:line", "tool:arrow"}},
            {"Pages", {"insert-blank"}, {"insert-pdf", "insert-scan"}},
            {"Header & footer", {"decor"}, {}},
        }},
        {"pages", "Pages", {
            {"Combine", {"insert-pdf"}, {"insert-blank", "insert-scan"}},
            {"Arrange", {}, {"rotate-left", "rotate-right", "delete-pages"}},
            {"Split", {"extract", "split"}, {}},
            {"Crop", {"crop"}, {"uncrop-all"}},
            {"Scans", {"enhance"}, {}},
        }},
        {"review", "Review", {
            {"Mark up", {"tool:highlight", "tool:pen"}, {"tool:eraser"}},
            {"Comments", {"tool:note"}, {"show-comments"}},
            {"Hide", {"tool:redact", "tool:whiteout"}, {}},
            {"Compare", {"compare"}, {}},
            {"Protect", {"protect"}, {"secure-share", "link-send"}},
        }},
        {"convert", "Convert", {
            {"To PDF", {"convert-to-pdf"}, {"images-to-pdf", "web-to-pdf", "scan-to-pdf"}},
            {"From PDF", {"convert-from-pdf"}, {}},
            {"Text", {"ocr"}, {}},
            {"Size", {"compress"}, {}},
            {"Archive", {}, {"pdf-to-pdfa", "repair"}},
        }},
        {"ai", "AI", {
            {"Built-in AI", {"ai-summarize", "ai-translate", "ai-ask"}, {}},
            {"Settings", {"ai-settings"}, {}},
        }},
        {"view", "View", {
            {"Zoom", {"zoom-fit-width", "zoom-fit-page"}, {"zoom-in", "zoom-out", "zoom-reset"}},
            {"Page layout", {"reading-rtl"}, {"mode-continuous", "mode-spread", "mode-single"}},
            {"Show", {}, {"toggle-sidebar", "show-bookmarks", "toggle-inspector"}},
            {"Theme", {}, {"theme-system", "theme-light", "theme-dark"}},
            {"Window", {"toggle-ribbon"}, {"new-window", "fullscreen", "language"}},
        }},
    };
    return list;
}

// Labels that won't fit on one line under a big button break in two,
// at the space nearest the middle.
QString twoLines(const QString &label, const QFontMetrics &metrics) {
    if (metrics.horizontalAdvance(label) <= 72 || !label.contains(' ')) return label;
    int best = -1;
    for (int i = 0; i < label.size(); ++i)
        if (label[i] == ' ' && (best < 0 || qAbs(i - label.size() / 2) < qAbs(best - label.size() / 2))) best = i;
    return label.left(best) + '\n' + label.mid(best + 1);
}

const char *TAB_KEY = "ribbon/tab";
const char *FOLDED_KEY = "ribbon/collapsed";

}  // namespace

Ribbon::Ribbon(Commands &commands, QWidget *parent) : QWidget(parent), commands(commands) {
    setObjectName("ribbon");
    setAttribute(Qt::WA_StyledBackground);

    auto *tabRow = new QWidget(this);
    tabRow->setObjectName("ribbonTabs");
    tabRow->setFixedHeight(34);
    auto *row = new QHBoxLayout(tabRow);
    row->setContentsMargins(8, 0, 8, 0);
    row->setSpacing(2);
    tabButtons = new QButtonGroup(this);
    tabButtons->setExclusive(true);
    for (const Tab &tab : tabs()) {
        auto *b = new QPushButton(tab.label, tabRow);
        b->setCheckable(true);
        b->setCursor(Qt::PointingHandCursor);
        b->setProperty("tabId", tab.id);
        b->installEventFilter(this);  // double-click folds
        tabButtons->addButton(b);
        row->addWidget(b, 0, Qt::AlignBottom);
        connect(b, &QPushButton::clicked, this, [this, id = tab.id] { choose(id); });
    }
    row->addStretch(1);
    endRow = new QHBoxLayout;
    endRow->setSpacing(2);
    row->addLayout(endRow);
    fold = new QToolButton(tabRow);
    fold->setObjectName("ribbonFold");
    fold->setFixedSize(28, 28);
    fold->setIconSize({16, 16});
    fold->setAutoRaise(true);
    fold->setCursor(Qt::PointingHandCursor);
    row->addWidget(fold, 0, Qt::AlignVCenter);
    connect(fold, &QToolButton::clicked, this, [this] { setCollapsed(!folded); });

    panel = new QWidget(this);
    panel->setObjectName("ribbonPanel");
    panel->setAttribute(Qt::WA_StyledBackground);
    panel->setFixedHeight(100);

    peek = new QFrame(this, Qt::Popup | Qt::FramelessWindowHint);
    peek->setObjectName("ribbonPeek");
    auto *peekLayout = new QVBoxLayout(peek);
    peekLayout->setContentsMargins(0, 0, 0, 0);
    peek->installEventFilter(this);

    auto *column = new QVBoxLayout(this);
    column->setContentsMargins(0, 0, 0, 0);
    column->setSpacing(0);
    column->addWidget(tabRow);
    column->addWidget(panel);

    auto *toggle = new QShortcut(QKeySequence("Ctrl+F1"), this);
    toggle->setContext(Qt::WindowShortcut);
    connect(toggle, &QShortcut::activated, this, [this] {
        if (isVisible()) setCollapsed(!folded);
    });

    QSettings settings;
    current = settings.value(TAB_KEY, "home").toString();
    if (std::none_of(tabs().begin(), tabs().end(), [&](const Tab &t) { return t.id == current; })) current = "home";
    build(current);
    setCollapsed(settings.value(FOLDED_KEY, false).toBool());
}

void Ribbon::choose(const QString &id) {
    if (folded) {
        // a folded ribbon opens over the page, Word-style; the same tab again closes it
        const bool open = peek->isVisible();
        if (open && id == current) {
            endPeek();
            return;
        }
        if (id != current) build(id);
        current = id;
        QSettings().setValue(TAB_KEY, id);
        if (!open) {
            peek->layout()->addWidget(panel);
            panel->show();
            const QPoint at = mapToGlobal(QPoint(0, height()));
            peek->setGeometry(at.x(), at.y(), width(), panel->height());
            peek->show();
        }
        return;
    }
    if (id == current) return;
    current = id;
    QSettings().setValue(TAB_KEY, id);
    build(id);
}

void Ribbon::endPeek() {
    if (!peek->isVisible() && panel->parent() != peek) return;
    peek->hide();
    layout()->addWidget(panel);
    panel->setVisible(!folded);
    for (QAbstractButton *b : tabButtons->buttons())
        if (b->property("tabId").toString() == current) b->setChecked(!folded);
}

void Ribbon::setCollapsed(bool collapsed) {
    folded = collapsed;
    QSettings().setValue(FOLDED_KEY, collapsed);
    endPeek();
    panel->setVisible(!collapsed);
    Theme::setIcon(fold, collapsed ? "chevron-down" : "chevron-up", Theme::Tint::Muted);
    fold->setToolTip(collapsed ? "Show the ribbon (Ctrl+F1)" : "Collapse the ribbon (Ctrl+F1)");
    // while folded no tab looks chosen
    tabButtons->setExclusive(false);
    for (QAbstractButton *b : tabButtons->buttons()) b->setChecked(!collapsed && b->property("tabId").toString() == current);
    tabButtons->setExclusive(!collapsed);
}

bool Ribbon::eventFilter(QObject *watched, QEvent *event) {
    if (event->type() == QEvent::MouseButtonDblClick && qobject_cast<QPushButton *>(watched)) {
        setCollapsed(!folded);
        return true;
    }
    if (watched == peek && event->type() == QEvent::Hide) {
        // clicking outside closes the popup by itself; put the panel back
        QMetaObject::invokeMethod(this, [this] { endPeek(); }, Qt::QueuedConnection);
    }
    return QWidget::eventFilter(watched, event);
}

void Ribbon::build(const QString &id) {
    for (QAbstractButton *b : tabButtons->buttons()) b->setChecked(!folded && b->property("tabId").toString() == id);

    // the old buttons go; the panel is filled afresh
    delete panel->layout();
    for (QWidget *child : panel->findChildren<QWidget *>(Qt::FindDirectChildrenOnly)) child->deleteLater();

    auto *row = new QHBoxLayout(panel);
    row->setContentsMargins(6, 4, 6, 0);
    row->setSpacing(0);

    auto makeButton = [this](const QString &name, bool large, QWidget *parent) {
        const CommandInfo info = commands.info(name);
        auto *b = new QToolButton(parent);
        b->setProperty("rb", large ? "large" : "small");
        b->setAutoRaise(true);
        b->setCursor(Qt::PointingHandCursor);
        b->setToolTip(Commands::tooltip(info));
        if (large) {
            b->setText(twoLines(info.label, b->fontMetrics()));
            b->setToolButtonStyle(Qt::ToolButtonTextUnderIcon);
            b->setIconSize({24, 24});
            Theme::setIcon(b, info.icon, Theme::Tint::Accent);
        } else {
            b->setText(info.label);
            b->setToolButtonStyle(Qt::ToolButtonTextBesideIcon);
            b->setIconSize({16, 16});
            Theme::setIcon(b, info.icon, Theme::Tint::Panel);
        }
        Commands::bind(b, commands[name]);
        return b;
    };

    const Tab &tab = *std::find_if(tabs().begin(), tabs().end(), [&](const Tab &t) { return t.id == id; });
    for (int g = 0; g < tab.groups.size(); ++g) {
        const Group &group = tab.groups[g];
        auto *box = new QWidget(panel);
        auto *column = new QVBoxLayout(box);
        column->setContentsMargins(6, 0, 6, 0);
        column->setSpacing(0);
        auto *body = new QHBoxLayout;
        body->setSpacing(2);
        body->setAlignment(Qt::AlignTop | Qt::AlignLeft);
        for (const QString &name : group.large) body->addWidget(makeButton(name, true, box), 0, Qt::AlignTop);
        for (int i = 0; i < group.small.size(); i += 3) {
            auto *stack = new QVBoxLayout;
            stack->setSpacing(1);
            for (int j = i; j < std::min<int>(i + 3, int(group.small.size())); ++j)
                stack->addWidget(makeButton(group.small[j], false, box), 0, Qt::AlignLeft);
            stack->addStretch(1);
            body->addLayout(stack);
        }
        column->addLayout(body, 1);
        auto *label = new QLabel(group.label, box);
        label->setObjectName("ribbonGroupLabel");
        label->setAlignment(Qt::AlignCenter);
        label->setContentsMargins(0, 2, 0, 5);
        column->addWidget(label);
        row->addWidget(box);

        if (g + 1 < tab.groups.size()) {
            auto *line = new QWidget(panel);
            line->setObjectName("ribbonGroupLine");
            line->setAttribute(Qt::WA_StyledBackground);
            line->setFixedWidth(1);
            row->addWidget(line);
        }
    }
    row->addStretch(1);
}
