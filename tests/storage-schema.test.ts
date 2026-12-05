import { describe, expect, it } from "vitest"
import { parseStoredTarget } from "../src/session/storage-schema"

describe("parseStoredTarget", () => {
  it("接受正整数的群号与私聊号", () => {
    expect(parseStoredTarget({ kind: "group", id: 100 })).toEqual({ kind: "group", id: 100 })
    expect(parseStoredTarget({ kind: "private", id: 42 })).toEqual({ kind: "private", id: 42 })
  })

  it("拒绝不是正整数的编号", () => {
    for (const id of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(parseStoredTarget({ kind: "group", id })).toBeUndefined()
    }
    expect(parseStoredTarget({ kind: "group", id: "100" })).toBeUndefined()
  })

  it("拒绝未知类型与非对象", () => {
    expect(parseStoredTarget({ kind: "channel", id: 100 })).toBeUndefined()
    expect(parseStoredTarget({ id: 100 })).toBeUndefined()
    expect(parseStoredTarget(null)).toBeUndefined()
    expect(parseStoredTarget(undefined)).toBeUndefined()
    expect(parseStoredTarget([{ kind: "group", id: 100 }])).toBeUndefined()
  })
})
