// The start screen, shown when no PDF is open: the big buttons along the
// top and the recent files under them.

use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

use gpui::{div, prelude::*, px, App, Div, FontWeight, SharedString, Stateful, WeakEntity};

use crate::settings::{now, Recent};
use crate::theme::colors;
use crate::ui::{icon, tip};
use crate::workspace::Workspace;

fn time_ago(when: u64) -> String {
    let seconds = now().saturating_sub(when);
    match seconds {
        0..60 => "Just now".into(),
        60..120 => "A minute ago".into(),
        120..3600 => format!("{} minutes ago", seconds / 60),
        3600..7200 => "An hour ago".into(),
        7200..86400 => format!("{} hours ago", seconds / 3600),
        86400..172800 => "Yesterday".into(),
        _ if seconds < 7 * 86400 => format!("{} days ago", seconds / 86400),
        _ => {
            // the date, as day month year
            let date = UNIX_EPOCH + Duration::from_secs(when);
            let days = date.duration_since(UNIX_EPOCH).map(|d| d.as_secs() / 86400).unwrap_or(0) as i64;
            let (y, m, d) = civil_from_days(days);
            const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
            format!("{d} {} {y}", MONTHS[(m - 1) as usize])
        }
    }
}

/// Days since 1970 to a calendar date (Howard Hinnant's method).
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (yoe + era * 400 + if m <= 2 { 1 } else { 0 }, m, d)
}

/// One of the big buttons along the top.
#[allow(clippy::too_many_arguments)]
fn start_button(
    name: &'static str,
    glyph: &'static str,
    title: &'static str,
    sub: &'static str,
    primary: bool,
    ready: bool,
    ws: &WeakEntity<Workspace>,
    cx: &App,
) -> Stateful<Div> {
    let c = colors(cx);
    let ws = ws.clone();
    let (bg, border, ink, ink2, well, tint) = if primary {
        (c.frame, c.frame, c.frame_ink, c.frame_ink2, c.frame_active, c.leaf)
    } else {
        (c.panel, c.line, c.ink, c.ink3, c.panel2, c.accent)
    };
    div()
        .id(SharedString::from(format!("start-{name}")))
        .flex_1()
        .min_w(px(180.))
        .overflow_hidden()
        .flex()
        .items_center()
        .gap(px(12.))
        .p(px(14.))
        .rounded(px(12.))
        .bg(bg)
        .border_1()
        .border_color(border)
        .when(!ready, |d| d.opacity(0.55))
        .when(ready, |d| {
            d.cursor_pointer().hover(move |s| if primary { s.bg(c.frame_hi) } else { s.border_color(c.line_strong) }).on_click(
                move |_, window, cx| {
                    ws.update(cx, |w, cx| w.run(name, window, cx)).ok();
                },
            )
        })
        .child(div().size(px(40.)).flex_none().flex().items_center().justify_center().rounded(px(10.)).bg(well).child(icon(glyph, 20., tint)))
        .child(
            // the words stay inside the card, cut short with … if need be
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(2.))
                .child(div().text_size(px(14.)).font_weight(FontWeight(620.)).text_color(ink).truncate().child(title))
                .child(div().text_size(px(12.)).text_color(ink2).truncate().child(sub)),
        )
}

fn recent_card(file: &Recent, ws: &WeakEntity<Workspace>, cx: &App) -> Stateful<Div> {
    let c = colors(cx);
    let path = Path::new(&file.path);
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| file.path.clone());
    let folder = path.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
    let open_ws = ws.clone();
    let forget_ws = ws.clone();
    let open_path = file.path.clone();
    let forget_path = file.path.clone();
    let group = SharedString::from(format!("recent-{}", file.path));
    div()
        .id(SharedString::from(format!("recent-{}", file.path)))
        .group(group.clone())
        .w(px(200.))
        .flex()
        .flex_col()
        .rounded(px(12.))
        .bg(c.panel)
        .border_1()
        .border_color(c.line)
        .cursor_pointer()
        .hover(|s| s.border_color(c.line_strong))
        .tooltip(tip(file.path.clone()))
        .on_click(move |_, window, cx| {
            let path = open_path.clone();
            open_ws.update(cx, |w, cx| w.open_path(path.into(), window, cx)).ok();
        })
        .child(
            div()
                .relative()
                .h(px(120.))
                .flex()
                .items_center()
                .justify_center()
                .rounded_t(px(12.))
                .bg(c.panel2)
                .child(icon("file-text", 34., c.ink3))
                .child(
                    div()
                        .id(SharedString::from(format!("forget-{}", file.path)))
                        .absolute()
                        .top(px(6.))
                        .right(px(6.))
                        .size(px(24.))
                        .flex()
                        .items_center()
                        .justify_center()
                        .rounded(px(6.))
                        .bg(c.panel)
                        .invisible()
                        .group_hover(group, |s| s.visible())
                        .hover(|s| s.bg(c.panel3))
                        .tooltip(tip("Remove from this list"))
                        .on_click(move |_, _window, cx| {
                            cx.stop_propagation();
                            let path = forget_path.clone();
                            forget_ws.update(cx, |w, cx| w.forget_recent(&path, cx)).ok();
                        })
                        .child(icon("x", 14., c.ink2)),
                ),
        )
        .child(
            div()
                .flex()
                .flex_col()
                .gap(px(1.))
                .px(px(12.))
                .py(px(10.))
                .border_t_1()
                .border_color(c.line)
                .child(div().text_size(px(13.)).font_weight(FontWeight(620.)).text_color(c.ink).overflow_hidden().text_ellipsis().whitespace_nowrap().child(name))
                .child(div().text_size(px(12.)).text_color(c.ink3).child(time_ago(file.opened_at)))
                .child(div().text_size(px(12.)).text_color(c.ink3).overflow_hidden().text_ellipsis().whitespace_nowrap().child(folder)),
        )
}

pub fn render(recent: &[Recent], is_ready: &dyn Fn(&str) -> bool, ws: &WeakEntity<Workspace>, cx: &App) -> Stateful<Div> {
    let c = colors(cx);
    let actions = div()
        .flex()
        .flex_wrap()
        .gap(px(12.))
        .child(start_button("open", "folder-open", "Open file", "Ctrl+O", true, is_ready("open"), ws, cx))
        .child(start_button("new", "file-text", "New blank PDF", "Ctrl+N", false, is_ready("new"), ws, cx))
        .child(start_button("convert-to-pdf", "file-input", "Convert to PDF", "Word, Excel, PowerPoint, pictures…", false, is_ready("convert-to-pdf"), ws, cx))
        .child(start_button("all-tools", "layout-grid", "All tools", "Merge, scan, compress, translate…", false, is_ready("all-tools"), ws, cx));

    let files = if recent.is_empty() {
        div().text_color(c.ink3).text_size(px(13.)).child("Files you open will show up here.")
    } else {
        div().flex().flex_wrap().gap(px(14.)).children(recent.iter().map(|f| recent_card(f, ws, cx)))
    };

    let coffee_ws = ws.clone();
    div()
        .id("welcome")
        .size_full()
        .bg(c.desk)
        .overflow_y_scroll()
        .child(
            div()
                .max_w(px(1040.))
                .mx_auto()
                .px(px(40.))
                .pt(px(44.))
                .pb(px(32.))
                .flex()
                .flex_col()
                .gap(px(10.))
                .child(div().text_size(px(30.)).font_weight(FontWeight(650.)).text_color(c.ink).child("Open a PDF to get started"))
                .child(div().text_size(px(14.5)).text_color(c.ink2).child("Edit, sign, fill and organise PDFs. Everything stays on this computer."))
                .child(div().h(px(14.)))
                .child(actions)
                .child(div().h(px(22.)))
                .child(div().text_size(px(15.)).font_weight(FontWeight(650.)).text_color(c.ink).child("Recent files"))
                .child(files)
                .child(div().h(px(30.)))
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap(px(10.))
                        .text_size(px(13.))
                        .text_color(c.ink3)
                        .child(div().flex().child("Built by\u{a0}").child(div().font_weight(FontWeight::BOLD).child("EPD")).child(", free and open source"))
                        .child(
                            div()
                                .id("welcome-coffee")
                                .flex()
                                .items_center()
                                .gap(px(5.))
                                .px(px(8.))
                                .py(px(4.))
                                .rounded(px(6.))
                                .cursor_pointer()
                                .hover(|s| s.bg(c.panel2).text_color(c.ink))
                                .on_click(move |_, window, cx| {
                                    coffee_ws.update(cx, |w, cx| w.run("donate", window, cx)).ok();
                                })
                                .child(icon("coffee", 14., c.ink3))
                                .child("Buy me a coffee"),
                        ),
                ),
        )
}
