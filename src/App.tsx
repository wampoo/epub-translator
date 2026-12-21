import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { buildEpub, LoadedBook, loadEpub, outputFileName, Paragraph } from "./engine/epub";
import { estimateTokens, listModels, ModelInfo } from "./engine/gemini";
import { isChineseSource, SOURCE_LANGUAGES, TARGET_LANGUAGES } from "./engine/languages";
import { chineseRatio, containsChinese, pinyinChars } from "./engine/pinyin";
import { TranslationRun } from "./engine/runner";
import { IndexedDbStore, storeKey } from "./engine/store";

// ------------------------------------------------------------------ settings

interface Settings {
  apiKey: string;
  model: string;
  concurrency: number;
  priceIn: number;
  priceOut: number;
}

const DEFAULT_SETTINGS: Settings = {
  apiKey: "",
  model: "gemini-3.1-flash-lite",
  concurrency: 10,
  priceIn: 0.25,
  priceOut: 1.5,
};

const SETTINGS_KEY = "epub-translator-settings";
const PREVIEW_SIZE = 40;
const PAGE_SIZE = 30;

function loadSettings(): Settings {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

const store = new IndexedDbStore();

// ------------------------------------------------------------------ helpers

const money = (usd: number) => (usd < 0.01 && usd > 0 ? "< $0.01" : `$${usd.toFixed(2)}`);
const num = (n: number) => n.toLocaleString();

function duration(ms: number) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function guessSource(book: LoadedBook): string {
  const sample = book.chapters
    .flatMap((c) => c.paragraphs)
    .slice(0, 200)
    .map((p) => p.text)
    .join("");
  const lang = book.language.toLowerCase();
  if (chineseRatio(sample) > 0.3) {
    return /hans|zh-cn|zh-sg|^zh$/.test(lang) && !/hant|tw|hk/.test(lang)
      ? "Chinese (Simplified)"
      : "Chinese (Traditional)";
  }
  if (lang.startsWith("en")) return "English";
  if (lang.startsWith("id") || lang.startsWith("in")) return "Indonesian";
  if (lang.startsWith("ja")) return "Japanese";
  if (lang.startsWith("ko")) return "Korean";
  return "Auto Detect";
}

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Phones: hand the file to the share sheet (Save to Files, Books, Google Drive, …). */
function shareFile(blob: Blob, name: string) {
  const file = new File([blob], name, { type: "application/epub+zip" });
  if (!navigator.canShare?.({ files: [file] })) return null;
  return navigator.share({ files: [file] });
}
const canShareFiles = (() => {
  try {
    return !!navigator.canShare?.({ files: [new File(["x"], "x.epub", { type: "application/epub+zip" })] });
  } catch {
    return false;
  }
})();
const isTouch = typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;

function PinyinText({ text }: { text: string }) {
  return (
    <>
      {pinyinChars(text).map((c, i) =>
        c.py ? (
          <ruby key={i}>
            {c.ch}
            <rt>{c.py}</rt>
          </ruby>
        ) : (
          <span key={i}>{c.ch}</span>
        ),
      )}
    </>
  );
}

// ------------------------------------------------------------------ app

type RunKind = "preview" | "full" | "retry";
interface RunState {
  kind: RunKind;
  total: number;
  done: number;
  failed: number;
  startedAt: number;
  paused: boolean;
  status: string;
}

export default function App() {
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [showSettings, setShowSettings] = useState(() => !loadSettings().apiKey);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [modelError, setModelError] = useState("");

  const [book, setBook] = useState<LoadedBook | null>(null);
  const [fileName, setFileName] = useState("");
  const [loadError, setLoadError] = useState("");
  const [loading, setLoading] = useState(false);
  const [dragging, setDragging] = useState(false);

  const [source, setSource] = useState("English");
  const [target, setTarget] = useState("Indonesian");
  const [addPinyin, setAddPinyin] = useState(false);
  const [glossary, setGlossary] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showChapters, setShowChapters] = useState(false);

  const [translations, setTranslations] = useState<Map<string, string>>(new Map());
  const [failures, setFailures] = useState<Map<string, string>>(new Map());
  const [tokens, setTokens] = useState({ input: 0, output: 0 });
  const [run, setRun] = useState<RunState | null>(null);
  const [fatal, setFatal] = useState("");
  const runRef = useRef<TranslationRun | null>(null);

  const [filter, setFilter] = useState<"all" | "translated" | "failed" | "pending">("all");
  const [page, setPage] = useState(0);
  const [building, setBuilding] = useState(false);

  useEffect(() => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)), [settings]);

  // Ask the browser not to clear saved translations when the phone runs low on space.
  useEffect(() => {
    navigator.storage?.persist?.().catch(() => {});
  }, []);

  // Keep the phone screen on while translating: a locked phone stops the page.
  useEffect(() => {
    if (!run || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let released = false;
    const take = () =>
      navigator.wakeLock
        .request("screen")
        .then((l) => {
          if (released) l.release();
          else lock = l;
        })
        .catch(() => {});
    const onVisible = () => document.visibilityState === "visible" && take();
    take();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      released = true;
      lock?.release().catch(() => {});
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [!!run]);

  useEffect(() => {
    if (!run) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [run]);

  // Paragraphs in the chosen chapters; repeated text is translated once.
  const paragraphs = useMemo<Paragraph[]>(
    () => (book ? book.chapters.filter((c) => selected.has(c.path)).flatMap((c) => c.paragraphs) : []),
    [book, selected],
  );
  const jobs = useMemo(() => {
    const seen = new Set<string>();
    return paragraphs.filter((p) => !seen.has(p.hash) && seen.add(p.hash)).map((p) => ({ hash: p.hash, text: p.text }));
  }, [paragraphs]);

  // Load saved translations for this book + language pair (this is the resume).
  useEffect(() => {
    if (!book) return;
    let cancelled = false;
    const all = book.chapters.flatMap((c) => c.paragraphs);
    const keys = all.map((p) => storeKey(source, target, p.hash));
    store.getMany(keys).then((found) => {
      if (cancelled) return;
      const map = new Map<string, string>();
      for (const p of all) {
        const v = found.get(storeKey(source, target, p.hash));
        if (v) map.set(p.hash, v);
      }
      setTranslations(map);
      setFailures(new Map());
    });
    return () => {
      cancelled = true;
    };
  }, [book, source, target]);

  const remaining = jobs.filter((j) => !translations.has(j.hash));
  const doneCount = jobs.length - remaining.length;
  const estimate = useMemo(() => {
    let input = 0;
    let output = 0;
    for (const j of remaining) {
      const t = estimateTokens(j.text);
      input += 150 + t;
      output += Math.ceil(t * 1.3);
    }
    return { input, output, cost: (input * settings.priceIn + output * settings.priceOut) / 1e6 };
  }, [remaining, settings.priceIn, settings.priceOut]);
  const spent = (tokens.input * settings.priceIn + tokens.output * settings.priceOut) / 1e6;

  // ---------------------------------------------------------------- actions

  const openFile = useCallback(async (file: File) => {
    if (!/\.epub$/i.test(file.name)) {
      setLoadError("Please choose an .epub file.");
      return;
    }
    setLoading(true);
    setLoadError("");
    try {
      const loaded = await loadEpub(file);
      const guessed = guessSource(loaded);
      setBook(loaded);
      setFileName(file.name);
      setSource(guessed);
      setAddPinyin(isChineseSource(guessed));
      setSelected(new Set(loaded.chapters.filter((c) => !c.isNav && c.paragraphs.length).map((c) => c.path)));
      setPage(0);
      setFilter("all");
      setTokens({ input: 0, output: 0 });
      setFatal("");
    } catch (e) {
      setLoadError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  const startRun = (kind: RunKind) => {
    if (!settings.apiKey) {
      setShowSettings(true);
      return;
    }
    const list =
      kind === "retry"
        ? jobs.filter((j) => failures.has(j.hash))
        : kind === "preview"
          ? jobs.slice(0, PREVIEW_SIZE).filter((j) => !translations.has(j.hash))
          : remaining;
    if (kind === "preview") {
      setFilter("all");
      setPage(0);
    }
    if (!list.length) return;
    setFatal("");
    setFailures((f) => {
      const next = new Map(f);
      list.forEach((j) => next.delete(j.hash));
      return next;
    });
    const state: RunState = {
      kind,
      total: list.length,
      done: 0,
      failed: 0,
      startedAt: Date.now(),
      paused: false,
      status: "",
    };
    setRun(state);
    const pair = { source, target };
    const r = new TranslationRun(
      list,
      { apiKey: settings.apiKey, model: settings.model, source, target, glossary },
      {
        onDone: async (job, result) => {
          await store.put(storeKey(pair.source, pair.target, job.hash), result.text);
          setTranslations((t) => new Map(t).set(job.hash, result.text));
          setTokens((t) => ({ input: t.input + result.inputTokens, output: t.output + result.outputTokens }));
          setRun((s) => s && { ...s, done: s.done + 1, status: "" });
        },
        onFailed: (job, error) => {
          setFailures((f) => new Map(f).set(job.hash, error));
          setRun((s) => s && { ...s, failed: s.failed + 1 });
        },
        onFatal: (error) => setFatal(error),
        onStatus: (status) => setRun((s) => s && { ...s, status }),
      },
      { concurrency: settings.concurrency, maxRetries: 4 },
    );
    runRef.current = r;
    r.start().finally(() => {
      if (runRef.current === r) {
        runRef.current = null;
        setRun(null);
      }
    });
  };

  const togglePause = () => {
    const r = runRef.current;
    if (!r) return;
    if (r.isPaused) r.resume();
    else r.pause();
    setRun((s) => s && { ...s, paused: r.isPaused });
  };

  const stopRun = () => {
    runRef.current?.stop();
    runRef.current = null;
    setRun(null);
  };

  const exportBook = async (share = false) => {
    if (!book) return;
    setBuilding(true);
    try {
      const { blob } = await buildEpub(book, { translations, addPinyin, chapters: selected });
      const shared = share ? shareFile(blob, outputFileName(fileName)) : null;
      if (shared) await shared.catch((e) => e.name !== "AbortError" && download(blob, outputFileName(fileName)));
      else download(blob, outputFileName(fileName));
    } catch (e) {
      alert(`Could not build the EPUB: ${(e as Error).message}`);
    } finally {
      setBuilding(false);
    }
  };

  const forgetTranslations = async () => {
    if (!book || !confirm("Delete the saved translations for this book and language pair? You will pay to translate them again.")) return;
    for (const p of book.chapters.flatMap((c) => c.paragraphs)) {
      await store.clear(storeKey(source, target, p.hash));
    }
    setTranslations(new Map());
  };

  const fetchModels = async () => {
    setModelError("");
    try {
      setModels(await listModels(settings.apiKey));
    } catch (e) {
      setModelError((e as Error).message);
    }
  };

  // ---------------------------------------------------------------- preview list

  const visible = useMemo(() => {
    const seen = new Set<string>();
    return paragraphs.filter((p) => {
      if (filter === "translated" && !translations.has(p.hash)) return false;
      if (filter === "failed" && !failures.has(p.hash)) return false;
      if (filter === "pending" && (translations.has(p.hash) || failures.has(p.hash))) return false;
      if (filter !== "all" && seen.has(p.hash)) return false;
      seen.add(p.hash);
      return true;
    });
  }, [paragraphs, translations, failures, filter]);
  const pages = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const pageItems = visible.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  const elapsed = run ? Date.now() - run.startedAt : 0;
  const eta = run && run.done > 0 ? (elapsed / run.done) * (run.total - run.done - run.failed) : 0;
  const [, tick] = useState(0);
  useEffect(() => {
    if (!run) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [run]);

  // ---------------------------------------------------------------- render

  return (
    <div className="app">
      <header>
        <div>
          <h1>EPUB Translator</h1>
          <p className="muted">Bilingual books with the original, the translation below it, and optional Pinyin.</p>
        </div>
        <button className="ghost" onClick={() => setShowSettings((s) => !s)}>
          {showSettings ? "Close settings" : "Settings"}
        </button>
      </header>

      {showSettings && (
        <section className="card settings">
          <h2>Settings</h2>
          <label>
            Gemini API key
            <input
              type="password"
              value={settings.apiKey}
              placeholder="Paste your key from Google AI Studio"
              onChange={(e) => setSettings({ ...settings, apiKey: e.target.value.trim() })}
              autoComplete="off"
            />
            <span className="hint">
              Saved only in this browser on this device, and sent only to Google. Get one at aistudio.google.com.
            </span>
          </label>
          <div className="row">
            <label className="grow">
              Model
              <input
                list="models"
                value={settings.model}
                onChange={(e) => setSettings({ ...settings, model: e.target.value.trim() })}
              />
              <datalist id="models">
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </datalist>
            </label>
            <button className="ghost" disabled={!settings.apiKey} onClick={fetchModels}>
              Check key and load models
            </button>
          </div>
          {modelError && <p className="error">{modelError}</p>}
          {models.length > 0 && <p className="ok">Key works. {models.length} models available.</p>}
          <div className="row">
            <label>
              Parallel requests
              <input
                type="number"
                min={1}
                max={30}
                value={settings.concurrency}
                onChange={(e) => setSettings({ ...settings, concurrency: Math.max(1, Number(e.target.value) || 1) })}
              />
              <span className="hint">Lower to 3–8 if you see rate-limit waits.</span>
            </label>
            <label>
              Input price (USD per 1M tokens)
              <input
                type="number"
                step="0.01"
                value={settings.priceIn}
                onChange={(e) => setSettings({ ...settings, priceIn: Number(e.target.value) || 0 })}
              />
            </label>
            <label>
              Output price (USD per 1M tokens)
              <input
                type="number"
                step="0.01"
                value={settings.priceOut}
                onChange={(e) => setSettings({ ...settings, priceOut: Number(e.target.value) || 0 })}
              />
            </label>
          </div>
          <p className="hint">Prices are only for the estimate. Check current Gemini pricing and update them here.</p>
        </section>
      )}

      {/* 1. Book */}
      <section className="card">
        <h2>1. Choose a book</h2>
        {!book ? (
          <label
            className={`drop ${dragging ? "over" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              const f = e.dataTransfer.files[0];
              if (f) openFile(f);
            }}
          >
            <input type="file" accept=".epub,application/epub+zip" hidden onChange={(e) => e.target.files?.[0] && openFile(e.target.files[0])} />
            <strong>{loading ? "Opening…" : isTouch ? "Tap to choose an EPUB" : "Drop an EPUB here"}</strong>
            <span className="muted">{isTouch ? "from Files, Downloads or Google Drive" : "or click to choose a file"}</span>
          </label>
        ) : (
          <div className="book">
            {book.coverDataUrl && <img src={book.coverDataUrl} alt="" />}
            <div className="grow">
              <h3>{book.title}</h3>
              {book.author && <p className="muted">{book.author}</p>}
              <p className="muted">
                {num(book.chapters.filter((c) => c.paragraphs.length).length)} chapters ·{" "}
                {num(book.chapters.reduce((n, c) => n + c.paragraphs.length, 0))} paragraphs
                {book.language && ` · language: ${book.language}`}
              </p>
              {book.alreadyTranslated && (
                <p className="warn">
                  This book already contains translations from this tool. Use the original EPUB, or you will get
                  double translations.
                </p>
              )}
              <button
                className="ghost"
                disabled={!!run}
                onClick={() => {
                  setBook(null);
                  setTranslations(new Map());
                  setFailures(new Map());
                }}
              >
                Choose another book
              </button>
            </div>
          </div>
        )}
        {loadError && <p className="error">{loadError}</p>}
      </section>

      {book && (
        <>
          {/* 2. Options */}
          <section className="card">
            <h2>2. Options</h2>
            <div className="row">
              <label>
                Book language
                <select
                  value={source}
                  disabled={!!run}
                  onChange={(e) => {
                    setSource(e.target.value);
                    setAddPinyin(isChineseSource(e.target.value));
                  }}
                >
                  {SOURCE_LANGUAGES.map((l) => (
                    <option key={l}>{l}</option>
                  ))}
                </select>
              </label>
              <label>
                Translate into
                <select value={target} disabled={!!run} onChange={(e) => setTarget(e.target.value)}>
                  {TARGET_LANGUAGES.map((l) => (
                    <option key={l}>{l}</option>
                  ))}
                </select>
              </label>
              <label className="check">
                <input type="checkbox" checked={addPinyin} onChange={(e) => setAddPinyin(e.target.checked)} />
                Add Pinyin above Chinese characters
              </label>
            </div>
            <label>
              Names and terms (optional)
              <textarea
                rows={2}
                value={glossary}
                disabled={!!run}
                placeholder={"One per line, e.g.\n林偉 = Lin Wei"}
                onChange={(e) => setGlossary(e.target.value)}
              />
              <span className="hint">Keeps names translated the same way in every chapter.</span>
            </label>
            <button className="link" onClick={() => setShowChapters((s) => !s)}>
              {showChapters ? "Hide chapters" : `Chapters: ${selected.size} of ${book.chapters.length} included`}
            </button>
            {showChapters && (
              <div className="chapters">
                <div className="row">
                  <button className="link" onClick={() => setSelected(new Set(book.chapters.map((c) => c.path)))}>
                    Select all
                  </button>
                  <button className="link" onClick={() => setSelected(new Set())}>
                    Select none
                  </button>
                </div>
                {book.chapters.map((c) => (
                  <label key={c.path} className="check chapter">
                    <input
                      type="checkbox"
                      disabled={!!run}
                      checked={selected.has(c.path)}
                      onChange={(e) => {
                        const next = new Set(selected);
                        if (e.target.checked) next.add(c.path);
                        else next.delete(c.path);
                        setSelected(next);
                      }}
                    />
                    <span className="grow">
                      {c.title}
                      {c.isNav && <em className="muted"> (table of contents)</em>}
                    </span>
                    <span className="muted">{num(c.paragraphs.length)}</span>
                  </label>
                ))}
              </div>
            )}
          </section>

          {/* 3. Translate */}
          <section className="card">
            <h2>3. Translate</h2>
            <div className="stats">
              <div>
                <strong>
                  {num(doneCount)} <span className="of">/ {num(jobs.length)}</span>
                </strong>
                <span className="muted">paragraphs translated</span>
              </div>
              <div>
                <strong>{money(estimate.cost)}</strong>
                <span className="muted">estimated for the rest (~{num(estimate.input + estimate.output)} tokens)</span>
              </div>
              <div>
                <strong>{money(spent)}</strong>
                <span className="muted">spent this session</span>
              </div>
            </div>
            <div className="progress">
              <div style={{ width: `${jobs.length ? (doneCount / jobs.length) * 100 : 0}%` }} />
            </div>

            {!settings.apiKey && <p className="warn">Add your Gemini API key in Settings first.</p>}
            {fatal && <p className="error">Stopped: {fatal}</p>}

            {run ? (
              <div className="running">
                <p>
                  {run.paused ? "Paused" : run.kind === "preview" ? "Translating the preview" : "Translating"} ·{" "}
                  {num(run.done)} of {num(run.total)} done
                  {run.failed > 0 && `, ${num(run.failed)} failed`} · {duration(elapsed)}
                  {eta > 0 && !run.paused && ` · about ${duration(eta)} left`}
                </p>
                {run.status && <p className="muted">{run.status}</p>}
                <div className="row">
                  <button onClick={togglePause}>{run.paused ? "Resume" : "Pause"}</button>
                  <button className="ghost" onClick={stopRun}>
                    Stop
                  </button>
                </div>
                <p className="hint">
                  Keep this tab open{isTouch && " and the screen on"}. If it closes or the phone locks, open the same
                  book again: finished paragraphs are saved and won't be paid for twice.
                </p>
              </div>
            ) : (
              <div className="row">
                <button
                  className="ghost"
                  disabled={!jobs.length || jobs.slice(0, PREVIEW_SIZE).every((j) => translations.has(j.hash))}
                  onClick={() => startRun("preview")}
                >
                  Preview first {PREVIEW_SIZE} paragraphs
                </button>
                <button disabled={!remaining.length} onClick={() => startRun("full")}>
                  {doneCount > 0 && remaining.length ? `Continue (${num(remaining.length)} left)` : "Translate whole book"}
                </button>
                {failures.size > 0 && (
                  <button className="ghost" onClick={() => startRun("retry")}>
                    Retry {num(failures.size)} failed
                  </button>
                )}
              </div>
            )}
          </section>

          {/* 4. Check and download */}
          <section className="card">
            <div className="row spread">
              <h2>4. Check and download</h2>
              <div className="row actions">
                {canShareFiles && isTouch && (
                  <button disabled={building || doneCount === 0} onClick={() => exportBook(true)}>
                    {building ? "Building…" : "Save or share EPUB"}
                  </button>
                )}
                <button
                  className={canShareFiles && isTouch ? "ghost" : ""}
                  disabled={building || doneCount === 0}
                  onClick={() => exportBook()}
                >
                  {building ? "Building…" : "Download EPUB"}
                </button>
              </div>
            </div>
            <p className="muted">
              {remaining.length && doneCount
                ? `The download includes the ${num(doneCount)} paragraphs translated so far; the rest stay in the original language only.`
                : `Saved as “${outputFileName(fileName)}”.`}
            </p>
            <div className="row tabs">
              {(["all", "translated", "pending", "failed"] as const).map((f) => (
                <button
                  key={f}
                  className={filter === f ? "tab active" : "tab"}
                  onClick={() => {
                    setFilter(f);
                    setPage(0);
                  }}
                >
                  {f === "all" ? "All" : f === "translated" ? "Translated" : f === "pending" ? "Not yet" : `Failed (${failures.size})`}
                </button>
              ))}
            </div>
            <div className="paragraphs">
              {pageItems.length === 0 && <p className="muted">Nothing here yet.</p>}
              {pageItems.map((p) => {
                const t = translations.get(p.hash);
                const err = failures.get(p.hash);
                return (
                  <div key={p.index} className="para">
                    <span className="num">{p.index}</span>
                    <div className="grow">
                      <p className={addPinyin && containsChinese(p.text) ? "orig pinyin" : "orig"}>
                        {addPinyin && containsChinese(p.text) ? <PinyinText text={p.text} /> : p.text}
                      </p>
                      {t && <p className="trans">&gt; {t}</p>}
                      {err && <p className="error small">Failed: {err}</p>}
                    </div>
                  </div>
                );
              })}
            </div>
            {pages > 1 && (
              <div className="row pager">
                <button className="ghost" disabled={page === 0} onClick={() => setPage(page - 1)}>
                  Previous
                </button>
                <span className="muted">
                  Page {page + 1} of {pages}
                </span>
                <button className="ghost" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>
                  Next
                </button>
              </div>
            )}
            {doneCount > 0 && !run && (
              <button className="link danger" onClick={forgetTranslations}>
                Delete saved translations for this book
              </button>
            )}
          </section>
        </>
      )}
      <footer className="muted">Your books and key stay on this device. Only paragraph text is sent to Gemini.</footer>
    </div>
  );
}
