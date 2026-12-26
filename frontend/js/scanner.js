import { isLikelyPhoneOrNonPatientNumber, parseDischargeSummaryText } from './parser.js';

/**
 * Attempts fast 1D barcode detection using the browser's built-in BarcodeDetector API.
 */
async function tryScanBarcode(imageFile) {
  if (!('BarcodeDetector' in window)) return '';
  try {
    const detector = new window.BarcodeDetector({
      formats: ['code_128', 'code_39', 'ean_13', 'ean_8', 'itf', 'codabar'],
    });
    const bitmap = await createImageBitmap(imageFile);
    const barcodes = await detector.detect(bitmap);
    bitmap.close?.();
    if (barcodes && barcodes.length > 0) {
      const value = String(barcodes[0].rawValue || '').trim();
      if (/^[0-9A-Za-z]{6,16}$/.test(value)) {
        return value;
      }
    }
  } catch {
    // Fallback gracefully to OCR
  }
  return '';
}

/**
 * Crops a normalized region of an ImageBitmap onto an offscreen canvas, upscales,
 * and applies grayscale + autocontrast stretching (matching native OCR clarity).
 */
async function renderCropForOcr(bitmap, { xPct, yPct, wPct, hPct, targetWidth = 1600 }) {
  const sx = Math.round(bitmap.width * xPct);
  const sy = Math.round(bitmap.height * yPct);
  const sw = Math.max(1, Math.round(bitmap.width * wPct));
  const sh = Math.max(1, Math.round(bitmap.height * hPct));

  const scale = sw < targetWidth ? Math.min(3, targetWidth / sw) : 1;
  const dw = Math.round(sw * scale);
  const dh = Math.round(sh * scale);

  const canvas = document.createElement('canvas');
  canvas.width = dw;
  canvas.height = dh;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, dw, dh);

  const imgData = ctx.getImageData(0, 0, dw, dh);
  const data = imgData.data;

  // Compute grayscale + 2%–98% histogram percentile autocontrast stretch
  // (avoids single dark barcode pixels or bright glare disabling contrast)
  const totalPixels = dw * dh;
  const grays = new Uint8Array(totalPixels);
  const hist = new Uint32Array(256);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const g = Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2]);
    grays[p] = g;
    hist[g]++;
  }

  const lowTarget = Math.floor(totalPixels * 0.02);
  const highTarget = Math.floor(totalPixels * 0.98);
  let acc = 0;
  let minVal = 0;
  let maxVal = 255;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= lowTarget) {
      minVal = v;
      break;
    }
  }
  acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= highTarget) {
      maxVal = v;
      break;
    }
  }

  const range = Math.max(1, maxVal - minVal);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    const stretched = Math.max(0, Math.min(255, Math.round(((grays[p] - minVal) * 255) / range)));
    data[i] = stretched;
    data[i + 1] = stretched;
    data[i + 2] = stretched;
  }
  ctx.putImageData(imgData, 0, 0);

  return await new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), 'image/png');
  });
}

/**
 * Extracts an 8–14 digit Patient ID from the top-right ID zone while strictly
 * rejecting Indian mobile numbers (6–9xxxxxxxxx) and IP/Phone/Contact/Pin lines.
 */
function extractFallbackIdFromZone(zoneText) {
  const lines = String(zoneText || '').replace(/\r/g, '').split('\n');
  for (const line of lines) {
    const matches = line.matchAll(/\b(\d{8,14})\b/g);
    for (const m of matches) {
      const candidate = m[1];
      if (isLikelyPhoneOrNonPatientNumber(candidate, line)) continue;
      return candidate;
    }
  }
  return '';
}

/**
 * Resizes an image file to max 1800px JPEG for fast Cloud Vision upload (~150–300 KB).
 */
async function prepareImageForVision(imageFile) {
  try {
    const bitmap = await createImageBitmap(imageFile);
    try {
      const maxDim = 1800;
      const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
      const w = Math.round(bitmap.width * scale);
      const h = Math.round(bitmap.height * scale);
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0, w, h);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.88));
      return blob || imageFile;
    } finally {
      bitmap.close?.();
    }
  } catch {
    return imageFile;
  }
}

/**
 * Calls the private backend /api/ocr endpoint (Google Cloud Vision DOCUMENT_TEXT_DETECTION).
 */
async function tryCloudVisionOcr(imageFile, idToken) {
  const resized = await prepareImageForVision(imageFile);
  const form = new FormData();
  form.append('image', resized, 'discharge-summary.jpg');
  const headers = {};
  if (idToken) headers.Authorization = `Bearer ${idToken}`;

  const res = await fetch('/api/ocr', { method: 'POST', headers, body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Cloud Vision failed (${res.status})`);
  }
  return data.text || '';
}

/**
 * Runs barcode scan + Google Cloud Vision OCR (when online & configured),
 * with automatic fallback to two-pass on-device Tesseract.js OCR when offline.
 */
export async function scanDischargeSummary(imageFile, onProgress = () => {}, options = {}) {
  const { idToken = '', visionEnabled = false } = options;

  onProgress('Checking top-right barcode...');
  const barcodePatientId = await tryScanBarcode(imageFile);

  // 1. Primary path: Google Cloud Vision API (near-100% accuracy on printed summaries)
  if (visionEnabled && navigator.onLine) {
    try {
      onProgress('Reading discharge summary with Google Cloud Vision...');
      const visionText = await tryCloudVisionOcr(imageFile, idToken);
      if (visionText && visionText.trim().length > 10) {
        const parsed = parseDischargeSummaryText(visionText, barcodePatientId);
        if (!parsed.patientId) {
          const topLines = visionText.split('\n').slice(0, 14).join('\n');
          parsed.patientId = extractFallbackIdFromZone(topLines);
        }
        parsed.ocrEngine = 'Google Cloud Vision';
        onProgress('Done (Google Cloud Vision) — please confirm the fields below.');
        return parsed;
      }
    } catch (err) {
      console.warn('[Cloud Vision OCR fallback to on-device]:', err.message);
      onProgress('Cloud Vision unavailable — falling back to on-device OCR...');
    }
  }

  // 2. Fallback path: On-device two-pass cropped Tesseract.js OCR (works offline)
  if (!window.Tesseract) {
    throw new Error('OCR engine is still loading. Please wait a second and try again.');
  }

  onProgress('Cropping margins & enhancing contrast...');
  const bitmap = await createImageBitmap(imageFile);
  let bodyBlob = imageFile;
  let idBlob = null;

  try {
    const isPortrait = bitmap.height > bitmap.width;
    if (isPortrait) {
      // Main body: trim left 11% (plastic file sleeve), right 3%, top letterhead, bottom History
      bodyBlob =
        (await renderCropForOcr(bitmap, {
          xPct: 0.11,
          yPct: 0.16,
          wPct: 0.86,
          hPct: 0.58,
          targetWidth: 1600,
        })) || imageFile;

      // Dedicated high-res crop for the top-right Patient ID block (just below the 1D barcode)
      idBlob = await renderCropForOcr(bitmap, {
        xPct: 0.50,
        yPct: 0.19,
        wPct: 0.47,
        hPct: 0.16,
        targetWidth: 1200,
      });
    } else {
      bodyBlob =
        (await renderCropForOcr(bitmap, {
          xPct: 0,
          yPct: 0,
          wPct: 1,
          hPct: 1,
          targetWidth: 1600,
        })) || imageFile;
    }
  } finally {
    bitmap.close?.();
  }

  onProgress(
    barcodePatientId
      ? `Barcode found (${barcodePatientId}). Reading printed fields...`
      : 'Reading printed discharge summary (on-device OCR)...'
  );

  const worker = await window.Tesseract.createWorker('eng', 1, {
    logger: (msg) => {
      if (msg.status === 'recognizing text' && typeof msg.progress === 'number') {
        const pct = Math.round(msg.progress * 100);
        onProgress(`Reading text on device... ${pct}%`);
      }
    },
  });

  let bodyText = '';
  let idText = '';
  try {
    await worker.setParameters({ tessedit_pageseg_mode: '6' });
    const bodyRes = await worker.recognize(bodyBlob);
    bodyText = bodyRes?.data?.text || '';

    // Always run the fast Patient ID band pass if barcode wasn't detected
    if (!barcodePatientId && idBlob) {
      onProgress('Confirming Patient ID...');
      const idRes = await worker.recognize(idBlob);
      idText = idRes?.data?.text || '';
    }
  } finally {
    await worker.terminate();
  }

  // Extract Patient ID from the high-res top-right crop first (with digit fallback)
  let detectedId = barcodePatientId;
  if (!detectedId && idText) {
    const idParsed = parseDischargeSummaryText(idText, '');
    detectedId = idParsed.patientId || extractFallbackIdFromZone(idText);
  }
  if (!detectedId && bodyText) {
    // Fallback: look for an 8-14 digit number in the top header lines of bodyText
    const topLines = bodyText.split('\n').slice(0, 8).join('\n');
    detectedId = extractFallbackIdFromZone(topLines);
  }

  const parsed = parseDischargeSummaryText(bodyText, detectedId);
  parsed.ocrEngine = 'On-device OCR';
  onProgress('Done (on-device OCR) — please confirm the extracted fields below.');
  return parsed;
}
