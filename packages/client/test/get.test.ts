// @feature FEAT-GET-CLIENT
import { describe, expect, test } from "bun:test"
import { callGet, getAddress } from "../src/get.ts"
import { matchGet } from "../../server/src/get.ts"

const get = { path: ["itemId"] }

describe("getAddress", () => {
  test("puts arguments after the version, in order", () => {
    expect(getAddress("catalog.getItem:v1", { b: "2", a: "1" }, { path: ["a", "b"] })).toBe("/ops/catalog/getItem/v1/1/2")
    expect(getAddress("status:v2", {}, { path: [] })).toBe("/ops/status/v2")
  })

  test.each([
    ["empty", ""], ["dot", "."], ["dots", ".."], ["slash", "a/b"], ["backslash", "a\\b"],
    ["number", 5], ["null", null], ["lone surrogate", "\ud800"],
  ])("needs POST for %s", (_, itemId) => {
    expect(getAddress("catalog.getItem:v1", { itemId }, get)).toBeUndefined()
  })

  test("needs POST for a missing or extra argument, but ignores undefined", () => {
    expect(getAddress("x.y:v1", {}, get)).toBeUndefined()
    expect(getAddress("x.y:v1", { itemId: "1", locale: "en" }, get)).toBeUndefined()
    expect(getAddress("x.y:v1", { itemId: "1", locale: undefined }, get)).toBe("/ops/x/y/v1/1")
  })

  test("the server reads back what the client wrote, after a URL parser", () => {
    const operations = [{ op: "a.b:v1", executionModel: "sync", sideEffecting: false, argsSchema: {}, authScopes: [], get } as const]
    for (const itemId of ["v1", "chunks", "a b", "é", "日本", "?q=1#f", "100%", "%2F", "a+b", "...", "a;b=c", "\n", "!'()*"]) {
      const url = new URL(getAddress("a.b:v1", { itemId }, get)!, "http://h").href
      expect(matchGet({ method: "GET", url }, { operations: operations as any })).toMatchObject({ kind: "match", args: { itemId } })
    }
  })
})

describe("callGet", () => {
  async function sent(args: Record<string, unknown>) {
    const requests: Request[] = []
    const fetch = (async (url: string, init: RequestInit) => {
      requests.push(new Request(url, init))
      return Response.json({ requestId: "r", state: "complete", result: 1 })
    }) as unknown as typeof globalThis.fetch
    const body = await callGet("catalog.getItem:v1", args, get, { endpoint: "https://h", token: "t", fetch })
    expect(body.result).toBe(1)
    expect(requests).toHaveLength(1)
    return requests[0]!
  }

  test("sends a GET with credentials and no body", async () => {
    const r = await sent({ itemId: "456" })
    expect([r.method, r.url, r.headers.get("authorization"), r.body]).toEqual(["GET", "https://h/ops/catalog/getItem/v1/456", "Bearer t", null])
  })

  test("falls back to POST /call", async () => {
    for (const itemId of ["..", "x".repeat(8000)]) {
      const r = await sent({ itemId })
      expect([r.method, r.url]).toEqual(["POST", "https://h/call"])
      expect(await r.json()).toMatchObject({ op: "catalog.getItem:v1", args: { itemId } })
    }
  })
})
