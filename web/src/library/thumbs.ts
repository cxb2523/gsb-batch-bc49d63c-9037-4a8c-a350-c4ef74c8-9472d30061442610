// Thumbnail rasterization for the library catalog. Deliberately separate from
// index.ts: this file uses DOM/worker APIs (createImageBitmap, OffscreenCanvas,
// ImageData) that the pure IndexedDB store must not depend on (Tauri seam).

const THUMB_LONG_EDGE = 512;
const THUMB_JPEG_QUALITY = 0.85;

function targetDims(w: number, h: number): { tw: number; th: number } {
  const long = Math.max(w, h);
  const scale = long > THUMB_LONG_EDGE ? THUMB_LONG_EDGE / long : 1;
  return {
    tw: Math.max(1, Math.round(w * scale)),
    th: Math.max(1, Math.round(h * scale)),
  };
}

async function scaleToJpeg(source: CanvasImageSource, w: number, h: number): Promise<Blob> {
  const { tw, th } = targetDims(w, h);
  const canvas = new OffscreenCanvas(tw, th);
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2d context unavailable');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, tw, th);
  return canvas.convertToBlob({ type: 'image/jpeg', quality: THUMB_JPEG_QUALITY });
}

/**
 * Build a 512 px long-edge JPEG thumbnail (quality 0.85).
 *
 * Preferred path: decode the embedded preview JPEG extracted by rawcore
 * (`extract_preview_jpeg`) via createImageBitmap and downscale it. Fallback
 * path: rasterize sRGB-encoded RGBA float pixels (0..1) from a decoded RAW
 * the same way. Returns null when neither source is usable.
 */
export async function makeThumbnail(
  previewJpeg: Uint8Array | null,
  fallbackRgba: { pixels: Float32Array; width: number; height: number } | null,
): Promise<Blob | null> {
  if (previewJpeg && previewJpeg.byteLength > 0) {
    try {
      const bitmap = await createImageBitmap(
        new Blob([previewJpeg as unknown as BlobPart], { type: 'image/jpeg' }),
      );
      try {
        return await scaleToJpeg(bitmap, bitmap.width, bitmap.height);
      } finally {
        bitmap.close();
      }
    } catch {
      // Corrupt/unsupported embedded preview: fall through to the RAW pixels.
    }
  }

  if (
    fallbackRgba
    && fallbackRgba.width > 0
    && fallbackRgba.height > 0
    && fallbackRgba.pixels.length >= fallbackRgba.width * fallbackRgba.height * 4
  ) {
    try {
      const { pixels, width, height } = fallbackRgba;
      const n = width * height * 4;
      const rgba8 = new Uint8ClampedArray(n);
      for (let i = 0; i < n; i += 4) {
        // Uint8ClampedArray assignment clamps and rounds.
        rgba8[i] = pixels[i] * 255;
        rgba8[i + 1] = pixels[i + 1] * 255;
        rgba8[i + 2] = pixels[i + 2] * 255;
        rgba8[i + 3] = 255; // JPEG output: alpha is irrelevant, keep opaque
      }
      const src = new OffscreenCanvas(width, height);
      const ctx = src.getContext('2d');
      if (!ctx) return null;
      ctx.putImageData(new ImageData(rgba8, width, height), 0, 0);
      return await scaleToJpeg(src, width, height);
    } catch {
      return null;
    }
  }

  return null;
}
