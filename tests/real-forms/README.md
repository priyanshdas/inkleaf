# Real forms for testing

Put real XFA forms here (the kind governments, tax offices and banks use)
and run:

```sh
ONLY=realforms xvfb-run -a node tests/smoke.mjs     # Linux
```

or set `REAL_FORMS` to another folder. Each form is opened, filled (text,
numbers, tick boxes and lists, on every page), saved, checked with qpdf,
opened again to see every answer came back, and saved as a regular PDF to
check the answers are there as text. IMM 1344 from `tests/fixtures/` always
runs, even when this folder is empty.

The PDFs themselves aren't kept in the repository (see `.gitignore` here),
since many forms can be used freely but not passed on. Add a line below for
each form you test with, saying where it came from, so others can get the
same copy.

## Forms tested so far

| File | Form | From |
| --- | --- | --- |
| `../fixtures/xfa-imm1344e.pdf` | IMM 1344, Application to Sponsor (Canada) | pdf.js test files |
| `xfa-purchase-order.pdf` | Adobe's sample purchase order (add rows, totals, a bind-none section) | iText examples: `itext/itext-publications-examples-java`, `src/main/resources/pdfs/purchase_order.pdf` |
| `xfa-invoice.pdf` | Invoice (number boxes, a message when it opens) | the same repository, `src/main/resources/pdf/xfa/invoice.pdf` |
