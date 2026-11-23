// SPDX-License-Identifier: GPL-3.0-or-later
//! A small PowerPoint (.pptx) reader that lays each slide out as HTML, for
//! turning slides into a PDF when LibreOffice isn't installed. A port of
//! 3.x's pptx.ts.
//!
//! It covers what most decks are made of: text boxes and placeholders (with
//! their sizes, colours, bold/italic, alignment and bullets), pictures, solid
//! shape fills and outlines, tables, groups, and slide backgrounds, with
//! positions taken from the slide or inherited from its layout and master.
//! Charts, SmartArt, animations and fancy effects are left out.

use super::escape;
use super::xml::{attr, data_url, find, kid, kids, num, Node, Package, Rel, RELS_NS};
use roxmltree::Document;
use std::collections::HashMap;

const EMU_PER_PT: f64 = 12700.0;

fn pt(emu: f64) -> String {
    format!("{:.2}pt", emu / EMU_PER_PT)
}

#[derive(Debug, Clone, Copy)]
struct Box2 {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

/// The parts of a slide's ancestry things are looked up in.
struct Context<'d, 'i> {
    theme: &'d HashMap<String, String>,
    rels: HashMap<String, Rel>,
    layout: Option<&'d Document<'i>>,
    master: Option<&'d Document<'i>>,
    pictures: &'d mut HashMap<String, Option<String>>,
    package: &'d mut Package,
}

/// A colour from <a:solidFill> or similar, as CSS, honouring theme colours.
fn colour(el: Option<Node>, theme: &HashMap<String, String>) -> Option<String> {
    let el = el?;
    let (hex, modifier) = if let Some(srgb) = kid(Some(el), "srgbClr") {
        (attr(Some(srgb), "val").map(str::to_string), srgb)
    } else if let Some(scheme) = kid(Some(el), "schemeClr") {
        let val = attr(Some(scheme), "val").unwrap_or_default();
        let key = match val {
            "tx1" => "dk1",
            "bg1" => "lt1",
            "tx2" => "dk2",
            "bg2" => "lt2",
            other => other,
        };
        (theme.get(key).cloned(), scheme)
    } else {
        let sys = kid(Some(el), "sysClr")?;
        (attr(Some(sys), "lastClr").map(str::to_string), sys)
    };
    let hex = hex?;
    let channel = |i: usize| hex.get(i..i + 2).and_then(|h| u8::from_str_radix(h, 16).ok()).unwrap_or(0) as f64;
    let mut rgb = [channel(0), channel(2), channel(4)];
    // lumMod / lumOff: the "lighter 40%" style variants Office uses
    let lum_mod = num(kid(Some(modifier), "lumMod"), "val", 100000.0) / 100000.0;
    let lum_off = num(kid(Some(modifier), "lumOff"), "val", 0.0) / 100000.0;
    if lum_mod != 1.0 || lum_off != 0.0 {
        rgb = rgb.map(|v| (v * lum_mod + 255.0 * lum_off).min(255.0).round());
    }
    let alpha = num(kid(Some(modifier), "alpha"), "val", 100000.0) / 100000.0;
    let [r, g, b] = rgb.map(|v| v as u8);
    Some(if alpha < 1.0 { format!("rgba({r},{g},{b},{alpha:.2})") } else { format!("rgb({r},{g},{b})") })
}

fn read_theme(doc: Option<&Document>) -> HashMap<String, String> {
    let mut out: HashMap<String, String> =
        [("dk1", "000000"), ("lt1", "FFFFFF"), ("dk2", "1F2937"), ("lt2", "E5E7EB")].into_iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
    if let Some(scheme) = doc.and_then(|d| find(Some(d.root_element()), "clrScheme")) {
        for c in scheme.children().filter(|c| c.is_element()) {
            let v = attr(kid(Some(c), "srgbClr"), "val").or_else(|| attr(kid(Some(c), "sysClr"), "lastClr"));
            if let Some(v) = v {
                out.insert(c.tag_name().name().to_string(), v.to_string());
            }
        }
    }
    out
}

fn xfrm_box(x: Option<Node>) -> Option<Box2> {
    let (off, ext) = (kid(x, "off")?, kid(x, "ext")?);
    Some(Box2 { x: num(Some(off), "x", 0.0), y: num(Some(off), "y", 0.0), w: num(Some(ext), "cx", 0.0), h: num(Some(ext), "cy", 0.0) })
}

/// A placeholder's position, from the layout or master when the slide doesn't say.
fn inherited_box(ph: Option<Node>, ctx: &Context) -> Option<Box2> {
    let ph = ph?;
    let kind = attr(Some(ph), "type").unwrap_or("body");
    let idx = attr(Some(ph), "idx");
    for (doc, is_master) in [(ctx.layout, false), (ctx.master, true)] {
        let Some(doc) = doc else { continue };
        for sp in doc.descendants().filter(|n| n.is_element() && n.tag_name().name() == "sp") {
            let Some(other) = find(kid(Some(sp), "nvSpPr"), "ph") else { continue };
            let same_idx = idx.is_some() && attr(Some(other), "idx") == idx;
            let same_type = attr(Some(other), "type").unwrap_or("body") == kind;
            if same_idx || (same_type && is_master) || (same_type && idx.is_none()) {
                if let Some(b) = xfrm_box(find(kid(Some(sp), "spPr"), "xfrm")) {
                    return Some(b);
                }
            }
        }
    }
    None
}

/// Default text size for a placeholder kind, in points.
fn default_size(kind: Option<&str>) -> f64 {
    match kind {
        Some("title") | Some("ctrTitle") => 40.0,
        Some("subTitle") => 24.0,
        Some("body") | Some("obj") => 22.0,
        _ => 18.0,
    }
}

fn text_html(body: Option<Node>, ph_type: Option<&str>, theme: &HashMap<String, String>) -> String {
    let Some(body) = body else { return String::new() };
    let anchor = attr(kid(Some(body), "bodyPr"), "anchor");
    let is_title = matches!(ph_type, Some("title") | Some("ctrTitle"));
    let justify = match anchor {
        Some("ctr") => "center",
        Some("b") => "flex-end",
        _ if is_title => "center",
        _ => "flex-start",
    };
    let bulleted = matches!(ph_type, Some("body") | Some("obj"));
    let mut paragraphs = String::new();
    for p in kids(Some(body), "p") {
        let p_pr = kid(Some(p), "pPr");
        let level = num(p_pr, "lvl", 0.0);
        // title slides centre their title and subtitle unless told otherwise
        let centred_kind = matches!(ph_type, Some("ctrTitle") | Some("subTitle"));
        let align = match attr(p_pr, "algn") {
            Some("ctr") => "center",
            Some("r") => "right",
            Some("just") => "justify",
            Some("l") => "left",
            _ if centred_kind => "center",
            _ => "left",
        };
        let no_bullet = kid(p_pr, "buNone").is_some();
        let bullet_char = attr(kid(p_pr, "buChar"), "char");
        let mut html = String::new();
        for r in p.children().filter(|c| c.is_element()) {
            match r.tag_name().name() {
                "br" => html.push_str("<br>"),
                "r" | "fld" => {
                    let r_pr = kid(Some(r), "rPr");
                    let size = num(r_pr, "sz", default_size(ph_type) * 100.0) / 100.0;
                    let mut css = vec![format!("font-size:{}pt", trim_number(size))];
                    if attr(r_pr, "b") == Some("1") {
                        css.push("font-weight:700".into());
                    }
                    if attr(r_pr, "i") == Some("1") {
                        css.push("font-style:italic".into());
                    }
                    if attr(r_pr, "u").is_some_and(|u| u != "none") {
                        css.push("text-decoration:underline".into());
                    }
                    if let Some(c) = colour(kid(r_pr, "solidFill"), theme) {
                        css.push(format!("color:{c}"));
                    }
                    let text: String = kid(Some(r), "t").map(|t| t.text().unwrap_or_default().to_string()).unwrap_or_default();
                    html.push_str(&format!("<span style=\"{}\">{}</span>", css.join(";"), escape(&text)));
                }
                _ => {}
            }
        }
        let show_bullet = (bulleted || bullet_char.is_some()) && !no_bullet && !html.trim().is_empty();
        let bullet = if show_bullet { format!("<span class=\"bu\">{}</span>", escape(bullet_char.unwrap_or("•"))) } else { String::new() };
        let empty = html.trim().is_empty();
        paragraphs.push_str(&format!(
            "<p style=\"text-align:{align};margin-left:{}pt\">{bullet}{}</p>",
            trim_number(level * 24.0),
            if empty { "&nbsp;" } else { &html }
        ));
    }
    format!("<div class=\"tx\" style=\"justify-content:{justify}\">{paragraphs}</div>")
}

/// A number as JavaScript prints it: 18 not 18.0, 13.5 as 13.5.
fn trim_number(v: f64) -> String {
    if v.fract() == 0.0 { format!("{}", v as i64) } else { format!("{v}") }
}

fn picture_url(embed: Option<&str>, ctx: &mut Context) -> Option<String> {
    let rel = ctx.rels.get(embed?)?;
    if rel.external {
        return None;
    }
    let target = rel.target.clone();
    if let Some(hit) = ctx.pictures.get(&target) {
        return hit.clone();
    }
    let url = ctx.package.bytes(&target).and_then(|b| data_url(&target, &b));
    ctx.pictures.insert(target, url.clone());
    url
}

type Map2<'m> = &'m dyn Fn(Box2) -> Box2;

fn shapes(tree: Node, ctx: &mut Context, map: Map2) -> String {
    let mut out: Vec<String> = Vec::new();
    for el in tree.children().filter(|c| c.is_element()) {
        match el.tag_name().name() {
            "grpSp" => {
                let g = find(kid(Some(el), "grpSpPr"), "xfrm");
                let (outer, ch_off, ch_ext) = (xfrm_box(g), kid(g, "chOff"), kid(g, "chExt"));
                if let (Some(b), Some(off), Some(ext)) = (outer, ch_off, ch_ext) {
                    let nonzero = |v: f64, other: f64| if v != 0.0 { v } else if other != 0.0 { other } else { 1.0 };
                    let sx = b.w / nonzero(num(Some(ext), "cx", 0.0), b.w);
                    let sy = b.h / nonzero(num(Some(ext), "cy", 0.0), b.h);
                    let (ox, oy) = (num(Some(off), "x", 0.0), num(Some(off), "y", 0.0));
                    let inner = |c: Box2| map(Box2 { x: b.x + (c.x - ox) * sx, y: b.y + (c.y - oy) * sy, w: c.w * sx, h: c.h * sy });
                    out.push(shapes(el, ctx, &inner));
                } else {
                    out.push(shapes(el, ctx, map));
                }
            }
            "sp" | "cxnSp" => {
                let sp_pr = kid(Some(el), "spPr");
                let ph = find(kid(Some(el), "nvSpPr"), "ph");
                let Some(raw) = xfrm_box(kid(sp_pr, "xfrm")).or_else(|| inherited_box(ph, ctx)) else { continue };
                let b = map(raw);
                let mut css = vec![format!("left:{}", pt(b.x)), format!("top:{}", pt(b.y)), format!("width:{}", pt(b.w)), format!("height:{}", pt(b.h))];
                let rot = num(kid(sp_pr, "xfrm"), "rot", 0.0) / 60000.0;
                if rot != 0.0 {
                    css.push(format!("transform:rotate({}deg)", trim_number(rot)));
                }
                if let Some(fill) = colour(kid(sp_pr, "solidFill"), ctx.theme) {
                    css.push(format!("background:{fill}"));
                }
                let ln = kid(sp_pr, "ln");
                if let Some(line) = colour(kid(ln, "solidFill"), ctx.theme).filter(|_| kid(ln, "noFill").is_none()) {
                    css.push(format!("border:{}pt solid {line}", trim_number((num(ln, "w", 12700.0) / EMU_PER_PT).max(0.75))));
                }
                match attr(kid(sp_pr, "prstGeom"), "prst") {
                    Some("ellipse") => css.push("border-radius:50%".into()),
                    Some("roundRect") => css.push("border-radius:8pt".into()),
                    _ => {}
                }
                let kind = ph.map(|p| attr(Some(p), "type").unwrap_or("body"));
                out.push(format!("<div class=\"sp\" style=\"{}\">{}</div>", css.join(";"), text_html(kid(Some(el), "txBody"), kind, ctx.theme)));
            }
            "pic" => {
                let raw = xfrm_box(find(kid(Some(el), "spPr"), "xfrm"));
                let embed = find(kid(Some(el), "blipFill"), "blip").and_then(|b| b.attribute((RELS_NS, "embed")));
                let url = picture_url(embed, ctx);
                if let (Some(raw), Some(url)) = (raw, url) {
                    let b = map(raw);
                    out.push(format!("<img class=\"sp\" src=\"{url}\" style=\"left:{};top:{};width:{};height:{}\">", pt(b.x), pt(b.y), pt(b.w), pt(b.h)));
                }
            }
            "graphicFrame" => {
                let (Some(raw), Some(tbl)) = (xfrm_box(kid(Some(el), "xfrm")), find(Some(el), "tbl")) else { continue };
                let b = map(raw);
                let rows: String = kids(Some(tbl), "tr")
                    .map(|tr| format!("<tr>{}</tr>", kids(Some(tr), "tc").map(|tc| format!("<td>{}</td>", text_html(kid(Some(tc), "txBody"), None, ctx.theme))).collect::<String>()))
                    .collect();
                out.push(format!("<table class=\"sp\" style=\"left:{};top:{};width:{}\">{rows}</table>", pt(b.x), pt(b.y), pt(b.w)));
            }
            _ => {}
        }
    }
    out.join("\n")
}

fn background(docs: [Option<&Document>; 3], ctx: &mut Context) -> String {
    for doc in docs.into_iter().flatten() {
        let Some(bg_pr) = find(find(Some(doc.root_element()), "bg"), "bgPr") else { continue };
        if let Some(solid) = colour(kid(Some(bg_pr), "solidFill"), ctx.theme) {
            return format!("background:{solid}");
        }
        if let Some(blip) = find(kid(Some(bg_pr), "blipFill"), "blip") {
            if let Some(url) = picture_url(blip.attribute((RELS_NS, "embed")), ctx) {
                return format!("background:url(\"{url}\") center / cover");
            }
        }
    }
    "background:#fff".into()
}

pub(super) struct Deck {
    pub html: String,
    /// Slide size in inches.
    pub width: f64,
    pub height: f64,
}

fn parse(text: &Option<String>) -> Option<Document<'_>> {
    text.as_deref().and_then(|t| Document::parse(t).ok())
}

/// The deck as one HTML page, one slide per printed page.
pub(super) fn to_html(data: &[u8]) -> Result<Deck, String> {
    let not_pptx = "This doesn't look like a PowerPoint file.";
    let mut package = Package::open(data, "PowerPoint")?;
    let pres_text = package.text("ppt/presentation.xml");
    let pres = parse(&pres_text).ok_or(not_pptx)?;
    let size = find(Some(pres.root_element()), "sldSz");
    let (cx, cy) = (num(size, "cx", 12192000.0), num(size, "cy", 6858000.0));
    let pres_rels = package.rels("ppt/presentation.xml");
    let ids: Vec<String> = pres
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "sldId")
        .filter_map(|n| n.attribute((RELS_NS, "id")).map(str::to_string))
        .collect();
    let theme_file = pres_rels
        .values()
        .map(|r| r.target.clone())
        .find(|t| t.contains("theme/theme") && t.ends_with(".xml"))
        .unwrap_or_else(|| "ppt/theme/theme1.xml".into());
    let theme_text = package.text(&theme_file);
    let theme = read_theme(parse(&theme_text).as_ref());
    let mut pictures: HashMap<String, Option<String>> = HashMap::new();

    let mut slides = Vec::new();
    for id in ids {
        let Some(file) = pres_rels.get(&id).map(|r| r.target.clone()) else { continue };
        let slide_text = package.text(&file);
        let Some(slide) = parse(&slide_text) else { continue };
        let rels = package.rels(&file);
        let layout_file = rels.values().map(|r| r.target.clone()).find(|t| t.contains("slideLayouts/"));
        let layout_text = layout_file.as_ref().and_then(|f| package.text(f));
        let master_file = layout_file.as_ref().and_then(|f| package.rels(f).into_values().map(|r| r.target).find(|t| t.contains("slideMasters/")));
        let master_text = master_file.as_ref().and_then(|f| package.text(f));
        let (layout, master) = (parse(&layout_text), parse(&master_text));
        let mut ctx = Context { theme: &theme, rels, layout: layout.as_ref(), master: master.as_ref(), pictures: &mut pictures, package: &mut package };
        let tree = find(Some(slide.root_element()), "spTree");
        let bg = background([Some(&slide), layout.as_ref(), master.as_ref()], &mut ctx);
        let identity = |b: Box2| b;
        let inner = tree.map(|t| shapes(t, &mut ctx, &identity)).unwrap_or_default();
        slides.push(format!("<section class=\"slide\" style=\"{bg}\">{inner}</section>"));
    }
    if slides.is_empty() {
        return Err("This presentation has no slides.".into());
    }

    let (w, h) = (cx / EMU_PER_PT, cy / EMU_PER_PT);
    let ink = theme.get("dk1").cloned().unwrap_or_else(|| "000000".into());
    let html = format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><style>
@page {{ size: {w}pt {h}pt; margin: 0; }}
html, body {{ margin: 0; padding: 0; }}
* {{ font-variant-ligatures: none; font-feature-settings: "liga" 0, "clig" 0; }}
body {{ font-family: Calibri, Carlito, "Segoe UI", Arial, sans-serif; color: #{ink}; -webkit-print-color-adjust: exact; }}
.slide {{ position: relative; width: {w}pt; height: {h}pt; overflow: hidden; break-after: page; }}
.slide:last-child {{ break-after: auto; }}
.sp {{ position: absolute; box-sizing: border-box; }}
.tx {{ display: flex; flex-direction: column; height: 100%; padding: 3.6pt 7.2pt; box-sizing: border-box; overflow: hidden; }}
.tx p {{ margin: 0 0 4pt; line-height: 1.15; }}
.bu {{ display: inline-block; width: 1.1em; }}
table.sp {{ border-collapse: collapse; }}
table.sp td {{ border: 0.75pt solid #9ca3af; vertical-align: top; padding: 0; }}
table.sp .tx {{ height: auto; }}
img.sp {{ object-fit: fill; }}
</style></head><body>{}</body></html>"#,
        slides.join("\n"),
        w = trim_number(w),
        h = trim_number(h),
    );
    Ok(Deck { html, width: w / 72.0, height: h / 72.0 })
}
