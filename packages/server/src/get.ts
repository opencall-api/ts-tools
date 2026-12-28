// @feature FEAT-GET-ROUTING FEAT-GET-CACHING, and checkAddressing: FEAT-GET-REGISTRY
import { createHash as nodeCreateHash } from "node:crypto";
import type {
  OperationModule,
  RegistryEndpoint,
  RegistryEntry,
  RegistryResponse,
  ResponseEnvelope,
} from "@opencall/types";
import type { BuildRegistryResult, RuntimeAdapters } from "./registry.js";
import { checkSunset, safeHandlerCall, validateArgs, type DispatchResult } from "./validate.js";

// GET /ops/{path}/{version}/{arg}... for read-only operations.
// Rules: https://opencall-api.com/spec, "GET for Read-Only Operations".

/** A response ready to send. `body` is null for HEAD and 304. */
export interface GetResponse {
  status: number;
  headers: Record<string, string>;
  body: string | null;
}

export type GetMatch =
  /** Not a GET operation call: polling, chunks, a POST, or another route. */
  | { kind: "none" }
  /** An operation address that has to be refused. Send `response`. */
  | { kind: "error"; response: GetResponse }
  | { kind: "match"; entry: RegistryEntry; args: Record<string, string>; requestId: string };

const VERSION_SEGMENT = /^v[1-9]\d*$/;

type JsonSchema = Record<string, unknown>;

// ── Registry checks ──────────────────────────────────────────────────────

/** `root` is the schema that a `$ref` points into. */
export function acceptsOnlyStrings(schema: JsonSchema | undefined, root: JsonSchema): boolean {
  if (!schema) return false;
  if (typeof schema["$ref"] === "string") {
    const name = schema["$ref"].replace(/^#\/\$defs\//, "");
    const definition = (root["$defs"] as Record<string, JsonSchema> | undefined)?.[name];
    return definition?.["$ref"] === undefined && acceptsOnlyStrings(definition, root);
  }
  if (schema["type"] !== undefined) return schema["type"] === "string";
  if ("const" in schema) return typeof schema["const"] === "string";
  if (Array.isArray(schema["enum"])) return schema["enum"].every((v) => typeof v === "string");
  const variants = schema["anyOf"] ?? schema["oneOf"];
  return Array.isArray(variants) && variants.length > 0 &&
    variants.every((v) => acceptsOnlyStrings(v as JsonSchema, root));
}

/**
 * Check an entry against the rules for path addresses and `get`.
 * Returns one message per broken rule, or an empty array.
 */
export function checkAddressing(entry: RegistryEntry, endpoints: RegistryEndpoint[]): string[] {
  const problems: string[] = [];
  const hasPath = endpoints.includes("path");

  if (hasPath && entry.op.split(":")[0]!.split(".").some((s) => VERSION_SEGMENT.test(s))) {
    problems.push("a name segment looks like a version, which makes its address ambiguous");
  }

  const get = entry.get;
  if (!get) return problems;

  if (!hasPath) problems.push('get needs "path" in the service\'s endpoints');
  if (entry.sideEffecting) problems.push("get is not allowed on a side-effecting operation");
  if (entry.executionModel !== "sync") {
    problems.push(`get needs executionModel "sync", not "${entry.executionModel}"`);
  }
  if (entry.mediaSchema?.some((m) => m.required)) {
    problems.push("get is not allowed on an operation that requires media");
  }

  if (entry.argsSchema["type"] !== "object") {
    problems.push("get needs args to be a plain object schema");
  }
  const properties = (entry.argsSchema["properties"] ?? {}) as Record<string, JsonSchema>;
  const required = (entry.argsSchema["required"] ?? []) as string[];
  const sensitive = entry.telemetry?.sensitive ?? [];

  if (new Set(get.path).size !== get.path.length) problems.push("get names an argument twice");
  for (const name of required) {
    if (!get.path.includes(name)) problems.push(`get leaves out the required argument "${name}"`);
  }
  for (const name of get.path) {
    if (!Object.hasOwn(properties, name)) {
      problems.push(`get names "${name}", which is not an argument`);
      continue;
    }
    if (!acceptsOnlyStrings(properties[name], entry.argsSchema)) {
      problems.push(`get names "${name}", whose schema accepts more than strings`);
    }
    if (sensitive.some((s) => s === name || s.startsWith(`${name}.`))) {
      problems.push(`get names "${name}", which is sensitive, and addresses are logged`);
    }
  }

  if (entry.cache?.enabled && entry.cache.scope === "public" && entry.authScopes.length > 0) {
    problems.push(
      "get with a public cache is served without an auth check, so authScopes must be empty",
    );
  }
  return problems;
}

// ── Matching ─────────────────────────────────────────────────────────────

function refusal(
  method: string,
  status: number,
  code: string,
  message: string,
  allow?: string,
): GetMatch {
  const body: ResponseEnvelope = {
    requestId: crypto.randomUUID(),
    state: "error",
    error: { code, message },
  };
  return { kind: "error", response: uncached(method, { status, body }, allow) };
}

function uncached(method: string, result: DispatchResult, allow?: string): GetResponse {
  return {
    status: result.status,
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...(allow !== undefined && { Allow: allow }),
      ...(result.status === 303 &&
        result.body.location && { Location: result.body.location.uri }),
    },
    body: method === "HEAD" ? null : JSON.stringify(result.body),
  };
}

/**
 * Work out which operation an address calls, and with what arguments.
 *
 * `url` can be absolute or start with `/`. Pass it as received: decoding it
 * first would break arguments that contain an encoded `/`.
 */
export function matchGet(
  request: { method: string; url: string },
  registry: Pick<RegistryResponse, "operations">,
): GetMatch {
  const { method } = request;
  if (method !== "GET" && method !== "HEAD" && method !== "POST") return { kind: "none" };

  const target = request.url.replace(/^[a-z][a-z\d+.-]*:\/\/[^/?#]*/i, "").split("#")[0]!;
  const queryAt = target.indexOf("?");
  const path = queryAt === -1 ? target : target.slice(0, queryAt);
  if (!path.startsWith("/ops/")) return { kind: "none" };

  const segments = path.slice("/ops/".length).split("/");
  const versionAt = segments.findIndex((s, i) => i > 0 && VERSION_SEGMENT.test(s));
  if (versionAt === -1) return { kind: "none" };

  // "/ops/a.b/v1" would reach a.b:v1 at a second address, past any rule or
  // purge set on "/ops/a/*". No operation has it as its address.
  const nameSegments = segments.slice(0, versionAt);
  const isAlias = nameSegments.some((s) => s === "" || s.includes("."));
  const op = `${nameSegments.join(".")}:${segments[versionAt]}`;
  const rawArgs = segments.slice(versionAt + 1);
  const entry = isAlias ? undefined : registry.operations.find((e) => e.op === op);

  if (method === "POST") {
    if (!entry || rawArgs.length === 0) return { kind: "none" };
    return entry.get
      ? refusal(method, 405, "METHOD_NOT_ALLOWED", "Send POST arguments in the body, not the address", "GET, HEAD")
      : refusal(method, 400, "INVALID_REQUEST", `${op} does not take arguments in the address`);
  }

  if (!entry) return refusal(method, 400, "OP_NOT_FOUND", `No operation at ${path}`);

  const requestId = crypto.randomUUID();
  const removed = checkSunset(entry, op, requestId);
  if (removed) return { kind: "error", response: uncached(method, removed) };

  if (!entry.get) {
    return rawArgs.length === 0
      ? refusal(method, 405, "METHOD_NOT_ALLOWED", `${op} does not allow GET`, "POST")
      : refusal(method, 400, "INVALID_REQUEST", `${op} does not take arguments in the address`);
  }
  if (queryAt !== -1) {
    return refusal(method, 400, "INVALID_REQUEST", "A GET operation call cannot have a query string");
  }

  const names = entry.get.path;
  if (rawArgs.length !== names.length) {
    return refusal(
      method,
      400,
      "INVALID_REQUEST",
      `${op} takes ${names.length} argument(s) in the address (${names.join(", ")}), got ${rawArgs.length}`,
    );
  }

  const values: string[] = [];
  for (const [i, raw] of rawArgs.entries()) {
    let value: string;
    try {
      value = decodeURIComponent(raw);
    } catch {
      return refusal(method, 400, "INVALID_REQUEST", `"${names[i]}" is not valid percent-encoded UTF-8`);
    }
    if (value === "" || value === "." || value === "..") {
      return refusal(method, 400, "INVALID_REQUEST", `"${names[i]}" cannot be empty, "." or ".." in an address; use POST`);
    }
    values.push(value);
  }

  return {
    kind: "match",
    entry,
    args: Object.fromEntries(names.map((name, i) => [name, values[i]!])),
    requestId,
  };
}

// ── Responding ───────────────────────────────────────────────────────────

function compareCodePoints(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < x.length && i < y.length; i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}

/** Serialize a parsed JSON value with its keys in code point order. */
function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort(compareCodePoints)
      .map((key) => `${JSON.stringify(key)}:${canonicalize(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Weak comparison, RFC 9110 section 8.8.3.2. */
function matchesETag(ifNoneMatch: string, etag: string): boolean {
  if (ifNoneMatch.trim() === "*") return true;
  const opaque = etag.replace(/^W\//, "");
  return Array.from(ifNoneMatch.matchAll(/"[^"]*"/g), (m) => m[0]).includes(opaque);
}

function maxAge(entry: RegistryEntry): number {
  const ttl = Math.max(0, entry.cache?.ttl ?? 0);
  if (!entry.sunset) return ttl;
  const left = Math.floor((new Date(entry.sunset).getTime() - Date.now()) / 1000);
  return Number.isNaN(left) ? ttl : Math.max(0, Math.min(ttl, left));
}

export interface FormatGetOptions {
  method: string;
  /** The request's If-None-Match header. */
  ifNoneMatch?: string | null;
  /** Headers besides Authorization that the server reads credentials from, e.g. ["Cookie"]. */
  credentialHeaders?: string[];
  /** Override the hash implementation for non-Node environments. */
  createHash?: RuntimeAdapters["createHash"];
}

/**
 * Turn a dispatch result into the response to a GET or HEAD: caching headers,
 * ETag, and 304 when the caller already has the result. Anything other than a
 * complete inline result of a cacheable operation is `no-store`.
 */
export function formatGetResponse(
  entry: RegistryEntry,
  result: DispatchResult,
  options: FormatGetOptions,
): GetResponse {
  // Parse back what will be sent, so the ETag covers the JSON and not the
  // objects behind it (dates, undefined fields).
  const envelope = JSON.parse(JSON.stringify(result.body)) as ResponseEnvelope;
  const cache = entry.cache;

  if (
    result.status !== 200 ||
    envelope.state !== "complete" ||
    envelope.result === undefined ||
    envelope.location !== undefined ||
    !cache?.enabled
  ) {
    return uncached(options.method, result);
  }

  const isPublic = cache.scope === "public";
  if (isPublic && envelope.meta) delete envelope.meta["tenantId"];

  const hash = (options.createHash ?? nodeCreateHash)("sha256")
    .update(entry.op + canonicalize(envelope.result))
    .digest("hex");
  const etag = `W/"sha256:${hash}"`;

  const vary = new Map<string, string>();
  for (const name of [
    ...(isPublic ? [] : ["Authorization", ...(options.credentialHeaders ?? [])]),
    ...(cache.vary ?? []).filter((v) => !v.startsWith("args.")),
  ]) {
    vary.set(name.toLowerCase(), name);
  }

  const headers: Record<string, string> = {
    "Cache-Control": `${isPublic ? "public" : "private"}, max-age=${maxAge(entry)}`,
    ETag: etag,
    ...(vary.size > 0 && { Vary: [...vary.values()].join(", ") }),
  };

  if (options.ifNoneMatch && matchesETag(options.ifNoneMatch, etag)) {
    return { status: 304, headers, body: null };
  }
  return {
    status: 200,
    headers: { "Content-Type": "application/json", ...headers },
    body: options.method === "HEAD" ? null : JSON.stringify(envelope),
  };
}

// ── All together ─────────────────────────────────────────────────────────

export type AuthorizeResult =
  /** `context` is passed to the handler as its second argument. */
  | { ok: true; context?: unknown }
  | { ok: false; error: DispatchResult };

export interface HandleGetOptions extends Omit<FormatGetOptions, "method" | "ifNoneMatch"> {
  /**
   * Authenticate the caller and check `entry.authScopes`. Not called for an
   * operation with a public cache, which has to answer everyone alike.
   */
  authorize: (entry: RegistryEntry, requestId: string) => AuthorizeResult | Promise<AuthorizeResult>;
}

/**
 * Answer a GET or HEAD operation call. Returns undefined when the request is
 * something else (polling, chunks, POST), so the caller can try other routes.
 */
export async function handleGet(
  request: { method: string; url: string; headers: { get(name: string): string | null } },
  built: Pick<BuildRegistryResult, "registry" | "modules">,
  options: HandleGetOptions,
): Promise<GetResponse | undefined> {
  const match = matchGet(request, built.registry);
  if (match.kind === "none") return undefined;
  if (match.kind === "error") return match.response;

  const { entry, args, requestId } = match;
  const operation = built.modules.get(entry.op) as OperationModule;
  const respond = (result: DispatchResult) =>
    formatGetResponse(entry, result, {
      ...options,
      method: request.method,
      ifNoneMatch: request.headers.get("If-None-Match"),
    });

  let context: unknown;
  if (!(entry.cache?.enabled && entry.cache.scope === "public")) {
    const auth = await options.authorize(entry, requestId);
    if (!auth.ok) return respond(auth.error);
    context = auth.context;
  }

  const valid = validateArgs(operation, args, requestId);
  if (!valid.ok) return respond(valid.error);

  const result = await safeHandlerCall(operation.handler, [valid.data, context], requestId);
  try {
    return respond(result);
  } catch (err) {
    // The result has no JSON form, such as a BigInt.
    const message = err instanceof Error ? err.message : String(err);
    return respond({
      status: 500,
      body: { requestId, state: "error", error: { code: "INTERNAL_ERROR", message } },
    });
  }
}
