use std::io::Cursor;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::codecs::gif::{GifEncoder, Repeat};
use image::codecs::jpeg::JpegEncoder;
use image::imageops::FilterType;
use image::{Delay, Frame, Rgba, RgbaImage};

pub const DEFAULT_THUMB_WIDTH: u32 = 1024;

#[derive(Debug, Clone)]
pub struct GifFrameInput {
    pub rgba: RgbaImage,
    pub delay_ms: u32,
}

/// Decodes a base64 PNG/JPEG screenshot, shrinks proportionally if wider than
/// `max_width`, and re-encodes as JPEG (quality 70) in base64.
pub fn shrink_screenshot_to_jpeg(base64_img: &str, max_width: u32) -> Option<String> {
    let raw = BASE64_STANDARD.decode(base64_img.trim()).ok()?;
    let mut img = image::load_from_memory(&raw).ok()?;
    if img.width() > max_width && max_width > 0 {
        let target_h = ((img.height() as u64 * max_width as u64) / img.width() as u64).max(1) as u32;
        img = img.resize(max_width, target_h, FilterType::Triangle);
    }

    let rgb = img.to_rgb8();
    let mut out = Cursor::new(Vec::new());
    let mut enc = JpegEncoder::new_with_quality(&mut out, 70);
    enc.encode_image(&rgb).ok()?;
    Some(BASE64_STANDARD.encode(out.into_inner()))
}

/// Decodes a base64 PNG/JPEG screenshot to an RGBA image bounded by `max_width`
/// (or locked to `fixed_dims`). Also returns original `(raw_w, raw_h)` so
/// viewport click coordinates can be scaled cleanly.
pub fn decode_and_resize_rgba(
    base64_img: &str,
    max_width: u32,
    fixed_dims: Option<(u32, u32)>,
) -> Option<(RgbaImage, u32, u32)> {
    let raw = BASE64_STANDARD.decode(base64_img.trim()).ok()?;
    let mut img = image::load_from_memory(&raw).ok()?;
    let raw_w = img.width().max(1);
    let raw_h = img.height().max(1);

    let (target_w, target_h) = if let Some((fw, fh)) = fixed_dims {
        (fw.max(1), fh.max(1))
    } else if max_width > 0 && raw_w > max_width {
        let th = ((raw_h as u64 * max_width as u64) / raw_w as u64).max(1) as u32;
        (max_width, th)
    } else {
        (raw_w, raw_h)
    };

    if img.width() != target_w || img.height() != target_h {
        img = img.resize_exact(target_w, target_h, FilterType::Triangle);
    }

    Some((img.to_rgba8(), raw_w, raw_h))
}

/// Fast stride-sampled visual equality check between two same-sized RGBA frames.
pub fn frames_visually_equal(a: &RgbaImage, b: &RgbaImage) -> bool {
    if a.dimensions() != b.dimensions() {
        return false;
    }
    let (w, h) = a.dimensions();
    if w == 0 || h == 0 {
        return true;
    }
    let mut diff_sum: u64 = 0;
    let mut samples: u64 = 0;
    let a_raw = a.as_raw();
    let b_raw = b.as_raw();

    for y in (0..h).step_by(4) {
        let row_off = (y as usize) * (w as usize) * 4;
        for x in (0..w).step_by(4) {
            let idx = row_off + (x as usize) * 4;
            diff_sum += (a_raw[idx] as i32 - b_raw[idx] as i32).unsigned_abs() as u64;
            diff_sum += (a_raw[idx + 1] as i32 - b_raw[idx + 1] as i32).unsigned_abs() as u64;
            diff_sum += (a_raw[idx + 2] as i32 - b_raw[idx + 2] as i32).unsigned_abs() as u64;
            samples += 3;
        }
    }

    if samples == 0 {
        return true;
    }
    (diff_sum as f64 / samples as f64) < 1.2
}

/// Draws a high-contrast tutorial click highlight ring around `(x, y)`.
pub fn draw_click_ring(img: &mut RgbaImage, x: u32, y: u32) {
    let (w, h) = img.dimensions();
    if w == 0 || h == 0 {
        return;
    }
    let cx = x.min(w - 1) as i32;
    let cy = y.min(h - 1) as i32;
    let min_x = (cx - 17).max(0);
    let max_x = (cx + 17).min(w as i32 - 1);
    let min_y = (cy - 17).max(0);
    let max_y = (cy + 17).min(h as i32 - 1);

    let red = Rgba([239, 68, 68, 255]);
    let white = Rgba([255, 255, 255, 255]);

    for py in min_y..=max_y {
        for px in min_x..=max_x {
            let dx = px - cx;
            let dy = py - cy;
            let d2 = dx * dx + dy * dy;
            if (11 * 11..=16 * 16).contains(&d2) || d2 <= 3 * 3 {
                img.put_pixel(px as u32, py as u32, red);
            } else if (8 * 8..11 * 11).contains(&d2) {
                img.put_pixel(px as u32, py as u32, white);
            }
        }
    }
}

/// Draws a subtle 3px progress bar along the bottom edge of a frame.
pub fn draw_progress_bar(img: &mut RgbaImage, progress: f32) {
    let (w, h) = img.dimensions();
    if w == 0 || h < 3 {
        return;
    }
    let p = progress.clamp(0.0, 1.0);
    let fill_w = ((w as f32) * p).round() as u32;
    let bar_bg = Rgba([30, 41, 59, 255]);
    let bar_fg = Rgba([59, 130, 246, 255]);

    for py in (h - 3)..h {
        for px in 0..w {
            img.put_pixel(px, py, if px < fill_w { bar_fg } else { bar_bg });
        }
    }
}

/// Encodes a slice of RGBA frames into an animated GIF byte vector.
pub fn encode_animated_gif(frames: &[GifFrameInput], loop_count: u16) -> Result<Vec<u8>, String> {
    if frames.is_empty() {
        return Err("cannot encode GIF with zero frames".to_string());
    }
    let mut out = Vec::new();
    {
        let mut enc = GifEncoder::new_with_speed(&mut out, 10);
        let repeat = if loop_count == 0 {
            Repeat::Infinite
        } else {
            Repeat::Finite(loop_count)
        };
        enc.set_repeat(repeat)
            .map_err(|e| format!("failed to set GIF loop count: {e}"))?;

        let gif_frames: Vec<Frame> = frames
            .iter()
            .map(|f| {
                let delay = Delay::from_numer_denom_ms(f.delay_ms.max(20), 1);
                Frame::from_parts(f.rgba.clone(), 0, 0, delay)
            })
            .collect();

        enc.encode_frames(gif_frames.into_iter())
            .map_err(|e| format!("failed to encode GIF frames: {e}"))?;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::codecs::gif::GifDecoder;
    use image::{AnimationDecoder, ImageFormat, RgbImage};

    #[test]
    fn shrinks_wide_png_to_bounded_jpeg() {
        let img = RgbImage::from_fn(2048, 1024, |x, y| {
            image::Rgb([(x % 256) as u8, (y % 256) as u8, 128])
        });
        let mut png_bytes = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut png_bytes, ImageFormat::Png)
            .unwrap();
        let b64 = BASE64_STANDARD.encode(png_bytes.into_inner());

        let shrunk = shrink_screenshot_to_jpeg(&b64, DEFAULT_THUMB_WIDTH).unwrap();
        let decoded = image::load_from_memory(&BASE64_STANDARD.decode(shrunk).unwrap()).unwrap();
        assert_eq!(decoded.width(), 1024);
        assert_eq!(decoded.height(), 512);
    }

    #[test]
    fn encodes_and_decodes_animated_gif_with_annotations() {
        let base_a = RgbImage::from_fn(320, 180, |x, y| {
            image::Rgb([(x % 120) as u8, (y % 120) as u8, 200])
        });
        let mut png_a = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(base_a)
            .write_to(&mut png_a, ImageFormat::Png)
            .unwrap();
        let b64_a = BASE64_STANDARD.encode(png_a.into_inner());

        let (mut f1, raw_w, raw_h) = decode_and_resize_rgba(&b64_a, 240, None).unwrap();
        assert_eq!((raw_w, raw_h), (320, 180));
        assert_eq!(f1.dimensions(), (240, 135));

        let (f1_dup, _, _) = decode_and_resize_rgba(&b64_a, 240, Some(f1.dimensions())).unwrap();
        assert!(frames_visually_equal(&f1, &f1_dup));

        let mut f2 = f1.clone();
        draw_click_ring(&mut f2, 120, 67);
        assert!(!frames_visually_equal(&f1, &f2));

        draw_progress_bar(&mut f1, 0.5);
        draw_progress_bar(&mut f2, 1.0);

        let gif_bytes = encode_animated_gif(
            &[
                GifFrameInput { rgba: f1, delay_ms: 400 },
                GifFrameInput { rgba: f2, delay_ms: 800 },
            ],
            0,
        )
        .unwrap();

        assert!(gif_bytes.starts_with(b"GIF89a"));
        let decoder = GifDecoder::new(Cursor::new(gif_bytes)).unwrap();
        let decoded_frames: Vec<Frame> = decoder.into_frames().collect_frames().unwrap();
        assert_eq!(decoded_frames.len(), 2);
        assert_eq!(decoded_frames[0].buffer().dimensions(), (240, 135));
    }
}
