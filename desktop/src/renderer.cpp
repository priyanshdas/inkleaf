// SPDX-License-Identifier: GPL-3.0-or-later

#include "renderer.h"

#include <algorithm>

Renderer &Renderer::instance() {
    static Renderer *one = new Renderer;  // lives as long as the program
    return *one;
}

Renderer::Renderer() {
    qRegisterMetaType<const void *>("const void*");
    worker = std::thread([this] { run(); });
}

Renderer::~Renderer() { stop(); }

void Renderer::stop() {
    {
        std::lock_guard hold(mutex);
        if (stopping) return;
        stopping = true;
        queues.clear();
        if (busyCancel) busyCancel->set();
    }
    wake.notify_all();
    if (worker.joinable()) worker.join();
}

void Renderer::request(const void *owner, int priority, QVector<Job> jobs) {
    {
        std::lock_guard hold(mutex);
        auto it = std::find_if(queues.begin(), queues.end(), [&](const Queue &q) { return q.owner == owner; });
        if (it == queues.end()) {
            queues.push_back({owner, priority, {}});
            it = queues.end() - 1;
        }
        // what's on the way already doesn't need asking for again
        if (busyOwner == owner) {
            const bool stillWanted = std::any_of(jobs.begin(), jobs.end(), [&](const Job &j) { return j.key == busyKey; });
            jobs.erase(std::remove_if(jobs.begin(), jobs.end(), [&](const Job &j) { return j.key == busyKey; }), jobs.end());
            if (!stillWanted && busyCancel) busyCancel->set();
        }
        it->jobs = std::move(jobs);
        it->priority = priority;
        std::stable_sort(queues.begin(), queues.end(), [](const Queue &a, const Queue &b) { return a.priority < b.priority; });
    }
    wake.notify_one();
}

void Renderer::forget(const void *owner) {
    std::lock_guard hold(mutex);
    queues.erase(std::remove_if(queues.begin(), queues.end(), [&](const Queue &q) { return q.owner == owner; }),
                 queues.end());
    if (busyOwner == owner && busyCancel) busyCancel->set();
}

void Renderer::run() {
    for (;;) {
        Job job;
        const void *owner = nullptr;
        ik::Cancel cancel;
        {
            std::unique_lock hold(mutex);
            wake.wait(hold, [this] {
                return stopping || std::any_of(queues.begin(), queues.end(), [](const Queue &q) { return !q.jobs.isEmpty(); });
            });
            if (stopping) return;
            for (Queue &q : queues) {
                if (q.jobs.isEmpty()) continue;
                job = q.jobs.takeFirst();
                owner = q.owner;
                break;
            }
            busyOwner = owner;
            busyKey = job.key;
            busyCancel = &cancel;
        }

        const QImage image = job.doc->draw(job.pageId, job.scale, job.tile, &cancel);
        job.doc.reset();  // a closed tab's document goes here, not in the window's thread

        {
            std::lock_guard hold(mutex);
            busyOwner = nullptr;
            busyKey.clear();
            busyCancel = nullptr;
            if (stopping) return;
        }
        emit drawn(owner, job.key, image);
    }
}
