// SPDX-License-Identifier: GPL-3.0-or-later
// The "current pen" for each kind of tool, as in 3.x's styles.ts: changing a
// colour while something is selected restyles it and becomes the default
// for the next one. Kept between runs.

#pragma once

#include <QJsonObject>
#include <QObject>
#include <QStringList>

class Styles : public QObject {
    Q_OBJECT

public:
    static Styles &instance();

    // pen, highlight, shape, line, text, whiteout, redact
    QJsonObject group(const QString &name) const { return groups.value(name).toObject(); }
    void set(const QString &name, const QString &key, const QJsonValue &value);
    void setGroup(const QString &name, const QJsonObject &values);

    // which group a tool or a kind of mark takes its look from
    static QString groupFor(const QString &toolOrType);

    // the swatches 3.x offers
    static const QStringList inkColours;
    static const QStringList highlightColours;
    static const QList<double> widths;

signals:
    void changed(const QString &group);

private:
    Styles();
    void save();
    QJsonObject groups;
};
