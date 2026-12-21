import { ApiError, TranslateConfig, TranslateResult, translateText } from "./gemini";

export interface Job {
  hash: string;
  text: string;
}

export interface RunCallbacks {
  onDone(job: Job, result: TranslateResult): void | Promise<void>;
  onFailed(job: Job, error: string): void;
  /** A problem retrying cannot fix (bad key, unknown model): the run stops. */
  onFatal(error: string): void;
  onStatus?(status: string): void;
}

export interface RunOptions {
  concurrency: number;
  maxRetries: number;
  translate?: (cfg: TranslateConfig, text: string, signal: AbortSignal) => Promise<TranslateResult>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });

/** Translates jobs in parallel with retry, a shared cool-down after rate limits, pause and stop. */
export class TranslationRun {
  private queue: Job[];
  private controller = new AbortController();
  private paused = false;
  private resumeWaiters: (() => void)[] = [];
  private cooldownUntil = 0;
  private fatal = false;

  constructor(
    jobs: Job[],
    private cfg: TranslateConfig,
    private callbacks: RunCallbacks,
    private options: RunOptions,
  ) {
    this.queue = [...jobs];
  }

  get isPaused() {
    return this.paused;
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
    this.resumeWaiters.splice(0).forEach((r) => r());
  }

  stop() {
    this.controller.abort();
    this.resume();
  }

  private get stopped() {
    return this.controller.signal.aborted || this.fatal;
  }

  async start() {
    const workers = Array.from({ length: Math.max(1, this.options.concurrency) }, () => this.worker());
    await Promise.all(workers);
  }

  private async worker() {
    const sleep = this.options.sleep ?? defaultSleep;
    const translate = this.options.translate ?? translateText;
    while (!this.stopped) {
      if (this.paused) {
        await new Promise<void>((r) => this.resumeWaiters.push(r));
        continue;
      }
      const job = this.queue.shift();
      if (!job) return;
      let lastError = "";
      let done = false;
      for (let attempt = 1; attempt <= this.options.maxRetries && !this.stopped; attempt++) {
        const wait = this.cooldownUntil - Date.now();
        if (wait > 0) await sleep(wait, this.controller.signal);
        if (this.stopped) break;
        try {
          const result = await translate(this.cfg, job.text, this.controller.signal);
          await this.callbacks.onDone(job, result);
          done = true;
          break;
        } catch (e) {
          if (this.controller.signal.aborted) break;
          const err = e instanceof ApiError ? e : new ApiError(String((e as Error)?.message ?? e), 0, false);
          lastError = err.message;
          if (err.fatal && err.status !== 200) {
            this.fatal = true;
            this.callbacks.onFatal(err.message);
            break;
          }
          if (err.fatal) break; // this paragraph only (e.g. blocked content)
          const backoff = err.retryAfterMs ?? Math.min(2 ** attempt * 1000, 12_000);
          if (err.status === 429) {
            this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + backoff);
            this.callbacks.onStatus?.(`Rate limited by Gemini, waiting ${Math.ceil(backoff / 1000)} s`);
          } else if (attempt < this.options.maxRetries) {
            await sleep(backoff, this.controller.signal);
          }
        }
      }
      if (!done && !this.controller.signal.aborted && !this.fatal) this.callbacks.onFailed(job, lastError);
      if (!done && (this.controller.signal.aborted || this.fatal)) return;
    }
  }
}
