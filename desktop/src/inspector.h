// SPDX-License-Identifier: GPL-3.0-or-later
// The properties panel on the right, as in 3.x's inspector.ts. It shows
// what the current tool will do and its settings (colour, width, font…),
// or, when a mark is selected, that mark's settings. A change restyles the
// selected mark and becomes the tool's setting for next time.

#pragma once

#include <QJsonObject>
#include <QWidget>

class Commands;
class QLabel;
class QVBoxLayout;

class Inspector : public QWidget {
    Q_OBJECT

public:
    Inspector(Commands &app, QWidget *parent = nullptr);

    void showTool(const QString &tool);
    void showMark(const QJsonObject &mark);  // empty: back to the tool

signals:
    // a setting changed; the selected mark (if any) should follow
    void restyle(const QJsonObject &values);
    void deleteMark();

private:
    void rebuild();
    void addColours(const QString &label, const QString &key, const QStringList &colours, bool none);
    void addWidths(const QString &key);
    void addOpacity();
    void addShapes();
    void addText();
    void set(const QString &key, const QJsonValue &value);
    QJsonObject values() const;

    Commands &commands;
    QString tool = "select";
    QJsonObject mark;  // the selected mark, or empty
    QString group;     // which group of settings is showing
    QLabel *title;
    QLabel *hint;
    QWidget *body;
    QVBoxLayout *bodyLayout;
};
