# Changelog

## 0.6.1 — 2026-12-29

### Fixed
- The default `callVersion` is `2026-12-28`, the spec version that 0.6.0 implements. A service that did not set its own reported `2026-02-10`.

### Added
- `SPEC_VERSION`, the spec version this package implements.

## 0.6.0 — 2026-12-28

### Added
- `GET` for read-only operations: `handleGet()`, and its parts `matchGet()` and `formatGetResponse()`.
- `@get` tag and `ModuleMeta.get`. The registry builders throw when an operation that declares it breaks one of the spec's rules. `checkAddressing()` runs the same checks on a registry entry.

### Changed
- On a service that lists `"path"` in `endpoints`, the registry builders throw for an operation name with a segment that looks like a version (`a.v1:v1`), because its address is ambiguous.
- Bumped `@opencall/types` dependency to `^0.4.0`.

## 0.5.1 — 2026-12-28

### Security
- A JSDoc tag with no value took the next line as its value. A bare tag such as `@deprecated` directly above `@security` removed the operation's scopes from the registry. Regenerate and check any registry built from files with bare tags.

### Changed
- A bare `@security` is an error. It used to mean that no scope is needed.
- A cache TTL that is not a whole number of seconds is an error. `5m` was read as 5 seconds.

### Fixed
- `opencall-generate-server-registry` dropped `@telemetry`, `@idempotency`, `@stream` and `@cache none`, and replaced `@cacheTtl 0` with `@ttl`. A generated registry now matches the one that `buildRegistry()` builds. `--check` reports files that need regenerating.
- `opencall-generate-server-registry` wrote imports without a leading `./` when the output file is above the operations directory, so they did not resolve.
- `@telemetry` and `@stream` kept only the first item of a comma-separated list.

## 0.5.0 — 2026-06-05

### Added
- `buildErrorCatalog()` and `buildErrorCatalogFromModules()` for serializing OpenCALL error class metadata into the `/.well-known/errors` response shape.
- `opencall-generate-error-catalog` CLI for build-time error catalog JSON generation and `--check` drift detection.

### Fixed
- Updated operation examples and test fixtures to use version suffixes such as `orders.getItem:v1`.
- Derive the default telemetry span name from the operation name rather than the version suffix.

## 0.4.1 — 2026-05-29

### Fixed
- Moved Zod from a normal dependency to a peer dependency so operation schemas and OpenCALL package declarations use the consumer's Zod type identity.
- Bumped `@opencall/types` dependency to `^0.2.1`.

## 0.4.0 — 2026-05-29

### Changed
- Upgraded the package's Zod dependency to v4.
- Bumped `@opencall/types` dependency to `^0.2.0`.

## 0.3.0 — 2026-05-18

### Added
- `opencall-generate-server-registry` CLI: scans operation source files, reads their JSDoc `@op` annotations, and emits a pre-imported `operations.generated.ts` module for edge/Workers builds that cannot use `buildRegistry()` at runtime.
- `--check` flag on the same CLI: generates the expected output in memory and exits 1 if the file on disk is missing or out of sync. Designed for CI drift detection — add it as a lint step so edited `@op` annotations that weren't regenerated are caught before merge.
- JSDoc warning on `ModuleEntry.meta`: clarifies that this field should always be populated by `opencall-generate-server-registry`, not written by hand.

### Docs
- README restructured with a "Core principle" section and two distinct workflow sections: Node/Bun (runtime `buildRegistry`) vs. edge runtimes (build-time `opencall-generate-server-registry` + `buildRegistryFromModules`).
- CLI table updated to include both commands.

## 0.2.2 — 2026-05-01

### Changed
- `buildRegistry()` and `buildRegistryFromModules()` now emit the current structured OpenCALL registry response, including `schemaHash`, service-level `endpoints`, optional `errorsUrl`, and structured per-operation `sync`, `idempotency`, `cache`, `telemetry`, and `stream` blocks.
- Server tests now import the local workspace sources directly so CI does not depend on Bun creating workspace package links before `bun test`.

### Docs
- Updated test fixtures and metadata examples to reflect the current registry contract.

## 0.2.1 — 2026-04-27

### Added
- `formatResponse` now maps `OperationResult.state === "streaming"` to a 202 response with `state: "streaming"` and the `stream` field populated on the response envelope. Throws if a streaming result is missing its `stream` descriptor.

### Changed
- Bumped `@opencall/types` peer dep from `^0.1.0` to `^0.1.2` (picks up the relaxed `ctx.requestId` schema and the streaming `OperationResult` shape).

### Docs
- README banner and `homepage` now point at `https://opencall-api.com` (the human-readable docs landing). The `/spec` path is reserved for raw markdown that AI agents fetch directly.

## 0.2.0 — 2026-04-27

First public release on npm. Extracted from the previously-private `@opencall/ts-tools` codebase, retargeted onto `@opencall/types` for canonical schemas.

### Added
- `BackendUnavailableError` is re-exported from `@opencall/types`.
- `isDbConnectionError(err)` heuristic for postgres connection failures.
- `safeHandlerCall` now returns HTTP 503 with `BACKEND_UNAVAILABLE` for `BackendUnavailableError` throws and for errors recognised by `isDbConnectionError`.
- `OperationModule.requiresAuth` field is honored.
- All `@opencall/types` exports are re-exported (consumers can import envelope types from this package directly).

### Changed
- Imports from `./envelope`, `./errors`, `./types` are now `from "@opencall/types"`.
- Package renamed from the unpublished `@opencall/ts-tools` to `@opencall/server`.

## 0.1.0 — 2026-02-20 (private; never published)

Original local release as `@opencall/ts-tools`.
