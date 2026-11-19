import { ErrorCode, Reason } from "./types.ts";
import type { EvaluationDetail, JsonPlain } from "./types.ts";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const REASONS: readonly string[] = Object.values(Reason);
const CODES: readonly string[] = Object.values(ErrorCode);

/** One OFREP flag body, checked: nothing from the network is trusted untyped. */
export function detailFromWire(body: unknown): EvaluationDetail<unknown> | null {
  if (!isRecord(body) || typeof body["key"] !== "string" || body["key"] === "") return null;
  const key = body["key"];
  const metadata: Record<string, string | number | boolean> = {};
  if (isRecord(body["metadata"])) for (const [name, value] of Object.entries(body["metadata"])) if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") metadata[name] = value;
  if (typeof body["errorCode"] === "string") {
    const code = CODES.includes(body["errorCode"]) ? (body["errorCode"] as ErrorCode) : ErrorCode.General;
    return { key, value: null, variant: null, reason: Reason.Error, errorCode: code, errorDetails: typeof body["errorDetails"] === "string" ? body["errorDetails"] : null, metadata };
  }
  const reason = typeof body["reason"] === "string" && REASONS.includes(body["reason"]) ? (body["reason"] as Reason) : Reason.Static;
  return { key, value: (body["value"] ?? null) as JsonPlain, variant: typeof body["variant"] === "string" ? body["variant"] : null, reason, errorCode: null, errorDetails: null, metadata };
}

/** A bulk answer `{flags: [...]}` as a map; items that are not valid flags are dropped. */
export function flagsFromWire(body: unknown): Map<string, EvaluationDetail<unknown>> | null {
  if (!isRecord(body) || !Array.isArray(body["flags"])) return null;
  const out = new Map<string, EvaluationDetail<unknown>>();
  for (const item of body["flags"] as unknown[]) {
    const detail = detailFromWire(item);
    if (detail) out.set(detail.key, detail);
  }
  return out;
}
