// SPDX-License-Identifier: GPL-3.0-or-later
//! Pictures and signatures. JPEGs go into the file as they are; PNGs are
//! unpacked, with any transparency kept as a soft mask, so a signature
//! with a see-through background stays see-through.

use super::text::Writer;
use super::{n3, Canvas};
use crate::document::{Asset, ImageKind};
use crate::geometry::Affine;
use crate::model::Image;
use lopdf::{dictionary, Document, ObjectId, Stream};
use std::fmt::Write as _;

/// Puts a picture into the file (once, however many times it's used).
fn embed(out: &mut Document, writer: &mut Writer, asset: &Asset) -> Result<ObjectId, String> {
    if let Some(id) = writer.images.get(&asset.id) {
        return Ok(*id);
    }
    let id = embed_bytes(out, &asset.bytes, asset.kind)?;
    writer.images.insert(asset.id.clone(), id);
    Ok(id)
}

/// Puts a PNG or JPEG into a file as an image object.
pub(crate) fn embed_bytes(out: &mut Document, bytes: &[u8], kind: ImageKind) -> Result<ObjectId, String> {
    match kind {
        ImageKind::Jpeg => jpeg(out, bytes),
        ImageKind::Png => png(out, bytes),
    }
}

fn jpeg(out: &mut Document, bytes: &[u8]) -> Result<ObjectId, String> {
    let mut decoder = jpeg_decoder::Decoder::new(bytes);
    decoder.read_info().map_err(|e| format!("A JPEG picture couldn't be read: {e}"))?;
    let info = decoder.info().ok_or("A JPEG picture couldn't be read.")?;
    let mut dict = dictionary! {
        "Type" => "XObject",
        "Subtype" => "Image",
        "Width" => info.width as i64,
        "Height" => info.height as i64,
        "BitsPerComponent" => 8,
        "Filter" => "DCTDecode",
    };
    match info.pixel_format {
        jpeg_decoder::PixelFormat::L8 | jpeg_decoder::PixelFormat::L16 => dict.set("ColorSpace", "DeviceGray"),
        jpeg_decoder::PixelFormat::CMYK32 => {
            dict.set("ColorSpace", "DeviceCMYK");
            // Photoshop and most cameras store CMYK JPEGs inverted
            dict.set("Decode", vec![1.into(), 0.into(), 1.into(), 0.into(), 1.into(), 0.into(), 1.into(), 0.into()]);
        }
        jpeg_decoder::PixelFormat::RGB24 => dict.set("ColorSpace", "DeviceRGB"),
    }
    Ok(out.add_object(Stream::new(dict, bytes.to_vec())))
}

fn png(out: &mut Document, bytes: &[u8]) -> Result<ObjectId, String> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    // palettes and low bit depths become plain 8-bit samples
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().map_err(|e| format!("A PNG picture couldn't be read: {e}"))?;
    let mut buffer = vec![0; reader.output_buffer_size().ok_or("A PNG picture is too big to read.")?];
    let frame = reader.next_frame(&mut buffer).map_err(|e| format!("A PNG picture couldn't be read: {e}"))?;
    let pixels = &buffer[..frame.buffer_size()];
    let (colours, has_alpha) = match frame.color_type {
        png::ColorType::Grayscale => (1, false),
        png::ColorType::GrayscaleAlpha => (1, true),
        png::ColorType::Rgb => (3, false),
        png::ColorType::Rgba => (3, true),
        // EXPAND turns palettes into RGB(A), so this doesn't happen
        png::ColorType::Indexed => return Err("A PNG picture's colours couldn't be read.".into()),
    };
    let step = colours + has_alpha as usize;
    let (colour, alpha): (Vec<u8>, Vec<u8>) = if has_alpha {
        let colour = pixels.chunks_exact(step).flat_map(|p| p[..colours].to_vec()).collect();
        let alpha = pixels.chunks_exact(step).map(|p| p[colours]).collect();
        (colour, alpha)
    } else {
        (pixels.to_vec(), Vec::new())
    };
    let (w, h) = (frame.width as i64, frame.height as i64);
    let space = if colours == 1 { "DeviceGray" } else { "DeviceRGB" };
    let mut image = Stream::new(
        dictionary! { "Type" => "XObject", "Subtype" => "Image", "Width" => w, "Height" => h, "BitsPerComponent" => 8, "ColorSpace" => space },
        colour,
    );
    // a mask that's opaque everywhere would only make the file bigger
    if has_alpha && alpha.iter().any(|a| *a != 255) {
        let mut mask = Stream::new(
            dictionary! { "Type" => "XObject", "Subtype" => "Image", "Width" => w, "Height" => h, "BitsPerComponent" => 8, "ColorSpace" => "DeviceGray" },
            alpha,
        );
        let _ = mask.compress();
        image.dict.set("SMask", out.add_object(mask));
    }
    let _ = image.compress();
    Ok(out.add_object(image))
}

/// Draws a picture filling its box: the box is always upright, and the
/// picture is turned `angle` degrees inside it.
pub(super) fn draw_image(canvas: &mut Canvas, out: &mut Document, writer: &mut Writer, doc: &crate::document::Document, a: &Image) {
    let Some(asset) = doc.asset(&a.asset) else {
        writer.warnings.insert("A picture couldn't be found, so it was left out.".into());
        return;
    };
    let id = match embed(out, writer, asset) {
        Ok(id) => id,
        Err(why) => {
            writer.warnings.insert(format!("{why} It was left out."));
            return;
        }
    };
    // the picture's own width and height before it's turned
    let sideways = ((a.angle / 90.0).round() as i64).rem_euclid(2) == 1;
    let (lw, lh) = if sideways { (a.h, a.w) } else { (a.w, a.h) };
    // images are drawn into a unit square: stretch it, centre it, turn it, move it
    let m = Affine::scale(lw, lh)
        .then(&Affine::translate(-lw / 2.0, -lh / 2.0))
        .then(&Affine::rotate(a.angle))
        .then(&Affine::translate(a.x + a.w / 2.0, a.y + a.h / 2.0));
    let name = canvas.image(id);
    let _ = writeln!(canvas.ops, "q {} {} {} {} {} {} cm /{name} Do Q", n3(m.a), n3(m.b), n3(m.c), n3(m.d), n3(m.e), n3(m.f));
}
