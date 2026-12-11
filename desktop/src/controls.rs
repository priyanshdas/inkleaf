// Small form controls InkLeaf draws itself: a drop-down list, a tick box
// and a round choice. They hold no state of their own: whoever shows them
// keeps the value (and which list is open) and is told about changes.

use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui::{anchored, deferred, div, prelude::*, px, AnyElement, App, ElementId, FontWeight, SharedString, Window};

use crate::theme::colors;
use crate::ui::icon;

/// Which drop-down list is open, kept by whoever shows the lists.
#[derive(Default)]
pub struct OpenList {
    pub id: Option<&'static str>,
    /// When a list last closed by a click outside it. A click on its own
    /// button that closed it shouldn't open it again straight away.
    closed: Option<(&'static str, Instant)>,
}

impl OpenList {
    pub fn toggle(&mut self, id: &'static str) {
        if self.id == Some(id) {
            self.id = None;
        } else if self.closed.is_some_and(|(was, at)| was == id && at.elapsed() < Duration::from_millis(250)) {
            // the click that closed it, arriving at its own button
        } else {
            self.id = Some(id);
        }
    }

    pub fn close(&mut self) {
        if let Some(id) = self.id.take() {
            self.closed = Some((id, Instant::now()));
        }
    }
}

/// A drop-down list: a box showing the choice, and the choices under it
/// when it's open. `toggle` opens or closes it; `pick` gets the choice.
#[allow(clippy::too_many_arguments)]
pub fn dropdown<T: Copy + PartialEq + 'static>(
    id: &'static str,
    choices: Vec<(T, String)>,
    value: T,
    open: bool,
    enabled: bool,
    toggle: impl Fn(&mut Window, &mut App) + 'static,
    pick: impl Fn(T, &mut Window, &mut App) + 'static,
    cx: &App,
) -> AnyElement {
    let c = colors(cx);
    let shown = choices.iter().find(|(v, _)| *v == value).map(|(_, l)| l.clone()).unwrap_or_default();
    let toggle = Rc::new(toggle);
    let pick = Rc::new(pick);
    let button_toggle = toggle.clone();
    let mut field = div()
        .id(ElementId::Name(SharedString::from(format!("{id}-box"))))
        .h(px(32.))
        .w_full()
        .flex()
        .items_center()
        .px(px(10.))
        .rounded(px(6.))
        .border_1()
        .border_color(if open { c.accent } else { c.line_strong })
        .bg(c.panel)
        .text_color(if enabled { c.ink } else { c.ink3 })
        .child(div().flex_1().truncate().child(shown))
        .child(icon("chevron-down", 14., if enabled { c.ink2 } else { c.ink3 }));
    if enabled {
        field = field.cursor_pointer().hover(|s| s.border_color(c.ink3)).on_click(move |_, window, cx| button_toggle(window, cx));
    } else {
        field = field.opacity(0.6);
    }

    let mut list = None;
    if open && enabled {
        let close = toggle.clone();
        let items = choices.into_iter().enumerate().map(|(n, (v, label))| {
            let pick = pick.clone();
            let toggle = toggle.clone();
            let on = v == value;
            div()
                .id(ElementId::Name(SharedString::from(format!("{id}-{n}"))))
                .flex()
                .items_center()
                .h(px(28.))
                .px(px(9.))
                .rounded(px(5.))
                .cursor_pointer()
                .hover(|s| s.bg(c.panel2))
                .when(on, |d| d.font_weight(FontWeight(600.)).text_color(c.accent))
                .child(div().flex_1().child(label))
                .when(on, |d| d.child(icon("check", 14., c.accent)))
                .on_click(move |_, window, cx| {
                    pick(v, window, cx);
                    toggle(window, cx);
                })
        });
        list = Some(
            // (the list is placed from the top of the box, so it's moved down past it)
            deferred(
                anchored().offset(gpui::point(px(0.), px(36.))).child(
                    div()
                        .id(ElementId::Name(SharedString::from(format!("{id}-list"))))
                        .occlude()
                        .min_w(px(160.))
                        .max_h(px(320.))
                        .overflow_y_scroll()
                        .p(px(4.))
                        .rounded(px(8.))
                        .bg(c.panel)
                        .border_1()
                        .border_color(c.line)
                        .shadow_lg()
                        .on_mouse_down_out(move |_, window, cx| close(window, cx))
                        .children(items),
                ),
            )
            .with_priority(2),
        );
    }
    div().flex_1().min_w_0().flex().flex_col().child(field).children(list).into_any_element()
}

/// A tick box with its words.
pub fn tick(id: &'static str, label: &str, on: bool, change: impl Fn(&mut Window, &mut App) + 'static, cx: &App) -> AnyElement {
    let c = colors(cx);
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(8.))
        .py(px(4.))
        .cursor_pointer()
        .on_click(move |_, window, cx| change(window, cx))
        .child(
            div()
                .size(px(16.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(px(4.))
                .border_1()
                .border_color(if on { c.accent } else { c.line_strong })
                .when(on, |d| d.bg(c.accent).child(icon("check", 12., c.accent_ink))),
        )
        .child(label.to_string())
        .into_any_element()
}

/// One of a set of round choices, with its words.
pub fn choice(id: &'static str, label: String, picked: bool, pick: impl Fn(&mut Window, &mut App) + 'static, cx: &App) -> AnyElement {
    let c = colors(cx);
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(8.))
        .py(px(5.))
        .cursor_pointer()
        .on_click(move |_, window, cx| pick(window, cx))
        .child(
            div()
                .size(px(16.))
                .flex()
                .items_center()
                .justify_center()
                .rounded_full()
                .border_1()
                .border_color(if picked { c.accent } else { c.line_strong })
                .when(picked, |d| d.child(div().size(px(8.)).rounded_full().bg(c.accent))),
        )
        .child(label)
        .into_any_element()
}
