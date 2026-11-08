// Browser-only image handling: PDF pages to canvases, alignment to the blank template, crops, blank detection.
// Phase 0 alignment is translation only (fine for copier scans). Marker-based alignment comes in Phase 3.

const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.min.mjs';
const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.10.38/pdf.worker.min.mjs';
let pdfjsPromise;
function pdfjs() {
  pdfjsPromise ||= import(PDFJS).then((m) => { m.GlobalWorkerOptions.workerSrc = PDFJS_WORKER; return m; });
  return pdfjsPromise;
}

// Pages are normalized to this width so boxes and ink thresholds behave the same for every scan.
export const PAGE_WIDTH = 1700; // 200 dpi on letter paper

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.round(w); c.height = Math.round(h);
  return c;
}

/** File (PDF or image) -> array of canvases, one per page, PAGE_WIDTH wide on a white background. */
export async function fileToPages(file) {
  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
    const lib = await pdfjs();
    const doc = await lib.getDocument({ data: new Uint8Array(await file.arrayBuffer()) }).promise;
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const vp0 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: PAGE_WIDTH / vp0.width });
      const c = canvas(vp.width, vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      pages.push(c);
    }
    return pages;
  }
  const bmp = await createImageBitmap(file);
  const c = canvas(PAGE_WIDTH, (bmp.height * PAGE_WIDTH) / bmp.width);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(bmp, 0, 0, c.width, c.height);
  return [c];
}

/** Dark-pixel mask at a reduced size. `cut` is the grey level (0-255) below which a pixel counts as ink. */
function inkMask(src, w, cut = 140) {
  const h = Math.round((src.height * w) / src.width);
  const c = canvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, w, h);
  const d = ctx.getImageData(0, 0, w, h).data;
  const m = new Uint8Array(w * h);
  for (let i = 0; i < m.length; i++) m[i] = (d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]) / 3 < cut ? 1 : 0;
  return { m, w, h };
}

function profiles({ m, w, h }) {
  const rows = new Float64Array(h), cols = new Float64Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (m[y * w + x]) { rows[y]++; cols[x]++; }
  return { rows, cols };
}

function bestShift(a, b, maxShift) {
  let best = 0, bestScore = -Infinity;
  for (let s = -maxShift; s <= maxShift; s++) {
    let score = 0;
    for (let i = 0; i < a.length; i++) { const j = i + s; if (j >= 0 && j < b.length) score += a[i] * b[j]; }
    if (score > bestScore) { bestScore = score; best = s; }
  }
  return best;
}

/**
 * Estimate how far the scan is shifted from the template, as a fraction of page size.
 * Uses row and column ink profiles; good for copier scans that are a little off-centre.
 */
export function estimateShift(scan, template) {
  const W = 425;
  const s = profiles(inkMask(scan, W));
  const t = profiles(inkMask(template, W));
  const max = Math.round(W * 0.06);
  const dx = bestShift(t.cols, s.cols, max);
  const dy = bestShift(t.rows, s.rows, max);
  return { dx: dx / W, dy: dy / Math.round((template.height * W) / template.width) };
}

/** Pixel rectangle for a box on a page, after shift and with a margin (fractions of the page). */
export function boxRect(box, page, shift = { dx: 0, dy: 0 }, margin = 0.01) {
  const [x, y, w, h] = box;
  const x0 = Math.max(0, x + shift.dx - margin), y0 = Math.max(0, y + shift.dy - margin);
  const x1 = Math.min(1, x + w + shift.dx + margin), y1 = Math.min(1, y + h + shift.dy + margin);
  return { x: x0 * page.width, y: y0 * page.height, w: (x1 - x0) * page.width, h: (y1 - y0) * page.height };
}

export function cropCanvas(page, rect) {
  const c = canvas(rect.w, rect.h);
  c.getContext('2d').drawImage(page, rect.x, rect.y, rect.w, rect.h, 0, 0, c.width, c.height);
  return c;
}

// Grow a mask by r pixels in every direction (separable max filter).
function dilate(m, w, h, r) {
  const tmp = new Uint8Array(m.length), out = new Uint8Array(m.length);
  for (let y = 0; y < h; y++) {
    let run = -1e9;
    for (let x = 0; x < w; x++) { if (m[y * w + x]) run = x; if (x - run <= r) tmp[y * w + x] = 1; }
    run = 1e9;
    for (let x = w - 1; x >= 0; x--) { if (m[y * w + x]) run = x; if (run - x <= r) tmp[y * w + x] = 1; }
  }
  for (let x = 0; x < w; x++) {
    let run = -1e9;
    for (let y = 0; y < h; y++) { if (tmp[y * w + x]) run = y; if (y - run <= r) out[y * w + x] = 1; }
    run = 1e9;
    for (let y = h - 1; y >= 0; y--) { if (tmp[y * w + x]) run = y; if (run - y <= r) out[y * w + x] = 1; }
  }
  return out;
}

/**
 * Share of the crop covered by ink that is not on the blank quiz: ink in the scan that is not
 * within a few pixels of anything printed. This ignores small alignment errors in the printed
 * lines and arrows. Full resolution with a light cut-off, so thin pencil strokes still count.
 */
export function newInk(scanCrop, templateCrop, slack = 6) {
  const w = scanCrop.width, h = scanCrop.height;
  const t = canvas(w, h);
  t.getContext('2d').drawImage(templateCrop, 0, 0, w, h);
  const s = inkMask(scanCrop, w, 190).m;
  const printed = dilate(inkMask(t, w, 190).m, w, h, slack);
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s[i] && !printed[i]) n++;
  return n / s.length;
}

/** base64 JPEG for the API (no data: prefix) plus a data URL for the report. */
export function encode(c, quality = 0.85) {
  const url = c.toDataURL('image/jpeg', quality);
  return { mediaType: 'image/jpeg', data: url.slice(url.indexOf(',') + 1), url };
}

/** Draw the layout's boxes over a page (for checking alignment by eye). */
export function drawOverlay(page, slots, shift) {
  const c = canvas(page.width, page.height);
  const ctx = c.getContext('2d');
  ctx.drawImage(page, 0, 0);
  const colors = { text: '#1f6feb', cofactor_set: '#e5484d', structure: '#2da44e', identity: '#8250df' };
  ctx.lineWidth = 3;
  ctx.font = '22px sans-serif';
  for (const s of slots) {
    if (!s.box) continue;
    const r = boxRect(s.box, page, shift, 0);
    ctx.strokeStyle = ctx.fillStyle = colors[s.type] || '#000';
    ctx.strokeRect(r.x, r.y, r.w, r.h);
    ctx.fillText(s.id, r.x + 4, r.y + 22);
  }
  return c;
}
