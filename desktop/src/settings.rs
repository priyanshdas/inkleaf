// What InkLeaf remembers between runs: the theme, the ribbon tab, recent
// files. One small JSON file in the usual place for app settings:
// %APPDATA%\InkLeaf PDF on Windows, ~/.config/inkleaf-pdf on Linux.

use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use std::collections::HashMap;

use gpui::{App, Global};
use inkleaf_engine::print::{PrintSettings, Toner};
use serde::{Deserialize, Serialize};

use crate::theme::Choice;

/// How many recent files are kept.
const RECENT_KEPT: usize = 24;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    pub theme: Choice,
    pub ribbon_tab: String,
    pub ribbon_folded: bool,
    /// The pages sidebar is hidden (Ctrl+B).
    pub sidebar_hidden: bool,
    pub recent: Vec<Recent>,
    /// How each document was last printed, by its file, when not the usual way.
    pub print: HashMap<String, PrintSettings>,
    /// Saving toner, as last chosen (for every document).
    pub print_toner: Toner,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Recent {
    pub path: String,
    /// seconds since 1970
    pub opened_at: u64,
}

impl Global for Settings {}

fn folder() -> Option<PathBuf> {
    if cfg!(windows) {
        std::env::var_os("APPDATA").map(|d| PathBuf::from(d).join("InkLeaf PDF"))
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config")))
            .map(|d| d.join("inkleaf-pdf"))
    }
}

fn file() -> Option<PathBuf> {
    folder().map(|d| d.join("settings.json"))
}

pub fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

impl Settings {
    pub fn load() -> Settings {
        let mut settings: Settings = file()
            .and_then(|f| std::fs::read(f).ok())
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        if settings.ribbon_tab.is_empty() {
            settings.ribbon_tab = "home".into();
        }
        settings
    }

    /// Writes the settings out. Not being able to is no reason to stop
    /// anyone working, so a failure is only noted.
    pub fn save(&self) {
        let Some(path) = file() else { return };
        let written = path
            .parent()
            .map(std::fs::create_dir_all)
            .unwrap_or(Ok(()))
            .and_then(|_| std::fs::write(&path, serde_json::to_vec_pretty(self).unwrap_or_default()));
        if let Err(why) = written {
            eprintln!("Couldn't save settings to {}: {why}", path.display());
        }
    }

    pub fn add_recent(&mut self, path: &str) {
        self.recent.retain(|r| r.path != path);
        self.recent.insert(0, Recent { path: path.to_string(), opened_at: now() });
        self.recent.truncate(RECENT_KEPT);
    }

    /// Remembers how a document was printed; the usual settings just forget it.
    pub fn remember_print(&mut self, path: &str, mut settings: PrintSettings) {
        // the pages a scale is for belong to one printout, not to the document
        settings.scale_only.clear();
        if settings == PrintSettings::default() {
            self.print.remove(path);
        } else {
            self.print.insert(path.to_string(), settings);
        }
        // only the documents still in the recent list are worth remembering
        if self.print.len() > 200 {
            let recent: std::collections::HashSet<&str> = self.recent.iter().map(|r| r.path.as_str()).collect();
            self.print.retain(|p, _| recent.contains(p.as_str()) || p == path);
        }
    }

    pub fn forget_recent(&mut self, path: &str) {
        self.recent.retain(|r| r.path != path);
    }
}

/// Changes the settings and saves them straight away.
pub fn update(cx: &mut App, change: impl FnOnce(&mut Settings)) {
    let settings = cx.global_mut::<Settings>();
    change(settings);
    settings.save();
}
