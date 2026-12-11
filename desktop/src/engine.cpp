// SPDX-License-Identifier: GPL-3.0-or-later

#include "engine.h"

#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QHash>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMutexLocker>
#include <QSaveFile>
#include <QUuid>

namespace ik {

namespace {

QJsonValue takeJson(char *text) {
    if (!text) return {};
    const QByteArray bytes(text);
    ik_string_free(text);
    // the engine's JSON can be an array or an object at the top
    const QJsonDocument doc = QJsonDocument::fromJson("[" + bytes + "]");
    return doc.array().isEmpty() ? QJsonValue() : doc.array().first();
}

// User space (y up, inside `view`) to the page as shown: turned `rotation`
// degrees clockwise, origin top-left, y down.
QTransform shownFrom(const QRectF &view, int rotation) {
    const double x0 = view.left(), y0 = view.top(), x1 = view.right(), y1 = view.bottom();
    // QRectF's "top" is the smaller y here, which in PDF terms is the bottom edge
    switch (rotation) {
    case 90:  // the left edge becomes the top
        return QTransform(0, 1, 1, 0, -y0, -x0);
    case 180:
        return QTransform(-1, 0, 0, 1, x1, -y0);
    case 270:  // the right edge becomes the top
        return QTransform(0, -1, -1, 0, y1, x1);
    default:
        return QTransform(1, 0, 0, -1, -x0, y1);
    }
}

}  // namespace

bool start(QString *error) {
    QString library;
#ifdef Q_OS_WIN
    library = QDir(QCoreApplication::applicationDirPath()).filePath("pdfium.dll");
#else
    library = QDir(QCoreApplication::applicationDirPath()).filePath("libpdfium.so");
#endif
    if (!QFileInfo::exists(library)) library.clear();  // let the engine look for itself
    const QByteArray path = QDir::toNativeSeparators(library).toUtf8();
    if (ik_start(library.isEmpty() ? nullptr : path.constData()) == IK_OK) return true;
    if (error) *error = lastError();
    return false;
}

QString lastError() {
    const char *text = ik_last_error();
    return text ? QString::fromUtf8(text) : QString();
}

std::shared_ptr<Document> Document::open(const QString &path, const AskPassword &ask, QString *error) {
    QFile file(path);
    if (!file.open(QIODevice::ReadOnly)) {
        *error = file.errorString();
        return nullptr;
    }
    QByteArray data = file.readAll();
    file.close();

    // a protected file is unlocked first; the editor works on the plain copy
    IkInspection inspection{};
    if (ik_file_inspect(reinterpret_cast<const uint8_t *>(data.constData()), data.size(), &inspection) == IK_OK
        && inspection.encrypted) {
        QString password;
        bool again = false;
        if (!inspection.opens_without_password) {
            password = ask(false);
            if (password.isEmpty()) {
                error->clear();
                return nullptr;
            }
        }
        for (;;) {
            IkBytes plain{};
            const QByteArray word = password.toUtf8();
            const int status = ik_file_decrypt(reinterpret_cast<const uint8_t *>(data.constData()), data.size(),
                                               word.constData(), &plain);
            if (status == IK_OK) {
                data = QByteArray(reinterpret_cast<const char *>(plain.data), qsizetype(plain.len));
                ik_bytes_free(plain);
                break;
            }
            if (status != IK_ERR_PASSWORD) {
                *error = lastError();
                return nullptr;
            }
            again = true;
            password = ask(again);
            if (password.isEmpty()) {
                error->clear();
                return nullptr;
            }
        }
    }

    const QFileInfo info(path);
    const QByteArray name = info.fileName().toUtf8();
    const QByteArray where = QDir::toNativeSeparators(info.absoluteFilePath()).toUtf8();
    int code = IK_OK;
    IkEditor *editor = ik_editor_open(reinterpret_cast<const uint8_t *>(data.constData()), data.size(),
                                      name.constData(), where.constData(), &code);
    if (!editor) {
        *error = lastError();
        return nullptr;
    }

    std::shared_ptr<Document> doc(new Document);
    doc->editor = editor;
    doc->name_ = info.fileName();
    doc->path_ = info.absoluteFilePath();
    doc->protected_ = inspection.encrypted;
    doc->readPages();
    return doc;
}

Document::~Document() {
    QMutexLocker hold(&lock);
    ik_editor_free(editor);
}

void Document::readPages() {
    // each source page's visible box and own turn
    struct SourcePage {
        QRectF view;
        int rotate = 0;
    };
    QHash<QString, QVector<SourcePage>> sources;
    for (const QJsonValue &s : takeJson(ik_editor_sources(editor)).toArray()) {
        QVector<SourcePage> list;
        for (const QJsonValue &p : s["pages"].toArray()) {
            const QJsonArray v = p["view"].toArray();
            const QRectF view(QPointF(v[0].toDouble(), v[1].toDouble()), QPointF(v[2].toDouble(), v[3].toDouble()));
            list.push_back({view.normalized(), p["rotate"].toInt()});
        }
        sources.insert(s["id"].toString(), list);
    }

    pages_.clear();
    for (const QJsonValue &ref : takeJson(ik_editor_pages(editor)).toArray()) {
        const SourcePage source = sources.value(ref["src"].toString()).value(ref["index"].toInt());
        Page page;
        page.id = ref["id"].toString();
        page.view = source.view;
        if (ref["crop"].isObject()) {
            const QJsonValue c = ref["crop"];
            page.view = QRectF(c["x"].toDouble(), c["y"].toDouble(), c["w"].toDouble(), c["h"].toDouble());
        }
        page.rotation = ((source.rotate + ref["rotation"].toInt()) % 360 + 360) % 360;
        page.size = page.rotation % 180 ? page.view.size().transposed() : page.view.size();
        page.toShown = shownFrom(page.view, page.rotation);
        pages_.push_back(page);
    }
}

int Document::indexOf(const QString &pageId) const {
    for (int i = 0; i < pages_.size(); ++i)
        if (pages_[i].id == pageId) return i;
    return -1;
}

QImage Document::draw(const QString &pageId, double scale, const QRect &tile, const Cancel *cancel) {
    const QByteArray id = pageId.toUtf8();
    IkBitmap bitmap{};
    {
        QMutexLocker hold(&lock);
        const int status = ik_editor_draw(editor, id.constData(), scale, tile.x(), tile.y(), tile.width(),
                                          tile.height(), IK_BGRA, 0, cancel ? cancel->get() : nullptr, &bitmap);
        if (status != IK_OK || !bitmap.pixels) return {};
    }
    // the engine's pixels are freed with the image (it needs the size back to free them)
    auto *owned = new IkBitmap(bitmap);
    return QImage(
        bitmap.pixels, int(bitmap.width), int(bitmap.height), int(bitmap.width) * 4, QImage::Format_RGB32,
        [](void *held) {
            auto *b = static_cast<IkBitmap *>(held);
            ik_bitmap_free(*b);
            delete b;
        },
        owned);
}

namespace {

QVector<QPolygonF> quadsFrom(const QJsonValue &list) {
    QVector<QPolygonF> out;
    for (const QJsonValue &quad : list.toArray()) {
        QPolygonF polygon;
        for (const QJsonValue &corner : quad.toArray())
            polygon << QPointF(corner[0].toDouble(), corner[1].toDouble());
        out.push_back(polygon);
    }
    return out;
}

}  // namespace

QVector<Match> Document::find(const QString &query, bool matchCase) {
    const QByteArray q = query.toUtf8();
    QJsonValue found;
    {
        QMutexLocker hold(&lock);
        found = takeJson(ik_editor_find(editor, q.constData(), matchCase ? 1 : 0));
    }
    QVector<Match> out;
    for (const QJsonValue &m : found.toArray()) out.push_back({m["pageId"].toString(), quadsFrom(m["quads"])});
    return out;
}

QVector<QRectF> Document::charBoxes(const QString &pageId) {
    QMutexLocker hold(&lock);
    auto cached = charCache.constFind(pageId);
    if (cached != charCache.cend()) return *cached;
    QVector<QRectF> boxes;
    IkText *text = nullptr;
    const QByteArray id = pageId.toUtf8();
    if (ik_editor_text(editor, id.constData(), &text) == IK_OK && text) {
        const size_t n = ik_text_count(text);
        const IkChar *chars = ik_text_chars(text);
        boxes.reserve(qsizetype(n));
        for (size_t i = 0; i < n; ++i) {
            const IkChar &c = chars[i];
            boxes.push_back(QRectF(QPointF(c.left, c.bottom), QPointF(c.right, c.top)).normalized());
        }
        ik_text_free(text);
    }
    charCache.insert(pageId, boxes);
    return boxes;
}

int Document::textLength(const QString &pageId) { return int(charBoxes(pageId).size()); }

int Document::caretAt(const QString &pageId, const QPointF &point) {
    const QByteArray id = pageId.toUtf8();
    int caret = -1;
    QMutexLocker hold(&lock);
    return ik_editor_caret_at(editor, id.constData(), point.x(), point.y(), &caret) == 1 ? caret : -1;
}

bool Document::wordAt(const QString &pageId, const QPointF &point, int *start, int *end) {
    const QByteArray id = pageId.toUtf8();
    QMutexLocker hold(&lock);
    return ik_editor_word_at(editor, id.constData(), point.x(), point.y(), start, end) == 1;
}

QString Document::selectedText(const QString &pageId, int from, int to) {
    const QByteArray id = pageId.toUtf8();
    QMutexLocker hold(&lock);
    char *text = ik_editor_selected_text(editor, id.constData(), from, to);
    if (!text) return {};
    QString out = QString::fromUtf8(text);
    ik_string_free(text);
    return out;
}

QVector<QPolygonF> Document::selectionQuads(const QString &pageId, int from, int to) {
    const QByteArray id = pageId.toUtf8();
    QMutexLocker hold(&lock);
    return quadsFrom(takeJson(ik_editor_selection_quads(editor, id.constData(), from, to)));
}

QByteArray Document::save(QString *error) {
    IkBytes bytes{};
    QMutexLocker hold(&lock);
    if (ik_editor_save(editor, nullptr, &bytes, nullptr) != IK_OK) {
        if (error) *error = lastError();
        return {};
    }
    QByteArray out(reinterpret_cast<const char *>(bytes.data), qsizetype(bytes.len));
    ik_bytes_free(bytes);
    return out;
}

bool Document::saveTo(const QString &target, QString *error) {
    IkBytes bytes{};
    IkSavePoint *point = nullptr;
    {
        QMutexLocker hold(&lock);
        point = ik_editor_save_point(editor);
        if (ik_editor_save(editor, nullptr, &bytes, nullptr) != IK_OK) {
            if (error) *error = lastError();
            ik_save_point_free(point);
            return false;
        }
    }
    // the new file is written beside the old one and swapped in only when complete
    QSaveFile file(target);
    const bool written = file.open(QIODevice::WriteOnly)
                         && file.write(reinterpret_cast<const char *>(bytes.data), qint64(bytes.len)) == qint64(bytes.len)
                         && file.commit();
    ik_bytes_free(bytes);
    if (!written) {
        if (error) *error = file.errorString();
        ik_save_point_free(point);
        return false;
    }
    const QFileInfo info(target);
    {
        QMutexLocker hold(&lock);
        const QByteArray name = info.fileName().toUtf8();
        const QByteArray where = QDir::toNativeSeparators(info.absoluteFilePath()).toUtf8();
        ik_editor_mark_saved(editor, name.constData(), where.constData(), point);
    }
    ik_save_point_free(point);
    name_ = info.fileName();
    path_ = info.absoluteFilePath();
    return true;
}

QJsonArray Document::marks(const QString &pageId) {
    const QByteArray id = pageId.toUtf8();
    QMutexLocker hold(&lock);
    return takeJson(ik_editor_marks(editor, id.constData())).toArray();
}

namespace {
QByteArray compact(const QJsonObject &o) { return QJsonDocument(o).toJson(QJsonDocument::Compact); }
}  // namespace

bool Document::addMark(const QString &pageId, const QJsonObject &mark) {
    const QByteArray id = pageId.toUtf8(), json = compact(mark);
    QMutexLocker hold(&lock);
    return ik_editor_add_mark(editor, id.constData(), json.constData()) > 0;
}

bool Document::updateMark(const QString &pageId, const QJsonObject &mark) {
    const QByteArray id = pageId.toUtf8(), json = compact(mark);
    QMutexLocker hold(&lock);
    return ik_editor_update_mark(editor, id.constData(), json.constData()) > 0;
}

bool Document::removeMark(const QString &pageId, const QString &markId) {
    const QByteArray id = pageId.toUtf8(), mark = markId.toUtf8();
    QMutexLocker hold(&lock);
    return ik_editor_remove_mark(editor, id.constData(), mark.constData()) > 0;
}

void Document::commit() {
    QMutexLocker hold(&lock);
    ik_editor_commit(editor);
}

void Document::revert() {
    QMutexLocker hold(&lock);
    ik_editor_revert(editor);
}

bool Document::undo() {
    QMutexLocker hold(&lock);
    return ik_editor_undo(editor) > 0;
}

bool Document::redo() {
    QMutexLocker hold(&lock);
    return ik_editor_redo(editor) > 0;
}

QSizeF Document::measureText(const QJsonObject &style) {
    const QByteArray json = compact(style);
    double w = 0, h = 0;
    if (ik_text_measure(json.constData(), &w, &h) != IK_OK) return {};
    return {w, h};
}

QString Document::newMarkId() {
    // unique within the document and across sessions, short enough to read in a file
    return "m" + QUuid::createUuid().toString(QUuid::Id128).left(12);
}

bool Document::canUndo() {
    QMutexLocker hold(&lock);
    return ik_editor_can_undo(editor) == 1;
}

bool Document::canRedo() {
    QMutexLocker hold(&lock);
    return ik_editor_can_redo(editor) == 1;
}

bool Document::isDirty() {
    QMutexLocker hold(&lock);
    return ik_editor_is_dirty(editor) == 1;
}

}  // namespace ik
