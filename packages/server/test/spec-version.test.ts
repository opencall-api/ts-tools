import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildRegistry, buildRegistryFromModules, SPEC_VERSION } from "../src/index.ts";

const saved = process.env.CALL_VERSION;
beforeEach(() => {
  delete process.env.CALL_VERSION;
});
afterEach(() => {
  if (saved === undefined) delete process.env.CALL_VERSION;
  else process.env.CALL_VERSION = saved;
});

test("a registry reports the spec version unless told otherwise", async () => {
  expect(SPEC_VERSION).toBe("2026-12-28");
  const opsDir = join(import.meta.dir, "fixtures");
  expect((await buildRegistry({ opsDir })).registry.callVersion).toBe(SPEC_VERSION);
  expect(buildRegistryFromModules([]).registry.callVersion).toBe(SPEC_VERSION);
});

test.each(["types", "server", "client"])("the %s README names the same spec version", (name) => {
  const readme = readFileSync(join(import.meta.dir, "../..", name, "README.md"), "utf-8");
  expect(readme).toContain(`callVersion: ${SPEC_VERSION}`);
});
