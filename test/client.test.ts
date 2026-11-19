import { afterEach, describe, expect, it, vi } from "vitest";
import { createLatchClient, ErrorCode, Reason } from "../src/index.ts";
import type { FetchLike, LatchJsClient } from "../src/index.ts";

interface Call {
  url: string;
  headers: Record<string, string>;
  body: string | undefined;
}

const open: LatchJsClient[] = [];
afterEach(() => {
  for (const c of open.splice(0)) c.close();
  vi.useRealTimers();
});

const body = (tier: string): string => JSON.stringify({ flags: [{ key: "tier", value: tier, reason: "STATIC" }] });
const flagsBody = (n = 1): string =>
  JSON.stringify({ flags: [{ key: "checkout", value: true, reason: "STATIC", variant: "on", metadata: {} }, { key: "tier", value: n === 1 ? "gold" : "base", reason: "TARGETING_MATCH", variant: "a", metadata: { ruleId: "r1" } }, { key: "limit", value: 25, reason: "STATIC" }, { key: "broken", errorCode: "GENERAL", errorDetails: "boom" }] });

function fake(handler: (call: Call) => Response): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (url, init) => {
      const call: Call = { url, headers: init.headers, body: init.body };
      calls.push(call);
      return Promise.resolve(handler(call));
    },
  };
}
const make = (f: ReturnType<typeof fake>, extra: Record<string, unknown> = {}): LatchJsClient => {
  const client = createLatchClient({ clientKey: "cli-dev-abc", baseUrl: "https://edge.test", fetch: f.fetch, ...extra });
  open.push(client);
  return client;
};

describe("browser SDK", () => {
  it("posts the context to the bulk endpoint with the client key and the signed context, then reads values from the store", async () => {
    const f = fake(() => new Response(flagsBody(), { status: 200, headers: { etag: '"x1"' } }));
    const client = make(f, { context: { targetingKey: "u1", plan: "pro" }, signedContext: "tok.en.sig" });
    expect(client.boolVariation("checkout", false)).toBe(false);
    expect(client.boolVariationDetail("checkout", false).errorCode).toBe(ErrorCode.NotReady);
    await client.start();
    expect(f.calls[0]?.url).toBe("https://edge.test/ofrep/v1/evaluate/flags");
    expect(f.calls[0]?.headers["authorization"]).toBe("Bearer cli-dev-abc");
    expect(f.calls[0]?.headers["x-latch-signed-context"]).toBe("tok.en.sig");
    expect(JSON.parse(f.calls[0]?.body ?? "")).toEqual({ context: { targetingKey: "u1", plan: "pro" } });
    expect(client.boolVariation("checkout", false)).toBe(true);
    expect(client.stringVariationDetail("tier", "none")).toMatchObject({ value: "gold", variant: "a", reason: Reason.TargetingMatch, metadata: { ruleId: "r1" } });
    expect(client.numberVariation("limit", 0)).toBe(25);
    expect(client.boolVariationDetail("limit", false)).toMatchObject({ value: false, errorCode: ErrorCode.TypeMismatch });
    expect(client.boolVariationDetail("nope", true)).toMatchObject({ value: true, errorCode: ErrorCode.FlagNotFound });
    expect(client.boolVariationDetail("broken", true)).toMatchObject({ value: true, errorCode: ErrorCode.General });
    expect(client.allFlags()).toEqual({ checkout: true, tier: "gold", limit: 25 });
  });

  it("serves a bootstrap at once, with no request until start, then refreshes", async () => {
    const f = fake(() => new Response(flagsBody(2), { status: 200 }));
    const client = make(f, { bootstrap: JSON.parse(flagsBody(1)) as { flags: unknown[] } });
    expect(client.ready).toBe(true);
    expect(client.stringVariation("tier", "none")).toBe("gold");
    expect(f.calls).toHaveLength(0);
    const seen: number[] = [];
    client.subscribe(() => seen.push(client.version));
    await client.start();
    expect(client.stringVariation("tier", "none")).toBe("base");
    expect(seen).toEqual([1]);
  });

  it("refreshes on an interval with If-None-Match and keeps flags on 304", async () => {
    vi.useFakeTimers();
    const f = fake((call) => (call.headers["if-none-match"] === '"x1"' ? new Response(null, { status: 304 }) : new Response(flagsBody(), { status: 200, headers: { etag: '"x1"' } })));
    const client = make(f, { refreshMs: 10_000 });
    await client.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]?.headers["if-none-match"]).toBe('"x1"');
    expect(client.boolVariation("checkout", false)).toBe(true);
    client.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.calls).toHaveLength(2);
  });

  it("a failed refresh reports the error and keeps the last flags; a refused signed context says so", async () => {
    let status = 200;
    const errors: string[] = [];
    const f = fake(() => (status === 200 ? new Response(flagsBody(), { status }) : new Response("x", { status })));
    const client = make(f, { onError: (e: Error) => errors.push(e.message) });
    await client.start();
    status = 401;
    await client.identify({ targetingKey: "u2" }, "bad.token.x");
    expect(errors[0]).toMatch(/refused.*401/);
    status = 503;
    await client.identify({ targetingKey: "u3" });
    expect(errors[1]).toContain("503");
    expect(client.boolVariation("checkout", false)).toBe(true);
  });

  it("calls a signedContext function before each fetch, and falls back to the origin", async () => {
    let n = 0;
    const f = fake((call) => (call.url.startsWith("https://edge.test") ? new Response("down", { status: 503 }) : new Response(flagsBody(), { status: 200 })));
    const client = make(f, { fallbackUrl: "https://origin.test/api", signedContext: () => `t${String(++n)}` });
    await client.start();
    expect(f.calls.map((c) => c.url)).toEqual(["https://edge.test/ofrep/v1/evaluate/flags", "https://origin.test/api/ofrep/v1/evaluate/flags"]);
    expect(f.calls[1]?.headers["x-latch-signed-context"]).toBe("t1");
    await client.identify({ targetingKey: "x" }, () => "t2");
    expect(f.calls[2]?.headers["x-latch-signed-context"]).toBe("t2");
  });

  it("identify drops a slower answer for the previous user", async () => {
    const releases: (() => void)[] = [];
    const f: ReturnType<typeof fake> = { calls: [], fetch: (url, init) => {
      f.calls.push({ url, headers: init.headers, body: init.body });
      const user = (JSON.parse(init.body ?? "{}") as { context: { targetingKey: string } }).context.targetingKey;
      const answer = new Response(body(user === "old" ? "old-tier" : "new-tier"), { status: 200, headers: { etag: `"${user}"` } });
      return user === "old" ? new Promise((resolve) => releases.push(() => { resolve(answer); })) : Promise.resolve(answer);
    } };
    const client = make(f, { context: { targetingKey: "old" } });
    const first = client.start();
    await client.identify({ targetingKey: "new" });
    expect(client.stringVariation("tier", "none")).toBe("new-tier");
    releases[0]?.();
    await first;
    expect(client.stringVariation("tier", "none")).toBe("new-tier");
    await client.identify({ targetingKey: "new" });
    expect(f.calls.at(-1)?.headers["if-none-match"]).toBeUndefined();
  });

  it("can be started again after close", async () => {
    const f = fake(() => new Response(flagsBody(), { status: 200 }));
    const client = make(f);
    await client.start();
    client.close();
    await client.start();
    expect(f.calls).toHaveLength(2);
    expect(client.boolVariation("checkout", false)).toBe(true);
  });

  it("refuses a server key", () => {
    expect(() => createLatchClient({ clientKey: "srv-dev-abc" })).toThrow(/server key/);
  });
});
