// @feature FEAT-GET-CLIENT
import type { GetPolicy, ResponseEnvelope } from "@opencall/types"
import { call, readEnvelope, resolveEndpoint, resolveToken, type CallOptions } from "./call.js"

/** Longer addresses are not reliable across proxies and servers. */
const MAX_ADDRESS_LENGTH = 8000

/**
 * The address of a GET operation call, relative to the service, or undefined
 * when these arguments cannot be sent in an address and need a POST.
 */
export function getAddress(
  op: string,
  args: Record<string, unknown>,
  get: GetPolicy,
): string | undefined {
  const given = Object.keys(args).filter((name) => args[name] !== undefined)
  if (given.length !== get.path.length) return undefined

  const segments: string[] = []
  for (const name of get.path) {
    const value = Object.hasOwn(args, name) ? args[name] : undefined
    // URL parsers remove dot segments, encoded or not. Some proxies decode or
    // reject an encoded slash.
    if (typeof value !== "string" || /^\.{0,2}$|[/\\]/.test(value)) return undefined
    try {
      segments.push(encodeURIComponent(value))
    } catch {
      return undefined // a lone surrogate has no UTF-8 form
    }
  }

  const [name, version] = op.split(":")
  return ["/ops", ...name!.split("."), version, ...segments].join("/")
}

/**
 * Invoke a read-only operation with GET, so that browsers and CDNs can cache
 * it. `get` is the operation's `get` block from the registry.
 *
 * Falls back to `POST /call` when the arguments cannot go in an address. In a
 * cached response, `requestId` is that of the run that produced the result.
 */
export async function callGet(
  op: string,
  args: Record<string, unknown>,
  get: GetPolicy,
  options?: CallOptions,
): Promise<ResponseEnvelope> {
  const address = getAddress(op, args, get)
  const url = address === undefined ? undefined : `${resolveEndpoint(options)}${address}`
  if (url === undefined || url.length > MAX_ADDRESS_LENGTH) {
    return call(op, args, undefined, options)
  }

  const token = await resolveToken(options)
  const response = await (options?.fetch ?? globalThis.fetch)(url, {
    method: "GET",
    headers: token === undefined ? {} : { Authorization: `Bearer ${token}` },
  })
  return readEnvelope(response, options)
}
