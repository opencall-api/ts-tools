import { z } from "zod/v4";
import {
  readFileSync as nodeReadFileSync,
  readdirSync as nodeReaddirSync,
} from "node:fs";
import { join, extname } from "node:path";
import { createHash as nodeCreateHash } from "node:crypto";
import { parseJSDoc } from "./jsdoc.js";
import { acceptsOnlyStrings, checkAddressing } from "./get.js";
import type {
  CachePolicy,
  ExecutionModel,
  IdempotencyPolicy,
  MediaSchemaEntry,
  OperationModule,
  RegistryEndpoint,
  RegistryEntry,
  RegistryResponse,
  StreamPolicy,
  SyncPolicy,
  SyncTimeoutPolicy,
  TelemetryPolicy,
} from "@opencall/types";

/** The OpenCALL spec version this package implements. */
export const SPEC_VERSION = "2026-12-28";

/** Replaceable runtime dependencies for non-Node environments (e.g. Bun, Deno) */
export interface RuntimeAdapters {
  /** Read a file as UTF-8 string. Defaults to node:fs readFileSync. */
  readFileSync?: (path: string, encoding: "utf-8") => string;
  /** List filenames in a directory. Defaults to node:fs readdirSync. */
  readdirSync?: (path: string) => string[];
  /** Create a hash instance. Defaults to node:crypto createHash. */
  createHash?: (algorithm: string) => {
    update(data: string): { digest(encoding: "hex"): string };
  };
}

/** Options for building the operations registry */
export interface BuildRegistryOptions {
  /** Absolute path to the directory containing operation .ts files */
  opsDir: string;
  /** OpenCALL version string (defaults to env CALL_VERSION, then SPEC_VERSION) */
  callVersion?: string;
  /** Invocation forms supported by the service (defaults to ["rpc"]) */
  endpoints?: RegistryEndpoint[];
  /** Optional URL for the server's error catalog */
  errorsUrl?: string;
  /** File extension to scan for (defaults to ".ts") */
  ext?: string;
  /** Override runtime dependencies for non-Node environments */
  runtime?: RuntimeAdapters;
}

/** Inline metadata for a module entry (replaces JSDoc parsing) */
export interface ModuleMeta {
  op: string;
  execution?: ExecutionModel;
  timeout?: number;
  onTimeout?: SyncTimeoutPolicy;
  ttl?: number;
  security?: string;
  cache?: "none" | "server" | "location" | "public" | "private" | "tenant";
  cacheTtl?: number;
  cacheVary?: string[] | string;
  cacheTags?: string[] | string;
  /** Argument names that follow the version in a GET address, in order. Empty for no arguments. */
  get?: string[];
  idempotency?: Partial<IdempotencyPolicy>;
  telemetry?: Partial<TelemetryPolicy>;
  stream?: StreamPolicy;
  flags?: string;
  sunset?: string;
  replacement?: string;
}

/** A pre-imported module with inline metadata */
export interface ModuleEntry {
  /** The operation module (args, result, handler) */
  module: OperationModule;
  /**
   * Operation metadata — same fields that buildRegistry() parses from JSDoc.
   *
   * @remarks
   * **This field should always be populated by the `opencall-generate-server-registry`
   * CLI, not written by hand.** Hand-authoring metadata here decouples it from the
   * operation's Zod schemas and handler, causing the same drift that the JSDoc-first
   * approach was designed to prevent.
   *
   * Run `opencall-generate-server-registry --ops src/operations --out src/operations.generated.ts`
   * and import the generated `operationEntries` array.
   */
  meta: ModuleMeta;
}

/** Result of building the registry, including modules for dispatch */
export interface BuildRegistryResult {
  /** The serializable registry response (for /.well-known/ops) */
  registry: RegistryResponse;
  /** Map of operation name to its resolved module (args, result, handler) */
  modules: Map<string, OperationModule>;
  /** Pre-serialized JSON string */
  json: string;
  /** ETag hash of the JSON for conditional GET support */
  etag: string;
}

interface RegistryModuleShape {
  args: z.ZodType;
  result?: z.ZodType;
  handler: OperationModule["handler"];
  mediaSchema?: MediaSchemaEntry[];
  frameSchema?: z.ZodType;
  requiresAuth?: boolean;
}

// ── Shared helpers ───────────────────────────────────────────────────────

function splitList(value?: string): string[] {
  if (!value) return [];
  return value
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseBoolean(value: string | undefined, fallback = false): boolean {
  if (value === undefined) return fallback;
  return value === "true";
}

function parseSyncPolicy(tags: Record<string, string | undefined>): SyncPolicy {
  return {
    maxMs: tags["timeout"] ? parseInt(tags["timeout"], 10) : 5000,
    onTimeout: (tags["onTimeout"] as SyncTimeoutPolicy | undefined) ?? "fail",
  };
}

export function parseIdempotencyPolicy(
  tags: Record<string, string | undefined>,
  sideEffecting: boolean,
): IdempotencyPolicy | undefined {
  const flags = splitList(tags["flags"]);
  const legacyRequired = flags.includes("idempotencyRequired");
  const raw = splitList(tags["idempotency"]);
  const supported =
    raw.length > 0 ||
    legacyRequired ||
    sideEffecting ||
    parseBoolean(tags["idempotencySupported"], false);
  const required =
    legacyRequired ||
    raw.includes("required") ||
    parseBoolean(tags["idempotencyRequired"], false);

  if (!supported && !required) return undefined;

  const ttlToken = raw.find((token) => token.startsWith("ttl="));
  const headerToken = raw.find((token) => token.startsWith("header="));

  return {
    supported: true,
    required,
    ttlSeconds: ttlToken ? parseInt(ttlToken.slice(4), 10) : undefined,
    keyHeader: headerToken?.slice(7),
  };
}

/** `@cacheTtl`, or `@ttl` without it. Throws on anything but whole seconds. */
export function parseCacheTtl(tags: Record<string, string | undefined>): number | undefined {
  const raw = tags["cacheTtl"] || tags["ttl"];
  if (!raw) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${tags["op"]}: cache ttl must be a whole number of seconds, got "${raw}"`);
  }
  return Number(raw);
}

/** Refuse a bare `@security`, which would otherwise mean that no scope is needed. */
export function checkSecurityTag(tags: Record<string, string>): void {
  if (tags["security"] === "") {
    throw new Error(`${tags["op"]}: @security has no scopes. Name them, or remove the tag`);
  }
}

function parseCachePolicy(
  tags: Record<string, string | undefined>,
  authScopes: string[],
): CachePolicy | undefined {
  const legacyCache = tags["cache"];
  if (!legacyCache) return undefined;

  if (legacyCache === "none" || legacyCache === "location") {
    return { enabled: false };
  }

  const scope =
    legacyCache === "server"
      ? (authScopes.length > 0 ? "private" : "public")
      : (legacyCache as "public" | "private" | "tenant");

  const vary = splitList(tags["cacheVary"]);
  const cacheTags = splitList(tags["cacheTags"]);
  const ttl = parseCacheTtl(tags) ?? 0;

  return {
    enabled: true,
    ttl,
    scope,
    ...(vary.length > 0 && { vary }),
    ...(cacheTags.length > 0 && { tags: cacheTags }),
  };
}

/** Values of `key=a,b` in a tag. A value runs until the next `key=`, and a key can repeat. */
function keyedList(raw: string | undefined, key: string): string[] {
  const pattern = new RegExp(`(?:^|\\s)${key}=(.*?)(?=\\s+\\w+=|$)`, "g");
  return [...(raw ?? "").matchAll(pattern)].flatMap((m) => splitList(m[1]));
}

export function parseTelemetryPolicy(
  tags: Record<string, string | undefined>,
): TelemetryPolicy | undefined {
  if (!tags["telemetry"] && !tags["telemetryAttributes"] && !tags["telemetrySensitive"]) {
    return undefined;
  }

  const telemetryTokens = splitList(tags["telemetry"]);
  const spanNameToken = telemetryTokens.find((token) => token.startsWith("span="));
  const spanName = spanNameToken?.slice(5) ?? tags["telemetry"] ?? tags["op"]?.split(":")[0];

  if (!spanName) return undefined;

  const attributes = [
    ...keyedList(tags["telemetry"], "attrs"),
    ...splitList(tags["telemetryAttributes"]),
  ];
  const sensitive = [
    ...keyedList(tags["telemetry"], "sensitive"),
    ...splitList(tags["telemetrySensitive"]),
  ];

  return {
    spanName,
    ...(attributes.length > 0 && { attributes }),
    ...(sensitive.length > 0 && { sensitive }),
  };
}

export function parseStreamPolicy(tags: Record<string, string | undefined>): StreamPolicy | undefined {
  const executionModel = (tags["execution"] as ExecutionModel | undefined) ?? "sync";
  if (executionModel !== "stream") return undefined;

  const streamTokens = splitList(tags["stream"]);
  const ttlToken = streamTokens.find((token) => token.startsWith("ttl="));
  const frameIntegrityToken = streamTokens.find((token) => token.startsWith("frameIntegrity="));

  const supportedTransports = [
    ...keyedList(tags["stream"], "transports"),
    ...splitList(tags["streamTransports"]),
  ];
  const supportedEncodings = [
    ...keyedList(tags["stream"], "encodings"),
    ...splitList(tags["streamEncodings"]),
  ];
  const ttlSeconds = ttlToken
    ? parseInt(ttlToken.slice(4), 10)
    : tags["ttl"]
      ? parseInt(tags["ttl"], 10)
      : 3600;

  return {
    supportedTransports,
    supportedEncodings,
    ttlSeconds,
    ...(frameIntegrityToken !== undefined && {
      frameIntegrity: parseBoolean(frameIntegrityToken.slice(15), false),
    }),
  };
}

/** `@get itemId locale`, or `@get` alone for an operation that takes no arguments */
export function parseGetPath(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return splitList(value);
}

/** Build a RegistryEntry from a module's Zod schemas and parsed metadata tags */
function buildEntry(
  mod: RegistryModuleShape,
  tags: Record<string, string | undefined>,
  endpoints: RegistryEndpoint[],
): RegistryEntry {
  const executionModel = (tags["execution"] as ExecutionModel | undefined) ?? "sync";
  const sideEffecting = tags["flags"]?.includes("sideEffecting") ?? false;
  const authScopes = splitList(tags["security"]);
  const cache = parseCachePolicy(tags, authScopes);
  const telemetry = parseTelemetryPolicy(tags);
  const stream = parseStreamPolicy(tags);
  const idempotency = parseIdempotencyPolicy(tags, sideEffecting);
  const getPath = parseGetPath(tags["get"]);

  const entry: RegistryEntry = {
    op: tags["op"]!,
    executionModel,
    sideEffecting,
    argsSchema: z.toJSONSchema(mod.args),
    authScopes,
    ...(mod.result && executionModel !== "stream" && {
      resultSchema: z.toJSONSchema(mod.result),
    }),
    ...(mod.mediaSchema && mod.mediaSchema.length > 0 && { mediaSchema: mod.mediaSchema }),
    ...(mod.frameSchema && { frameSchema: z.toJSONSchema(mod.frameSchema) }),
    ...(executionModel === "sync" && { sync: parseSyncPolicy(tags) }),
    ...(idempotency && { idempotency }),
    ...(cache && { cache }),
    ...(getPath && { get: { path: getPath } }),
    ...(telemetry && { telemetry }),
    ...(stream && { stream }),
  };

  if (executionModel === "async") {
    entry.ttlSeconds = tags["ttl"] ? parseInt(tags["ttl"], 10) : 0;
  }

  if (tags["flags"]?.includes("deprecated")) {
    entry.deprecated = true;
  }
  if (tags["sunset"]) entry.sunset = tags["sunset"];
  if (tags["replacement"]) entry.replacement = tags["replacement"];

  const problems = checkAddressing(entry, endpoints);
  if (getPath) {
    // The published schema describes args after parsing. A pipe can take
    // something else in, and an address can only carry strings.
    const input = z.toJSONSchema(mod.args, { io: "input" }) as Record<string, unknown>;
    const properties = (input["properties"] ?? {}) as Record<string, Record<string, unknown>>;
    for (const name of getPath) {
      const schema = properties[name];
      if (schema && Object.keys(schema).length > 0 && !acceptsOnlyStrings(schema, input)) {
        const problem = `get names "${name}", whose schema accepts more than strings`;
        if (!problems.includes(problem)) problems.push(problem);
      }
    }
  }
  if (getPath && tags["cache"] === "server") {
    // "server" picks a scope from @security, and can pick public. That scope
    // decides who a CDN serves once GET is allowed, so it has to be chosen.
    problems.push('get needs an explicit cache scope: "public", "private" or "tenant", not "server"');
  }
  if (getPath && mod.requiresAuth && cache?.enabled && cache.scope === "public") {
    problems.push("get with a public cache is served without an auth check, but requiresAuth is set");
  }
  if (problems.length > 0) {
    throw new Error(`Invalid registry entry ${entry.op}:\n  - ${problems.join("\n  - ")}`);
  }

  return entry;
}

/** Build an OperationModule with sunset/replacement metadata */
function buildOpModule(
  mod: RegistryModuleShape,
  tags: Record<string, string | undefined>,
): OperationModule {
  const opModule: OperationModule = {
    args: mod.args,
    result: mod.result ?? z.any(),
    handler: mod.handler,
  };
  if (tags["sunset"]) opModule.sunset = tags["sunset"];
  if (tags["replacement"]) opModule.replacement = tags["replacement"];
  return opModule;
}

/** Finalize a registry: serialize to JSON and compute ETag */
function finalizeRegistry(
  entries: RegistryEntry[],
  modules: Map<string, OperationModule>,
  callVersion: string,
  endpoints: RegistryEndpoint[],
  errorsUrl: string | undefined,
  hashCreate: (algorithm: string) => {
    update(data: string): { digest(encoding: "hex"): string };
  },
): BuildRegistryResult {
  const baseRegistry = {
    callVersion,
    endpoints,
    ...(errorsUrl !== undefined && { errorsUrl }),
    operations: entries,
  };
  const schemaHash = `sha256:${hashCreate("sha256")
    .update(JSON.stringify(baseRegistry))
    .digest("hex")}`;
  const registry: RegistryResponse = { ...baseRegistry, schemaHash };
  const json = JSON.stringify(registry);
  const etag = `"${schemaHash}"`;
  return { registry, modules, json, etag };
}

// ── buildRegistry (filesystem-based) ─────────────────────────────────────

/**
 * Scan operation files, dynamically import modules, parse JSDoc metadata,
 * and build the operations registry.
 *
 * Each operation file should export:
 * - `args`: a Zod schema for the operation arguments
 * - `result`: a Zod schema for the operation result
 * - `handler`: an async function implementing the operation
 *
 * And include a JSDoc block with at minimum an `@op` tag:
 * ```
 * /** @op catalog.list:v1
 *  *  @execution sync
 *  *  @timeout 5000
 *  *  @security items:browse
 *  *\/
 * ```
 *
 * For non-Node runtimes, pass `runtime` adapters to replace fs/crypto:
 * ```
 * await buildRegistry({
 *   opsDir: "./operations",
 *   runtime: {
 *     readFileSync: Bun.file(path).text,
 *     readdirSync: (dir) => [...new Bun.Glob("*.ts").scanSync(dir)],
 *     createHash: (alg) => new Bun.CryptoHasher(alg),
 *   },
 * });
 * ```
 */
export async function buildRegistry(
  options: BuildRegistryOptions
): Promise<BuildRegistryResult> {
  const { opsDir, endpoints = ["rpc"], errorsUrl, ext = ".ts" } = options;
  const callVersion =
    options.callVersion ?? process.env.CALL_VERSION ?? SPEC_VERSION;

  const readFile = options.runtime?.readFileSync ?? nodeReadFileSync;
  const readDir = options.runtime?.readdirSync ?? nodeReaddirSync;
  const hashCreate = options.runtime?.createHash ?? nodeCreateHash;

  const files = readDir(opsDir).filter((f) => extname(f) === ext);
  const entries: RegistryEntry[] = [];
  const modules = new Map<string, OperationModule>();

  for (const file of files) {
    const filePath = join(opsDir, file);
    const sourceText = readFile(filePath, "utf-8");
    const tags = parseJSDoc(sourceText);

    if (!tags["op"]) continue;
    checkSecurityTag(tags);

    const mod = (await import(filePath)) as RegistryModuleShape;

    modules.set(tags["op"], buildOpModule(mod, tags));
    entries.push(buildEntry(mod, tags, endpoints));
  }

  return finalizeRegistry(entries, modules, callVersion, endpoints, errorsUrl, hashCreate);
}

// ── buildRegistryFromModules (no filesystem) ─────────────────────────────

/**
 * Build the operations registry from pre-imported modules with inline metadata.
 *
 * Use this in environments without filesystem access (e.g. Cloudflare Workers).
 * The metadata that `buildRegistry()` extracts from JSDoc is provided inline
 * via the `meta` field on each entry.
 *
 * ```
 * import { buildRegistryFromModules } from "@opencall/ts-tools";
 * import * as createProfile from "./operations/identity-create-profile";
 * import * as getProfile from "./operations/identity-get-profile";
 *
 * const { registry, modules, json, etag } = buildRegistryFromModules([
 *   {
 *     module: createProfile,
 *     meta: {
 *       op: "identity.createProfile:v1",
 *       execution: "sync",
 *       timeout: 5000,
 *       security: "identity:write",
 *     },
 *   },
 *   {
 *     module: getProfile,
 *     meta: {
 *       op: "identity.getProfile:v1",
 *       execution: "sync",
 *       timeout: 3000,
 *       security: "identity:read",
 *     },
 *   },
 * ]);
 * ```
 */
export function buildRegistryFromModules(
  moduleEntries: ModuleEntry[],
  options?: {
    callVersion?: string;
    endpoints?: RegistryEndpoint[];
    errorsUrl?: string;
    createHash?: RuntimeAdapters["createHash"];
  },
): BuildRegistryResult {
  const callVersion =
    options?.callVersion ?? process.env.CALL_VERSION ?? SPEC_VERSION;
  const endpoints = options?.endpoints ?? ["rpc"];
  const errorsUrl = options?.errorsUrl;
  const hashCreate = options?.createHash ?? nodeCreateHash;

  const entries: RegistryEntry[] = [];
  const modules = new Map<string, OperationModule>();

  for (const { module: mod, meta } of moduleEntries) {
    // Convert typed meta to string tags for the shared builder
    const tags: Record<string, string | undefined> = {
      op: meta.op,
      execution: meta.execution,
      timeout: meta.timeout?.toString(),
      onTimeout: meta.onTimeout,
      ttl: meta.ttl?.toString(),
      security: meta.security,
      cache: meta.cache,
      cacheTtl: meta.cacheTtl?.toString(),
      cacheVary: Array.isArray(meta.cacheVary) ? meta.cacheVary.join(",") : meta.cacheVary,
      cacheTags: Array.isArray(meta.cacheTags) ? meta.cacheTags.join(",") : meta.cacheTags,
      get: meta.get?.join(" "),
      idempotency: meta.idempotency
        ? [
            meta.idempotency.required ? "required" : undefined,
            meta.idempotency.ttlSeconds !== undefined
              ? `ttl=${meta.idempotency.ttlSeconds}`
              : undefined,
            meta.idempotency.keyHeader ? `header=${meta.idempotency.keyHeader}` : undefined,
          ]
            .filter(Boolean)
            .join(" ")
        : undefined,
      idempotencySupported: meta.idempotency?.supported?.toString(),
      idempotencyRequired: meta.idempotency?.required?.toString(),
      telemetry: meta.telemetry?.spanName,
      telemetryAttributes: meta.telemetry?.attributes?.join(","),
      telemetrySensitive: meta.telemetry?.sensitive?.join(","),
      stream: meta.stream
        ? [
            `transports=${meta.stream.supportedTransports.join(",")}`,
            `encodings=${meta.stream.supportedEncodings.join(",")}`,
            `ttl=${meta.stream.ttlSeconds}`,
            meta.stream.frameIntegrity !== undefined
              ? `frameIntegrity=${meta.stream.frameIntegrity}`
              : undefined,
          ]
            .filter(Boolean)
            .join(" ")
        : undefined,
      flags: meta.flags,
      sunset: meta.sunset ?? mod.sunset,
      replacement: meta.replacement ?? mod.replacement,
    };

    modules.set(meta.op, buildOpModule(mod, tags));
    entries.push(buildEntry(mod, tags, endpoints));
  }

  return finalizeRegistry(entries, modules, callVersion, endpoints, errorsUrl, hashCreate);
}
