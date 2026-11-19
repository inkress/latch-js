/**
 * The browser SDK (LAT-31). One bulk OFREP call with a client key (and a signed context where the flags need one)
 * fills a local store; variations read the store and cost nothing. The store refreshes on an interval with ETag, so
 * an unchanged answer is a 304. A server can hand the first answer to the page (`bootstrap`) so nothing flickers.
 */
import { DEFAULT_BASE_URL, ErrorCode, Reason, SIGNED_CONTEXT_HEADER } from "./types.ts";
import type { EvaluationDetail, FetchLike, JsonPlain, LatchContext, LatchJsOptions } from "./types.ts";
import { flagsFromWire } from "./wire.ts";

export const MIN_REFRESH_MS = 5_000;
export const DEFAULT_REFRESH_MS = 60_000;
const BULK_PATH = "/ofrep/v1/evaluate/flags";

type Guard<T> = (value: unknown) => value is T;
const isBool: Guard<boolean> = (v): v is boolean => typeof v === "boolean";
const isString: Guard<string> = (v): v is string => typeof v === "string";
const isNumber: Guard<number> = (v): v is number => typeof v === "number" && Number.isFinite(v);
const isJson = (v: unknown): v is JsonPlain => v !== undefined;

const failed = <T>(key: string, value: T, code: ErrorCode, details: string): EvaluationDetail<T> => ({ key, value, variant: null, reason: code === ErrorCode.NotReady ? Reason.Default : Reason.Error, errorCode: code, errorDetails: details, metadata: {} });

export class LatchJsClient {
  readonly #options: LatchJsOptions;
  readonly #base: string;
  readonly #fallback: string | null;
  readonly #fetch: FetchLike;
  readonly #listeners = new Set<() => void>();
  #abort = new AbortController();
  /** Bumped by `identify` and `close`: a refresh that started under an older value is stale and its result is dropped. */
  #generation = 0;
  #flags = new Map<string, EvaluationDetail<unknown>>();
  #ready = false;
  #etag: string | null = null;
  #context: LatchContext;
  #signed: LatchJsOptions["signedContext"];
  #timer: ReturnType<typeof setTimeout> | null = null;
  #started: Promise<void> | null = null;
  #version = 0;

  constructor(options: LatchJsOptions) {
    if (options.clientKey.startsWith("srv-")) throw new RangeError("Never put a server key (srv-…) in a browser. Use a browser key (cli-…).");
    this.#options = options;
    this.#base = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#fallback = options.fallbackUrl === undefined ? null : options.fallbackUrl.replace(/\/+$/, "");
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#context = options.context ?? {};
    this.#signed = options.signedContext;
    if (options.bootstrap) {
      const boot = flagsFromWire(options.bootstrap);
      if (boot) {
        this.#flags = boot;
        this.#ready = true;
      }
    }
  }

  /** True once flags are available: from the bootstrap or the first fetch. */
  get ready(): boolean {
    return this.#ready;
  }

  /** Bumps on every change to the flag store; for `useSyncExternalStore`. */
  get version(): number {
    return this.#version;
  }

  /** Fetch the flags and start refreshing. Resolves when the first fetch has finished (it does not reject: errors go to `onError`, and a bootstrap keeps serving). */
  start(): Promise<void> {
    // Restartable after `close()` (React StrictMode unmounts and remounts effects on the same client).
    if (this.#abort.signal.aborted) this.#abort = new AbortController();
    this.#started ??= this.#refresh().then(() => {
      this.#schedule();
    });
    return this.#started;
  }

  /** Change the user (and their signed context), then refetch. */
  async identify(context: LatchContext, signedContext?: LatchJsOptions["signedContext"]): Promise<void> {
    this.#context = context;
    this.#signed = signedContext;
    this.#etag = null;
    this.#generation++;
    await this.#refresh();
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  boolVariation(key: string, fallback: boolean): boolean {
    return this.boolVariationDetail(key, fallback).value;
  }
  stringVariation(key: string, fallback: string): string {
    return this.stringVariationDetail(key, fallback).value;
  }
  numberVariation(key: string, fallback: number): number {
    return this.numberVariationDetail(key, fallback).value;
  }
  jsonVariation(key: string, fallback: JsonPlain): JsonPlain {
    return this.jsonVariationDetail(key, fallback).value;
  }
  boolVariationDetail(key: string, fallback: boolean): EvaluationDetail<boolean> {
    return this.#typed(key, fallback, isBool, "a boolean");
  }
  stringVariationDetail(key: string, fallback: string): EvaluationDetail<string> {
    return this.#typed(key, fallback, isString, "a string");
  }
  numberVariationDetail(key: string, fallback: number): EvaluationDetail<number> {
    return this.#typed(key, fallback, isNumber, "a number");
  }
  jsonVariationDetail(key: string, fallback: JsonPlain): EvaluationDetail<JsonPlain> {
    return this.#typed(key, fallback, isJson, "JSON");
  }

  /** Values of every flag that evaluated without error. */
  allFlags(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, detail] of this.#flags) if (detail.errorCode === null) out[key] = detail.value;
    return out;
  }

  close(): void {
    this.#generation++;
    this.#started = null;
    this.#abort.abort();
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    this.#listeners.clear();
  }

  #typed<T>(key: string, fallback: T, guard: Guard<T>, label: string): EvaluationDetail<T> {
    if (!this.#ready) return failed(key, fallback, ErrorCode.NotReady, "flags have not loaded yet");
    const found = this.#flags.get(key);
    if (!found) return failed(key, fallback, ErrorCode.FlagNotFound, `flag ${key} was not found`);
    if (found.errorCode !== null) return { ...found, value: fallback };
    if (!guard(found.value)) return failed(key, fallback, ErrorCode.TypeMismatch, `flag ${key} does not serve ${label}`);
    return found as EvaluationDetail<T>;
  }

  async #token(): Promise<string | null> {
    const signed = this.#signed;
    if (signed === undefined) return null;
    return typeof signed === "string" ? signed : signed();
  }

  async #post(base: string, body: string, headers: Record<string, string>): Promise<Response> {
    const timeout = AbortSignal.timeout(this.#options.requestTimeoutMs ?? 10_000);
    return this.#fetch(`${base}${BULK_PATH}`, { method: "POST", headers, body, signal: AbortSignal.any([this.#abort.signal, timeout]) });
  }

  async #refresh(): Promise<void> {
    const generation = this.#generation;
    const abort = this.#abort;
    try {
      const token = await this.#token();
      const headers: Record<string, string> = { authorization: `Bearer ${this.#options.clientKey}`, "content-type": "application/json", accept: "application/json" };
      if (token !== null) headers[SIGNED_CONTEXT_HEADER] = token;
      if (this.#etag !== null) headers["if-none-match"] = this.#etag;
      const body = JSON.stringify({ context: this.#context });
      let response: Response | null = null;
      let failure: unknown = null;
      try {
        response = await this.#post(this.#base, body, headers);
      } catch (error) {
        failure = error;
      }
      const retry = response === null || response.status === 429 || response.status >= 500;
      if (retry && this.#fallback !== null && !this.#abort.signal.aborted) {
        try {
          response = await this.#post(this.#fallback, body, headers);
          failure = null;
        } catch (error) {
          failure ??= error;
        }
      }
      if (this.#stale(abort, generation)) return;
      if (response === null) throw failure instanceof Error ? failure : new Error(String(failure));
      if (response.status === 304) return;
      if (response.status === 401 || response.status === 403) throw new Error(`Latch refused the key or the signed context (${String(response.status)})`);
      if (!response.ok) throw new Error(`Latch answered ${String(response.status)}`);
      const parsed = flagsFromWire(await response.json());
      if (this.#stale(abort, generation)) return;
      if (!parsed) throw new Error("the flags answer was not understood");
      this.#flags = parsed;
      this.#ready = true;
      this.#etag = response.headers.get("etag");
      this.#changed();
    } catch (error) {
      if (this.#stale(abort, generation)) return;
      try {
        this.#options.onError?.(error instanceof Error ? error : new Error(String(error)));
      } catch {
        // a reporting callback must not break refreshing
      }
    }
  }

  #stale(abort: AbortController, generation: number): boolean {
    return abort.signal.aborted || generation !== this.#generation;
  }

  #changed(): void {
    this.#version++;
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch {
        // one bad listener must not stop the rest
      }
    }
  }

  #schedule(): void {
    const every = this.#options.refreshMs ?? DEFAULT_REFRESH_MS;
    if (every <= 0 || this.#abort.signal.aborted) return;
    this.#timer = setTimeout(() => {
      void this.#refresh().then(() => {
        this.#schedule();
      });
    }, Math.max(MIN_REFRESH_MS, every));
  }
}

export function createLatchClient(options: LatchJsOptions): LatchJsClient {
  return new LatchJsClient(options);
}
