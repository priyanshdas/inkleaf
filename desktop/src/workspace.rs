// The window: the title bar with a tab for each open PDF, the ribbon, the
// pages (or the start screen), and the status bar. Every command runs
// through `run`, wherever it was started from.

use std::path::PathBuf;
use std::rc::Rc;
use std::sync::Arc;

use inkleaf_engine::pdfium::Pdfium;

use gpui::{
    anchored, deferred, div, point, prelude::*, px, Anchor, App, Context, Entity, ExternalPaths, FocusHandle, FontWeight,
    KeyDownEvent, PathPromptOptions, PromptLevel, SharedString, Subscription, Window,
};

use crate::commands;
use crate::document::{Document, OpenError};
use crate::findbar::{FindBar, FindBarEvent};
use crate::printer::{self, Job};
use crate::printing::{PreviewEvent, PrintPreview};
use crate::textbox::{TextBox, TextBoxEvent};
use crate::thumbnails::Thumbnails;
use crate::pageview::{self, Fit, PageView, PageViewEvent};
use crate::ribbon;
use crate::settings::{self, Settings};
use crate::theme::{colors, Choice, Theme};
use crate::titlebar::{self, TabInfo};
use crate::ui::{icon, tip, FONT};
use crate::welcome;

const DONATE_URL: &str = "https://ko-fi.com/inkleaf";

struct Tab {
    doc: Rc<Document>,
    view: Entity<PageView>,
    thumbnails: Entity<Thumbnails>,
    _moved: Subscription,
}

pub struct Workspace {
    tabs: Vec<Tab>,
    active: Option<usize>,
    tool: &'static str,
    menu_open: bool,
    /// A problem to tell the person about, shown along the top.
    notice: Option<String>,
    focus: FocusHandle,
    find: Option<(Entity<FindBar>, Subscription)>,
    /// The page number box in the status bar.
    page_box: Entity<TextBox>,
    zoom_menu_open: bool,
    _page_box_events: Subscription,
    print: Option<Printing>,
    /// Good news to show along the top (a problem goes in `notice`).
    news: Option<String>,
}

/// A print preview that's open.
struct Printing {
    preview: Entity<PrintPreview>,
    /// The document's file, to remember its print settings by.
    path: Option<String>,
    _events: Subscription,
}

impl Workspace {
    pub fn new(window: &mut Window, cx: &mut Context<Self>) -> Workspace {
        let focus = cx.focus_handle();
        window.focus(&focus, cx);
        cx.observe_window_appearance(window, |_, _, cx| Theme::follow_system(cx)).detach();
        let page_box = cx.new(|cx| TextBox::new("", cx));
        let page_box_events = cx.subscribe_in(&page_box, window, |w, input, e: &TextBoxEvent, window, cx| match e {
            TextBoxEvent::Submitted { .. } => {
                // a page number typed in: go there
                let wanted = input.read(cx).text().trim().parse::<usize>().ok();
                if let (Some(n), Some(view)) = (wanted, w.view().cloned()) {
                    let last = view.read(cx).page_count();
                    view.update(cx, |v, cx| v.go_to_page(n.clamp(1, last.max(1)) - 1, cx));
                }
                window.focus(&w.focus, cx);
                w.show_page_number(cx);
            }
            TextBoxEvent::Cancelled => {
                window.focus(&w.focus, cx);
                w.show_page_number(cx);
            }
            TextBoxEvent::Changed => {}
        });
        Workspace {
            tabs: Vec::new(),
            active: None,
            tool: "select",
            menu_open: false,
            notice: None,
            focus,
            find: None,
            page_box,
            zoom_menu_open: false,
            _page_box_events: page_box_events,
            print: None,
            news: None,
        }
    }

    /// The page number box shows the page in view (unless it's being typed in).
    fn show_page_number(&mut self, cx: &mut Context<Self>) {
        let page = self.view().map(|v| v.read(cx).current_page + 1);
        let text = page.map(|p| p.to_string()).unwrap_or_default();
        self.page_box.update(cx, |b, cx| b.set_text(text, cx));
    }

    /// The tab in front changed: the find bar and the page box follow.
    fn front_changed(&mut self, cx: &mut Context<Self>) {
        let view = self.view().cloned();
        if let Some((bar, _)) = &self.find {
            bar.update(cx, |b, cx| b.follow(view, cx));
        }
        self.show_page_number(cx);
    }

    /// Shows a problem along the top of the window.
    pub fn tell(&mut self, text: String) {
        self.notice = Some(text);
    }

    fn view(&self) -> Option<&Entity<PageView>> {
        self.active.and_then(|i| self.tabs.get(i)).map(|t| &t.view)
    }

    // --- commands --------------------------------------------------------------------------

    /// Whether a command does something yet (and makes sense right now).
    pub fn is_ready(&self, name: &str, cx: &App) -> bool {
        let open = self.active.is_some();
        match name {
            "open" | "quit" | "donate" | "about" | "theme-system" | "theme-light" | "theme-dark" | "fullscreen" | "new-window" => true,
            "find" | "print" | "toggle-sidebar" | "close-tab" | "prev-page" | "next-page" | "zoom-in" | "zoom-out" | "zoom-reset" | "zoom-fit-width" | "zoom-fit-page"
            | "tool:select" | "tool:hand" => open,
            "copy" => self.view().is_some_and(|v| v.read(cx).has_selection()),
            _ => false,
        }
    }

    /// Whether a command shows as on (the current tool, the theme…).
    pub fn is_on(&self, name: &str, cx: &App) -> bool {
        if let Some(tool) = name.strip_prefix("tool:") {
            return self.active.is_some() && tool == self.tool;
        }
        let theme = cx.global::<Theme>().choice;
        match name {
            "theme-system" => theme == Choice::System,
            "theme-light" => theme == Choice::Light,
            "theme-dark" => theme == Choice::Dark,
            "toggle-sidebar" => self.active.is_some() && !cx.global::<Settings>().sidebar_hidden,
            "zoom-fit-width" => self.view().is_some_and(|v| v.read(cx).fit == Fit::Width),
            "zoom-fit-page" => self.view().is_some_and(|v| v.read(cx).fit == Fit::Page),
            _ => false,
        }
    }

    pub fn run(&mut self, name: &str, window: &mut Window, cx: &mut Context<Self>) {
        if !self.is_ready(name, cx) {
            return;
        }
        self.menu_open = false;
        if let Some(tool) = name.strip_prefix("tool:") {
            let _ = tool;
            self.tool = commands::find(name).name.strip_prefix("tool:").unwrap_or("select");
            let hand = self.tool == "hand";
            if let Some(view) = self.view() {
                view.update(cx, |v, cx| {
                    v.hand_tool = hand;
                    cx.notify();
                });
            }
            cx.notify();
            return;
        }
        let view = self.view().cloned();
        match name {
            "open" => self.ask_to_open(window, cx),
            "print" => self.start_printing(window, cx),
            "find" => {
                let Some(view) = view else { return };
                let bar = match &self.find {
                    Some((bar, _)) => bar.clone(),
                    None => {
                        let bar = cx.new(FindBar::new);
                        let closed = cx.subscribe_in(&bar, window, |w, _, _: &FindBarEvent, window, cx| {
                            w.find = None;
                            window.focus(&w.focus, cx);
                            cx.notify();
                        });
                        self.find = Some((bar.clone(), closed));
                        bar
                    }
                };
                bar.update(cx, |b, cx| b.open(view, window, cx));
            }
            "close-tab" => {
                if let Some(i) = self.active {
                    self.close_tab(i, window, cx);
                }
            }
            "quit" => cx.quit(),
            "copy" => {
                if let Some(v) = view {
                    let text = v.read(cx).selected_text();
                    if !text.is_empty() {
                        cx.write_to_clipboard(gpui::ClipboardItem::new_string(text));
                    }
                }
            }
            "toggle-sidebar" => settings::update(cx, |s| s.sidebar_hidden = !s.sidebar_hidden),
            "donate" => cx.open_url(DONATE_URL),
            "about" => {
                let detail = format!(
                    "Edit, sign, fill and organise PDFs. Everything stays on this computer.\n\nBuilt by EPD, free and open source (GPL-3.0).\nVersion {}.",
                    env!("CARGO_PKG_VERSION")
                );
                drop(window.prompt(PromptLevel::Info, "InkLeaf PDF", Some(&detail), &["OK"], cx));
            }
            "theme-system" | "theme-light" | "theme-dark" => {
                let choice = match name {
                    "theme-light" => Choice::Light,
                    "theme-dark" => Choice::Dark,
                    _ => Choice::System,
                };
                Theme::choose(choice, cx);
                settings::update(cx, |s| s.theme = choice);
            }
            "fullscreen" => window.toggle_fullscreen(),
            "new-window" => {
                if let Ok(me) = std::env::current_exe() {
                    let _ = std::process::Command::new(me).spawn();
                }
            }
            "prev-page" | "next-page" => {
                if let Some(v) = view {
                    v.update(cx, |v, cx| v.page_step(name == "next-page", cx));
                }
            }
            "zoom-in" | "zoom-out" => {
                if let Some(v) = view {
                    v.update(cx, |v, cx| v.zoom_step(name == "zoom-in", cx));
                }
            }
            "zoom-reset" => {
                if let Some(v) = view {
                    v.update(cx, |v, cx| v.zoom_to(1., None, Fit::None, cx));
                }
            }
            "zoom-fit-width" | "zoom-fit-page" => {
                if let Some(v) = view {
                    let fit = if name == "zoom-fit-width" { Fit::Width } else { Fit::Page };
                    v.update(cx, |v, cx| v.set_fit(fit, cx));
                }
            }
            _ => {}
        }
        cx.notify();
    }

    fn key_down(&mut self, e: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let k = &e.keystroke;
        let m = k.modifiers;
        let ctrl = m.control || m.platform;
        if k.key == "escape" && self.menu_open {
            self.menu_open = false;
            cx.notify();
            return;
        }
        if ctrl && k.key == "f1" {
            self.fold_ribbon(cx);
            return;
        }
        let typing = !self.focus.is_focused(window);
        if !typing && let Some(v) = self.view().cloned() {
            if ctrl && k.key == "a" {
                v.update(cx, |v, cx| v.select_all(cx));
                return;
            }
            if k.key == "escape" && v.read(cx).has_selection() {
                v.update(cx, |v, cx| v.clear_selection(cx));
                return;
            }
        }
        // tool letters, and moving around the pages, with no modifier held
        // (and not while typing in a box)
        if typing && !ctrl {
            return;
        }
        if !ctrl
            && !m.alt
            && let Some(v) = self.view().cloned()
        {
            let step = 60.;
            match k.key.as_str() {
                "down" => v.update(cx, |v, cx| v.scroll_by(0., step, cx)),
                "up" => v.update(cx, |v, cx| v.scroll_by(0., -step, cx)),
                "left" => v.update(cx, |v, cx| v.scroll_by(-step, 0., cx)),
                "right" => v.update(cx, |v, cx| v.scroll_by(step, 0., cx)),
                "home" => v.update(cx, |v, cx| v.go_home(false, cx)),
                "end" => v.update(cx, |v, cx| v.go_home(true, cx)),
                "space" => {
                    let page = f32::from(window.viewport_size().height) * 0.85;
                    v.update(cx, |v, cx| v.scroll_by(0., if m.shift { -page } else { page }, cx))
                }
                _ => {
                    if let Some(name) = commands::for_key(&k.key, false, m.shift, false) {
                        self.run(name, window, cx);
                    }
                }
            }
            return;
        }
        if let Some(name) = commands::for_key(&k.key, ctrl, m.shift, m.alt) {
            self.run(name, window, cx);
        }
    }

    // --- printing ----------------------------------------------------------------------------

    /// Saves the document to memory (so it prints exactly as it would
    /// save) and opens the preview.
    fn start_printing(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(view) = self.view().cloned() else { return };
        if self.print.is_some() {
            return;
        }
        let doc = view.read(cx).doc.clone();
        let current = view.read(cx).current_page;
        let name = doc.name.clone();
        let path = doc.path.as_ref().map(|p| p.to_string_lossy().into_owned());
        let editor = doc.editor.clone();
        // the way this document was last printed, and the toner choice as last left
        let remembered = path.as_ref().and_then(|p| cx.global::<Settings>().print.get(p).cloned()).unwrap_or_default();
        let toner = cx.global::<Settings>().print_toner;
        self.news = Some("Getting the pages ready to print…".into());
        cx.notify();
        let job = cx.background_spawn(async move {
            let saved = {
                let editor = editor.lock().map_err(|_| "The document is busy.".to_string())?;
                inkleaf_engine::export::export(&editor.doc, None)?
            };
            let bytes: Arc<[u8]> = saved.bytes.into();
            let pdfium = Pdfium::running().ok_or("PDFium hasn't been started.")?;
            let pdf = pdfium.open(bytes.clone(), None).map_err(|_| "The pages couldn't be read back.".to_string())?;
            Ok::<_, String>((Arc::new(pdf), bytes))
        });
        cx.spawn_in(window, async move |w, cx| {
            let ready = job.await;
            w.update_in(cx, |w, window, cx| {
                w.news = None;
                match ready {
                    Ok((pdf, bytes)) => {
                        let preview = cx.new(|cx| PrintPreview::new(pdf, bytes, name, current, remembered, toner, cx));
                        let events = cx.subscribe_in(&preview, window, |w, _, e: &PreviewEvent, window, cx| match e {
                            PreviewEvent::Cancelled => {
                                w.print = None;
                                window.focus(&w.focus, cx);
                                cx.notify();
                            }
                            PreviewEvent::Print(job) => w.send_to_printer(job.clone(), window, cx),
                        });
                        w.print = Some(Printing { preview, path, _events: events });
                    }
                    Err(why) => w.notice = Some(format!("Couldn't print: {why}")),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// The system's print dialog, then the pages to the printer.
    fn send_to_printer(&mut self, job: Job, window: &mut Window, cx: &mut Context<Self>) {
        let Some(printing) = self.print.take() else { return };
        window.focus(&self.focus, cx);
        let printer = match printer::choose(window, job.paper()) {
            Ok(Some(printer)) => printer,
            Ok(None) => {
                // cancelled in the system dialog: back to the preview
                self.print = Some(printing);
                cx.notify();
                return;
            }
            Err(why) => {
                self.notice = Some(format!("Couldn't print: {why}"));
                cx.notify();
                return;
            }
        };
        // the settings are remembered for this document, the toner choice for all
        let (settings, toner) = (job.settings.clone(), job.toner);
        settings::update(cx, |s| {
            s.print_toner = toner;
            if let Some(path) = &printing.path {
                s.remember_print(path, settings);
            }
        });
        let count = job.pages.len();
        self.news = Some(if count == 1 { "Printing 1 page…".into() } else { format!("Printing {count} pages…") });
        cx.notify();
        let task = cx.background_spawn(async move { printer::print(printer, &job) });
        cx.spawn(async move |w, cx| {
            let result = task.await;
            w.update(cx, |w, cx| {
                match result {
                    Ok(()) => w.news = Some(if count == 1 { "Sent 1 page to the printer.".into() } else { format!("Sent {count} pages to the printer.") }),
                    Err(why) => {
                        w.news = None;
                        w.notice = Some(format!("Couldn't print: {why}"));
                    }
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    // --- tabs and files ----------------------------------------------------------------------

    fn ask_to_open(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let answer = cx.prompt_for_paths(PathPromptOptions {
            files: true,
            directories: false,
            multiple: true,
            prompt: Some("Open".into()),
        });
        cx.spawn_in(window, async move |this, cx| {
            if let Ok(Ok(Some(paths))) = answer.await {
                this.update_in(cx, |w, window, cx| {
                    for path in paths {
                        w.open_path(path, window, cx);
                    }
                })
                .ok();
            }
        })
        .detach();
    }

    pub fn open_path(&mut self, path: PathBuf, window: &mut Window, cx: &mut Context<Self>) {
        self.menu_open = false;
        // already open: go to it
        let wanted = std::fs::canonicalize(&path).ok();
        if let Some(i) = self.tabs.iter().position(|t| t.doc.path.as_ref().and_then(|p| std::fs::canonicalize(p).ok()) == wanted && wanted.is_some()) {
            self.pick_tab(i, cx);
            return;
        }
        let shown = path.to_string_lossy().into_owned();
        match Document::open(&path) {
            Ok(doc) => {
                let doc = Rc::new(doc);
                let view = pageview::view(doc.clone(), cx);
                view.update(cx, |v, _| v.hand_tool = self.tool == "hand");
                let moved = cx.subscribe_in(&view, window, |w, _, _: &PageViewEvent, window, cx| {
                    if !w.page_box.read(cx).is_focused(window) {
                        w.show_page_number(cx);
                    }
                    cx.notify();
                });
                let recent_path = doc.path.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or(shown);
                let thumbnails = cx.new(|cx| Thumbnails::new(view.clone(), cx));
                self.tabs.push(Tab { doc, view, thumbnails, _moved: moved });
                self.active = Some(self.tabs.len() - 1);
                self.notice = None;
                settings::update(cx, |s| s.add_recent(&recent_path));
                window.focus(&self.focus, cx);
                self.front_changed(cx);
            }
            Err(OpenError::NeedsPassword) => {
                self.notice = Some(format!(
                    "{} needs a password to open. Opening protected files comes in the next build.",
                    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(shown)
                ));
            }
            Err(OpenError::Failed(why)) => {
                let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or(shown);
                self.notice = Some(format!("Couldn't open {name}: {why}"));
            }
        }
        cx.notify();
    }

    pub fn pick_tab(&mut self, index: usize, cx: &mut Context<Self>) {
        if index < self.tabs.len() {
            self.active = Some(index);
            let hand = self.tool == "hand";
            self.tabs[index].view.update(cx, |v, _| v.hand_tool = hand);
            self.front_changed(cx);
            cx.notify();
        }
    }

    pub fn close_tab(&mut self, index: usize, _window: &mut Window, cx: &mut Context<Self>) {
        if index >= self.tabs.len() {
            return;
        }
        // (asking about unsaved changes comes with editing)
        self.tabs.remove(index);
        self.active = match self.active {
            _ if self.tabs.is_empty() => None,
            Some(a) if a > index => Some(a - 1),
            Some(a) => Some(a.min(self.tabs.len() - 1)),
            None => None,
        };
        if self.active.is_none()
            && let Some((bar, _)) = self.find.take()
        {
            bar.update(cx, |b, cx| b.close(cx));
        }
        self.front_changed(cx);
        cx.notify();
    }

    pub fn forget_recent(&mut self, path: &str, cx: &mut Context<Self>) {
        settings::update(cx, |s| s.forget_recent(path));
        cx.notify();
    }

    // --- the ribbon and the app menu -----------------------------------------------------------

    pub fn choose_ribbon_tab(&mut self, id: &'static str, twice: bool, cx: &mut Context<Self>) {
        let (current, folded) = {
            let s = cx.global::<Settings>();
            (s.ribbon_tab.clone(), s.ribbon_folded)
        };
        if twice && id == current {
            self.fold_ribbon(cx);
            return;
        }
        settings::update(cx, |s| {
            s.ribbon_tab = id.to_string();
            // a folded ribbon opens again when a tab is picked
            if folded {
                s.ribbon_folded = false;
            }
        });
        cx.notify();
    }

    pub fn fold_ribbon(&mut self, cx: &mut Context<Self>) {
        settings::update(cx, |s| s.ribbon_folded = !s.ribbon_folded);
        cx.notify();
    }

    pub fn toggle_app_menu(&mut self, cx: &mut Context<Self>) {
        self.menu_open = !self.menu_open;
        cx.notify();
    }

    fn app_menu(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let ws = cx.entity().downgrade();
        let item = |name: &'static str, label: &'static str| {
            let ws = ws.clone();
            let command = commands::find(name);
            let ready = self.is_ready(name, cx);
            let on = self.is_on(name, cx);
            div()
                .id(SharedString::from(format!("menu-{name}")))
                .flex()
                .items_center()
                .gap(px(9.))
                .h(px(30.))
                .px(px(9.))
                .rounded(px(5.))
                .text_color(if ready { c.ink } else { c.ink3 })
                .when(ready, |d| {
                    d.cursor_pointer().hover(|s| s.bg(c.panel2)).on_click(move |_, window, cx| {
                        ws.update(cx, |w, cx| w.run(name, window, cx)).ok();
                    })
                })
                .child(if command.icon.is_empty() { div().size(px(16.)).into_any_element() } else { icon(command.icon, 16., if on { c.accent } else { c.ink2 }).into_any_element() })
                .child(div().flex_1().child(label))
                .when(!command.key.is_empty(), |d| d.child(div().text_color(c.ink3).text_size(px(12.)).child(command.key)))
                .when(on, |d| d.child(icon("check", 14., c.accent)))
        };
        let line = || div().h(px(1.)).my(px(4.)).bg(c.line);
        let heading = |text: &'static str| div().px(px(9.)).pt(px(4.)).pb(px(2.)).text_size(px(11.5)).font_weight(FontWeight(600.)).text_color(c.ink3).child(text);
        deferred(
            anchored().anchor(Anchor::TopLeft).position(point(px(8.), px(titlebar::HEIGHT - 2.))).child(
                div()
                    .id("app-menu")
                    .occlude()
                    .w(px(240.))
                    .p(px(5.))
                    .rounded(px(8.))
                    .bg(c.panel)
                    .border_1()
                    .border_color(c.line)
                    .shadow_lg()
                    .text_size(px(13.))
                    .on_mouse_down_out(cx.listener(|w, _, _, cx| {
                        w.menu_open = false;
                        cx.notify();
                    }))
                    .child(item("open", "Open…"))
                    .child(item("close-tab", "Close tab"))
                    .child(line())
                    .child(heading("Theme"))
                    .child(item("theme-system", "Match system"))
                    .child(item("theme-light", "Light"))
                    .child(item("theme-dark", "Dark"))
                    .child(line())
                    .child(item("about", "About InkLeaf PDF"))
                    .child(item("quit", "Quit")),
            ),
        )
        .with_priority(1)
    }

    // --- the status bar --------------------------------------------------------------------------

    fn status_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let ws = cx.entity().downgrade();
        let (count, zoom) = match self.view() {
            Some(v) => {
                let v = v.read(cx);
                (v.page_count(), v.zoom)
            }
            None => (0, 1.),
        };
        let button = |name: &'static str| {
            let ws = ws.clone();
            let command = commands::find(name);
            let ready = self.is_ready(name, cx);
            div()
                .id(SharedString::from(format!("status-{name}")))
                .size(px(28.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(6.))
                .tooltip(tip(commands::tooltip(command)))
                .when(ready, |d| {
                    d.cursor_pointer().hover(|s| s.bg(c.panel2)).on_click(move |_, window, cx| {
                        ws.update(cx, |w, cx| w.run(name, window, cx)).ok();
                    })
                })
                .child(icon(command.icon, 16., if ready { c.ink2 } else { c.ink3.opacity(0.5) }))
        };
        let boxed = |text: String, min: f32| {
            div()
                .h(px(22.))
                .min_w(px(min))
                .px(px(6.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(6.))
                .border_1()
                .border_color(c.line)
                .bg(c.panel)
                .font_weight(FontWeight(560.))
                .text_color(c.ink)
                .child(text)
        };
        div()
            .flex()
            .flex_none()
            .items_center()
            .h(px(34.))
            .px(px(10.))
            .gap(px(4.))
            .bg(c.panel)
            .border_t_1()
            .border_color(c.line)
            .text_size(px(13.))
            .child(button("prev-page"))
            .child(div().w(px(44.)).h(px(24.)).text_center().font_weight(FontWeight(560.)).child(self.page_box.clone()))
            .child(div().text_color(c.ink3).min_w(px(38.)).child(format!("of {count}")))
            .child(button("next-page"))
            .child(div().flex_1())
            .child(button("zoom-out"))
            .child(
                div()
                    .id("zoom-label")
                    .cursor_pointer()
                    .tooltip(tip("Zoom: pick a size"))
                    .on_click(cx.listener(|w, _, _, cx| {
                        w.zoom_menu_open = !w.zoom_menu_open;
                        cx.notify();
                    }))
                    .child(boxed(format!("{}%", (zoom * 100.).round()), 58.)),
            )
            .child(button("zoom-in"))
    }
}

/// What a menu item does when picked.
type MenuAction = dyn Fn(&mut Workspace, &mut Window, &mut Context<Workspace>);

impl Workspace {
    /// The pages sidebar on the left, with the thumbnails.
    fn sidebar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let Some(tab) = self.active.and_then(|i| self.tabs.get(i)) else { return div() };
        let count = tab.doc.pages.len();
        div()
            .w(px(212.))
            .flex_none()
            .flex()
            .flex_col()
            .bg(c.panel)
            .border_r_1()
            .border_color(c.line)
            .child(
                div()
                    .h(px(42.))
                    .flex_none()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .pl(px(10.))
                    .pr(px(8.))
                    .border_b_1()
                    .border_color(c.line)
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .h(px(28.))
                            .pl(px(6.))
                            .pr(px(9.))
                            .rounded(px(6.))
                            .bg(c.panel2)
                            .text_size(px(11.5))
                            .font_weight(FontWeight(600.))
                            .text_color(c.ink)
                            .child(icon("files", 15., c.accent))
                            .child(format!("Pages · {count}")),
                    )
                    .child(div().flex_1())
                    .child(
                        div()
                            .id("sidebar-close")
                            .size(px(26.))
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(px(6.))
                            .cursor_pointer()
                            .hover(|s| s.bg(c.panel2))
                            .tooltip(tip("Hide pages (Ctrl+B)"))
                            .on_click(cx.listener(|w, _, window, cx| w.run("toggle-sidebar", window, cx)))
                            .child(icon("panel-left-close", 16., c.ink3)),
                    ),
            )
            .child(div().flex_1().min_h_0().child(tab.thumbnails.clone()))
    }

    /// The sizes to pick from, above the zoom box.
    fn zoom_menu(&self, window: &Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let ws = cx.entity().downgrade();
        let pick = |id: &'static str, label: String, on: bool, action: Box<MenuAction>| {
            let ws = ws.clone();
            let action = std::rc::Rc::new(action);
            div()
                .id(id)
                .flex()
                .items_center()
                .h(px(28.))
                .px(px(10.))
                .rounded(px(5.))
                .cursor_pointer()
                .hover(|s| s.bg(c.panel2))
                .child(div().flex_1().child(label))
                .when(on, |d| d.child(icon("check", 14., c.accent)))
                .on_click(move |_, window, cx| {
                    let action = action.clone();
                    ws.update(cx, |w, cx| {
                        w.zoom_menu_open = false;
                        action(w, window, cx);
                        cx.notify();
                    })
                    .ok();
                })
        };
        let (zoom, fit) = self.view().map(|v| (v.read(cx).zoom, v.read(cx).fit)).unwrap_or((1., Fit::None));
        let mut menu = div()
            .id("zoom-menu")
            .occlude()
            .w(px(170.))
            .p(px(5.))
            .rounded(px(8.))
            .bg(c.panel)
            .border_1()
            .border_color(c.line)
            .shadow_lg()
            .text_size(px(13.))
            .on_mouse_down_out(cx.listener(|w, _, _, cx| {
                w.zoom_menu_open = false;
                cx.notify();
            }))
            .child(pick("zm-width", "Fit width".into(), fit == Fit::Width, Box::new(|w, window, cx| w.run("zoom-fit-width", window, cx))))
            .child(pick("zm-page", "Fit page".into(), fit == Fit::Page, Box::new(|w, window, cx| w.run("zoom-fit-page", window, cx))))
            .child(div().h(px(1.)).my(px(4.)).bg(c.line));
        const IDS: [&str; 9] = ["zm-50", "zm-75", "zm-100", "zm-125", "zm-150", "zm-200", "zm-300", "zm-400", "zm-800"];
        for (id, percent) in IDS.iter().zip([50, 75, 100, 125, 150, 200, 300, 400, 800]) {
            let on = fit == Fit::None && ((zoom * 100.).round() as i32) == percent;
            menu = menu.child(pick(id, format!("{percent}%"), on, Box::new(move |w, _window, cx| {
                if let Some(v) = w.view().cloned() {
                    v.update(cx, |v, cx| v.zoom_to(percent as f64 / 100., None, Fit::None, cx));
                }
            })));
        }
        let corner = point(window.viewport_size().width - px(12.), window.viewport_size().height - px(40.));
        deferred(anchored().anchor(Anchor::BottomRight).position(corner).child(menu)).with_priority(1)
    }
}

impl Render for Workspace {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let ws = cx.entity().downgrade();
        let settings = cx.global::<Settings>().clone();

        let tabs: Vec<TabInfo> = self
            .tabs
            .iter()
            .map(|t| TabInfo {
                name: t.doc.name.clone(),
                tip: t.doc.path.as_ref().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|| t.doc.name.clone()),
                dirty: t.doc.is_dirty(),
            })
            .collect();

        let ribbon_state = ribbon::State {
            tab: if ribbon::exists(&settings.ribbon_tab) { settings.ribbon_tab.clone() } else { "home".into() },
            folded: settings.ribbon_folded,
        };
        let ready = |name: &str| self.is_ready(name, cx);
        let on = |name: &str| self.is_on(name, cx);
        let ribbon = ribbon::render(&ribbon_state, &ws, &ready, &on, cx);

        let body = match self.view() {
            Some(view) => {
                let sidebar = (!settings.sidebar_hidden).then(|| self.sidebar(cx));
                let find = self.find.as_ref().map(|(bar, _)| div().absolute().top(px(10.)).right(px(28.)).child(bar.clone()));
                div()
                    .flex_1()
                    .min_h_0()
                    .flex()
                    .children(sidebar)
                    .child(
                        div()
                            .relative()
                            .flex_1()
                            .min_w_0()
                            // clicking the pages takes the keyboard back from any box
                            .on_mouse_down(gpui::MouseButton::Left, cx.listener(|w, _, window, cx| {
                                if !w.focus.is_focused(window) && w.find.as_ref().is_none_or(|(bar, _)| !bar.read(cx).input.read(cx).is_focused(window)) {
                                    window.focus(&w.focus, cx);
                                    w.show_page_number(cx);
                                }
                            }))
                            .child(view.clone())
                            .children(find),
                    )
                    .into_any_element()
            }
            None => div().flex_1().min_h_0().child(welcome::render(&settings.recent, &ready, &ws, cx)).into_any_element(),
        };

        let notice = self.notice.clone().map(|text| {
            div()
                .flex()
                .flex_none()
                .items_center()
                .gap(px(10.))
                .px(px(14.))
                .py(px(8.))
                .bg(c.danger_soft)
                .text_color(c.ink)
                .border_b_1()
                .border_color(c.line)
                .child(icon("info", 16., c.danger))
                .child(div().flex_1().child(text))
                .child(
                    div()
                        .id("notice-close")
                        .size(px(24.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(6.))
                        .cursor_pointer()
                        .hover(|s| s.bg(c.panel2))
                        .on_click(cx.listener(|w, _, _, cx| {
                            w.notice = None;
                            cx.notify();
                        }))
                        .child(icon("x", 14., c.ink2)),
                )
        });

        let news = self.news.clone().map(|text| {
            div()
                .flex()
                .flex_none()
                .items_center()
                .gap(px(10.))
                .px(px(14.))
                .py(px(8.))
                .bg(c.accent_soft)
                .text_color(c.ink)
                .border_b_1()
                .border_color(c.line)
                .child(icon("check", 16., c.accent))
                .child(div().flex_1().child(text))
                .child(
                    div()
                        .id("news-close")
                        .size(px(24.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(6.))
                        .cursor_pointer()
                        .hover(|s| s.bg(c.panel2))
                        .on_click(cx.listener(|w, _, _, cx| {
                            w.news = None;
                            cx.notify();
                        }))
                        .child(icon("x", 14., c.ink2)),
                )
        });
        let print_preview = self.print.as_ref().map(|p| p.preview.clone());

        let drop_ws = ws.clone();
        div()
            .id("workspace")
            .track_focus(&self.focus)
            .on_key_down(cx.listener(Self::key_down))
            .relative()
            .size_full()
            .flex()
            .flex_col()
            .font_family(FONT)
            .text_size(px(13.))
            .text_color(c.ink)
            .bg(c.desk)
            .on_drop(move |paths: &ExternalPaths, window, cx| {
                let pdfs: Vec<PathBuf> = paths.paths().to_vec();
                drop_ws
                    .update(cx, |w, cx| {
                        for path in pdfs {
                            w.open_path(path, window, cx);
                        }
                    })
                    .ok();
            })
            .child(titlebar::render(&tabs, self.active, self.menu_open, &ws, cx))
            .child(ribbon)
            .children(notice)
            .children(news)
            .child(body)
            .when(self.active.is_some(), |d| d.child(self.status_bar(cx)))
            .children(print_preview)
            .when(self.menu_open, |d| d.child(self.app_menu(cx)))
            .when(self.zoom_menu_open && self.active.is_some(), |d| d.child(self.zoom_menu(window, cx)))
    }
}
