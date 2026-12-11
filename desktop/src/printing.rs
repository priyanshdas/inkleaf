// The print preview, as 3.x has it. The document is saved to memory first
// (so every mark, form value and crop is exactly as it will be in the
// file); the preview shows every page as it will print, which pages to
// print and how (paper, orientation, pages per sheet, booklets, scale,
// margins), and saving toner. It follows every change. Windows 11's print
// dialog has no preview of its own for desktop apps, so this is it.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use gpui::{
    div, img, prelude::*, px, uniform_list, AnyElement, App, Context, Entity, EventEmitter, Focusable, FontWeight, ImageSource,
    ObjectFit, RenderImage, SharedString, Subscription, Task, Window,
};
use image::{Frame, ImageBuffer};
use inkleaf_engine::pdfium::{Bitmap, PdfDocument, PixelOrder, RenderRequest};
use inkleaf_engine::print::{
    draw_sheet, local_paper, page_size, parse_ranges, plan_sheets, save_toner, scaled_pages, sheet_caption, Margins, Order,
    Orientation, Paper, PrintSettings, Scale, SheetPlan, Toner, PER_SHEET,
};
use smallvec::SmallVec;

use crate::controls::{choice, dropdown, tick, OpenList};
use crate::printer::Job;
use crate::textbox::{TextBox, TextBoxEvent};
use crate::theme::colors;
use crate::ui::icon;

/// The preview's pictures, in pixels across and down.
const PREVIEW_W: f32 = 150.;
const PREVIEW_H: f32 = 200.;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Which {
    All,
    Current,
    Some,
}

pub enum PreviewEvent {
    Cancelled,
    Print(Job),
}

/// The region part of the person's language setting ("IN" in en-IN).
#[cfg(windows)]
fn region() -> Option<String> {
    let mut name = [0u16; 85];
    // SAFETY: the buffer is as long as the call is told
    let len = unsafe { windows::Win32::Globalization::GetUserDefaultLocaleName(&mut name) };
    let locale = String::from_utf16_lossy(&name[..(len.max(1) - 1) as usize]);
    locale.split('-').nth(1).map(str::to_string)
}

#[cfg(not(windows))]
fn region() -> Option<String> {
    let locale = ["LC_PAPER", "LC_ALL", "LANG"].iter().find_map(|v| std::env::var(v).ok().filter(|s| !s.is_empty()))?;
    locale.split(['_', '-', '.']).nth(1).map(str::to_string)
}

/// Millimetres in the units the paper is measured in.
fn shown(mm: f64, inches: bool) -> String {
    let v = if inches { (mm / 25.4 * 100.).round() / 100. } else { (mm * 10.).round() / 10. };
    format!("{v}")
}

/// The boxes for numbers and page lists in the preview.
struct Boxes {
    range: Entity<TextBox>,
    percent: Entity<TextBox>,
    scale_range: Entity<TextBox>,
    top: Entity<TextBox>,
    bottom: Entity<TextBox>,
    left: Entity<TextBox>,
    right: Entity<TextBox>,
}

pub struct PrintPreview {
    pdf: Arc<PdfDocument>,
    bytes: Arc<[u8]>,
    name: String,
    count: usize,
    current: usize,
    sizes: Vec<(f64, f64)>,
    which: Which,
    pub settings: PrintSettings,
    pub toner: Toner,
    usual: Paper,
    boxes: Boxes,
    lists: OpenList,
    /// "Scale applies to: Only pages" is picked (before any pages are typed).
    scale_some: bool,
    /// Each page's picture for each way of saving toner (plain printing).
    pictures: HashMap<(usize, Toner), Arc<RenderImage>>,
    /// The laid-out sheets, drawn for the settings as they are now.
    sheets: Vec<Option<Arc<RenderImage>>>,
    plan: Option<SheetPlan>,
    /// Bumped by every change, so sheets drawn for old settings are thrown away.
    generation: u64,
    drawing: bool,
    redraw_soon: Option<Task<()>>,
    unused: Vec<Arc<RenderImage>>,
    error: Option<String>,
    _subscriptions: Vec<Subscription>,
}

impl EventEmitter<PreviewEvent> for PrintPreview {}

impl PrintPreview {
    pub fn new(
        pdf: Arc<PdfDocument>,
        bytes: Arc<[u8]>,
        name: String,
        current: usize,
        settings: PrintSettings,
        toner: Toner,
        cx: &mut Context<Self>,
    ) -> PrintPreview {
        let count = pdf.page_count();
        let sizes = (0..count).map(|i| page_size(&pdf, i).unwrap_or((595., 842.))).collect();
        let usual = local_paper(region().as_deref());
        let new_box = |placeholder: &str, text: String, cx: &mut Context<Self>| {
            cx.new(|cx| {
                let mut b = TextBox::new(placeholder.to_string(), cx);
                b.set_text(text, cx);
                b
            })
        };
        let inches = (if settings.paper == Paper::Auto { usual } else { settings.paper }).uses_inches();
        let boxes = Boxes {
            range: new_box("e.g. 1-3, 5", String::new(), cx),
            percent: new_box("100", format!("{}", settings.percent), cx),
            scale_range: new_box("e.g. 1-3, 5", settings.scale_only.clone(), cx),
            top: new_box("", shown(settings.custom.top, inches), cx),
            bottom: new_box("", shown(settings.custom.bottom, inches), cx),
            left: new_box("", shown(settings.custom.left, inches), cx),
            right: new_box("", shown(settings.custom.right, inches), cx),
        };
        let mut subscriptions = vec![cx.subscribe(&boxes.range, |p, _, e: &TextBoxEvent, cx| match e {
            TextBoxEvent::Changed => {
                p.which = Which::Some;
                p.error = None;
                p.changed(cx);
            }
            TextBoxEvent::Submitted { .. } => p.print(cx),
            TextBoxEvent::Cancelled => cx.emit(PreviewEvent::Cancelled),
        })];
        for b in [&boxes.percent, &boxes.scale_range, &boxes.top, &boxes.bottom, &boxes.left, &boxes.right] {
            subscriptions.push(cx.subscribe(b, |p, _, e: &TextBoxEvent, cx| match e {
                TextBoxEvent::Changed => {
                    p.read_boxes(cx);
                    p.error = None;
                    p.changed(cx);
                }
                TextBoxEvent::Submitted { .. } => p.print(cx),
                TextBoxEvent::Cancelled => cx.emit(PreviewEvent::Cancelled),
            }));
        }
        PrintPreview {
            scale_some: !settings.scale_only.is_empty(),
            pdf,
            bytes,
            name,
            count,
            current: current.min(count.saturating_sub(1)),
            sizes,
            which: Which::All,
            settings,
            toner,
            usual,
            boxes,
            lists: OpenList::default(),
            pictures: HashMap::new(),
            sheets: Vec::new(),
            plan: None,
            generation: 0,
            drawing: false,
            redraw_soon: None,
            unused: Vec::new(),
            error: None,
            _subscriptions: subscriptions,
        }
    }

    fn inches(&self) -> bool {
        (if self.settings.paper == Paper::Auto { self.usual } else { self.settings.paper }).uses_inches()
    }

    /// The numbers typed in the boxes, into the settings (ones that don't
    /// make sense leave the setting as it was).
    fn read_boxes(&mut self, cx: &mut Context<Self>) {
        let number = |b: &Entity<TextBox>, cx: &Context<Self>| b.read(cx).text().trim().replace(',', ".").parse::<f64>().ok();
        if let Some(p) = number(&self.boxes.percent, cx).filter(|p| (10. ..=400.).contains(p)) {
            self.settings.percent = p;
        }
        self.settings.scale_only = if self.scale_some { self.boxes.scale_range.read(cx).text().trim().to_string() } else { String::new() };
        let per = if self.inches() { 25.4 } else { 1. };
        let side = |b: &Entity<TextBox>, was: f64, cx: &Context<Self>| number(b, cx).filter(|v| *v >= 0. && *v * per < 200.).map(|v| v * per).unwrap_or(was);
        let c = self.settings.custom;
        self.settings.custom.top = side(&self.boxes.top, c.top, cx);
        self.settings.custom.bottom = side(&self.boxes.bottom, c.bottom, cx);
        self.settings.custom.left = side(&self.boxes.left, c.left, cx);
        self.settings.custom.right = side(&self.boxes.right, c.right, cx);
    }

    /// The margin boxes again, in the units of the paper now picked.
    fn show_margins(&mut self, cx: &mut Context<Self>) {
        let inches = self.inches();
        let c = self.settings.custom;
        for (b, v) in [(&self.boxes.top, c.top), (&self.boxes.bottom, c.bottom), (&self.boxes.left, c.left), (&self.boxes.right, c.right)] {
            b.update(cx, |b, cx| b.set_text(shown(v, inches), cx));
        }
    }

    /// Something changed: the sheets are drawn again a moment later.
    fn changed(&mut self, cx: &mut Context<Self>) {
        self.generation += 1;
        self.unused.extend(self.sheets.drain(..).flatten());
        self.plan = None;
        self.drawing = false;
        self.redraw_soon = Some(cx.spawn(async move |p, cx| {
            cx.background_executor().timer(Duration::from_millis(120)).await;
            p.update(cx, |p, cx| {
                p.redraw_soon = None;
                cx.notify();
            })
            .ok();
        }));
        cx.notify();
    }

    fn set(&mut self, change: impl FnOnce(&mut PrintSettings), cx: &mut Context<Self>) {
        let inches_before = self.inches();
        change(&mut self.settings);
        if self.inches() != inches_before {
            self.show_margins(cx);
        }
        self.changed(cx);
    }

    fn reset(&mut self, cx: &mut Context<Self>) {
        self.settings = PrintSettings::default();
        self.scale_some = false;
        let percent = format!("{}", self.settings.percent);
        self.boxes.percent.update(cx, |b, cx| b.set_text(percent, cx));
        self.boxes.scale_range.update(cx, |b, cx| b.set_text("", cx));
        self.show_margins(cx);
        self.changed(cx);
    }

    /// The pages that would print now, or why there are none.
    fn chosen(&self, cx: &App) -> Result<Vec<usize>, String> {
        match self.which {
            Which::All => Ok((0..self.count).collect()),
            Which::Current => Ok(vec![self.current]),
            Which::Some => parse_ranges(self.boxes.range.read(cx).text(), self.count).map(|g| g.into_iter().flatten().collect()),
        }
    }

    fn print(&mut self, cx: &mut Context<Self>) {
        self.read_boxes(cx);
        if self.scale_some && scaled_pages(&self.settings, self.count).is_none() {
            self.error = Some("Check the pages the scale applies to.".into());
            cx.notify();
            return;
        }
        match self.chosen(cx) {
            Ok(pages) => cx.emit(PreviewEvent::Print(Job {
                pdf: self.pdf.clone(),
                bytes: self.bytes.clone(),
                name: self.name.clone(),
                pages,
                sizes: self.sizes.clone(),
                settings: self.settings.clone(),
                toner: self.toner,
                usual: self.usual,
            })),
            Err(why) => {
                self.error = Some(why);
                cx.notify();
            }
        }
    }

    // --- drawing the preview ------------------------------------------------------------------

    fn picture_from(bitmap: Bitmap) -> Option<Arc<RenderImage>> {
        let buffer = ImageBuffer::from_raw(bitmap.width, bitmap.height, bitmap.pixels)?;
        let frames: SmallVec<[Frame; 1]> = SmallVec::from_elem(Frame::new(buffer), 1);
        Some(Arc::new(RenderImage::new(frames)))
    }

    /// Draws the next page picture in sight that isn't drawn yet (plain printing).
    fn ask_for_pages(&mut self, range: std::ops::Range<usize>, scale_factor: f32, cx: &mut Context<Self>) {
        if self.drawing {
            return;
        }
        let toner = self.toner;
        let Some(page) = range.clone().find(|i| *i < self.count && !self.pictures.contains_key(&(*i, toner))) else { return };
        self.drawing = true;
        let pdf = self.pdf.clone();
        let (w, h) = self.sizes[page];
        let scale = (PREVIEW_W as f64 / w).min(PREVIEW_H as f64 / h) * scale_factor as f64;
        let job = cx.background_spawn(async move {
            let request = RenderRequest { for_printing: true, ..RenderRequest::page(page, scale) };
            let mut bitmap = pdf.render(request).ok()??;
            save_toner(&mut bitmap.pixels, PixelOrder::Bgra, toner);
            Self::picture_from(bitmap)
        });
        cx.spawn(async move |p, cx| {
            let picture = job.await;
            p.update(cx, |p, cx| {
                p.drawing = false;
                // a page that wouldn't draw shows blank rather than being tried forever
                let picture = picture.unwrap_or_else(|| Arc::new(RenderImage::new(SmallVec::new())));
                p.pictures.insert((page, toner), picture);
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    /// Draws the next laid-out sheet in sight that isn't drawn yet.
    fn ask_for_sheets(&mut self, range: std::ops::Range<usize>, scale_factor: f32, cx: &mut Context<Self>) {
        if self.drawing || self.redraw_soon.is_some() {
            return;
        }
        let Some(plan) = self.plan.clone() else { return };
        let Some(n) = range.clone().find(|i| *i < plan.sheets.len() && self.sheets.get(*i).is_some_and(Option::is_none)) else { return };
        self.drawing = true;
        let generation = self.generation;
        let (pdf, settings, sizes, toner) = (self.pdf.clone(), self.settings.clone(), self.sizes.clone(), self.toner);
        // as many dots per inch as make the sheet's long side PREVIEW_H on screen
        let dpi = (PREVIEW_H as f64 * scale_factor as f64 / (plan.paper_w.max(plan.paper_h) / 25.4)).max(10.);
        let job = cx.background_spawn(async move {
            let bitmap = draw_sheet(&pdf, &plan, &plan.sheets[n], &settings, &sizes, dpi, toner, PixelOrder::Bgra, None).ok()??;
            Self::picture_from(bitmap)
        });
        cx.spawn(async move |p, cx| {
            let picture = job.await;
            p.update(cx, |p, cx| {
                if p.generation != generation {
                    return;
                }
                p.drawing = false;
                if let Some(slot) = p.sheets.get_mut(n) {
                    *slot = Some(picture.unwrap_or_else(|| Arc::new(RenderImage::new(SmallVec::new()))));
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    // --- the settings ---------------------------------------------------------------------------

    fn row(label: &str, control: impl IntoElement, cx: &App) -> AnyElement {
        let c = colors(cx);
        div()
            .flex()
            .flex_col()
            .gap(px(4.))
            .pt(px(8.))
            .child(div().text_size(px(12.5)).text_color(c.ink2).child(label.to_string()))
            .child(control)
            .into_any_element()
    }

    /// Opens or closes the drop-down list `id`.
    fn toggle_list(&mut self, id: &'static str, cx: &mut Context<Self>) {
        if self.lists.id == Some(id) {
            self.lists.close();
        } else {
            self.lists.toggle(id);
        }
        cx.notify();
    }

    fn list<T: Copy + PartialEq + 'static>(
        &self,
        id: &'static str,
        choices: Vec<(T, String)>,
        value: T,
        enabled: bool,
        pick: impl Fn(&mut PrintPreview, T, &mut Window, &mut Context<PrintPreview>) + 'static,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let me = cx.entity().downgrade();
        let toggle_me = me.clone();
        let pick = std::rc::Rc::new(pick);
        dropdown(
            id,
            choices,
            value,
            self.lists.id == Some(id),
            enabled,
            move |_, cx| {
                toggle_me.update(cx, |p, cx| p.toggle_list(id, cx)).ok();
            },
            move |v, window, cx| {
                let pick = pick.clone();
                me.update(cx, |p, cx| {
                    p.lists.close();
                    pick(p, v, window, cx);
                })
                .ok();
            },
            cx,
        )
    }

    fn settings_panel(&mut self, chosen: &Result<Vec<usize>, String>, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let me = cx.entity().downgrade();
        let s = self.settings.clone();

        let summary = match chosen {
            Ok(pages) if pages.len() == 1 => "1 page will print.".to_string(),
            Ok(pages) => format!("{} pages will print.", pages.len()),
            Err(_) => String::new(),
        };
        let error = self.error.clone().or_else(|| match (chosen, self.boxes.range.read(cx).text().trim().is_empty()) {
            (Err(why), false) if self.which == Which::Some => Some(why.clone()),
            _ => None,
        });

        let pick_which = |which: Which| {
            let me = me.clone();
            move |window: &mut Window, cx: &mut App| {
                me.update(cx, |p, cx| {
                    p.which = which;
                    p.error = None;
                    if which == Which::Some {
                        let focus = p.boxes.range.read(cx).focus_handle(cx);
                        window.focus(&focus, cx);
                    }
                    p.changed(cx);
                })
                .ok();
            }
        };
        let mut panel = div()
            .id("print-options")
            .w(px(290.))
            .flex_none()
            .h_full()
            .overflow_y_scroll()
            .px(px(16.))
            .py(px(12.))
            .border_l_1()
            .border_color(c.line)
            .text_size(px(13.))
            .child(div().text_size(px(12.)).font_weight(FontWeight(600.)).text_color(c.ink2).pb(px(4.)).child("Pages to print"))
            .child(choice("print-all", format!("All pages ({})", self.count), self.which == Which::All, pick_which(Which::All), cx));
        if self.count > 1 {
            panel = panel
                .child(choice("print-current", format!("Current page ({})", self.current + 1), self.which == Which::Current, pick_which(Which::Current), cx))
                .child(choice("print-some", "Pages:".into(), self.which == Which::Some, pick_which(Which::Some), cx))
                .child(div().ml(px(24.)).h(px(30.)).child(self.boxes.range.clone()));
        }
        panel = panel
            .child(div().pt(px(8.)).text_size(px(12.5)).text_color(c.ink3).child(summary))
            .children(error.map(|e| div().pt(px(4.)).text_size(px(12.5)).text_color(c.danger).child(e)));

        // --- layout
        let reset_me = me.clone();
        let mut papers = vec![(Paper::Auto, format!("Usual ({})", self.usual.name()))];
        papers.extend(Paper::ALL.iter().map(|p| (*p, p.name().to_string())));
        let layout_head = div()
            .flex()
            .items_center()
            .pt(px(16.))
            .mt(px(14.))
            .border_t_1()
            .border_color(c.line)
            .child(div().flex_1().text_size(px(14.)).font_weight(FontWeight(650.)).child("Layout"))
            .when(!s.is_plain(), |d| {
                d.child(
                    div()
                        .id("print-reset")
                        .px(px(10.))
                        .py(px(3.))
                        .rounded(px(6.))
                        .border_1()
                        .border_color(c.line_strong)
                        .text_size(px(12.))
                        .cursor_pointer()
                        .hover(|st| st.bg(c.panel2))
                        .on_click(move |_, _, cx| {
                            reset_me.update(cx, |p, cx| p.reset(cx)).ok();
                        })
                        .child("Reset"),
                )
            });
        let orientations = vec![(Orientation::Auto, "Automatic".into()), (Orientation::Portrait, "Portrait".into()), (Orientation::Landscape, "Landscape".into())];
        let orders = vec![(Order::Rows, "Across, then down".into()), (Order::Columns, "Down, then across".into())];
        panel = panel
            .child(layout_head)
            .child(Self::row("Paper", self.list("print-paper", papers, s.paper, true, |p, v, _, cx| p.set(|s| s.paper = v, cx), cx), cx))
            .child(Self::row("Orientation", self.list("print-orientation", orientations, s.orientation, true, |p, v, _, cx| p.set(|s| s.orientation = v, cx), cx), cx))
            .child(Self::row(
                "Pages per sheet",
                self.list("print-per-sheet", PER_SHEET.iter().map(|n| (*n, n.to_string())).collect(), if s.booklet { 2 } else { s.per_sheet }, !s.booklet, |p, v, _, cx| p.set(|s| s.per_sheet = v, cx), cx),
                cx,
            ))
            .child(Self::row("Page order", self.list("print-order", orders, s.order, !s.booklet && s.per_sheet > 1, |p, v, _, cx| p.set(|s| s.order = v, cx), cx), cx));
        let border_me = me.clone();
        let booklet_me = me.clone();
        panel = panel
            .child(div().pt(px(10.)).child(tick(
                "print-border",
                "Border around each page",
                s.border,
                move |_, cx| {
                    border_me.update(cx, |p, cx| p.set(|s| s.border = !s.border, cx)).ok();
                },
                cx,
            )))
            .child(tick(
                "print-booklet",
                "Print as a booklet",
                s.booklet,
                move |_, cx| {
                    booklet_me.update(cx, |p, cx| p.set(|s| s.booklet = !s.booklet, cx)).ok();
                },
                cx,
            ))
            .when(s.booklet, |d| {
                d.child(div().text_size(px(12.)).text_color(c.ink3).child("Print on both sides, flipping on the short edge, then fold the stack in half."))
            });

        let scales = vec![(Scale::Fit, "Fit to page".into()), (Scale::Shrink, "Shrink oversized pages".into()), (Scale::Actual, "Actual size".into()), (Scale::Custom, "Custom".into())];
        let scale_list = self.list("print-scale", scales, s.scale, true, |p, v, _, cx| p.set(|s| s.scale = v, cx), cx);
        let custom = s.scale == Scale::Custom;
        panel = panel.child(Self::row(
            "Scale",
            div()
                .flex()
                .items_center()
                .gap(px(6.))
                .child(div().flex_1().min_w_0().child(scale_list))
                .child(div().w(px(64.)).h(px(32.)).when(!custom, |d| d.opacity(0.5)).child(self.boxes.percent.clone()))
                .child(div().text_color(c.ink3).child("%")),
            cx,
        ));
        let for_list = self.list(
            "print-scale-for",
            vec![(false, "All pages".to_string()), (true, "Only pages:".to_string())],
            self.scale_some,
            true,
            |p, only, window, cx| {
                p.scale_some = only;
                if only {
                    let focus = p.boxes.scale_range.read(cx).focus_handle(cx);
                    window.focus(&focus, cx);
                }
                p.read_boxes(cx);
                p.changed(cx);
            },
            cx,
        );
        panel = panel
            .child(Self::row("Scale applies to", for_list, cx))
            .when(self.scale_some, |d| d.child(div().pt(px(6.)).h(px(36.)).child(self.boxes.scale_range.clone())));

        let margin_choices = vec![(Margins::Default, "Default".into()), (Margins::None, "None".into()), (Margins::Minimum, "Minimum".into()), (Margins::Custom, "Custom".into())];
        panel = panel.child(Self::row("Margins", self.list("print-margins", margin_choices, s.margins, true, |p, v, _, cx| p.set(|s| s.margins = v, cx), cx), cx));
        if s.margins == Margins::Custom {
            let unit = if self.inches() { "inches" } else { "mm" };
            let side = |label: &'static str, b: &Entity<TextBox>| {
                div()
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .child(div().w(px(46.)).text_size(px(12.5)).text_color(c.ink2).child(label))
                    .child(div().w(px(70.)).h(px(30.)).child(b.clone()))
            };
            panel = panel.child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .pt(px(8.))
                    .child(div().flex().gap(px(10.)).child(side("Top", &self.boxes.top)).child(side("Bottom", &self.boxes.bottom)))
                    .child(div().flex().gap(px(10.)).child(side("Left", &self.boxes.left)).child(side("Right", &self.boxes.right)))
                    .child(div().text_size(px(12.)).text_color(c.ink3).child(unit)),
            );
        }
        if let Some(plan) = &self.plan {
            let n = plan.sheets.len();
            panel = panel.child(div().pt(px(8.)).text_size(px(12.)).text_color(c.ink3).child(format!(
                "{n} {} of {}, {}",
                if n == 1 { "sheet" } else { "sheets" },
                plan.paper.name(),
                if plan.landscape { "landscape" } else { "portrait" }
            )));
        }

        // --- toner
        let hint = match self.toner {
            Toner::Off => "Prints the pages as they are.",
            Toner::Light => "Coloured areas print much lighter; text and lines stay dark.",
            Toner::Text => "Prints in black and white, leaving out coloured areas and shading.",
        };
        let toners = vec![(Toner::Off, "Off".to_string()), (Toner::Light, "Lighter colours".to_string()), (Toner::Text, "Text and lines only".to_string())];
        let toner_list = self.list(
            "print-toner",
            toners,
            self.toner,
            true,
            |p, v, _, cx| {
                p.toner = v;
                p.changed(cx);
            },
            cx,
        );
        panel = panel
            .child(div().pt(px(16.)).mt(px(14.)).border_t_1().border_color(c.line).text_size(px(14.)).font_weight(FontWeight(650.)).child("Save toner"))
            .child(div().pt(px(8.)).child(toner_list))
            .child(div().pt(px(6.)).pb(px(8.)).text_size(px(12.)).text_color(c.ink3).child(hint));
        panel.into_any_element()
    }

    /// The pages, each as it will print (plain printing).
    fn page_list(&mut self, on: Vec<bool>, scale_factor: f32, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let per_row = 3;
        uniform_list(
            "print-pages",
            self.count.div_ceil(per_row),
            cx.processor(move |p, range: std::ops::Range<usize>, _window, cx| {
                p.ask_for_pages(range.start * per_row..range.end * per_row, scale_factor, cx);
                let toner = p.toner;
                range
                    .map(|row| {
                        div().flex().gap(px(14.)).py(px(8.)).children((row * per_row..((row + 1) * per_row).min(p.count)).map(|i| {
                            // the plain picture stands in while the toner-saved one is drawn
                            let picture = p.pictures.get(&(i, toner)).or_else(|| p.pictures.get(&(i, Toner::Off))).cloned().filter(|pic| pic.frame_count() > 0);
                            div()
                                .id(SharedString::from(format!("sheet-{i}")))
                                .w(px(PREVIEW_W + 16.))
                                .flex()
                                .flex_col()
                                .items_center()
                                .gap(px(6.))
                                .p(px(8.))
                                .rounded(px(8.))
                                .cursor_pointer()
                                .hover(|s| s.bg(c.panel2))
                                .when(!on[i], |d| d.opacity(0.35))
                                // clicking a page prints just that one
                                .on_click(cx.listener(move |p, _, _, cx| {
                                    if p.count > 1 {
                                        p.boxes.range.update(cx, |r, cx| r.set_text((i + 1).to_string(), cx));
                                        p.which = Which::Some;
                                        p.error = None;
                                        p.changed(cx);
                                    }
                                }))
                                .child(div().w(px(PREVIEW_W)).h(px(PREVIEW_H)).flex().items_center().justify_center().children(picture.map(|pic| {
                                    img(ImageSource::Render(pic)).max_w(px(PREVIEW_W)).max_h(px(PREVIEW_H)).object_fit(ObjectFit::Contain).bg(gpui::white()).shadow_sm()
                                })))
                                .child(div().text_size(px(12.)).text_color(c.ink2).child((i + 1).to_string()))
                        }))
                    })
                    .collect::<Vec<_>>()
            }),
        )
        .size_full()
        .px(px(12.))
        .into_any_element()
    }

    /// The sheets the pages are laid out on.
    fn sheet_list(&mut self, scale_factor: f32, cx: &mut Context<Self>) -> AnyElement {
        let c = colors(cx);
        let per_row = 3;
        let count = self.plan.as_ref().map(|p| p.sheets.len()).unwrap_or(0);
        uniform_list(
            "print-sheets",
            count.div_ceil(per_row),
            cx.processor(move |p, range: std::ops::Range<usize>, _window, cx| {
                p.ask_for_sheets(range.start * per_row..range.end * per_row, scale_factor, cx);
                let Some(plan) = p.plan.clone() else { return Vec::new() };
                let (w, h) = if plan.landscape { (PREVIEW_H, PREVIEW_H * plan.paper_h as f32 / plan.paper_w as f32) } else { (PREVIEW_H * plan.paper_w as f32 / plan.paper_h as f32, PREVIEW_H) };
                range
                    .map(|row| {
                        div().flex().gap(px(14.)).py(px(8.)).children((row * per_row..((row + 1) * per_row).min(plan.sheets.len())).map(|n| {
                            let picture = p.sheets.get(n).cloned().flatten().filter(|pic| pic.frame_count() > 0);
                            div()
                                .w(px(PREVIEW_H + 16.))
                                .flex()
                                .flex_col()
                                .items_center()
                                .gap(px(6.))
                                .p(px(8.))
                                .child(div().h(px(PREVIEW_H)).flex().items_center().child(
                                    div().w(px(w)).h(px(h)).bg(gpui::white()).shadow_sm().children(picture.map(|pic| img(ImageSource::Render(pic)).size_full().object_fit(ObjectFit::Fill))),
                                ))
                                .child(div().text_size(px(12.)).text_color(c.ink2).child(sheet_caption(&plan.sheets[n])))
                        }))
                    })
                    .collect::<Vec<_>>()
            }),
        )
        .size_full()
        .px(px(12.))
        .into_any_element()
    }
}

impl Render for PrintPreview {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        for old in self.unused.drain(..) {
            window.drop_image(old).ok();
        }
        let chosen = self.chosen(cx);
        let plain = self.settings.is_plain();
        // the sheets the pages go on, when they're laid out
        if !plain && self.plan.is_none() && self.redraw_soon.is_none() {
            let pages = chosen.clone().unwrap_or_default();
            if !pages.is_empty() {
                let plan = plan_sheets(&pages, &self.settings, &self.sizes, self.usual);
                self.sheets = vec![None; plan.sheets.len()];
                self.plan = Some(plan);
            }
        }
        let scale_factor = window.scale_factor();
        let on: Vec<bool> = match &chosen {
            Ok(pages) => (0..self.count).map(|i| pages.contains(&i)).collect(),
            Err(_) => vec![false; self.count],
        };
        let preview = if plain { self.page_list(on, scale_factor, cx) } else { self.sheet_list(scale_factor, cx) };

        let button = |id: &'static str, label: &'static str, primary: bool, cx: &mut Context<Self>| {
            div()
                .id(id)
                .h(px(32.))
                .px(px(16.))
                .flex()
                .items_center()
                .rounded(px(6.))
                .cursor_pointer()
                .font_weight(FontWeight(560.))
                .when(primary, |d| d.bg(c.accent).text_color(c.accent_ink).hover(|s| s.opacity(0.9)))
                .when(!primary, |d| d.border_1().border_color(c.line_strong).hover(|s| s.bg(c.panel2)))
                .child(label)
                .on_click(cx.listener(move |p, _, _, cx| {
                    if primary {
                        p.print(cx);
                    } else {
                        cx.emit(PreviewEvent::Cancelled);
                    }
                }))
        };

        let options = self.settings_panel(&chosen, cx);
        // a dimmed backdrop with the dialog in the middle
        div()
            .id("print-backdrop")
            .absolute()
            .inset_0()
            .occlude()
            .flex()
            .items_center()
            .justify_center()
            .bg(gpui::black().opacity(0.45))
            .child(
                div()
                    .id("print-dialog")
                    .w(px(900.))
                    .h(px(620.))
                    .flex()
                    .flex_col()
                    .rounded(px(12.))
                    .bg(c.panel)
                    .border_1()
                    .border_color(c.line)
                    .shadow_lg()
                    .text_color(c.ink)
                    .on_key_down(cx.listener(|p, e: &gpui::KeyDownEvent, _, cx| {
                        if e.keystroke.key == "escape" {
                            if p.lists.id.is_some() {
                                p.lists.close();
                                cx.notify();
                            } else {
                                cx.emit(PreviewEvent::Cancelled);
                            }
                        }
                    }))
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(8.))
                            .h(px(48.))
                            .px(px(18.))
                            .border_b_1()
                            .border_color(c.line)
                            .child(icon("printer", 18., c.accent))
                            .child(div().text_size(px(15.)).font_weight(FontWeight(650.)).child("Print preview")),
                    )
                    .child(div().flex_1().min_h_0().flex().child(div().flex_1().min_w_0().bg(c.desk).child(preview)).child(options))
                    .child(
                        div()
                            .flex()
                            .justify_end()
                            .gap(px(8.))
                            .px(px(16.))
                            .py(px(12.))
                            .border_t_1()
                            .border_color(c.line)
                            .child(button("print-cancel", "Cancel", false, cx))
                            .child(button("print-go", "Print…", true, cx)),
                    ),
            )
    }
}
