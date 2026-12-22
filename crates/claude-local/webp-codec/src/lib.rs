//! In-memory WebP → JPEG for the Node Responses adapter. No host imports.
use image_webp::WebPDecoder;
use jpeg_encoder::{ColorType, Encoder};
use std::cell::RefCell;
use std::io::Cursor;

// The host copies into a fresh instance's input buffer. On success it reads the
// JPEG from the same Vec (whose address may change), then discards the instance.
thread_local! {
    static DATA: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

#[unsafe(no_mangle)]
pub extern "C" fn reserve(size: usize) -> *mut u8 {
    DATA.with_borrow_mut(|data| {
        data.resize(size, 0);
        data.as_mut_ptr()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn output() -> *const u8 {
    DATA.with_borrow(|data| data.as_ptr())
}

#[unsafe(no_mangle)]
pub extern "C" fn output_len() -> usize {
    DATA.with_borrow(|data| data.len())
}

// Return the pixel count for the request budget, -1 for an oversized image
// and 0 for an unreadable or unsupported image.
#[unsafe(no_mangle)]
pub extern "C" fn transcode(max_pixels: u32) -> i32 {
    DATA.with_borrow_mut(|data| convert(data, max_pixels).unwrap_or(0))
}

fn convert(data: &mut Vec<u8>, max_pixels: u32) -> Option<i32> {
    let mut decoder = WebPDecoder::new(Cursor::new(&*data)).ok()?;
    let (width, height) = decoder.dimensions();
    let count = width.checked_mul(height).unwrap_or(u32::MAX);
    if count > max_pixels || width > 16_384 || height > 16_384 {
        return Some(-1);
    }
    // WebPDecoder reads the first frame of an animated image.
    let mut pixels = vec![0; decoder.output_buffer_size()?];
    decoder.read_image(&mut pixels).ok()?;
    let color = if decoder.has_alpha() {
        // Composite transparency onto white, never exposing hidden RGB data.
        for pixel in pixels.chunks_exact_mut(4) {
            let alpha = u16::from(pixel[3]);
            for channel in &mut pixel[..3] {
                *channel = ((u16::from(*channel) * alpha + 255 * (255 - alpha) + 127) / 255) as u8;
            }
        }
        ColorType::Rgba
    } else {
        ColorType::Rgb
    };
    drop(decoder);
    data.clear();
    // Quality 90 keeps full chroma resolution, important for small coloured text.
    Encoder::new(data, 90)
        .encode(&pixels, width as u16, height as u16, color)
        .ok()?;
    Some(count as i32)
}

#[cfg(target_arch = "wasm32")]
#[used]
#[unsafe(link_section = "claudemom.notices")]
static NOTICES: [u8; include_bytes!("../NOTICE.txt").len()] = *include_bytes!("../NOTICE.txt");
