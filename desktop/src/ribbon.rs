// The ribbon: 3.x's tabs and groups. Big buttons have the icon above the
// label; small ones stack three to a column. Clicking a tab name twice
// folds the ribbon away (Ctrl+F1 too).

use gpui::{div, prelude::*, px, App, Div, FontWeight, SharedString, Stateful, WeakEntity};

use crate::commands::{self, find};
use crate::theme::colors;
use crate::ui::{icon, tip};
use crate::workspace::Workspace;

struct Group {
    label: &'static str,
    large: &'static [&'static str],
    small: &'static [&'static str],
}

pub struct Tab {
    pub id: &'static str,
    pub label: &'static str,
    groups: &'static [Group],
}

const fn g(label: &'static str, large: &'static [&'static str], small: &'static [&'static str]) -> Group {
    Group { label, large, small }
}

/// The same tabs and groups as 3.x. Tools are written "tool:name".
pub static TABS: &[Tab] = &[
    Tab {
        id: "home",
        label: "Home",
        groups: &[
            g("File", &["open"], &["save", "save-as", "print"]),
            g("Clipboard", &["paste"], &["cut", "copy", "duplicate"]),
            g("Tools", &["tool:select", "tool:edit-text", "tool:text"], &["tool:hand"]),
            g("Editing", &[], &["find", "undo", "redo"]),
        ],
    },
    Tab {
        id: "insert",
        label: "Insert",
        groups: &[
            g("Text", &["tool:text"], &["tool:note", "tool:stamp", "form-builder"]),
            g("Pictures", &["tool:image", "tool:sign"], &[]),
            g("Shapes", &[], &["tool:rect", "tool:ellipse", "tool:line", "tool:arrow"]),
            g("Pages", &["insert-blank"], &["insert-pdf", "insert-scan"]),
            g("Header & footer", &["decor"], &[]),
        ],
    },
    Tab {
        id: "pages",
        label: "Pages",
        groups: &[
            g("Combine", &["insert-pdf"], &["insert-blank", "insert-scan"]),
            g("Arrange", &[], &["rotate-left", "rotate-right", "delete-pages"]),
            g("Split", &["extract", "split"], &[]),
            g("Crop", &["crop"], &["uncrop-all"]),
            g("Scans", &["enhance"], &[]),
        ],
    },
    Tab {
        id: "review",
        label: "Review",
        groups: &[
            g("Mark up", &["tool:highlight", "tool:pen"], &["tool:eraser"]),
            g("Comments", &["tool:note"], &["show-comments"]),
            g("Hide", &["tool:redact", "tool:whiteout"], &[]),
            g("Compare", &["compare"], &[]),
            g("Protect", &["protect"], &["secure-share", "link-send"]),
        ],
    },
    Tab {
        id: "convert",
        label: "Convert",
        groups: &[
            g("To PDF", &["convert-to-pdf"], &["images-to-pdf", "web-to-pdf", "scan-to-pdf"]),
            g("From PDF", &["convert-from-pdf"], &[]),
            g("Text", &["ocr"], &[]),
            g("Size", &["compress"], &[]),
            g("Archive", &[], &["pdf-to-pdfa", "repair"]),
        ],
    },
    Tab {
        id: "ai",
        label: "AI",
        groups: &[g("Built-in AI", &["ai-summarize", "ai-translate", "ai-ask"], &[]), g("Settings", &["ai-settings"], &[])],
    },
    Tab {
        id: "view",
        label: "View",
        groups: &[
            g("Zoom", &["zoom-fit-width", "zoom-fit-page"], &["zoom-in", "zoom-out", "zoom-reset"]),
            g("Page layout", &["reading-rtl"], &["mode-continuous", "mode-spread", "mode-single"]),
            g("Show", &[], &["toggle-sidebar", "show-bookmarks", "toggle-inspector"]),
            g("Theme", &[], &["theme-system", "theme-light", "theme-dark"]),
            g("Window", &["toggle-ribbon"], &["new-window", "fullscreen", "language"]),
        ],
    },
];

/// Labels too long for one line under a big button break at the space
/// nearest the middle.
fn two_lines(label: &str) -> String {
    if label.chars().count() <= 11 || !label.contains(' ') {
        return label.to_string();
    }
    let middle = label.len() / 2;
    let best = label.match_indices(' ').map(|(i, _)| i).min_by_key(|i| i.abs_diff(middle)).unwrap();
    format!("{}\n{}", &label[..best], &label[best + 1..])
}

/// What the ribbon needs from the window to draw a button.
pub struct State {
    pub tab: String,
    pub folded: bool,
}

fn button(name: &'static str, large: bool, ws: &WeakEntity<Workspace>, ready: bool, on: bool, cx: &App) -> Stateful<Div> {
    let c = colors(cx);
    let command = find(name);
    let faded = |colour: gpui::Hsla| colour.opacity(0.38);
    let ink = if !ready { faded(c.ink) } else if on { c.accent } else { c.ink };
    let tint = if !ready {
        faded(if large { c.accent } else { c.ink2 })
    } else if large || on {
        c.accent
    } else {
        c.ink2
    };
    let ws = ws.clone();
    let mut b = div()
        .id(SharedString::from(format!("rb-{name}")))
        .rounded(px(6.))
        .text_size(px(12.))
        .text_color(ink)
        .tooltip(tip(commands::tooltip(command)));
    if large {
        b = b
            .flex()
            .flex_col()
            .items_center()
            .gap(px(3.))
            .min_w(px(56.))
            .max_w(px(84.))
            .h(px(70.))
            .px(px(6.))
            .pt(px(8.))
            .child(icon(command.icon, 24., tint))
            .child(div().text_center().line_height(px(14.)).children(two_lines(command.label).lines().map(|l| div().child(l.to_string()))));
    } else {
        b = b
            .flex()
            .items_center()
            .gap(px(6.))
            .h(px(23.))
            .pl(px(6.))
            .pr(px(8.))
            .child(icon(command.icon, 16., tint))
            .child(command.label);
    }
    if on {
        b = b.bg(c.accent_soft);
    }
    if ready {
        b = b.cursor_pointer().hover(move |s| if on { s } else { s.bg(c.panel2) }).on_click(move |_, window, cx| {
            ws.update(cx, |w, cx| w.run(name, window, cx)).ok();
        });
    }
    b
}

pub fn render(state: &State, ws: &WeakEntity<Workspace>, is_ready: &dyn Fn(&str) -> bool, is_on: &dyn Fn(&str) -> bool, cx: &App) -> Div {
    let c = colors(cx);

    // the tab names
    let tabs = TABS.iter().map(|tab| {
        let chosen = !state.folded && tab.id == state.tab;
        let ws = ws.clone();
        let id = tab.id;
        div()
            .id(SharedString::from(format!("rtab-{id}")))
            .h(px(32.))
            .px(px(12.))
            .flex()
            .items_center()
            .rounded_t(px(6.))
            .font_weight(FontWeight(560.))
            .text_size(px(13.))
            .cursor_pointer()
            .text_color(if chosen { c.accent } else { c.ink2 })
            .when(chosen, |d| d.border_b(px(3.)).border_color(c.accent).pt(px(3.)))
            .when(!chosen, |d| d.hover(|s| s.bg(c.panel2).text_color(c.ink)))
            .on_click(move |e, _window, cx| {
                let twice = e.click_count() >= 2;
                ws.update(cx, |w, cx| w.choose_ribbon_tab(id, twice, cx)).ok();
            })
            .child(tab.label)
    });

    let fold_ws = ws.clone();
    let tab_row = div()
        .flex()
        .items_end()
        .h(px(34.))
        .px(px(8.))
        .gap(px(2.))
        .children(tabs)
        .child(div().flex_1())
        .child(
            div()
                .id("ribbon-fold")
                .size(px(28.))
                .mb(px(3.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(6.))
                .cursor_pointer()
                .hover(|s| s.bg(c.panel2))
                .tooltip(tip(if state.folded { "Show the ribbon (Ctrl+F1)" } else { "Collapse the ribbon (Ctrl+F1)" }))
                .on_click(move |_, _window, cx| {
                    fold_ws.update(cx, |w, cx| w.fold_ribbon(cx)).ok();
                })
                .child(icon(if state.folded { "chevron-down" } else { "chevron-up" }, 16., c.ink3)),
        );

    let mut ribbon = div().flex_none().flex().flex_col().bg(c.panel).border_b_1().border_color(c.line).child(tab_row);
    if state.folded {
        return ribbon;
    }

    let tab = TABS.iter().find(|t| t.id == state.tab).unwrap_or(&TABS[0]);
    let mut panel = div().flex().h(px(100.)).px(px(6.)).pt(px(4.)).border_t_1().border_color(c.line).bg(c.panel);
    for (i, group) in tab.groups.iter().enumerate() {
        let mut body = div().flex().items_start().gap(px(2.)).flex_1();
        for name in group.large {
            body = body.child(button(name, true, ws, is_ready(name), is_on(name), cx));
        }
        for stack in group.small.chunks(3) {
            body = body.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(1.))
                    .children(stack.iter().map(|name| button(name, false, ws, is_ready(name), is_on(name), cx))),
            );
        }
        panel = panel.child(
            div()
                .flex()
                .flex_col()
                .px(px(6.))
                .child(body)
                .child(div().text_center().text_size(px(11.)).text_color(c.ink3).pt(px(2.)).pb(px(5.)).child(group.label)),
        );
        if i + 1 < tab.groups.len() {
            panel = panel.child(div().w(px(1.)).h(px(80.)).mt(px(4.)).bg(c.line));
        }
    }
    ribbon = ribbon.child(panel);
    ribbon
}

/// Ctrl+F1 and the like need to find a tab by id.
pub fn exists(id: &str) -> bool {
    TABS.iter().any(|t| t.id == id)
}
