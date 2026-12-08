// แปลงจาก tools/slide_capture.py — ตัดเฉพาะเนื้อหาตรงกลางของสไลด์ + หาหัวข้อ
// ทุกฟังก์ชันในไฟล์นี้ทำงานกับข้อมูลล้วน ๆ (ไม่แตะ pdf.js หรือหน้าเว็บ)
//
// img   = { w, h, data: Uint8ClampedArray RGBA }   ภาพหน้าที่ 72 dpi (1 px = 1 pt)
// span  = { text, bbox: [x0, y0, x1, y1], size, color: [r, g, b], bold }

export const DIFF_T = 40; // ความต่างสีขั้นต่ำที่ถือว่า "มีของ"
export const PAD = 6;     // ระยะเผื่อรอบกรอบ (pt)

// ขอบเขตการตัด: เอาเฉพาะของที่อยู่ "ช่วงกลางสไลด์"
// ก้อนเนื้อหาที่อยู่ในขอบสไลด์ทั้งก้อน (เช่น อ้างอิงตัวเล็กท้ายสไลด์ โลโก้มุมจอ) จะไม่เอา
// แต่ถ้าก้อนนั้นต่อเนื่องเข้ามาถึงช่วงกลาง จะเอามาทั้งก้อน
export const EDGE_X = 0.05;      // ขอบซ้าย/ขวา 5% ของความกว้าง
export const EDGE_TOP = 0.04;    // ขอบบน 4% (หน้าที่ไม่มีแถบหัวข้อ)
export const EDGE_BOTTOM = 0.9;  // ล่างกว่า 90% ของความสูง = ขอบล่าง (แถบอ้างอิง)
export const CELL = 4;           // ขนาดช่องตาราง (px) ที่ใช้จับกลุ่มเนื้อหาเป็นก้อน

// ------------------------------------------------------------------ helpers
const pyRound = (x) => {
  const f = Math.floor(x);
  const d = x - f;
  if (d === 0.5) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
};

/** mask[y*w+x] = 1 ถ้าสีต่างจาก ref เกิน thr (ref = ภาพ หรือ สีพื้น [r,g,b]) */
function diffMask(img, ref, thr) {
  const { w, h, data } = img;
  const out = new Uint8Array(w * h);
  if (Array.isArray(ref) || ref instanceof Float64Array) {
    const [r, g, b] = ref;
    for (let i = 0, p = 0; i < out.length; i++, p += 4) {
      const d = Math.max(Math.abs(data[p] - r), Math.abs(data[p + 1] - g), Math.abs(data[p + 2] - b));
      out[i] = d > thr ? 1 : 0;
    }
  } else {
    const t = ref.data;
    for (let i = 0, p = 0; i < out.length; i++, p += 4) {
      const d = Math.max(Math.abs(data[p] - t[p]), Math.abs(data[p + 1] - t[p + 1]), Math.abs(data[p + 2] - t[p + 2]));
      out[i] = d > thr ? 1 : 0;
    }
  }
  return out;
}

/** ตัดจุดเดี่ยว ๆ (noise): เก็บเฉพาะพิกเซลที่มีเพื่อนรอบตัว (8 ทิศ) >= minNb */
export function clean(mask, w, h, minNb = 2) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      let nb = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w || (dx === 0 && dy === 0)) continue;
          nb += mask[yy * w + xx];
        }
      }
      if (nb >= minNb) out[i] = 1;
    }
  }
  return out;
}

/** กรอบรอบพิกเซลที่เป็น 1 → [x0, y0, x1, y1] หรือ null */
export function bbox(mask, w, h) {
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (mask[row + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
    }
  }
  return x1 < 0 ? null : [x0, y0, x1 + 1, y1 + 1];
}

function clearRect(mask, w, h, x0, y0, x1, y1) {
  x0 = Math.max(0, x0); y0 = Math.max(0, y0);
  x1 = Math.min(w, x1); y1 = Math.min(h, y1);
  for (let y = y0; y < y1; y++) mask.fill(0, y * w + x0, Math.max(y * w + x0, y * w + x1));
}

/**
 * เก็บเฉพาะก้อนเนื้อหาที่มีบางส่วนอยู่ในช่วงกลางสไลด์ ก้อนที่อยู่ในขอบทั้งก้อนจะถูกทิ้ง
 * (ก้อน = พิกเซลที่อยู่ติดกันในตารางช่องละ CELL px แบบ 8 ทิศ)
 */
export function keepCentral(mask, W, H, top) {
  const gw = Math.ceil(W / CELL), gh = Math.ceil(H / CELL);
  const grid = new Uint8Array(gw * gh);
  for (let y = 0; y < H; y++) {
    const gy = ((y / CELL) | 0) * gw;
    for (let x = 0; x < W; x++) if (mask[y * W + x]) grid[gy + ((x / CELL) | 0)] = 1;
  }
  const yTop = Math.max(top, H * EDGE_TOP), yBot = H * EDGE_BOTTOM;
  const xL = W * EDGE_X, xR = W * (1 - EDGE_X);
  const central = (gx, gy) => {
    const cx = (gx + 0.5) * CELL, cy = (gy + 0.5) * CELL;
    return cy >= yTop && cy <= yBot && cx >= xL && cx <= xR;
  };
  const keep = new Uint8Array(gw * gh), seen = new Uint8Array(gw * gh);
  const stack = [], comp = [];
  for (let s = 0; s < grid.length; s++) {
    if (!grid[s] || seen[s]) continue;
    seen[s] = 1;
    stack.push(s);
    comp.length = 0;
    let hit = false;
    while (stack.length) {
      const c = stack.pop();
      comp.push(c);
      const cy = (c / gw) | 0, cx = c - cy * gw;
      if (!hit && central(cx, cy)) hit = true;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = cy + dy;
        if (yy < 0 || yy >= gh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = cx + dx;
          if (xx < 0 || xx >= gw) continue;
          const k = yy * gw + xx;
          if (grid[k] && !seen[k]) { seen[k] = 1; stack.push(k); }
        }
      }
    }
    if (hit) for (const c of comp) keep[c] = 1;
  }
  const out = new Uint8Array(W * H);
  let any = false;
  for (let y = 0; y < H; y++) {
    const gy = ((y / CELL) | 0) * gw;
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (mask[i] && keep[gy + ((x / CELL) | 0)]) { out[i] = 1; any = true; }
    }
  }
  return any ? out : mask; // ถ้าทุกอย่างอยู่ที่ขอบ ใช้แบบเดิม
}

/** ลบพิกเซลที่เป็นส่วนตกแต่งเดิมของไฟล์ (สีตรงกับ median ทั้งไฟล์) ออกจาก mask */
function dropChrome(mask, img, chrome) {
  if (!chrome) return mask;
  const { med, where } = chrome;
  const d = img.data, m = med.data;
  const out = mask.slice();
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    if (!out[i] || !where[i]) continue;
    if (Math.max(Math.abs(d[p] - m[p]), Math.abs(d[p + 1] - m[p + 1]), Math.abs(d[p + 2] - m[p + 2])) <= DIFF_T) out[i] = 0;
  }
  return out;
}

/** พิกเซลของแถบตกแต่งที่มีสี (ไม่ใช่สีพื้น) ในหน้านี้ — ใช้กันไม่ให้ระยะเผื่อ PAD ล้ำเข้าไปในแถบ */
function decoMask(img, chrome) {
  const n = img.w * img.h;
  const out = new Uint8Array(n);
  if (!chrome) return out;
  const { med, where } = chrome;
  const m = med.data, d = img.data;
  const hist = new Uint32Array(32768);
  let any = false;
  for (let i = 0, p = 0; i < n; i++, p += 4)
    if (where[i]) { hist[(m[p] >> 3) * 1024 + (m[p + 1] >> 3) * 32 + (m[p + 2] >> 3)]++; any = true; }
  if (!any) return out;
  let k = 0;
  for (let j = 1; j < hist.length; j++) if (hist[j] > hist[k]) k = j;
  const bg = [(k >> 10) * 8 + 4, ((k >> 5) & 31) * 8 + 4, (k & 31) * 8 + 4];
  for (let i = 0, p = 0; i < n; i++, p += 4) {
    if (!where[i]) continue;
    const same = Math.max(Math.abs(d[p] - m[p]), Math.abs(d[p + 1] - m[p + 1]), Math.abs(d[p + 2] - m[p + 2])) <= DIFF_T;
    const colored = Math.max(Math.abs(m[p] - bg[0]), Math.abs(m[p + 1] - bg[1]), Math.abs(m[p + 2] - bg[2])) > DIFF_T;
    if (same && colored) out[i] = 1;
  }
  return out;
}

/** ขยายกรอบออกไป PAD ทุกด้าน แต่หยุดก่อนถึงแถบตกแต่ง (แถบหัว/แถบท้ายสไลด์) */
function padBox(bb, top, W, H, deco) {
  const [x0, y0, x1, y1] = bb;
  const colBusy = (x) => {
    if (y1 <= y0) return false;
    let c = 0;
    for (let y = y0; y < y1; y++) c += deco[y * W + x];
    return c / (y1 - y0) > 0.3;
  };
  let nx0 = x0;
  while (nx0 > Math.max(0, x0 - PAD) && !colBusy(nx0 - 1)) nx0--;
  let nx1 = x1;
  while (nx1 < Math.min(W, x1 + PAD) && !colBusy(nx1)) nx1++;
  const rowBusy = (y) => {
    if (nx1 <= nx0) return false;
    let c = 0;
    for (let x = nx0; x < nx1; x++) c += deco[y * W + x];
    return c / (nx1 - nx0) > 0.3;
  };
  let ny0 = y0;
  while (ny0 > Math.max(top, y0 - PAD) && !rowBusy(ny0 - 1)) ny0--;
  let ny1 = y1;
  while (ny1 < Math.min(H, y1 + PAD) && !rowBusy(ny1)) ny1++;
  return [nx0, ny0, nx1, ny1];
}

/** median ต่อช่องสี ของรายการพิกเซล (เหมือน np.median: จำนวนคู่ = ค่าเฉลี่ยตัวกลางสองตัว) */
function channelMedian(hists, n) {
  return hists.map((hist) => {
    const pick = (k) => { let c = 0; for (let v = 0; v < 256; v++) { c += hist[v]; if (c > k) return v; } return 255; };
    return n % 2 ? pick((n - 1) / 2) : (pick(n / 2 - 1) + pick(n / 2)) / 2;
  });
}

export function isPageNumber(s, H) {
  return s.bbox[1] > H * 0.88 && /^\s*\d{1,3}\s*$/.test(s.text);
}

export function safeName(t, n = 60) {
  t = t.replace(/[\\/:*?"<>|\n\r\t]+/g, " ").trim();
  return Array.from(t).slice(0, n).join("").trim() || "ไม่มีหัวข้อ";
}

const sameColor = (a, b, tol = 12) =>
  Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;

// ------------------------------------------------------------------ template
/** ลายเซ็นแถบหัวข้อ: แถบบน 9% ย่อเป็นภาพเทา 64×8 (แบบ bilinear ของ PIL) */
export function headerSignature(img) {
  const { w, data } = img;
  const h = Math.max(1, Math.trunc(img.h * 0.09));
  const gray = new Float64Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    gray[i] = (data[p] * 19595 + data[p + 1] * 38470 + data[p + 2] * 7471 + 0x8000) >> 16;
  }
  const weights = (inN, outN) => {
    const scale = inN / outN, support = Math.max(scale, 1);
    const ws = [];
    for (let o = 0; o < outN; o++) {
      const c = (o + 0.5) * scale;
      const lo = Math.max(0, Math.floor(c - support)), hi = Math.min(inN, Math.ceil(c + support));
      const list = [];
      let sum = 0;
      for (let x = lo; x < hi; x++) {
        const wt = Math.max(0, 1 - Math.abs((x + 0.5 - c) / support));
        if (wt > 0) { list.push([x, wt]); sum += wt; }
      }
      ws.push(list.map(([x, wt]) => [x, wt / sum]));
    }
    return ws;
  };
  const wx = weights(w, 64), wy = weights(h, 8);
  const tmp = new Float64Array(64 * h);
  for (let y = 0; y < h; y++)
    for (let o = 0; o < 64; o++) {
      let v = 0;
      for (const [x, wt] of wx[o]) v += gray[y * w + x] * wt;
      tmp[y * 64 + o] = v;
    }
  const out = new Float32Array(64 * 8);
  for (let o = 0; o < 8; o++)
    for (let x = 0; x < 64; x++) {
      let v = 0;
      for (const [y, wt] of wy[o]) v += tmp[y * 64 + x] * wt;
      out[o * 64 + x] = Math.min(255, Math.max(0, Math.round(v)));
    }
  return out;
}

/** จับกลุ่มหน้าที่ใช้แม่แบบ (แถบหัวข้อ) เดียวกัน → [[index, ...], ...] */
export function groupPages(imgs) {
  const sigs = imgs.map(headerSignature);
  const groups = [];
  imgs.forEach((im, i) => {
    for (const g of groups) {
      const a = sigs[g[0]], b = sigs[i];
      let s = 0;
      for (let k = 0; k < a.length; k++) s += Math.abs(a[k] - b[k]);
      if (s / a.length < 18 && imgs[g[0]].w === im.w && imgs[g[0]].h === im.h) { g.push(i); return; }
    }
    groups.push([i]);
  });
  return groups;
}

/** ภาพแม่แบบ = median ของทุกหน้าในกลุ่ม (ทีละพิกเซลทีละช่องสี) */
export function medianTemplate(imgs, y0 = 0, y1 = imgs[0].h, out = new Uint8ClampedArray(imgs[0].w * imgs[0].h * 4)) {
  const { w, h } = imgs[0];
  const n = imgs.length;
  const buf = new Uint8Array(n);
  const datas = imgs.map((im) => im.data);
  const select = (k, lo, hi) => { // quickselect: ค่าที่ลำดับ k ใน buf[lo..hi]
    while (lo < hi) {
      const pivot = buf[(lo + hi) >> 1];
      let i = lo, j = hi;
      while (i <= j) {
        while (buf[i] < pivot) i++;
        while (buf[j] > pivot) j--;
        if (i <= j) { const t = buf[i]; buf[i] = buf[j]; buf[j] = t; i++; j--; }
      }
      if (k <= j) hi = j; else if (k >= i) lo = i; else return buf[k];
    }
    return buf[k];
  };
  for (let p = y0 * w * 4; p < y1 * w * 4; p++) {
    if ((p & 3) === 3) { out[p] = 255; continue; }
    for (let k = 0; k < n; k++) buf[k] = datas[k][p];
    if (n % 2) out[p] = select((n - 1) >> 1, 0, n - 1);
    else {
      const hiV = select(n >> 1, 0, n - 1);
      let loV = 0;
      for (let k = 0; k < n >> 1; k++) if (buf[k] > loV) loV = buf[k];
      out[p] = Math.floor((loV + hiV) / 2);
    }
  }
  return { w, h, data: out };
}

/** หาขอบล่างของแถบหัวข้อจากภาพแม่แบบ → { hb, bg } */
export function headerBottomOf(t) {
  const { w, h, data } = t;
  const y0 = Math.trunc(h * 0.45), y1 = Math.trunc(h * 0.8);
  const hists = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let y = y0; y < y1; y++)
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      hists[0][data[p]]++; hists[1][data[p + 1]]++; hists[2][data[p + 2]]++;
    }
  const bg = channelMedian(hists, (y1 - y0) * w);
  const limit = Math.trunc(h * 0.3);
  let hb = 0;
  for (let y = 0; y < limit; y++) {
    let c = 0;
    for (let x = 0; x < w; x++) {
      const p = (y * w + x) * 4;
      if (Math.max(Math.abs(data[p] - bg[0]), Math.abs(data[p + 1] - bg[1]), Math.abs(data[p + 2] - bg[2])) > 25) c++;
    }
    if (c / w > 0.35) hb = y + 1;
  }
  return { hb, bg };
}

/**
 * ขอบล่างแถบหัวข้อแบบสำรอง (ใช้เมื่อ headerBottomOf หาไม่ได้ เพราะพื้นสไลด์ไม่ใช่สีเดียว):
 * แถบหัวข้อ = แถวบนสุดที่ทุกหน้าเหมือนกัน และมีสีต่างจากพื้นหน้า
 */
export function staticHeaderBottom(imgs, t) {
  const { w: W, h: H } = t;
  const n = imgs.length;
  const limit = Math.trunc(H * 0.3);
  const hist = new Uint32Array(32768);
  for (const im of imgs) {
    const d = im.data;
    for (let p = Math.trunc(H * 0.45) * W * 4, e = Math.trunc(H * 0.8) * W * 4; p < e; p += 4)
      hist[(d[p] >> 3) * 1024 + (d[p + 1] >> 3) * 32 + (d[p + 2] >> 3)]++;
  }
  let k = 0;
  for (let j = 1; j < hist.length; j++) if (hist[j] > hist[k]) k = j;
  const bg = [(k >> 10) * 8 + 4, ((k >> 5) & 31) * 8 + 4, (k & 31) * 8 + 4]; // สีพื้นที่พบบ่อยสุด
  const td = t.data;
  let hb = 0, last = -1;
  for (let y = 0; y < limit; y++) {
    let c = 0;
    for (let x = 0; x < W; x++) {
      const p = (y * W + x) * 4;
      if (Math.max(Math.abs(td[p] - bg[0]), Math.abs(td[p + 1] - bg[1]), Math.abs(td[p + 2] - bg[2])) <= 10) continue;
      let near = 0;
      for (const im of imgs) {
        const d = im.data;
        if (Math.max(Math.abs(d[p] - td[p]), Math.abs(d[p + 1] - td[p + 1]), Math.abs(d[p + 2] - td[p + 2])) <= 20) near++;
      }
      if (near / n >= 0.7) c++;
    }
    if (c / W >= 0.5) {
      if (last >= 0 && y - last > H * 0.12) break;
      hb = y + 1; last = y;
    } else if (last < 0 && y > H * 0.05) break; // แถวบนสุดไม่ใช่แถบหัวข้อ
  }
  return hb;
}

/**
 * ส่วนตกแต่งที่ซ้ำกันเกือบทุกหน้าของทั้งไฟล์ (แถบหัว/แถบท้าย/โลโก้) บริเวณบน 30% และล่าง 20%
 * → Map(index → { med: ภาพ median ทั้งไฟล์, where: mask ตำแหน่งส่วนตกแต่ง })
 */
export async function docChrome(imgs, tick = async () => {}) {
  const out = new Map();
  const byShape = new Map();
  imgs.forEach((im, i) => {
    const key = `${im.w}x${im.h}`;
    if (!byShape.has(key)) byShape.set(key, []);
    byShape.get(key).push(i);
  });
  for (const idx of byShape.values()) {
    if (idx.length < 3) continue;
    const group = idx.map((i) => imgs[i]);
    const { w: W, h: H } = group[0];
    const med = { w: W, h: H, data: new Uint8ClampedArray(W * H * 4) };
    const where = new Uint8Array(W * H);
    for (const [a, b] of [[0, Math.trunc(H * 0.3)], [Math.trunc(H * 0.8), H]]) {
      for (let y0 = a; y0 < b; y0 += 32) {
        const y1 = Math.min(b, y0 + 32);
        medianTemplate(group, y0, y1, med.data);
        const m = med.data;
        for (let i = y0 * W; i < y1 * W; i++) {
          const p = i * 4;
          let agree = 0;
          for (const im of group) {
            const d = im.data;
            if (Math.max(Math.abs(d[p] - m[p]), Math.abs(d[p + 1] - m[p + 1]), Math.abs(d[p + 2] - m[p + 2])) <= DIFF_T) agree++;
          }
          if (agree / group.length >= 0.5) where[i] = 1;
        }
        await tick();
      }
    }
    for (const i of idx) out.set(i, { med, where });
  }
  return out;
}

// ------------------------------------------------------------------ per page
/**
 * หน้าที่มีแม่แบบ
 * @param {{img, spans, hidden, imageRects}} pg  hidden = span ล่องหน (ลายมือที่ iPad แปลงเป็นตัวอักษร)
 * @param cropHb0  ขอบล่างแถบหัวข้อสำหรับ "ตัดภาพ" เมื่อ hb0 ของแม่แบบเชื่อไม่ได้ (null = ใช้แบบเดิม)
 *                 hb0 ยังใช้หาหัวข้อเหมือนเดิม
 * @returns {{title, hb, bb, note}}
 */
export function analyseTemplatePage(pg, template, hb0, cropHb0 = null, chrome = null) {
  const { img, spans: sp } = pg;
  const H = img.h, W = img.w;
  const diff = diffMask(img, template, DIFF_T);

  // --- หัวข้อ: ตัวอักษรในแถบหัวข้อ + บรรทัดต่อเนื่องที่สี/ขนาด/ตัวหนาเดียวกัน
  const head = sp.filter((s) => s.bbox[1] < hb0 - 4 && !isPageNumber(s, H));
  let titleSpans = [...head];
  let hb = hb0;
  let subtitle = "";
  let subBottom = null;
  if (head.length) {
    const ref = head.reduce((a, b) => (b.size > a.size ? b : a));
    titleSpans = head.filter((s) => s.size >= ref.size * 0.7);
    for (const s of titleSpans) hb = Math.max(hb, Math.trunc(s.bbox[3]) + 1);
    const inTitle = new Set(titleSpans);
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of sp) {
        if (inTitle.has(s)) continue;
        if (sameColor(s.color, ref.color) && Math.abs(s.size - ref.size) <= ref.size * 0.08 &&
            s.bold === ref.bold && s.bbox[1] < hb + ref.size * 0.6) {
          titleSpans.push(s); inTitle.add(s);
          hb = Math.max(hb, Math.trunc(s.bbox[3]) + 1);
          changed = true;
        }
      }
    }
    // หัวข้อย่อยสั้น ๆ ตัวหนาใต้แถบ (เช่น "Pharmacokinetics") → ตัดออกและต่อท้ายชื่อหัวข้อ
    const below = sp.filter((s) => !inTitle.has(s) && !isPageNumber(s, H) && s.bbox[1] >= hb - 4)
      .sort((a, b) => a.bbox[1] - b.bbox[1]);
    if (below.length) {
      const y0 = below[0].bbox[1];
      const line = below.filter((s) => Math.abs(s.bbox[1] - y0) < 6);
      const rest = below.filter((s) => s.bbox[1] >= y0 + 6);
      const text = line.map((t) => t.text).join(" ").trim();
      const nxt = rest[0];
      const l0 = line[0];
      const continues = !!nxt && nxt.bold && Math.abs(nxt.size - l0.size) < 1.5 &&
        nxt.bbox[1] - l0.bbox[3] < l0.size * 0.6;
      const xs = [...line].sort((a, b) => a.bbox[0] - b.bbox[0]);
      const oneCluster = xs.every((b, i) => i === 0 || b.bbox[0] - xs[i - 1].bbox[2] < xs[i - 1].size * 1.5);
      const lineBottom = Math.max(...line.map((t) => t.bbox[3]));
      if (oneCluster && line.every((t) => t.bold) && text.length <= 40 &&
          text.split(/\s+/).filter(Boolean).length <= 3 && !continues &&
          l0.size >= ref.size * 0.8 && y0 < hb + ref.size * 1.5 &&
          rest.length && rest[0].bbox[1] > lineBottom + 4) {
        subtitle = text.replace(/:+$/, "");
        hb = Math.trunc(lineBottom) + 2;
        subBottom = hb;
      }
    }
  }
  // แถบหัวข้อที่ยืดยาวลงมาในบางหน้า: ภาพกว้างเกือบเต็มหน้า ที่เริ่มในแถบหัวข้อ
  const topImgs = (pg.imageRects || []).filter((r) => r[1] < hb0 && r[3] < H * 0.3 && r[3] > hb);
  if (topImgs.length) {
    const x0 = Math.min(...topImgs.map((r) => r[0])), x1 = Math.max(...topImgs.map((r) => r[2]));
    if (x1 - x0 > W * 0.9) hb = Math.trunc(Math.max(...topImgs.map((r) => r[3]))) + 1;
  }

  // --- ขอบบนของภาพที่ตัด
  let cropHb = hb;
  if (cropHb0 != null) {
    // แม่แบบเชื่อไม่ได้: ใช้แถบหัวข้อจริง + ตัวหัวข้อ (ไม่ตัดเนื้อหาบรรทัดแรกทิ้ง)
    cropHb = Math.max(cropHb0, ...titleSpans.map((s) => Math.trunc(s.bbox[3]) + 1), ...(subBottom ? [subBottom] : []));
    const wide = (pg.imageRects || []).filter((r) => r[1] < cropHb0 && r[3] < H * 0.3 && r[3] > cropHb);
    if (wide.length && Math.max(...wide.map((r) => r[2])) - Math.min(...wide.map((r) => r[0])) > W * 0.9)
      cropHb = Math.trunc(Math.max(...wide.map((r) => r[3]))) + 1;
    // หน้านี้ไม่มีแถบหัวข้อ (เช่น รูปเต็มหน้า) → ไม่ตัดด้านบน
    if (!head.length && cropHb > 0) {
      const top = clean(diff.subarray(0, Math.min(cropHb, H) * W), W, Math.min(cropHb, H));
      let c = 0;
      for (let i = 0; i < top.length; i++) c += top[i];
      if (c / top.length > 0.15) cropHb = 0;
    }
  }

  let title = joinTitle(titleSpans);
  if (!titleSpans.length) title = biggestText(sp, H); // แถบหัวข้อว่าง → ใช้ตัวอักษรใหญ่สุด
  if (subtitle) title = title ? `${title} › ${subtitle}` : subtitle;

  // --- ลบเลขหน้า
  for (const s of sp) {
    if (!isPageNumber(s, H)) continue;
    const [x0, y0, x1, y1] = s.bbox.map(pyRound);
    clearRect(diff, W, H, x0 - 2, y0 - 2, x1 + 2, y1 + 2);
  }

  // --- ลายมือข้างหัวข้อ (ไม่เอาเข้าภาพ แต่แจ้งเตือน)
  const hdiff = diff.slice(0, hb * W);
  if (hb0 < hb) hdiff.fill(0, hb0 * W);
  for (const s of titleSpans) {
    const [x0, y0, x1, y1] = s.bbox.map(pyRound);
    clearRect(hdiff, W, hb, x0 - 5, y0 - 5, x1 + 5, y1 + 5);
  }
  // นับเฉพาะพิกเซล "สีหมึก" ที่ไม่มีในแถบหัวข้อของแม่แบบเลย (เช่น ปากกาแดงบนแถบสีฟ้า)
  const q = (r, g, b) => (r >> 5) * 64 + (g >> 5) * 8 + (b >> 5);
  const palette = new Uint8Array(512);
  const td = template.data, d = img.data;
  for (let i = 0; i < hb * W; i++) palette[q(td[i * 4], td[i * 4 + 1], td[i * 4 + 2])] = 1;
  for (const s of titleSpans) palette[q(...s.color)] = 1;
  const hclean = clean(hdiff, W, hb);
  let notePx = 0;
  for (let i = 0; i < hb * W; i++) {
    if (!hclean[i]) continue;
    const r = d[i * 4], g = d[i * 4 + 1], b = d[i * 4 + 2];
    if (Math.max(r, g, b) - Math.min(r, g, b) > 60 && !palette[q(r, g, b)]) notePx++;
  }
  const hidden = (pg.hidden || []).filter((t) => t.bbox[3] <= hb + 4);
  const note = hidden.length > 0 || notePx > 60;

  const body = clean(dropChrome(diff, img, chrome), W, H);
  body.fill(0, 0, Math.min(cropHb, H) * W);
  return { title, hb: cropHb, bb: bbox(keepCentral(body, W, H, cropHb), W, H), note };
}

/** หน้าที่ไม่มีแม่แบบ (หน้าปก, ตารางเต็มหน้า ฯลฯ) */
export function analysePlainPage(pg, chrome = null) {
  const { img, spans: sp } = pg;
  const { w: W, h: H, data } = img;
  const hists = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  const add = (x, y) => { const p = (y * W + x) * 4; hists[0][data[p]]++; hists[1][data[p + 1]]++; hists[2][data[p + 2]]++; };
  for (let x = 0; x < W; x++) { add(x, 0); add(x, H - 1); }
  for (let y = 0; y < H; y++) { add(0, y); add(W - 1, y); }
  const bg = channelMedian(hists, 2 * W + 2 * H);
  const diff = diffMask(img, bg, DIFF_T);
  for (const s of sp) {
    if (!isPageNumber(s, H)) continue;
    const [x0, y0, x1, y1] = s.bbox.map(pyRound);
    clearRect(diff, W, H, x0 - 2, y0 - 2, x1 + 2, y1 + 2);
  }
  const body = clean(dropChrome(diff, img, chrome), W, H);
  return { title: biggestText(sp, H), hb: 0, bb: bbox(keepCentral(body, W, H, 0), W, H), note: false };
}

export function biggestText(sp, H) {
  const cand = sp.filter((s) => !isPageNumber(s, H));
  if (!cand.length) return "";
  const big = Math.max(...cand.map((s) => s.size));
  const tops = cand.filter((s) => s.size >= big * 0.9).sort((a, b) => a.bbox[1] - b.bbox[1]);
  const y0 = tops[0].bbox[1];
  const t = joinTitle(tops.filter((s) => s.bbox[1] < y0 + big * 2.6));
  if (Array.from(t).length <= 90) return t;
  const cut = Array.from(t).slice(0, 87).join("");
  const i = cut.lastIndexOf(" ");
  return (i >= 0 ? cut.slice(0, i) : cut) + "…";
}

const THAI_END = /[฀-๿]$/, THAI_START = /^[฀-๿]/;

/** ต่อข้อความของ span ตามบรรทัด (บนลงล่าง ซ้ายไปขวา) */
export function joinTitle(ss) {
  if (!ss.length) return "";
  const key = (s) => pyRound(s.bbox[1] / 8);
  const sorted = [...ss].sort((a, b) => key(a) - key(b) || a.bbox[0] - b.bbox[0]);
  const lines = [];
  let cur = [], last = null;
  for (const s of sorted) {
    const y = key(s);
    if (last !== null && y !== last) { lines.push(cur); cur = []; }
    cur.push(s);
    last = y;
  }
  lines.push(cur);
  const text = lines.map((line) => {
    let out = "";
    line.forEach((s, i) => {
      const prev = line[i - 1];
      const thai = THAI_END.test(out) && THAI_START.test(s.text);
      if (prev && !thai && !/\s$/.test(out) && !/^\s/.test(s.text) && s.bbox[0] - prev.bbox[2] > prev.size * 0.25) out += " ";
      out += s.text;
    });
    return out.replace(/\s+/g, " ").trim();
  });
  return text.join(" ").replace(/\s+/g, " ").trim();
}

// ------------------------------------------------------------------ whole document
/**
 * @param {{img, spans, hidden, imageRects, widthPt, heightPt}[]} pages
 * @param {(done:number,total:number)=>void} [onProgress]
 * @returns {Promise<{page, title, kind, note, clip:[number,number,number,number]}[]>}
 */
export async function analyseDocument(pages, onProgress = () => {}) {
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const imgs = pages.map((p) => p.img);
  const groups = groupPages(imgs);
  const tmplOf = new Map();
  for (const g of groups) {
    if (g.length < 3) continue;
    await tick();
    const gi = g.map((i) => imgs[i]);
    const t = medianTemplate(gi);
    const { hb } = headerBottomOf(t);
    // hb ชนเพดาน 30% = หาไม่ได้จริง (พื้นสไลด์หลายสี) → ใช้แถบหัวข้อแบบสำรองตอนตัดภาพ
    const cropHb0 = hb >= Math.trunc(t.h * 0.3) ? staticHeaderBottom(gi, t) : null;
    for (const i of g) tmplOf.set(i, { t, hb, cropHb0 });
  }
  const chromeOf = await docChrome(imgs, tick);
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    const pg = pages[i];
    const { w: W, h: H } = pg.img;
    let res, kind;
    const tm = tmplOf.get(i);
    const chrome = chromeOf.get(i) || null;
    if (tm && tm.hb > 0) { res = analyseTemplatePage(pg, tm.t, tm.hb, tm.cropHb0, chrome); kind = "slide"; }
    else { res = analysePlainPage(pg, chrome); kind = "plain"; }
    let { title, hb, bb, note } = res;
    if (!bb) { bb = [0, hb, W, H]; kind = "empty"; }
    const [x0, y0, x1, y1] = padBox(bb, hb, W, H, decoMask(pg.img, chrome));
    const sx = pg.widthPt / W, sy = pg.heightPt / H;
    out.push({ page: i + 1, title, kind, note, clip: [x0 * sx, y0 * sy, x1 * sx, y1 * sy] });
    onProgress(i + 1, pages.length);
    if (i % 4 === 3) await tick();
  }
  return out;
}

/** จัดกลุ่มหน้าติดกันที่หัวข้อเดียวกัน */
export function groupByTitle(results) {
  const groups = [];
  for (const p of results) {
    const last = groups[groups.length - 1];
    if (last && last.title === p.title) last.pages.push(p);
    else groups.push({ title: p.title, pages: [p] });
  }
  return groups;
}

/** เนื้อหาไฟล์ หัวข้อ.md */
export function titlesMarkdown(source, results) {
  let s = `# หัวข้อสไลด์: ${source}\n\n`;
  for (const g of groupByTitle(results)) {
    const n = g.pages.map((p) => p.page);
    const rng = n.length === 1 ? `${n[0]}` : `${n[0]}–${n[n.length - 1]}`;
    const note = g.pages.some((p) => p.note) ? " (✎ มีลายมือข้างหัวข้อ)" : "";
    s += `- หน้า ${rng}: **${g.title || "(ไม่พบหัวข้อ)"}**${note}\n`;
  }
  return s;
}
