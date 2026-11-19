/** Public types of the browser SDK. Values are plain JSON. */

export type JsonPlain = null | boolean | number | string | readonly JsonPlain[] | { readonly [key: string]: JsonPlain };
export type LatchContext = { readonly [attribute: string]: unknown };

export const Reason = { Static: "STATIC", TargetingMatch: "TARGETING_MATCH", Split: "SPLIT", Disabled: "DISABLED", Error: "ERROR", Default: "DEFAULT" } as const;
export type Reason = (typeof Reason)[keyof typeof Reason];

export const ErrorCode = {
  FlagNotFound: "FLAG_NOT_FOUND",
  TargetingKeyMissing: "TARGETING_KEY_MISSING",
  InvalidContext: "INVALID_CONTEXT",
  ParseError: "PARSE_ERROR",
  General: "GENERAL",
  TypeMismatch: "TYPE_MISMATCH",
  NotReady: "PROVIDER_NOT_READY",
  Unauthorized: "UNAUTHORIZED",
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface EvaluationDetail<T> {
  readonly key: string;
  readonly value: T;
  readonly variant: string | null;
  readonly reason: Reason;
  readonly errorCode: ErrorCode | null;
  readonly errorDetails: string | null;
  readonly metadata: Readonly<Record<string, string | number | boolean>>;
}

/** What a server renders into the page: the OFREP bulk answer `{flags: [...]}` (from `@latch/node`'s `bootstrap`). */
export interface Bootstrap {
  readonly flags: readonly unknown[];
}

export type FetchLike = (input: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<Response>;

export interface LatchJsOptions {
  /** A browser key (`cli-…`) or mobile key (`mob-…`). Safe to ship. */
  readonly clientKey: string;
  readonly baseUrl?: string;
  /** Tried when the edge answers 429, 5xx or does not answer. */
  readonly fallbackUrl?: string;
  /** The user. Attributes here are unsigned: a flag that `requires_signed_context` ignores them. */
  readonly context?: LatchContext;
  /** A token from your server's `signContext`. A function is called again before each refresh, so it can fetch a new one. */
  readonly signedContext?: string | (() => string | Promise<string>);
  /** Flags the server already evaluated: used at once, so there is no flicker. The first fetch then refreshes them. */
  readonly bootstrap?: Bootstrap;
  /** How often to look for changes, with ETag (default 60 000 ms, 0 turns it off, minimum 5 000). */
  readonly refreshMs?: number;
  readonly requestTimeoutMs?: number;
  readonly fetch?: FetchLike;
  readonly onError?: (error: Error) => void;
}

export const DEFAULT_BASE_URL = "https://latch-edge.inkress.com";
export const SIGNED_CONTEXT_HEADER = "x-latch-signed-context";
