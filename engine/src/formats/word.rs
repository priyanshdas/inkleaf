// SPDX-License-Identifier: GPL-3.0-or-later
//! PDF to Word, built from the pages' structure: headings, paragraphs and
//! pictures. It's meant for getting the words out to keep working on them;
//! complex layouts come out as plain paragraphs. The same as 3.x's word.ts.

use super::zipout::{core_properties, package, xml_text};
use super::{Block, PageStructure, Span};

const W: &str = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const EMU_PER_PT: f64 = 12700.0;

fn run(s: &Span) -> String {
    let font = xml_text(s.font);
    let half_points = (s.size * 2.0).round().max(1.0) as i64;
    let mut props = format!("<w:rFonts w:ascii=\"{font}\" w:hAnsi=\"{font}\" w:cs=\"{font}\" w:eastAsia=\"{font}\"/>");
    if s.bold {
        props.push_str("<w:b/><w:bCs/>");
    }
    if s.italic {
        props.push_str("<w:i/><w:iCs/>");
    }
    props.push_str(&format!("<w:sz w:val=\"{half_points}\"/><w:szCs w:val=\"{half_points}\"/>"));
    format!("<w:r><w:rPr>{props}</w:rPr><w:t xml:space=\"preserve\">{}</w:t></w:r>", xml_text(&s.text))
}

fn picture(rel: &str, n: usize, w_pt: f64, h_pt: f64) -> String {
    let (cx, cy) = ((w_pt * EMU_PER_PT).round() as i64, (h_pt * EMU_PER_PT).round() as i64);
    format!(
        r#"<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="{cx}" cy="{cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="{n}" name="Page {n}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="{n}" name="page{n}.jpeg"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="{rel}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>"#
    )
}

/// A Word file from page structure.
pub fn structure_to_word(pages: &[PageStructure], title: &str) -> Result<Vec<u8>, String> {
    let (page_w, page_h) = pages.first().map_or((595.0, 842.0), |p| (p.width, p.height));
    // usable width in points on the first page, for sizing page pictures
    let usable = page_w - 2.0 * 54.0;
    let mut body = String::new();
    let mut images: Vec<Vec<u8>> = Vec::new();
    for (n, page) in pages.iter().enumerate() {
        if n > 0 {
            body.push_str("<w:p><w:r><w:br w:type=\"page\"/></w:r></w:p>");
        }
        for block in &page.blocks {
            match block {
                Block::Picture { data, width, height } => {
                    images.push(data.clone());
                    let w = usable.min(*width as f64 * 72.0 / 150.0);
                    let h = w * (*height as f64 / (*width).max(1) as f64);
                    body.push_str(&picture(&format!("rIdImg{}", images.len()), images.len(), w, h));
                }
                Block::Heading { spans, centred, size, .. } | Block::Paragraph { spans, centred, size } => {
                    let mut props = String::new();
                    if let Block::Heading { level, .. } = block {
                        props.push_str(&format!("<w:pStyle w:val=\"Heading{level}\"/>"));
                    }
                    props.push_str(&format!("<w:spacing w:after=\"{}\"/>", (size * 6.0).round() as i64));
                    if *centred {
                        props.push_str("<w:jc w:val=\"center\"/>");
                    }
                    body.push_str(&format!("<w:p><w:pPr>{props}</w:pPr>{}</w:p>", spans.iter().map(run).collect::<String>()));
                }
            }
        }
    }
    // twips (1/20 pt); margins of 0.75 inch
    body.push_str(&format!(
        "<w:sectPr><w:pgSz w:w=\"{}\" w:h=\"{}\"/><w:pgMar w:top=\"1080\" w:right=\"1080\" w:bottom=\"1080\" w:left=\"1080\" w:header=\"708\" w:footer=\"708\" w:gutter=\"0\"/></w:sectPr>",
        (page_w * 20.0).round() as i64,
        (page_h * 20.0).round() as i64
    ));
    let document = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="{W}" xmlns:r="{R}" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><w:body>{body}</w:body></w:document>"#
    );
    let heading = |id: &str, name: &str, size: u32, level: u32| {
        format!(
            r#"<w:style w:type="paragraph" w:styleId="{id}"><w:name w:val="{name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/><w:outlineLvl w:val="{level}"/></w:pPr><w:rPr><w:b/><w:bCs/><w:sz w:val="{size}"/><w:szCs w:val="{size}"/></w:rPr></w:style>"#
        )
    };
    let styles = format!(
        r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="{W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-GB"/></w:rPr></w:rPrDefault><w:pPrDefault/></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>{}{}</w:styles>"#,
        heading("Heading1", "heading 1", 32, 0),
        heading("Heading2", "heading 2", 26, 1)
    );
    let image_rels: String = (1..=images.len())
        .map(|n| format!("<Relationship Id=\"rIdImg{n}\" Type=\"{R}/image\" Target=\"media/page{n}.jpeg\"/>"))
        .collect();
    let mut parts = vec![
        (
            "[Content_Types].xml".to_string(),
            r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>"#
                .as_bytes()
                .to_vec(),
        ),
        (
            "_rels/.rels".into(),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="{R}/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>"#
            )
            .into_bytes(),
        ),
        ("docProps/core.xml".into(), core_properties(title)),
        ("word/document.xml".into(), document.into_bytes()),
        ("word/styles.xml".into(), styles.into_bytes()),
        (
            "word/_rels/document.xml.rels".into(),
            format!(
                r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="{R}/styles" Target="styles.xml"/>{image_rels}</Relationships>"#
            )
            .into_bytes(),
        ),
    ];
    for (n, data) in images.into_iter().enumerate() {
        parts.push((format!("word/media/page{}.jpeg", n + 1), data));
    }
    package(&parts)
}

pub fn pdf_to_word(pages: &[PageStructure], title: &str) -> Result<Vec<u8>, String> {
    structure_to_word(pages, title)
}
