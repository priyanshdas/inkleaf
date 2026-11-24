// SPDX-License-Identifier: GPL-3.0-or-later

#include "welcome.h"

#include <QCryptographicHash>
#include <QDesktopServices>
#include <QDir>
#include <QEvent>
#include <QFileInfo>
#include <QGraphicsOpacityEffect>
#include <QGridLayout>
#include <QLabel>
#include <QPushButton>
#include <QSettings>
#include <QStandardPaths>
#include <QToolButton>
#include <QUrl>
#include <QVBoxLayout>

#include "commands.h"
#include "theme.h"

// --- recent files ------------------------------------------------------------------------------------

namespace recent {

const int KEPT = 24;

QVector<RecentFile> list() {
    QVector<RecentFile> out;
    QSettings settings;
    const int n = settings.beginReadArray("recent");
    for (int i = 0; i < n; ++i) {
        settings.setArrayIndex(i);
        out.push_back({settings.value("path").toString(), settings.value("openedAt").toDateTime()});
    }
    settings.endArray();
    return out;
}

static void save(const QVector<RecentFile> &files) {
    QSettings settings;
    settings.beginWriteArray("recent", int(files.size()));
    for (int i = 0; i < files.size(); ++i) {
        settings.setArrayIndex(i);
        settings.setValue("path", files[i].path);
        settings.setValue("openedAt", files[i].openedAt);
    }
    settings.endArray();
}

void add(const QString &path) {
    QVector<RecentFile> files = list();
    files.removeIf([&](const RecentFile &f) { return f.path == path; });
    files.prepend({path, QDateTime::currentDateTime()});
    while (files.size() > KEPT) QFile::remove(picturePath(files.takeLast().path));
    save(files);
}

void forget(const QString &path) {
    QVector<RecentFile> files = list();
    files.removeIf([&](const RecentFile &f) { return f.path == path; });
    QFile::remove(picturePath(path));
    save(files);
}

QString picturePath(const QString &path) {
    const QString folder = QStandardPaths::writableLocation(QStandardPaths::CacheLocation) + "/recent";
    QDir().mkpath(folder);
    const QByteArray hash = QCryptographicHash::hash(path.toUtf8(), QCryptographicHash::Sha1).toHex().left(20);
    return folder + "/" + QString::fromLatin1(hash) + ".png";
}

}  // namespace recent

namespace {

QString timeAgo(const QDateTime &when) {
    const qint64 seconds = when.secsTo(QDateTime::currentDateTime());
    if (seconds < 60) return "Just now";
    if (seconds < 3600) return seconds < 120 ? "A minute ago" : QString("%1 minutes ago").arg(seconds / 60);
    const qint64 days = when.date().daysTo(QDate::currentDate());
    if (days == 0) return seconds < 7200 ? "An hour ago" : QString("%1 hours ago").arg(seconds / 3600);
    if (days == 1) return "Yesterday";
    if (days < 7) return QString("%1 days ago").arg(days);
    return QLocale().toString(when.date(), QLocale::ShortFormat);
}

QLabel *label(const QString &text, const char *name, QWidget *parent) {
    auto *l = new QLabel(text, parent);
    l->setObjectName(name);
    return l;
}

// One of the big buttons along the top: icon, title, and a line under it.
QPushButton *startAction(Commands &commands, const QString &command, const QString &title, const QString &sub,
                         bool primary, QWidget *parent) {
    auto *b = new QPushButton(parent);
    b->setProperty("start", primary ? "primary" : "true");
    b->setCursor(Qt::PointingHandCursor);
    b->setFixedHeight(84);  // room for a second line under the title
    b->setSizePolicy(QSizePolicy::Expanding, QSizePolicy::Fixed);

    auto *iconBox = new QToolButton(b);
    iconBox->setObjectName("startIcon");
    iconBox->setFixedSize(40, 40);
    iconBox->setIconSize({20, 20});
    iconBox->setAttribute(Qt::WA_TransparentForMouseEvents);
    Theme::setIcon(iconBox, commands.info(command).icon, primary ? Theme::Tint::Leaf : Theme::Tint::Panel);

    auto *row = new QHBoxLayout(b);
    row->setContentsMargins(16, 16, 16, 16);
    row->setSpacing(14);
    row->addWidget(iconBox);
    auto *text = new QVBoxLayout;
    text->setSpacing(2);
    auto *t = label(title, "startTitle", b);
    auto *s = label(sub, "startSub", b);
    t->setAttribute(Qt::WA_TransparentForMouseEvents);
    s->setAttribute(Qt::WA_TransparentForMouseEvents);
    s->setWordWrap(true);
    text->addWidget(t);
    text->addWidget(s);
    row->addLayout(text, 1);
    Commands::bind(b, commands[command]);
    // what isn't built yet stays faint
    auto *fade = new QGraphicsOpacityEffect(b);
    b->setGraphicsEffect(fade);
    auto follow = [b, fade] { fade->setOpacity(b->isEnabled() ? 1.0 : 0.45); };
    follow();
    QObject::connect(commands[command], &QAction::changed, b, follow);
    return b;
}

}  // namespace

Welcome::Welcome(Commands &commands, QWidget *parent) : QScrollArea(parent), commands(commands) {
    setObjectName("welcome");
    setFrameShape(QFrame::NoFrame);
    setWidgetResizable(true);

    auto *body = new QWidget;
    body->setObjectName("welcomeBody");
    auto *outer = new QHBoxLayout(body);
    outer->setContentsMargins(40, 56, 40, 64);
    auto *home = new QWidget(body);
    home->setMaximumWidth(1000);
    outer->addWidget(home);

    auto *column = new QVBoxLayout(home);
    column->setContentsMargins(0, 0, 0, 0);
    column->setSpacing(0);

    auto *title = label("Open a PDF to get started", "welcomeTitle", home);
    column->addWidget(title);
    column->addSpacing(10);
    column->addWidget(label("Edit, sign, fill and organise PDFs. Everything stays on this computer.", "welcomeLead", home));
    column->addSpacing(28);

    auto *actions = new QGridLayout;
    actions->setSpacing(12);
    actions->addWidget(startAction(commands, "open", "Open file", QKeySequence("Ctrl+O").toString(QKeySequence::NativeText), true, home), 0, 0);
    actions->addWidget(startAction(commands, "new", "New blank PDF", QKeySequence("Ctrl+N").toString(QKeySequence::NativeText), false, home), 0, 1);
    actions->addWidget(startAction(commands, "convert-to-pdf", "Convert to PDF", "Word, Excel, PowerPoint, pictures…", false, home), 0, 2);
    actions->addWidget(startAction(commands, "all-tools", "All tools", "Merge, scan, compress, translate…", false, home), 0, 3);
    column->addLayout(actions);

    column->addSpacing(44);
    column->addWidget(label("Recent files", "recentHead", home));
    column->addSpacing(14);
    gridBox = new QWidget(home);
    grid = new QGridLayout(gridBox);
    grid->setContentsMargins(0, 0, 0, 0);
    grid->setSpacing(16);
    column->addWidget(gridBox);
    empty = label("Files you open will show up here. You can also drop a PDF anywhere in this window.", "recentEmpty", home);
    empty->setWordWrap(true);
    column->addWidget(empty);
    column->addStretch(1);

    column->addSpacing(40);
    auto *foot = new QHBoxLayout;
    auto *built = label("Built by <b>EPD</b>, free and open source", "homeFoot", home);
    built->setTextFormat(Qt::RichText);
    foot->addWidget(built);
    foot->addStretch(1);
    auto *coffee = new QPushButton("Buy me a coffee", home);
    coffee->setObjectName("coffeeLink");
    coffee->setCursor(Qt::PointingHandCursor);
    Theme::setIcon(coffee, "coffee", Theme::Tint::Accent);
    Commands::bind(coffee, commands["donate"]);
    foot->addWidget(coffee);
    column->addLayout(foot);

    setWidget(body);
    fillRecent();
}

void Welcome::refresh() { fillRecent(); }

void Welcome::resizeEvent(QResizeEvent *e) {
    QScrollArea::resizeEvent(e);
    const int room = std::min(1000, viewport()->width() - 80);
    const int fit = std::max(1, (room + 16) / (168 + 16));
    if (fit != columns) fillRecent();
}

bool Welcome::eventFilter(QObject *watched, QEvent *event) {
    // a recent card shows its × while the pointer is on it
    auto *card = qobject_cast<QWidget *>(watched);
    auto *remove = card ? qobject_cast<QWidget *>(card->property("removeButton").value<QObject *>()) : nullptr;
    if (remove) {
        if (event->type() == QEvent::Enter) {
            remove->move(card->width() - remove->width() - 8, 8);
            remove->show();
            remove->raise();
        } else if (event->type() == QEvent::Leave) {
            remove->hide();
        }
    }
    return QScrollArea::eventFilter(watched, event);
}

void Welcome::fillRecent() {
    while (QLayoutItem *item = grid->takeAt(0)) {
        delete item->widget();
        delete item;
    }
    const QVector<RecentFile> files = recent::list();
    empty->setVisible(files.isEmpty());
    gridBox->setVisible(!files.isEmpty());

    const int room = std::min(1000, viewport()->width() - 80);
    columns = std::max(1, (room + 16) / (168 + 16));
    for (int i = 0; i < files.size(); ++i) {
        const RecentFile &f = files[i];
        const QFileInfo info(f.path);
        auto *card = new QPushButton(gridBox);
        card->setProperty("recent", true);
        card->setCursor(Qt::PointingHandCursor);
        card->setToolTip(QDir::toNativeSeparators(f.path));
        card->setFixedHeight(150 + 66);
        card->setSizePolicy(QSizePolicy::Expanding, QSizePolicy::Fixed);

        auto *column = new QVBoxLayout(card);
        column->setContentsMargins(1, 1, 1, 1);
        column->setSpacing(0);
        auto *thumb = new QLabel(card);
        thumb->setObjectName("recentThumb");
        thumb->setFixedHeight(150);
        thumb->setAlignment(Qt::AlignHCenter | Qt::AlignBottom);
        thumb->setContentsMargins(14, 14, 14, 0);
        QPixmap picture(recent::picturePath(f.path));
        if (!picture.isNull()) {
            picture.setDevicePixelRatio(2);
            thumb->setPixmap(picture);
            thumb->setAlignment(Qt::AlignHCenter | Qt::AlignTop);
        } else {
            thumb->setPixmap(Theme::icon("file-text", Theme::Tint::Muted).pixmap(30, 30));
            thumb->setAlignment(Qt::AlignCenter);
        }
        column->addWidget(thumb);

        auto *meta = new QWidget(card);
        meta->setObjectName("recentMeta");
        meta->setAttribute(Qt::WA_StyledBackground);
        auto *lines = new QVBoxLayout(meta);
        lines->setContentsMargins(12, 10, 12, 12);
        lines->setSpacing(1);
        QString name = info.fileName();
        if (name.endsWith(".pdf", Qt::CaseInsensitive)) name.chop(4);
        auto *nameLabel = label(name, "recentName", meta);
        auto *when = label(timeAgo(f.openedAt), "recentSub", meta);
        auto *where = label(QDir::toNativeSeparators(info.absolutePath()), "recentSub", meta);
        for (QLabel *l : {nameLabel, when, where}) {
            l->setAttribute(Qt::WA_TransparentForMouseEvents);
            l->setMinimumWidth(0);
            l->setSizePolicy(QSizePolicy::Ignored, QSizePolicy::Preferred);
            lines->addWidget(l);
        }
        column->addWidget(meta);
        for (QWidget *w : {static_cast<QWidget *>(thumb), meta}) w->setAttribute(Qt::WA_TransparentForMouseEvents);

        // the × in the corner takes it off the list
        auto *remove = new QToolButton(card);
        remove->setObjectName("recentRemove");
        remove->setFixedSize(24, 24);
        remove->setIconSize({14, 14});
        remove->setAutoRaise(true);
        remove->setToolTip("Remove from this list");
        Theme::setIcon(remove, "x", Theme::Tint::Panel);
        remove->hide();
        card->installEventFilter(this);
        connect(remove, &QToolButton::clicked, this, [this, path = f.path] {
            recent::forget(path);
            QMetaObject::invokeMethod(this, [this] { fillRecent(); }, Qt::QueuedConnection);
        });
        connect(card, &QPushButton::clicked, this, [this, path = f.path] { emit openRecent(path); });
        card->setProperty("removeButton", QVariant::fromValue<QObject *>(remove));

        grid->addWidget(card, i / columns, i % columns);
    }
    for (int c = 0; c < columns; ++c) grid->setColumnStretch(c, 1);
}
