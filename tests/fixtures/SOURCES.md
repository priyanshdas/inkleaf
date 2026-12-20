# Where the test files come from

Most files here are made by `tests/make_fixtures.py`. The ones below aren't.

- `objects.pdf`: one page with a line of text, an embedded picture, a filled
  rectangle and a shading fill, for the Edit object tests. `tests/fixtures-src/objects.mjs`
  writes it without any dependency (`node tests/fixtures-src/objects.mjs`);
  `objects()` in `tests/make_fixtures.py` draws the same page with reportlab.

- `xfa-imm1344e.pdf`: IMM 1344, "Application to Sponsor, Sponsorship
  Agreement and Undertaking", a filled-in sample of an XFA form by
  Immigration, Refugees and Citizenship Canada. It's a real government form
  that is free to use but not to be sold, as printed at the bottom of each
  page. The copy here is `test/pdfs/xfa_filled_imm1344e.pdf` from the pdf.js
  project (https://github.com/mozilla/pdf.js), where it's used for the same
  kind of test. The names and answers in it are made up.
