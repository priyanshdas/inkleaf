// SPDX-License-Identifier: GPL-3.0-or-later
// Printing: the document as it would be saved (every edit in it), each
// page drawn at the printer's own sharpness and fitted to the paper.

#pragma once

#include <QList>

#include <memory>

#include "engine.h"

class QWidget;

// Shows the print dialog and prints. `currentPage` (from 0) is for the
// dialog's "current page" choice.
void printDocument(QWidget *parent, const std::shared_ptr<ik::Document> &doc, int currentPage);

class QPrinter;

// The printing itself, without the dialog: the `pages` (from 0) of the PDF
// in `bytes` onto `printer`, with a progress window over `parent`.
// Returns false if it was cancelled or couldn't start.
bool printPages(QPrinter &printer, const QByteArray &bytes, const QList<int> &pages, QWidget *parent);
