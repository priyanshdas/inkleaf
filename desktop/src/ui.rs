// Small pieces the window is built from: icons, tooltips, the built-in
// files, and the font.

use std::borrow::Cow;

use gpui::{div, prelude::*, px, svg, AnyView, App, AssetSource, Context, Hsla, SharedString, Svg, Window};

use crate::theme::colors;

mod files {
    include!(concat!(env!("OUT_DIR"), "/files.rs"));
}

/// The icons and fonts, built into the program.
pub struct Assets;

impl AssetSource for Assets {
    fn load(&self, path: &str) -> gpui::Result<Option<Cow<'static, [u8]>>> {
        Ok(files::FILES.iter().find(|(name, _)| *name == path).map(|(_, bytes)| Cow::Borrowed(*bytes)))
    }

    fn list(&self, path: &str) -> gpui::Result<Vec<SharedString>> {
        Ok(files::FILES.iter().filter(|(name, _)| name.starts_with(path)).map(|(name, _)| SharedString::from(*name)).collect())
    }
}

pub const FONT: &str = "Instrument Sans";

/// Adds Instrument Sans, the font 3.x used.
pub fn load_fonts(cx: &mut App) {
    let fonts: Vec<Cow<'static, [u8]>> =
        files::FILES.iter().filter(|(name, _)| name.ends_with(".ttf")).map(|(_, bytes)| Cow::Borrowed(*bytes)).collect();
    if let Err(why) = cx.text_system().add_fonts(fonts) {
        eprintln!("Couldn't load Instrument Sans: {why}");
    }
}

/// A Lucide icon, `size` pixels square, in `colour`.
pub fn icon(name: &str, size: f32, colour: Hsla) -> Svg {
    svg().path(SharedString::from(format!("icons/{name}.svg"))).size(px(size)).flex_none().text_color(colour)
}

/// The little box that shows a button's name and shortcut.
pub struct Tip {
    text: SharedString,
}

impl Render for Tip {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let mut lines = self.text.split('\n');
        let head = lines.next().unwrap_or("").to_string();
        let rest: Vec<String> = lines.map(str::to_string).collect();
        div()
            .font_family(FONT)
            .max_w(px(280.))
            .px(px(9.))
            .py(px(6.))
            .rounded(px(6.))
            .bg(if c.dark { c.panel3 } else { c.ink })
            .text_color(if c.dark { c.ink } else { c.panel })
            .text_size(px(12.))
            .shadow_md()
            .child(div().font_weight(gpui::FontWeight::MEDIUM).child(head))
            .children(rest.into_iter().map(|line| div().opacity(0.8).child(line)))
    }
}

/// A tooltip builder for `.tooltip(...)`.
pub fn tip(text: impl Into<SharedString>) -> impl Fn(&mut Window, &mut App) -> AnyView + 'static {
    let text = text.into();
    move |_window, cx| cx.new(|_| Tip { text: text.clone() }).into()
}
