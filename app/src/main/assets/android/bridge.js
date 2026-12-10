/* NoteFlow for Android - bridge between the unmodified NoteFlow web engine and the Kotlin shell.
 *
 * Injected into index.html by NoteFlowPathHandler.kt (and by tests/bridge/server.mjs in the CI) BEFORE any
 * app script runs. The web files themselves are never edited, so a newer web build can be dropped in
 * (scripts/sync-web.sh) and the file formats stay exactly those of the web and desktop versions.
 *
 * What it does
 *   - Export: every file NoteFlow wants to download (workspace .nfws, notebook .nfnote, board .nfboard,
 *     PDFs) is sent in pieces to Kotlin, which opens Android's "Save as" screen.
 *   - Open with / Share: files other apps hand over are opened exactly like a file dropped on the window.
 *   - Back button: closes dialogs / menus / search / editing first (window.NoteFlowAndroid.handleBack()).
 *   - Status bar and navigation bar follow the app theme.
 *   - Turns off what makes no sense inside the app (service worker: files are local; File System Access API).
 * In a normal browser (no window.NoteFlowNative) this file does nothing.
 */
(function () {
  "use strict";
  var N = window.NoteFlowNative;
  if (!N) return;

  var root = document.documentElement;
  root.setAttribute("data-platform", "android");

  // ------------------------------------------------------------------------------ things to switch off
  // All files are inside the app: no service worker (it would also need a network origin that does not exist here).
  try {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.getRegistrations().then(function (rs) { rs.forEach(function (r) { r.unregister(); }); }).catch(function () {});
      Object.defineProperty(navigator.serviceWorker, "register", { value: function () { return Promise.resolve(undefined); }, configurable: true });
    }
  } catch (e) { /* ignore */ }
  // Exports go through Android's Save-as screen, never through the browser file pickers (they do not exist in WebView, but a future WebView might add them).
  ["showSaveFilePicker", "showOpenFilePicker", "showDirectoryPicker"].forEach(function (k) {
    try { Object.defineProperty(window, k, { value: undefined, configurable: true, writable: true }); } catch (e) { /* ignore */ }
  });

  // ------------------------------------------------------------------------------ errors -> logcat
  window.addEventListener("error", function (e) { try { N.log("error", String(e.message) + " @ " + e.filename + ":" + e.lineno); } catch (x) { /* ignore */ } });
  window.addEventListener("unhandledrejection", function (e) { try { N.log("error", "unhandled rejection: " + String(e.reason && (e.reason.stack || e.reason.message) || e.reason)); } catch (x) { /* ignore */ } });

  // ------------------------------------------------------------------------------ system bar colour = theme colour
  function pushBar() {
    var m = document.querySelector('meta[name="theme-color"]'), c = m && m.getAttribute("content");
    if (c) { try { N.setBarColor(c); } catch (e) { /* ignore */ } }
  }
  new MutationObserver(pushBar).observe(root, { subtree: true, attributes: true, attributeFilter: ["content"] });
  document.addEventListener("DOMContentLoaded", pushBar);

  // ------------------------------------------------------------------------------ when is the app really up?
  // index.html is rewritten by the Kotlin handler so that window.__nfStarted() is called when start() has finished
  // (last session restored). If that hook is ever missing, 8 s after the app object appears it is assumed ready.
  var startedResolve, started = new Promise(function (r) { startedResolve = r; });
  window.__nfStarted = function () { startedResolve(); };

  function waitForApp() {
    return new Promise(function (res) {
      var t0 = Date.now();
      (function poll() {
        if (window.noteflow) return res(window.noteflow);
        if (Date.now() - t0 > 30000) return res(null);
        setTimeout(poll, 40);
      })();
    });
  }

  function toast(msg, ms) {
    return import("/js/ui.js").then(function (m) { m.toast(msg, ms); }).catch(function () { /* no toast */ });
  }

  // ------------------------------------------------------------------------------ export (save as)
  var pendingSaves = new Map(), lastSave = { cancelled: false };

  function b64(part) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { var s = String(fr.result); res(s.slice(s.indexOf(",") + 1)); };
      fr.onerror = function () { rej(fr.error || new Error("could not read the file")); };
      fr.readAsDataURL(part);
    });
  }

  /** Sends the blob to Kotlin in 768 KB pieces and waits for the Save-as screen's answer. */
  async function nativeSave(blob, filename) {
    var name = String(filename || "NoteFlow-file");
    var token = N.saveBegin(name, blob.type || "application/octet-stream");
    var answer = new Promise(function (resolve) { pendingSaves.set(token, resolve); });
    try {
      var CH = 768 * 1024;
      for (var off = 0; off < blob.size; off += CH) {
        if (!N.saveChunk(token, await b64(blob.slice(off, off + CH)))) throw new Error("The app could not store the file temporarily (is the device out of space?).");
      }
      N.saveEnd(token);
    } catch (e) {
      pendingSaves.delete(token);
      try { N.saveAbort(token); } catch (x) { /* ignore */ }
      throw e;
    }
    var r = await answer;
    if (r.status === "ok") { toast("Saved “" + r.name + "”", 3000); return true; }
    if (r.status === "cancelled") { lastSave.cancelled = true; toast("Save cancelled", 1600); return false; }
    throw new Error("Android could not write the file.");
  }

  // ------------------------------------------------------------------------------ Open with / Share
  var EXT_OK = /\.(nfws|dnws|nfnote|dnote|nfboard|dnboard|pdf)$/i;

  async function sniff(file) {
    var head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
    var s = String.fromCharCode.apply(null, Array.prototype.slice.call(head));
    if (s.slice(0, 4) === "%PDF") return ".pdf";
    if (head[0] === 0x50 && head[1] === 0x4b) return ".nfws";          // a zip: a workspace
    return null;
  }

  async function toDroppable(f, blob) {
    var name = f.name || "file", type = f.mime && f.mime !== "application/octet-stream" ? f.mime : (blob.type || "");
    var file = new File([blob], name, { type: type, lastModified: Date.now() });
    if (EXT_OK.test(name) || /^image\//.test(type) || type === "application/pdf") return file;
    var ext = await sniff(file);                                      // a name without a usable extension (some apps rename shared files)
    if (ext) return new File([blob], name.replace(/\.[^.\/]*$/, "") + ext, { type: ext === ".pdf" ? "application/pdf" : type, lastModified: Date.now() });
    return null;
  }

  async function onIncoming(list) {
    var app = await ready;
    if (!app) return;
    for (var i = 0; i < (list || []).length; i++) {
      var f = list[i];
      try {
        var res = await fetch("/__nf/file/" + encodeURIComponent(f.id), { cache: "no-store" });
        if (!res.ok) throw new Error("HTTP " + res.status);
        var file = await toDroppable(f, await res.blob());
        if (!file) { toast("NoteFlow cannot open “" + f.name + "”. It opens PDFs, pictures and NoteFlow files (.nfws .nfnote .nfboard).", 5000); continue; }
        var dt = new DataTransfer();
        dt.items.add(file);
        // exactly what dropping the file on the window does (type detection, "replace?" questions, choosing the panel)
        await app.onDrop(new DragEvent("drop", { dataTransfer: dt, clientX: -1, clientY: -1, bubbles: true, cancelable: true }));
      } catch (e) {
        toast("Could not open “" + f.name + "”: " + (e && e.message || e), 5000);
      } finally {
        try { N.releaseFile(f.id); } catch (x) { /* ignore */ }
      }
    }
  }

  // ------------------------------------------------------------------------------ Back button
  function escape() {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
  }
  /** true = the page used the Back press (closed something); false = nothing to close, Kotlin decides. */
  function handleBack() {
    var app = window.noteflow;
    if (!app) return false;
    try {
      if (document.querySelector(".backdrop")) { escape(); return true; }              // a dialog
      if (document.querySelector(".popup")) { escape(); return true; }                 // a menu / colour popup
      if (app.snip && app.snip.active) { app.snip.cancel(); return true; }
      if (app.links && app.links.picking) { app.links.cancel(); return true; }
      if (app.search && app.search.open) { app.search.close(); return true; }
      if (app.sources && app.sources.open) { app.sources.setOpen(false); return true; }
      var editing = Object.values(app.panels || {}).filter(function (p) { return p && p.editing; })[0];
      if (editing) { editing.finishEdit(); return true; }
      var p = app.active;
      if (p && typeof p.hasSelection === "function" && p.hasSelection()) { p.deselect(); return true; }
    } catch (e) { /* fall through */ }
    return false;
  }

  // ------------------------------------------------------------------------------ plug into the app object
  function install(app) {
    // every download of the web app goes to the Save-as screen
    app.saveBlob = function (blob, filename) { return nativeSave(blob, filename); };

    // A cancelled Save-as must not count as "exported" (the web app marks things clean after saveBlob returns).
    var origExport = app.exportWorkspace.bind(app);
    app.exportWorkspace = async function () {
      var ws = app.wsName, flags = Object.keys(app.panels).map(function (k) { return [app.panels[k], app.panels[k].dirty]; });
      lastSave.cancelled = false;
      var r = await origExport();
      if (lastSave.cancelled) {
        app.wsName = ws;
        flags.forEach(function (x) { x[0].dirty = x[1]; try { x[0].ui(); } catch (e) { /* ignore */ } });
        return false;
      }
      return r;
    };
    var proto = Object.getPrototypeOf(app.panels[Object.keys(app.panels)[0]]);
    ["saveBoard", "saveNotebook", "saveAnnotated"].forEach(function (m) {
      var orig = proto[m];
      if (typeof orig !== "function") return;
      proto[m] = async function () {
        var was = this.dirty;
        lastSave.cancelled = false;
        var r = await orig.apply(this, arguments);
        if (lastSave.cancelled) { this.dirty = was; try { this.ui(); } catch (e) { /* ignore */ } return false; }
        return r;
      };
    });

    // Safety net: any other <a download href="blob:..."> click is saved the same way.
    document.addEventListener("click", function (e) {
      var a = e.target && e.target.closest && e.target.closest("a[download]");
      if (!a || !/^blob:/.test(a.href)) return;
      e.preventDefault(); e.stopPropagation();
      fetch(a.href).then(function (r) { return r.blob(); }).then(function (b) { return nativeSave(b, a.getAttribute("download") || "NoteFlow-file"); }).catch(function (err) { toast("Could not save: " + (err && err.message || err), 5000); });
    }, true);
  }

  var ready = (async function () {
    var app = await waitForApp();
    if (!app) return null;
    await Promise.race([started, new Promise(function (r) { setTimeout(r, 8000); })]);
    install(app);
    try { N.pageReady(); } catch (e) { /* ignore */ }
    return app;
  })();

  var info = {};
  try { info = JSON.parse(N.appInfo()); } catch (e) { /* ignore */ }

  window.NoteFlowAndroid = {
    info: info,
    onIncoming: onIncoming,
    handleBack: handleBack,
    ready: function () { return ready; },
    _saveDone: function (token, status, name) {
      var r = pendingSaves.get(token);
      if (r) { pendingSaves.delete(token); r({ status: status, name: name }); }
    },
  };
})();
