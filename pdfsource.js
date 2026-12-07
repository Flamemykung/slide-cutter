// อ่าน PDF ด้วย pdf.js: เรนเดอร์หน้า, ดึงตัวอักษร (span), หาตำแหน่งภาพ, เรนเดอร์ส่วนที่ตัด
import { getDocument, GlobalWorkerOptions, OPS, Util, AnnotationMode } from "./vendor/pdfjs/pdf.min.mjs";

const VENDOR = new URL("./vendor/pdfjs/", import.meta.url).href;
GlobalWorkerOptions.workerSrc = VENDOR + "pdf.worker.min.mjs";

export async function openPdf(bytes) {
  return getDocument({
    data: bytes,
    standardFontDataUrl: VENDOR + "standard_fonts/",
    wasmUrl: VENDOR + "wasm/",
    iccUrl: VENDOR + "iccs/",
    isEvalSupported: false,
    fontExtraProperties: true, // ต้องใช้ชื่อฟอนต์เพื่อดูว่าเป็นตัวหนาไหม
    enableXfa: false,
  }).promise;
}

function renderTo(canvas, page, viewport, w, h) {
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  return page.render({
    canvas, canvasContext: ctx, viewport,
    background: "rgb(255,255,255)",
    annotationMode: AnnotationMode.ENABLE,
  }).promise.then(() => ctx);
}

/** สีของตัวอักษรใน span: ดูจากพิกเซลที่ต่างจากพื้นมากที่สุดในกรอบ */
function sampleColor(img, bb) {
  const { w, h, data } = img;
  const x0 = Math.max(0, Math.floor(bb[0])), x1 = Math.min(w, Math.ceil(bb[2]));
  const y0 = Math.max(0, Math.floor(bb[1])), y1 = Math.min(h, Math.ceil(bb[3]));
  if (x1 <= x0 || y1 <= y0) return [0, 0, 0];
  const counts = new Map();
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const p = (y * w + x) * 4;
      const k = ((data[p] >> 4) << 8) | ((data[p + 1] >> 4) << 4) | (data[p + 2] >> 4);
      counts.set(k, (counts.get(k) || 0) + 1);
    }
  let bgK = 0, best = -1;
  for (const [k, c] of counts) if (c > best) { best = c; bgK = k; }
  const bg = [((bgK >> 8) & 15) * 16 + 8, ((bgK >> 4) & 15) * 16 + 8, (bgK & 15) * 16 + 8];
  let maxD = 0;
  const dist = (p) => Math.max(Math.abs(data[p] - bg[0]), Math.abs(data[p + 1] - bg[1]), Math.abs(data[p + 2] - bg[2]));
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) maxD = Math.max(maxD, dist((y * w + x) * 4));
  if (maxD < 30) return bg;
  const sum = [0, 0, 0];
  let n = 0;
  for (let y = y0; y < y1; y++)
    for (let x = x0; x < x1; x++) {
      const p = (y * w + x) * 4;
      if (dist(p) >= maxD * 0.75) { sum[0] += data[p]; sum[1] += data[p + 1]; sum[2] += data[p + 2]; n++; }
    }
  return sum.map((v) => Math.round(v / n));
}

/** เดิน operator list: เก็บตัวอักษรที่วาด (พร้อมบอกว่าล่องหนไหม) และกรอบของภาพ */
function walkOps(ops, viewport) {
  const chars = [], invisible = [], colors = [], imageRects = [];
  let mode = 0, ctm = [1, 0, 0, 1, 0, 0], fill = "#000000";
  const stack = [];
  const IMG = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject]);
  for (let i = 0; i < ops.fnArray.length; i++) {
    const fn = ops.fnArray[i], args = ops.argsArray[i];
    switch (fn) {
      case OPS.save: stack.push([mode, ctm, fill]); break;
      case OPS.restore: if (stack.length) [mode, ctm, fill] = stack.pop(); break;
      case OPS.setFillRGBColor: if (typeof args[0] === "string") fill = args[0]; break;
      case OPS.transform: ctm = Util.transform(ctm, args); break;
      case OPS.paintFormXObjectBegin:
        stack.push([mode, ctm, fill]);
        if (Array.isArray(args?.[0]) || ArrayBuffer.isView(args?.[0])) ctm = Util.transform(ctm, Array.from(args[0]));
        break;
      case OPS.paintFormXObjectEnd: if (stack.length) [mode, ctm, fill] = stack.pop(); break;
      case OPS.setTextRenderingMode: mode = args[0]; break;
      case OPS.showText:
      case OPS.showSpacedText:
        for (const g of args[0] || []) {
          if (!g || typeof g !== "object" || !g.unicode) continue;
          for (const ch of g.unicode) {
            if (/\s/.test(ch)) continue;
            chars.push(ch);
            invisible.push((mode & 3) === 3);
            colors.push(fill);
          }
        }
        break;
      default:
        if (IMG.has(fn)) {
          const m = Util.transform(viewport.transform, ctm);
          const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]]);
          const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
          imageRects.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
        }
    }
  }
  return { chars, invisible, colors, imageRects };
}

const hexRGB = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

/** จับคู่ตัวอักษรของ textContent กับลำดับตัวอักษรใน operator list → ได้ "ล่องหนไหม" และ "สีจริง" ของแต่ละ item */
function alignChars(items, chars, invisible, colors) {
  let p = 0;
  for (const it of items) {
    let total = 0, hid = 0;
    it.color = null;
    for (const ch of it.str) {
      if (/\s/.test(ch)) continue;
      total++;
      let k = p;
      const end = Math.min(chars.length, p + 300);
      while (k < end && chars[k] !== ch) k++;
      if (k < end) { if (invisible[k]) hid++; if (!it.color) it.color = hexRGB(colors[k]); p = k + 1; }
    }
    it.hidden = total > 0 && hid * 2 > total;
  }
}

function toSpans(items, styles, viewport, page, img) {
  const raw = [];
  for (const it of items) {
    if (!("str" in it) || !it.str) continue;
    const tx = Util.transform(viewport.transform, it.transform);
    const size = Math.hypot(tx[2], tx[3]);
    if (!size) continue;
    const st = styles[it.fontName] || {};
    const ascent = st.ascent ?? 0.9, descent = st.descent ?? -0.2;
    const x0 = tx[4], base = tx[5];
    const width = it.width * viewport.scale;
    let fontName = "";
    try {
      if (page.commonObjs.has(it.fontName)) fontName = page.commonObjs.get(it.fontName).name || "";
    } catch { /* font not loaded */ }
    const bold = /bold|black|heavy|semibold|demi/i.test(fontName);
    raw.push({
      text: it.str, hidden: !!it.hidden, color: it.color, font: it.fontName, size, bold, base,
      bbox: [x0, base - ascent * size, x0 + width, base - descent * size],
    });
  }
  // รวม item ที่อยู่บรรทัดเดียวกัน ฟอนต์เดียวกัน และติดกัน ให้เป็น span เดียว (แบบ PyMuPDF)
  const merged = [];
  for (const s of raw) {
    const prev = merged[merged.length - 1];
    const sameCol = !s.color || !prev?.color || s.color.join() === prev.color.join() || !s.text.trim();
    if (prev && prev.font === s.font && prev.hidden === s.hidden && sameCol && Math.abs(prev.size - s.size) < 0.5 &&
        Math.abs(prev.base - s.base) < 1) {
      const gap = s.bbox[0] - prev.bbox[2];
      if (gap > -prev.size * 0.5 && gap < prev.size * 1.0) {
        prev.text += s.text;
        prev.color ||= s.color;
        prev.bbox = [Math.min(prev.bbox[0], s.bbox[0]), Math.min(prev.bbox[1], s.bbox[1]),
          Math.max(prev.bbox[2], s.bbox[2]), Math.max(prev.bbox[3], s.bbox[3])];
        continue;
      }
    }
    merged.push({ ...s, bbox: [...s.bbox] });
  }
  const spans = [], hidden = [];
  for (const s of merged) {
    if (!s.text.trim()) continue;
    const span = { text: s.text, bbox: s.bbox, size: s.size, bold: s.bold, color: s.color || sampleColor(img, s.bbox) };
    (s.hidden ? hidden : spans).push(span);
  }
  return { spans, hidden };
}

/**
 * อ่านหนึ่งหน้า: ภาพ 72 dpi + span ตัวอักษร + กรอบภาพ
 * @returns {Promise<{img, spans, hidden, imageRects, widthPt, heightPt}>}
 */
export async function readPage(doc, pageNo, canvas) {
  const page = await doc.getPage(pageNo);
  const viewport = page.getViewport({ scale: 1 });
  const w = Math.round(viewport.width), h = Math.round(viewport.height);
  const ctx = await renderTo(canvas, page, viewport, w, h);
  const id = ctx.getImageData(0, 0, w, h);
  const img = { w, h, data: id.data };
  const [tc, ops] = await Promise.all([
    page.getTextContent({ disableNormalization: true }),
    page.getOperatorList({ annotationMode: AnnotationMode.ENABLE }),
  ]);
  const { chars, invisible, colors, imageRects } = walkOps(ops, viewport);
  alignChars(tc.items, chars, invisible, colors);
  const { spans, hidden } = toSpans(tc.items, tc.styles, viewport, page, img);
  page.cleanup();
  return { img, spans, hidden, imageRects, widthPt: viewport.width, heightPt: viewport.height };
}

/** เรนเดอร์เฉพาะกรอบ clip (หน่วย pt, มุมซ้ายบน) ที่ความละเอียด dpi → PNG Blob */
export async function renderCrop(doc, pageNo, clip, dpi, canvas) {
  const page = await doc.getPage(pageNo);
  const scale = dpi / 72;
  const [x0, y0, x1, y1] = clip;
  const viewport = page.getViewport({ scale, offsetX: -x0 * scale, offsetY: -y0 * scale });
  const w = Math.max(1, Math.round((x1 - x0) * scale)), h = Math.max(1, Math.round((y1 - y0) * scale));
  await renderTo(canvas, page, viewport, w, h);
  const blob = await new Promise((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("toBlob failed"))), "image/png"));
  canvas.width = canvas.height = 1; // คืนหน่วยความจำ (สำคัญบน iPad)
  page.cleanup();
  return { blob, w, h };
}
