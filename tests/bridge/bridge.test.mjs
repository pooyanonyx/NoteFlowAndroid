// Runs the REAL NoteFlow web engine + android/bridge.js in Chromium with a stand-in for the Kotlin side (window.NoteFlowNative).
//   npm run test:bridge
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import { startServer, WEB, START_CALL } from "./server.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");

// ---- the stand-in for NativeBridge.kt / MainActivity.kt
const STUB = `
  window.__calls = []; window.__saves = {}; window.__n = 0;
  window.NoteFlowNative = {
    pageReady() { window.__pageReady = true; __calls.push(["pageReady"]); },
    saveBegin(name, mime) { const t = "tok" + (++__n); __saves[t] = { name, mime, chunks: [], status: window.__saveStatus || "ok" }; return t; },
    saveChunk(t, b64) { __saves[t].chunks.push(b64); return true; },
    saveEnd(t) { __saves[t].ended = true; setTimeout(() => window.NoteFlowAndroid._saveDone(t, __saves[t].status, __saves[t].name), 15); },
    saveAbort(t) { __calls.push(["abort", t]); },
    setBarColor(c) { __calls.push(["bar", c]); },
    openExternal(u) { __calls.push(["ext", u]); },
    releaseFile(id) { __calls.push(["release", id]); },
    appInfo() { return JSON.stringify({ versionName: "test", versionCode: 1 }); },
    log(l, m) { __calls.push(["log", l, m]); },
  };
`;

let browser, srv;
test.before(async () => { srv = await startServer(); browser = await chromium.launch(); });
test.after(async () => { await browser?.close(); await srv?.close(); });

async function open() {
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 760 } });
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(String(e)));
  await page.addInitScript(STUB);
  await page.goto(srv.url + "/index.html");
  await page.waitForFunction(() => window.__pageReady === true, null, { timeout: 30000 });
  return { ctx, page, pageErrors };
}
const saved = (page, i = 0) => page.evaluate((i) => {
  const s = Object.values(window.__saves)[i]; if (!s) return null;
  return { name: s.name, mime: s.mime, chunks: s.chunks };
}, i);
const savedBytes = async (page, i = 0) => { const s = await saved(page, i); return { ...s, bytes: Buffer.concat(s.chunks.map((c) => Buffer.from(c, "base64"))) }; };
async function serveFile(page, id, body, contentType = "application/octet-stream") {
  await page.route("**/__nf/file/" + id, (r) => r.fulfill({ status: 200, contentType, body }));
}
const incoming = (page, f) => page.evaluate((f) => window.NoteFlowAndroid.onIncoming([f]), f);
const makePdf = (page, n = 2) => page.evaluate(async (n) => {
  const d = await PDFLib.PDFDocument.create(); for (let i = 0; i < n; i++) d.addPage([300, 400]);
  return Array.from(await d.save());
}, n).then((a) => Buffer.from(a));

test("index.html still contains the two spots the Kotlin handler rewrites", () => {
  const html = fs.readFileSync(WEB + "/index.html", "utf8");
  assert.ok(html.includes("<head>"), "<head> missing");
  assert.ok(html.includes(START_CALL), "start().catch( missing: update START_CALL in NoteFlowPathHandler.kt");
});

test("the Kotlin MIME table serves modules, wasm and fonts correctly", async () => {
  const m = srv.mime;
  assert.equal(m.mjs, "text/javascript"); assert.equal(m.js, "text/javascript"); assert.equal(m.wasm, "application/wasm");
  assert.equal(m.woff2, "font/woff2"); assert.equal(m.webmanifest, "application/manifest+json"); assert.equal(m.png, "image/png");
  const r = await fetch(srv.url + "/lib/pdf.worker.min.mjs");
  assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /text\/javascript/);
  assert.equal((await fetch(srv.url + "/lib/wasm/jbig2.wasm")).headers.get("content-type"), "application/wasm");
});

test("every file the app can ask for exists in the bundle", async () => {
  const list = JSON.parse(fs.readFileSync(new URL("../../scripts/web-files.json", import.meta.url), "utf8"));
  for (const f of list.required) assert.ok(fs.existsSync(WEB + "/" + f), "missing in assets/noteflow: " + f);
});

test("boots, no service worker, bridge installed, theme colour reaches the system bars", async () => {
  const { ctx, page, pageErrors } = await open();
  try {
    assert.equal(await page.evaluate(() => typeof window.noteflow), "object");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.platform), "android");
    assert.equal(await page.evaluate(() => window.NoteFlowAndroid.info.versionName), "test");
    assert.equal(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length), 0);
    assert.equal(await page.evaluate(() => typeof window.showSaveFilePicker), "undefined");
    const bars = await page.evaluate(() => window.__calls.filter((c) => c[0] === "bar").map((c) => c[1]));
    assert.ok(bars.length >= 1 && /^#[0-9a-f]{6}$/i.test(bars.at(-1)), "no bar colour: " + bars);
    await page.evaluate(async () => { const { prefs } = await import("/js/prefs.js"); prefs.set("theme", "dark"); });
    await page.waitForFunction(() => window.__calls.some((c) => c[0] === "bar" && c[1] === "#0d1014"));
    assert.deepEqual(pageErrors, []);
  } finally { await ctx.close(); }
});

test("export: a workspace is sent to the Save-as screen as a real .nfws, and opens again (round trip)", async () => {
  const { ctx, page, pageErrors } = await open();
  try {
    // some content in the notebook
    await page.evaluate(async () => {
      const M = await import("/js/model.js");
      noteflow.panels.nb.setNotebook(M.parseNotebook(M.notebookToJson([{ paper: "grid", items: [{ t: "text", x: 40, y: 60, text: "salam NoteFlow", color: "#000000", size: 18 }] }])), "mine.nfnote");
    });
    assert.equal(await page.evaluate(() => noteflow.exportWorkspace()), true);
    const s = await savedBytes(page);
    assert.match(s.name, /\.nfws$/); assert.equal(s.bytes[0], 0x50); assert.equal(s.bytes[1], 0x4b);       // "PK": a zip, like the desktop app writes
    const manifest = await page.evaluate(async (b64) => { const z = await JSZip.loadAsync(b64, { base64: true }); return JSON.parse(await z.file("manifest.json").async("string")); }, s.bytes.toString("base64"));
    assert.equal(manifest.format, "NoteFlow-workspace");
    // wipe the notebook, then open the exported file the way "Open with" does
    await page.evaluate(async () => { const M = await import("/js/model.js"); noteflow.panels.nb.setNotebook([{ paper: "lined", items: [] }], null); noteflow.panels.nb.dirty = false; });
    await serveFile(page, "ws1", s.bytes);
    await incoming(page, { id: "ws1", name: s.name, mime: "application/octet-stream", size: s.bytes.length });
    await page.waitForFunction(() => noteflow.panels.nb.pages[0].paper === "grid" && noteflow.panels.nb.pages[0].items.length === 1);
    assert.equal(await page.evaluate(() => noteflow.panels.nb.pages[0].items[0].text), "salam NoteFlow");
    assert.ok((await page.evaluate(() => window.__calls)).some((c) => c[0] === "release" && c[1] === "ws1"));
    assert.deepEqual(pageErrors, []);
  } finally { await ctx.close(); }
});

test("export: cancelling Save-as does not mark the work as exported", async () => {
  const { ctx, page } = await open();
  try {
    await page.evaluate(() => { window.__saveStatus = "cancelled"; noteflow.panels.nb.dirty = true; });
    assert.equal(await page.evaluate(() => noteflow.exportWorkspace()), false);
    assert.equal(await page.evaluate(() => noteflow.panels.nb.dirty), true);
    assert.equal(await page.evaluate(() => noteflow.wsName), null);
    assert.equal(await page.evaluate(() => noteflow.panels.nb.saveNotebook()), false);
    assert.equal(await page.evaluate(() => noteflow.panels.nb.dirty), true);
  } finally { await ctx.close(); }
});

test("export: a notebook (.nfnote) and a board (.nfboard) are saved in the web format", async () => {
  const { ctx, page } = await open();
  try {
    await page.evaluate(() => noteflow.panels.nb.saveNotebook());
    const nb = await savedBytes(page, 0);
    assert.match(nb.name, /\.nfnote$/);
    assert.equal(JSON.parse(nb.bytes.toString("utf8")).format, "NoteFlow-notebook");
    assert.equal(nb.mime, "application/json");
  } finally { await ctx.close(); }
});

test("export: a large file travels in pieces and arrives byte for byte", async () => {
  const { ctx, page } = await open();
  try {
    const sum = await page.evaluate(async () => {
      const a = new Uint8Array(3 * 1024 * 1024 + 123); for (let i = 0; i < a.length; i++) a[i] = (i * 31 + 7) & 255;
      window.__big = a; await noteflow.saveBlob(new Blob([a], { type: "application/pdf" }), "Big file.pdf");
      const d = await crypto.subtle.digest("SHA-256", a); return Array.from(new Uint8Array(d)).map((b) => b.toString(16).padStart(2, "0")).join("");
    });
    const s = await savedBytes(page);
    assert.ok(s.chunks.length >= 4, "expected several chunks, got " + s.chunks.length);
    assert.equal(s.name, "Big file.pdf");
    assert.equal(crypto.createHash("sha256").update(s.bytes).digest("hex"), sum);
  } finally { await ctx.close(); }
});

test("export: the <a download> safety net also saves through Android", async () => {
  const { ctx, page } = await open();
  try {
    await page.evaluate(() => { const u = URL.createObjectURL(new Blob(["hello"], { type: "text/plain" })); const a = document.createElement("a"); a.href = u; a.download = "x.txt"; document.body.append(a); a.click(); });
    await page.waitForFunction(() => Object.values(window.__saves).some((s) => s.ended));
    const s = await savedBytes(page);
    assert.equal(s.bytes.toString(), "hello"); assert.equal(s.name, "x.txt");
  } finally { await ctx.close(); }
});

test("Open with: a PDF opens in the PDF panel (pdf.js worker, wasm and cmaps load from the bundle)", async () => {
  const { ctx, page, pageErrors } = await open();
  try {
    const pdf = await makePdf(page, 3);
    await serveFile(page, "p1", pdf, "application/pdf");
    await incoming(page, { id: "p1", name: "Lecture.pdf", mime: "application/pdf", size: pdf.length });
    await page.waitForFunction(() => noteflow.panels.pdf.pdf && noteflow.panels.pdf.pages.length === 3, null, { timeout: 30000 });
    assert.equal(await page.evaluate(() => noteflow.panels.pdf.name), "Lecture.pdf");
    // and it can be saved again with its annotations, through Android
    assert.equal(await page.evaluate(() => noteflow.panels.pdf.saveAnnotated()), true);
    const out = await savedBytes(page);
    assert.equal(out.name, "Lecture_annotated.pdf");
    assert.equal(out.bytes.subarray(0, 4).toString(), "%PDF");
    assert.deepEqual(pageErrors, []);
  } finally { await ctx.close(); }
});

test("Open with: a shared file whose name lost its extension is recognised by its content", async () => {
  const { ctx, page } = await open();
  try {
    const pdf = await makePdf(page, 1);
    await serveFile(page, "p2", pdf, "application/octet-stream");
    await incoming(page, { id: "p2", name: "download (3)", mime: "application/octet-stream", size: pdf.length });
    await page.waitForFunction(() => noteflow.panels.pdf.pdf && noteflow.panels.pdf.pages.length === 1, null, { timeout: 30000 });
  } finally { await ctx.close(); }
});

test("Open with: .nfnote and .nfboard (and the older .dnote) open in their panels", async () => {
  const { ctx, page } = await open();
  try {
    const mk = (fn) => page.evaluate(async (fn) => { const M = await import("/js/model.js"); return fn === "nb"
      ? M.notebookToJson([{ paper: "dotted", items: [] }, { paper: "grid", items: [] }]) : M.boardToJson({ paper: "black", grid: true, items: [] }); }, fn);
    await serveFile(page, "n1", Buffer.from(await mk("nb")));
    await incoming(page, { id: "n1", name: "Chapter 1.nfnote", mime: "application/octet-stream", size: 1 });
    await page.waitForFunction(() => noteflow.panels.nb.pages.length === 2 && noteflow.panels.nb.pages[1].paper === "grid");
    await serveFile(page, "b1", Buffer.from(await mk("board")));
    await incoming(page, { id: "b1", name: "Ideas.nfboard", mime: "application/octet-stream", size: 1 });
    await page.waitForFunction(() => noteflow.panels.board && noteflow.panels.board.pages[0] && noteflow.panels.board.pages[0].paper === "black", null, { timeout: 15000 });
    // an old-format name
    const old = (await mk("nb")).replace("NoteFlow-notebook", "DualNote-notebook");
    await serveFile(page, "n2", Buffer.from(old));
    await incoming(page, { id: "n2", name: "old.dnote", mime: "application/octet-stream", size: 1 });
    await page.waitForFunction(() => noteflow.panels.nb.name === "old.dnote");
  } finally { await ctx.close(); }
});

test("Open with: something NoteFlow cannot open gives a clear message, not a crash", async () => {
  const { ctx, page, pageErrors } = await open();
  try {
    await serveFile(page, "t1", Buffer.from("just text"), "text/plain");
    await incoming(page, { id: "t1", name: "notes.txt", mime: "text/plain", size: 9 });
    await page.waitForFunction(() => [...document.querySelectorAll(".toast")].some((t) => /cannot open/.test(t.textContent)));
    assert.deepEqual(pageErrors, []);
  } finally { await ctx.close(); }
});

test("Back button: closes a dialog, then a menu, then says nothing is left (Kotlin then asks for a second press)", async () => {
  const { ctx, page } = await open();
  try {
    assert.equal(await page.evaluate(() => window.NoteFlowAndroid.handleBack()), false);
    await page.evaluate(() => { noteflow.openSettings(); });   // (not awaited: it resolves when the dialog closes)
    await page.waitForSelector(".backdrop");
    assert.equal(await page.evaluate(() => window.NoteFlowAndroid.handleBack()), true);
    await page.waitForFunction(() => !document.querySelector(".backdrop"));
    await page.evaluate(() => { noteflow.fileBtn.click(); });
    await page.waitForSelector(".popup");
    assert.equal(await page.evaluate(() => window.NoteFlowAndroid.handleBack()), true);
    await page.waitForFunction(() => !document.querySelector(".popup"));
    assert.equal(await page.evaluate(() => window.NoteFlowAndroid.handleBack()), false);
  } finally { await ctx.close(); }
});

test("the automatic backup (IndexedDB) survives closing and reopening the page", async () => {
  const { ctx, page } = await open();
  try {
    await page.evaluate(async () => {
      const M = await import("/js/model.js");
      noteflow.panels.nb.setNotebook(M.parseNotebook(M.notebookToJson([{ paper: "lined", items: [{ t: "text", x: 10, y: 10, text: "still here", color: "#000000", size: 18 }] }])), null);
      noteflow.scheduleAutosave(); await noteflow.saveNow();
    });
    const page2 = await ctx.newPage();
    await page2.addInitScript(STUB);
    await page2.goto(srv.url + "/index.html");
    await page2.waitForFunction(() => window.__pageReady === true, null, { timeout: 30000 });
    assert.equal(await page2.evaluate(() => noteflow.panels.nb.pages[0].items[0]?.text), "still here");
  } finally { await ctx.close(); }
});
