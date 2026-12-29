# Changelog

## 0.3.1 — 2026-12-29

### Fixed
- The README names the spec version this package targets, `2026-12-28`. It still said `2026-02-10`.

## 0.3.0 — 2026-12-28

### Added
- `callGet()` invokes a read-only operation with `GET`, so browsers and CDNs can cache it, and falls back to `POST /call` when the arguments cannot go in an address. `getAddress()` returns the address alone.

### Changed
- Bumped `@opencall/types` dependency to `^0.4.0`.

## 0.2.2 — 2026-06-05

### Docs
- Updated operation examples to use version suffixes such as `orders.getItem:v1`.

### Changed
- Bumped `@opencall/types` dependency to `^0.3.0`.

## 0.2.1 — 2026-05-29

### Fixed
- Bumped `@opencall/types` dependency to `^0.2.1` to pick up the Zod peer-dependency fix.
- Removed the unused direct Zod dependency.

## 0.2.0 — 2026-05-29

### Changed
- Upgraded the package's Zod dependency to v4.
- Bumped `@opencall/types` dependency to `^0.2.0`.

## 0.1.2 — 2026-05-01

### Changed
- `generateClientTypes()` and the server-side codegen now tolerate registry entries whose `resultSchema` is omitted for streaming operations under the current spec.
- Bumped `@opencall/types` dep from `^0.1.2` to `^0.1.3` to consume the structured registry contract types.

## 0.1.1 — 2026-04-27

### Changed
- Bumped `@opencall/types` dep from `^0.1.1` to `^0.1.2` (picks up the relaxed `ctx.requestId` schema and the streaming `OperationResult` shape).

### Docs
- README banner and `homepage` now point at `https://opencall-api.com` (the human-readable docs landing). The `/spec` path is reserved for raw markdown that AI agents fetch directly.

## 0.1.0 — 2026-04-27

Initial release. The thin OpenCALL client + codegen.

### Added
- `call()` — single-function `POST /call` with envelope construction, ctx merging, optional Bearer token (static or function), optional response validation.
- `callAndWait()` — polling helper for async (`accepted`/`pending`) responses, honours `retryAfterMs`, configurable `maxWaitMs`.
- `retrieveChunked()` — pulls server-driven chunked results, validates each chunk's sha256 hash and the chain of `checksumPrevious` links.
- `subscribeStream()` — performs the subscribe call and returns the typed `StreamDescriptor` (`transport`, `encoding`, `schema`, `location`, `sessionId`, optional `auth`); connection itself is the caller's responsibility.
- `generateClientTypes()` — library function emitting TypeScript declarations from a `RegistryResponse`.
- `opencall-codegen` CLI — reads registry URL or local JSON, writes a `.d.ts`.
