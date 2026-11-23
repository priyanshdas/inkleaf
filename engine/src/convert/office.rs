// SPDX-License-Identifier: GPL-3.0-or-later
//! LibreOffice, when it's installed: it keeps an office file's layout
//! exactly. It runs headless with its own profile, so it never disturbs a
//! LibreOffice window the user has open.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

/// LibreOffice's command-line program, and the profile folder it uses.
#[derive(Debug, Clone)]
pub struct Office {
    pub soffice: PathBuf,
    /// InkLeaf's own LibreOffice profile, in the app's settings folder.
    pub profile: PathBuf,
}

fn on_path(name: &str) -> Option<PathBuf> {
    let paths = std::env::var_os("PATH")?;
    let suffixes: &[&str] = if cfg!(windows) { &[".exe", ""] } else { &[""] };
    std::env::split_paths(&paths).filter(|d| !d.as_os_str().is_empty()).find_map(|dir| {
        suffixes.iter().map(|s| dir.join(format!("{name}{s}"))).find(|c| c.is_file())
    })
}

/// Where LibreOffice's command-line program is, or None if it isn't installed.
pub fn find_office() -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if cfg!(windows) {
        let roots = [std::env::var_os("ProgramFiles"), std::env::var_os("ProgramFiles(x86)")]
            .into_iter()
            .flatten()
            .map(PathBuf::from)
            .chain([PathBuf::from("C:\\Program Files"), PathBuf::from("C:\\Program Files (x86)")]);
        candidates.extend(roots.map(|r| r.join("LibreOffice").join("program").join("soffice.exe")));
    } else if cfg!(target_os = "macos") {
        candidates.push("/Applications/LibreOffice.app/Contents/MacOS/soffice".into());
        if let Some(home) = std::env::var_os("HOME") {
            candidates.push(PathBuf::from(home).join("Applications/LibreOffice.app/Contents/MacOS/soffice"));
        }
    } else {
        for c in ["/usr/bin/soffice", "/usr/bin/libreoffice", "/usr/lib/libreoffice/program/soffice", "/opt/libreoffice/program/soffice", "/snap/bin/libreoffice"] {
            candidates.push(c.into());
        }
    }
    candidates.into_iter().find(|c| c.is_file()).or_else(|| on_path("soffice")).or_else(|| on_path("libreoffice"))
}

/// A file URL for LibreOffice's -env:UserInstallation.
fn file_url(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let encoded: String = text
        .bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'/' | b'-' | b'_' | b'.' | b'~' | b':' => (b as char).to_string(),
            b => format!("%{b:02X}"),
        })
        .collect();
    if encoded.starts_with('/') { format!("file://{encoded}") } else { format!("file:///{encoded}") }
}

/// Converts an office document to PDF with LibreOffice (up to 3 minutes).
pub fn office_to_pdf(office: &Office, name: &str, data: &[u8]) -> Result<Vec<u8>, String> {
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default();
    if !super::OFFICE_FORMATS.contains(&ext.as_str()) {
        return Err(format!(".{ext} files can't be converted with LibreOffice."));
    }
    let work = std::env::temp_dir().join(format!("inkleaf-convert-{}-{}", std::process::id(), unique()));
    std::fs::create_dir_all(&work).map_err(|e| format!("Couldn't make a working folder: {e}"))?;
    let result = (|| {
        // a plain file name: LibreOffice and some shells dislike unusual characters
        let input = work.join(format!("document.{ext}"));
        std::fs::write(&input, data).map_err(|e| format!("Couldn't write the file for LibreOffice: {e}"))?;
        let mut command = Command::new(&office.soffice);
        command
            .arg(format!("-env:UserInstallation={}", file_url(&office.profile)))
            .args(["--headless", "--norestore", "--nolockcheck", "--nodefault", "--nologo", "--convert-to", "pdf", "--outdir"])
            .arg(&work)
            .arg(&input)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // no console window flashing up
            command.creation_flags(0x0800_0000);
        }
        let mut child = command.spawn().map_err(|e| format!("Couldn't start LibreOffice: {e}"))?;
        let until = Instant::now() + Duration::from_secs(180);
        let status = loop {
            if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                break status;
            }
            if Instant::now() > until {
                let _ = child.kill();
                let _ = child.wait();
                return Err("LibreOffice took too long.".to_string());
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        let output = work.join("document.pdf");
        if !output.exists() {
            let mut why = String::new();
            if let Some(mut err) = child.stderr.take() {
                use std::io::Read;
                let _ = err.read_to_string(&mut why);
            }
            let why = why.trim();
            return Err(if !status.success() && !why.is_empty() {
                why.to_string()
            } else {
                "LibreOffice didn't produce a PDF. The file may be damaged or password-protected.".to_string()
            });
        }
        std::fs::read(&output).map_err(|e| e.to_string())
    })();
    let _ = std::fs::remove_dir_all(&work);
    result
}

fn unique() -> u64 {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    u64::from_le_bytes(b)
}
