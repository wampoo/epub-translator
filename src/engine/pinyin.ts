import { pinyin } from "pinyin-pro";
import * as OpenCC from "opencc-js/t2cn";

const CJK_RE = /[㐀-䶿一-鿿豈-﫿]/;
const CJK_GLOBAL = /[㐀-䶿一-鿿豈-﫿]/g;
const toSimplified = OpenCC.Converter({ from: "tw", to: "cn" });

export function containsChinese(text: string): boolean {
  return CJK_RE.test(text);
}

/** Share of non-space characters that are Hanzi (0..1). */
export function chineseRatio(text: string): number {
  const compact = text.replace(/\s+/g, "");
  if (!compact) return 0;
  return (compact.match(CJK_GLOBAL)?.length ?? 0) / compact.length;
}

export interface PinyinChar {
  ch: string;
  py: string | null;
}

/**
 * Pinyin (tone marks) for each character. Traditional text is mapped to Simplified
 * only for the lookup, so word-level readings (e.g. 銀行 yín háng) are found;
 * the original characters are always the ones returned.
 */
export function pinyinChars(text: string): PinyinChar[] {
  const chars = Array.from(text);
  let lookup = toSimplified(text);
  if (Array.from(lookup).length !== chars.length) lookup = text;
  const data = pinyin(lookup, { type: "all", toneSandhi: false });
  const aligned = data.length === chars.length;
  return chars.map((ch, i) => {
    if (!containsChinese(ch)) return { ch, py: null };
    const reading = aligned ? data[i].pinyin : pinyin(ch, { toneSandhi: false });
    return { ch, py: reading || null };
  });
}

const SKIP_PARENTS = new Set(["rt", "rp", "ruby", "script", "style"]);

/** Wrap every Hanzi inside `el` in <ruby>字<rt>zì</rt></ruby>, keeping links/emphasis intact. */
export function addPinyinToElement(el: Element): void {
  const doc = el.ownerDocument;
  const ns = el.namespaceURI;
  const make = (name: string) => (ns ? doc.createElementNS(ns, name) : doc.createElement(name));
  const textNodes: Text[] = [];
  const walk = (node: Node) => {
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) textNodes.push(child as Text);
      else if (child.nodeType === 1) {
        const name = (child as Element).localName.toLowerCase();
        if (!SKIP_PARENTS.has(name)) walk(child);
      }
    }
  };
  walk(el);

  for (const node of textNodes) {
    const value = node.data;
    if (!containsChinese(value)) continue;
    const frag = doc.createDocumentFragment();
    let buffer = "";
    for (const { ch, py } of pinyinChars(value)) {
      if (py) {
        if (buffer) frag.appendChild(doc.createTextNode(buffer));
        buffer = "";
        const ruby = make("ruby");
        ruby.appendChild(doc.createTextNode(ch));
        const rt = make("rt");
        rt.appendChild(doc.createTextNode(py));
        ruby.appendChild(rt);
        frag.appendChild(ruby);
      } else {
        buffer += ch;
      }
    }
    if (buffer) frag.appendChild(doc.createTextNode(buffer));
    node.parentNode!.replaceChild(frag, node);
  }
}
