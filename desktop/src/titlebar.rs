// The green bar along the top: the app menu, a folder-style tab for each
// open PDF, the + for opening another, "Buy me a coffee", and on Windows
// the minimise, maximise and close buttons (the bar is the title bar).

use std::sync::Arc;

use gpui::{
    div, img, prelude::*, px, App, Div, FontWeight, Image, ImageFormat, MouseButton, SharedString, WeakEntity,
    WindowControlArea,
};

use crate::theme::colors;
use crate::ui::{icon, tip};
use crate::workspace::Workspace;

pub const HEIGHT: f32 = 40.;
const TAB_HEIGHT: f32 = 33.;
const TAB_WIDTH: f32 = 210.;
const TAB_MIN: f32 = 96.;

pub struct TabInfo {
    pub name: String,
    pub tip: String,
    pub dirty: bool,
}

/// InkLeaf's leaf, in the theme's colours.
fn brand_mark(cx: &App) -> Arc<Image> {
    let c = colors(cx);
    let hex = |h: gpui::Hsla| {
        let rgba = gpui::Rgba::from(h);
        format!("#{:02x}{:02x}{:02x}", (rgba.r * 255.) as u8, (rgba.g * 255.) as u8, (rgba.b * 255.) as u8)
    };
    let svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
<path fill="{leaf}" d="M32 4C18 16 12 28 12 38a20 20 0 0 0 40 0C52 28 46 16 32 4Z"/>
<path fill="none" stroke="{frame}" stroke-width="4" stroke-linecap="round" d="M32 18v30M32 48l-5 6M32 48l5 6"/>
<circle fill="{frame}" cx="32" cy="30" r="3"/></svg>"#,
        leaf = hex(c.leaf),
        frame = hex(c.frame)
    );
    Arc::new(Image::from_bytes(ImageFormat::Svg, svg.into_bytes()))
}

pub fn render(tabs: &[TabInfo], active: Option<usize>, menu_open: bool, ws: &WeakEntity<Workspace>, cx: &App) -> Div {
    let c = colors(cx);

    let brand_ws = ws.clone();
    let brand = div()
        .id("brand")
        .flex()
        .items_center()
        .gap(px(6.))
        .h(px(30.))
        .pl(px(6.))
        .pr(px(8.))
        .rounded(px(6.))
        .cursor_pointer()
        .text_color(c.frame_ink)
        .text_size(px(13.5))
        .font_weight(FontWeight(650.))
        .when(menu_open, |d| d.bg(c.frame_hi))
        .hover(|s| s.bg(c.frame_hi))
        .on_click(move |_, _window, cx| {
            brand_ws.update(cx, |w, cx| w.toggle_app_menu(cx)).ok();
        })
        .child(img(brand_mark(cx)).size(px(20.)))
        .child("InkLeaf PDF")
        .child(icon("chevron-down", 12., c.frame_ink2));

    let count = tabs.len().max(1) as f32;
    let tab_w = (900. / count).clamp(TAB_MIN, TAB_WIDTH);
    let tab_row = div().flex().items_end().h_full().gap(px(2.)).pl(px(9.)).children(tabs.iter().enumerate().map(|(i, t)| {
        let on = Some(i) == active;
        let ink = if on { c.ink } else { c.frame_ink2 };
        let pick_ws = ws.clone();
        let close_ws = ws.clone();
        let middle_ws = ws.clone();
        let group = SharedString::from(format!("doctab-{i}"));
        let close = div()
            .id(SharedString::from(format!("doctab-close-{i}")))
            .size(px(22.))
            .flex()
            .flex_none()
            .items_center()
            .justify_center()
            .rounded(px(5.))
            .cursor_pointer()
            .hover(|s| s.bg(ink.opacity(0.14)))
            .on_click(move |_, window, cx| {
                cx.stop_propagation();
                close_ws.update(cx, |w, cx| w.close_tab(i, window, cx)).ok();
            })
            .child(icon("x", 14., if on { c.ink2 } else { c.frame_ink }));
        // unsaved: a dot where the close button goes, until the pointer comes
        let dot = div().size(px(22.)).flex().flex_none().items_center().justify_center().child(div().size(px(7.)).rounded_full().bg(ink.opacity(0.7)));
        let end = if t.dirty {
            div().flex_none().child(div().group_hover(group.clone(), |s| s.invisible()).child(dot)).child(
                div().absolute().top_0().right_0().invisible().group_hover(group.clone(), |s| s.visible()).child(close),
            )
        } else if on {
            div().flex_none().child(close)
        } else {
            div().flex_none().invisible().group_hover(group.clone(), |s| s.visible()).child(close)
        };

        div()
            .id(SharedString::from(format!("doctab-{i}")))
            .group(group)
            .w(px(tab_w))
            .h(px(TAB_HEIGHT))
            .flex()
            .items_center()
            .gap(px(7.))
            .pl(px(12.))
            .pr(px(6.))
            .rounded_t(px(9.))
            .text_size(px(13.))
            .font_weight(FontWeight(520.))
            .text_color(ink)
            .when(on, |d| d.bg(c.panel))
            .when(!on, |d| d.cursor_pointer().hover(|s| s.bg(c.frame_hi).text_color(c.frame_ink)))
            .tooltip(tip(t.tip.clone()))
            .on_click(move |_, _window, cx| {
                pick_ws.update(cx, |w, cx| w.pick_tab(i, cx)).ok();
            })
            .on_mouse_down(MouseButton::Middle, move |_, window, cx| {
                middle_ws.update(cx, |w, cx| w.close_tab(i, window, cx)).ok();
            })
            .child(icon("file-text", 15., if on { c.accent } else { c.frame_ink2 }))
            .child(div().flex_1().overflow_hidden().text_ellipsis().whitespace_nowrap().child(t.name.clone()))
            .child(div().relative().child(end))
    }));

    let add_ws = ws.clone();
    let add = div()
        .id("tab-add")
        .size(px(28.))
        .mb(px(2.))
        .flex()
        .items_center()
        .justify_center()
        .rounded(px(6.))
        .cursor_pointer()
        .hover(|s| s.bg(c.frame_hi))
        .tooltip(tip("Open a PDF (Ctrl+O)"))
        .on_click(move |_, window, cx| {
            add_ws.update(cx, |w, cx| w.run("open", window, cx)).ok();
        })
        .child(icon("plus", 16., c.frame_ink2));

    let coffee_ws = ws.clone();
    let coffee = div()
        .id("coffee")
        .flex()
        .items_center()
        .gap(px(6.))
        .h(px(28.))
        .px(px(9.))
        .rounded(px(6.))
        .cursor_pointer()
        .text_color(c.frame_ink2)
        .font_weight(FontWeight(560.))
        .text_size(px(13.))
        .hover(|s| s.bg(c.frame_hi).text_color(c.frame_ink))
        .tooltip(tip("InkLeaf PDF is free. If it helps you, you can buy me a coffee on Ko-fi"))
        .on_click(move |_, window, cx| {
            coffee_ws.update(cx, |w, cx| w.run("donate", window, cx)).ok();
        })
        .child(icon("coffee", 15., c.frame_ink2))
        .child("Buy me a coffee");

    let mut bar = div()
        .id("titlebar")
        .flex()
        .flex_none()
        .items_center()
        .h(px(HEIGHT))
        .pl(px(8.))
        .bg(c.frame)
        .child(brand)
        .child(div().flex().items_end().h_full().child(tab_row).child(div().flex().items_center().h_full().pl(px(4.)).child(add)))
        // the empty part of the bar moves the window
        .child(div().id("drag").flex_1().h_full().window_control_area(WindowControlArea::Drag).on_mouse_down(MouseButton::Left, |e, window, _| {
            if cfg!(target_os = "linux") {
                if e.click_count >= 2 {
                    window.zoom_window();
                } else {
                    window.start_window_move();
                }
            }
        }))
        .child(coffee);

    if cfg!(windows) {
        bar = bar.child(window_buttons(cx));
    } else {
        bar = bar.pr(px(8.));
    }
    div().child(bar)
}

/// Minimise, maximise and close, drawn the way Windows 11 draws them.
fn window_buttons(cx: &App) -> Div {
    let c = colors(cx);
    let one = |id: &'static str, area: WindowControlArea, glyph: &'static str, danger: bool| {
        div()
            .id(id)
            .w(px(46.))
            .h(px(HEIGHT))
            .flex()
            .items_center()
            .justify_center()
            .window_control_area(area)
            .hover(move |s| if danger { s.bg(gpui::rgb(0xc42b1c)) } else { s.bg(c.frame_hi) })
            .child(icon(glyph, 15., c.frame_ink))
    };
    div()
        .flex()
        .ml(px(6.))
        .child(one("win-min", WindowControlArea::Min, "minus", false))
        .child(one("win-max", WindowControlArea::Max, "square", false))
        .child(one("win-close", WindowControlArea::Close, "x", true))
}
