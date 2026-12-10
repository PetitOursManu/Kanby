/**
 * Light text formatting for card descriptions and comments.
 *
 * The text stays plain text in the database (the API, the AI agent and the MCP
 * server read and write it as such), with three markers:
 *   **bold**   *italic*   __underline__
 * (`***text***` is bold and italic). A star or a double underscore that is
 * not a marker is written `\*` / `\_`.
 *
 * Nothing here ever produces HTML from user input without escaping it.
 */

export type Style = { b: boolean; i: boolean; u: boolean };
export type Run = Style & { text: string };

const PLAIN: Style = { b: false, i: false, u: false };
const STAR = "";
const UNDER = "";

const MARK = /\*\*\*(.+?)\*\*\*|\*\*(.+?)\*\*|__(.+?)__|\*(.+?)\*/;

function parse(s: string, style: Style, out: Run[]) {
  let rest = s;
  while (rest) {
    const m = MARK.exec(rest);
    if (!m) {
      out.push({ ...style, text: rest });
      return;
    }
    if (m.index > 0) out.push({ ...style, text: rest.slice(0, m.index) });
    if (m[1] !== undefined) parse(m[1], { ...style, b: true, i: true }, out);
    else if (m[2] !== undefined) parse(m[2], { ...style, b: true }, out);
    else if (m[3] !== undefined) parse(m[3], { ...style, u: true }, out);
    else parse(m[4], { ...style, i: true }, out);
    rest = rest.slice(m.index + m[0].length);
  }
}

/** One line of formatted text, as runs of the same style (adjacent runs merged). */
export function parseLine(line: string): Run[] {
  const raw: Run[] = [];
  parse(line.replace(/\\\*/g, STAR).replace(/\\_/g, UNDER), PLAIN, raw);
  return mergeRuns(raw.map((r) => ({ ...r, text: r.text.replace(//g, "*").replace(//g, "_") })));
}

export function mergeRuns(runs: Run[]): Run[] {
  const out: Run[] = [];
  for (const r of runs) {
    if (!r.text) continue;
    const last = out[out.length - 1];
    if (last && last.b === r.b && last.i === r.i && last.u === r.u) last.text += r.text;
    else out.push({ ...r });
  }
  return out;
}

/** Escape what the parser would read as a marker. */
function escapeText(text: string): string {
  let s = text.replace(/\*/g, "\\*");
  // An underscore next to another one, or at the edge of a run (a marker may follow), is escaped.
  s = s.replace(/_/g, (_m, i: number, all: string) => (all[i - 1] === "_" || all[i + 1] === "_" || i === 0 || i === all.length - 1 ? "\\_" : "_"));
  return s;
}

/** Runs back to text with markers (underline outermost). */
export function serializeLine(runs: Run[]): string {
  return mergeRuns(runs)
    .map((r) => {
      let s = escapeText(r.text);
      if (r.b && r.i) s = `***${s}***`;
      else if (r.b) s = `**${s}**`;
      else if (r.i) s = `*${s}*`;
      if (r.u) s = `__${s}__`;
      return s;
    })
    .join("");
}

/** Text without its markers (for search, previews…). */
export function stripFormatting(text: string): string {
  return text
    .split("\n")
    .map((l) => parseLine(l).map((r) => r.text).join(""))
    .join("\n");
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** HTML for the editor: one <div> per line, <b>/<i>/<u> around runs. Every piece of text is escaped. */
export function toEditorHtml(text: string): string {
  if (!text) return "";
  return text
    .split("\n")
    .map((line) => {
      const inner = parseLine(line)
        .map((r) => {
          let s = esc(r.text);
          if (r.i) s = `<i>${s}</i>`;
          if (r.b) s = `<b>${s}</b>`;
          if (r.u) s = `<u>${s}</u>`;
          return s;
        })
        .join("");
      return `<div>${inner || "<br>"}</div>`;
    })
    .join("");
}

const BLOCKS = new Set(["DIV", "P", "LI", "UL", "OL", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE", "PRE"]);

/**
 * Read the editor's DOM back into text with markers. Only text, line breaks and
 * bold / italic / underline survive: any other markup is dropped.
 */
export function fromEditorDom(root: Node): string {
  const lines: Run[][] = [[]];
  const line = () => lines[lines.length - 1];
  const newLine = () => lines.push([]);
  // True when the current line holds nothing yet.
  const lineEmpty = () => line().every((r) => !r.text);
  let started = false;

  const walk = (node: Node, style: Style) => {
    if (node.nodeType === 3) {
      const text = (node.nodeValue ?? "").replace(/ /g, " ").replace(/​/g, "");
      if (text) {
        line().push({ ...style, text });
        started = true;
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    const tag = el.tagName;
    if (tag === "BR") {
      // A <br> that only keeps an otherwise filled block open is not a line break.
      const parent = el.parentElement;
      const lastInBlock = !el.nextSibling && parent && (BLOCKS.has(parent.tagName) || parent === root);
      if (lastInBlock && !lineEmpty()) return;
      newLine();
      started = true;
      return;
    }
    if (tag === "SCRIPT" || tag === "STYLE") return;
    const s: Style = { ...style };
    if (tag === "B" || tag === "STRONG") s.b = true;
    if (tag === "I" || tag === "EM") s.i = true;
    if (tag === "U" || tag === "INS") s.u = true;
    const css = el.style;
    if (css) {
      if (css.fontWeight === "bold" || Number(css.fontWeight) >= 600) s.b = true;
      if (css.fontStyle === "italic") s.i = true;
      if (/underline/.test(css.textDecoration || css.textDecorationLine || "")) s.u = true;
    }
    const block = BLOCKS.has(tag) && el !== root;
    if (block && started && !lineEmpty()) newLine();
    el.childNodes.forEach((c) => walk(c, s));
    if (block && !lineEmpty()) {
      newLine();
    }
  };
  root.childNodes.forEach((c) => walk(c, PLAIN));

  // A block opens a new line when it ends; drop that trailing empty line and trailing blanks.
  const text = lines.map(serializeLine).join("\n");
  return text.replace(/\n+$/, "");
}
