// Serves the bundled web engine the way NoteFlowPathHandler.kt does on the phone, so the bridge can be tested in a real Chromium:
//   - the same MIME map and the same two rewrites of index.html are READ FROM THE KOTLIN SOURCE (they cannot drift apart),
//   - /__nf/bridge.js comes from assets/android/bridge.js.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const WEB = path.join(ROOT, "app/src/main/assets/noteflow");
export const ANDROID = path.join(ROOT, "app/src/main/assets/android");
const KT = fs.readFileSync(path.join(ROOT, "app/src/main/java/app/noteflow/android/NoteFlowPathHandler.kt"), "utf8");

export const START_CALL = /const val START_CALL = "((?:[^"\\]|\\.)*)"/.exec(KT)[1];
export const START_CALL_HOOKED = /const val START_CALL_HOOKED = "((?:[^"\\]|\\.)*)"/.exec(KT)[1];

/** The extension -> MIME table of mimeOf() in the Kotlin file. */
export function kotlinMimeTable() {
  const body = /fun mimeOf\(path: String\): String = when[^{]*\{([\s\S]*?)\n        \}/.exec(KT)[1];
  const table = {};
  for (const m of body.matchAll(/^\s*((?:"[^"]+"\s*,?\s*)+)->\s*"([^"]+)"/gm)) for (const e of m[1].matchAll(/"([^"]+)"/g)) table[e[1]] = m[2];
  table.__default = /else ->\s*"([^"]+)"/.exec(body)[1];
  return table;
}

export async function startServer() {
  const mime = kotlinMimeTable();
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, "") || "index.html";
    if (p.includes("..")) { res.writeHead(403).end(); return; }
    const send = (code, type, body) => { res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); res.end(body); };
    const type = (f) => mime[f.split(".").pop().toLowerCase()] || mime.__default;
    try {
      if (p === "__nf/bridge.js") return send(200, "text/javascript", fs.readFileSync(path.join(ANDROID, "bridge.js")));
      if (p === "index.html") {
        let html = fs.readFileSync(path.join(WEB, "index.html"), "utf8");
        html = html.replace("<head>", '<head>\n<script src="/__nf/bridge.js"></script>').split(START_CALL).join(START_CALL_HOOKED);
        return send(200, "text/html", html);
      }
      const f = path.join(WEB, p);
      if (!f.startsWith(WEB) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return send(404, "text/plain", "Not Found");
      return send(200, type(f), fs.readFileSync(f));
    } catch (e) { return send(500, "text/plain", String(e)); }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, mime, close: () => new Promise((r) => server.close(r)) };
}
