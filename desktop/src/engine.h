// SPDX-License-Identifier: GPL-3.0-or-later
// A thin C++ face for the engine's C interface (engine/include/inkleaf_engine.h):
// strings come back as QStrings, JSON as Qt's JSON types, and an open
// document is a Document that frees itself.

#pragma once

#include <QImage>
#include <QJsonArray>
#include <QJsonValue>
#include <QMutex>
#include <QRectF>
#include <QString>
#include <QTransform>
#include <QVector>

#include <functional>
#include <memory>

#include "inkleaf_engine.h"

namespace ik {

// Loads PDFium from beside the program. Fills `error` and returns false when it can't.
bool start(QString *error);

// What went wrong in this thread's last failed call, in words for the user.
QString lastError();

// One page as the editor shows it.
struct Page {
    QString id;
    // the visible part of the page, in its own user space (points, y up)
    QRectF view;
    // total clockwise turn: the file's own plus ours
    int rotation = 0;
    // size as shown, in points
    QSizeF size;
    // user space to shown points (origin top-left, y down)
    QTransform toShown;
};

// A flag that calls off a drawing request that hasn't started yet.
class Cancel {
public:
    Cancel() : flag(ik_cancel_new()) {}
    ~Cancel() { ik_cancel_free(flag); }
    Cancel(const Cancel &) = delete;
    Cancel &operator=(const Cancel &) = delete;
    void set() { ik_cancel_set(flag); }
    const IkCancel *get() const { return flag; }

private:
    IkCancel *flag;
};

// An open PDF. Shared between the window and the drawing thread, so every
// call takes the document's lock: the engine wants one caller at a time.
class Document {
public:
    // Asked for a password when the file needs one; `again` is true after a
    // wrong one. An empty answer gives up.
    using AskPassword = std::function<QString(bool again)>;

    // Opens a file. On failure gives null, with the reason in `error`
    // (empty when the user gave up on the password).
    static std::shared_ptr<Document> open(const QString &path, const AskPassword &ask, QString *error);
    ~Document();
    Document(const Document &) = delete;
    Document &operator=(const Document &) = delete;

    QString name() const { return name_; }
    QString path() const { return path_; }

    const QVector<Page> &pages() const { return pages_; }
    int indexOf(const QString &pageId) const;

    // Draws part of a page at `scale` pixels per point. A null image if it
    // was cancelled or failed.
    QImage draw(const QString &pageId, double scale, const QRect &tile, const Cancel *cancel = nullptr);

    bool canUndo();
    bool canRedo();
    bool isDirty();

private:
    Document() = default;
    void readPages();

    IkEditor *editor = nullptr;
    QString name_;
    QString path_;
    QVector<Page> pages_;
    QMutex lock;
};

}  // namespace ik
