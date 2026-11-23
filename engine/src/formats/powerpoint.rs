// SPDX-License-Identifier: GPL-3.0-or-later
//! PDF to PowerPoint: one slide per page, each showing the page exactly,
//! with the page's text in the slide's notes. The same as 3.x's
//! pdfToPowerPoint (which used pptxgenjs).

use super::zipout::{core_properties, package, xml_text};
use super::{line_spans, page_picture, pieces, to_lines};
use crate::pdfium::PdfDocument;

const A: &str = "http://schemas.openxmlformats.org/drawingml/2006/main";
const R: &str = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const P: &str = "http://schemas.openxmlformats.org/presentationml/2006/main";
const PKG: &str = "http://schemas.openxmlformats.org/package/2006/relationships";
const EMU_PER_PT: f64 = 12700.0;
const HEAD: &str = r#"<?xml version="1.0" encoding="UTF-8" standalone="yes"?>"#;

fn rels(list: &[(&str, &str, String)]) -> Vec<u8> {
    let items: String = list.iter().map(|(id, kind, target)| format!("<Relationship Id=\"{id}\" Type=\"{R}/{kind}\" Target=\"{target}\"/>")).collect();
    format!("{HEAD}\n<Relationships xmlns=\"{PKG}\">{items}</Relationships>").into_bytes()
}

/// An empty shape tree, as every slide, layout and master starts.
const EMPTY_TREE_START: &str = r#"<p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>"#;
const CLR_MAP: &str = r#"<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>"#;

fn theme() -> Vec<u8> {
    let srgb = |name: &str, hex: &str| format!("<a:{name}><a:srgbClr val=\"{hex}\"/></a:{name}>");
    let colours: String = [("dk2", "44546A"), ("lt2", "E7E6E6"), ("accent1", "4472C4"), ("accent2", "ED7D31"), ("accent3", "A5A5A5"), ("accent4", "FFC000"), ("accent5", "5B9BD5"), ("accent6", "70AD47"), ("hlink", "0563C1"), ("folHlink", "954F72")]
        .iter()
        .map(|(n, h)| srgb(n, h))
        .collect();
    let fill = r#"<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>"#.repeat(3);
    let line = r#"<a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>"#.repeat(3);
    let effect = r#"<a:effectStyle><a:effectLst/></a:effectStyle>"#.repeat(3);
    format!(
        r#"{HEAD}
<a:theme xmlns:a="{A}" name="Office Theme"><a:themeElements><a:clrScheme name="Office"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>{colours}</a:clrScheme><a:fontScheme name="Office"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="Office"><a:fillStyleLst>{fill}</a:fillStyleLst><a:lnStyleLst>{line}</a:lnStyleLst><a:effectStyleLst>{effect}</a:effectStyleLst><a:bgFillStyleLst>{fill}</a:bgFillStyleLst></a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>"#
    )
    .into_bytes()
}

/// The box speaker notes sit in on the notes page (portrait, 7.5 × 10 inches).
const NOTES_BOX: &str = r#"<a:xfrm><a:off x="685800" y="4400550"/><a:ext cx="5486400" cy="3600450"/></a:xfrm>"#;

fn notes_body(paragraphs: &str) -> String {
    format!(
        r#"<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:spPr>{NOTES_BOX}</p:spPr><p:txBody><a:bodyPr/><a:lstStyle/>{paragraphs}</p:txBody></p:sp>"#
    )
}

/// Every page as a slide. Slides are the size of the first page; other pages
/// fit inside them, centred, keeping their shape.
pub fn pdf_to_powerpoint(pdf: &PdfDocument, title: &str, progress: &mut dyn FnMut(usize, usize) -> bool) -> Result<Vec<u8>, String> {
    let total = pdf.page_count();
    if total == 0 {
        return Err("This PDF has no pages.".into());
    }
    let mut slides: Vec<(Vec<u8>, String, String)> = Vec::with_capacity(total); // picture, slide, notes
    let (mut slide_w, mut slide_h) = (0.0, 0.0);
    for page in 0..total {
        if !progress(page, total) {
            return Err("Stopped.".into());
        }
        let (list, w, h) = pieces(pdf, page)?;
        if page == 0 {
            // PowerPoint takes slides from 1 to 56 inches a side
            slide_w = w.clamp(72.0, 4032.0);
            slide_h = h.clamp(72.0, 4032.0);
        }
        let (jpeg, _, _) = page_picture(pdf, page, 150.0)?;
        let scale = (slide_w / w).min(slide_h / h);
        let (pw, ph) = (w * scale, h * scale);
        let emu = |pt: f64| (pt * EMU_PER_PT).round() as i64;
        let slide = format!(
            r#"{HEAD}
<p:sld xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}"><p:cSld>{EMPTY_TREE_START}<p:pic><p:nvPicPr><p:cNvPr id="2" name="Page {n}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill><p:spPr><a:xfrm><a:off x="{x}" y="{y}"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>"#,
            n = page + 1,
            x = emu((slide_w - pw) / 2.0),
            y = emu((slide_h - ph) / 2.0),
            cx = emu(pw),
            cy = emu(ph),
        );
        let text: Vec<String> = to_lines(&list).iter().map(|l| line_spans(l).iter().map(|s| s.text.as_str()).collect::<String>()).collect();
        let notes: String = text
            .join("\n")
            .trim()
            .lines()
            .map(|line| format!("<a:p><a:r><a:rPr lang=\"en-GB\" dirty=\"0\"/><a:t>{}</a:t></a:r></a:p>", xml_text(line)))
            .collect();
        slides.push((jpeg, slide, notes));
    }
    progress(total, total);

    let emu = |pt: f64| (pt * EMU_PER_PT).round() as i64;
    let mut types = String::new();
    let mut parts: Vec<(String, Vec<u8>)> = Vec::new();
    let slide_ids: String = (1..=total).map(|n| format!("<p:sldId id=\"{}\" r:id=\"rIdSlide{n}\"/>", 255 + n)).collect();
    parts.push((
        "ppt/presentation.xml".into(),
        format!(
            r#"{HEAD}
<p:presentation xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}" saveSubsetFonts="1"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdMaster"/></p:sldMasterIdLst><p:notesMasterIdLst><p:notesMasterId r:id="rIdNotesMaster"/></p:notesMasterIdLst><p:sldIdLst>{slide_ids}</p:sldIdLst><p:sldSz cx="{}" cy="{}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>"#,
            emu(slide_w),
            emu(slide_h)
        )
        .into_bytes(),
    ));
    let mut presentation_rels = vec![
        ("rIdMaster", "slideMaster", "slideMasters/slideMaster1.xml".to_string()),
        ("rIdNotesMaster", "notesMaster", "notesMasters/notesMaster1.xml".to_string()),
        ("rIdTheme", "theme", "theme/theme1.xml".to_string()),
        ("rIdProps", "presProps", "presProps.xml".to_string()),
        ("rIdView", "viewProps", "viewProps.xml".to_string()),
        ("rIdTables", "tableStyles", "tableStyles.xml".to_string()),
    ];
    let slide_rel_ids: Vec<String> = (1..=total).map(|n| format!("rIdSlide{n}")).collect();
    for (n, id) in slide_rel_ids.iter().enumerate() {
        presentation_rels.push((id.as_str(), "slide", format!("slides/slide{}.xml", n + 1)));
    }
    parts.push(("ppt/_rels/presentation.xml.rels".into(), rels(&presentation_rels)));
    parts.push((
        "ppt/presProps.xml".into(),
        format!("{HEAD}\n<p:presentationPr xmlns:a=\"{A}\" xmlns:r=\"{R}\" xmlns:p=\"{P}\"/>").into_bytes(),
    ));
    parts.push((
        "ppt/viewProps.xml".into(),
        format!("{HEAD}\n<p:viewPr xmlns:a=\"{A}\" xmlns:r=\"{R}\" xmlns:p=\"{P}\"><p:gridSpacing cx=\"76200\" cy=\"76200\"/></p:viewPr>").into_bytes(),
    ));
    parts.push((
        "ppt/tableStyles.xml".into(),
        format!("{HEAD}\n<a:tblStyleLst xmlns:a=\"{A}\" def=\"{{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}}\"/>").into_bytes(),
    ));
    parts.push((
        "ppt/slideMasters/slideMaster1.xml".into(),
        format!(
            r#"{HEAD}
<p:sldMaster xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}"><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg>{EMPTY_TREE_START}</p:spTree></p:cSld>{CLR_MAP}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>"#
        )
        .into_bytes(),
    ));
    parts.push((
        "ppt/slideMasters/_rels/slideMaster1.xml.rels".into(),
        rels(&[("rId1", "slideLayout", "../slideLayouts/slideLayout1.xml".into()), ("rId2", "theme", "../theme/theme1.xml".into())]),
    ));
    parts.push((
        "ppt/slideLayouts/slideLayout1.xml".into(),
        format!(
            r#"{HEAD}
<p:sldLayout xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}" type="blank" preserve="1"><p:cSld name="Blank">{EMPTY_TREE_START}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>"#
        )
        .into_bytes(),
    ));
    parts.push(("ppt/slideLayouts/_rels/slideLayout1.xml.rels".into(), rels(&[("rId1", "slideMaster", "../slideMasters/slideMaster1.xml".into())])));
    parts.push(("ppt/theme/theme1.xml".into(), theme()));
    parts.push(("ppt/theme/theme2.xml".into(), theme()));
    parts.push((
        "ppt/notesMasters/notesMaster1.xml".into(),
        format!(
            r#"{HEAD}
<p:notesMaster xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}"><p:cSld>{EMPTY_TREE_START}{}</p:spTree></p:cSld>{CLR_MAP}</p:notesMaster>"#,
            notes_body("<a:p><a:endParaRPr lang=\"en-GB\"/></a:p>")
        )
        .into_bytes(),
    ));
    parts.push(("ppt/notesMasters/_rels/notesMaster1.xml.rels".into(), rels(&[("rId1", "theme", "../theme/theme2.xml".into())])));

    for (i, (jpeg, slide, notes)) in slides.into_iter().enumerate() {
        let n = i + 1;
        parts.push((format!("ppt/slides/slide{n}.xml"), slide.into_bytes()));
        let mut slide_rels = vec![("rId1", "slideLayout", "../slideLayouts/slideLayout1.xml".to_string()), ("rId2", "image", format!("../media/page{n}.jpeg"))];
        if !notes.is_empty() {
            slide_rels.push(("rId3", "notesSlide", format!("../notesSlides/notesSlide{n}.xml")));
            parts.push((
                format!("ppt/notesSlides/notesSlide{n}.xml"),
                format!(
                    r#"{HEAD}
<p:notes xmlns:a="{A}" xmlns:r="{R}" xmlns:p="{P}"><p:cSld>{EMPTY_TREE_START}{}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:notes>"#,
                    notes_body(&notes)
                )
                .into_bytes(),
            ));
            parts.push((
                format!("ppt/notesSlides/_rels/notesSlide{n}.xml.rels"),
                rels(&[("rId1", "notesMaster", "../notesMasters/notesMaster1.xml".into()), ("rId2", "slide", format!("../slides/slide{n}.xml"))]),
            ));
            types.push_str(&format!("<Override PartName=\"/ppt/notesSlides/notesSlide{n}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml\"/>"));
        }
        parts.push((format!("ppt/slides/_rels/slide{n}.xml.rels"), rels(&slide_rels)));
        parts.push((format!("ppt/media/page{n}.jpeg"), jpeg));
        types.push_str(&format!("<Override PartName=\"/ppt/slides/slide{n}.xml\" ContentType=\"application/vnd.openxmlformats-officedocument.presentationml.slide+xml\"/>"));
    }

    let ct = "application/vnd.openxmlformats-officedocument";
    let content_types = format!(
        r#"{HEAD}
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/ppt/presentation.xml" ContentType="{ct}.presentationml.presentation.main+xml"/><Override PartName="/ppt/presProps.xml" ContentType="{ct}.presentationml.presProps+xml"/><Override PartName="/ppt/viewProps.xml" ContentType="{ct}.presentationml.viewProps+xml"/><Override PartName="/ppt/tableStyles.xml" ContentType="{ct}.presentationml.tableStyles+xml"/><Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="{ct}.presentationml.slideMaster+xml"/><Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="{ct}.presentationml.slideLayout+xml"/><Override PartName="/ppt/notesMasters/notesMaster1.xml" ContentType="{ct}.presentationml.notesMaster+xml"/><Override PartName="/ppt/theme/theme1.xml" ContentType="{ct}.theme+xml"/><Override PartName="/ppt/theme/theme2.xml" ContentType="{ct}.theme+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>{types}</Types>"#
    );
    let mut all = vec![
        ("[Content_Types].xml".to_string(), content_types.into_bytes()),
        (
            "_rels/.rels".to_string(),
            format!(
                r#"{HEAD}
<Relationships xmlns="{PKG}"><Relationship Id="rId1" Type="{R}/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>"#
            )
            .into_bytes(),
        ),
        ("docProps/core.xml".to_string(), core_properties(title)),
    ];
    all.extend(parts);
    package(&all)
}
