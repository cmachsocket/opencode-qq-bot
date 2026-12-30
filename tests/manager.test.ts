import { describe, expect, it, vi } from "vitest"
import { mkdtemp, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import {
  FAILURE_NOTICE,
  FAILURE_NOTICE_INTERVAL_MS,
  MAX_BUFFER_TURNS,
  PENDING_MAX_ATTEMPTS,
  RESUME_INTERVAL_MS,
  RESUME_NOTICE,
  SESSION_RETIRE_COOLDOWN_MS,
  SUBMIT_GRACE_MS,
  SessionManager,
  mergeTurns,
} from "../src/session/manager"
import { DEFAULT_CONFIG, type QQBotConfig } from "../src/config"
import type { ChatTarget } from "../src/chat"
import type { HistoryOptions, HistoryPosition, HistoryProvider } from "../src/naplink/history"
import { MAX_PROMPT_IMAGES } from "../src/naplink/render"
import type { Logger } from "../src/logger"
import { ChatOverrides } from "../src/overrides"
import { accessConfig } from "./fixtures"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const group = (id: number): ChatTarget => ({ kind: "group", id })
const privateChat = (id: number): ChatTarget => ({ kind: "private", id })

interface Harness {
  manager: SessionManager
  prompts: Array<{ sessionID: string; text: string; id?: string; files?: unknown }>
  prompt: ReturnType<typeof vi.fn>
  synthetics: Array<{ sessionID: string; text: string }>
  storage: {
    get: ReturnType<typeof vi.fn>
    set: ReturnType<typeof vi.fn>
  }
  sessionGet: ReturnType<typeof vi.fn>
  sessionCreate: ReturnType<typeof vi.fn>
  sessionRemove: ReturnType<typeof vi.fn>
  sessionInterrupt: ReturnType<typeof vi.fn>
  sessionCompact: ReturnType<typeof vi.fn>
  switchAgent: ReturnType<typeof vi.fn>
  switchModel: ReturnType<typeof vi.fn>
  notices: Array<{ target: ChatTarget; text: string }>
}

function createHarness(
  overrides: Partial<QQBotConfig> = {},
  createId?: () => string,
  stored?: Record<string, string>,
  history?: HistoryProvider,
  positions?: Record<string, HistoryPosition>,
  /** 按聊天的 agent / 模型覆盖。 */
  chatOverrides?: ChatOverrides,
  /** 聊天归属：返回 false 表示这个聊天已经交给别的实例。 */
  ownsChat?: (target: ChatTarget) => boolean,
): Harness {
  const prompts: Harness["prompts"] = []
  const synthetics: Harness["synthetics"] = []
  let created = 0

  const storage: Harness["storage"] = {
    get: vi.fn(async (key: string) => {
      if (key === "positions") return positions
      if (key === "activity") return undefined
      return stored
    }),
    set: vi.fn(async () => {}),
  }
  const sessionGet = vi.fn(
    async (input: { sessionID: string }): Promise<Record<string, unknown>> => ({
      id: input.sessionID,
    }),
  )
  const sessionCreate = vi.fn(async () => {
    if (createId) return { id: createId() }
    created += 1
    return { id: `session-${created}` }
  })
  const prompt = vi.fn(
    async (input: { sessionID: string; text: string; id?: string; files?: unknown }) => {
      prompts.push(input)
    },
  )
  const notices: Array<{ target: ChatTarget; text: string }> = []

  const ctx = {
    location: { directory: "/tmp" },
    storage,
    session: {
      create: sessionCreate,
      get: sessionGet,
      remove: vi.fn(async () => {}),
      interrupt: vi.fn(async () => ({ interrupted: true })),
      compact: vi.fn(async () => ({ id: "compaction-1" })),
      prompt,
      synthetic: vi.fn(async (input: { sessionID: string; text: string }) => {
        synthetics.push(input)
      }),
      list: vi.fn(async () => ({ data: [], cursor: {} })),
      switchAgent: vi.fn(async () => {}),
      switchModel: vi.fn(async () => {}),
    },
  } as unknown as Plugin.Context

  const config: QQBotConfig = {
    ...DEFAULT_CONFIG,
    napcat: { url: "ws://127.0.0.1:3001" },
    access: accessConfig({ groups: [100] }),
    // 默认关掉消息收集窗口：这里测的是投递逻辑，窗口另有专门的用例。
    collect: { privateMs: 0, groupMs: 0 },
    ...overrides,
  }

  return {
    manager: new SessionManager(
      ctx,
      config,
      logger,
      { directory: "/tmp" },
      history,
      async (target, text) => {
        notices.push({ target, text })
      },
      chatOverrides,
      undefined,
      undefined,
      ownsChat,
    ),
    notices,
    prompts,
    prompt,
    synthetics,
    storage,
    sessionGet,
    sessionCreate,
    sessionRemove: (ctx.session as unknown as { remove: ReturnType<typeof vi.fn> }).remove,
    sessionInterrupt: (ctx.session as unknown as { interrupt: ReturnType<typeof vi.fn> }).interrupt,
    sessionCompact: (ctx.session as unknown as { compact: ReturnType<typeof vi.fn> }).compact,
    switchAgent: (ctx.session as unknown as { switchAgent: ReturnType<typeof vi.fn> }).switchAgent,
    switchModel: (ctx.session as unknown as { switchModel: ReturnType<typeof vi.fn> }).switchModel,
  }
}

describe("按聊天覆盖 agent 与模型", () => {
  const writeOverrides = async (
    file: string,
    chats: Record<string, Record<string, unknown>>,
  ): Promise<void> => {
    await writeFile(file, JSON.stringify({ chats }), "utf8")
  }

  it("新建会话时用覆盖里的 agent 与模型", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-overrides-agent-"))
    const file = join(dir, "chat-overrides.json")
    await writeOverrides(file, { "group:100": { agent: "helper", model: "openai/gpt-4o" } })
    const overrides = new ChatOverrides(file, logger)

    const { manager, sessionCreate } = createHarness(
      { agent: "default-agent", model: { providerID: "anthropic", id: "claude" } },
      undefined,
      undefined,
      undefined,
      undefined,
      overrides,
    )
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })

    expect(sessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: "helper",
        model: { providerID: "openai", id: "gpt-4o" },
      }),
    )
  })

  it("没有覆盖时沿用全局配置", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-overrides-agent-"))
    const file = join(dir, "chat-overrides.json")
    await writeOverrides(file, { "group:999": { agent: "other" } })
    const overrides = new ChatOverrides(file, logger)

    const { manager, sessionCreate } = createHarness(
      { agent: "default-agent" },
      undefined,
      undefined,
      undefined,
      undefined,
      overrides,
    )
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })

    expect(sessionCreate).toHaveBeenCalledWith(expect.objectContaining({ agent: "default-agent" }))
  })

  it("覆盖变化后切换已有会话", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-overrides-agent-"))
    const file = join(dir, "chat-overrides.json")
    await writeOverrides(file, { "group:100": { agent: "helper" } })
    const overrides = new ChatOverrides(file, logger)

    const { manager, switchAgent } = createHarness(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      overrides,
    )
    expect(await manager.ensureSession(group(100))).toBe("session-1")
    expect(switchAgent).not.toHaveBeenCalled()

    await writeOverrides(file, { "group:100": { agent: "other" } })
    const later = new Date(Date.now() + 5000)
    await utimes(file, later, later)

    expect(await manager.ensureSession(group(100))).toBe("session-1")
    expect(switchAgent).toHaveBeenCalledWith({ sessionID: "session-1", agent: "other" })
  })

  it("覆盖没有变化时不重复切换", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-overrides-agent-"))
    const file = join(dir, "chat-overrides.json")
    await writeOverrides(file, { "group:100": { agent: "helper" } })
    const overrides = new ChatOverrides(file, logger)

    const { manager, switchAgent, switchModel } = createHarness(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      overrides,
    )
    expect(await manager.ensureSession(group(100))).toBe("session-1")
    expect(await manager.ensureSession(group(100))).toBe("session-1")

    expect(switchAgent).not.toHaveBeenCalled()
    expect(switchModel).not.toHaveBeenCalled()
  })
})

describe("消息收集窗口", () => {
  it("私聊先攒着，到点再一起发", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts } = createHarness({ collect: { privateMs: 10_000, groupMs: 0 } })
      vi.setSystemTime(new Date(10_000))
      await manager.enqueue(privateChat(200), { text: "第一条", files: [], atMe: true })
      expect(prompts).toHaveLength(0)

      // 窗口期间又来一条：窗口不重置。
      await vi.advanceTimersByTimeAsync(2_000)
      await manager.enqueue(privateChat(200), { text: "第二条", files: [], atMe: true })
      expect(prompts).toHaveLength(0)

      // 窗口从第一条消息开始计时：到点后两条合并成一轮。
      await vi.advanceTimersByTimeAsync(8_000)
      expect(prompts).toHaveLength(1)
      expect(prompts[0]?.text).toBe("第一条\n第二条")
    } finally {
      vi.useRealTimers()
    }
  })

  it("群聊按群聊的窗口攒消息", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts } = createHarness({ collect: { privateMs: 0, groupMs: 60_000 } })
      vi.setSystemTime(new Date(10_000))
      await manager.enqueue(group(100), { text: "群消息", files: [], atMe: false })
      expect(prompts).toHaveLength(0)

      // 私聊不共用群聊的窗口。
      await manager.enqueue(privateChat(200), { text: "私聊消息", files: [], atMe: true })
      expect(prompts).toHaveLength(1)

      await vi.advanceTimersByTimeAsync(60_000)
      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.text).toBe("群消息")
    } finally {
      vi.useRealTimers()
    }
  })

  it("窗口为 0 时立刻回复", async () => {
    const { manager, prompts } = createHarness({ collect: { privateMs: 0, groupMs: 0 } })
    await manager.enqueue(privateChat(200), { text: "你好", files: [], atMe: true })
    expect(prompts).toHaveLength(1)
  })

  it("会话覆盖可以改这个聊天的窗口", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-overrides-collect-"))
    const file = join(dir, "chat-overrides.json")
    await writeFile(
      file,
      JSON.stringify({ chats: { "group:100": { "collect.groupMs": 100 } } }),
      "utf8",
    )
    const overrides = new ChatOverrides(file, logger)
    const { manager, prompts } = createHarness(
      { collect: { privateMs: 60_000, groupMs: 60_000 } },
      undefined,
      undefined,
      undefined,
      undefined,
      overrides,
    )
    await manager.enqueue(group(100), { text: "群消息", files: [], atMe: false })
    expect(prompts).toHaveLength(0)

    // 覆盖里的窗口比全局的短：到点后这条消息自己发出去了。
    await vi.waitFor(() => expect(prompts).toHaveLength(1), { timeout: 3_000 })
    expect(prompts[0]?.text).toBe("群消息")
  })

  it("重置聊天会丢掉攒着的消息", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts } = createHarness({ collect: { privateMs: 10_000, groupMs: 0 } })
      vi.setSystemTime(new Date(10_000))
      await manager.enqueue(privateChat(200), { text: "第一条", files: [], atMe: true })
      expect(prompts).toHaveLength(0)

      await manager.resetTarget(privateChat(200))
      await vi.advanceTimersByTimeAsync(10_000)
      expect(prompts).toHaveLength(0)
      expect(manager.snapshot()[0]?.buffered).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it("交接后新实例接着等窗口", async () => {
    vi.useFakeTimers()
    try {
      const first = createHarness({ collect: { privateMs: 0, groupMs: 10_000 } })
      vi.setSystemTime(new Date(10_000))
      await first.manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })

      const handover = await first.manager.exportHandover()
      expect(handover[0]?.collectUntil).toBe(20_000)

      const second = createHarness({ collect: { privateMs: 0, groupMs: 10_000 } })
      expect(await second.manager.adoptHandover(handover)).toBe(1)
      expect(second.manager.snapshot()[0]?.buffered).toBe(1)

      await vi.advanceTimersByTimeAsync(10_000)
      expect(second.prompts).toHaveLength(1)
      expect(second.prompts[0]?.text).toBe("第一条")
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("mergeTurns", () => {
  it("joins texts, collects files and keeps the at flag", () => {
    const merged = mergeTurns([
      { text: "第一条", files: [{ uri: "data:image/png;base64,AA", name: "a.png" }], atMe: false },
      { text: "第二条", files: [{ uri: "data:image/png;base64,BB", name: "b.png" }], atMe: true },
    ])
    expect(merged.text).toBe("第一条\n第二条")
    expect(merged.files).toHaveLength(2)
    expect(merged.atMe).toBe(true)
  })

  it("drops empty turns", () => {
    const merged = mergeTurns([{ text: "  ", files: [], atMe: false }])
    expect(merged.text).toBe("")
  })

  it("让被 @ 的消息压过同批次的不要回复标记", () => {
    const merged = mergeTurns([
      { text: "别回", files: [], atMe: false, suppress: true },
      { text: "在吗", files: [], atMe: true },
    ])
    expect(merged.atMe).toBe(true)
    expect(merged.suppress).toBeUndefined()
  })

  it("没有必回消息时保留不要回复标记", () => {
    const merged = mergeTurns([
      { text: "别回", files: [], atMe: false, suppress: true },
      { text: "随便聊聊", files: [], atMe: false },
    ])
    expect(merged.suppress).toBe(true)
  })

  it("caps the number of merged image files", () => {
    const files = Array.from({ length: MAX_PROMPT_IMAGES + 3 }, (_, index) => ({
      uri: `data:image/png;base64,${"A".repeat(16)}`,
      name: `image-${index}.png`,
    }))
    const merged = mergeTurns([{ text: "看图", files, atMe: false }])
    expect(merged.files).toHaveLength(MAX_PROMPT_IMAGES)
  })
})

describe("SessionManager", () => {
  it("creates a session and dispatches the first message", async () => {
    const { manager, prompts } = createHarness()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.text).toBe("你好")
    // 上游要求消息 ID 以 msg_ 开头，否则 session.prompt 会直接报 SchemaError。
    expect(prompts[0]?.id).toMatch(/^msg_/)
    expect(manager.targetForSession("session-1")).toEqual(group(100))
  })

  it("creates a private session with its own title and metadata", async () => {
    const { manager, prompts, sessionCreate } = createHarness({
      access: accessConfig({ users: [200] }),
    })
    await manager.enqueue(privateChat(200), { text: "你好", files: [], atMe: false })
    expect(prompts).toHaveLength(1)
    expect(manager.targetForSession("session-1")).toEqual(privateChat(200))
    expect(sessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "QQ 私聊 200",
        location: { directory: "/tmp/chats/private-200/workspace" },
        metadata: { qqTargetKind: "private", qqTargetId: 200 },
      }),
    )
  })

  it("keeps a group and a private chat with the same id apart", async () => {
    const { manager, prompts } = createHarness({
      access: accessConfig({ groups: [200], users: [200] }),
    })
    await manager.enqueue(group(200), { text: "群消息", files: [], atMe: false })
    await manager.enqueue(privateChat(200), { text: "私聊消息", files: [], atMe: false })
    expect(prompts).toHaveLength(2)
    expect(manager.targetForSession("session-1")).toEqual(group(200))
    expect(manager.targetForSession("session-2")).toEqual(privateChat(200))
  })

  it("restores the session binding from storage", async () => {
    const { manager, prompts } = createHarness({}, undefined, { "group:100": "session-restored" })
    await manager.load()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    expect(prompts[0]?.sessionID).toBe("session-restored")
    expect(manager.targetForSession("session-restored")).toEqual(group(100))
  })

  it("ignores legacy numeric bindings", async () => {
    const { manager, prompts } = createHarness({}, undefined, { "100": "session-old" })
    await manager.load()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    expect(prompts[0]?.sessionID).toBe("session-1")
  })

  it("persists a new session binding", async () => {
    const { manager, storage } = createHarness()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await vi.waitFor(() => {
      expect(storage.set).toHaveBeenCalledWith(
        "bindings",
        expect.objectContaining({
          "group:100": expect.objectContaining({ sessionID: "session-1" }),
        }),
      )
    })
  })

  it("ignores malformed stored bindings", async () => {
    const stored = { oops: "session-x", "group:100": 42 } as unknown as Record<string, string>
    const { manager, prompts } = createHarness({}, undefined, stored)
    await manager.load()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    expect(prompts[0]?.sessionID).toBe("session-1")
  })

  it("buffers messages while upstream is still running and flushes them on idle", async () => {
    const { manager, prompts } = createHarness()
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
    expect(prompts).toHaveLength(1)

    // idle 钩子里不投递，等真正空闲后再合并成新一轮。
    await manager.handleIdle("session-1")
    expect(prompts).toHaveLength(1)

    await manager.flushBuffered("session-1")
    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.text).toBe("第二条")
  })

  it("merges several buffered messages into one prompt", async () => {
    const { manager, prompts } = createHarness()
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
    await manager.enqueue(group(100), { text: "第三条", files: [], atMe: false })

    await manager.handleIdle("session-1")
    await manager.flushBuffered("session-1")
    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.text).toBe("第二条\n第三条")
  })

  it("ignores a late idle hook from the previous run", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts, synthetics, sessionGet } = createHarness()
      vi.setSystemTime(new Date(10_000))
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      expect(prompts).toHaveLength(1)

      vi.setSystemTime(new Date(11_000))
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      expect(prompts).toHaveLength(1)

      // 上一轮在 10.5s 结束，但结束信号直到新一轮投递后才到。
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(9_000), idle: new Date(10_500) },
      })
      await manager.flushBuffered("session-1")
      expect(prompts).toHaveLength(2)

      vi.setSystemTime(new Date(12_000))
      await manager.handleIdle("session-1")
      expect(synthetics).toHaveLength(0)
      expect(manager.currentTurn("session-1")?.text).toBe("第二条")

      // 上游还没记录新一轮的 busy，第三条不能被提前投递。
      await manager.enqueue(group(100), { text: "第三条", files: [], atMe: false })
      expect(prompts).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps the new turn when a duplicate end event arrives", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts, sessionGet } = createHarness()
      vi.setSystemTime(new Date(10_000))
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })

      vi.setSystemTime(new Date(11_000))
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      expect(prompts).toHaveLength(1)

      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(9_000), idle: new Date(10_500) },
      })
      await manager.flushBuffered("session-1")
      expect(prompts).toHaveLength(2)

      // 同一次执行又发来一个结束信号，不能清掉刚投递的轮次。
      vi.setSystemTime(new Date(11_500))
      await manager.flushBuffered("session-1")
      expect(manager.currentTurn("session-1")?.text).toBe("第二条")
    } finally {
      vi.useRealTimers()
    }
  })

  it("retries an ambiguous prompt with the same idempotency key", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompt, sessionGet } = createHarness()
      vi.setSystemTime(new Date(10_000))
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(9_000), idle: undefined },
      })
      prompt.mockRejectedValueOnce(new Error("timeout"))
      await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
      expect(prompt).toHaveBeenCalledTimes(1)

      vi.setSystemTime(new Date(10_000 + SUBMIT_GRACE_MS + 1))
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(10_000 + 5_000), idle: new Date(10_000 + 5_000) },
      })
      await manager.resumeBuffered()
      expect(prompt).toHaveBeenCalledTimes(2)

      const first = prompt.mock.calls[0]?.[0] as { id?: string } | undefined
      const second = prompt.mock.calls[1]?.[0] as { id?: string } | undefined
      expect(first?.id).toMatch(/^msg_/)
      expect(second?.id).toBe(first?.id)
    } finally {
      vi.useRealTimers()
    }
  })

  it("retries a failed delivery with the same id and the same content", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompt, sessionGet } = createHarness()
      vi.setSystemTime(new Date(10_000))
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(9_000), idle: new Date(9_500) },
      })
      // 上游可能已经收到，只是响应丢了。
      prompt.mockRejectedValueOnce(new Error("timeout"))
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      expect(prompt).toHaveBeenCalledTimes(1)

      vi.setSystemTime(new Date(20_000))
      await manager.resumeBuffered()
      expect(prompt).toHaveBeenCalledTimes(2)

      const first = prompt.mock.calls[0]?.[0] as { id?: string; text: string } | undefined
      const second = prompt.mock.calls[1]?.[0] as { id?: string; text: string } | undefined
      expect(second?.id).toBe(first?.id)
      expect(second?.text).toBe(first?.text)
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not merge a new message into the batch that is being retried", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompt, sessionGet } = createHarness()
      vi.setSystemTime(new Date(10_000))
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(9_000), idle: new Date(9_500) },
      })
      prompt.mockRejectedValueOnce(new Error("timeout"))
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      expect(prompt).toHaveBeenCalledTimes(1)

      // 重试期间又来了一条消息。
      vi.setSystemTime(new Date(20_000))
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      expect(prompt).toHaveBeenCalledTimes(2)

      const first = prompt.mock.calls[0]?.[0] as { id?: string; text: string } | undefined
      const second = prompt.mock.calls[1]?.[0] as { id?: string; text: string } | undefined
      // 重试的必须是原来那一批：同一个 id、同一段内容。
      expect(second?.id).toBe(first?.id)
      expect(second?.text).toBe("第一条")

      // 新到的消息单独成一批，不能混进正在重试的那一批。
      vi.setSystemTime(new Date(30_000))
      await manager.resumeBuffered()
      expect(prompt).toHaveBeenCalledTimes(3)

      const third = prompt.mock.calls[2]?.[0] as { id?: string; text: string } | undefined
      expect(third?.text).toBe("第二条")
      expect(third?.id).not.toBe(first?.id)
    } finally {
      vi.useRealTimers()
    }
  })

  it("drops the batch after the delivery limit and still delivers new messages", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompt, sessionGet } = createHarness()
      vi.setSystemTime(new Date(10_000))
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(9_000), idle: new Date(9_500) },
      })
      prompt.mockRejectedValue(new Error("upstream refused"))

      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      expect(prompt).toHaveBeenCalledTimes(1)

      // 重试到上限为止，同一批消息一共投递 PENDING_MAX_ATTEMPTS 次。
      await manager.resumeBuffered()
      expect(prompt).toHaveBeenCalledTimes(2)
      await manager.resumeBuffered()
      expect(prompt).toHaveBeenCalledTimes(PENDING_MAX_ATTEMPTS)

      // 超过上限后这一批被丢弃，不会继续重试。
      await manager.resumeBuffered()
      expect(prompt).toHaveBeenCalledTimes(PENDING_MAX_ATTEMPTS)

      // 丢弃之后新到的消息照常投递，不会被堵住。
      prompt.mockResolvedValue(undefined)
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      expect(prompt).toHaveBeenCalledTimes(PENDING_MAX_ATTEMPTS + 1)

      const first = prompt.mock.calls[0]?.[0] as { id?: string } | undefined
      const last = prompt.mock.calls.at(-1)?.[0] as { text?: string; id?: string } | undefined
      expect(last?.text).toBe("第二条")
      expect(last?.id).not.toBe(first?.id)
    } finally {
      vi.useRealTimers()
    }
  })

  it("never reuses an id for a different payload", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompt, prompts, sessionGet } = createHarness()
      // 模拟上游：同一个 id 带上不同内容会被拒绝。
      const seen = new Map<string, string>()
      const conflicts: string[] = []
      prompt.mockImplementation(async (input: { sessionID: string; text: string; id?: string }) => {
        const key = input.id ?? ""
        const previous = seen.get(key)
        if (previous !== undefined && previous !== input.text) {
          conflicts.push(`${key}: ${previous} -> ${input.text}`)
        }
        seen.set(key, input.text)
        prompts.push(input)
      })

      vi.setSystemTime(new Date(10_000))
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(9_000), idle: new Date(9_500) },
      })
      prompt.mockRejectedValueOnce(new Error("timeout"))
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })

      vi.setSystemTime(new Date(20_000))
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })

      vi.setSystemTime(new Date(30_000))
      await manager.resumeBuffered()

      expect(conflicts).toEqual([])
      // 两条消息都要送到上游，且分别使用不同的 id。
      expect(prompts.map((item) => item.text)).toContain("第一条")
      expect(prompts.map((item) => item.text)).toContain("第二条")
      const ids = new Set(prompts.map((item) => item.id))
      expect(ids.size).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("ignores stale end events even when the upstream idle timestamp is older than the newest dispatch", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts, sessionGet } = createHarness()
      vi.setSystemTime(new Date(10_000))
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      vi.setSystemTime(new Date(11_000))
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      expect(prompts).toHaveLength(1)

      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(9_000), idle: new Date(10_500) },
      })
      await manager.flushBuffered("session-1")
      expect(prompts).toHaveLength(2)

      vi.setSystemTime(new Date(12_000))
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(9_000), idle: new Date(10_600) },
      })
      await manager.handleExecutionEnd("session-1", "session.execution.succeeded")
      expect(manager.currentTurn("session-1")?.text).toBe("第二条")
    } finally {
      vi.useRealTimers()
    }
  })

  it("reports whether an incoming message id is new", () => {
    const { manager } = createHarness()
    expect(manager.rememberIncoming(group(100), "message-1")).toBe(true)
    expect(manager.rememberIncoming(group(100), "message-1")).toBe(false)
  })

  it("refuses to bind one session to two targets", async () => {
    const { manager, prompts } = createHarness(
      { access: accessConfig({ groups: [100, 200] }) },
      () => "session-1",
    )
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    expect(prompts).toHaveLength(1)

    // 复用同一个会话 ID 时必须拒绝，否则两个目标会共用一条会话。
    await manager.enqueue(group(200), { text: "第二条", files: [], atMe: false })
    expect(prompts).toHaveLength(1)
    expect(manager.targetForSession("session-1")).toEqual(group(100))
  })

  it("reminds the model when it never called the send tool", async () => {
    const { manager, synthetics } = createHarness()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await manager.handleIdle("session-1")
    expect(synthetics).toHaveLength(1)
    expect(synthetics[0]?.text).toContain("qq_send_message")
  })

  it("keeps the reason the current turn ended for diagnostics", async () => {
    const { manager } = createHarness()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    expect(manager.hasActiveTurn("session-1")).toBe(true)

    manager.markMessageSent("session-1")
    await manager.handleIdle("session-1")
    expect(manager.hasActiveTurn("session-1")).toBe(false)
    expect(manager.describeTurn("session-1")["lastClear"]).toEqual(
      expect.objectContaining({ reason: "handleIdle" }),
    )

    // 之后没有轮次时的清空不能覆盖上一次真正的原因。
    await manager.flushBuffered("session-1")
    expect(manager.describeTurn("session-1")["lastClear"]).toEqual(
      expect.objectContaining({ reason: "handleIdle" }),
    )
  })

  it("restores a turn that was still running when the process restarted", async () => {
    const { manager, storage, sessionGet } = createHarness()
    storage.get.mockImplementation(async (key: string) => {
      if (key === "bindings") return { "group:100": "session-1" }
      if (key === "inflight") {
        return {
          "group:100": {
            sessionID: "session-1",
            role: "owner",
            atMe: true,
            awaitingSend: true,
            reminders: 1,
            lastDispatchAt: 1000,
            idleAt: 0,
            at: 1500,
          },
        }
      }
      return undefined
    })
    sessionGet.mockResolvedValue({ id: "session-1", time: { busy: 2000, idle: 1000 } })

    await manager.load()
    expect(await manager.restoreInflight()).toBe(1)
    expect(manager.hasActiveTurn("session-1")).toBe(true)
    expect(manager.activeTurn("session-1")).toMatchObject({
      role: "owner",
      replied: false,
    })
    expect(manager.describeTurn("session-1")).toMatchObject({
      lastDispatchAt: 1000,
      reminders: 1,
    })
  })

  it("keeps an unfinished in-flight turn for resume after the upstream went idle", async () => {
    const { manager, storage, sessionGet, synthetics } = createHarness()
    storage.get.mockImplementation(async (key: string) => {
      if (key === "bindings") return { "group:100": "session-1" }
      if (key === "inflight") {
        return {
          "group:100": {
            sessionID: "session-1",
            role: "owner",
            atMe: false,
            awaitingSend: true,
            reminders: 0,
            lastDispatchAt: 1000,
            idleAt: 0,
            at: 1500,
          },
        }
      }
      return undefined
    })
    sessionGet.mockResolvedValue({ id: "session-1", time: { busy: 1000, idle: 2000 } })

    await manager.load()
    // 模型一句话都没发过：这一轮还留着，等实例装好后接着跑。
    expect(await manager.restoreInflight()).toBe(1)
    expect(manager.hasActiveTurn("session-1")).toBe(true)
    expect(await manager.resumePending()).toBe(1)
    expect(synthetics).toHaveLength(1)
    expect(synthetics[0]?.text).toContain("[续跑]")
    expect(manager.hasActiveTurn("session-1")).toBe(true)
  })

  it("recovers a running bound session even without a saved turn", async () => {
    const { manager, storage, sessionGet } = createHarness()
    storage.get.mockImplementation(async (key: string) => {
      if (key === "bindings") return { "group:100": "session-1" }
      return undefined
    })
    sessionGet.mockResolvedValue({ id: "session-1", time: { busy: 2000, idle: 1000 } })

    await manager.load()
    expect(await manager.restoreInflight()).toBe(1)
    expect(manager.hasActiveTurn("session-1")).toBe(true)
    // 没有记录时不知道原来的角色，按普通成员恢复。
    expect(manager.activeTurn("session-1")?.role).toBe("member")
  })

  it("gives a private owner chat the owner role from the bound target", async () => {
    const { manager } = createHarness({
      ownerQQ: 700,
      access: accessConfig({ users: [700] }),
    })
    await manager.enqueue(privateChat(700), { text: "你好", files: [], atMe: true })
    expect(manager.currentRole("session-1")).toBe("owner")
  })

  it("keeps the owner role for a private chat without a saved turn", async () => {
    const { manager, storage, sessionGet } = createHarness({
      ownerQQ: 700,
      access: accessConfig({ users: [700] }),
    })
    storage.get.mockImplementation(async (key: string) => {
      if (key === "bindings") return { "private:700": "session-1" }
      return undefined
    })
    sessionGet.mockResolvedValue({ id: "session-1", time: { busy: 2000, idle: 1000 } })

    await manager.load()
    expect(await manager.restoreInflight()).toBe(1)
    expect(manager.currentRole("session-1")).toBe("owner")
    expect(manager.activeTurn("session-1")?.role).toBe("owner")
  })

  it("uses the sender id when a turn carries no role", async () => {
    const { manager } = createHarness({ ownerQQ: 700 })
    await manager.enqueue(group(100), {
      text: "你好",
      files: [],
      atMe: true,
      senderId: "700",
    })
    expect(manager.currentRole("session-1")).toBe("owner")
  })

  it("recovers a group owner role from the sender id", async () => {
    const { manager, storage, sessionGet } = createHarness({ ownerQQ: 700 })
    storage.get.mockImplementation(async (key: string) => {
      if (key === "bindings") return { "group:100": "session-1" }
      if (key === "inflight") {
        return {
          "group:100": {
            sessionID: "session-1",
            senderId: "700",
            atMe: true,
            awaitingSend: true,
            reminders: 0,
            lastDispatchAt: 1000,
            idleAt: 0,
            at: 1500,
          },
        }
      }
      return undefined
    })
    sessionGet.mockResolvedValue({ id: "session-1", time: { busy: 2000, idle: 1000 } })

    await manager.load()
    expect(await manager.restoreInflight()).toBe(1)
    expect(manager.currentRole("session-1")).toBe("owner")
  })

  it("keeps the owner role when reminding the model", async () => {
    const { manager } = createHarness({
      ownerQQ: 700,
      access: accessConfig({ users: [700] }),
    })
    await manager.enqueue(privateChat(700), { text: "你好", files: [], atMe: true })
    await manager.handleIdle("session-1")
    expect(manager.currentRole("session-1")).toBe("owner")
  })

  it("persists the in-flight turn until the turn ends", async () => {
    const { manager, storage } = createHarness()
    const lastInflight = (): unknown =>
      storage.set.mock.calls.filter((call) => call[0] === "inflight").at(-1)?.[1]

    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await manager.flush()
    expect(lastInflight()).toMatchObject({
      "group:100": { sessionID: "session-1", awaitingSend: true },
    })

    manager.markMessageSent("session-1")
    await manager.handleIdle("session-1")
    await manager.flush()
    expect(lastInflight()).toEqual({})
  })

  it("stops reminding once the send tool was called", async () => {
    const { manager, synthetics } = createHarness()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    manager.markMessageSent("session-1")
    await manager.handleIdle("session-1")
    expect(synthetics).toHaveLength(0)
  })

  it("caps the number of reminders", async () => {
    const { manager, synthetics } = createHarness({ reminder: { enabled: true, max: 1 } })
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await manager.handleIdle("session-1")
    await manager.handleIdle("session-1")
    expect(synthetics).toHaveLength(1)
  })

  it("keeps the send permission after a reminder", async () => {
    const { manager } = createHarness({ reminder: { enabled: true, max: 1 } })
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await manager.handleIdle("session-1")
    // 提醒是新的一轮：模型还没发过东西，发送许可要留着，
    // 否则提醒里的发送会被发送守卫当成重复发送拒掉。
    expect(manager.describeTurn("session-1").awaitingSend).toBe(true)
  })

  it("ignores idle events of unrelated sessions", async () => {
    const { manager, synthetics } = createHarness()
    await manager.handleIdle("unknown")
    expect(synthetics).toHaveLength(0)
  })

  it("reuses an existing session when reuseSession is enabled", async () => {
    const { manager, prompts } = createHarness({ reuseSession: true })
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    expect(prompts).toHaveLength(1)
  })

  it("skips the reminder while background work is still running", async () => {
    const { manager, synthetics } = createHarness()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await manager.handleIdle("session-1", [{ sessionID: "session-1" }])
    expect(synthetics).toHaveLength(0)
  })

  it("keeps buffering while its own background work is still running", async () => {
    const { manager, prompts } = createHarness()
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    await manager.handleIdle("session-1", [{ sessionID: "session-1" }])

    // 后台任务还在跑，新消息必须排队，不能插进正在执行的会话。
    await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
    expect(prompts).toHaveLength(1)

    await manager.handleIdle("session-1")
    expect(prompts).toHaveLength(1)

    await manager.flushBuffered("session-1")
    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.text).toBe("第二条")
  })

  it("ignores background work owned by descendant sessions", async () => {
    const { manager, prompts } = createHarness()
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    manager.markMessageSent("session-1")
    await manager.handleIdle("session-1", [{ sessionID: "child-session" }])

    await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.text).toBe("第二条")
  })

  it("resumes delivery after an idle event without buffered messages", async () => {
    const { manager, prompts } = createHarness()
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    // 模拟控制类工作只更新会话状态、不触发 idle 钩子。
    await manager.flushBuffered("session-1")
    await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
    expect(prompts).toHaveLength(2)
  })

  it("does not flush the same buffered messages twice", async () => {
    const { manager, prompts } = createHarness()
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })

    await manager.flushBuffered("session-1")
    await manager.flushBuffered("session-1")
    expect(prompts).toHaveLength(2)
  })

  it("gives every user turn a fresh reminder budget", async () => {
    const { manager, synthetics } = createHarness({ reminder: { enabled: true, max: 1 } })
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    await manager.handleIdle("session-1")
    await manager.handleIdle("session-1")
    expect(synthetics).toHaveLength(1)

    // 新的用户轮次重新获得提醒预算。
    await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
    await manager.handleIdle("session-1")
    expect(synthetics).toHaveLength(2)
  })

  it("空闲提醒沿用上一轮的角色", async () => {
    const { manager } = createHarness({ reminder: { enabled: true, max: 1 } })
    await manager.enqueue(group(100), {
      text: "第一条",
      files: [],
      atMe: false,
      role: "admin",
    })
    await manager.handleIdle("session-1")
    expect(manager.activeTurn("session-1")?.role).toBe("admin")
  })

  it("releases buffered messages once upstream reports idle", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts, sessionGet } = createHarness()
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      expect(prompts).toHaveLength(1)

      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(1), idle: new Date(2) },
      })
      await vi.advanceTimersByTimeAsync(SUBMIT_GRACE_MS + 1)
      await manager.resumeBuffered()
      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.text).toBe("第二条")
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not rely on periodic resume to flush an already ended run", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts, sessionGet } = createHarness()
      vi.setSystemTime(new Date(10_000))
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      vi.setSystemTime(new Date(11_000))
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      expect(prompts).toHaveLength(1)

      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(9_500), idle: new Date(11_500) },
      })
      await manager.handleExecutionEnd("session-1", "session.execution.succeeded")
      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.text).toBe("第二条")
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps buffering while upstream is still running", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts, sessionGet } = createHarness()
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })

      // 上游还在执行：即使本地已经忙碌很久，也不能强行放行。
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(2), idle: undefined },
      })
      await vi.advanceTimersByTimeAsync(SUBMIT_GRACE_MS + 1)
      await manager.resumeBuffered()
      expect(prompts).toHaveLength(1)

      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(2), idle: new Date(1) },
      })
      await manager.resumeBuffered()
      expect(prompts).toHaveLength(1)

      sessionGet.mockResolvedValue({ id: "session-1", time: { busy: 2, idle: 3 } })
      await manager.resumeBuffered()
      expect(prompts).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("releases buffered messages when the upstream end event is lost", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts, sessionGet } = createHarness()
      vi.setSystemTime(new Date(10_000))
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      expect(prompts).toHaveLength(1)

      // 上游还在跑，第二条留在缓存里。
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(10_500), idle: new Date(9_500) },
      })
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      expect(prompts).toHaveLength(1)

      // 结束事件丢了：上游已经空闲，插件没收到任何结束事件。
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(10_500), idle: new Date(20_000) },
      })
      await vi.advanceTimersByTimeAsync(RESUME_INTERVAL_MS)
      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.text).toBe("第二条")

      // 消息都投出去了，兜底轮询随之停下。
      await vi.advanceTimersByTimeAsync(RESUME_INTERVAL_MS * 3)
      expect(prompts).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not interrupt a running turn while polling the buffer", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts, sessionGet } = createHarness()
      vi.setSystemTime(new Date(10_000))
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })

      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(10_500), idle: new Date(9_500) },
      })
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      expect(prompts).toHaveLength(1)

      // 上游还在执行，兜底轮询不能强行放行。
      await vi.advanceTimersByTimeAsync(RESUME_INTERVAL_MS)
      expect(prompts).toHaveLength(1)

      // 上游空闲后再等一轮就投出去。
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(10_500), idle: new Date(45_000) },
      })
      await vi.advanceTimersByTimeAsync(RESUME_INTERVAL_MS)
      expect(prompts).toHaveLength(2)
      expect(prompts[1]?.text).toBe("第二条")
    } finally {
      vi.useRealTimers()
    }
  })

  it("stops the buffer watchdog after the plugin is unloaded", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompts } = createHarness()
      vi.setSystemTime(new Date(10_000))
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      expect(prompts).toHaveLength(1)

      manager.dispose()
      await vi.advanceTimersByTimeAsync(RESUME_INTERVAL_MS)
      expect(prompts).toHaveLength(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not keep its own busy flag when upstream is idle", async () => {
    const { manager, prompts } = createHarness()
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    // 上游已经结束，本地不需要额外的释放动作。
    await manager.flushBuffered("session-1")

    await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.text).toBe("第二条")
  })

  it("resumes buffered messages when the model execution fails", async () => {
    const { manager, prompts } = createHarness()
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
    expect(prompts).toHaveLength(1)

    await manager.handleExecutionEnd("session-1", "session.execution.failed")
    expect(prompts).toHaveLength(2)
    expect(prompts[1]?.text).toBe("第二条")
  })

  it("posts a fixed notice when a turn fails before the model replies", async () => {
    const { manager, notices } = createHarness()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await manager.handleExecutionEnd("session-1", "session.execution.failed", "provider 500")
    expect(notices).toEqual([{ target: group(100), text: FAILURE_NOTICE }])
  })

  it("stays quiet when the model already sent a reply", async () => {
    const { manager, notices } = createHarness()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    manager.markMessageSent("session-1")
    await manager.handleExecutionEnd("session-1", "session.execution.failed")
    expect(notices).toHaveLength(0)
  })

  it("does not apologise for a failed proactive turn", async () => {
    const { manager, notices } = createHarness()
    await manager.enqueue(group(100), { text: "主动说话", files: [], atMe: false, proactive: true })
    await manager.handleExecutionEnd("session-1", "session.execution.failed")
    expect(notices).toHaveLength(0)
  })

  it("resumes an interrupted turn in the same session", async () => {
    const { manager, notices, synthetics } = createHarness()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await manager.handleExecutionEnd("session-1", "session.execution.interrupted")
    // 续跑走的是同一个会话：不另开一段对话。
    expect(synthetics).toHaveLength(1)
    expect(synthetics[0]?.sessionID).toBe("session-1")
    expect(synthetics[0]?.text).toContain("[续跑]")
    expect(notices).toEqual([{ target: group(100), text: RESUME_NOTICE }])
    // 续跑就是这一轮：轮次没有结束，缓存的消息等它跑完再投。
    expect(manager.hasActiveTurn("session-1")).toBe(true)
  })

  it("posts a failure notice once until processing recovers", async () => {
    vi.useFakeTimers()
    try {
      const { manager, notices } = createHarness()
      vi.setSystemTime(new Date(10_000))
      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      await manager.handleExecutionEnd("session-1", "session.execution.failed")

      // 连续失败不再按冷却时间重复提示。
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      await manager.handleExecutionEnd("session-1", "session.execution.failed")
      expect(notices).toHaveLength(1)
      vi.setSystemTime(new Date(10_000 + FAILURE_NOTICE_INTERVAL_MS * 2))
      await manager.enqueue(group(100), { text: "第三条", files: [], atMe: false })
      await manager.handleExecutionEnd("session-1", "session.execution.failed")
      expect(notices).toHaveLength(1)

      // 成功回复后重置，下一次失败再提示一次。
      await manager.enqueue(group(100), { text: "第四条", files: [], atMe: false })
      manager.markMessageSent("session-1")
      await manager.handleExecutionEnd("session-1", "session.execution.failed")
      await manager.enqueue(group(100), { text: "第五条", files: [], atMe: false })
      await manager.handleExecutionEnd("session-1", "session.execution.failed")
      expect(notices).toHaveLength(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("tells the chat when a batch is dropped after the delivery limit", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompt, sessionGet, notices } = createHarness()
      vi.setSystemTime(new Date(10_000))
      sessionGet.mockResolvedValue({
        id: "session-1",
        time: { busy: new Date(9_000), idle: new Date(9_500) },
      })
      prompt.mockRejectedValue(new Error("upstream refused"))

      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      // 第 2 次失败，仍保留这批消息。
      await manager.resumeBuffered()
      expect(notices).toHaveLength(0)

      // 这一轮重试到上限，批次被丢弃，群里补一条提示。
      await manager.resumeBuffered()
      expect(notices).toEqual([{ target: group(100), text: FAILURE_NOTICE }])
    } finally {
      vi.useRealTimers()
    }
  })

  it("retires the session that stopped accepting messages", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompt, sessionRemove } = createHarness()
      prompt.mockRejectedValue(new Error("upstream refused"))

      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      await manager.resumeBuffered()
      await manager.resumeBuffered()
      expect(prompt).toHaveBeenCalledTimes(PENDING_MAX_ATTEMPTS)

      // 收不下消息的会话被退役：删掉上游会话并解绑。
      expect(sessionRemove).toHaveBeenCalledTimes(1)
      expect(sessionRemove).toHaveBeenCalledWith({ sessionID: "session-1" })

      // 下一条消息走新会话，不会再撞上那个坏掉的会话。
      prompt.mockResolvedValue(undefined)
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      const last = prompt.mock.calls.at(-1)?.[0] as { sessionID?: string } | undefined
      expect(last?.sessionID).toBe("session-2")
    } finally {
      vi.useRealTimers()
    }
  })

  it("keeps the messages buffered during the failure and hands them to the new session", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompt, sessionRemove } = createHarness()
      prompt.mockRejectedValue(new Error("upstream refused"))

      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      // 失败期间又来一条，缓存里等着。
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })

      await manager.resumeBuffered()
      expect(sessionRemove).toHaveBeenCalledTimes(1)

      // 缓存里的消息交给新会话，不会跟着坏会话一起丢掉。
      const last = prompt.mock.calls.at(-1)?.[0] as
        { sessionID?: string; text?: string } | undefined
      expect(last?.sessionID).toBe("session-2")
      expect(last?.text).toBe("第二条")
    } finally {
      vi.useRealTimers()
    }
  })

  it("does not rebuild the session again during the cooldown", async () => {
    vi.useFakeTimers()
    try {
      const { manager, prompt, sessionRemove } = createHarness()
      prompt.mockRejectedValue(new Error("upstream refused"))

      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      await manager.resumeBuffered()
      await manager.resumeBuffered()
      expect(sessionRemove).toHaveBeenCalledTimes(1)

      // 新会话同样收不下消息，冷却期内不再重建。
      await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
      await manager.resumeBuffered()
      await manager.resumeBuffered()
      expect(sessionRemove).toHaveBeenCalledTimes(1)

      // 冷却过去之后才允许再重建。
      vi.setSystemTime(new Date(Date.now() + SESSION_RETIRE_COOLDOWN_MS + 1000))
      await manager.enqueue(group(100), { text: "第三条", files: [], atMe: false })
      await manager.resumeBuffered()
      await manager.resumeBuffered()
      expect(sessionRemove).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it("logs the session id when a delivery fails", async () => {
    const spy = vi.spyOn(logger, "error").mockImplementation(() => {})
    try {
      const { manager, prompt } = createHarness()
      prompt.mockRejectedValue(new Error("upstream refused"))

      await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
      const line = spy.mock.calls
        .map((call) => String(call[0]))
        .find((text) => text.includes("投递消息失败"))
      expect(line).toContain("session-1")
    } finally {
      spy.mockRestore()
    }
  })

  it("creates only one session for concurrent ensureSession calls", async () => {
    const { manager } = createHarness()
    const [first, second] = await Promise.all([
      manager.ensureSession(group(100)),
      manager.ensureSession(group(100)),
    ])
    expect(first).toBe("session-1")
    expect(second).toBe("session-1")
  })

  it("rebuilds a binding when the restored session no longer exists", async () => {
    const { manager, prompts, sessionGet } = createHarness({}, undefined, {
      "group:100": "gone",
    })
    // 这个会话已经没了：投递前的状态查询也会失败，重建绑定照旧进行。
    sessionGet.mockImplementation(async (input: { sessionID: string }) => {
      if (input.sessionID === "gone") throw new Error("not found")
      return { id: input.sessionID }
    })
    await manager.load()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    expect(prompts[0]?.sessionID).toBe("session-1")
    expect(manager.targetForSession("gone")).toBeUndefined()
  })

  it("does not create a proactive turn while a turn is active", async () => {
    const { manager, synthetics } = createHarness()
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await manager.proactive(group(100), "主动话题")
    expect(synthetics).toHaveLength(0)
  })

  it("主动说话按最低权限角色执行", async () => {
    const { manager } = createHarness()
    await manager.proactive(group(100), "主动话题")
    expect(manager.activeTurn("session-1")?.role).toBe("proactive")
  })

  it("drops the oldest buffered messages when the buffer is full", async () => {
    const { manager, prompts } = createHarness()
    await manager.enqueue(group(100), { text: "first", files: [], atMe: false })
    for (let index = 0; index < MAX_BUFFER_TURNS + 5; index += 1) {
      await manager.enqueue(group(100), { text: `buffered-${index}`, files: [], atMe: false })
    }
    await manager.handleIdle("session-1")
    await manager.flushBuffered("session-1")
    const merged = prompts[1]?.text ?? ""
    expect(merged).not.toContain("buffered-0")
    expect(merged).toContain(`buffered-${MAX_BUFFER_TURNS + 4}`)
  })

  it("flushes bindings and activity to storage", async () => {
    const { manager, storage } = createHarness()
    manager.touch(group(100))
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await manager.flush()
    expect(storage.set).toHaveBeenCalledWith(
      "bindings",
      expect.objectContaining({
        "group:100": expect.objectContaining({ sessionID: "session-1" }),
      }),
    )
    expect(storage.set).toHaveBeenCalledWith(
      "activity",
      expect.objectContaining({ "group:100": expect.any(Number) }),
    )
  })
})

describe("B1 冷启动补历史", () => {
  /** 造一个能记录调用参数的历史来源。 */
  function historyProvider(text: string) {
    return {
      fetch: vi.fn(async (_target: ChatTarget, _options: HistoryOptions) => ({ text, files: [] })),
    }
  }

  it("新建会话时把最近的历史拼在首轮消息前面", async () => {
    const history = historyProvider("<history>\n小明: 早上好\n</history>")
    const { manager, prompts } = createHarness({}, undefined, undefined, history)
    await manager.enqueue(group(100), {
      text: "你好",
      files: [],
      atMe: false,
      source: { id: "9", time: 900 },
    })
    expect(prompts[0]?.text).toBe("<history>\n小明: 早上好\n</history>\n你好")
    const options = history.fetch.mock.calls[0]?.[1]
    expect(options?.count).toBe(20)
    expect(options?.since).toBeUndefined()
  })

  it("恢复会话时只补上次位置之后的增量", async () => {
    const history = historyProvider("<history>\n离线期间的消息\n</history>")
    const { manager, prompts } = createHarness(
      {},
      undefined,
      { "group:100": "session-restored" },
      history,
      { "group:100": { id: "5", time: 100 } },
    )
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    expect(prompts[0]?.sessionID).toBe("session-restored")
    const options = history.fetch.mock.calls[0]?.[1]
    expect(options?.since).toEqual({ id: "5", time: 100 })
  })

  it("history.count 为 0 时关闭回填", async () => {
    const history = historyProvider("<history>\n不该出现\n</history>")
    const { manager, prompts } = createHarness(
      { history: { count: 0 } },
      undefined,
      undefined,
      history,
    )
    await manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    expect(history.fetch).not.toHaveBeenCalled()
    expect(prompts[0]?.text).toBe("你好")
  })

  it("每个目标每次运行只补一次", async () => {
    const history = historyProvider("<history>\n旧消息\n</history>")
    const { manager } = createHarness({}, undefined, undefined, history)
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
    expect(history.fetch).toHaveBeenCalledTimes(1)
  })

  it("补历史失败后下一轮继续补", async () => {
    const history = {
      fetch: vi
        .fn()
        .mockRejectedValueOnce(new Error("timeout"))
        .mockResolvedValueOnce({ text: "<history>\n补上了\n</history>", files: [] }),
    }
    const { manager, prompts } = createHarness({}, undefined, undefined, history)
    await manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    expect(prompts[0]?.text).toBe("第一条")

    await manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
    await manager.handleIdle("session-1")
    await manager.flushBuffered("session-1")

    expect(history.fetch).toHaveBeenCalledTimes(2)
    expect(prompts[1]?.text).toBe("<history>\n补上了\n</history>\n第二条")
  })

  it("投递成功后把位置写进存储", async () => {
    const { manager, storage } = createHarness()
    await manager.enqueue(group(100), {
      text: "你好",
      files: [],
      atMe: false,
      source: { id: "7", time: 200 },
    })
    await manager.flush()
    expect(storage.set).toHaveBeenCalledWith("positions", {
      "group:100": { id: "7", time: 200 },
    })
  })

  it("activeTurn 汇总目标、轮次与角色", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), {
      text: "你好",
      files: [],
      atMe: false,
      role: "admin",
    })

    const active = harness.manager.activeTurn("session-1")
    expect(active?.target).toEqual(group(100))
    expect(active?.turn.text).toBe("你好")
    expect(active?.role).toBe("admin")
    expect(harness.manager.activeTurn("session-x")).toBeUndefined()
  })

  it("keeps the last sender role after the turn ends", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), {
      text: "你好",
      files: [],
      atMe: false,
      role: "admin",
    })
    expect(harness.manager.currentRole("session-1")).toBe("admin")

    harness.manager.markMessageSent("session-1")
    await harness.manager.handleIdle("session-1")

    expect(harness.manager.hasActiveTurn("session-1")).toBe(false)
    expect(harness.manager.currentRole("session-1")).toBe("admin")
  })

  it("gives the reply permission only for the current turn", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    expect(harness.manager.canReply("session-1")).toBe(false)

    const granted = harness.manager.requestReply("session-1", "对方在提问")
    expect(granted.granted).toBe(true)
    expect(harness.manager.canReply("session-1")).toBe(true)

    // 轮次结束就收回权限：下一轮要重新说明理由。
    harness.manager.markMessageSent("session-1")
    await harness.manager.handleIdle("session-1")
    expect(harness.manager.canReply("session-1")).toBe(false)
    expect(harness.manager.describeTurn("session-1").replyAllowed).toBe(false)
  })

  it("新一轮开始就收回上一轮的发送许可", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await harness.manager.handleIdle("session-1")
    const granted = harness.manager.requestReply("session-1", "对方在提问")
    expect(granted.granted).toBe(true)
    expect(harness.manager.canReply("session-1")).toBe(true)

    // 轮次边界：下一轮无条件收回上一轮的许可，模型要重新说明理由。
    await harness.manager.enqueue(group(100), { text: "在吗", files: [], atMe: false })
    await harness.manager.flushBuffered("session-1")
    expect(harness.manager.canReply("session-1")).toBe(false)
    expect(harness.manager.describeTurn("session-1").replyReason).toBeUndefined()
  })

  it("重置聊天时打断执行中的回合并解绑会话", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    harness.sessionGet.mockResolvedValue({ id: "session-1", time: { busy: 2_000, idle: 0 } })

    const result = await harness.manager.resetTarget(group(100))

    expect(result).toEqual({ sessionID: "session-1", interrupted: true })
    expect(harness.sessionInterrupt).toHaveBeenCalledWith({ sessionID: "session-1" })
    expect(harness.sessionRemove).toHaveBeenCalledWith({ sessionID: "session-1" })
    expect(harness.manager.targetForSession("session-1")).toBeUndefined()
    expect(harness.manager.snapshot()[0]?.sessionID).toBeUndefined()

    // 下一条消息重新建会话。
    await harness.manager.enqueue(group(100), { text: "再来", files: [], atMe: false })
    expect(harness.prompts.at(-1)?.sessionID).toBe("session-2")
  })

  it("重置空闲聊天时不动上游会话之外的状态", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    harness.sessionGet.mockResolvedValue({ id: "session-1" })

    const result = await harness.manager.resetTarget(group(100))

    expect(result.interrupted).toBe(false)
    expect(harness.sessionInterrupt).not.toHaveBeenCalled()
    expect(harness.sessionRemove).toHaveBeenCalledWith({ sessionID: "session-1" })
  })

  it("停止回合时打断上游但保留会话与历史", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    harness.sessionGet.mockResolvedValue({ id: "session-1", time: { busy: 2_000, idle: 0 } })

    const result = await harness.manager.stopTarget(group(100))

    expect(result.interrupted).toBe(true)
    expect(harness.sessionInterrupt).toHaveBeenCalledWith({ sessionID: "session-1" })
    // 会话还在，下一条消息接着原会话继续。
    expect(harness.sessionRemove).not.toHaveBeenCalled()
    expect(harness.manager.targetForSession("session-1")).toEqual(group(100))
    expect(harness.manager.snapshot()[0]?.sessionID).toBe("session-1")
  })

  it("停止回合时丢掉排队中的消息", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    // 上游一直在跑，后续消息只能排队。
    harness.sessionGet.mockResolvedValue({ id: "session-1", time: { busy: 2_000, idle: 0 } })
    await harness.manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })
    await harness.manager.enqueue(group(100), { text: "第三条", files: [], atMe: false })
    expect(harness.manager.snapshot()[0]?.buffered).toBe(2)

    const result = await harness.manager.stopTarget(group(100))

    expect(result.dropped).toBe(2)
    expect(harness.manager.snapshot()[0]?.buffered).toBe(0)
    expect(harness.prompts).toHaveLength(1)
  })

  it("停止空闲聊天时不打断上游", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    harness.sessionGet.mockResolvedValue({ id: "session-1" })

    const result = await harness.manager.stopTarget(group(100))

    expect(result.interrupted).toBe(false)
    expect(harness.sessionInterrupt).not.toHaveBeenCalled()
  })

  it("压缩空闲聊天时把请求交给上游", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await harness.manager.handleExecutionEnd("session-1", "session.execution.succeeded")
    harness.sessionGet.mockResolvedValue({ id: "session-1" })

    const result = await harness.manager.compactTarget(group(100))

    expect(result).toEqual({ compacted: true })
    expect(harness.sessionCompact).toHaveBeenCalledWith({ sessionID: "session-1" })
  })

  it("压缩执行中的聊天时拒绝", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    harness.sessionGet.mockResolvedValue({ id: "session-1", time: { busy: 2_000, idle: 0 } })

    const result = await harness.manager.compactTarget(group(100))

    expect(result).toEqual({ compacted: false, reason: "busy" })
    expect(harness.sessionCompact).not.toHaveBeenCalled()
  })

  it("压缩没有会话的聊天时拒绝", async () => {
    const harness = createHarness()

    const result = await harness.manager.compactTarget(group(100))

    expect(result).toEqual({ compacted: false, reason: "no-session" })
    expect(harness.sessionCompact).not.toHaveBeenCalled()
  })

  it("合并批次时按最低权限保留角色", () => {
    expect(
      mergeTurns([
        { text: "a", files: [], atMe: false, role: "owner" },
        { text: "b", files: [], atMe: false, role: "member" },
      ]).role,
    ).toBe("member")
    expect(
      mergeTurns([
        { text: "a", files: [], atMe: false, role: "admin" },
        { text: "b", files: [], atMe: false, role: "owner" },
      ]).role,
    ).toBe("admin")
    // 主动说话的权限比普通成员还低，混进同一批时以它为准。
    expect(
      mergeTurns([
        { text: "a", files: [], atMe: false, role: "member" },
        { text: "b", files: [], atMe: true, role: "proactive" },
      ]).role,
    ).toBe("proactive")
  })

  it("合并批次时保留必回原因", () => {
    const merged = mergeTurns([
      { text: "a", files: [], atMe: false },
      { text: "b", files: [], atMe: true, wake: "prefix" },
    ])
    expect(merged.atMe).toBe(true)
    expect(merged.wake).toBe("prefix")
  })

  it("合并批次时保留最后一条消息的位置", () => {
    const merged = mergeTurns([
      { text: "a", files: [], atMe: false, source: { id: "1", time: 1 } },
      { text: "b", files: [], atMe: false, source: { id: "2", time: 2 } },
    ])
    expect(merged.source).toEqual({ id: "2", time: 2 })
  })
})

describe("实例交接", () => {
  it("导处在途状态并交给新实例接手", async () => {
    const first = createHarness()
    await first.manager.enqueue(group(100), {
      text: "你好",
      files: [],
      atMe: true,
      role: "admin",
      source: { id: "7", time: 200 },
    })

    const handover = await first.manager.exportHandover()
    expect(handover).toHaveLength(1)
    expect(handover[0]?.sessionID).toBe("session-1")
    expect(handover[0]?.current?.text).toBe("你好")

    const second = createHarness()
    expect(await second.manager.adoptHandover(handover)).toBe(1)
    // 接手后这一轮还在，模型再调用发送工具不会被当成没有轮次。
    expect(second.manager.hasActiveTurn("session-1")).toBe(true)
    const active = second.manager.activeTurn("session-1")
    expect(active?.target).toEqual(group(100))
    expect(active?.role).toBe("admin")
    expect(active?.turn.text).toBe("你好")
  })

  it("交接时等在途投递落地再导出", async () => {
    const harness = createHarness()
    // 会话创建慢一点：模拟正卡在投递中途。
    harness.sessionCreate.mockImplementation(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 200))
      return { id: "session-1" }
    })

    const pending = harness.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })
    await vi.waitFor(() => expect(harness.sessionCreate).toHaveBeenCalled())

    // 会话还没定下来时导出，要等这一轮投递落地，交出去的状态才接得住。
    const handover = await harness.manager.exportHandover()
    expect(handover[0]?.sessionID).toBe("session-1")
    expect(handover[0]?.current?.text).toBe("你好")
    await pending
  })

  it("交接时把排队的消息一起带过去", async () => {
    const first = createHarness()
    await first.manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    await first.manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })

    const handover = await first.manager.exportHandover()
    expect(handover[0]?.buffer.map((turn) => turn.text)).toEqual(["第二条"])

    const second = createHarness()
    expect(await second.manager.adoptHandover(handover)).toBe(1)
    expect(second.manager.snapshot()[0]?.buffered).toBe(1)
  })

  it("没有在途消息时不导出状态", async () => {
    const { manager } = createHarness()
    expect(await manager.exportHandover()).toEqual([])
  })

  it("上游会话已经不在时丢弃这轮状态", async () => {
    const first = createHarness()
    await first.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })

    const second = createHarness()
    second.sessionGet.mockRejectedValue(new Error("会话不存在"))
    expect(await second.manager.adoptHandover(await first.manager.exportHandover())).toBe(0)
    expect(second.manager.hasActiveTurn("session-1")).toBe(false)
  })

  it("新实例自己已经在跑时不接手", async () => {
    const first = createHarness()
    await first.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })

    const second = createHarness()
    await second.manager.enqueue(group(100), { text: "另一条", files: [], atMe: false })
    expect(await second.manager.adoptHandover(await first.manager.exportHandover())).toBe(0)
    expect(second.manager.currentTurn("session-1")?.text).toBe("另一条")
  })

  it("目标已经不在放行名单里时不接手", async () => {
    const first = createHarness()
    await first.manager.enqueue(group(100), { text: "你好", files: [], atMe: false })

    const second = createHarness()
    const handover = (await first.manager.exportHandover()).map((item) => ({
      ...item,
      target: group(999),
    }))
    expect(await second.manager.adoptHandover(handover)).toBe(0)
    expect(second.manager.hasActiveTurn("session-1")).toBe(false)
  })

  it("轮次没有绑定会话时只接手排队的消息", async () => {
    const first = createHarness()
    await first.manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    await first.manager.enqueue(group(100), { text: "第二条", files: [], atMe: false })

    const second = createHarness()
    const handover = (await first.manager.exportHandover()).map((item) => ({
      ...item,
      sessionID: undefined,
    }))
    expect(await second.manager.adoptHandover(handover)).toBe(1)
    // 没有会话的轮次根本没投到上游，接过来也只是个空壳：接手的是排队的消息。
    expect(second.manager.currentTurn("session-1")?.text).toBe("第二条")
    // 排队的消息接手后立刻投出去，不能干等着下一条 QQ 消息。
    expect(second.prompts).toHaveLength(1)
    expect(second.prompts[0]?.text).toBe("第二条")
  })

  it("接手的收集窗口已经过期时立刻投递", async () => {
    vi.useFakeTimers()
    try {
      const first = createHarness({ collect: { privateMs: 0, groupMs: 10_000 } })
      vi.setSystemTime(new Date(10_000))
      await first.manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })

      const handover = await first.manager.exportHandover()
      expect(handover[0]?.collectUntil).toBe(20_000)

      // 窗口在交接之前就过了：新实例接手后要马上投递，不能干等着新消息。
      vi.setSystemTime(new Date(30_000))
      const second = createHarness({ collect: { privateMs: 0, groupMs: 10_000 } })
      expect(await second.manager.adoptHandover(handover)).toBe(1)
      expect(second.prompts).toHaveLength(1)
      expect(second.prompts[0]?.text).toBe("第一条")
    } finally {
      vi.useRealTimers()
    }
  })

  it("接手的失败批次接手后会重试", async () => {
    const first = createHarness()
    first.prompt.mockRejectedValueOnce(new Error("上游拒绝"))
    await first.manager.enqueue(group(100), { text: "会失败的一条", files: [], atMe: false })
    expect(first.manager.snapshot()[0]?.pending).toBe(true)

    const handover = await first.manager.exportHandover()
    expect(handover[0]?.pending).toBeDefined()

    const second = createHarness()
    expect(await second.manager.adoptHandover(handover)).toBe(1)
    // 失败批次接手后会重试，不用等下一条消息。
    expect(second.prompts).toHaveLength(1)
    expect(second.prompts[0]?.text).toBe("会失败的一条")
  })

  it("接手的缓存消息不会在补历史时重复", async () => {
    const first = createHarness()
    await first.manager.enqueue(group(100), { text: "第一条", files: [], atMe: false })
    await first.manager.enqueue(group(100), {
      text: "第二条",
      files: [],
      atMe: false,
      source: { id: "9", time: 900 },
    })

    const second = createHarness()
    await second.manager.adoptHandover(await first.manager.exportHandover())
    expect(second.manager.isKnownMessage(group(100), "9")).toBe(true)
  })

  it("接手后不会把上一实例已经投过的消息再投一遍", async () => {
    const first = createHarness()
    await first.manager.enqueue(group(100), {
      text: "已经投过的一条",
      files: [],
      atMe: false,
      source: { id: "7", time: 200 },
    })

    const second = createHarness()
    expect(await second.manager.adoptHandover(await first.manager.exportHandover())).toBe(1)
    // 上一实例已经投给模型的消息，接手方要认得它：
    // NapCat 重连重放同一条消息时不能再投一遍。
    expect(second.manager.isKnownMessage(group(100), "7")).toBe(true)
    expect(second.manager.rememberIncoming(group(100), "7")).toBe(false)
  })

  it("上游已经空闲的那一轮也算收过", async () => {
    const harness = createHarness()
    // 这一轮投出去过，模型也回过话：接手时它被当成已经跑完而丢掉。
    const adopted = await harness.manager.adoptHandover([
      {
        target: group(100),
        sessionID: "session-1",
        current: {
          id: "turn-1",
          text: "已经回过话的一条",
          files: [],
          atMe: false,
          role: "member",
          source: { id: "7", time: 200 },
        },
        awaitingSend: false,
        reminders: 0,
        lastDispatchAt: 200,
        idleAt: 300,
        buffer: [],
        pendingAttempts: 0,
      },
    ])
    expect(adopted).toBe(1)
    // 丢掉的是轮次，不是这条消息：NapCat 重放时不能再投一遍。
    expect(harness.manager.isKnownMessage(group(100), "7")).toBe(true)
  })

  it("空消息不投进会话", async () => {
    const harness = createHarness()
    await harness.manager.enqueue(group(100), { text: "   ", files: [], atMe: false })
    // 空轮次投进去，模型只会拿着只有历史的提示白跑一轮。
    expect(harness.prompts).toHaveLength(0)
  })

  it("聊天交给别的实例后不再投递本地的在途消息", async () => {
    let owned = true
    const harness = createHarness(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => owned,
    )
    await harness.manager.enqueue(group(100), {
      text: "交给别人之前收到的",
      files: [],
      atMe: false,
      source: { id: "7", time: 200 },
    })
    // 这一轮已经投出去了。
    expect(harness.prompts).toHaveLength(1)

    // 聊天交给了别的实例：在途消息已经交接过去，本地这份不能再投。
    owned = false
    await harness.manager.enqueue(group(100), {
      text: "交接之后才收到的",
      files: [],
      atMe: false,
      source: { id: "8", time: 300 },
    })
    await harness.manager.flushBuffered("session-1")
    // 本地这一份不投：同一段对话在同一个上游会话里出现两次，模型会答两次。
    expect(harness.prompts).toHaveLength(1)
    // 本地这份先留着：清它的是交接那一步，写进共享存储成功之后才清。
    // 交接还没写完就先清掉，这批消息就两边都收不到。
    expect(harness.manager.snapshot()[0]?.buffered).toBe(1)
  })

  it("交接写进共享存储之后才清掉本地的在途消息", async () => {
    let owned = true
    const harness = createHarness(
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      () => owned,
    )
    await harness.manager.enqueue(group(100), {
      text: "交给别人之前收到的",
      files: [],
      atMe: false,
      source: { id: "7", time: 200 },
    })
    owned = false
    await harness.manager.enqueue(group(100), {
      text: "交接之后才收到的",
      files: [],
      atMe: false,
      source: { id: "8", time: 300 },
    })
    await harness.manager.flushBuffered("session-1")
    expect(harness.manager.snapshot()[0]?.buffered).toBe(1)

    // 交接写进共享存储：接手方接手，本地这份才清掉。
    await harness.manager.handoverChat(group(100))
    expect(harness.manager.snapshot()[0]?.buffered).toBe(0)
  })

  it("接手后把绑定与位置写进存储", async () => {
    const first = createHarness()
    await first.manager.enqueue(group(100), {
      text: "你好",
      files: [],
      atMe: false,
      source: { id: "7", time: 200 },
    })

    const second = createHarness()
    await second.manager.adoptHandover(await first.manager.exportHandover())
    await second.manager.flush()
    expect(second.storage.set).toHaveBeenCalledWith(
      "bindings",
      expect.objectContaining({
        "group:100": expect.objectContaining({ sessionID: "session-1" }),
      }),
    )
    expect(second.storage.set).toHaveBeenCalledWith("positions", {
      "group:100": { id: "7", time: 200 },
    })
  })
})
