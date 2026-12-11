// InkLeaf PDF 4.0 for Windows and Linux. Starts PDFium, loads the font and
// the settings, and opens the window; files named on the command line (or
// double-clicked in Explorer) open straight away.

// no black console window behind the app on Windows, except in debug builds
#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod commands;
mod controls;
mod document;
mod findbar;
mod pageview;
mod printer;
mod printing;
mod ribbon;
mod settings;
mod textbox;
mod theme;
mod thumbnails;
mod titlebar;
mod ui;
mod welcome;
mod workspace;

use std::path::PathBuf;

use gpui::{prelude::*, px, size, App, Bounds, TitlebarOptions, WindowBounds, WindowDecorations, WindowOptions};
use inkleaf_engine::pdfium::Pdfium;

use crate::settings::Settings;
use crate::theme::Theme;
use crate::workspace::Workspace;

fn main() {
    let files: Vec<PathBuf> = std::env::args_os().skip(1).map(PathBuf::from).filter(|p| p.is_file()).collect();

    gpui_platform::application().with_assets(ui::Assets).run(move |cx: &mut App| {
        let settings = Settings::load();
        Theme::init(settings.theme, cx);
        cx.set_global(settings);
        ui::load_fonts(cx);

        let pdfium_problem = Pdfium::start(None).err();

        let bounds = Bounds::centered(None, size(px(1280.), px(820.)), cx);
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(bounds)),
            titlebar: Some(TitlebarOptions { title: Some("InkLeaf PDF".into()), appears_transparent: true, traffic_light_position: None }),
            // on Linux the system draws the frame; on Windows the green bar is the title bar
            window_decorations: Some(WindowDecorations::Server),
            window_min_size: Some(size(px(720.), px(480.))),
            app_id: Some("inkleaf-pdf".into()),
            ..Default::default()
        };
        cx.open_window(options, move |window, cx| {
            cx.new(|cx| {
                let mut ws = Workspace::new(window, cx);
                if let Some(why) = &pdfium_problem {
                    ws.tell(format!("PDFium didn't start, so pages can't be shown: {why}"));
                }
                for file in &files {
                    ws.open_path(file.clone(), window, cx);
                }
                ws
            })
        })
        .detach_and_log_err(cx);
        cx.activate(true);
    });
}
