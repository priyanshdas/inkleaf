# Developing InkLeaf PDF

How to build, test and release InkLeaf PDF. For what the app does, see the
[README](../README.md). For how to send a change, see
[CONTRIBUTING.md](../CONTRIBUTING.md).

## Getting started

You need [Node.js](https://nodejs.org) 22 or newer.

```bash
npm install
npm start
```

That's it. The Rust core ships precompiled as `core/prebuilt/inkleaf_core.wasm`,
so you don't need Rust unless you change it.

## Building installers

Each platform's installer is best built on that platform:

```bash
npm run dist:win         # on Windows: NSIS installer + portable .exe
npm run dist:win:store   # on Windows: the Microsoft Store package (.appx)
npm run dist:mac         # on macOS:   .dmg + .zip, for Apple Silicon and Intel
npm run dist:linux       # on Linux:   AppImage + .deb (x64 and ARM) and .rpm (x64)
```

Output lands in `dist/`. `dist:win` makes an installer (`Inkleaf-Setup.exe`)
and a portable `.exe` that runs without installing. It can also be built on
Linux if Wine is installed. The Linux `.rpm` needs `rpmbuild`
(`sudo apt install rpm` on Ubuntu).

Which Linux file to download:

| You use | Download |
| --- | --- |
| Ubuntu, Debian, Mint, Pop!_OS | `.deb` (double-click to install) |
| Fedora, openSUSE, RHEL | `.rpm` |
| Anything else, or no install rights | `.AppImage` (make it executable, then run it) |

### Signing

Unsigned Windows builds trigger SmartScreen ("Windows protected your PC";
people click **More info → Run anyway**). Signing with a code-signing
certificate removes that warning and is worth doing before a public release.

On a Mac, apps from outside the App Store need to be signed with a
"Developer ID Application" certificate and notarised by Apple, or macOS
refuses to open them with a scary message. With an Apple Developer account:

1. In Xcode › Settings › Accounts (or at developer.apple.com › Certificates),
   create a **Developer ID Application** certificate.
2. In Keychain Access, export it with its private key as a `.p12` file and
   give it a password. Turn it into text with `base64 -i cert.p12 | pbcopy`.
3. At account.apple.com › Sign-In and Security › App-Specific Passwords,
   make a password for "Inkleaf notarisation".
4. Add these secrets to the repository (Settings › Secrets and variables ›
   Actions): `MAC_CERTIFICATE` (the base64 text), `MAC_CERTIFICATE_PASSWORD`,
   `APPLE_ID` (your developer account email), `APPLE_APP_SPECIFIC_PASSWORD`
   and `APPLE_TEAM_ID` (10 characters, shown at developer.apple.com ›
   Membership).

The release workflow then signs and notarises the Mac app automatically.
Until those secrets exist it still builds one, ad-hoc signed: it runs, but
people have to right-click › Open the first time, and it can't update
itself.

## Publishing an update

The installed app checks GitHub Releases for a newer version 15 seconds after
starting (and every six hours), downloads it in the background and offers a
restart. The portable `.exe` can't update itself; it says so if asked.

Updates come from the public repository `priyanshdas/inkleaf-releases` (see
`build.publish` in `package.json`), which holds only installers and update
files. GitHub Actions builds and publishes them for you:

1. Create the empty public repository `inkleaf-releases` on GitHub (once).
2. Make a fine-grained GitHub token with **Contents: read and write** on that
   repository, and add it to this repository's secrets as `RELEASES_TOKEN`
   (once).
3. For each release, raise `version` in `package.json` (for example to
   `2.4.1`), commit, then tag and push. Use the same number as
   `package.json`, with a `v` in front:

   ```bash
   git tag v2.4.1
   git push origin main v2.4.1
   ```

   `.github/workflows/release.yml` builds Windows, macOS and Linux installers
   and publishes them. Everyone on the installed version gets the update
   within a few hours.

To publish from your own computer instead, set `GH_TOKEN` and run
`npm run release:win` (or `npm run release` on each platform).

### Microsoft Store

The Store version doesn't update itself; Microsoft Store does that, and
"Check for updates" says so. Each release also needs a new Store submission:

1. The release workflow builds the Store package. Open the run on the
   **Actions** tab and download **Inkleaf-Microsoft-Store** from the bottom
   of its summary page (or build it yourself with `npm run dist:win:store`).
2. In [Partner Center](https://partner.microsoft.com/dashboard), open InkLeaf PDF,
   choose **Start update**, then **Packages**. Remove the old package, upload
   the new `.appx`, and submit.
3. Certification takes from a few hours to a few days. Store users then get
   the update automatically.

The Store only accepts a package with a higher version number than the last
one, so the version in `package.json` must always go up.

After a few PDFs are saved, the Store version asks once for a rating on the
Store, with a coffee link, ways to share InkLeaf PDF and a QR code for the
Android app. "Later" asks again much later, "Don't Ask Again" means never,
and nothing is sent anywhere unless a button is clicked
(`src/renderer/store-prompt.ts`; try it in development with
`INKLEAF_TEST_STORE=1`).

## The phone app

The Android app's screens are native, written in Kotlin with Jetpack Compose
(`mobile/android/ui`). The PDF itself is shown and edited by the same editor
as the desktop app, running underneath in a web view
([Capacitor](https://capacitorjs.com)) with its own buttons hidden: the
reader leaves its middle clear, and the page shows through there.

- `src/renderer/engine.ts` is the editor's side: the commands the native
  screens send it, and the state it reports back.
- `mobile/android/app/.../Engine.kt` is the native side, and
  `MainActivity.kt` puts the two together.
- `src/mobile/bridge.ts` gives the editor the phone's versions of the file,
  settings and link functions the desktop app gets from Electron.

- `PhoneFiles.kt` finds the PDFs on the phone, and reads and saves the ones
  the person opens. The editor reaches it through `PhonePlugin.kt`; it can't
  list anything, and is turned away from files that weren't opened from the
  list. Such a document's path starts with `phone:` (its own library's paths
  start with `library/`).

New screens should keep what `AccessibilityTest` checks: everything to press
has a name and is at least 48 dp (`press`, `choice` and `onOff` in `Parts.kt`
do most of it), heights grow with the text, and colours come from the theme,
which has a high-contrast version.

The native screens use the same translations as everything else: `tr("…")`
and `msg("…")` in the Kotlin files are picked up by `scripts/i18n.mjs`.

In Android Studio, open the `mobile/android` folder. Run `npm run build:mobile`
first (and again after changing anything outside `mobile/android`), then
press Run.

Tests that need no phone:

```bash
cd mobile/android
./gradlew :ui:testDebugUnitTest :app:testDebugUnitTest
# pictures of every screen (dark, high contrast, large text, tablet…), in ui/build/shots/:
./gradlew :ui:testDebugUnitTest -Droborazzi.test.record=true
# opening and saving a PDF on the phone, through the real web code (run from the top folder):
npm run test:phone
```

You need the Android SDK (Android Studio installs it) and JDK 21:

```bash
npm run android:apk                  # a debug APK to install on your own phone
npm run android:release              # the release APK and the Play Store bundle (.aab)
npm run build:mobile                 # or just update the app's pages, then
npx cap open android                 # open it in Android Studio to run on a phone or emulator
```

The built-in AI is compiled into the app from C++
(`mobile/android/app/src/main/cpp`), so the build also needs the Android NDK
and CMake 3.31 (Gradle installs both if they're missing) and Git. The first
build downloads llama.cpp at the pinned release into `mobile/android/app/.llama`
and checks it's the exact commit; that build takes several minutes, later
ones are quick. Only 64-bit ARM phones get the model runner; on other phones
the AI settings simply don't offer the built-in AI.

The app's version always matches `version` in `package.json`.

### Signing the Android app

Phones only install signed apps, and every update must be signed with the
same key, so make one key and keep it safe (a password manager and an
offline backup). Losing it means people would have to uninstall and
reinstall to get updates.

```bash
keytool -genkeypair -v -keystore inkleaf-upload.jks -alias inkleaf \
  -keyalg RSA -keysize 4096 -validity 10000
base64 -w0 inkleaf-upload.jks          # on macOS: base64 -i inkleaf-upload.jks
```

Add these repository secrets: `ANDROID_KEYSTORE` (the base64 text),
`ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` (`inkleaf` above) and
`ANDROID_KEY_PASSWORD`. Never commit the `.jks` file; `.gitignore` already
keeps it out.

The release workflow then attaches `Inkleaf-Android.apk` (to install
directly) and `Inkleaf-Android.aab` (for Google Play) to each release. For
Google Play, turn on Play App Signing and upload the `.aab`; the key above
becomes your upload key.

### iPhone

The iPhone app uses the same code. It needs a Mac with Xcode to build
(`npx cap add ios`, then `npx cap open ios`) and an Apple Developer account
to put on the App Store. It's planned but not released yet.

## How it's put together

```
src/main/        Electron main process: windows, menus, file access, the phone link server
src/renderer/    the editor UI (TypeScript, no framework), shared by desktop and phone
src/mobile/      the phone side: Capacitor bridge, phone end of the link
mobile/android/ui/  the Android app's native screens (Kotlin + Compose)
src/shared/      code both sides use: the API types, AI services, the link protocol, locking and pickup codes
mobile/android/  the Android project: the app around the screens and the engine, plus Java for saving, printing and opening files
core/            Rust PDF core, compiled to WebAssembly
relay/           the small Vercel service that holds pickup files until they're collected
website/         the project website, including the browser download page for pickup codes (website/get)
tests/           fixtures and the end-to-end test
scripts/         build scripts
```

The phone link: the computer runs a small server on your local network
(port 47731) only while a phone is paired. Pairing shares a random key
through the QR code; every message after that is sealed with AES-256-GCM
using a key derived from it, and carries a timestamp and nonce so it can't
be replayed. The phone keeps one request open while InkLeaf PDF is on screen, so
files sent from the computer arrive straight away. See
`src/shared/link-protocol.ts`.

Share securely, in two parts (`src/shared/lock.ts` and `src/shared/pickup.ts`):

- **Locking.** "Anyone with the code" makes a 20-character code (100 bits)
  and uses it as the password of an ordinary AES-256 PDF, so any PDF app
  can open it. "One person's device" gives each computer a key pair (X25519),
  with the private half kept in the system keychain through Electron's
  `safeStorage`. Its public half is the receive code. A file locked for that
  code is sealed with AES-256-GCM under a key agreed with it, and wrapped in
  a one-page PDF that explains what it is to other apps.
- **Pickup codes.** A 24-character code: the first 7 characters name the
  file, and the other 17 are the secret. The key, and a token for deleting
  the file, are derived from that secret, so the relay only ever sees
  encrypted bytes and never the code. While InkLeaf PDF is open, the sender
  also serves the file on the local network; the receiver looks for it
  there first (UDP port 47733), then falls back to the relay. The relay
  keeps a file until it's picked up or for 7 days at most, up to 100 MB.
  `relay/README.md` covers deploying your own and pointing InkLeaf PDF at it.

The renderer never touches the file system. It asks the main process to open
and save files through a small API (`src/shared/api.ts`), and the main process
only lets a window overwrite files that window opened or picked in Save As.

Rendering uses [pdf.js](https://mozilla.github.io/pdf.js/), and its text
layer lies invisibly over each page so the Select tool can select the PDF's
own words (`src/renderer/text-select.ts`). Saving uses
[pdf-lib](https://pdf-lib.js.org) to draw annotations, fill forms and rearrange
pages. The Rust core (built on [lopdf](https://github.com/J-F-Liu/lopdf)) does
the parts pdf-lib can't:

- **Redaction**, used by both Redact and Edit text. It replays each page's
  content stream, works out where every glyph lands, and drops the ones inside
  a redaction box while inserting spacing so the surviving glyphs don't move.
  Everything else in the stream is copied through byte for byte.
- **Moving and removing pictures** the PDF itself drew. A moved picture keeps
  its own bytes: only the matrix it's drawn through changes, and it's drawn
  again at the top of the page so nothing clips it. A deleted or replaced
  picture is simply no longer drawn, and whatever it covered stays.
- **Unlocking** encrypted PDFs so they can be edited.
- **Clean-up** before writing: anything no longer reachable (deleted pages,
  replaced text) is dropped so it doesn't linger in the saved file.

Edits are kept as a list of changes on top of the original file until you save.
That's what makes undo cheap, and why an edited line stays editable after
saving for as long as the document is open.

### Changing the Rust core

Install Rust from [rustup.rs](https://rustup.rs), then:

```bash
rustup target add wasm32-unknown-unknown
npm run build:core     # rebuilds core/prebuilt/inkleaf_core.wasm
npm run test:core      # Rust unit and integration tests
```

The compiler is pinned in `core/rust-toolchain.toml`, and the build maps the
Cargo registry onto a fixed path, so the same sources give the same `.wasm`
byte for byte on any machine. Rebuild `core/prebuilt/inkleaf_core.wasm` and
commit it together with any change to the core's sources.

`core/examples/ikcli.rs` is a small command-line wrapper that's handy for trying
the core on real files:
`cargo run --example ikcli -- redact in.pdf out.pdf '[{"page":0,"rects":[{"x0":100,"y0":700,"x1":200,"y1":720}]}]'`

## Tests

```bash
python3 tests/make_fixtures.py   # needs reportlab and qpdf
npm test                         # on a headless Linux box: xvfb-run -a npm test
```

The end-to-end test drives the real app with the mouse and keyboard (edits
text, draws, redacts, signs, fills a form, rearranges pages, opens protected
files), saves, and then checks the saved files with poppler and pypdf rather
than trusting the app's own state. Set `INKLEAF_SHOTS=/some/folder` to keep
screenshots, and `ONLY=<name>` to run one part (`ONLY=print`, say; the
names are at the bottom of `tests/smoke.mjs`).

A few features have their own scripts, each building the app first:

```bash
npm run test:move-layer      # moving, resizing and replacing a picture already in a PDF
npm run test:cover-content   # deleting or replacing a picture keeps the words under it
npm run test:bookmarks       # bookmarks built from a document's headings
```

PDF 2.0 files are checked against the PDF Association's samples in
`tests/fixtures/pdf20/`. XFA forms are checked against real forms with
`ONLY=realforms`: put any forms you want to test in `tests/real-forms/` (see
the README there; the forms themselves aren't shared in the repository).


The Windows thumbnail maker's drawing code has its own check, which needs a
C++ compiler and PDFium (`pip install pypdfium2`): `node tests/thumbnails.mjs`.
The DLL itself is rebuilt with `native/thumbnails/build.sh` (MinGW-w64);
PDFium is downloaded at a fixed version when a Windows build is made.
## Performance

`tests/bench/` has two benchmarks that drive the real app on a 300-page PDF
(`python3 tests/bench/make_big.py` makes it):

- `bench.mjs` times start-up, opening, page jumps, zoom, undo, saving, extract and split.
- `frames.mjs` measures frame times while drawing, dragging, scrolling and typing.
  Run it with `DPR=2` to simulate a high-DPI laptop screen, where slowdowns show first.

Things that keep it fast, worth preserving when changing the viewer:

- Only pages near the viewport keep full-resolution canvases; others keep a small preview.
- While scrolling, pages get a quick low-resolution render first and sharpen once you pause.
- Highlights are painted into the page render, not a blended layer (blending is costly every frame).
- The mark being drawn or dragged lives on its own temporary layer, so a frame repaints one mark, not the page.
- Undo snapshots share unchanged data instead of copying the document.
- The PDF writer loads after start-up, and split parses the document once for all output files.

