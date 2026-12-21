import { describe, expect, it } from "vitest";
import JSZip from "jszip";
import { buildEpub, loadEpub, outputFileName, resolvePath } from "../src/engine/epub";
import { pinyinChars } from "../src/engine/pinyin";
import { TranslationRun } from "../src/engine/runner";
import { ApiError, buildPrompt } from "../src/engine/gemini";

const xhtml = (title: string, body: string, extra = "") => `<?xml version="1.0" encoding="utf-8"?>
<!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>${title}</title>${extra}</head>
<body>${body}</body></html>`;

async function makeEpub() {
  const zip = new JSZip();
  zip.file("mimetype", "application/epub+zip", { compression: "STORE" });
  zip.file(
    "META-INF/container.xml",
    `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
  );
  zip.file(
    "OEBPS/content.opf",
    `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">x</dc:identifier><dc:title>測試書 Test Book</dc:title><dc:creator>A. Writer</dc:creator><dc:language>zh-TW</dc:language><meta name="cover" content="cover"/></metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="c1" href="Text/ch%201.xhtml" media-type="application/xhtml+xml"/>
<item id="c2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
<item id="cover" href="Images/cover.png" media-type="image/png"/>
<item id="css" href="Styles/book.css" media-type="text/css"/>
</manifest>
<spine><itemref idref="nav"/><itemref idref="c1"/><itemref idref="c2"/></spine>
</package>`,
  );
  zip.file("OEBPS/nav.xhtml", xhtml("Contents", `<nav epub:type="toc"><ol><li><a href="Text/ch%201.xhtml">One</a></li></ol></nav>`));
  zip.file(
    "OEBPS/Text/ch 1.xhtml",
    xhtml(
      "Chapter 1",
      `<h1>第一章</h1><p>他在<em>銀行</em>工作。</p><p>Hi</p><p>A <a href="ch2.xhtml">link</a> &amp; more text.</p><img src="../Images/cover.png" alt=""/>`,
      `<link rel="stylesheet" href="../Styles/book.css"/>`,
    ),
  );
  zip.file("OEBPS/Text/ch2.xhtml", xhtml("Chapter 2", `<h2>Two</h2><p>Second chapter paragraph.</p><p>Untranslated one.</p>`));
  zip.file("OEBPS/Images/cover.png", new Uint8Array([137, 80, 78, 71, 1, 2, 3]));
  zip.file("OEBPS/Styles/book.css", "p { margin: 0 }");
  return zip.generateAsync({ type: "uint8array" });
}

describe("paths", () => {
  it("resolves relative and encoded hrefs", () => {
    expect(resolvePath("OEBPS/content.opf", "Text/ch%201.xhtml")).toBe("OEBPS/Text/ch 1.xhtml");
    expect(resolvePath("OEBPS/Text/a.xhtml", "../Images/x.png#frag")).toBe("OEBPS/Images/x.png");
  });
  it("names output like the Python script", () => {
    expect(outputFileName("My Book.epub")).toBe("My Book - Double Subs.epub");
  });
});

describe("pinyin", () => {
  it("uses word context for Traditional text", () => {
    const r = pinyinChars("他在銀行工作。");
    expect(r.map((c) => c.py)).toEqual(["tā", "zài", "yín", "háng", "gōng", "zuò", null]);
    expect(r.map((c) => c.ch).join("")).toBe("他在銀行工作。");
  });
});

describe("epub", () => {
  it("loads metadata, chapters and paragraphs", async () => {
    const book = await loadEpub(await makeEpub());
    expect(book.title).toBe("測試書 Test Book");
    expect(book.author).toBe("A. Writer");
    expect(book.coverDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(book.chapters.map((c) => [c.title, c.isNav, c.paragraphs.length])).toEqual([
      ["Contents", true, 0],
      ["第一章", false, 2],
      ["Two", false, 2],
    ]);
    expect(book.chapters[1].paragraphs.map((p) => p.text)).toEqual(["他在銀行工作。", "A link & more text."]);
    expect(book.alreadyTranslated).toBe(false);
  });

  it("writes a bilingual EPUB with pinyin, keeping every other file", async () => {
    const input = await makeEpub();
    const book = await loadEpub(input);
    const [p1, p2] = book.chapters[1].paragraphs;
    const p3 = book.chapters[2].paragraphs[0];
    const translations = new Map([
      [p1.hash, "Dia bekerja di bank."],
      [p2.hash, "Sebuah tautan & teks <lain>."],
      [p3.hash, "Paragraf bab kedua."],
    ]);
    const { blob, translated } = await buildEpub(book, { translations, addPinyin: true });
    expect(translated).toBe(3);

    const out = await JSZip.loadAsync(await blob.arrayBuffer());
    const names = Object.keys(out.files).filter((n) => !out.files[n].dir);
    expect(names[0]).toBe("mimetype");
    const original = await JSZip.loadAsync(input);
    for (const n of Object.keys(original.files).filter((n) => !original.files[n].dir)) expect(out.file(n), n).not.toBeNull();
    expect(await out.file("OEBPS/Images/cover.png")!.async("uint8array")).toEqual(
      new Uint8Array([137, 80, 78, 71, 1, 2, 3]),
    );

    const ch1 = await out.file("OEBPS/Text/ch 1.xhtml")!.async("string");
    expect(ch1.startsWith("<?xml")).toBe(true);
    expect(ch1).toContain("<ruby>銀<rt>yín</rt></ruby><ruby>行<rt>háng</rt></ruby>");
    expect(ch1).toContain("<em><ruby>"); // inline markup kept
    expect(ch1).toContain('class="bilingual-translation"');
    expect(ch1).toContain("&gt; Dia bekerja di bank.");
    expect(ch1).toContain("&gt; Sebuah tautan &amp; teks &lt;lain&gt;.");
    expect(ch1).toContain('href="../styles/bilingual_pinyin.css"');
    expect(ch1).toContain('<a href="ch2.xhtml">link</a>');
    // Valid XML after writing
    const parsed = new DOMParser().parseFromString(ch1, "application/xhtml+xml");
    expect(parsed.getElementsByTagName("parsererror").length).toBe(0);

    const ch2 = await out.file("OEBPS/Text/ch2.xhtml")!.async("string");
    expect(ch2).toContain("Paragraf bab kedua.");
    expect(ch2).not.toContain("&gt; Untranslated");

    const opf = await out.file("OEBPS/content.opf")!.async("string");
    expect(opf).toContain('href="styles/bilingual_pinyin.css"');
    expect(out.file("OEBPS/styles/bilingual_pinyin.css")).not.toBeNull();

    // Feeding the output back in is detected, and translations are not extracted again.
    const again = await loadEpub(await blob.arrayBuffer());
    expect(again.alreadyTranslated).toBe(true);
    expect(again.chapters[1].paragraphs.length).toBe(2);
  });

  it("skips pinyin and the stylesheet when pinyin is off", async () => {
    const book = await loadEpub(await makeEpub());
    const p = book.chapters[2].paragraphs[0];
    const { blob } = await buildEpub(book, { translations: new Map([[p.hash, "X"]]), addPinyin: false });
    const out = await JSZip.loadAsync(await blob.arrayBuffer());
    expect(out.file("OEBPS/styles/bilingual_pinyin.css")).toBeNull();
    expect(await out.file("OEBPS/Text/ch2.xhtml")!.async("string")).toContain("font-style:italic");
  });

  it("rejects files that are not EPUBs", async () => {
    await expect(loadEpub(new Uint8Array([1, 2, 3]))).rejects.toThrow(/not a valid ZIP/);
  });
});

describe("prompt", () => {
  it("keeps the script's rules and adds Taiwan rule for Chinese targets", () => {
    const p = buildPrompt({ source: "English", target: "Chinese (Traditional, Taiwan standard)" }, "Hello");
    expect(p).toContain("The source language is English.");
    expect(p).toContain("Never output Simplified Chinese");
    expect(p.endsWith("Paragraph:\nHello")).toBe(true);
  });
});

describe("runner", () => {
  const cfg = { apiKey: "k", model: "m", source: "English", target: "Indonesian" };
  const noSleep = async () => {};

  it("retries transient errors and reports failures", async () => {
    const calls = new Map<string, number>();
    const done: string[] = [];
    const failed: string[] = [];
    const run = new TranslationRun(
      [
        { hash: "a", text: "ok" },
        { hash: "b", text: "flaky" },
        { hash: "c", text: "broken" },
      ],
      cfg,
      {
        onDone: (j) => void done.push(j.hash),
        onFailed: (j) => void failed.push(j.hash),
        onFatal: () => {
          throw new Error("unexpected");
        },
      },
      {
        concurrency: 2,
        maxRetries: 3,
        sleep: noSleep,
        translate: async (_c, text) => {
          const n = (calls.get(text) ?? 0) + 1;
          calls.set(text, n);
          if (text === "flaky" && n < 3) throw new ApiError("503", 503, false);
          if (text === "broken") throw new ApiError("500", 500, false);
          return { text: text.toUpperCase(), inputTokens: 1, outputTokens: 1 };
        },
      },
    );
    await run.start();
    expect(done.sort()).toEqual(["a", "b"]);
    expect(failed).toEqual(["c"]);
    expect(calls.get("broken")).toBe(3);
  });

  it("stops everything on a bad key", async () => {
    let fatal = "";
    let calls = 0;
    const run = new TranslationRun(
      Array.from({ length: 10 }, (_, i) => ({ hash: String(i), text: String(i) })),
      cfg,
      { onDone: () => {}, onFailed: () => {}, onFatal: (e) => (fatal = e) },
      {
        concurrency: 1,
        maxRetries: 3,
        sleep: noSleep,
        translate: async () => {
          calls++;
          throw new ApiError("403: API key not valid", 403, true);
        },
      },
    );
    await run.start();
    expect(fatal).toContain("API key");
    expect(calls).toBe(1);
  });
});
