import { config } from './config.js';

const VISION_ENDPOINT = 'https://vision.googleapis.com/v1/images:annotate';

/**
 * Reconstructs clean horizontal reading lines from Cloud Vision word bounding boxes
 * so two-column hospital headers (e.g. "Patient Name : ..." | "Patient ID : ...")
 * stay on the same row instead of scrambling column-by-column.
 */
function reconstructRowsFromVisionPages(pages) {
  if (!Array.isArray(pages) || pages.length === 0) return '';
  const words = [];

  for (const page of pages) {
    for (const block of page.blocks || []) {
      for (const para of block.paragraphs || []) {
        for (const word of para.words || []) {
          const text = (word.symbols || []).map((s) => s.text || '').join('');
          if (!text.trim()) continue;
          const verts = word.boundingBox?.vertices || [];
          if (verts.length < 4) continue;
          const xs = verts.map((v) => Number(v.x || 0));
          const ys = verts.map((v) => Number(v.y || 0));
          const minX = Math.min(...xs);
          const minY = Math.min(...ys);
          const maxY = Math.max(...ys);
          const height = Math.max(1, maxY - minY);
          const centerY = (minY + maxY) / 2;
          words.push({ text, minX, centerY, height });
        }
      }
    }
  }

  if (words.length === 0) return '';

  // Sort top-to-bottom first, then cluster words whose vertical centers are on the same line
  words.sort((a, b) => a.centerY - b.centerY);
  const rows = [];

  for (const w of words) {
    let placed = false;
    for (const row of rows) {
      const tolerance = Math.max(row.avgHeight, w.height) * 0.6;
      if (Math.abs(w.centerY - row.centerY) <= tolerance) {
        row.items.push(w);
        const n = row.items.length;
        row.centerY = (row.centerY * (n - 1) + w.centerY) / n;
        row.avgHeight = (row.avgHeight * (n - 1) + w.height) / n;
        placed = true;
        break;
      }
    }
    if (!placed) {
      rows.push({ centerY: w.centerY, avgHeight: w.height, items: [w] });
    }
  }

  rows.sort((a, b) => a.centerY - b.centerY);
  return rows
    .map((row) =>
      row.items
        .sort((a, b) => a.minX - b.minX)
        .map((w) => w.text)
        .join(' ')
    )
    .join('\n');
}

/**
 * Runs Google Cloud Vision DOCUMENT_TEXT_DETECTION on a discharge summary image buffer.
 * Uses the server-side GOOGLE_VISION_API_KEY (never exposed to browsers).
 */
export async function extractTextWithVision(imageBuffer) {
  const apiKey = config.googleVisionApiKey;
  if (!apiKey) {
    throw new Error('GOOGLE_VISION_API_KEY is not configured.');
  }

  const base64Content = imageBuffer.toString('base64');
  const res = await fetch(`${VISION_ENDPOINT}?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: [
        {
          image: { content: base64Content },
          features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
        },
      ],
    }),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `Vision API request failed (${res.status})`;
    throw new Error(msg);
  }

  const first = data?.responses?.[0];
  if (first?.error?.message) {
    throw new Error(first.error.message);
  }

  const rowText = reconstructRowsFromVisionPages(first?.fullTextAnnotation?.pages);
  const text =
    rowText ||
    first?.fullTextAnnotation?.text ||
    first?.textAnnotations?.[0]?.description ||
    '';

  return { text, engine: 'google-cloud-vision' };
}
