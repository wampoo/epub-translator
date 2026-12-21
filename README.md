# EPUB Translator (browser app)

Replaces `1st version/test_translate_parallel.py`. Same output: the original paragraph stays, the
translation goes below it with a `> ` prefix, Pinyin (ruby) is added above Chinese characters when
you turn it on, and the file is saved as `<book name> - Double Subs.epub`.

## Use it on a phone

Open **https://wampoo.github.io/epub-translator/** in Safari (iPhone) or Chrome (Android).

- Paste your Gemini key in Settings once on each phone. It stays in that phone's browser.
- Tap the box to pick an EPUB from Files, Downloads or Google Drive.
- Keep the screen on while it translates (the app asks the phone to stay awake). If the phone locks,
  open the same book again and press Continue: finished paragraphs are not paid for twice.
- **Save or share EPUB** opens the share sheet: Save to Files, open in Books, or send to Drive.
- Tip: Share → **Add to Home Screen** makes it an app icon, and iPhone keeps its saved data longer.

Every push to `main` rebuilds the site (`.github/workflows/pages.yml`).

## Use it on the laptop

1. Double-click **`EPUB Translator.html`** (one level up from this folder). It opens in your browser.
2. Click **Settings** and paste your Gemini API key. It is saved in that browser only.
3. Drop an EPUB on the page. The language is detected; Pinyin turns on for Chinese books.
4. Click **Preview first 40 paragraphs**, check the quality, then **Continue** for the whole book.
5. Click **Download EPUB**.

If the tab closes or the computer restarts, open the same book again: finished paragraphs are saved
in the browser and are not paid for twice. Failed paragraphs are listed with a **Retry** button.

## Develop

Needs Node.js 20 or newer.

```
npm install
npm run dev      # live app at http://localhost:5173
npm test         # engine tests
npm run build    # writes dist/index.html, a single self-contained file
node e2e/run.mjs # browser test with a fake Gemini (needs Chrome; edit the path inside)
node e2e/mobile.mjs # same on an iPhone-sized screen (serve dist/ on port 8765 first)
```

## Layout

- `src/engine/epub.ts` reads and writes the EPUB (replaces EbookLib + BeautifulSoup). Every file
  in the book is copied unchanged except the chapters that get translations.
- `src/engine/pinyin.ts` adds Pinyin. Traditional text is mapped to Simplified only for the lookup
  so word readings are right (銀行 yín háng), then the original characters are kept.
- `src/engine/gemini.ts` calls Gemini with the same prompt as the Python script.
- `src/engine/runner.ts` runs requests in parallel with retry and waits after rate limits.
- `src/engine/store.ts` saves translations in IndexedDB, keyed by language pair and a hash of the
  paragraph text (safer than the old paragraph-number checkpoint).
- `src/App.tsx` is the page.
