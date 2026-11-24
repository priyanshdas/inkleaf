// SPDX-License-Identifier: GPL-3.0-or-later
// InkLeaf PDF for Windows and Linux.

#include <QApplication>
#include <QFontDatabase>
#include <QMessageBox>
#include <QStyleFactory>

#include "engine.h"
#include "mainwindow.h"
#include "renderer.h"
#include "theme.h"

int main(int argc, char *argv[]) {
    // scaled screens (125%, 150%) draw at their true size, not rounded
    QApplication::setHighDpiScaleFactorRoundingPolicy(Qt::HighDpiScaleFactorRoundingPolicy::PassThrough);
    QApplication app(argc, argv);
    QApplication::setOrganizationName("InkLeaf");
    QApplication::setApplicationName("InkLeaf PDF");
    QApplication::setApplicationVersion(QString::fromUtf8(ik_version()));
    QApplication::setWindowIcon(QIcon(":/assets/inkleaf.png"));
    // Fusion draws the same everywhere, and the stylesheet does the rest
    QApplication::setStyle(QStyleFactory::create("Fusion"));

    // Instrument Sans, as in 3.x; the second file has the accented letters
    for (const char *file : {"latin-normal", "latin-italic", "latin-ext-normal", "latin-ext-italic"})
        QFontDatabase::addApplicationFont(QString(":/assets/fonts/InstrumentSans-%1.ttf").arg(file));
    QFont font;
    font.setFamilies({"Instrument Sans", "Instrument Sans Ext"});
    font.setPixelSize(13);
    font.setHintingPreference(QFont::PreferNoHinting);
    QApplication::setFont(font);

    QString error;
    if (!ik::start(&error)) {
        QMessageBox::critical(nullptr, "InkLeaf PDF can’t start",
                              "The part that draws PDF pages (pdfium) couldn’t be loaded.\n\n" + error);
        return 1;
    }

    app.setStyleSheet(Theme::instance().styleSheet());

    MainWindow window;
    window.show();
    for (const QString &path : QApplication::arguments().mid(1)) window.openFile(path);

    const int status = app.exec();
    Renderer::instance().stop();
    return status;
}
