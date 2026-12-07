# Accessibility

InkLeaf PDF should be usable by everyone, including people who use a
keyboard instead of a mouse, a screen reader, magnification, or their
system's own colour and motion settings. This page says what works today,
what doesn't yet, and how to tell us about anything that gets in your way.

## What works today

- **Keyboard.** The main commands have shortcuts (open, save, print, find,
  zoom, undo and more). Help › Keyboard Shortcuts (Ctrl+/) lists them all,
  and any of them can be changed to keys that suit you better. Tabs can be
  moved with Ctrl+Shift+Left and Right. Dialogs take the keyboard focus when
  they open and close with Escape.
- **Screen readers.** Buttons, menus, tools and dialogs have names that
  screen readers announce, and dialogs are marked as dialogs.
- **Seeing the page.** Zoom from small to very large, fit the page or its
  width, and read one page, two pages side by side or right to left.
- **Colour.** Light and dark themes, or follow your system's setting.
- **Motion.** Animations are turned off when your system asks for less
  motion.
- **Tool names.** The tool bar can show each tool's name under its icon
  (Show names), not just the icon.
- **Language.** The app is in 29 languages, including right-to-left
  Arabic, Persian, Hebrew and Urdu, and reads and writes text in any script.
- **Scanned documents.** OCR turns scanned pages into real text, which
  screen readers can read and Find can search.
- **Forms.** Form fields can be filled in with the keyboard, Tab moves from
  one field to the next, and the form's own checks and messages show in
  ordinary dialogs.
- **Saving.** InkLeaf keeps a PDF's existing accessibility information (its
  structure tags and language) when it saves the file.

## Known limitations

- **Screen readers haven't been tested end to end** with NVDA, JAWS,
  Narrator, VoiceOver or Orca on every tool. Some parts may be announced
  poorly or not at all.
- **Drawing and placing marks need a mouse, pen or touch.** Drawing,
  shapes, white-out, redaction boxes and moving marks on the page can't yet
  be done with the keyboard alone.
- **InkLeaf can't make a PDF accessible.** It can't yet add alt text to
  pictures, tag headings and reading order, or check a PDF for accessibility
  problems. Text, pictures and marks you add aren't tagged.
- **High-contrast modes.** Windows high-contrast themes and forced colours
  aren't specially supported yet, so some parts may be hard to see in them.
- **Some XFA forms** draw their own fields, and how well they read aloud
  depends on how the form was made.

## Where it runs

Windows 10 and 11, Linux (deb, rpm, AppImage and Flatpak) and Android. It
uses each system's own accessibility features (screen readers, zoom,
contrast and motion settings) as far as the app's window allows.

## Tell us about a barrier

If something in InkLeaf PDF is hard or impossible to use for you, please
[open an issue](https://github.com/priyanshdas/inkleaf/issues/new) and say:

- what you were trying to do
- what got in the way
- your system, and any assistive tool you use (a screen reader and its
  version, for example)

You don't need a technical description; how it affects you is the most
useful part. Accessibility problems are treated as bugs, not as wishes.
