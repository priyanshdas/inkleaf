// InkLeaf's look, from 3.x's styles.css: a deep leaf-green frame (the title
// bar) around a calm, neutral workspace, so the white page is always the
// brightest thing on screen. Green means "active".

use gpui::{App, Global, Hsla, WindowAppearance};
use serde::{Deserialize, Serialize};

// all of 3.x's colours, kept together even where nothing uses one yet
#[allow(dead_code)]
#[derive(Clone, Copy, Debug)]
pub struct Palette {
    // the frame
    pub frame: Hsla,
    pub frame_hi: Hsla,
    pub frame_line: Hsla,
    pub frame_ink: Hsla,
    pub frame_ink2: Hsla,
    pub frame_active: Hsla,
    pub leaf: Hsla,
    // the workspace
    pub desk: Hsla,
    pub panel: Hsla,
    pub panel2: Hsla,
    pub panel3: Hsla,
    pub line: Hsla,
    pub line_strong: Hsla,
    pub ink: Hsla,
    pub ink2: Hsla,
    pub ink3: Hsla,
    pub accent: Hsla,
    pub accent_soft: Hsla,
    pub accent_ink: Hsla,
    pub danger: Hsla,
    pub danger_soft: Hsla,
    pub gold: Hsla,
    pub gold_soft: Hsla,
    pub gold_ink: Hsla,
    pub dark: bool,
}

/// #rrggbb, or #rrggbbaa
fn hex(code: &str) -> Hsla {
    let code = code.trim_start_matches('#');
    let n = u32::from_str_radix(code, 16).unwrap_or(0);
    let rgba = if code.len() == 8 { n } else { (n << 8) | 0xff };
    gpui::rgba(rgba).into()
}

/// white, `alpha` out of 255 showing
fn white(alpha: u8) -> Hsla {
    hex(&format!("ffffff{alpha:02x}"))
}

impl Palette {
    pub fn light() -> Palette {
        Palette {
            frame: hex("#123b2f"),
            frame_hi: hex("#1a4a3b"),
            frame_line: white(20),
            frame_ink: hex("#e6f1ec"),
            frame_ink2: hex("#a3c3b6"),
            frame_active: white(33),
            leaf: hex("#93e6c1"),
            desk: hex("#e4e8e5"),
            panel: hex("#fbfcfb"),
            panel2: hex("#f0f3f1"),
            panel3: hex("#e7ece9"),
            line: hex("#dbe1dd"),
            line_strong: hex("#c2cbc5"),
            ink: hex("#14201b"),
            ink2: hex("#4a5852"),
            ink3: hex("#7c8983"),
            accent: hex("#2b7356"),
            accent_soft: hex("#dbeee5"),
            accent_ink: hex("#ffffff"),
            danger: hex("#c4314b"),
            danger_soft: hex("#fbe3e7"),
            gold: hex("#b9850f"),
            gold_soft: hex("#fbf0d4"),
            gold_ink: hex("#6f4f05"),
            dark: false,
        }
    }

    pub fn dark() -> Palette {
        Palette {
            frame: hex("#0d241d"),
            frame_hi: hex("#163429"),
            frame_line: white(15),
            frame_ink: hex("#dcebe4"),
            frame_ink2: hex("#8fae9f"),
            frame_active: white(26),
            leaf: hex("#7fdcb2"),
            desk: hex("#111614"),
            panel: hex("#1a201d"),
            panel2: hex("#222926"),
            panel3: hex("#2a322e"),
            line: hex("#2a322e"),
            line_strong: hex("#3a4540"),
            ink: hex("#e6ece9"),
            ink2: hex("#aab6b0"),
            ink3: hex("#7d8a84"),
            accent: hex("#5cc49a"),
            accent_soft: hex("#1d3a2f"),
            accent_ink: hex("#082116"),
            danger: hex("#ff7a8f"),
            danger_soft: hex("#3a1f26"),
            gold: hex("#e2b23d"),
            gold_soft: hex("#352b14"),
            gold_ink: hex("#f2d27e"),
            dark: true,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Choice {
    #[default]
    System,
    Light,
    Dark,
}

/// The theme in use, kept app-wide.
pub struct Theme {
    pub choice: Choice,
    pub colors: Palette,
}

impl Global for Theme {}

impl Theme {
    pub fn init(choice: Choice, cx: &mut App) {
        let colors = Self::pick(choice, cx.window_appearance());
        cx.set_global(Theme { choice, colors });
    }

    fn pick(choice: Choice, system: WindowAppearance) -> Palette {
        let dark = match choice {
            Choice::Light => false,
            Choice::Dark => true,
            Choice::System => matches!(system, WindowAppearance::Dark | WindowAppearance::VibrantDark),
        };
        if dark { Palette::dark() } else { Palette::light() }
    }

    pub fn choose(choice: Choice, cx: &mut App) {
        Self::init(choice, cx);
        cx.refresh_windows();
    }

    /// The system switched between light and dark.
    pub fn follow_system(cx: &mut App) {
        let choice = cx.global::<Theme>().choice;
        if choice == Choice::System {
            Self::choose(choice, cx);
        }
    }
}

pub fn colors(cx: &App) -> Palette {
    cx.global::<Theme>().colors
}
