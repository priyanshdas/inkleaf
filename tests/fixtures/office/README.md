# Office test files

- `letter.docx`, `occupancy.xlsx`, `review.pptx`, `rates.csv`, `notes.md`:
  3.x's own test files (made by its tests/make_fixtures.py).
- `handbook.docx`, `stock.xlsx`, `menu.pptx`: richer files made with
  python-docx, openpyxl and python-pptx, with lists, links, a picture,
  merged cells, styled cells, a hidden sheet, a wide sheet, groups, a table,
  shapes and a slide background.

The built-in converters' HTML for these was compared with what 3.x made of
them: mammoth 1.13.0 for Word, ExcelJS for Excel, and 3.x's pptx.ts.

- `handbook.pdf`: `handbook.docx` printed to PDF by LibreOffice, for the
  PDF to Word, Excel, PowerPoint and Markdown tests.
