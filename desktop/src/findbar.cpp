// SPDX-License-Identifier: GPL-3.0-or-later

#include "findbar.h"

#include <QGraphicsDropShadowEffect>
#include <QHBoxLayout>
#include <QKeyEvent>
#include <QLabel>
#include <QLineEdit>
#include <QThreadPool>
#include <QToolButton>

#include "pageview.h"
#include "theme.h"

namespace {

QToolButton *findButton(const QString &icon, const QString &tip, QWidget *parent) {
    auto *b = new QToolButton(parent);
    b->setProperty("findBtn", true);
    b->setFixedSize(28, 28);
    b->setIconSize({16, 16});
    b->setAutoRaise(true);
    b->setToolTip(tip);
    b->setCursor(Qt::PointingHandCursor);
    Theme::setIcon(b, icon);
    return b;
}

}  // namespace

FindBar::FindBar(QWidget *parent) : QWidget(parent) {
    setObjectName("findBar");
    setAttribute(Qt::WA_StyledBackground);
    hide();

    auto *glass = new QToolButton(this);
    glass->setObjectName("findIcon");
    glass->setFixedSize(18, 18);
    glass->setIconSize({16, 16});
    glass->setAttribute(Qt::WA_TransparentForMouseEvents);
    Theme::setIcon(glass, "search", Theme::Tint::Muted);

    input = new QLineEdit(this);
    input->setObjectName("findInput");
    input->setPlaceholderText("Find in document");
    input->setAccessibleName("Find in document");
    input->setFixedWidth(220);

    count = new QLabel(this);
    count->setObjectName("findCount");
    count->setMinimumWidth(72);
    count->setAlignment(Qt::AlignRight | Qt::AlignVCenter);

    caseButton = findButton("case-sensitive", "Match case", this);
    caseButton->setCheckable(true);
    QToolButton *prev = findButton("arrow-up", "Previous (Shift+Enter)", this);
    QToolButton *next = findButton("arrow-down", "Next (Enter)", this);
    QToolButton *shut = findButton("x", "Close (Esc)", this);

    auto *line = new QWidget(this);
    line->setObjectName("findSep");
    line->setAttribute(Qt::WA_StyledBackground);
    line->setFixedSize(1, 18);

    auto *row = new QHBoxLayout(this);
    row->setContentsMargins(12, 5, 6, 5);
    row->setSpacing(4);
    row->addWidget(glass);
    row->addWidget(input);
    row->addWidget(count);
    row->addWidget(caseButton);
    row->addSpacing(2);
    row->addWidget(line);
    row->addSpacing(2);
    row->addWidget(prev);
    row->addWidget(next);
    row->addWidget(shut);

    // the floating card's shadow, like 3.x's --pop-shadow
    auto *shadow = new QGraphicsDropShadowEffect(this);
    shadow->setBlurRadius(28);
    shadow->setOffset(0, 8);
    shadow->setColor(QColor(20, 32, 27, 60));
    setGraphicsEffect(shadow);

    typing.setSingleShot(true);
    typing.setInterval(160);
    connect(&typing, &QTimer::timeout, this, &FindBar::search);
    connect(input, &QLineEdit::textEdited, this, [this] { typing.start(); });
    input->installEventFilter(this);
    connect(caseButton, &QToolButton::toggled, this, &FindBar::search);
    connect(prev, &QToolButton::clicked, this, [this] { step(-1); });
    connect(next, &QToolButton::clicked, this, [this] { step(1); });
    connect(shut, &QToolButton::clicked, this, &FindBar::close);
}

void FindBar::place() {
    adjustSize();
    if (!parentWidget()) return;
    // inside the pages' area, clear of the scroll bar
    move(parentWidget()->width() - width() - 18 - 10, 10);
    raise();
}

void FindBar::open(PageView *target, const QString &text) {
    const bool other = view != target;
    view = target;
    QWidget::show();
    place();
    if (!text.isEmpty()) input->setText(text);
    input->setFocus();
    input->selectAll();
    if (other || !text.isEmpty() || matches.isEmpty()) search();
}

void FindBar::close() {
    hide();
    ++searchId;
    matches.clear();
    current = -1;
    if (view) {
        view->setMatches({}, -1);
        view->setFocus();
    }
}

void FindBar::follow(PageView *target) {
    if (view && view != target) view->setMatches({}, -1);
    view = target;
    if (!isVisible()) return;
    if (!target) {
        hide();
        return;
    }
    search();
}

bool FindBar::eventFilter(QObject *watched, QEvent *event) {
    // the text box would keep Enter and Esc to itself
    if (watched == input && event->type() == QEvent::KeyPress) {
        auto *e = static_cast<QKeyEvent *>(event);
        if (e->key() == Qt::Key_Return || e->key() == Qt::Key_Enter) {
            // Enter right after typing searches first; after that it steps
            if (typing.isActive() || matches.isEmpty()) search();
            else step(e->modifiers() & Qt::ShiftModifier ? -1 : 1);
            return true;
        }
        if (e->key() == Qt::Key_Escape) {
            close();
            return true;
        }
    }
    return QWidget::eventFilter(watched, event);
}

void FindBar::search() {
    typing.stop();
    const int id = ++searchId;
    matches.clear();
    current = -1;
    if (view) view->setMatches({}, -1);
    const QString query = input->text();
    if (!view || query.trimmed().isEmpty()) {
        count->clear();
        place();
        return;
    }
    count->setText("Searching…");
    place();

    // the engine looks through every page on a worker; the answer comes back here
    std::shared_ptr<ik::Document> doc = view->document();
    const bool matchCase = caseButton->isChecked();
    QPointer<FindBar> self(this);
    QThreadPool::globalInstance()->start([doc, query, matchCase, id, self] {
        QVector<ik::Match> found = doc->find(query, matchCase);
        QMetaObject::invokeMethod(qApp, [self, id, found] {
            if (!self || id != self->searchId || !self->view) return;
            self->matches = found;
            if (found.isEmpty()) {
                self->count->setText("No matches");
                self->place();
                return;
            }
            // the first hit on or after the page you're on, so it's the nearest one
            const ik::Document &d = *self->view->document();
            const int here = self->view->currentPage();
            int first = 0;
            for (int i = 0; i < found.size(); ++i) {
                if (d.indexOf(found[i].pageId) >= here) {
                    first = i;
                    break;
                }
            }
            self->view->setMatches(found, -1);
            self->show(first);
        });
    });
}

void FindBar::step(int delta) {
    if (matches.isEmpty()) {
        if (!input->text().isEmpty()) search();
        return;
    }
    show(int((current + delta + matches.size()) % matches.size()));
}

void FindBar::show(int index) {
    current = index;
    count->setText(QString("%1 of %2").arg(index + 1).arg(matches.size()));
    place();
    if (view) view->revealMatch(index);
}
