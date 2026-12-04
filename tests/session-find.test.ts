import { describe, expect, it, vi } from "vitest"
import type { Plugin } from "@opencode/plugin"
import {
  countMessages,
  findExistingSession,
  findSession,
  findSessions,
  findTargetSessions,
  pickRichestSession,
  sessionInDirectory,
  type ListedSession,
} from "../src/session/find"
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

/** 带完整字段的会话列表假实现。 */
function createSessionCtx(
  sessions: Record<string, Record<string, unknown>[]>,
  messages: Record<string, unknown[]> = {},
): { ctx: Plugin.Context } {
  const ctx = {
    session: {
      list: vi.fn(async (input: Record<string, unknown>) => ({
        data: sessions[String(input.directory)] ?? [],
        cursor: { next: undefined },
      })),
      context: vi.fn(async (input: { sessionID: string }) => messages[input.sessionID] ?? []),
    },
  } as unknown as Plugin.Context
  return { ctx }
}

describe("findTargetSessions", () => {
  it("只认目标标记匹配的会话", async () => {
    const { ctx } = createSessionCtx({
      "/work/a": [
        { id: "ses-a", metadata: { qqTargetKind: "group", qqTargetId: 100 } },
        { id: "ses-b", metadata: { qqTargetKind: "group", qqTargetId: 200 } },
        { id: "ses-c" },
      ],
    })
    const found = await findTargetSessions(
      ctx,
      "/work/a",
      { kind: "group", id: 100 },
      logger,
      "查找失败",
    )
    expect(found.map((item) => item.id)).toEqual(["ses-a"])
  })

  it("排除指定会话", async () => {
    const { ctx } = createSessionCtx({
      "/work/a": [
        { id: "ses-a", metadata: { qqTargetKind: "group", qqTargetId: 100 } },
        { id: "ses-b", metadata: { qqTargetKind: "group", qqTargetId: 100 } },
      ],
    })
    const found = await findTargetSessions(
      ctx,
      "/work/a",
      { kind: "group", id: 100 },
      logger,
      "查找失败",
      { exclude: "ses-a" },
    )
    expect(found.map((item) => item.id)).toEqual(["ses-b"])
  })
})

describe("findExistingSession", () => {
  it("取列表里的第一条", async () => {
    const { ctx } = createSessionCtx({
      "/work/a": [
        { id: "ses-a", metadata: { qqTargetKind: "group", qqTargetId: 100 } },
        { id: "ses-b", metadata: { qqTargetKind: "group", qqTargetId: 100 } },
      ],
    })
    expect(
      await findExistingSession(ctx, "/work/a", { kind: "group", id: 100 }, logger, "查找失败"),
    ).toBe("ses-a")
  })

  it("没有命中时返回 undefined", async () => {
    const { ctx } = createSessionCtx({ "/work/a": [] })
    expect(
      await findExistingSession(ctx, "/work/a", { kind: "group", id: 100 }, logger, "查找失败"),
    ).toBeUndefined()
  })
})

describe("pickRichestSession", () => {
  it("选出消息最多的会话", async () => {
    const { ctx } = createSessionCtx(
      { "/work/a": [{ id: "ses-a" }, { id: "ses-b" }] },
      { "ses-a": [1, 2], "ses-b": [1, 2, 3] },
    )
    const candidates = [{ id: "ses-a" }, { id: "ses-b" }] as unknown as ListedSession[]
    const best = await pickRichestSession(ctx, candidates, logger)
    expect(best?.id).toBe("ses-b")
  })
})

describe("countMessages", () => {
  it("读不到时按 0 算并告警", async () => {
    const warn = vi.fn()
    const ctx = {
      session: {
        context: vi.fn(async () => {
          throw new Error("boom")
        }),
      },
    } as unknown as Plugin.Context
    expect(await countMessages(ctx, "ses-x", { ...logger, warn })).toBe(0)
    expect(warn).toHaveBeenCalled()
  })
})

describe("sessionInDirectory", () => {
  it("目录里有这条会话时返回 true", async () => {
    const { ctx } = createSessionCtx({ "/work/a": [{ id: "ses-a" }] })
    expect(await sessionInDirectory(ctx, "/work/a", "ses-a", logger)).toBe(true)
    expect(await sessionInDirectory(ctx, "/work/a", "ses-z", logger)).toBe(false)
  })
})
