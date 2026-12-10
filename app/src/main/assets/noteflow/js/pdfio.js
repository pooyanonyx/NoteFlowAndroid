// PDF input/output: pdf.js for viewing, pdf-lib for writing the annotated PDF.
// Annotated PDFs embed the original PDF + the editable annotations (same attachment names as the
// Windows app), so a PDF saved here reopens editable in both apps.
import * as M from "./model.js";
import * as NATIVE from "./pdfnative.js";
import { renderPage, preloadImages, renderBoardRegion, contentBounds, boardTheme, textRuns, noteRuns, widthOf } from "./render.js";
import { addTextLayers } from "./pdftextlayer.js";

let pdfjs = null;
export async function initPdfjs() {
  if (!pdfjs) {
    pdfjs = await import("../lib/pdf.min.mjs");
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("../lib/pdf.worker.min.mjs", import.meta.url).href;
  }
  return pdfjs;
}
const LIB = (p) => new URL("../lib/" + p, import.meta.url).href;

async function openRaw(bytes) {
  const lib = await initPdfjs();
  const task = lib.getDocument({ data: bytes.slice(), cMapUrl: LIB("cmaps/"), cMapPacked: true,
    standardFontDataUrl: LIB("standard_fonts/"), isEvalSupported: false,
    // WebAssembly decoders: JPEG 2000 (JPX), JBIG2 and ICC colour profiles. Without wasmUrl pdf.js cannot decode these
    // image types and silently leaves them out of the page.
    wasmUrl: LIB("wasm/"), iccUrl: LIB("iccs/") });
  try { return await task.promise; } catch (e) {
    if (e && e.name === "PasswordException") throw new Error("Password-protected PDFs are not supported.");
    throw new Error("Could not open this file as a PDF.");
  }
}

/** Open PDF bytes. If the file was saved by NoteFlow, the embedded original + editable annotations are used.
 *  detectEmbedded=false is used for workspaces (they carry the annotations themselves). */
export async function loadDocument(bytes, { detectEmbedded = true } = {}) {
  let source = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let doc = await openRaw(source), pages = null;
  if (doc.numPages < 1) { await doc.destroy(); throw new Error("This file is not a usable PDF document."); }
  if (detectEmbedded) {
    try {
      const att = await doc.getAttachments();
      let a = att && att[M.EMBED_SRC], j = att && att[M.EMBED_JSON];
      if (!(a && j)) for (const [s, js] of M.LEGACY_EMBED) if (att && att[s] && att[js]) { a = att[s]; j = att[js]; break; }        // (annotated PDFs saved before the rename)
      if (a && j) {
        const src2 = new Uint8Array(a.content);
        const doc2 = await openRaw(src2);
        const parsed = M.parsePdfAnnotations(j.content, doc2.numPages);
        if (parsed) { await doc.destroy(); doc = doc2; source = src2; pages = parsed; } else await doc2.destroy();
      }
    } catch { pages = null; }
  }
  return { doc, source, pages };
}

const sizeCache = new WeakMap();
export async function pageSize(doc, i) {
  let m = sizeCache.get(doc);
  if (!m) sizeCache.set(doc, (m = new Map()));
  if (!m.has(i)) { const p = await doc.getPage(i + 1); const v = p.getViewport({ scale: 1 }); m.set(i, [v.width, v.height]); }
  return m.get(i);
}

/** Render page i at 'scale' into a new canvas. Returns {canvas, cancel}. */
export function renderRaster(doc, i, scale) {
  let task = null, cancelled = false;
  const promise = (async () => {
    const page = await doc.getPage(i + 1);
    const vp = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
    if (cancelled) return null;
    task = page.render({ canvasContext: canvas.getContext("2d"), viewport: vp, canvas });
    try { await task.promise; } catch (e) { if (cancelled || (e && e.name === "RenderingCancelledException")) return null; throw e; }
    return canvas;
  })();
  return { promise, cancel() { cancelled = true; try { task && task.cancel(); } catch { /* ignore */ } } };
}

/** Let pdf.js drop the parsed data of a page that is no longer on screen (saves memory on long PDFs). */
export function releasePage(doc, i) {
  doc.getPage(i + 1).then((p) => p.cleanup()).catch(() => {});
}

const wordCache = new WeakMap();
/** Words of page i with boxes in page points (top-left origin), in reading order: [{x0,y0,x1,y1,line}] */
export async function pageWords(doc, i) {
  let m = wordCache.get(doc);
  if (!m) wordCache.set(doc, (m = new Map()));
  if (m.has(i)) return m.get(i);
  const lib = await initPdfjs();
  const page = await doc.getPage(i + 1), vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const words = []; let line = 0, lastBase = null;
  for (const it of tc.items) {
    if (!it.str || !it.str.trim() || !it.transform) continue;
    const t = lib.Util.transform(vp.transform, it.transform);
    const fh = Math.hypot(t[2], t[3]) || 1, x = t[4], base = t[5], width = it.width * vp.scale;
    if (lastBase !== null && Math.abs(base - lastBase) > fh * 0.5) line++;
    lastBase = base;
    const len = it.str.length;
    for (const m2 of it.str.matchAll(/\S+/g)) {
      words.push({ x0: x + width * (m2.index / len), x1: x + width * ((m2.index + m2[0].length) / len),
        y0: base - fh * 0.95, y1: base + fh * 0.25, line });
    }
  }
  m.set(i, words);
  return words;
}

const pngBytes = async (canvas) => new Uint8Array(await (await new Promise((r) => canvas.toBlob(r, "image/png"))).arrayBuffer());
function pickScale(w, h, want = 3) {
  let s = want;
  while (w * s * h * s > 16e6 && s > 1) s -= 0.25;
  return s;
}

/** Add one real PDF annotation (Ink or Highlight, with an appearance stream) to a page. */
function addNativeAnnotation(out, pg, spec) {
  const { PDFName, PDFString } = globalThis.PDFLib, ctx = out.context;
  const gs = spec.kind === "Highlight" ? { Type: "ExtGState", BM: "Multiply", CA: spec.alpha, ca: spec.alpha } : { Type: "ExtGState", CA: spec.alpha, ca: spec.alpha };
  const ap = ctx.register(ctx.stream(NATIVE.appearanceStream(spec), { Type: "XObject", Subtype: "Form", BBox: spec.rect, Resources: ctx.obj({ ExtGState: { GS: ctx.obj(gs) } }) }));
  const dict = { Type: "Annot", Subtype: spec.kind, Rect: spec.rect, C: spec.color, CA: spec.alpha, F: 4, T: PDFString.of("NoteFlow"), Contents: PDFString.of(""), AP: { N: ap } };
  if (spec.kind === "Highlight") dict.QuadPoints = spec.quad; else { dict.InkList = [spec.ink]; dict.BS = { W: spec.width }; }
  pg.node.addAnnot(ctx.register(ctx.obj(dict)));
}

/** Write a copy of the PDF: pen / marker strokes and text highlights as real PDF annotations (on pages that are not rotated), everything else drawn on top as an image,
 *  plus the embedded editable data. */
export async function exportAnnotatedPdf(source, pagesItems, onProgress = () => {}) {
  const { PDFDocument, degrees } = globalThis.PDFLib;
  const out = await PDFDocument.load(source, { updateMetadata: false });
  const pages = out.getPages();
  if (pages.length !== pagesItems.length) throw new Error("Annotation data does not match the PDF page count.");
  const todo = pagesItems.map((it, i) => (it.length ? i : -1)).filter((i) => i >= 0);
  let done = 0;
  for (const i of todo) {
    const pg = pages[i], rot = ((pg.getRotation().angle % 360) + 360) % 360, box = pg.getCropBox();
    const { native, raster: items } = NATIVE.splitNative(pagesItems[i], { rotated: rot !== 0 });
    for (const d of native) addNativeAnnotation(out, pg, NATIVE.annotationSpec(d, box));
    if (!items.length) { onProgress(++done / todo.length); continue; }                  // (everything on this page is a real annotation: no picture needed)
    const cw = box.width, ch = box.height, dw = rot % 180 ? ch : cw, dh = rot % 180 ? cw : ch;   // displayed size
    await preloadImages(items);
    const canvas = document.createElement("canvas");
    renderPage(canvas, dw, dh, items, { scale: pickScale(dw, dh) });
    const img = await out.embedPng(await pngBytes(canvas));
    canvas.width = canvas.height = 1;
    const place = { 0: { x: box.x, y: box.y, width: cw, height: ch },
      90: { x: box.x + cw, y: box.y, width: dw, height: dh, rotate: degrees(90) },
      180: { x: box.x + cw, y: box.y + ch, width: cw, height: ch, rotate: degrees(180) },
      270: { x: box.x, y: box.y + ch, width: dw, height: dh, rotate: degrees(270) } }[rot];
    pg.drawImage(img, place);
    onProgress(++done / todo.length);
    await new Promise((r) => setTimeout(r));                // let the UI breathe on phones
  }
  const enc = new TextEncoder();
  await out.attach(source, M.EMBED_SRC, { mimeType: "application/pdf", description: "Original PDF (NoteFlow)" });
  await out.attach(enc.encode(M.pdfAnnotationsToJson(pagesItems)), M.EMBED_JSON,
    { mimeType: "application/json", description: "Editable annotations (NoteFlow)" });
  return out.save();
}

/** Export notebook pages as an A4 PDF (pages drawn as images with the paper). */
/** One PDF page with the used area of a board (content + margin). printFriendly: white paper and dark ink even for a blackboard. */
export async function exportBoardPdf(page, { printFriendly = false } = {}) {
  const { PDFDocument } = globalThis.PDFLib;
  await preloadImages(page.items);
  const b = contentBounds(page.items) || [0, 0, 595, 420], m = 40;
  const x = Math.max(0, Math.floor(b[0] - m)), y = Math.max(0, Math.floor(b[1] - m));
  const w = Math.max(300, Math.min(M.BOARD_W - x, Math.ceil(b[2] + m) - x)), h = Math.max(200, Math.min(M.BOARD_H - y, Math.ceil(b[3] + m) - y));
  const paper = printFriendly ? "white" : page.paper;
  const canvas = document.createElement("canvas");
  renderBoardRegion(canvas, page.items, { x, y, w, h, paper, grid: !!page.grid, theme: boardTheme(paper), scale: pickScale(w, h) });
  const out = await PDFDocument.create(), img = await out.embedPng(await pngBytes(canvas));
  canvas.width = canvas.height = 1;
  out.addPage([w, h]).drawImage(img, { x: 0, y: 0, width: w, height: h });
  return out.save();
}
export async function exportNotebookPdf(pages, onProgress = () => {}) {
  const { PDFDocument } = globalThis.PDFLib;
  const out = await PDFDocument.create(), layers = [];
  let n = 0;
  for (const p of pages) {
    await preloadImages(p.items);
    const canvas = document.createElement("canvas");
    renderPage(canvas, M.PAGE_W, M.PAGE_H, p.items, { paper: p, scale: pickScale(M.PAGE_W, M.PAGE_H) });      // (the whole page: paper type + its spacing / margin / direction settings)
    const img = await out.embedPng(await pngBytes(canvas));
    canvas.width = canvas.height = 1;
    const pg = out.addPage([M.PAGE_W, M.PAGE_H]);
    pg.drawImage(img, { x: 0, y: 0, width: M.PAGE_W, height: M.PAGE_H });
    layers.push({ runs: pageTextRuns(p.items), h: M.PAGE_H });
    onProgress(++n / pages.length);
    await new Promise((r) => setTimeout(r));
  }
  addTextLayers(out, layers, (run, str) => widthOf(run.font, str));        // the page's text as real (invisible) PDF text over the picture
  return out.save();
}
/** The text of a page's items in reading order (top to bottom, then left to right; the lines of one text box stay together). */
export function pageTextRuns(items) {
  const boxes = [];
  for (const d of items) {
    if (d.t !== "text" && d.t !== "note") continue;
    if (M.itemAlpha(d) <= 0 || !String(d.text ?? "").trim()) continue;
    let runs; try { runs = d.t === "note" ? noteRuns(d) : textRuns(d); } catch (e) { console.error(e); continue; }
    if (runs.length) boxes.push({ y: d.y, x: d.x, runs });
  }
  boxes.sort((a, b) => a.y - b.y || a.x - b.x);
  return boxes.flatMap((b) => b.runs);
}
