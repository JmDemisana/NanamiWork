const IMAGE_COMPRESS_MAX_PX = 2048;
const IMAGE_COMPRESS_QUALITY = 0.84;
const IMAGE_COMPRESS_WEBP_QUALITY = 0.88;
const IMAGE_COMPRESS_TARGET_BYTES = 1_500_000;
const IMAGE_COMPRESS_DIM_CHECK_MIN_BYTES = 100_000;
const IMAGE_COMPRESS_HARD_MAX_BYTES = 3_500_000;

const COMPRESSIBLE_IMAGE_MIMES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/bmp",
  "image/avif",
]);

const ALPHA_CAPABLE_MIMES = new Set(["image/png", "image/webp", "image/avif"]);

async function encodeCanvas(
  bitmap: ImageBitmap,
  targetW: number,
  targetH: number,
  mime: "image/webp" | "image/jpeg",
  quality: number,
): Promise<Blob | null> {
  const fillOpaque = mime === "image/jpeg";
  if (typeof OffscreenCanvas !== "undefined") {
    try {
      const offscreen = new OffscreenCanvas(targetW, targetH);
      const ctx = offscreen.getContext("2d");
      if (ctx) {
        if (fillOpaque) {
          ctx.fillStyle = "#ffffff";
          ctx.fillRect(0, 0, targetW, targetH);
        }
        ctx.drawImage(bitmap, 0, 0, targetW, targetH);
        const blob = await offscreen.convertToBlob({ type: mime, quality });
        if (blob && blob.type === mime) return blob;
      }
    } catch {
      // Fall through to HTMLCanvasElement.
    }
  }

  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  if (fillOpaque) {
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, targetW, targetH);
  }
  ctx.drawImage(bitmap, 0, 0, targetW, targetH);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, mime, quality),
  );
  return blob && blob.type === mime ? blob : null;
}

/**
 * Re-encode oversized or high-dimension images before upload / prompt inlining.
 *
 * Preserves transparency and sharp screenshot text via WebP when supported,
 * composites onto a white background before JPEG fallback, guards against
 * unsupported/corrupt image decodes, and steps down quality/scale to stay
 * within provider payload limits.
 */
export async function compressImageFile(file: File): Promise<File> {
  const mime = file.type.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  if (!COMPRESSIBLE_IMAGE_MIMES.has(mime)) return file;
  if (file.size <= IMAGE_COMPRESS_DIM_CHECK_MIN_BYTES) return file;
  if (typeof createImageBitmap !== "function") return file;

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return file;
  }

  try {
    const { width, height } = bitmap;
    if (width <= 0 || height <= 0) return file;
    const maxDim = Math.max(width, height);
    const oversizedDimensions = maxDim > IMAGE_COMPRESS_MAX_PX;
    const oversizedBytes = file.size > IMAGE_COMPRESS_TARGET_BYTES;
    if (!oversizedDimensions && !oversizedBytes) return file;

    const baseScale = oversizedDimensions ? IMAGE_COMPRESS_MAX_PX / maxDim : 1;
    const preferWebp = ALPHA_CAPABLE_MIMES.has(mime);
    const attempts: Array<{ mime: "image/webp" | "image/jpeg"; quality: number; scale: number }> = preferWebp
      ? [
          { mime: "image/webp", quality: IMAGE_COMPRESS_WEBP_QUALITY, scale: baseScale },
          { mime: "image/webp", quality: 0.76, scale: baseScale },
          { mime: "image/jpeg", quality: IMAGE_COMPRESS_QUALITY, scale: baseScale },
          { mime: "image/jpeg", quality: 0.72, scale: baseScale * 0.75 },
          { mime: "image/jpeg", quality: 0.6, scale: baseScale * 0.5 },
        ]
      : [
          { mime: "image/jpeg", quality: IMAGE_COMPRESS_QUALITY, scale: baseScale },
          { mime: "image/jpeg", quality: 0.72, scale: baseScale * 0.75 },
          { mime: "image/jpeg", quality: 0.6, scale: baseScale * 0.5 },
        ];

    let best: { blob: Blob; mime: "image/webp" | "image/jpeg" } | null = null;
    for (const attempt of attempts) {
      const targetW = Math.max(1, Math.round(width * attempt.scale));
      const targetH = Math.max(1, Math.round(height * attempt.scale));
      const blob = await encodeCanvas(bitmap, targetW, targetH, attempt.mime, attempt.quality);
      if (!blob) continue;
      if (!best || blob.size < best.blob.size) best = { blob, mime: attempt.mime };
      if (blob.size <= IMAGE_COMPRESS_HARD_MAX_BYTES && (blob.size < file.size || oversizedDimensions)) {
        best = { blob, mime: attempt.mime };
        break;
      }
    }

    if (!best) return file;
    if (!oversizedDimensions && best.blob.size >= file.size) return file;

    const ext = best.mime === "image/webp" ? "webp" : "jpg";
    const stem = file.name.replace(/\.[^.]+$/, "") || "image";
    return new File([best.blob], `${stem}.${ext}`, { type: best.mime });
  } finally {
    bitmap.close();
  }
}
