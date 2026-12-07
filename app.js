import { openPdf, readPage, renderCrop } from "./pdfsource.js";
import { analyseDocument, groupByTitle, titlesMarkdown, safeName } from "./analyze.js";
import { makeZip } from "./zip.js";

const $ = (id) => document.getElementById(id);
const els = {
  file: $("file"), dpi: $("dpi"), drop: $("drop"), empty: $("empty"), work: $("work"),
  fname: $("fname"), stage: $("stage"), barFill: $("barFill"), hint: $("hint"),
  results: $("results"), actions: $("actions"), btnShare: $("btnShare"), btnZip: $("btnZip"),
  viewer: $("viewer"), viewerImg: $("viewerImg"), viewerCap: $("viewerCap"),
};

/** สถานะของไฟล์ที่กำลังทำ */
let job = null; // { id, name, base, doc, results: [{page,title,kind,note,clip, blob,bytes,url,img}], groups }
let jobSeq = 0;

const enc = new TextEncoder();
const canvas = document.createElement("canvas");
const pad3 = (n) => String(n).padStart(3, "0");
const imageName = (r) => `${pad3(r.page)} - ${safeName(r.title)}.png`;

function setStage(text, frac) {
  els.stage.textContent = text;
  if (frac != null) els.barFill.style.width = `${Math.round(frac * 100)}%`;
}

function resetResults() {
  if (job) for (const r of job.results || []) if (r.url) URL.revokeObjectURL(r.url);
  els.results.textContent = "";
  els.hint.hidden = true;
  els.actions.hidden = true;
  els.work.querySelector(".status").className = "status";
}

// ------------------------------------------------------------------ process a PDF
async function processFile(file) {
  if (!file) return;
  if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") {
    alert("ไฟล์นี้ไม่ใช่ PDF — Export สไลด์เป็น PDF ก่อนนะ");
    return;
  }
  resetResults();
  const id = ++jobSeq;
  const base = file.name.replace(/\.pdf$/i, "");
  job = { id, name: file.name, base, doc: null, results: [] };
  els.empty.hidden = true;
  els.work.hidden = false;
  els.fname.textContent = file.name;
  setStage("กำลังเปิดไฟล์…", 0);
  const alive = () => job && job.id === id;

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const doc = await openPdf(bytes);
    if (!alive()) return doc.destroy();
    job.doc = doc;
    const n = doc.numPages;

    const pages = [];
    for (let i = 1; i <= n; i++) {
      pages.push(await readPage(doc, i, canvas));
      if (!alive()) return;
      setStage(`กำลังอ่านหน้า ${i} / ${n}`, (i / n) * 0.45);
    }
    setStage("กำลังหาหัวข้อและกรอบเนื้อหา…", 0.47);
    const results = await analyseDocument(pages, (d) => setStage(`กำลังหาหัวข้อและกรอบเนื้อหา… ${d} / ${n}`, 0.47 + (d / n) * 0.08));
    pages.length = 0; // คืนหน่วยความจำของภาพ 72 dpi
    if (!alive()) return;
    job.results = results;
    job.groups = groupByTitle(results);
    buildResults();
    await renderAll();
  } catch (err) {
    console.error(err);
    if (!alive()) return;
    els.work.querySelector(".status").className = "status error";
    setStage(`เปิดไฟล์ไม่สำเร็จ: ${err?.message || err}`, 0);
  }
}

async function renderAll() {
  const { id, doc, results } = job;
  const dpi = Number(els.dpi.value);
  const alive = () => job && job.id === id && job.dpi === dpi;
  job.dpi = dpi;
  els.actions.hidden = true;
  els.work.querySelector(".status").className = "status";
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    setStage(`กำลังตัดภาพหน้า ${i + 1} / ${results.length}`, 0.55 + (i / results.length) * 0.45);
    const { blob } = await renderCrop(doc, r.page, r.clip, dpi, canvas);
    if (!alive()) return;
    if (r.url) URL.revokeObjectURL(r.url);
    r.blob = blob;
    r.bytes = new Uint8Array(await blob.arrayBuffer());
    r.url = URL.createObjectURL(blob);
    showImage(r);
  }
  const notes = results.filter((r) => r.note).length;
  setStage(`· ${results.length} หน้า · ${job.groups.length} หัวข้อ` + (notes ? ` · ✎ มีลายมือข้างหัวข้อ ${notes} หน้า` : ""), 1);
  els.work.querySelector(".status").className = "status done";
  els.hint.hidden = false;
  els.actions.hidden = false;
}

// ------------------------------------------------------------------ results UI
function buildResults() {
  els.results.textContent = "";
  for (const g of job.groups) {
    const sec = document.createElement("section");
    sec.className = "group";
    const h2 = document.createElement("h2");
    const t = document.createElement("span");
    t.className = "t";
    t.contentEditable = "true";
    t.spellcheck = false;
    t.textContent = g.title || "(ไม่พบหัวข้อ)";
    t.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); t.blur(); } });
    const apply = () => {
      const v = t.textContent.replace(/\s+/g, " ").trim();
      g.title = v === "(ไม่พบหัวข้อ)" ? "" : v;
      for (const p of g.pages) p.title = g.title;
    };
    t.addEventListener("input", apply);
    t.addEventListener("blur", () => { apply(); t.textContent = g.title || "(ไม่พบหัวข้อ)"; });
    const nums = g.pages.map((p) => p.page);
    const rng = document.createElement("small");
    rng.textContent = nums.length === 1 ? `หน้า ${nums[0]}` : `หน้า ${nums[0]}–${nums[nums.length - 1]}`;
    h2.append(t, rng);
    if (g.pages.some((p) => p.note)) {
      const note = document.createElement("span");
      note.className = "note";
      note.textContent = "✎ มีลายมือข้างหัวข้อ";
      h2.append(note);
    }
    const grid = document.createElement("div");
    grid.className = "grid";
    for (const p of g.pages) {
      const fig = document.createElement("figure");
      const ph = document.createElement("div");
      ph.className = "ph";
      const cap = document.createElement("figcaption");
      cap.textContent = `หน้า ${p.page}` + (p.note ? " · ✎ มีลายมือข้างหัวข้อ" : "");
      fig.append(ph, cap);
      p.fig = fig;
      grid.append(fig);
    }
    sec.append(h2, grid);
    els.results.append(sec);
  }
}

function showImage(r) {
  let img = r.fig.querySelector("img");
  if (!img) {
    img = document.createElement("img");
    img.alt = `หน้า ${r.page}`;
    img.addEventListener("click", () => openViewer(r));
    r.fig.querySelector(".ph")?.replaceWith(img);
  }
  img.src = r.url;
}

function openViewer(r) {
  els.viewerImg.src = r.url;
  els.viewerCap.textContent = `หน้า ${r.page} · ${r.title || "(ไม่พบหัวข้อ)"} — แตะเพื่อปิด`;
  els.viewer.hidden = false;
}
els.viewer.addEventListener("click", () => { els.viewer.hidden = true; });

// ------------------------------------------------------------------ save / share
function imageFiles() {
  return job.results.filter((r) => r.blob).map((r) => new File([r.blob], imageName(r), { type: "image/png" }));
}

function zipFile() {
  const entries = job.results.filter((r) => r.bytes).map((r) => ({ name: "ภาพ/" + imageName(r), data: r.bytes }));
  entries.push({ name: "หัวข้อ.md", data: enc.encode(titlesMarkdown(job.name, job.results)) });
  return new File([makeZip(entries)], `${safeName(job.base, 80)} - ภาพสไลด์.zip`, { type: "application/zip" });
}

async function shareOrDownload(files, fallbackFile) {
  // ต้องเรียก share ทันทีในตอนที่แตะปุ่ม (iPad ไม่ยอมถ้ารอนานเกินไป)
  if (navigator.canShare && navigator.canShare({ files })) {
    try {
      await navigator.share({ files });
      return;
    } catch (e) {
      if (e?.name === "AbortError") return;
      console.warn("share failed, falling back to download", e);
    }
  }
  const f = fallbackFile || files[0];
  const a = document.createElement("a");
  a.href = URL.createObjectURL(f);
  a.download = f.name;
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60_000);
}

els.btnShare.addEventListener("click", () => {
  if (!job) return;
  document.activeElement?.blur?.();
  const files = imageFiles();
  shareOrDownload(files, zipFile());
});
els.btnZip.addEventListener("click", () => {
  if (!job) return;
  document.activeElement?.blur?.();
  const z = zipFile();
  shareOrDownload([z], z);
});

// ------------------------------------------------------------------ inputs
els.file.addEventListener("change", () => {
  const f = els.file.files?.[0];
  els.file.value = "";
  processFile(f);
});
els.dpi.addEventListener("change", () => {
  if (job?.results?.length && job.doc) renderAll();
});
for (const target of [document.body]) {
  target.addEventListener("dragover", (e) => {
    if ([...(e.dataTransfer?.types || [])].includes("Files")) { e.preventDefault(); els.drop.classList.add("over"); }
  });
  target.addEventListener("dragleave", () => els.drop.classList.remove("over"));
  target.addEventListener("drop", (e) => {
    const f = [...(e.dataTransfer?.files || [])].find((x) => /\.pdf$/i.test(x.name) || x.type === "application/pdf");
    if (!f) return;
    e.preventDefault();
    els.drop.classList.remove("over");
    processFile(f);
  });
}

// ------------------------------------------------------------------ offline
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  navigator.serviceWorker.register("sw.js").catch((e) => console.warn("service worker:", e));
}
