// NoteFlow data model (pure JavaScript, no DOM) - a port of model.py so that files made
// by the Windows app and by this app are interchangeable.
//
// Every drawing is a small JSON object ("item") in page coordinates (PDF points):
//   pen / mark   {t, pts:[[x,y],...], color:"#rrggbb", w}
//   line / arrow {t, x1,y1,x2,y2, color, w}        rect / ellipse: same fields (+ optional fill: "#rrggbb" = filled interior)
//   shape {t, kind, x1,y1,x2,y2, color, w, fill?}   other closed shapes inside a box: triangle, diamond, pentagon, hexagon, star
//   hl           {t:"hl", x1,y1,x2,y2, color}      (text highlight box)
//   image        {t:"image", x1,y1,x2,y2, data: base64 PNG}
//   note         {t:"note", x,y,w,h, text, color (paper), size}
//   text         {t:"text", x,y, text, color, size}   optional: w (box width), dir/align, ruled (true = line pitch and baselines follow the
//                                                    ruling of lined paper; false = free text placed on lined paper; absent = free / old item),
//                                                    rp (line pitch of the paper it is ruled on, when not 24), runs / lists (rich text: pieces with their own bold / italic / underline / size / colour, see richtext.js),
//                                                    fl / cont / ns (the box is one piece of text that continues on the next page, see flow.js)
// Any item may also carry alpha (0..255) and bright (-100..100), and id (the item's stable name, made when something links to it; nodes always have one).
// Items are never modified in place: an edit creates a new object (cheap undo snapshots).

import * as RT from "./richtext.js";
import { PAPERS, RULE_TOP, RULE_PITCH, RULE_BOTTOM, sanitizePaperProps } from "./paper.js";
export const PAGE_W = 595.0, PAGE_H = 842.0;             // notebook page = A4 in points
// Papers (blank, lined, grid, dotted, weekly planner, Cornell notes), their settings and geometry live in paper.js.
// Lined paper: rule k is at y = RULE_TOP + k * pitch (24 pt unless the page says otherwise). Text written "on the lines"
// (text item with ruled: true) is laid out on this same lattice, see render.js.
export { PAPERS, RULE_TOP, RULE_PITCH, RULE_BOTTOM };
export const NOTE_W = 190.0, NOTE_H = 140.0, NOTE_HEADER = 16.0;
// File-format identifiers: files are written with the NoteFlow names. Files written before the product was renamed carry the old "DualNote-..." names; they are still
// read everywhere (LEGACY_*), so no existing notebook, board, workspace or annotated PDF stops opening.
export const NOTEBOOK_FORMAT = "NoteFlow-notebook";
export const PDF_ANNOT_FORMAT = "NoteFlow-pdf-annotations";
export const EMBED_SRC = "noteflow_source.pdf";
export const EMBED_JSON = "noteflow_annotations.json";
export const LEGACY_EMBED = [["dualnote_source.pdf", "dualnote_annotations.json"]];
export const LEGACY_FORMAT = { notebook: "DualNote-notebook", board: "DualNote-board", pdfAnnotations: "DualNote-pdf-annotations", workspace: "DualNote-workspace" };
/** Does a file's format field name this kind of file (under its current or its legacy name)? */
export const formatIs = (value, current, legacy) => value === current || value === legacy;
export const LEGACY_ALPHA = { mark: 110, hl: 100 };
export const MIN_SIZE = 4.0;
export const TEXT_DIRS = ["ltr", "rtl"];                    // explicit text direction of a text / note item
export const TEXT_ALIGNS = ["left", "center", "right"];     // explicit alignment (separate from direction)
export const TEXT_BOX_W = 300.0;                              // default width of a new text box
export const TEXT_BOX_MIN_W = 64.0;                           // room a new text box needs at the edge it grows towards: about one or two words (at least 3.5 letter sizes); tapped closer to the edge than this, the start moves back only by what is missing, and the text wraps at the edge

// ------------------------------------------------------------------ shapes
// Every shape is dragged out as a box (x1,y1)-(x2,y2). line / arrow / rect / ellipse keep their own item types (old files);
// the other closed shapes are t:"shape" with a kind, drawn as a polygon scaled into the box.
const normPoly = (pts) => {
  const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]), x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  return pts.map(([x, y]) => [(x - x0) / (x1 - x0), (y - y0) / (y1 - y0)]);
};
const regularPoly = (n, rot) => normPoly(Array.from({ length: n }, (_, i) => [Math.cos(rot + 2 * Math.PI * i / n), Math.sin(rot + 2 * Math.PI * i / n)]));
const starPoly = (n, ratio) => normPoly(Array.from({ length: 2 * n }, (_, i) => { const r = i % 2 ? ratio : 1, a = -Math.PI / 2 + Math.PI * i / n; return [r * Math.cos(a), r * Math.sin(a)]; }));
export const SHAPE_POLYS = {
  triangle: [[0.5, 0], [1, 1], [0, 1]], diamond: [[0.5, 0], [1, 0.5], [0.5, 1], [0, 0.5]],
  pentagon: regularPoly(5, -Math.PI / 2), hexagon: regularPoly(6, 0), star: starPoly(5, 0.382),
};
export const SHAPE_KINDS = [
  { id: "line", label: "Line", t: "line", closed: false }, { id: "arrow", label: "Arrow", t: "arrow", closed: false },
  { id: "rect", label: "Rectangle", t: "rect", closed: true }, { id: "ellipse", label: "Ellipse", t: "ellipse", closed: true },
  { id: "triangle", label: "Triangle", t: "shape", closed: true }, { id: "diamond", label: "Diamond", t: "shape", closed: true },
  { id: "pentagon", label: "Pentagon", t: "shape", closed: true }, { id: "hexagon", label: "Hexagon", t: "shape", closed: true },
  { id: "star", label: "Star", t: "shape", closed: true },
];
export const shapeKindInfo = (id) => SHAPE_KINDS.find((k) => k.id === id) || SHAPE_KINDS[2];
export const isClosedShape = (d) => d.t === "rect" || d.t === "ellipse" || d.t === "shape" || d.t === "node";   // can have a filled interior
// ------------------------------------------------------------------ board + mind map
// A Board is ONE big page of ordinary items (pen, text, shapes, images ...) plus mind-map items:
//   node {t:"node", id, kind: round|ellipse|rect, x1,y1,x2,y2, text, color, w, size, fill?, dir?, align?}
//   conn {t:"conn", from: mindId, to: mindId, style: curve|line|elbow, arrow: bool, color, w, label?}
// A connector stores the mind ids of its two ends, not coordinates: its path follows them when they move. An END is any item: a node, or any other item (image, text box, shape, drawing...)
// that carries a mind id `mm`. `mm` is the mind map's OWN name for an item, made when the item is first connected; it is not the item's `id` (Smart Linking, PDF source links and
// Notebook references use `id`, and none of them reads or writes `mm`, nor the other way round). An item with `mm` keeps everything else exactly as it was.
export const BOARD_FORMAT = "NoteFlow-board", BOARD_W = 4000.0, BOARD_H = 3000.0;
export const BOARD_BGS = ["white", "black"];                  // page.paper of a board; page.grid = dotted grid on/off
export const NODE_KINDS = ["round", "ellipse", "rect"], CONN_STYLES = ["curve", "line", "elbow"];
export const NODE_PAD = 10, NODE_MIN_W = 90, NODE_MIN_H = 44, NODE_MAX_W = 260, NODE_GAP_X = 90, NODE_GAP_Y = 24;
/** The item's stable id; made when the first link to it is made. The one place where an item is changed in place: the id adds nothing visible, and the older
 *  versions of the page kept for undo share this very object, so they carry the id too (a link never loses its item by undoing). */
export function ensureId(d) { if (!d.id) d.id = "i" + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4); return d.id; }
export const newId = () => "n" + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);
/** The mind-map name of an item: a node's id, the `mm` of any other item that was connected, else null. */
export const mindId = (d) => (d && d.t === "node" ? d.id || null : d && d.t !== "conn" && typeof d.mm === "string" && d.mm ? d.mm : null);
export const newMindId = () => "m" + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);
export const nodeIndex = (items) => { const m = new Map(); for (const d of items) if (d.t === "node" && d.id) m.set(d.id, d); return m; };
export const hasConns = (items) => items.some((d) => d.t === "conn");
/** Stacking: the order of a page's items is the order they are drawn in (the last is on top). Bring the items at idxs to the front: they move to the end of the list in the order they
 *  had, so a group stays together and keeps its own arrangement. -> { items, idxs (their new places, in the order of the given idxs), map (old index -> new index) } */
export function raiseToFront(items, idxs) {
  const up = new Set(idxs), rest = [], top = [];
  items.forEach((d, i) => (up.has(i) ? top : rest).push(i));
  const order = [...rest, ...top], map = new Array(items.length);
  order.forEach((old, n) => { map[old] = n; });
  return { items: order.map((i) => items[i]), idxs: idxs.map((i) => map[i]), map };
}
/** Drop connectors whose node no longer exists (after a node was deleted / erased). */
export function pruneOrphans(items) {
  if (!hasConns(items)) return items;
  const ids = new Set(); for (const d of items) { const m = mindId(d); if (m) ids.add(m); }
  const keep = items.filter((d) => d.t !== "conn" || (ids.has(d.from) && ids.has(d.to)));
  return keep.length === items.length ? items : keep;
}
const nodeCenter = (n) => [(n.x1 + n.x2) / 2, (n.y1 + n.y2) / 2];
function anchorOn(n, tx, ty) {                                // where the ray from the node's centre towards (tx,ty) leaves the node
  const [cx, cy] = nodeCenter(n), hw = Math.max(1, Math.abs(n.x2 - n.x1) / 2), hh = Math.max(1, Math.abs(n.y2 - n.y1) / 2), dx = tx - cx, dy = ty - cy;
  if (!dx && !dy) return [cx, cy];
  const k = n.kind === "ellipse" ? 1 / Math.hypot(dx / hw, dy / hh) : 1 / Math.max(Math.abs(dx) / hw, Math.abs(dy) / hh);
  return [cx + dx * k, cy + dy * k];
}
/** Path of a connector between its nodes (nodes = nodeIndex(items)). d.toPt = a free end point (while dragging a new link). */
export function connGeometry(d, nodes) {
  const A = nodes.get(d.from), B = d.to ? nodes.get(d.to) : null;
  if (!A || (!B && !d.toPt)) return null;
  const ca = nodeCenter(A), cb = B ? nodeCenter(B) : d.toPt, dx = cb[0] - ca[0], dy = cb[1] - ca[1];
  let pts;
  if (d.style === "line") {
    pts = [anchorOn(A, cb[0], cb[1]), B ? anchorOn(B, ca[0], ca[1]) : cb];
  } else {
    const horiz = Math.abs(dx) >= Math.abs(dy), sg = (horiz ? dx : dy) >= 0 ? 1 : -1;
    const s = horiz ? [sg > 0 ? Math.max(A.x1, A.x2) : Math.min(A.x1, A.x2), ca[1]] : [ca[0], sg > 0 ? Math.max(A.y1, A.y2) : Math.min(A.y1, A.y2)];
    const e = B ? (horiz ? [sg > 0 ? Math.min(B.x1, B.x2) : Math.max(B.x1, B.x2), cb[1]] : [cb[0], sg > 0 ? Math.min(B.y1, B.y2) : Math.max(B.y1, B.y2)]) : cb;
    if (d.style === "elbow") {
      pts = horiz ? [s, [(s[0] + e[0]) / 2, s[1]], [(s[0] + e[0]) / 2, e[1]], e] : [s, [s[0], (s[1] + e[1]) / 2], [e[0], (s[1] + e[1]) / 2], e];
    } else {                                                   // curve: cubic Bezier leaving / entering the nodes straight
      const k = Math.max(40, (horiz ? Math.abs(e[0] - s[0]) : Math.abs(e[1] - s[1])) / 2);
      const c1 = horiz ? [s[0] + sg * k, s[1]] : [s[0], s[1] + sg * k], c2 = horiz ? [e[0] - sg * k, e[1]] : [e[0], e[1] - sg * k];
      pts = [];
      for (let i = 0; i <= 28; i++) {
        const u = i / 28, v = 1 - u, a = v * v * v, b = 3 * v * v * u, c = 3 * v * u * u, f = u * u * u;
        pts.push([a * s[0] + b * c1[0] + c * c2[0] + f * e[0], a * s[1] + b * c1[1] + c * c2[1] + f * e[1]]);
      }
    }
  }
  const n = pts.length, [px, py] = pts[n - 2], [qx, qy] = pts[n - 1];
  let len = 0; const seg = [];
  for (let i = 0; i + 1 < n; i++) { const l = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]); seg.push(l); len += l; }
  let half = len / 2, mid = pts[0];
  for (let i = 0; i < seg.length; i++) { if (half <= seg[i] || i === seg.length - 1) { const f = seg[i] ? Math.min(1, half / seg[i]) : 0; mid = [pts[i][0] + (pts[i + 1][0] - pts[i][0]) * f, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * f]; break; } half -= seg[i]; }
  return { pts, mid, end: [qx, qy], angle: Math.atan2(qy - py, qx - px) };
}
export function connBounds(d, nodes) {
  const g = connGeometry(d, nodes);
  if (!g) return [0, 0, 0, 0];
  const xs = g.pts.map((p) => p[0]), ys = g.pts.map((p) => p[1]);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}
export function boardToJson(page) {
  return JSON.stringify({ format: BOARD_FORMAT, version: 1, size: [BOARD_W, BOARD_H], background: page.paper, grid: !!page.grid, items: [...page.items] });
}
/** -> {paper, grid, items}; throws Error with a readable message for foreign / damaged data. */
export function parseBoard(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error("Not a valid NoteFlow board file."); }
  if (!data || typeof data !== "object" || !formatIs(data.format, BOARD_FORMAT, LEGACY_FORMAT.board)) throw new Error("Not a NoteFlow board file.");
  const items = pruneOrphans((Array.isArray(data.items) ? data.items : []).map(sanitizeItem).filter(Boolean));
  return { paper: BOARD_BGS.includes(data.background) ? data.background : "white", grid: !!data.grid, items };
}
function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
export const LAYOUT_KEYS = ["pdf", "pdf2", "nb", "nb2", "board", "board2"];
export const DEFAULT_LAYOUT = ["pdf", "nb"];
// Workspace type = which panels the workspace is made of, left to right. It is stored in the workspace file (manifest.workspace_type).
export const WORKSPACE_TYPES = { pdf: ["pdf"], notebook: ["nb"], board: ["board"], "pdf+notebook": ["pdf", "nb"], "notebook+pdf": ["nb", "pdf"],
  "pdf+board": ["pdf", "board"], "notebook+board": ["nb", "board"], "pdf+notebook+board": ["pdf", "nb", "board"] };   // anything else is saved as "custom" + the explicit panel list
export const MAX_PANELS = 3;
export const workspaceTypeOf = (order) => Object.keys(WORKSPACE_TYPES).find((t) => WORKSPACE_TYPES[t].join() === order.join()) || null;
export const layoutOfType = (t) => (typeof t === "string" && Object.hasOwn(WORKSPACE_TYPES, t) ? [...WORKSPACE_TYPES[t]] : null);

// Python's round() (half to even) so colours match the Windows app exactly.
export function pyRound(x) {
  const f = Math.floor(x), d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const round2 = (v) => Math.round(v * 100) / 100;

function num(v) {                                         // float(v) that throws on junk
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  throw new TypeError("not a number");
}
function str(v) {                                          // str(d["text"]): the key must exist
  if (v === undefined) throw new TypeError("missing");
  return String(v);
}
function color(v) {
  const s = String(v);
  if (!/^#[0-9a-fA-F]{6}$/.test(s)) throw new TypeError("bad colour");
  return s.toLowerCase();
}

// ---------------------------------------------------------------- colours
export function parseHex(text) {
  let s = String(text ?? "").trim();
  if (s.startsWith("#")) s = s.slice(1);
  if (!s || !/^[0-9a-fA-F]+$/.test(s)) return null;
  if (s.length === 3) s = [...s].map((c) => c + c).join("");
  if (s.length !== 6) return null;
  return [parseInt(s.slice(0, 2), 16), parseInt(s.slice(2, 4), 16), parseInt(s.slice(4, 6), 16)];
}
export function toHex(r, g, b) {
  return "#" + [r, g, b].map((v) => clamp(pyRound(v), 0, 255).toString(16).padStart(2, "0")).join("");
}
export function itemAlpha(d) {
  const a = d.alpha;
  if (a === undefined || a === null) return LEGACY_ALPHA[d.t] ?? 255;
  return clamp(Math.trunc(a), 0, 255);
}
export function itemBright(d) { return clamp(Math.trunc(d.bright || 0), -100, 100); }
export function adjustBrightness(rgb, bright) {
  if (bright > 0) { const f = bright / 100; return rgb.map((c) => pyRound(c + (255 - c) * f)); }
  if (bright < 0) { const f = 1 + bright / 100; return rgb.map((c) => pyRound(c * f)); }
  return rgb.slice();
}
export function effectiveRgba(d) {
  const rgb = parseHex(d.color ?? "#000000") || [0, 0, 0];
  const [r, g, b] = adjustBrightness(rgb, itemBright(d));
  return [r, g, b, itemAlpha(d)];
}
export function cssColor(d) {
  const [r, g, b, a] = effectiveRgba(d);
  return `rgba(${r},${g},${b},${(a / 255).toFixed(4)})`;
}
export function noteTextColor(d) {
  const [r, g, b] = effectiveRgba(d);
  return 0.299 * r + 0.587 * g + 0.114 * b >= 140 ? "#2b2b2b" : "#f5f5f5";
}
export function sanitizeStyle(d, dflt) {
  const out = { ...dflt };
  if (!d || typeof d !== "object" || Array.isArray(d)) return out;
  const rgb = parseHex(d.color ?? "");
  if (rgb) out.color = toHex(...rgb);
  for (const [k, lo, hi] of [["width", 1, 60], ["size", 6, 144], ["alpha", 1, 255], ["bright", -100, 100]]) {
    try { out[k] = clamp(pyRound(num(d[k])), lo, hi); } catch { /* keep default */ }
  }
  return out;
}

// ------------------------------------------------------------- validation
function addExtras(d, out) {
  if (out.t !== "node" && out.t !== "conn" && typeof d.mm === "string" && d.mm) out.mm = d.mm.slice(0, 40);        // mm: the mind-map name of an item that was connected (see mindId)
  if (out.t !== "node" && out.t !== "conn" && typeof d.id === "string" && d.id) out.id = d.id.slice(0, 40);        // id: a stable name for the item, given when something links to it (see ensureId); optional, older files / apps never have it
  for (const [k, lo, hi] of [["alpha", 0, 255], ["bright", -100, 100]]) {
    if (k in d) { try { out[k] = clamp(pyRound(num(d[k])), lo, hi); } catch { /* ignore bad optional value */ } }
  }
  return out;
}
// Optional text format: dir + align (both are written together) and, for "text", a fixed box width w.
// Items without dir keep the old behaviour (direction detected per line), so old files render as before.
function addFmt(d, out) {          // (hoisted: also used by node items)
  if (TEXT_DIRS.includes(d.dir)) {
    out.dir = d.dir;
    out.align = TEXT_ALIGNS.includes(d.align) ? d.align : (d.dir === "rtl" ? "right" : "left");
  }
  if (out.t === "text" && d.w !== undefined) { try { out.w = Math.max(20, Math.min(4000, round2(num(d.w)))); } catch { /* ignore bad optional value */ } }
  if (out.t === "text" && typeof d.ruled === "boolean") out.ruled = d.ruled;
  if (out.t === "text" && d.g === true && out.w !== undefined && out.dir) out.g = true;       // g: an auto-sized box, its width follows its text (see render.js growBox); a box with a hand-set width has no g
  if (out.t === "text") addRich(d, out);
  return out;
}
function addRich(d, out) {          // rich text + page flow fields of a text item (all optional; invalid values are dropped, the plain text is always kept)
  const runs = RT.cleanRuns(d.runs, out.text), lists = RT.cleanLists(d.lists, out.text);
  if (runs) out.runs = runs;
  if (lists) out.lists = lists;
  if (typeof d.rp === "number" && Number.isFinite(d.rp)) out.rp = Math.max(8, Math.min(60, Math.round(d.rp)));
  if (typeof d.fl === "string" && d.fl) out.fl = d.fl.slice(0, 40);
  if (out.fl && d.cont === true) out.cont = true;
  if (out.fl && typeof d.ns === "number" && Number.isFinite(d.ns) && d.ns > 0) out.ns = Math.min(100000, Math.round(d.ns));
}
export function sanitizeItem(d) {
  try {
    if (!d || typeof d !== "object") return null;
    const t = d.t;
    if (t === "pen" || t === "mark") {
      if (!Array.isArray(d.pts)) return null;
      const pts = d.pts.map((p) => (Number.isFinite(+p[2]) && t === "pen" ? [num(p[0]), num(p[1]), Math.round(Math.min(1, Math.max(0.01, +p[2])) * 100) / 100] : [num(p[0]), num(p[1])]));   // (a point may carry the pen pressure as a third value)
      if (!pts.length) return null;
      return addExtras(d, { t, pts, color: color(d.color), w: Math.max(0.1, num(d.w)) });
    }
    if (t === "node") {
      const out = { t, id: String(d.id || newId()).slice(0, 40), kind: NODE_KINDS.includes(d.kind) ? d.kind : "round",
        x1: num(d.x1), y1: num(d.y1), x2: num(d.x2), y2: num(d.y2), text: str(d.text), color: color(d.color),
        w: Math.max(0.1, num(d.w)), size: Math.min(400, Math.max(4, num(d.size))) };
      if (typeof d.fill === "string") { try { out.fill = color(d.fill); } catch { /* ignore bad optional value */ } }
      if (d.g === true) out.g = true;                                                            // g: auto-sized, the box follows its text (a node resized by hand has no g)
      return addFmt(d, addExtras(d, out));
    }
    if (t === "conn") {
      if (typeof d.from !== "string" || typeof d.to !== "string" || !d.from || !d.to) return null;
      const out = { t, from: d.from.slice(0, 40), to: d.to.slice(0, 40), style: CONN_STYLES.includes(d.style) ? d.style : "curve", arrow: d.arrow !== false,
        color: color(d.color), w: Math.max(0.1, num(d.w)) };
      if (typeof d.label === "string" && d.label) out.label = d.label.slice(0, 500);
      return addExtras(d, out);
    }
    if (t === "line" || t === "arrow" || t === "rect" || t === "ellipse" || t === "shape") {
      const out = { t, x1: num(d.x1), y1: num(d.y1), x2: num(d.x2), y2: num(d.y2), color: color(d.color), w: Math.max(0.1, num(d.w)) };
      if (t === "shape") out.kind = SHAPE_POLYS[d.kind] ? d.kind : "triangle";
      if (t !== "line" && t !== "arrow" && typeof d.fill === "string") { try { out.fill = color(d.fill); } catch { /* ignore bad optional value */ } }
      return addExtras(d, out);
    }
    if (t === "hl") {
      return addExtras(d, { t, x1: num(d.x1), y1: num(d.y1), x2: num(d.x2), y2: num(d.y2), color: color(d.color) });
    }
    if (t === "text") {
      return addFmt(d, addExtras(d, { t, x: num(d.x), y: num(d.y), text: str(d.text), color: color(d.color),
        size: Math.min(400, Math.max(4, num(d.size))) }));
    }
    if (t === "image") {
      if (typeof d.data !== "string") return null;
      const head = atob(d.data.slice(0, 12));                  // PNG signature check
      if (!head.startsWith("\x89PNG\r\n\x1a\n")) return null;
      return addExtras(d, { t, x1: num(d.x1), y1: num(d.y1), x2: num(d.x2), y2: num(d.y2), data: d.data });
    }
    if (t === "note") {
      return addFmt(d, addExtras(d, { t, x: num(d.x), y: num(d.y), w: Math.max(40, num(d.w)), h: Math.max(30, num(d.h)),
        text: str(d.text), color: color(d.color), size: Math.min(400, Math.max(4, num(d.size))) }));
    }
  } catch { return null; }
  return null;
}

// ---------------------------------------------------------------- geometry
export function distPointSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
  if (l2 === 0) return Math.hypot(px - x1, py - y1);
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / l2, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}
function box(d) {
  return [Math.min(d.x1, d.x2), Math.min(d.y1, d.y2), Math.max(d.x1, d.x2), Math.max(d.y1, d.y2)];
}
export function hitTest(d, x, y, tol, nodes = null) {
  const t = d.t;
  if (t === "node") { const [x0, y0, x1, y1] = box(d); return x0 - tol <= x && x <= x1 + tol && y0 - tol <= y && y <= y1 + tol; }
  if (t === "conn") {
    const g = nodes && connGeometry(d, nodes);
    if (!g) return false;
    for (let i = 0; i + 1 < g.pts.length; i++) if (distPointSegment(x, y, g.pts[i][0], g.pts[i][1], g.pts[i + 1][0], g.pts[i + 1][1]) <= d.w / 2 + tol) return true;
    return !!d.label && Math.abs(x - g.mid[0]) <= 4 * d.label.length + 10 && Math.abs(y - g.mid[1]) <= 12;
  }
  if (t === "pen" || t === "mark") {
    const r = penHalf(d) + tol, pts = d.pts;
    if (pts.length === 1) return Math.hypot(x - pts[0][0], y - pts[0][1]) <= r;
    for (let i = 0; i + 1 < pts.length; i++) {
      if (distPointSegment(x, y, pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1]) <= r) return true;
    }
    return false;
  }
  if (t === "line" || t === "arrow") return distPointSegment(x, y, d.x1, d.y1, d.x2, d.y2) <= d.w / 2 + tol;
  if (t === "rect") {
    const [x0, y0, x1, y1] = box(d);
    if (d.fill && x0 <= x && x <= x1 && y0 <= y && y <= y1) return true;           // a filled shape is also hit inside
    const dx = Math.max(x0 - x, 0, x - x1), dy = Math.max(y0 - y, 0, y - y1);
    const dist = (dx || dy) ? Math.hypot(dx, dy) : Math.min(x - x0, x1 - x, y - y0, y1 - y);
    return dist <= d.w / 2 + tol;
  }
  if (t === "ellipse") {
    const [x0, y0, x1, y1] = box(d);
    const rx = (x1 - x0) / 2, ry = (y1 - y0) / 2;
    if (rx < 0.5 || ry < 0.5) return distPointSegment(x, y, x0, y0, x1, y1) <= d.w / 2 + tol;
    const v = Math.hypot((x - (x0 + x1) / 2) / rx, (y - (y0 + y1) / 2) / ry);
    if (d.fill && v <= 1) return true;
    return Math.abs(v - 1) * Math.min(rx, ry) <= d.w / 2 + tol;
  }
  if (t === "shape") {
    const pts = shapePoints(d);
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i], b = pts[(i + 1) % pts.length];
      if (distPointSegment(x, y, a[0], a[1], b[0], b[1]) <= d.w / 2 + tol) return true;
    }
    return !!d.fill && pointInPoly(x, y, pts);
  }
  if (t === "hl" || t === "image") {
    const [x0, y0, x1, y1] = box(d);
    return x0 - tol <= x && x <= x1 + tol && y0 - tol <= y && y <= y1 + tol;
  }
  if (t === "note") {
    return d.x - tol <= x && x <= d.x + d.w + tol && d.y - tol <= y && y <= d.y + d.h + tol;
  }
  return false;                                              // text: measured by the renderer
}
// ------------------------------------------------------------------ partial eraser (pen / marker strokes)
/** Part [t0,t1] (0..1) of the segment p0->p1 that lies inside the capsule = all points within r of the segment a->b (null if none). */
export function segCapsuleInterval(p0, p1, a, b, r) {
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], ivs = [];
  const disk = (c) => {
    const fx = p0[0] - c[0], fy = p0[1] - c[1], A = dx * dx + dy * dy, Bq = 2 * (fx * dx + fy * dy), C = fx * fx + fy * fy - r * r;
    if (A < 1e-12) return C <= 0 ? [0, 1] : null;
    const disc = Bq * Bq - 4 * A * C;
    if (disc < 0) return null;
    const s = Math.sqrt(disc);
    return [(-Bq - s) / (2 * A), (-Bq + s) / (2 * A)];
  };
  ivs.push(disk(a));
  const ex = b[0] - a[0], ey = b[1] - a[1], L = Math.hypot(ex, ey);
  if (L > 1e-9) {                                   // swept eraser: the two end disks + the rectangle between them (together: a convex capsule)
    ivs.push(disk(b));
    const ux = ex / L, uy = ey / L, vx = -uy, vy = ux;
    const u0 = (p0[0] - a[0]) * ux + (p0[1] - a[1]) * uy, du = dx * ux + dy * uy, v0 = (p0[0] - a[0]) * vx + (p0[1] - a[1]) * vy, dv = dx * vx + dy * vy;
    let lo = -Infinity, hi = Infinity, ok = true;
    const clip = (q0, dq, qmin, qmax) => {
      if (Math.abs(dq) < 1e-12) { if (q0 < qmin || q0 > qmax) ok = false; return; }
      let t1 = (qmin - q0) / dq, t2 = (qmax - q0) / dq;
      if (t1 > t2) [t1, t2] = [t2, t1];
      lo = Math.max(lo, t1); hi = Math.min(hi, t2);
    };
    clip(u0, du, 0, L); clip(v0, dv, -r, r);
    ivs.push(ok && lo <= hi ? [lo, hi] : null);
  }
  let lo = Infinity, hi = -Infinity;
  for (const iv of ivs) { if (!iv) continue; const l = Math.max(0, iv[0]), h = Math.min(1, iv[1]); if (l <= h) { lo = Math.min(lo, l); hi = Math.max(hi, h); } }
  return lo <= hi ? [lo, hi] : null;
}
const polyLen = (pts) => { let s = 0; for (let i = 0; i + 1 < pts.length; i++) s += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]); return s; };
/**
 * Erase the part of a pen / marker stroke covered by an eraser of radius r moving from point a to point b.
 * Returns null when the stroke is untouched, otherwise the remaining pieces (0, 1 or more strokes with the same colour / width / alpha).
 * The stroke is a line of thickness d.w with round ends, so the cut is made at r + w/2 from the eraser: the visible stroke then
 * ends exactly at the eraser's edge.
 */
/** Pressure of a stroke: the thickness at pressure p is w * (0.3 + 1.4 p), so the middle of the range (p = 0.5, what a mouse reports) is the nominal width. */
export const pressureWidth = (w, p) => w * (0.3 + 1.4 * (p === undefined ? 0.5 : p));
export const hasPressure = (d) => d.t === "pen" && d.pts.length > 1 && d.pts.every((q) => q.length > 2);
/** Half the thickest part of a pen or marker stroke (for hit-testing and erasing). */
export const penHalf = (d) => (hasPressure(d) ? pressureWidth(d.w, Math.max(...d.pts.map((q) => q[2]))) / 2 : d.w / 2);
export function erasePen(d, a, b, r) {
  const rr = r + penHalf(d), pts = d.pts, n = pts.length, r2 = (v) => Math.round(v * 100) / 100;
  if (!n) return null;
  if (n === 1) return distPointSegment(pts[0][0], pts[0][1], a[0], a[1], b[0], b[1]) <= rr ? [] : null;
  const pieces = []; let cur = null, touched = false;
  for (let i = 0; i + 1 < n; i++) {
    const P = pts[i], Q = pts[i + 1], iv = segCapsuleInterval(P, Q, a, b, rr);
    if (!iv) { if (!cur) cur = [P]; cur.push(Q); continue; }
    touched = true;
    const [t0, t1] = iv, at = (t) => (P.length > 2 && Q.length > 2 ? [r2(P[0] + (Q[0] - P[0]) * t), r2(P[1] + (Q[1] - P[1]) * t), r2(P[2] + (Q[2] - P[2]) * t)] : [r2(P[0] + (Q[0] - P[0]) * t), r2(P[1] + (Q[1] - P[1]) * t)]);
    if (t0 > 1e-6) { if (!cur) cur = [P]; cur.push(at(t0)); }             // the part before the eraser
    if (cur) { pieces.push(cur); cur = null; }
    if (t1 < 1 - 1e-6) cur = [at(t1), Q];                                  // the part after the eraser continues the stroke
  }
  if (cur) pieces.push(cur);
  if (!touched) return null;
  return pieces.filter((pc) => pc.length >= 2 && polyLen(pc) >= 0.4).map((pc, k) => { const o = { ...d, pts: pc }; if (k) { delete o.id; delete o.mm; } return o; });     // (the pieces of an erased stroke: only the first keeps the item's id)
}

/** Corner points of a t:"shape" item in page coordinates. */
export function shapePoints(d) {
  const [x0, y0, x1, y1] = box(d), w = x1 - x0, h = y1 - y0;
  return (SHAPE_POLYS[d.kind] || SHAPE_POLYS.triangle).map(([u, v]) => [x0 + u * w, y0 + v * h]);
}
export function translate(d, dx, dy) {
  const n = { ...d }, t = d.t;
  if (t === "conn") return n;                                // follows its nodes
  if (t === "pen" || t === "mark") n.pts = d.pts.map((q) => [round2(q[0] + dx), round2(q[1] + dy), ...q.slice(2)]);
  else if (t === "text" || t === "note") { n.x = round2(d.x + dx); n.y = round2(d.y + dy); }
  else { n.x1 = round2(d.x1 + dx); n.y1 = round2(d.y1 + dy); n.x2 = round2(d.x2 + dx); n.y2 = round2(d.y2 + dy); }
  return n;
}

// ---------------------------------------------------------- resize handles
export function halfWidth(d) {
  return ["pen", "mark", "line", "arrow", "rect", "ellipse", "shape", "node", "conn"].includes(d.t) ? d.w / 2 : 0;
}
export function geomBox(d, textBox = null, nodes = null) {
  const t = d.t;
  if (t === "conn") return nodes ? connBounds(d, nodes) : [0, 0, 0, 0];
  if (t === "pen" || t === "mark") {
    const xs = d.pts.map((p) => p[0]), ys = d.pts.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  if (t === "note") return [d.x, d.y, d.x + d.w, d.y + d.h];
  if (t === "text") return textBox.slice();
  return box(d);
}
export function bbox(d, textBox = null) {                    // geometry box including stroke width
  const h = halfWidth(d), g = geomBox(d, textBox);
  return [g[0] - h, g[1] - h, g[2] + h, g[3] + h];
}
export function handleNames(d) {
  if (d.t === "conn") return [];                             // a connector is edited through its nodes; it has no resize handles
  if (d.t === "line" || d.t === "arrow") return ["p1", "p2"];
  if (d.t === "text" && d.w) return ["nw", "ne", "se", "sw", "e", "w"];     // corners scale the text, e / w change the box width
  if (d.t === "image" || d.t === "text") return ["nw", "ne", "se", "sw"];
  return ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
}
export function handlePositions(d, b, e) {
  if (d.t === "line" || d.t === "arrow") return { p1: [d.x1, d.y1], p2: [d.x2, d.y2] };
  const x0 = b[0] - e, y0 = b[1] - e, x1 = b[2] + e, y1 = b[3] + e, mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
  const all = { nw: [x0, y0], n: [mx, y0], ne: [x1, y0], e: [x1, my], se: [x1, y1], s: [mx, y1], sw: [x0, y1], w: [x0, my] };
  const out = {};
  for (const k of handleNames(d)) out[k] = all[k];
  return out;
}
export function resizeItem(d, handle, px, py, textBox = null, e = 0, keepAspect = false) {
  const t = d.t, n = { ...d };
  if (t === "line" || t === "arrow") {
    if (handle === "p1") { n.x1 = round2(px); n.y1 = round2(py); } else { n.x2 = round2(px); n.y2 = round2(py); }
    return n;
  }
  const [ox0, oy0, ox1, oy1] = geomBox(d, textBox);
  let x0 = ox0, y0 = oy0, x1 = ox1, y1 = oy1;
  if (handle.includes("w")) x0 = Math.min(px + e, ox1 - MIN_SIZE);
  if (handle.includes("e")) x1 = Math.max(px - e, ox0 + MIN_SIZE);
  if (handle.includes("n")) y0 = Math.min(py + e, oy1 - MIN_SIZE);
  if (handle.includes("s")) y1 = Math.max(py - e, oy0 + MIN_SIZE);
  const ow = ox1 - ox0, oh = oy1 - oy0;
  let scale = null;
  if ((t === "image" || t === "text" || keepAspect) && handle.length === 2 && ow > 1e-6 && oh > 1e-6) {
    scale = Math.max((x1 - x0) / ow, (y1 - y0) / oh);
    if (t === "text") scale = Math.max(scale, 0.2);
    const nw = ow * scale, nh = oh * scale;
    if (handle.includes("w")) { x0 = ox1 - nw; x1 = ox1; } else { x0 = ox0; x1 = ox0 + nw; }
    if (handle.includes("n")) { y0 = oy1 - nh; y1 = oy1; } else { y0 = oy0; y1 = oy0 + nh; }
  }
  if (t === "rect" || t === "ellipse" || t === "shape" || t === "node" || t === "hl" || t === "image") {
    n.x1 = round2(x0); n.y1 = round2(y0); n.x2 = round2(x1); n.y2 = round2(y1);
    if (t === "node") delete n.g;                                                              // a size dragged by hand is kept from now on
  } else if (t === "note") {
    n.x = round2(x0); n.y = round2(y0); n.w = round2(Math.max(60, x1 - x0)); n.h = round2(Math.max(40, y1 - y0));
  } else if (t === "pen" || t === "mark") {
    const sx = ow > 1e-6 ? (x1 - x0) / ow : 1, sy = oh > 1e-6 ? (y1 - y0) / oh : 1;
    n.pts = d.pts.map(([x, y, ...rest]) => [
      round2(ow > 1e-6 ? x0 + (x - ox0) * sx : x + (x0 - ox0)),
      round2(oh > 1e-6 ? y0 + (y - oy0) * sy : y + (y0 - oy0)), ...rest]);
  } else if (t === "text") {
    const s = scale ?? 1.0;
    n.size = Math.round(Math.min(400, Math.max(4, d.size * s)) * 10) / 10;
    if (d.runs && s !== 1) n.runs = RT.scaleSizes(RT.contentOf(d), n.size / d.size).runs || undefined;     // sizes inside the text scale with it
    if (n.runs === undefined) delete n.runs;
    n.x = round2(x0); n.y = round2(y0);
    if (d.w) n.w = round2(Math.max(20, scale != null ? d.w * s : x1 - x0));
    if (scale == null) delete n.g;                                                              // a width dragged by hand is a fixed width from now on
  }
  return n;
}

// ----------------------------------------------------------------- history
export class History {
  constructor(limit = 200) { this.limit = limit; this.undo = []; this.redo = []; }
  clear() { this.undo.length = 0; this.redo.length = 0; }
  push(state, idx) {
    this.undo.push([state, idx]);
    if (this.undo.length > this.limit) this.undo.shift();
    this.redo.length = 0;
  }
  canUndo() { return this.undo.length > 0; }
  canRedo() { return this.redo.length > 0; }
  undoStep(current) { const [s, i] = this.undo.pop(); this.redo.push([current, i]); return [s, i]; }
  redoStep(current) { const [s, i] = this.redo.pop(); this.undo.push([current, i]); return [s, i]; }
}

// ------------------------------------------------------------- file formats
/** A page as it is written to a file: paper + items + only the page settings that were set (older files and apps never see anything new). */
export function pageToJson(p) {
  const o = { paper: p.paper, items: [...p.items] };
  for (const [k, v] of Object.entries(sanitizePaperProps(p))) o[k] = v;
  if (p.paper === "lined" && !o.margin) o.margin = "none";          // written down, so that a file made now is not mistaken for an older one (below) whose lined pages had the red margin by default
  return o;
}
/** Everything of a page except its items (paper + settings): the session backup stores the items of a page separately. */
export function pageMeta(p) { const { items, ...meta } = pageToJson({ ...p, items: [] }); return meta; }
export function clonePage(p) { return { ...p, items: p.items.slice() }; }
export function notebookToJson(pages) {
  return JSON.stringify({ format: NOTEBOOK_FORMAT, version: 1, page_size: [PAGE_W, PAGE_H], pages: pages.map(pageToJson) });
}
export function parseNotebook(text) {
  let data;
  try { data = JSON.parse(text); } catch { throw new Error("Not a valid NoteFlow notebook file."); }
  if (!data || typeof data !== "object" || !formatIs(data.format, NOTEBOOK_FORMAT, LEGACY_FORMAT.notebook)) throw new Error("Not a NoteFlow notebook file.");
  if (!Array.isArray(data.pages) || !data.pages.length) throw new Error("The notebook has no pages.");
  return data.pages.map((p) => {
    if (!p || typeof p !== "object") throw new Error("Corrupt page data.");
    const paper = PAPERS.includes(p.paper) ? p.paper : "blank";
    const items = pruneOrphans((Array.isArray(p.items) ? p.items : []).map(sanitizeItem).filter(Boolean));
    const props = sanitizePaperProps(p);
    if (paper === "lined" && !props.margin) props.margin = props.dir === "rtl" ? "right" : "left";          // files made before the default became "none": their lined pages keep the red margin they were shown with
    return { paper, items, ...props };
  });
}
export function pdfAnnotationsToJson(pages) {
  return JSON.stringify({ format: PDF_ANNOT_FORMAT, version: 1, pages: pages.map((p) => [...p]) });
}
export function parsePdfAnnotations(raw, pageCount) {
  let data;
  try { data = JSON.parse(typeof raw === "string" ? raw : new TextDecoder("utf-8", { fatal: true }).decode(raw)); }
  catch { return null; }
  if (!data || !formatIs(data.format, PDF_ANNOT_FORMAT, LEGACY_FORMAT.pdfAnnotations) || !Array.isArray(data.pages) || data.pages.length !== pageCount) return null;
  const out = [];
  for (const p of data.pages) {
    if (!Array.isArray(p)) return null;
    out.push(pruneOrphans(p.map(sanitizeItem).filter(Boolean)));
  }
  return out;
}

// ----------------------------------------------------------- window layout
export function sanitizeLayout(v) {
  if (Array.isArray(v) && v.length >= 1 && v.length <= MAX_PANELS && v.every((k) => LAYOUT_KEYS.includes(k)) && new Set(v).size === v.length) return [...v];
  return [...DEFAULT_LAYOUT];
}
export function hiddenByLayoutChange(oldOrder, newOrder) { return oldOrder.filter((k) => !newOrder.includes(k)); }
export function normalizeView(view, order) {
  if (order.length < 2) return "both";                         // single-panel workspace: nothing to switch between
  if (["left", "both", "right"].includes(view)) return view;
  const key = { pdf: "pdf", notebook: "nb" }[view];
  if (!key || !order.includes(key)) return "both";
  return order[0] === key ? "left" : "right";
}
