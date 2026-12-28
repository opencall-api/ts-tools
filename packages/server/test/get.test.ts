// @feature FEAT-GET-REGISTRY FEAT-GET-ROUTING FEAT-GET-CACHING
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod/v4";
import { buildRegistry, buildRegistryFromModules, type ModuleEntry, type ModuleMeta } from "../src/registry.ts";
import { formatGetResponse, handleGet, matchGet } from "../src/get.ts";
import { defineError, type OperationModule, type OperationResult, type RegistryEntry } from "@opencall/types";

const NotFound = defineError({ code: "ITEM_NOT_FOUND", httpStatus: 200, message: "No item", retryable: false });

const s1 = z.string().meta({ id: "ItemId" });
let price = 10;
let runs = 0;

function mod(
  args: z.ZodType,
  handler: (args: any, ctx: any) => Promise<OperationResult>,
  extra: object = {},
): OperationModule {
  return { args, result: z.any(), handler: handler as OperationModule["handler"], ...extra };
}

const item = mod(z.object({ itemId: z.string(), locale: z.string().optional() }), async ({ itemId }) => {
  runs++;
  if (itemId === "missing") throw new NotFound();
  if (itemId === "slow") return { state: "accepted", location: { uri: "/ops/abc" } };
  if (itemId === "bigint") return { state: "complete", result: 1n };
  if (itemId === "both") return { state: "complete", result: 1, location: { uri: "x", auth: { credentialType: "otk", credential: "s" } } };
  if (itemId === "file") return { state: "complete", location: { uri: "https://cdn.example.com/f" } };
  return { state: "complete", result: { itemId, price } };
});
const me = mod(z.object({}), async (_, user) => ({ state: "complete", result: { user } }));

const entries: ModuleEntry[] = [
  { module: item, meta: { op: "catalog.getItem:v1", cache: "public", cacheTtl: 300, get: ["itemId"] } },
  { module: me, meta: { op: "account.me:v1", cache: "private", cacheTtl: 60, security: "me:read", get: [] } },
  { module: item, meta: { op: "catalog.live:v1", security: "x", get: ["itemId"] } },
  { module: item, meta: { op: "orders.cancel:v1", flags: "sideEffecting" } },
  { module: item, meta: { op: "old.item:v1", sunset: "2020-01-01", replacement: "catalog.getItem:v1" } },
];
const built = buildRegistryFromModules(entries, { endpoints: ["rpc", "path"] });

const match = (url: string, method = "GET") => matchGet({ method, url }, built.registry);
function refused(url: string, method = "GET") {
  const m = match(url, method);
  if (m.kind !== "error") throw new Error(`expected a refusal, got ${m.kind}`);
  expect(m.response.headers["Cache-Control"]).toBe("no-store");
  return m.response;
}

describe("matchGet", () => {
  test("reads arguments in order", () => {
    const m = match("/ops/catalog/getItem/v1/456");
    expect(m).toMatchObject({ kind: "match", args: { itemId: "456" }, entry: { op: "catalog.getItem:v1" } });
    expect(match("https://h/ops/account/me/v1")).toMatchObject({ kind: "match", args: {} });
  });

  test("splits before decoding, and decodes once", () => {
    expect(match("/ops/catalog/getItem/v1/a%2Fb")).toMatchObject({ args: { itemId: "a/b" } });
    expect(match("/ops/catalog/getItem/v1/a%252Fb")).toMatchObject({ args: { itemId: "a%2Fb" } });
    expect(match("/ops/catalog/getItem/v1/%C3%A9%20x")).toMatchObject({ args: { itemId: "é x" } });
  });

  test("an argument can look like a version", () => {
    expect(match("/ops/catalog/getItem/v1/v1")).toMatchObject({ args: { itemId: "v1" } });
  });

  test("leaves polling, chunks and other routes alone", () => {
    for (const url of ["/ops/abc", "/ops/v1", "/ops/abc/chunks?cursor=x", "/call", "/", "/opsx/a/v1"]) {
      expect(match(url).kind).toBe("none");
    }
    expect(match("/ops/catalog/getItem/v1", "POST").kind).toBe("none");
    expect(match("/ops/catalog/getItem/v1/1", "OPTIONS").kind).toBe("none");
  });

  test.each([
    ["too few arguments", "/ops/catalog/getItem/v1"],
    ["too many arguments", "/ops/catalog/getItem/v1/1/2"],
    ["trailing slash", "/ops/catalog/getItem/v1/"],
    ["trailing slash, no arguments", "/ops/account/me/v1/"],
    ["encoded dots", "/ops/catalog/getItem/v1/%2E%2E"],
    ["raw dot", "/ops/catalog/getItem/v1/."],
    ["bad percent-encoding", "/ops/catalog/getItem/v1/%zz"],
    ["bad UTF-8", "/ops/catalog/getItem/v1/%FF"],
    ["query string", "/ops/catalog/getItem/v1/1?a=b"],
    ["empty query string", "/ops/catalog/getItem/v1/1?"],
    ["unknown operation", "/ops/no/such/v1/1"],
    ["dotted alias", "/ops/catalog.getItem/v1/1"],
    ["empty name segment", "/ops//catalog/getItem/v1/1"],
    ["arguments on a POST-only operation", "/ops/orders/cancel/v1/1"],
  ])("400 for %s", (_, url) => {
    expect(refused(url).status).toBe(400);
  });

  test("405 names the methods that do work", () => {
    expect(refused("/ops/orders/cancel/v1")).toMatchObject({ status: 405, headers: { Allow: "POST" } });
    expect(refused("/ops/catalog/getItem/v1/1", "POST")).toMatchObject({ status: 405, headers: { Allow: "GET, HEAD" } });
    expect(refused("/ops/orders/cancel/v1/1", "POST").status).toBe(400);
  });

  test("410 after sunset", () => {
    const r = refused("/ops/old/item/v1");
    expect(r.status).toBe(410);
    expect(JSON.parse(r.body!).error.code).toBe("OP_REMOVED");
  });
});

describe("over HTTP", () => {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const r = await handleGet(req, built, {
        credentialHeaders: ["Cookie"],
        authorize: (_, requestId) => {
          const user = req.headers.get("authorization");
          return user
            ? { ok: true, context: user }
            : { ok: false, error: { status: 401, body: { requestId, state: "error", error: { code: "AUTH_REQUIRED", message: "" } } } };
        },
      });
      return r ? new Response(r.body, r) : new Response("other", { status: 404 });
    },
  });
  afterAll(() => void server.stop(true));
  const get = (path: string, init?: RequestInit) => fetch(new URL(path, server.url), init);

  test("caches a public result, revalidates it, and notices a change", async () => {
    price = 10;
    const a = await get("/ops/catalog/getItem/v1/1");
    expect(a.status).toBe(200);
    expect(a.headers.get("cache-control")).toBe("public, max-age=300");
    expect(a.headers.get("vary")).toBeNull();
    const etag = a.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"sha256:[0-9a-f]{64}"$/);
    expect(await a.json()).toMatchObject({ state: "complete", result: { itemId: "1", price: 10 } });

    const b = await get("/ops/catalog/getItem/v1/1", { headers: { "If-None-Match": `"other", ${etag}` } });
    expect(b.status).toBe(304);
    expect(b.headers.get("etag")).toBe(etag);
    expect(b.headers.get("cache-control")).toBe("public, max-age=300");
    expect(await b.text()).toBe("");

    price = 11;
    const c = await get("/ops/catalog/getItem/v1/1", { headers: { "If-None-Match": etag } });
    expect(c.status).toBe(200);
    expect(c.headers.get("etag")).not.toBe(etag);
  });

  test("HEAD matches GET, with no body", async () => {
    const [g, h] = [await get("/ops/catalog/getItem/v1/1"), await get("/ops/catalog/getItem/v1/1", { method: "HEAD" })];
    expect(h.status).toBe(200);
    expect(h.headers.get("etag")).toBe(g.headers.get("etag"));
    expect(await h.text()).toBe("");
  });

  test("private results need credentials and vary by them", async () => {
    const no = await get("/ops/account/me/v1");
    expect(no.status).toBe(401);
    expect(no.headers.get("cache-control")).toBe("no-store");
    const yes = await get("/ops/account/me/v1", { headers: { Authorization: "Bearer a" } });
    expect(await yes.json()).toMatchObject({ result: { user: "Bearer a" } });
    expect(yes.headers.get("cache-control")).toBe("private, max-age=60");
    expect(yes.headers.get("vary")).toBe("Authorization, Cookie");
  });

  test.each([
    ["domain error", "/ops/catalog/getItem/v1/missing", 200],
    ["unserializable result", "/ops/catalog/getItem/v1/bigint", 500],
    ["result with a location", "/ops/catalog/getItem/v1/both", 200],
    ["202", "/ops/catalog/getItem/v1/slow", 202],
    ["303", "/ops/catalog/getItem/v1/file", 303],
  ])("%s is no-store, without an ETag", async (_, path, status) => {
    const r = await get(path, { redirect: "manual", headers: { "If-None-Match": "*" } });
    expect(r.status).toBe(status);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("etag")).toBeNull();
    if (status === 303) expect(r.headers.get("location")).toBe("https://cdn.example.com/f");
  });

  test("an operation without a cache block is no-store", async () => {
    const r = await get("/ops/catalog/live/v1/1", { headers: { Authorization: "x" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
  });
});

describe("formatGetResponse", () => {
  const entry = built.registry.operations[0]!;
  const ok = (result: unknown, meta?: Record<string, unknown>, e: RegistryEntry = entry) =>
    formatGetResponse(e, { status: 200, body: { requestId: crypto.randomUUID(), state: "complete", result, ...(meta && { meta }) } }, { method: "GET" });

  test("ETag ignores requestId, meta and key order, but not values", () => {
    const a = ok({ b: 1, a: [1, { d: null, c: "x" }] }, { durationMs: 1 }).headers["ETag"];
    expect(ok({ a: [1, { c: "x", d: null }], b: 1 }, { durationMs: 2 }).headers["ETag"]).toBe(a);
    expect(ok({ a: [1, { c: "x" }], b: 1 }).headers["ETag"]).not.toBe(a);
  });

  test("a public response leaves out meta.tenantId", () => {
    expect(JSON.parse(ok({}, { op: "x", tenantId: "t1" }).body!).meta).toEqual({ op: "x" });
  });

  test("max-age stops at the sunset date", () => {
    const tomorrow = new Date(Date.now() + 100_000).toISOString();
    const age = (e: RegistryEntry) => Number(ok({}, undefined, e).headers["Cache-Control"]!.split("max-age=")[1]);
    expect(age({ ...entry, sunset: tomorrow })).toBeLessThanOrEqual(100);
    expect(age({ ...entry, sunset: "2099-01-01" })).toBe(300);
  });

  test("Vary names headers from cache.vary, not arguments", () => {
    const e = { ...entry, cache: { ...entry.cache!, vary: ["args.locale", "Accept-Language"] } };
    expect(ok({}, undefined, e).headers["Vary"]).toBe("Accept-Language");
  });
});

describe("registry checks", () => {
  const s = z.string();
  const build = (meta: Partial<ModuleMeta>, args: z.ZodType = z.object({ id: s }), extra: object = {}, endpoints: ("rpc" | "path")[] = ["rpc", "path"]) =>
    () => buildRegistryFromModules([{ module: mod(args, async () => ({ state: "complete" }), extra), meta: { op: "a.b:v1", get: ["id"], ...meta } }], { endpoints });

  test("publishes the get block", () => {
    expect(build({})().registry.operations[0]!.get).toEqual({ path: ["id"] });
    expect(build({ get: [] }, z.object({}))().registry.operations[0]!.get).toEqual({ path: [] });
    expect(build({ get: undefined })().registry.operations[0]).not.toHaveProperty("get");
  });

  test("accepts string enums and optional arguments", () => {
    expect(build({ get: ["id", "l"] }, z.object({ id: z.enum(["a", "b"]), l: z.union([s, z.literal("x")]).optional() }))).not.toThrow();
  });

  test.each<[string, () => unknown, RegExp]>([
    ["side effects", build({ flags: "sideEffecting" }), /side-effecting/],
    ["async", build({ execution: "async" }), /executionModel/],
    ["no path endpoint", build({}, undefined, {}, ["rpc"]), /endpoints/],
    ["required media", build({}, undefined, { mediaSchema: [{ name: "f", required: true }] }), /media/],
    ["missing required argument", build({ get: [] }), /leaves out/],
    ["unknown argument", build({ get: ["id", "x"] }), /not an argument/],
    ["repeated argument", build({ get: ["id", "id"] }), /twice/],
    ["number", build({}, z.object({ id: z.number() })), /more than strings/],
    ["string or number", build({}, z.object({ id: z.union([s, z.number()]) })), /more than strings/],
    ["number piped to string", build({}, z.object({ id: z.number().pipe(z.coerce.string()) })), /more than strings/],
    ["bad ttl", build({ cache: "public", cacheTtl: "5m" as any }), /whole number/],
    ["sensitive argument", build({ telemetry: { spanName: "x", sensitive: ["other", "id"] } }), /sensitive/],
    ["public with scopes", build({ cache: "public", security: "a:b" }), /authScopes/],
    ["public with requiresAuth", build({ cache: "public" }, undefined, { requiresAuth: true }), /requiresAuth/],
    ["implicit scope", build({ cache: "server" }), /explicit cache scope/],
    ["ambiguous name, even without get", build({ op: "a.v1:v1", get: undefined }), /looks like a version/],
  ])("refuses %s", (_, run, message) => {
    expect(run).toThrow(message);
  });

  test("a version-like name is fine without the path endpoint", () => {
    expect(build({ op: "a.v1:v1", get: undefined }, undefined, {}, ["rpc"])).not.toThrow();
  });
});

describe("tags", () => {
  test("a string schema with an id is still a string", () => {
    const { registry } = buildRegistryFromModules(
      [{ module: mod(z.object({ id: s1 }), async () => ({ state: "complete" })), meta: { op: "a.b:v1", get: ["id"] } }],
      { endpoints: ["path"] },
    );
    expect(registry.operations[0]!.get).toEqual({ path: ["id"] });
  });

  test("scopes below a bare tag stop a public GET, at runtime and in the generator", async () => {
    const dir = mkdtempSync(join(import.meta.dir, "tmp-"));
    try {
      const file = (security: string) => `/**\n * @op orders.getItem:v1\n * @cache public\n * @cacheTtl 0\n * @ttl 3600\n * @get itemId\n * @deprecated\n * @security${security}\n */\nimport { z } from "zod/v4"\nexport const args = z.object({ itemId: z.string() })\nexport const handler = async () => ({ state: "complete" })\n`;
      writeFileSync(join(dir, "a.ts"), file(" orders:read"));
      await expect(buildRegistry({ opsDir: dir, endpoints: ["path"] })).rejects.toThrow(/authScopes must be empty/);
      const out = join(dir, "out.txt");
      const cli = join(import.meta.dir, "../src/cli/generate-server-registry.ts");
      expect(Bun.spawnSync(["bun", cli, "--ops", dir, "--out", out]).exitCode).toBe(0);
      const text = readFileSync(out, "utf-8");
      expect(text).toContain('security: "orders:read"');
      expect(text).toContain("cacheTtl: 0,");
      writeFileSync(join(dir, "a.ts"), file(""));
      await expect(buildRegistry({ opsDir: dir, endpoints: ["path"] })).rejects.toThrow(/@security has no scopes/);
      expect(Bun.spawnSync(["bun", cli, "--ops", dir, "--out", out]).exitCode).toBe(1);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });

  test("the registry generator emits get", () => {
    const dir = mkdtempSync(join(tmpdir(), "opencall-"));
    try {
      writeFileSync(join(dir, "a.ts"), "/**\n * @op a.b:v1\n * @get id locale\n */\n");
      writeFileSync(join(dir, "b.ts"), "/**\n * @op a.c:v1\n * @get\n * @timeout 5\n */\n");
      const out = join(dir, "out.txt");
      const cli = join(import.meta.dir, "../src/cli/generate-server-registry.ts");
      const run = Bun.spawnSync(["bun", cli, "--ops", dir, "--out", out]);
      expect(run.exitCode).toBe(0);
      const text = readFileSync(out, "utf-8");
      expect(text).toContain('get: ["id","locale"]');
      expect(text).toContain("get: [],");
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
