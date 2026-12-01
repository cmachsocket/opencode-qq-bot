import { describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import { findSession, findSessions } from "../src/session/find"
import type { Logger } from "../src/logger"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: vi.fn(),
  error: () => {},
}

/** 会话列表的假实现：按目录返回不同结果。 */
function createCtx(directories: Record<string, string[]>): {
  ctx: Plugin.Context
  calls: Array<Record<string, unknown>>
} {
  const calls: Array<Record<string, unknown>> = []
  const ctx = {
    session: {
      list: vi.fn(async (input: Record<string, unknown>) => {
        calls.push(input)
        const ids = directories[String(input.directory)] ?? []
        return {
          data: ids.map((id) => ({ id })),
          cursor: { next: undefined },
        }
      }),
    },
  } as unknown as Plugin.Context
  return { ctx, calls }
}

describe("findSessions", () => {
  it("只查指定目录，不跨目录找", async () => {
    const { ctx, calls } = createCtx({
      "/work/a": ["ses-a"],
      "/work/b": ["ses-b"],
    })
    const found = await findSessions(ctx, "/work/a", () => true, logger, "查找失败")
    expect(found.map((item) => item.id)).toEqual(["ses-a"])
    // 目录必须真的传给上游：跨目录查会拿到别的聊天的历史。
    expect(calls[0]?.directory).toBe("/work/a")
  })

  it("命中数受 limit 限制", async () => {
    const { ctx } = createCtx({ "/work/a": ["ses-1", "ses-2", "ses-3"] })
    const found = await findSessions(ctx, "/work/a", () => true, logger, "查找失败", { limit: 2 })
    expect(found).toHaveLength(2)
  })

  it("查询失败时返回空数组并记一条告警", async () => {
    const warn = vi.fn()
    const ctx = {
      session: {
        list: vi.fn(async () => {
          throw new Error("boom")
        }),
      },
    } as unknown as Plugin.Context
    const found = await findSessions(ctx, "/work/a", () => true, { ...logger, warn }, "查找失败")
    expect(found).toEqual([])
    expect(warn).toHaveBeenCalled()
  })
})

describe("findSession", () => {
  it("返回第一个命中的会话 id", async () => {
    const { ctx } = createCtx({ "/work/a": ["ses-1", "ses-2"] })
    expect(await findSession(ctx, "/work/a", () => true, logger, "查找失败")).toBe("ses-1")
  })

  it("没有命中时返回 undefined", async () => {
    const { ctx } = createCtx({ "/work/a": [] })
    expect(await findSession(ctx, "/work/a", () => true, logger, "查找失败")).toBeUndefined()
  })
})
