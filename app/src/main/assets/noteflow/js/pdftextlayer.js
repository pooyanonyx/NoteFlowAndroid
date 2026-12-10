// The real text of an exported notebook page. The PDF export draws each page as a picture (so paper, handwriting, pictures and the exact letter shapes - including
// joined Persian / Arabic - look exactly as on screen) and this module adds the page's text on top as REAL PDF text: the text objects of a normal PDF, drawn
// invisibly (text render mode 3) exactly over the visible letters. Every run is positioned from the very layout that draws the visible text, and its letters are
// spread over the run's measured width, so a selection box, a search hit or a highlight lands on the letters you see.
//
// Text is stored the way ordinary PDF producers store it: a left-to-right run as typed, a right-to-left run in VISUAL order (the order the letters are drawn
// in, left to right). Viewers (pdf.js, Acrobat, Chrome, Poppler ...) restore the logical order when they extract or copy it, so Persian copies as Persian.
// One font serves the whole document: a Type0 / Identity-H font without glyph outlines (nothing is ever drawn) whose ToUnicode map turns every code back
// into its Unicode character - any script, any character, including characters outside the BMP.
import { graphemes } from "./render.js";

const hex4 = (n) => n.toString(16).padStart(4, "0");
const utf16hex = (cp) => (cp < 0x10000 ? hex4(cp) : hex4(0xd800 + ((cp - 0x10000) >> 10)) + hex4(0xdc00 + ((cp - 0x10000) & 0x3ff)));
const num = (v) => String(Math.round(v * 1000) / 1000);

/** Characters of a run in the order they are drawn, left to right (clusters stay together; an RTL run is reversed cluster by cluster). */
export function visualClusters(run) {
  const g = graphemes(run.text);
  return run.rtl ? g.reverse() : g;
}

/** Cut a run into words and the spaces between them (logical order). */
const tokensOf = (text) => text.match(/ +|[^ ]+/g) || [];

/** Collects the characters used by a document (code <-> Unicode, and each code's width) and writes the text of pages. */
export class TextLayer {
  constructor() { this.cids = new Map(); this.list = []; this.widths = []; }
  cid(cp, width) {
    let c = this.cids.get(cp);
    if (!c) { c = this.list.length + 1; this.cids.set(cp, c); this.list.push(cp); this.widths.push(Math.max(0, Math.round(width))); }
    return c;
  }
  /** Content stream text for the runs of one page. runs: [{text, x, base, w, size, font, rtl}] (base measured from the top of the page); measure(run, str) = width of str in the run's font.
   *  Every word (and every group of spaces) is its own small text object at its own measured place, stretched to its measured width (horizontal scaling), so the
   *  selection of a word covers the word you see however the letters join. */
  content(runs, pageH, measure) {
    const ops = ["q", "BT", "3 Tr"];
    for (const run of runs) {
      const size = Math.max(1, run.size), toks = tokensOf(run.text); if (!toks.length || !(run.w > 0)) continue;
      const mw = toks.map((t) => measure(run, t)), total = mw.reduce((a, b) => a + b, 0) || run.w, fit = run.w / total, placed = []; let pre = 0;      // (pre: logical prefix width; fit: the words together are exactly as wide as the run is drawn)
      toks.forEach((t, k) => {
        const w = mw[k] * fit, left = run.rtl ? run.x + run.w - pre * fit - w : run.x + pre * fit;
        placed.push({ t, w, left }); pre += mw[k];
      });
      if (run.rtl) placed.reverse();                               // right-to-left runs are written in the order they are drawn
      for (const { t, w, left } of placed) {
        const cl = visualClusters({ text: t, rtl: run.rtl }); let nominal = 0, tj = "";
        for (const c of cl) for (const ch of c) {
          const cp = ch.codePointAt(0), id = this.cid(cp, measure(run, ch) / size * 1000);
          nominal += this.widths[id - 1]; tj += hex4(id);
        }
        if (!(w > 0) || !nominal) continue;
        const tz = (w / (nominal * size / 1000)) * 100;
        ops.push(`/${run.rtl ? "NFR" : "NFT"} ${num(size)} Tf ${num(tz)} Tz 1 0 0 1 ${num(left)} ${num(pageH - run.base)} Tm <${tj}> Tj`);
      }
    }
    ops.push("ET", "Q");
    return ops.length > 5 ? ops.join("\n") : "";
  }
  toUnicodeCMap() {
    const out = ["/CIDInit /ProcSet findresource begin", "12 dict begin", "begincmap", "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def", "/CMapName /Adobe-Identity-UCS def", "/CMapType 2 def",
      "1 begincodespacerange", "<0000> <ffff>", "endcodespacerange"];
    for (let i = 0; i < this.list.length; i += 100) {
      const part = this.list.slice(i, i + 100);
      out.push(`${part.length} beginbfchar`);
      part.forEach((cp, j) => out.push(`<${hex4(i + j + 1)}> <${utf16hex(cp)}>`));
      out.push("endbfchar");
    }
    out.push("endcmap", "CMapName currentdict /CMap defineresource pop", "end", "end");
    return out.join("\n");
  }
}

/** Add the text layer of every page of `pdfDoc` (a pdf-lib document). pages: [{ runs, h }] in the order of the document's pages. */
export function addTextLayers(pdfDoc, pages, measure) {
  const { PDFName, PDFString } = globalThis.PDFLib, ctx = pdfDoc.context, layer = new TextLayer(), enc = new TextEncoder();
  const fontRef = ctx.nextRef(), fontRefR = ctx.nextRef(), docPages = pdfDoc.getPages();
  let any = false;
  pages.forEach((p, i) => {
    const text = p.runs.length ? layer.content(p.runs, p.h, measure) : "";
    if (!text) return;
    any = true;
    const pg = docPages[i];
    pg.node.setFontDictionary(PDFName.of("NFT"), fontRef); pg.node.setFontDictionary(PDFName.of("NFR"), fontRefR);
    pg.node.addContentStream(ctx.register(ctx.stream(enc.encode(text))));
  });
  if (!any) return false;
  const toUni = ctx.register(ctx.stream(enc.encode(layer.toUnicodeCMap())));
  for (const [ref, name] of [[fontRef, "NoteFlowText"], [fontRefR, "NoteFlowTextRtl"]]) {
    const desc = ctx.register(ctx.obj({ Type: "FontDescriptor", FontName: name, Flags: 4, FontBBox: [0, -200, 1000, 800], ItalicAngle: 0, Ascent: 800, Descent: -200, CapHeight: 700, StemV: 80 }));
    const cidFont = ctx.register(ctx.obj({ Type: "Font", Subtype: "CIDFontType2", BaseFont: name, CIDSystemInfo: { Registry: PDFString.of("Adobe"), Ordering: PDFString.of("Identity"), Supplement: 0 },
      FontDescriptor: desc, W: [1, layer.widths], DW: 1000, CIDToGIDMap: "Identity" }));
    // two identical fonts: one for left-to-right runs, one for right-to-left runs. A reader starts a new piece of text whenever the font changes, so a Persian phrase inside an
    // English sentence (or the reverse) is read as its own run and its direction is judged on its own, not guessed for the whole line.
    ctx.assign(ref, ctx.obj({ Type: "Font", Subtype: "Type0", BaseFont: name, Encoding: "Identity-H", DescendantFonts: [cidFont], ToUnicode: toUni }));
  }
  return true;
}
