// SPDX-License-Identifier: GPL-3.0-or-later

#include "styles.h"

#include <QJsonDocument>
#include <QSettings>

namespace {

// 3.x's DEFAULT_STYLES
QJsonObject defaults() {
    return QJsonObject{
        {"pen", QJsonObject{{"color", "#1d3f91"}, {"width", 2}, {"opacity", 1}}},
        {"highlight", QJsonObject{{"color", "#ffe169"}}},
        {"shape", QJsonObject{{"color", "#d1345b"}, {"width", 2}, {"fill", QJsonValue::Null}}},
        {"line", QJsonObject{{"color", "#d1345b"}, {"width", 2}}},
        {"text", QJsonObject{{"font", "sans"}, {"size", 14}, {"color", "#1a1a1a"}, {"bold", false}, {"italic", false},
                             {"underline", false}, {"align", "left"}, {"opacity", 1}}},
        {"whiteout", QJsonObject{{"color", "#ffffff"}}},
        {"redact", QJsonObject{{"color", "#000000"}}},
    };
}

}  // namespace

const QStringList Styles::inkColours = {"#1a1a1a", "#1d3f91", "#2b7bd6", "#1f8a5b", "#d1345b", "#e8590c", "#7c3aed", "#ffffff"};
const QStringList Styles::highlightColours = {"#ffe169", "#b8f28b", "#9fe3ff", "#ffb3d1", "#ffc37a"};
const QList<double> Styles::widths = {0.5, 1, 2, 4, 8};

Styles &Styles::instance() {
    static Styles *one = new Styles;
    return *one;
}

Styles::Styles() {
    groups = defaults();
    // what was saved last time, laid over the defaults (so new settings get theirs)
    const QJsonObject saved = QJsonDocument::fromJson(QSettings().value("styles").toByteArray()).object();
    for (auto it = groups.begin(); it != groups.end(); ++it) {
        QJsonObject group = it->toObject();
        const QJsonObject mine = saved[it.key()].toObject();
        for (auto v = mine.begin(); v != mine.end(); ++v) group[v.key()] = v.value();
        *it = group;
    }
}

void Styles::set(const QString &name, const QString &key, const QJsonValue &value) {
    QJsonObject group = groups[name].toObject();
    group[key] = value;
    groups[name] = group;
    save();
    emit changed(name);
}

void Styles::setGroup(const QString &name, const QJsonObject &values) {
    QJsonObject group = groups[name].toObject();
    for (auto it = values.begin(); it != values.end(); ++it)
        if (group.contains(it.key())) group[it.key()] = it.value();
    groups[name] = group;
    save();
    emit changed(name);
}

void Styles::save() { QSettings().setValue("styles", QJsonDocument(groups).toJson(QJsonDocument::Compact)); }

QString Styles::groupFor(const QString &t) {
    if (t == "pen" || t == "ink") return "pen";
    if (t == "highlight") return "highlight";
    if (t == "rect" || t == "ellipse") return "shape";
    if (t == "line" || t == "arrow") return "line";
    if (t == "text" || t == "replace" || t == "edit-text") return "text";
    if (t == "whiteout") return "whiteout";
    if (t == "redact") return "redact";
    return {};
}
