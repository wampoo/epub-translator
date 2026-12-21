import JSZip from "jszip";
import { hashText } from "./hash";
import { addPinyinToElement, containsChinese } from "./pinyin";

const DC = "http://purl.org/dc/elements/1.1/";
const XHTML = "http://www.w3.org/1999/xhtml";
const TRANSLATION_CLASS = "bilingual-translation";
const PINYIN_CLASS = "bilingual-original-pinyin";
const CSS_HREF = "styles/bilingual_pinyin.css";
const CSS_ID = "bilingual_pinyin_style";

// Same look as the Python version.
const ORIGINAL_STYLE_NORMAL =
  "font-style:italic;color:#777777;line-height:1.65;margin-top:0.7em;margin-bottom:0.25em;";
const ORIGINAL_STYLE_PINYIN =
  "font-style:normal;color:#333333;line-height:2.5;margin-top:1.1em;margin-bottom:0.25em;";
const TRANSLATION_STYLE =
  "font-style:normal;color:#111111;line-height:1.55;margin-top:0;margin-bottom:1.15em;";
export const PINYIN_CSS = `ruby { ruby-position: over; ruby-align: center; }
rt { font-size: 0.50em; font-style: normal; font-weight: normal; color: #527080; line-height: 1; }
.${PINYIN_CLASS} { font-style: normal; color: #333333; line-height: 2.5; margin-top: 1.1em; margin-bottom: 0.25em; }
.${TRANSLATION_CLASS} { font-style: normal; color: #111111; line-height: 1.55; margin-top: 0; margin-bottom: 1.15em; }
`;

export interface Paragraph {
  /** 1-based position in the whole book. */
  index: number;
  chapterPath: string;
  text: string;
  hash: string;
}

export interface Chapter {
  path: string;
  title: string;
  isNav: boolean;
  paragraphs: Paragraph[];
}

export interface LoadedBook {
  zip: JSZip;
  opfPath: string;
  title: string;
  author: string;
  language: string;
  coverDataUrl: string | null;
  chapters: Chapter[];
  /** True when the book already contains translations made by this tool. */
  alreadyTranslated: boolean;
}

interface ManifestItem {
  id: string;
  href: string;
  path: string;
  mediaType: string;
  properties: string;
}

// ---------------------------------------------------------------- paths

function dirOf(path: string) {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i + 1);
}

export function resolvePath(base: string, href: string): string {
  let clean = href.split("#")[0].split("?")[0];
  try {
    clean = decodeURIComponent(clean);
  } catch {
    /* keep as is */
  }
  const parts = (dirOf(base) + clean).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "..") out.pop();
    else if (p !== "." && p !== "") out.push(p);
  }
  return out.join("/");
}

function relativePath(fromFile: string, toFile: string): string {
  const from = dirOf(fromFile).split("/").filter(Boolean);
  const to = toFile.split("/");
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  return [...Array(from.length - i).fill(".."), ...to.slice(i)].join("/");
}

// ---------------------------------------------------------------- parsing

function parseXml(text: string, type: DOMParserSupportedType = "application/xml"): Document {
  return new DOMParser().parseFromString(text, type);
}

function hasParseError(doc: Document) {
  return doc.getElementsByTagName("parsererror").length > 0;
}

function parseChapter(text: string): Document {
  const xml = parseXml(text, "application/xhtml+xml");
  if (!hasParseError(xml)) return xml;
  // Some books ship sloppy XHTML; read it as HTML instead of failing.
  return parseXml(text, "text/html");
}

function serializeChapter(doc: Document, original: string): string {
  let out = new XMLSerializer().serializeToString(doc);
  const decl = original.match(/^\s*<\?xml[^>]*\?>/);
  if (decl && !out.startsWith("<?xml")) out = decl[0].trim() + "\n" + out;
  return out;
}

function firstText(doc: Document, ns: string, name: string) {
  const el = doc.getElementsByTagNameNS(ns, name)[0];
  return el?.textContent?.trim() ?? "";
}

function normalize(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

/** The paragraphs we translate, in document order. Shared by load and build so they always line up. */
function findParagraphs(doc: Document): { el: Element; text: string }[] {
  const result: { el: Element; text: string }[] = [];
  for (const el of Array.from(doc.getElementsByTagNameNS("*", "p"))) {
    if (el.classList.contains(TRANSLATION_CLASS)) continue;
    const text = normalize(el.textContent ?? "");
    const minLength = containsChinese(text) ? 2 : 3;
    if (Array.from(text).length >= minLength) result.push({ el, text });
  }
  return result;
}

function chapterTitle(doc: Document, path: string) {
  for (const tag of ["h1", "h2", "h3"]) {
    const el = doc.getElementsByTagNameNS("*", tag)[0];
    const t = normalize(el?.textContent ?? "");
    if (t) return t.slice(0, 80);
  }
  const t = normalize(doc.getElementsByTagNameNS("*", "title")[0]?.textContent ?? "");
  return t ? t.slice(0, 80) : path.split("/").pop()!;
}

async function readManifest(zip: JSZip) {
  const containerXml = await zip.file("META-INF/container.xml")?.async("string");
  if (!containerXml) throw new Error("This file is not a valid EPUB (META-INF/container.xml is missing).");
  const rootfile = parseXml(containerXml).getElementsByTagNameNS("*", "rootfile")[0];
  const opfPath = rootfile?.getAttribute("full-path");
  if (!opfPath) throw new Error("This EPUB does not say where its package file is.");
  const opfText = await zip.file(opfPath)?.async("string");
  if (!opfText) throw new Error(`The package file ${opfPath} is missing from the EPUB.`);
  const opf = parseXml(opfText);
  const manifest = new Map<string, ManifestItem>();
  for (const item of Array.from(opf.getElementsByTagNameNS("*", "item"))) {
    const id = item.getAttribute("id") ?? "";
    const href = item.getAttribute("href") ?? "";
    manifest.set(id, {
      id,
      href,
      path: resolvePath(opfPath, href),
      mediaType: item.getAttribute("media-type") ?? "",
      properties: item.getAttribute("properties") ?? "",
    });
  }
  const spine = Array.from(opf.getElementsByTagNameNS("*", "itemref"))
    .map((ref) => manifest.get(ref.getAttribute("idref") ?? ""))
    .filter((m): m is ManifestItem => !!m && /html/.test(m.mediaType));
  return { opfPath, opf, opfText, manifest, spine };
}

async function findCover(zip: JSZip, opf: Document, manifest: Map<string, ManifestItem>) {
  let item = [...manifest.values()].find((m) => m.properties.split(" ").includes("cover-image"));
  if (!item) {
    const meta = Array.from(opf.getElementsByTagNameNS("*", "meta")).find(
      (m) => m.getAttribute("name") === "cover",
    );
    const id = meta?.getAttribute("content");
    if (id) item = manifest.get(id);
  }
  if (!item || !item.mediaType.startsWith("image/")) return null;
  const b64 = await zip.file(item.path)?.async("base64");
  return b64 ? `data:${item.mediaType};base64,${b64}` : null;
}

// ---------------------------------------------------------------- load

export async function loadEpub(data: ArrayBuffer | Uint8Array | Blob): Promise<LoadedBook> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    throw new Error("This file could not be opened as an EPUB (it is not a valid ZIP archive).");
  }
  const { opfPath, opf, manifest, spine } = await readManifest(zip);

  const chapters: Chapter[] = [];
  let index = 0;
  let alreadyTranslated = false;
  const seen = new Set<string>();
  for (const item of spine) {
    if (seen.has(item.path)) continue;
    seen.add(item.path);
    const text = await zip.file(item.path)?.async("string");
    if (text == null) continue;
    const doc = parseChapter(text);
    if (doc.getElementsByClassName(TRANSLATION_CLASS).length) alreadyTranslated = true;
    const paragraphs = findParagraphs(doc).map(({ text }) => ({
      index: ++index,
      chapterPath: item.path,
      text,
      hash: hashText(text),
    }));
    chapters.push({
      path: item.path,
      title: chapterTitle(doc, item.path),
      isNav: item.properties.split(" ").includes("nav"),
      paragraphs,
    });
  }

  return {
    zip,
    opfPath,
    title: firstText(opf, DC, "title") || "Untitled",
    author: firstText(opf, DC, "creator"),
    language: firstText(opf, DC, "language"),
    coverDataUrl: await findCover(zip, opf, manifest),
    chapters,
    alreadyTranslated,
  };
}

// ---------------------------------------------------------------- build

export interface BuildOptions {
  /** Paragraph text hash -> translated text. Paragraphs without an entry are left as they are. */
  translations: Map<string, string>;
  addPinyin: boolean;
  /** Chapter paths to modify; omitted = all. */
  chapters?: Set<string>;
}

export interface BuildResult {
  blob: Blob;
  translated: number;
}

function addStylesheetLink(doc: Document, chapterPath: string, cssPath: string) {
  const head = doc.getElementsByTagNameNS("*", "head")[0];
  if (!head) return;
  const href = relativePath(chapterPath, cssPath);
  const exists = Array.from(head.getElementsByTagNameNS("*", "link")).some(
    (l) => l.getAttribute("href") === href,
  );
  if (exists) return;
  const link = doc.createElementNS(head.namespaceURI ?? XHTML, "link");
  link.setAttribute("rel", "stylesheet");
  link.setAttribute("type", "text/css");
  link.setAttribute("href", href);
  head.appendChild(link);
}

export async function buildEpub(book: LoadedBook, options: BuildOptions): Promise<BuildResult> {
  const { zip } = book;
  const { opfPath, opf, opfText, manifest } = await readManifest(zip);
  const cssPath = resolvePath(opfPath, CSS_HREF);
  const replaced = new Map<string, string>();
  let translated = 0;

  for (const chapter of book.chapters) {
    if (options.chapters && !options.chapters.has(chapter.path)) continue;
    if (!chapter.paragraphs.some((p) => options.translations.has(p.hash))) continue;
    const original = await zip.file(chapter.path)!.async("string");
    const doc = parseChapter(original);
    let changed = false;
    for (const { el, text } of findParagraphs(doc)) {
      const translation = options.translations.get(hashText(text));
      if (!translation) continue;
      const withPinyin = options.addPinyin && containsChinese(text);
      const style = (el.getAttribute("style") ?? "").replace(/;?\s*$/, "");
      el.setAttribute(
        "style",
        (style ? style + ";" : "") + (withPinyin ? ORIGINAL_STYLE_PINYIN : ORIGINAL_STYLE_NORMAL),
      );
      if (withPinyin) {
        el.classList.add(PINYIN_CLASS);
        addPinyinToElement(el);
      }
      const p = doc.createElementNS(el.namespaceURI ?? XHTML, "p");
      p.setAttribute("class", TRANSLATION_CLASS);
      p.setAttribute("style", TRANSLATION_STYLE);
      p.textContent = `> ${translation}`;
      el.parentNode!.insertBefore(p, el.nextSibling);
      translated++;
      changed = true;
    }
    if (!changed) continue;
    if (options.addPinyin) addStylesheetLink(doc, chapter.path, cssPath);
    replaced.set(chapter.path, serializeChapter(doc, original));
  }

  if (options.addPinyin && replaced.size) {
    if (![...manifest.values()].some((m) => m.path === cssPath)) {
      const manifestEl = opf.getElementsByTagNameNS("*", "manifest")[0];
      const item = opf.createElementNS(manifestEl.namespaceURI, "item");
      item.setAttribute("id", CSS_ID);
      item.setAttribute("href", CSS_HREF);
      item.setAttribute("media-type", "text/css");
      manifestEl.appendChild(item);
      replaced.set(opfPath, serializeChapter(opf, opfText));
    }
    replaced.set(cssPath, PINYIN_CSS);
  }

  // Rebuild the archive: "mimetype" must be first and stored uncompressed.
  const out = new JSZip();
  out.file("mimetype", "application/epub+zip", { compression: "STORE" });
  for (const file of Object.values(zip.files)) {
    if (file.dir || file.name === "mimetype") continue;
    const content = replaced.get(file.name) ?? (await file.async("uint8array"));
    replaced.delete(file.name);
    out.file(file.name, content, { compression: "DEFLATE" });
  }
  for (const [name, content] of replaced) out.file(name, content, { compression: "DEFLATE" });

  const blob = await out.generateAsync({
    type: "blob",
    mimeType: "application/epub+zip",
    compression: "DEFLATE",
  });
  return { blob, translated };
}

export function outputFileName(inputName: string) {
  const stem = inputName.replace(/\.epub$/i, "");
  return `${stem} - Double Subs.epub`;
}
