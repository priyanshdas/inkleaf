# Plan for Claude — Inkleaf fork features: Quick Access Toolbar + Edit Object

> **How to use this file:** Claude (connected to this repo) — treat everything below
> the next heading as your task specification. Work from it directly; the file
> references below were verified against this repo at v3.4.1.

---

## 📋 HANDOFF TO CLAUDE — read this first

**Repo:** `ASDW22A/inkleaf` (fork of `priyanshdas/inkleaf`), Electron + TypeScript PDF editor, GPL-3.0. Node 22. Local app code in `src/renderer/`, main process in `src/main/`, shared types in `src/shared/`. Rust core in `core/` — **do not touch it** unless a step explicitly says so.

**Your two features, in order. Ship as two separate PRs, one branch each:** `feat/quick-access-toolbar`, then `feat/edit-object`. Never mix them in one PR.

**Ground rules (breaking these breaks upstream sync later):**

1. No new dependencies — use what's installed (`pdf-lib`, `pdfjs-dist`, lucide icons via `src/renderer/ui.ts`, existing `h()`/`icon()` helpers).
2. Every new `.ts` file starts with `// SPDX-License-Identifier: GPL-3.0-or-later`.
3. All user-visible strings via `t()`/`msg()` from `src/shared/i18n.ts`; add keys to `src/renderer/i18n/strings.json` (English only — other locales fall back).
4. Keep diffs in shared files (`app.ts`, `index.html`, `styles.css`) **small and additive** — append new CSS in a marked section at the end of `styles.css`; no reformatting. This fork must keep auto-merging upstream releases.
5. `npm run typecheck` and `npm test` green before opening each PR. Follow `CONTRIBUTING.md`.

**Key architecture facts you must reuse, not reinvent:**

- Buttons everywhere carry `data-command="<AppCommand>"`, `data-menu="<name>"`, or `data-tool="<Tool>"`. Clicks are handled by **one delegated handler in `app.ts`** (`closest('[data-tool]')` etc.), and pressed/disabled state is synced by querying all `[data-command]` buttons. If your buttons use these attributes, they work for free.
- Two layouts exist: classic (`index.html` titlebar + commandbar + rail) and Ribbon (`src/renderer/ribbon.ts`, tabs→groups→buttons). The **titlebar is present in both** — that's where Feature 1 lives.
- Settings persist as `localStorage` keys like `inkleaf.author`, `inkleaf.shortcuts` (see `shortcuts.ts`).
- The `Tool` union is in `src/renderer/types.ts`; adding a tool forces compile errors until you add entries in `inspector.ts` (`Record<Tool, ToolInfo>`) — that's intentional, follow it.
- Existing text editing: `edit-text` tool → `ReplaceAnnot` (cover + replacement) → original removed at save via the Rust redact job (`exporter.ts` `redactionJobs()` → `core/src/redact.rs`). Reuse this; don't build a second text pipeline.
- Native PDF page content is **not** made of Annots — only user-added marks are. `pdf-structure.ts` already enumerates text via `page.getOperatorList()` (pdf.js ops). That's your enumeration path for Feature 2.

---

## Feature 1 — Quick Access Toolbar (Foxit-style, top of window)

**UX (match Foxit):** a slim icon strip in the titlebar, left of the document tabs. Any ribbon/rail/commandbar button can be added: right-click it → *"Add to Quick Access Toolbar"* (or *Remove…* if already there). A customize view (QAT dropdown arrow → *Customize…*) lists all available commands with checkboxes, reorder (↑/↓ buttons are fine — no drag-and-drop library), remove, and *Reset to defaults*.

**Steps:**

1. **New file `src/renderer/qat.ts`** exporting: `loadQat(): QatItem[]`, `saveQat(items)`, `renderQat(host)`, `togglePinned(item)`, `isPinned(item)`, `openCustomize()`. `QatItem = { kind: 'command'|'tool'|'menu', id: string }`, persisted under `localStorage['inkleaf.qat.v1']` as JSON.
2. **Catalog:** build it by scanning the live DOM for `[data-command]`, `[data-tool]`, `[data-menu]` buttons after the ribbon renders; dedupe by kind+id; label/icon from the source button (clone its `<i data-icon>` + `title`). No hand-maintained list — future upstream buttons appear automatically. Dynamic menu contents are out of scope for v1.
3. **Defaults** (only when no stored setting exists): Save, Undo, Redo, Print. Foxit-parity, nothing clever.
4. **`index.html`:** add `<div id="qat" class="qat"></div>` inside `#titlebar`, after `#brand`, before `#tabs`. QAT buttons get the same `data-*` attributes as their source — rendering is just cloning attribute + icon; clicks flow through the existing `app.ts` delegated handler untouched.
5. **`app.ts`:** call `renderQat()` on startup and after any pin/unpin; add ONE `contextmenu` listener (delegated, same pattern as the click handler) that, when the target is a `[data-command]/[data-tool]/[data-menu]` button, opens the existing menu helper from `ui.ts` with *Add/Remove from Quick Access Toolbar*. Exclude QAT's own buttons from the context menu (right-click there = Remove + Customize).
6. **Overflow:** when the strip doesn't fit, extra items collapse into a `»` dropdown reusing `ui.ts` menu. Keep it simple: measure `host.scrollWidth > host.clientWidth`.
7. **Classic layout:** QAT sits in the titlebar so it works in both layouts with zero extra code. Do not modify `ribbon.ts` button definitions.
8. **`styles.css`:** append a `/* Quick Access Toolbar (fork) */` section — icon buttons matching `.cmd` sizing, pinned-state not needed (icon-only, tooltip = source button's `title`).

**Acceptance:** right-click Save in ribbon → Add → appears in titlebar immediately → click works → restart app → still there → remove via right-click → Reset restores defaults → works identically in classic layout → `typecheck` + `npm test` pass. Add a smoke case in `tests/smoke.mjs` seeding `inkleaf.qat.v1` and asserting the buttons render.

---

## Feature 2 — Edit Object (Foxit PDF Editor-style)

**UX (match Foxit):** a new *Edit Object* tool. On pages it selects **native PDF objects** (not your marks): text blocks, images, vector shapes, shading fills — with a filter dropdown: **All / Text / Images / Shapes / Shading** (multi-toggle chips in the Inspector + a ribbon group). Click to select (bounding box + handles like existing Annot selection), Tab/Shift+Tab cycles objects, Esc deselects. Right-side Inspector shows per-type properties and actions.

**Phasing — do E1 first, PR it, then E2/E3 as follow-ups. Do not attempt all at once.**

### E1 — Enumerate + select + safe operations (shippable alone)

1. **New file `src/renderer/object-scan.ts`:** `scanPageObjects(page): PageObject[]` using `page.getOperatorList()` (pattern already in `pdf-structure.ts: pieces()`). Track the graphics-state stack (`save`/`restore`/`transform` ops) to maintain the CTM; convert pdf.js coordinates to page points by reusing the viewport-transform helpers in `viewer.ts`/`render.ts` — find them, don't invent new math.
   - `PageObject = { kind: 'text'|'image'|'shape'|'shading', box: Box, opIndex: number, subtype?: string }`
   - **Text:** group `showText` ops via existing `text-finder.ts` (`textRuns`, `runAt`) into line boxes.
   - **Image:** `paintImageXObjectWithTransform` (transform arg gives the box directly) + `paintInlineImageXObject` (flag `inline: true`, select-only in E1).
   - **Shape:** path-construction ops (`rectangle`, `moveTo`, `lineTo`, `curveTo`, `closePath`) terminated by a paint op (`fill`, `stroke`, `fillStroke`, `eoFill`…): bbox from path points × CTM.
   - **Shading:** `shFill` op → bbox = current clipping path if any, else page box flagged `approx: true`.
   - Top-level page content stream only. Objects inside Form XObjects/patterns are **listed as detected-but-unavailable** (greyed, tooltip "inside a group") — Foxit has the same limitation.
2. **Plumbing (compiler will force each step):** add `'object'` to `Tool` in `types.ts` → `inspector.ts` TOOLS entry (*"Edit Object — click a text block, image, shape or shading to select it"*) → rail button in `index.html` (`data-tool="object"`, icon: pick an existing lucide name in `ui.ts`, e.g. `box-select`) → shortcut in `shortcuts.ts` (note: `O` is taken by Ellipse — pick an unused letter and verify against the registry) → pointer handling in `editor.ts` following the existing `Drag` union pattern (new drag kind `object-move` only in E2; E1 needs click-hit-test only) → selection overlay drawn in `render.ts` reusing existing selected-Annot handle styles.
3. **E1 operations — reuse existing machinery, no content-stream surgery yet:**
   - **Text →** hand off to the existing `edit-text` flow (`ReplaceAnnot` + redact-on-save). Zero new export code.
   - **Delete (image/shape/shading) →** create a redact-style job so the object is *actually removed from the file* on save: mirror `exporter.ts` `redactionJobs()` — new `objectJobs()` producing Rust `RedactJob`s (box) consumed by the same core redact path. This is true deletion, not a white cover. (Foxit deletes the object; a whiteout ≠ delete.)
   - **Replace image →** pdf-lib: re-embed replacement image and swap into the XObject at export, keeping the scanned box. New job type alongside `redactionJobs()` in `exporter.ts`; re-derive objects from pdf-lib's content-stream op order at export and match by `opIndex + kind`.
   - **Properties panel (read-only in E1):** type, x/y/width/height, image dimensions/colourspace when known. Actions shown: Replace (images), Delete (all), Edit text (text).
4. **Identity warning (critical):** `opIndex` is session-ephemeral. Convert every user action into an Annot/job **immediately**; never persist `opIndex` in the document; re-scan after save/reload. If enumeration order can differ between pdf.js and pdf-lib on some file, fail safe: skip the op and tell the user (toast), never corrupt the file.

### E2 — Move / resize native images & shapes

Rewrite the matching operators in the content stream via pdf-lib (`PDFContentStream.getOperators()` + `replaceOps`, already used in `exporter.ts` via `pushOperators`): images = adjust the `cm` before the paint op; shapes = transform path coordinates by the CTM-relative delta. Only enable when the object came from a top-level stream with a pure translate/scale delta (no rotation/skew) — grey out otherwise with a reason tooltip. Every E2 op needs a round-trip test before it ships.

### E3 — Recolor & opacity (shapes/shading)

Rewrite the colour-setting ops (`setFillRGBColor` etc.) preceding the path, and shading-dict endpoint colours for `shFill`. Deferred until E1/E2 are proven — this is the easiest place to silently corrupt a file, so it goes last and behind per-object availability checks.

**Acceptance (E1):** fixture PDF containing a text line, an embedded image, a filled rectangle, and a shading fill → filter chips isolate each kind → click selects exactly that object with correct bbox → text edits via existing flow → delete removes the image from the saved file (verify with `qpdf`/`pypdf` that the XObject is gone, other objects byte-identical) → replace image keeps placement → undo (Ctrl+Z) still works for Annot-based ops → `typecheck` + `npm test` + new smoke cases pass. Add the fixture via `tests/fixtures-src/` + `tests/make_fixtures.py` pattern.

---

## PR checklist (both)

- [ ] Branch `feat/…` off `main`; small, additive diffs in shared files; fork-only CSS section appended, not interleaved
- [ ] New files have SPDX headers; no new dependencies; `core/` untouched
- [ ] All strings in `strings.json`; icons only from the existing lucide set
- [ ] `npm run typecheck` clean; `npm test` green; new smoke coverage for the feature
- [ ] Manual QA on Windows: both layouts (Feature 1), save → reopen → resave round-trip (Feature 2)
- [ ] PR description states: what upstream files were touched and why the diff is merge-safe
