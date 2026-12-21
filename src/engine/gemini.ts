const API = "https://generativelanguage.googleapis.com/v1beta";

export interface TranslateConfig {
  apiKey: string;
  model: string;
  source: string;
  target: string;
  /** Glossary lines like "Lin Wei = Lin Wei", passed to the model as fixed terms. */
  glossary?: string;
  timeoutMs?: number;
}

export interface TranslateResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    /** Retrying cannot help (bad key, unknown model, blocked content). */
    public fatal: boolean,
    public retryAfterMs?: number,
  ) {
    super(message);
  }
}

export function buildPrompt(cfg: Pick<TranslateConfig, "source" | "target" | "glossary">, text: string) {
  const source =
    cfg.source === "Auto Detect"
      ? "Detect the source language automatically."
      : `The source language is ${cfg.source}.`;
  const traditional = cfg.target.startsWith("Chinese (Traditional")
    ? "- Write only formal Traditional Chinese using Taiwan-standard characters.\n- Never output Simplified Chinese characters.\n"
    : "";
  const glossary = cfg.glossary?.trim()
    ? `- Always use these fixed translations for names and terms:\n${cfg.glossary
        .trim()
        .split("\n")
        .map((l) => `  ${l.trim()}`)
        .join("\n")}\n`
    : "";
  return `Translate the following paragraph into natural, fluent ${cfg.target}.

${source}

Rules:
- Keep the meaning accurate and complete.
- Use natural ${cfg.target} phrasing, not a literal word-for-word translation.
- Do not summarize, shorten, censor, or add commentary.
- Preserve names, numbers, dialogue, and punctuation appropriately.
- Return only the translated paragraph, with no label, notes, quotation marks, or Pinyin.
${traditional}${glossary}
Paragraph:
${text}`;
}

/** Models that accept thinkingConfig.thinkingLevel (Gemini 3 family). Others get no thinking field. */
function thinkingFor(model: string) {
  if (/gemini-3/.test(model)) return { thinkingConfig: { thinkingLevel: "minimal" } };
  if (/gemini-2\.5-flash/.test(model)) return { thinkingConfig: { thinkingBudget: 0 } };
  return {};
}

const noThinking = new Set<string>();

function parseRetryDelay(body: unknown, header: string | null): number | undefined {
  if (header) {
    const secs = Number(header);
    if (!Number.isNaN(secs)) return secs * 1000;
  }
  const details = (body as { error?: { details?: { retryDelay?: string }[] } })?.error?.details;
  const delay = details?.find((d) => d.retryDelay)?.retryDelay;
  const m = delay?.match(/([\d.]+)s/);
  return m ? Number(m[1]) * 1000 : undefined;
}

export async function translateText(
  cfg: TranslateConfig,
  text: string,
  signal?: AbortSignal,
): Promise<TranslateResult> {
  const useThinking = !noThinking.has(cfg.model);
  const payload = {
    contents: [{ parts: [{ text: buildPrompt(cfg, text) }] }],
    generationConfig: useThinking ? thinkingFor(cfg.model) : {},
  };
  const timeout = AbortSignal.timeout(cfg.timeoutMs ?? 90_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let response: Response;
  try {
    response = await fetch(`${API}/models/${encodeURIComponent(cfg.model)}:generateContent`, {
      method: "POST",
      headers: { "x-goog-api-key": cfg.apiKey, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: combined,
    });
  } catch (e) {
    if (signal?.aborted) throw e;
    throw new ApiError(`Network error: ${(e as Error).message}`, 0, false);
  }

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const message: string = body?.error?.message ?? response.statusText;
    if (response.status === 400 && useThinking && /thinking/i.test(message)) {
      noThinking.add(cfg.model);
      return translateText(cfg, text, signal);
    }
    const retryable = [408, 429, 500, 502, 503, 504].includes(response.status);
    throw new ApiError(
      `${response.status}: ${message}`,
      response.status,
      !retryable,
      parseRetryDelay(body, response.headers.get("retry-after")),
    );
  }

  const usage = body?.usageMetadata ?? {};
  const candidate = body?.candidates?.[0];
  const out = (candidate?.content?.parts ?? [])
    .map((p: { text?: string; thought?: boolean }) => (p.thought ? "" : p.text ?? ""))
    .join("")
    .trim();
  if (!out) {
    const reason = candidate?.finishReason ?? body?.promptFeedback?.blockReason ?? "empty response";
    throw new ApiError(`Gemini returned no translation (${reason}).`, 200, reason !== "empty response");
  }
  return {
    text: out,
    inputTokens: usage.promptTokenCount ?? 0,
    outputTokens: (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0),
  };
}

export interface ModelInfo {
  id: string;
  name: string;
}

export async function listModels(apiKey: string): Promise<ModelInfo[]> {
  const models: ModelInfo[] = [];
  let pageToken = "";
  do {
    const url = `${API}/models?pageSize=200${pageToken ? `&pageToken=${pageToken}` : ""}`;
    const res = await fetch(url, { headers: { "x-goog-api-key": apiKey } });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new ApiError(body?.error?.message ?? res.statusText, res.status, true);
    for (const m of body.models ?? []) {
      if (!m.supportedGenerationMethods?.includes("generateContent")) continue;
      const id = String(m.name).replace(/^models\//, "");
      if (!id.startsWith("gemini")) continue;
      models.push({ id, name: m.displayName ?? id });
    }
    pageToken = body.nextPageToken ?? "";
  } while (pageToken);
  return models.sort((a, b) => a.id.localeCompare(b.id));
}

/** Rough token estimate for cost preview: ~1 token per Hanzi/kana/hangul, ~4 characters per token otherwise. */
export function estimateTokens(text: string) {
  const cjk = text.match(/[぀-ヿ㐀-䶿一-鿿가-힯豈-﫿]/g)?.length ?? 0;
  return Math.ceil(cjk + (text.length - cjk) / 4);
}
