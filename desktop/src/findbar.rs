// Find (Ctrl+F): a small floating card at the top right of the pages. It
// searches as you type (a moment after you stop), Enter and Shift+Enter
// step through the hits, Esc closes it.

use std::time::Duration;

use gpui::{div, prelude::*, px, Context, Entity, EventEmitter, Focusable, Subscription, Task, Window};
use inkleaf_engine::editor::Match;

use crate::pageview::PageView;
use crate::textbox::{TextBox, TextBoxEvent};
use crate::theme::colors;
use crate::ui::{icon, tip};

pub enum FindBarEvent {
    Closed,
}

pub struct FindBar {
    pub input: Entity<TextBox>,
    view: Option<Entity<PageView>>,
    found: Vec<Match>,
    current: Option<usize>,
    match_case: bool,
    searching: bool,
    /// Bumped by every search, so an old answer arriving late is ignored.
    search_id: u64,
    waiting: Option<Task<()>>,
    _typing: Subscription,
}

impl EventEmitter<FindBarEvent> for FindBar {}

impl FindBar {
    pub fn new(cx: &mut Context<Self>) -> FindBar {
        let input = cx.new(|cx| TextBox::new("Find in document", cx));
        let typing = cx.subscribe(&input, |bar, _, e: &TextBoxEvent, cx| match e {
            TextBoxEvent::Changed => {
                // search a moment after the typing stops
                bar.waiting = Some(cx.spawn(async move |bar, cx| {
                    cx.background_executor().timer(Duration::from_millis(160)).await;
                    bar.update(cx, |bar, cx| bar.search(cx)).ok();
                }));
            }
            TextBoxEvent::Submitted { shift } => {
                // Enter right after typing searches first; after that it steps
                if bar.waiting.is_some() || bar.found.is_empty() {
                    bar.search(cx);
                } else {
                    bar.step(if *shift { -1 } else { 1 }, cx);
                }
            }
            TextBoxEvent::Cancelled => bar.close(cx),
        });
        FindBar {
            input,
            view: None,
            found: Vec::new(),
            current: None,
            match_case: false,
            searching: false,
            search_id: 0,
            waiting: None,
            _typing: typing,
        }
    }

    /// Opens on `view` (the tab in front), with the words picked, if any.
    pub fn open(&mut self, view: Entity<PageView>, window: &mut Window, cx: &mut Context<Self>) {
        let other = self.view.as_ref() != Some(&view);
        if other && let Some(old) = self.view.take() {
            old.update(cx, |v, cx| v.set_matches(Vec::new(), cx));
        }
        self.view = Some(view);
        let focus = self.input.read(cx).focus_handle(cx);
        window.focus(&focus, cx);
        self.input.update(cx, |input, cx| input.select_all(cx));
        if other || self.found.is_empty() {
            self.search(cx);
        }
    }

    /// The tab in front changed.
    pub fn follow(&mut self, view: Option<Entity<PageView>>, cx: &mut Context<Self>) {
        if self.view == view {
            return;
        }
        if let Some(old) = self.view.take() {
            old.update(cx, |v, cx| v.set_matches(Vec::new(), cx));
        }
        self.view = view;
        self.search(cx);
    }

    pub fn close(&mut self, cx: &mut Context<Self>) {
        self.search_id += 1;
        self.waiting = None;
        self.found.clear();
        self.current = None;
        if let Some(view) = &self.view {
            view.update(cx, |v, cx| v.set_matches(Vec::new(), cx));
        }
        cx.emit(FindBarEvent::Closed);
    }

    fn search(&mut self, cx: &mut Context<Self>) {
        self.waiting = None;
        self.search_id += 1;
        let id = self.search_id;
        self.found.clear();
        self.current = None;
        let query = self.input.read(cx).text().to_string();
        let Some(view) = self.view.clone() else { return };
        view.update(cx, |v, cx| v.set_matches(Vec::new(), cx));
        if query.trim().is_empty() {
            self.searching = false;
            cx.notify();
            return;
        }
        self.searching = true;
        cx.notify();

        // the engine looks through every page in the background
        let editor = view.read(cx).doc.editor.clone();
        let match_case = self.match_case;
        let job = cx.background_spawn(async move { editor.lock().map_err(|_| "busy".to_string()).and_then(|mut e| e.find(&query, match_case)) });
        cx.spawn(async move |bar, cx| {
            let found = job.await.unwrap_or_default();
            bar.update(cx, |bar, cx| {
                if id != bar.search_id {
                    return;
                }
                bar.searching = false;
                bar.found = found.clone();
                let Some(view) = bar.view.clone() else { return };
                // the first hit on or after the page you're on, so it's the nearest one
                let here = view.read(cx).current_page;
                let pages = view.read(cx).doc.pages.clone();
                let first = found.iter().position(|m| pages.iter().position(|p| p.id == m.page_id).unwrap_or(0) >= here).unwrap_or(0);
                view.update(cx, |v, cx| v.set_matches(found, cx));
                if !bar.found.is_empty() {
                    bar.show(first, cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn step(&mut self, by: isize, cx: &mut Context<Self>) {
        if self.found.is_empty() {
            self.search(cx);
            return;
        }
        let n = self.found.len() as isize;
        let at = self.current.map(|c| c as isize).unwrap_or(-1);
        self.show(((at + by).rem_euclid(n)) as usize, cx);
    }

    fn show(&mut self, index: usize, cx: &mut Context<Self>) {
        self.current = Some(index);
        if let Some(view) = &self.view {
            view.update(cx, |v, cx| v.reveal_match(index, cx));
        }
        cx.notify();
    }

    fn toggle_case(&mut self, cx: &mut Context<Self>) {
        self.match_case = !self.match_case;
        self.search(cx);
    }
}

impl Render for FindBar {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let count = if self.searching {
            "Searching…".to_string()
        } else if self.input.read(cx).text().trim().is_empty() {
            String::new()
        } else if self.found.is_empty() {
            "No matches".to_string()
        } else {
            format!("{} of {}", self.current.map(|i| i + 1).unwrap_or(0), self.found.len())
        };
        let button = |id: &'static str, glyph: &'static str, words: &'static str, on: bool, cx: &mut Context<Self>, act: fn(&mut FindBar, &mut Context<FindBar>)| {
            div()
                .id(id)
                .size(px(28.))
                .flex()
                .flex_none()
                .items_center()
                .justify_center()
                .rounded(px(6.))
                .cursor_pointer()
                .when(on, |d| d.bg(c.accent_soft))
                .hover(|s| s.bg(c.panel2))
                .tooltip(tip(words))
                .on_click(cx.listener(move |bar, _, _, cx| act(bar, cx)))
                .child(icon(glyph, 16., if on { c.accent } else { c.ink2 }))
        };
        div()
            .id("find-bar")
            .occlude()
            .flex()
            .items_center()
            .gap(px(4.))
            .pl(px(12.))
            .pr(px(6.))
            .py(px(5.))
            .rounded(px(8.))
            .bg(c.panel)
            .border_1()
            .border_color(c.line)
            .shadow_lg()
            .child(icon("search", 16., c.ink3))
            .child(div().w(px(220.)).h(px(28.)).text_size(px(14.)).child(self.input.clone()))
            .child(div().min_w(px(72.)).text_right().text_size(px(12.5)).text_color(c.ink3).child(count))
            .child(button("find-case", "case-sensitive", "Match case", self.match_case, cx, |bar, cx| bar.toggle_case(cx)))
            .child(div().w(px(1.)).h(px(18.)).mx(px(2.)).bg(c.line))
            .child(button("find-prev", "arrow-up", "Previous (Shift+Enter)", false, cx, |bar, cx| bar.step(-1, cx)))
            .child(button("find-next", "arrow-down", "Next (Enter)", false, cx, |bar, cx| bar.step(1, cx)))
            .child(button("find-close", "x", "Close (Esc)", false, cx, |bar, cx| bar.close(cx)))
    }
}

