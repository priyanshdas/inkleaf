# InkLeaf PDF desktop app

The Windows and Linux app, in Rust on [GPUI](https://gpui.rs) (the UI
framework from the Zed editor), calling the engine in `../engine`
directly. It looks like 3.x: the green title bar with a tab for each PDF,
the ribbon, the pages, the status bar, in Instrument Sans with 3.x's
Lucide icons. The buttons and boxes are InkLeaf's own, drawn with GPUI.

## Building on Windows

You need Rust (the version in `rust-toolchain.toml` installs itself),
Visual Studio 2022 or its Build Tools with "Desktop development with C++"
(for the linker and the Windows SDK), and Node. In PowerShell, from the
repo folder:

```powershell
node tools/fetch-pdfium.mjs
cargo run -p inkleaf-desktop
```

Run them one at a time. Skip the first if `third_party\pdfium\win-x64` is
there already. The first build takes a while (GPUI is big); later ones
only rebuild what changed. A PDF to open can go on the end:
`cargo run -p inkleaf-desktop -- "C:\path\to\file.pdf"`.

The program ends up in `target\debug\inkleaf-pdf.exe`, with `pdfium.dll`
next to it, so it also starts from a double click. For the small, fast
build to hand out, use `cargo build -p inkleaf-desktop --release` (much
slower to build) and find it in `target\release`.

## Building on Linux

```sh
sudo apt install libxkbcommon-dev libxkbcommon-x11-dev libwayland-dev libvulkan-dev libfontconfig-dev libx11-xcb-dev libxcb-xkb-dev libxcb-randr0-dev
node tools/fetch-pdfium.mjs
cargo run -p inkleaf-desktop
```

## How it's put together

| File | What it does |
|---|---|
| `main.rs` | Starts PDFium, loads the font and settings, opens the window |
| `workspace.rs` | The window: tabs, ribbon, pages, status bar; runs every command |
| `titlebar.rs` | The green bar, the folder-style document tabs, the window buttons |
| `ribbon.rs` | The ribbon, with 3.x's tabs and groups |
| `welcome.rs` | The start screen and the recent files |
| `pageview.rs` | The pages of one document: layout, zoom, scrolling, drawing them in the background |
| `document.rs` | One open PDF: the engine's editor and its page list |
| `commands.rs` | Every command by name, as 3.x's `data-command`; all buttons point at these |
| `theme.rs` | 3.x's colours, light and dark |
| `settings.rs` | What's remembered between runs (theme, ribbon tab, recent files) |
| `ui.rs` | Icons, tooltips, the built-in files and the font |
| `build.rs` | Builds the icons and fonts in, puts PDFium next to the program, adds the Windows icon |
