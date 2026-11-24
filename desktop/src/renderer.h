// SPDX-License-Identifier: GPL-3.0-or-later
// Draws pages in the background. The engine draws one thing at a time on
// its own PDFium thread anyway, so one worker is enough; what matters is
// the order. Each part of the window (the pages, the thumbnails) hands over
// the list it wants, most wanted first, and a new list replaces the old
// one, so pages scrolled past are dropped before they're drawn.

#pragma once

#include <QImage>
#include <QObject>
#include <QRect>
#include <QString>
#include <QVector>

#include <condition_variable>
#include <memory>
#include <mutex>
#include <thread>

#include "engine.h"

class Renderer : public QObject {
    Q_OBJECT

public:
    struct Job {
        std::shared_ptr<ik::Document> doc;
        QString pageId;
        double scale = 1;
        // part of the page in pixels; empty for the whole page
        QRect tile;
        // the asker's own name for it, handed back with the picture
        QString key;
    };

    static Renderer &instance();

    // Replaces what `owner` is waiting for. Lower `priority` goes first.
    void request(const void *owner, int priority, QVector<Job> jobs);
    // Drops everything `owner` asked for (it's going away).
    void forget(const void *owner);
    void stop();

signals:
    // In the window's thread. A null image means it couldn't be drawn.
    void drawn(const void *owner, const QString &key, const QImage &image);

private:
    Renderer();
    ~Renderer() override;
    void run();

    struct Queue {
        const void *owner;
        int priority;
        QVector<Job> jobs;
    };

    std::mutex mutex;
    std::condition_variable wake;
    QVector<Queue> queues;
    // what's being drawn right now, so a new list can call it off
    const void *busyOwner = nullptr;
    QString busyKey;
    ik::Cancel *busyCancel = nullptr;
    bool stopping = false;
    std::thread worker;
};
