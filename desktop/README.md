# InkLeaf PDF desktop app

The Windows and Linux app, in C++ with Qt Widgets (Qt 6.12 LTS), on top of
the engine in `../engine`. It looks like 3.x: the green title bar with a tab
for each PDF, the ribbon or the classic toolbar and rail, the sidebar and
the properties panel, in Instrument Sans with 3.x's Lucide icons.

## Building on Windows

You need Qt 6.12 (the "MSVC 2022 64-bit" part), Visual Studio 2022 or its
Build Tools with "Desktop development with C++", Rust, and Node. In
PowerShell, from the repo folder:

```powershell
node tools/fetch-pdfium.mjs        # once; skip it if third_party\pdfium\win-x64 is there
$env:Path = "C:\Qt\Tools\CMake_64\bin;" + $env:Path
cmake -S desktop -B build\desktop -G "Visual Studio 17 2022" -A x64 -DCMAKE_PREFIX_PATH="C:\Qt\6.12.1\msvc2022_64"
cmake --build build\desktop --config Release
& "build\desktop\Release\InkLeaf PDF.exe"
```

Run them one at a time. The `$env:Path` line puts the CMake that came with
Qt within reach; it lasts for that PowerShell window only. Write the Qt
folder out in full (with its exact version): with two Qt versions
installed, a pattern like `6.12.*` matches both and CMake finds neither.
If a set-up step fails, delete `build\desktop` before trying again.

The build also builds the engine (with cargo) and puts the engine,
pdfium.dll and Qt's own DLLs next to the program, so it starts from a
double click too. The first build takes a few minutes; later ones only
rebuild what changed.

## Building on Linux

With Qt 6.12 from the Qt installer (or 6.8 or newer from your packages):

```sh
node tools/fetch-pdfium.mjs
cmake -S desktop -B build/desktop -G Ninja -DCMAKE_PREFIX_PATH=$HOME/Qt/6.12.1/gcc_64
cmake --build build/desktop
build/desktop/inkleaf-pdf
```

## How it's put together

| File | What it does |
|---|---|
| `main.cpp` | Starts Qt, loads the font and pdfium, opens the window |
| `engine.*` | A thin C++ face for the engine's C interface |
| `renderer.*` | Draws pages in the background, the visible ones first |
| `theme.*` | 3.x's colours (light and dark), the stylesheet, tinted icons |
| `commands.*` | Every command by name, as 3.x's `data-command`; all buttons point at these |
| `titlebar.*` | The green bar and the folder-style document tabs |
| `ribbon.*` | The ribbon, with 3.x's tabs and groups |
| `toolbars.*` | The classic command bar and rail, the status bar, the page and zoom boxes |
| `pageview.*` | The pages of one document: layout, zoom, tiles, scrolling |
| `thumbnails.*` | The sidebar's page thumbnails |
| `welcome.*` | The start screen and the recent files list |
| `mainwindow.*` | Puts it all together and wires the commands |

Buttons for things that aren't built yet are there but greyed out, so the
window has its full shape while the rest is filled in.

## Licences

Instrument Sans (`assets/fonts`) is under the SIL Open Font License
(`assets/fonts/OFL.txt`). The Lucide icons (`assets/icons`) are under the
ISC licence (`assets/icons/LICENSE`).
