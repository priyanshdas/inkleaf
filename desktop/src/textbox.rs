// InkLeaf's own one-line text box: for find, the page number, passwords,
// and every other box in the app. It takes typing through the system's
// input handling, so accents, Hindi, Chinese and emoji pickers work too.

use std::ops::Range;

use gpui::{
    div, fill, point, prelude::*, px, relative, size, App, Bounds, ClipboardItem, Context, CursorStyle, Element, ElementId,
    ElementInputHandler, Entity, EntityInputHandler, EventEmitter, FocusHandle, Focusable, GlobalElementId, KeyDownEvent,
    LayoutId, MouseButton, MouseDownEvent, MouseMoveEvent, MouseUpEvent, PaintQuad, Pixels, Point, ShapedLine,
    SharedString, Style, TextRun, UTF16Selection, UnderlineStyle, Window,
};
use unicode_segmentation::UnicodeSegmentation;

use crate::theme::colors;

pub enum TextBoxEvent {
    Changed,
    /// Enter (`shift` if Shift was held)
    Submitted { shift: bool },
    /// Esc
    Cancelled,
}

pub struct TextBox {
    focus: FocusHandle,
    text: SharedString,
    placeholder: SharedString,
    /// Shown as dots (a password).
    hidden: bool,
    selected: Range<usize>,
    reversed: bool,
    marked: Option<Range<usize>>,
    last_line: Option<ShapedLine>,
    last_bounds: Option<Bounds<Pixels>>,
    selecting: bool,
    /// How far the text is scrolled sideways when it's longer than the box.
    scroll_x: Pixels,
}

impl EventEmitter<TextBoxEvent> for TextBox {}

impl Focusable for TextBox {
    fn focus_handle(&self, _: &App) -> FocusHandle {
        self.focus.clone()
    }
}

impl TextBox {
    pub fn new(placeholder: impl Into<SharedString>, cx: &mut Context<Self>) -> TextBox {
        TextBox {
            focus: cx.focus_handle(),
            text: SharedString::default(),
            placeholder: placeholder.into(),
            hidden: false,
            selected: 0..0,
            reversed: false,
            marked: None,
            last_line: None,
            last_bounds: None,
            selecting: false,
            scroll_x: px(0.),
        }
    }

    #[allow(dead_code)] // for password boxes, coming with part C
    pub fn hidden(mut self) -> TextBox {
        self.hidden = true;
        self
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn set_text(&mut self, text: impl Into<SharedString>, cx: &mut Context<Self>) {
        self.text = text.into();
        self.selected = self.text.len()..self.text.len();
        self.reversed = false;
        self.marked = None;
        cx.notify();
    }

    pub fn select_all(&mut self, cx: &mut Context<Self>) {
        self.selected = 0..self.text.len();
        self.reversed = false;
        cx.notify();
    }

    pub fn is_focused(&self, window: &Window) -> bool {
        self.focus.is_focused(window)
    }

    // --- the caret and selection -----------------------------------------------------------

    fn caret(&self) -> usize {
        if self.reversed { self.selected.start } else { self.selected.end }
    }

    fn move_to(&mut self, at: usize, cx: &mut Context<Self>) {
        self.selected = at..at;
        self.reversed = false;
        cx.notify();
    }

    fn select_to(&mut self, at: usize, cx: &mut Context<Self>) {
        if self.reversed {
            self.selected.start = at;
        } else {
            self.selected.end = at;
        }
        if self.selected.end < self.selected.start {
            self.reversed = !self.reversed;
            self.selected = self.selected.end..self.selected.start;
        }
        cx.notify();
    }

    fn previous_letter(&self, at: usize) -> usize {
        self.text.grapheme_indices(true).rev().find_map(|(i, _)| (i < at).then_some(i)).unwrap_or(0)
    }

    fn next_letter(&self, at: usize) -> usize {
        self.text.grapheme_indices(true).find_map(|(i, _)| (i > at).then_some(i)).unwrap_or(self.text.len())
    }

    fn previous_word(&self, at: usize) -> usize {
        self.text.split_word_bound_indices().rev().find_map(|(i, w)| (i < at && !w.trim().is_empty()).then_some(i)).unwrap_or(0)
    }

    fn next_word(&self, at: usize) -> usize {
        self.text
            .split_word_bound_indices()
            .find_map(|(i, w)| (i + w.len() > at && !w.trim().is_empty()).then_some(i + w.len()))
            .unwrap_or(self.text.len())
    }

    fn index_at(&self, position: Point<Pixels>) -> usize {
        let (Some(bounds), Some(line)) = (self.last_bounds.as_ref(), self.last_line.as_ref()) else { return 0 };
        if self.text.is_empty() {
            return 0;
        }
        let shown_index = line.closest_index_for_x(position.x - bounds.left() + self.scroll_x);
        self.shown_to_text(shown_index)
    }

    // in a password box each letter is shown as one dot, so places in the
    // shown text and in the real text differ
    fn shown(&self) -> SharedString {
        if self.hidden { "•".repeat(self.text.chars().count()).into() } else { self.text.clone() }
    }

    fn text_to_shown(&self, at: usize) -> usize {
        if self.hidden { self.text[..at].chars().count() * "•".len() } else { at }
    }

    fn shown_to_text(&self, at: usize) -> usize {
        if self.hidden {
            let n = at / "•".len();
            self.text.char_indices().nth(n).map(|(i, _)| i).unwrap_or(self.text.len())
        } else {
            at
        }
    }

    fn replace(&mut self, range: Range<usize>, with: &str, cx: &mut Context<Self>) {
        let mut text = self.text.to_string();
        text.replace_range(range.clone(), with);
        self.text = text.into();
        let at = range.start + with.len();
        self.selected = at..at;
        self.reversed = false;
        self.marked = None;
        cx.emit(TextBoxEvent::Changed);
        cx.notify();
    }

    // --- keys and the pointer -----------------------------------------------------------------

    fn key_down(&mut self, e: &KeyDownEvent, _window: &mut Window, cx: &mut Context<Self>) {
        let k = &e.keystroke;
        let ctrl = k.modifiers.control || k.modifiers.platform;
        let shift = k.modifiers.shift;
        let at = self.caret();
        let mut handled = true;
        match (k.key.as_str(), ctrl) {
            ("enter", _) => cx.emit(TextBoxEvent::Submitted { shift }),
            ("escape", _) => cx.emit(TextBoxEvent::Cancelled),
            ("left", _) => {
                let to = if ctrl { self.previous_word(at) } else { self.previous_letter(at) };
                if shift {
                    self.select_to(to, cx);
                } else if !self.selected.is_empty() && !ctrl {
                    self.move_to(self.selected.start, cx);
                } else {
                    self.move_to(to, cx);
                }
            }
            ("right", _) => {
                let to = if ctrl { self.next_word(at) } else { self.next_letter(at) };
                if shift {
                    self.select_to(to, cx);
                } else if !self.selected.is_empty() && !ctrl {
                    self.move_to(self.selected.end, cx);
                } else {
                    self.move_to(to, cx);
                }
            }
            ("home", _) => {
                if shift { self.select_to(0, cx) } else { self.move_to(0, cx) }
            }
            ("end", _) => {
                let end = self.text.len();
                if shift { self.select_to(end, cx) } else { self.move_to(end, cx) }
            }
            ("backspace", _) => {
                if self.selected.is_empty() {
                    let from = if ctrl { self.previous_word(at) } else { self.previous_letter(at) };
                    if from < at {
                        self.replace(from..at, "", cx);
                    }
                } else {
                    self.replace(self.selected.clone(), "", cx);
                }
            }
            ("delete", _) => {
                if self.selected.is_empty() {
                    let to = if ctrl { self.next_word(at) } else { self.next_letter(at) };
                    if to > at {
                        self.replace(at..to, "", cx);
                    }
                } else {
                    self.replace(self.selected.clone(), "", cx);
                }
            }
            ("a", true) => self.select_all(cx),
            ("c", true) | ("x", true) => {
                // a password never leaves the box
                if !self.selected.is_empty() && !self.hidden {
                    cx.write_to_clipboard(ClipboardItem::new_string(self.text[self.selected.clone()].to_string()));
                    if k.key == "x" {
                        self.replace(self.selected.clone(), "", cx);
                    }
                }
            }
            ("v", true) => {
                if let Some(pasted) = cx.read_from_clipboard().and_then(|item| item.text()) {
                    let one_line = pasted.replace(['\r', '\n'], " ");
                    self.replace(self.selected.clone(), &one_line, cx);
                }
            }
            // the window's own shortcuts (Ctrl+Z and friends) don't reach past a text box
            ("z", true) | ("y", true) => {}
            _ => handled = false,
        }
        if handled {
            cx.stop_propagation();
        }
    }

    fn mouse_down(&mut self, e: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        window.focus(&self.focus, cx);
        let at = self.index_at(e.position);
        if e.click_count >= 2 && !self.hidden {
            // a double click picks the word
            self.selected = self.previous_word(self.next_letter(at))..self.next_word(at);
            self.reversed = false;
            cx.notify();
            return;
        }
        self.selecting = true;
        if e.modifiers.shift { self.select_to(at, cx) } else { self.move_to(at, cx) }
    }

    fn mouse_move(&mut self, e: &MouseMoveEvent, _window: &mut Window, cx: &mut Context<Self>) {
        if self.selecting {
            self.select_to(self.index_at(e.position), cx);
        }
    }

    fn mouse_up(&mut self, _: &MouseUpEvent, _window: &mut Window, _cx: &mut Context<Self>) {
        self.selecting = false;
    }

    // utf-16 offsets, which the system's input handling speaks
    fn utf16_to_text(&self, at: usize) -> usize {
        let mut utf8 = 0;
        let mut utf16 = 0;
        for c in self.text.chars() {
            if utf16 >= at {
                break;
            }
            utf16 += c.len_utf16();
            utf8 += c.len_utf8();
        }
        utf8
    }

    fn text_to_utf16(&self, at: usize) -> usize {
        self.text[..at.min(self.text.len())].chars().map(char::len_utf16).sum()
    }
}

impl EntityInputHandler for TextBox {
    fn text_for_range(&mut self, range: Range<usize>, actual: &mut Option<Range<usize>>, _: &mut Window, _: &mut Context<Self>) -> Option<String> {
        let r = self.utf16_to_text(range.start)..self.utf16_to_text(range.end);
        actual.replace(self.text_to_utf16(r.start)..self.text_to_utf16(r.end));
        Some(self.text[r].to_string())
    }

    fn selected_text_range(&mut self, _: bool, _: &mut Window, _: &mut Context<Self>) -> Option<UTF16Selection> {
        Some(UTF16Selection { range: self.text_to_utf16(self.selected.start)..self.text_to_utf16(self.selected.end), reversed: self.reversed })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        self.marked.as_ref().map(|r| self.text_to_utf16(r.start)..self.text_to_utf16(r.end))
    }

    fn unmark_text(&mut self, _: &mut Window, cx: &mut Context<Self>) {
        self.marked = None;
        cx.notify();
    }

    fn replace_text_in_range(&mut self, range: Option<Range<usize>>, text: &str, _: &mut Window, cx: &mut Context<Self>) {
        let range = range
            .map(|r| self.utf16_to_text(r.start)..self.utf16_to_text(r.end))
            .or(self.marked.clone())
            .unwrap_or(self.selected.clone());
        self.replace(range, text, cx);
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        range: Option<Range<usize>>,
        text: &str,
        new_selected: Option<Range<usize>>,
        _: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let range = range
            .map(|r| self.utf16_to_text(r.start)..self.utf16_to_text(r.end))
            .or(self.marked.clone())
            .unwrap_or(self.selected.clone());
        let mut whole = self.text.to_string();
        whole.replace_range(range.clone(), text);
        self.text = whole.into();
        self.marked = (!text.is_empty()).then(|| range.start..range.start + text.len());
        let start16 = self.text_to_utf16(range.start);
        let len16 = text.encode_utf16().count();
        self.selected = new_selected
            .map(|s| self.utf16_to_text(start16 + s.start.min(len16))..self.utf16_to_text(start16 + s.end.min(len16)))
            .unwrap_or(range.start + text.len()..range.start + text.len());
        self.reversed = false;
        cx.emit(TextBoxEvent::Changed);
        cx.notify();
    }

    fn bounds_for_range(&mut self, range: Range<usize>, bounds: Bounds<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<Bounds<Pixels>> {
        let line = self.last_line.as_ref()?;
        let r = self.utf16_to_text(range.start)..self.utf16_to_text(range.end);
        let x0 = line.x_for_index(self.text_to_shown(r.start)) - self.scroll_x;
        let x1 = line.x_for_index(self.text_to_shown(r.end)) - self.scroll_x;
        Some(Bounds::from_corners(point(bounds.left() + x0, bounds.top()), point(bounds.left() + x1, bounds.bottom())))
    }

    fn character_index_for_point(&mut self, at: Point<Pixels>, _: &mut Window, _: &mut Context<Self>) -> Option<usize> {
        self.last_bounds?.localize(&at)?;
        Some(self.text_to_utf16(self.index_at(at)))
    }
}

/// Draws the text, the selection and the caret, and takes the typing.
struct TextLine {
    input: Entity<TextBox>,
}

struct Prepared {
    line: ShapedLine,
    caret: Option<PaintQuad>,
    selection: Option<PaintQuad>,
    scroll_x: Pixels,
}

impl Element for TextLine {
    type RequestLayoutState = ();
    type PrepaintState = Prepared;

    fn id(&self) -> Option<ElementId> {
        None
    }

    fn source_location(&self) -> Option<&'static core::panic::Location<'static>> {
        None
    }

    fn request_layout(&mut self, _: Option<&GlobalElementId>, _: Option<&gpui::InspectorElementId>, window: &mut Window, cx: &mut App) -> (LayoutId, ()) {
        let mut style = Style::default();
        style.size.width = relative(1.).into();
        style.size.height = window.line_height().into();
        (window.request_layout(style, [], cx), ())
    }

    fn prepaint(&mut self, _: Option<&GlobalElementId>, _: Option<&gpui::InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), window: &mut Window, cx: &mut App) -> Prepared {
        let c = colors(cx);
        let input = self.input.read(cx);
        let style = window.text_style();
        let empty = input.text.is_empty();
        let shown = if empty { input.placeholder.clone() } else { input.shown() };
        let run = TextRun {
            len: shown.len(),
            font: style.font(),
            color: if empty { c.ink3 } else { style.color },
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        // letters still being composed (with an input method) are underlined
        let runs = match input.marked.as_ref().filter(|_| !empty && !input.hidden) {
            Some(m) => [
                TextRun { len: m.start, ..run.clone() },
                TextRun { len: m.end - m.start, underline: Some(UnderlineStyle { color: Some(run.color), thickness: px(1.), wavy: false }), ..run.clone() },
                TextRun { len: shown.len() - m.end, ..run },
            ]
            .into_iter()
            .filter(|r| r.len > 0)
            .collect(),
            None => vec![run],
        };
        let font_size = style.font_size.to_pixels(window.rem_size());
        let line = window.text_system().shape_line(shown, font_size, &runs, None);

        // keep the caret in sight when the text is wider than the box
        let caret_x = if empty { px(0.) } else { line.x_for_index(input.text_to_shown(input.caret())) };
        let mut scroll_x = input.scroll_x;
        let room = bounds.size.width - px(2.);
        if caret_x - scroll_x > room {
            scroll_x = caret_x - room;
        } else if caret_x < scroll_x {
            scroll_x = caret_x;
        }
        if line.width <= room {
            scroll_x = px(0.);
        }

        let selected = input.selected.clone();
        let (selection, caret) = if selected.is_empty() || empty {
            let at = point(bounds.left() + caret_x - scroll_x, bounds.top());
            (None, Some(fill(Bounds::new(at, size(px(1.5), bounds.size.height)), c.accent)))
        } else {
            let x0 = line.x_for_index(input.text_to_shown(selected.start)) - scroll_x;
            let x1 = line.x_for_index(input.text_to_shown(selected.end)) - scroll_x;
            let wash = c.accent.opacity(0.28);
            (Some(fill(Bounds::from_corners(point(bounds.left() + x0, bounds.top()), point(bounds.left() + x1, bounds.bottom())), wash)), None)
        };
        Prepared { line, caret, selection, scroll_x }
    }

    fn paint(&mut self, _: Option<&GlobalElementId>, _: Option<&gpui::InspectorElementId>, bounds: Bounds<Pixels>, _: &mut (), prepared: &mut Prepared, window: &mut Window, cx: &mut App) {
        let focus = self.input.read(cx).focus.clone();
        window.handle_input(&focus, ElementInputHandler::new(bounds, self.input.clone()), cx);
        window.with_content_mask(Some(gpui::ContentMask { bounds }), |window| {
            if let Some(selection) = prepared.selection.take() {
                window.paint_quad(selection);
            }
            let origin = point(bounds.left() - prepared.scroll_x, bounds.top());
            prepared.line.paint(origin, window.line_height(), gpui::TextAlign::Left, None, window, cx).ok();
            if focus.is_focused(window)
                && let Some(caret) = prepared.caret.take()
            {
                window.paint_quad(caret);
            }
        });
        let line = prepared.line.clone();
        let scroll_x = prepared.scroll_x;
        self.input.update(cx, |input, _| {
            input.last_line = Some(line);
            input.last_bounds = Some(bounds);
            input.scroll_x = scroll_x;
        });
    }
}

impl Render for TextBox {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let focused = self.focus.is_focused(window);
        div()
            .id("textbox")
            .track_focus(&self.focus)
            .cursor(CursorStyle::IBeam)
            .on_key_down(cx.listener(Self::key_down))
            .on_mouse_down(MouseButton::Left, cx.listener(Self::mouse_down))
            .on_mouse_move(cx.listener(Self::mouse_move))
            .on_mouse_up(MouseButton::Left, cx.listener(Self::mouse_up))
            .on_mouse_up_out(MouseButton::Left, cx.listener(Self::mouse_up))
            .w_full()
            .h_full()
            .flex()
            .items_center()
            .px(px(7.))
            .rounded(px(6.))
            .border_1()
            .border_color(if focused { c.accent } else { c.line_strong })
            .bg(c.panel)
            .text_color(c.ink)
            .line_height(px(18.))
            .overflow_hidden()
            .child(TextLine { input: cx.entity() })
    }
}
