// The sidebar's page thumbnails. Only the ones in sight are drawn (small,
// in the background); clicking one goes to that page, and the page being
// read is picked out and kept in sight as you scroll.

use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::sync::Arc;

use gpui::{
    div, img, prelude::*, px, uniform_list, Context, Entity, FontWeight, ImageSource, ObjectFit, RenderImage,
    ScrollStrategy, SharedString, Subscription, UniformListScrollHandle, Window,
};
use image::{Frame, ImageBuffer};
use inkleaf_engine::editor::DrawOptions;
use smallvec::SmallVec;

use crate::pageview::{PageView, PageViewEvent};
use crate::theme::colors;

/// The room a thumbnail gets, in pixels.
const PICTURE_W: f32 = 150.;
const PICTURE_H: f32 = 190.;
const ROW_H: f32 = PICTURE_H + 44.;

pub struct Thumbnails {
    view: Entity<PageView>,
    pictures: HashMap<String, Arc<RenderImage>>,
    drawing: HashSet<String>,
    scroll: UniformListScrollHandle,
    shown_page: usize,
    _moved: Subscription,
}

impl Thumbnails {
    pub fn new(view: Entity<PageView>, cx: &mut Context<Self>) -> Thumbnails {
        let moved = cx.subscribe(&view, |t, view, _: &PageViewEvent, cx| {
            let page = view.read(cx).current_page;
            if page != t.shown_page {
                t.shown_page = page;
                t.scroll.scroll_to_item(page, ScrollStrategy::Center);
                cx.notify();
            }
        });
        Thumbnails {
            shown_page: view.read(cx).current_page,
            view,
            pictures: HashMap::new(),
            drawing: HashSet::new(),
            scroll: UniformListScrollHandle::new(),
            _moved: moved,
        }
    }

    /// Asks for the pictures of the thumbnails in sight that aren't drawn yet.
    fn ask_for(&mut self, range: Range<usize>, scale_factor: f32, cx: &mut Context<Self>) {
        let doc = self.view.read(cx).doc.clone();
        // let go of the ones well out of sight
        let keep: HashSet<&str> =
            doc.pages.iter().enumerate().filter(|(i, _)| *i + 30 >= range.start && *i <= range.end + 30).map(|(_, p)| p.id.as_str()).collect();
        self.pictures.retain(|id, _| keep.contains(id.as_str()));

        if self.drawing.len() >= 2 {
            return;
        }
        for i in range {
            let Some(page) = doc.pages.get(i) else { break };
            if self.pictures.contains_key(&page.id) || self.drawing.contains(&page.id) {
                continue;
            }
            let scale = ((PICTURE_W as f64 / page.width).min(PICTURE_H as f64 / page.height)) * scale_factor as f64;
            let id = page.id.clone();
            self.drawing.insert(id.clone());
            let editor = doc.editor.clone();
            let page_id = id.clone();
            let job = cx.background_spawn(async move {
                let bitmap = editor.lock().ok()?.draw(&page_id, &DrawOptions { scale, ..Default::default() }).ok()??;
                let buffer = ImageBuffer::from_raw(bitmap.width, bitmap.height, bitmap.pixels)?;
                let frames: SmallVec<[Frame; 1]> = SmallVec::from_elem(Frame::new(buffer), 1);
                Some(Arc::new(RenderImage::new(frames)))
            });
            cx.spawn(async move |t, cx| {
                let picture = job.await;
                t.update(cx, |t, cx| {
                    t.drawing.remove(&id);
                    if let Some(picture) = picture {
                        t.pictures.insert(id, picture);
                    }
                    cx.notify();
                })
                .ok();
            })
            .detach();
            if self.drawing.len() >= 2 {
                return;
            }
        }
    }
}

impl Render for Thumbnails {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let c = colors(cx);
        let count = self.view.read(cx).page_count();
        uniform_list(
            "thumbnails",
            count,
            cx.processor(move |t, range: Range<usize>, window, cx| {
                t.ask_for(range.clone(), window.scale_factor(), cx);
                let doc = t.view.read(cx).doc.clone();
                let current = t.view.read(cx).current_page;
                range
                    .map(|i| {
                        let page = &doc.pages[i];
                        let on = i == current;
                        // the page's shape, so the frame fits it before the picture comes
                        let fit = (PICTURE_W as f64 / page.width).min(PICTURE_H as f64 / page.height);
                        let (w, h) = ((page.width * fit) as f32, (page.height * fit) as f32);
                        let picture = t.pictures.get(&page.id).cloned();
                        let view = t.view.clone();
                        div()
                            .id(SharedString::from(format!("thumb-{i}")))
                            .w_full()
                            .h(px(ROW_H))
                            .flex()
                            .flex_col()
                            .items_center()
                            .justify_center()
                            .gap(px(6.))
                            .rounded(px(8.))
                            .cursor_pointer()
                            .when(on, |d| d.bg(c.panel2))
                            .hover(|s| s.bg(c.panel2))
                            .on_click(move |_, _, cx| {
                                view.update(cx, |v, cx| v.go_to_page(i, cx));
                            })
                            .child(
                                div()
                                    .w(px(w))
                                    .h(px(h))
                                    .bg(gpui::white())
                                    .border_1()
                                    .border_color(if on { c.accent } else { c.line })
                                    .when(on, |d| d.border_2())
                                    .shadow_sm()
                                    .children(picture.map(|p| img(ImageSource::Render(p)).size_full().object_fit(ObjectFit::Fill))),
                            )
                            .child(
                                div()
                                    .text_size(px(12.))
                                    .font_weight(if on { FontWeight(650.) } else { FontWeight(500.) })
                                    .text_color(if on { c.accent } else { c.ink2 })
                                    .child((i + 1).to_string()),
                            )
                    })
                    .collect::<Vec<_>>()
            }),
        )
        .track_scroll(&self.scroll)
        .py(px(8.))
        .px(px(14.))
        .size_full()
    }
}
