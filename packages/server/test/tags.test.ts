import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJSDoc } from "../src/jsdoc.ts";
import { buildRegistry, buildRegistryFromModules } from "../src/registry.ts";

// Inside the package, so that the operation files can resolve zod.
const dir = mkdtempSync(join(import.meta.dir, "tmp-"));
afterAll(() => rmSync(dir, { recursive: true }));

const cli = join(import.meta.dir, "../src/cli/generate-server-registry.ts");
let count = 0;

/** Write one operation file per tag list, each in the same new directory. */
function project(...operations: string[][]) {
  const root = join(dir, String(count++));
  const opsDir = join(root, "operations");
  mkdirSync(opsDir, { recursive: true });
  operations.forEach((tags, i) =>
    writeFileSync(
      join(opsDir, `op${i}.ts`),
      `/**\n${tags.map((t) => ` * @${t}`).join("\n")}\n */\nimport { z } from "zod/v4";\nexport const args = z.object({ id: z.string() });\nexport const result = z.object({});\nexport const handler = async () => ({ state: "complete" });\n`,
    ),
  );
  const out = join(root, "generated.ts");
  return { opsDir, out, generate: () => Bun.spawnSync(["bun", cli, "--ops", opsDir, "--out", out]) };
}

describe("a tag with no value", () => {
  test.each(["security orders:read", "flags sideEffecting", "cache private"])("does not take @%s as its value", (next) => {
    const [name, value] = next.split(" ");
    for (const eol of ["\n", "\r\n"]) {
      const tags = parseJSDoc(["/**", " * @op a.b:v1", " * @deprecated", ` * @${next}`, " */"].join(eol));
      expect(tags).toEqual({ op: "a.b:v1", deprecated: "", [name!]: value! });
    }
  });

  test("leaves the scopes below it in the registry", async () => {
    const p = project(["op a.b:v1", "deprecated", "security orders:read"]);
    const { registry } = await buildRegistry({ opsDir: p.opsDir });
    expect(registry.operations[0]!.authScopes).toEqual(["orders:read"]);
    expect(p.generate().exitCode).toBe(0);
    expect(readFileSync(p.out, "utf-8")).toContain('security: "orders:read"');
  });

  test("is an error on @security", async () => {
    const p = project(["op a.b:v1", "security", "cache public"]);
    await expect(buildRegistry({ opsDir: p.opsDir })).rejects.toThrow(/@security has no scopes/);
    expect(p.generate().exitCode).toBe(1);
  });
});

test("a cache ttl has to be whole seconds", async () => {
  const p = project(["op a.b:v1", "cache public", "cacheTtl 5m"]);
  await expect(buildRegistry({ opsDir: p.opsDir })).rejects.toThrow(/whole number of seconds, got "5m"/);
  expect(p.generate().exitCode).toBe(1);
});

test("comma-separated values keep every item", async () => {
  const { opsDir } = project([
    "op a.b:v1",
    "execution stream",
    "stream transports=wss,mqtt encodings=json, protobuf ttl=60 frameIntegrity=true",
    "telemetry span=x attrs=a,b sensitive=id,locale sensitive=c",
  ]);
  const [entry] = (await buildRegistry({ opsDir })).registry.operations;
  expect(entry!.stream).toEqual({ supportedTransports: ["wss", "mqtt"], supportedEncodings: ["json", "protobuf"], ttlSeconds: 60, frameIntegrity: true });
  expect(entry!.telemetry).toEqual({ spanName: "x", attributes: ["a", "b"], sensitive: ["id", "locale", "c"] });
});

test("the generated registry is the same as the one built at runtime", async () => {
  const p = project(
    ["op a.cached:v1", "cache public", "cacheTtl 0", "ttl 3600", "cacheVary Accept-Language", "cacheTags x,y"],
    ["op a.write:v1", "flags sideEffecting", "security w:a", "security w:b", "idempotency required ttl=60 header=X-Key"],
    ["op a.watch:v1", "execution stream", "stream transports=wss,mqtt encodings=json ttl=60", "telemetry span=w sensitive=id,x"],
    ["op a.report:v1", "execution async", "ttl 900", "flags sideEffecting deprecated", "sunset 2099-01-01", "replacement a.report:v2"],
    ["op a.slow:v1", "timeout 100", "onTimeout escalate", "cache none", "idempotency ttl=5"],
  );
  expect(p.generate().exitCode).toBe(0);
  const { operationEntries } = await import(p.out);
  const generated = buildRegistryFromModules(operationEntries).registry.operations;
  expect(generated).toHaveLength(5);
  const runtime = (await buildRegistry({ opsDir: p.opsDir })).registry.operations;
  const byName = (a: { op: string }, b: { op: string }) => a.op.localeCompare(b.op);
  expect(JSON.parse(JSON.stringify(generated)).sort(byName)).toEqual(JSON.parse(JSON.stringify(runtime)).sort(byName));
});
