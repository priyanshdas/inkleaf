// SPDX-License-Identifier: GPL-3.0-or-later
//! Reading the XML parts inside Office files (which are zip files).

use std::collections::HashMap;
use std::io::{Cursor, Read};

pub(crate) type Node<'a, 'i> = roxmltree::Node<'a, 'i>;

/// The relationships namespace, for r:id and r:embed.
pub(crate) const RELS_NS: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

pub(crate) struct Package {
    zip: zip::ZipArchive<Cursor<Vec<u8>>>,
}

impl Package {
    pub fn open(data: &[u8], what: &str) -> Result<Package, String> {
        zip::ZipArchive::new(Cursor::new(data.to_vec())).map(|zip| Package { zip }).map_err(|_| format!("This doesn't look like a {what} file."))
    }

    pub fn bytes(&mut self, name: &str) -> Option<Vec<u8>> {
        let mut file = self.zip.by_name(name).ok()?;
        // the parts are small, but a bad file could claim otherwise
        let mut out = Vec::with_capacity((file.size() as usize).min(64 << 20));
        file.by_ref().take(512 << 20).read_to_end(&mut out).ok()?;
        Some(out)
    }

    pub fn text(&mut self, name: &str) -> Option<String> {
        self.bytes(name).map(|b| String::from_utf8_lossy(&b).into_owned())
    }

    /// A part's relationships: id → the part they point to (resolved), or
    /// for external links the address itself (marked by `external`).
    pub fn rels(&mut self, part: &str) -> HashMap<String, Rel> {
        let (dir, name) = part.rsplit_once('/').unwrap_or(("", part));
        let Some(text) = self.text(&format!("{dir}/_rels/{name}.rels")) else { return HashMap::new() };
        let Ok(doc) = roxmltree::Document::parse(&text) else { return HashMap::new() };
        doc.descendants()
            .filter(|n| n.tag_name().name() == "Relationship")
            .filter_map(|r| {
                let id = r.attribute("Id")?.to_string();
                let target = r.attribute("Target")?;
                let external = r.attribute("TargetMode") == Some("External");
                Some((id, Rel { target: if external { target.to_string() } else { resolve(dir, target) }, external }))
            })
            .collect()
    }
}

#[derive(Debug, Clone)]
pub(crate) struct Rel {
    pub target: String,
    pub external: bool,
}

/// A relative link from a part's folder, as a path inside the package.
pub(crate) fn resolve(dir: &str, target: &str) -> String {
    let joined = if let Some(absolute) = target.strip_prefix('/') { absolute.to_string() } else { format!("{dir}/{target}") };
    let mut out: Vec<&str> = Vec::new();
    for p in joined.split('/') {
        match p {
            ".." => {
                out.pop();
            }
            "" | "." => {}
            p => out.push(p),
        }
    }
    out.join("/")
}

/// Direct children with this local name, ignoring namespaces.
pub(crate) fn kids<'a, 'i>(node: Option<Node<'a, 'i>>, name: &'static str) -> impl Iterator<Item = Node<'a, 'i>> {
    node.into_iter().flat_map(|n| n.children()).filter(move |c| c.is_element() && c.tag_name().name() == name)
}

pub(crate) fn kid<'a, 'i>(node: Option<Node<'a, 'i>>, name: &'static str) -> Option<Node<'a, 'i>> {
    kids(node, name).next()
}

/// The first element below this one (not itself) with this local name.
pub(crate) fn find<'a, 'i>(node: Option<Node<'a, 'i>>, name: &str) -> Option<Node<'a, 'i>> {
    let node = node?;
    node.descendants().skip(1).find(|n| n.is_element() && n.tag_name().name() == name)
}

/// An attribute by local name, whatever its namespace (w:val, val).
pub(crate) fn attr<'a>(node: Option<Node<'a, '_>>, name: &str) -> Option<&'a str> {
    node?.attributes().find(|a| a.name() == name).map(|a| a.value())
}

pub(crate) fn num(node: Option<Node>, name: &str, fallback: f64) -> f64 {
    attr(node, name).and_then(|v| v.parse().ok()).unwrap_or(fallback)
}

/// A picture's data: URL, for the formats a browser can show.
pub(crate) fn data_url(path: &str, bytes: &[u8]) -> Option<String> {
    let ext = path.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "svg" => "image/svg+xml",
        "webp" => "image/webp",
        // EMF/WMF and friends can't be shown in a browser
        _ => return None,
    };
    Some(format!("data:{mime};base64,{}", base64(bytes)))
}

pub(crate) fn base64(bytes: &[u8]) -> String {
    const A: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(A[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}
