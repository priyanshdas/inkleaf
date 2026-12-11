// Builds two things into the app: the icons and fonts (so the program is
// one file plus PDFium), and on Windows the program's icon. It also puts
// PDFium next to the program, so it starts from a double click.

use std::fs;
use std::path::{Path, PathBuf};

fn main() {
    let here = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());

    // every file under assets/icons and assets/fonts, by the name the app asks for
    let mut list = String::from("pub static FILES: &[(&str, &[u8])] = &[\n");
    for folder in ["icons", "fonts"] {
        let dir = here.join("assets").join(folder);
        println!("cargo:rerun-if-changed={}", dir.display());
        let mut names: Vec<_> = fs::read_dir(&dir).unwrap().filter_map(|e| e.ok()).map(|e| e.path()).collect();
        names.sort();
        for path in names {
            let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("");
            if !matches!(ext, "svg" | "ttf") {
                continue;
            }
            let name = format!("{folder}/{}", path.file_name().unwrap().to_string_lossy());
            list += &format!("    ({name:?}, include_bytes!({:?})),\n", path.display().to_string());
        }
    }
    list += "];\n";
    fs::write(out.join("files.rs"), list).unwrap();

    copy_pdfium(&here, &out);

    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = winresource::WindowsResource::new();
        res.set_icon(here.join("assets/inkleaf.ico").to_str().unwrap());
        res.set("ProductName", "InkLeaf PDF");
        res.set("FileDescription", "InkLeaf PDF");
        if let Err(why) = res.compile() {
            println!("cargo:warning=The program's icon wasn't added: {why}");
        }
    }
}

fn copy_pdfium(here: &Path, out: &Path) {
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap();
    let arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap();
    let arch = if arch == "aarch64" { "arm64" } else { "x64" };
    let (platform, file) = match os.as_str() {
        "windows" => (format!("win-{arch}"), "bin/pdfium.dll"),
        "linux" => (format!("linux-{arch}"), "lib/libpdfium.so"),
        "macos" => (format!("mac-{arch}"), "lib/libpdfium.dylib"),
        _ => return,
    };
    let from = here.join("../third_party/pdfium").join(&platform).join(file);
    println!("cargo:rerun-if-changed={}", from.display());
    if !from.exists() {
        println!("cargo:warning=PDFium isn't there yet. Run: node tools/fetch-pdfium.mjs");
        return;
    }
    // OUT_DIR is somewhere under target/<profile>/build; the program goes in target/<profile>
    let Some(build_dir) = out.ancestors().find(|a| a.file_name().is_some_and(|n| n == "build")) else { return };
    let Some(profile_dir) = build_dir.parent() else { return };
    let to = profile_dir.join(Path::new(file).file_name().unwrap());
    let fresh = fs::metadata(&to).and_then(|t| Ok((t.len(), fs::metadata(&from)?.len()))).map(|(a, b)| a == b);
    if !fresh.unwrap_or(false)
        && let Err(why) = fs::copy(&from, &to)
    {
        println!("cargo:warning=Couldn't put PDFium next to the program: {why}");
    }
}
