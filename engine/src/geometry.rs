// SPDX-License-Identifier: GPL-3.0-or-later
//! 2D transforms in PDF's own convention: a point (x, y) becomes
//! (a·x + c·y + e, b·x + d·y + f).

use crate::model::Rect;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Affine {
    pub a: f64,
    pub b: f64,
    pub c: f64,
    pub d: f64,
    pub e: f64,
    pub f: f64,
}

impl Affine {
    pub const IDENTITY: Affine = Affine { a: 1.0, b: 0.0, c: 0.0, d: 1.0, e: 0.0, f: 0.0 };

    pub fn translate(x: f64, y: f64) -> Affine {
        Affine { e: x, f: y, ..Affine::IDENTITY }
    }

    pub fn scale(sx: f64, sy: f64) -> Affine {
        Affine { a: sx, d: sy, ..Affine::IDENTITY }
    }

    /// Counter-clockwise by `degrees`, the way angles turn in PDF user space.
    pub fn rotate(degrees: f64) -> Affine {
        let (s, c) = degrees.to_radians().sin_cos();
        Affine { a: c, b: s, c: -s, d: c, e: 0.0, f: 0.0 }
    }

    /// This transform, followed by `next`.
    pub fn then(&self, next: &Affine) -> Affine {
        Affine {
            a: self.a * next.a + self.b * next.c,
            b: self.a * next.b + self.b * next.d,
            c: self.c * next.a + self.d * next.c,
            d: self.c * next.b + self.d * next.d,
            e: self.e * next.a + self.f * next.c + next.e,
            f: self.e * next.b + self.f * next.d + next.f,
        }
    }

    pub fn apply(&self, x: f64, y: f64) -> (f64, f64) {
        (self.a * x + self.c * y + self.e, self.b * x + self.d * y + self.f)
    }

    /// The transform that undoes this one, if there is one.
    pub fn invert(&self) -> Option<Affine> {
        let det = self.a * self.d - self.b * self.c;
        if det.abs() < 1e-12 {
            return None;
        }
        let (a, b, c, d) = (self.d / det, -self.b / det, -self.c / det, self.a / det);
        Some(Affine { a, b, c, d, e: -(self.e * a + self.f * c), f: -(self.e * b + self.f * d) })
    }
}

/// Maps a page's user space to the screen: the area `view` (user space, y
/// up) turned `rotation` degrees clockwise, `scale` pixels per point, with
/// the top-left of what you see at (0, 0) and y going down.
pub fn view_to_screen(view: Rect, rotation: i32, scale: f64) -> Affine {
    let (x0, y0, x1, y1) = (view.x, view.y, view.x + view.w, view.y + view.h);
    let s = scale;
    match rotation.rem_euclid(360) {
        // upright: left edge at 0, top edge at 0
        90 => Affine { a: 0.0, b: s, c: s, d: 0.0, e: -y0 * s, f: -x0 * s },
        180 => Affine { a: -s, b: 0.0, c: 0.0, d: s, e: x1 * s, f: -y0 * s },
        270 => Affine { a: 0.0, b: -s, c: -s, d: 0.0, e: y1 * s, f: x1 * s },
        _ => Affine { a: s, b: 0.0, c: 0.0, d: -s, e: -x0 * s, f: y1 * s },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(a: (f64, f64), b: (f64, f64)) -> bool {
        (a.0 - b.0).abs() < 1e-9 && (a.1 - b.1).abs() < 1e-9
    }

    #[test]
    fn corners_land_where_you_see_them() {
        let view = Rect { x: 10.0, y: 20.0, w: 100.0, h: 200.0 };
        let top_left = (10.0, 220.0);
        let bottom_left = (10.0, 20.0);
        // upright: the top-left corner is the origin
        assert!(close(view_to_screen(view, 0, 2.0).apply(top_left.0, top_left.1), (0.0, 0.0)));
        // a quarter turn clockwise puts the bottom-left corner there instead
        assert!(close(view_to_screen(view, 90, 2.0).apply(bottom_left.0, bottom_left.1), (0.0, 0.0)));
        assert!(close(view_to_screen(view, 90, 2.0).apply(top_left.0, top_left.1), (400.0, 0.0)));
        // half a turn carries the bottom-left corner to the top-right
        assert!(close(view_to_screen(view, 180, 1.0).apply(10.0, 20.0), (100.0, 0.0)));
        assert!(close(view_to_screen(view, 270, 1.0).apply(top_left.0, top_left.1), (0.0, 100.0)));
    }

    #[test]
    fn inverse_undoes() {
        let m = view_to_screen(Rect { x: 3.0, y: 4.0, w: 50.0, h: 70.0 }, 270, 1.5).then(&Affine::translate(-7.0, 9.0));
        let back = m.then(&m.invert().unwrap());
        assert!(close(back.apply(12.0, 34.0), (12.0, 34.0)));
    }
}
