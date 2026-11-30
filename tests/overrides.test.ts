import { describe, expect, it, vi } from "vitest"
import { mkdtemp, writeFile, utimes } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  chatMuted,
  ChatOverrides,
  collectWindowMs,
  defaultChatOverrides,
  DEFAULT_COLLECT_POLICY,
  DEFAULT_WAKE_POLICY,
  describeOverride,
  ignoredByPrefix,
  parseChatOverrides,
  proactiveAllowed,
  wakeDecision,
  type WakeContext,
} from "../src/overrides"
import type { Logger } from "../src/logger"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const group = (id: number) => ({ kind: "group" as const, id })
const priv = (id: number) => ({ kind: "private" as const, id })

/** 构造一次唤醒判定需要的消息特征。 */
const ctx = (partial: Partial<WakeContext> = {}): WakeContext => ({
  mentioned: false,
  atAll: false,
  atOthersFirst: false,
  replyToSelf: false,
  text: "",
  ...partial,
})

describe("collectWindowMs", () => {
  it("覆盖优先于全局配置", () => {
    const policy = { privateMs: 10_000, groupMs: 60_000 }
    expect(collectWindowMs({}, priv(200), policy)).toBe(10_000)
    expect(collectWindowMs({}, group(100), policy)).toBe(60_000)
    expect(collectWindowMs({ "collect.privateMs": 500 }, priv(200), policy)).toBe(500)
    expect(collectWindowMs({ "collect.groupMs": 500 }, group(100), policy)).toBe(500)
  })

  it("私聊不看群聊的窗口，群聊不看私聊的窗口", () => {
    const policy = { privateMs: 10_000, groupMs: 60_000 }
    expect(collectWindowMs({ "collect.groupMs": 500 }, priv(200), policy)).toBe(10_000)
    expect(collectWindowMs({ "collect.privateMs": 500 }, group(100), policy)).toBe(60_000)
  })

  it("0 表示立即回复", () => {
    const policy = { privateMs: 10_000, groupMs: 60_000 }
    expect(collectWindowMs({ "collect.privateMs": 0 }, priv(200), policy)).toBe(0)
    expect(collectWindowMs({}, priv(200), { privateMs: 0, groupMs: 0 })).toBe(0)
  })

  it("没给策略时用全局默认值", () => {
    expect(collectWindowMs({}, priv(200))).toBe(DEFAULT_COLLECT_POLICY.privateMs)
    expect(collectWindowMs({}, group(100))).toBe(DEFAULT_COLLECT_POLICY.groupMs)
  })
})

describe("parseChatOverrides", () => {
  it("忽略不是对象的配置", () => {
    const warn = vi.fn()
    expect(parseChatOverrides("nope", warn)).toEqual(defaultChatOverrides())
    expect(warn).toHaveBeenCalled()
  })

  it("chats 不是对象时忽略", () => {
    const warn = vi.fn()
    expect(parseChatOverrides({ chats: [] }, warn)).toEqual(defaultChatOverrides())
    expect(warn).toHaveBeenCalled()
  })

  it("读取合法的覆盖项", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      {
        chats: {
          "group:100": { wake: "prefix", "wake.prefixes": ["bot,"], "proactive.enabled": false },
        },
      },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({
      wake: "prefix",
      "wake.prefixes": ["bot,"],
      "proactive.enabled": false,
    })
    expect(warn).not.toHaveBeenCalled()
  })

  it("读取聊天指定的工具配置档", () => {
    const warn = vi.fn()
    const file = parseChatOverrides({ chats: { "group:100": { profile: "readonly" } } }, warn)
    expect(file.chats["group:100"]).toEqual({ profile: "readonly" })
    expect(warn).not.toHaveBeenCalled()
  })

  it("配置档不是非空字符串时忽略这一项", () => {
    const warn = vi.fn()
    const file = parseChatOverrides({ chats: { "group:100": { profile: 42 } } }, warn)
    expect(file.chats["group:100"]).toEqual({})
    expect(warn).toHaveBeenCalled()
    const blank = parseChatOverrides({ chats: { "group:100": { profile: "  " } } }, warn)
    expect(blank.chats["group:100"]).toEqual({})
  })

  it("写错的字段只忽略这一项", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      { chats: { "group:100": { wake: "loud", "proactive.enabled": "yes" } } },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({})
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it("读取日记开关", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      {
        chats: {
          "group:100": { "diary.enabled": true },
          "private:200": { "diary.enabled": false },
        },
      },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({ "diary.enabled": true })
    expect(file.chats["private:200"]).toEqual({ "diary.enabled": false })
    expect(warn).not.toHaveBeenCalled()
  })

  it("日记开关写错时只忽略这一项", () => {
    const warn = vi.fn()
    const file = parseChatOverrides({ chats: { "group:100": { "diary.enabled": "yes" } } }, warn)
    expect(file.chats["group:100"]).toEqual({})
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("读取消息收集窗口", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      {
        chats: {
          "group:100": { "collect.groupMs": 30_000 },
          "private:200": { "collect.privateMs": 5_000 },
        },
      },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({ "collect.groupMs": 30_000 })
    expect(file.chats["private:200"]).toEqual({ "collect.privateMs": 5_000 })
    expect(warn).not.toHaveBeenCalled()
  })

  it("收集窗口写错时只忽略这一项", () => {
    const warn = vi.fn()
    const file = parseChatOverrides({ chats: { "group:100": { "collect.groupMs": -1 } } }, warn)
    expect(file.chats["group:100"]).toEqual({})
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it("收集窗口与聊天类型对不上时忽略并告警", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      {
        chats: {
          "group:100": { "collect.privateMs": 5_000 },
          "private:200": { "collect.groupMs": 5_000 },
        },
      },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({})
    expect(file.chats["private:200"]).toEqual({})
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it("读取 agent、model 与 soulPath 覆盖", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      {
        chats: {
          "group:100": {
            agent: "reviewer",
            model: "anthropic/claude-sonnet-4",
            soulPath: "souls/reviewer.txt",
          },
        },
      },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({
      agent: "reviewer",
      model: { providerID: "anthropic", id: "claude-sonnet-4" },
      soulPath: "souls/reviewer.txt",
    })
    expect(warn).not.toHaveBeenCalled()
  })

  it("会话键与全局项同名：soulName 也能覆盖", () => {
    const warn = vi.fn()
    const file = parseChatOverrides({ chats: { "group:100": { soulName: "reviewer.txt" } } }, warn)
    expect(file.chats["group:100"]).toEqual({ soulName: "reviewer.txt" })
    expect(warn).not.toHaveBeenCalled()
  })

  it("model 带 variant 时保留 variant", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      { chats: { "group:100": { model: "openai/gpt-5#high" } } },
      warn,
    )
    expect(file.chats["group:100"]?.model).toEqual({
      providerID: "openai",
      id: "gpt-5",
      variant: "high",
    })
  })

  it("写错的 agent、model 与 soulPath 只忽略这一项", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      {
        chats: {
          "group:100": { agent: "", model: "没有斜杠", soulPath: "  " },
        },
      },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({})
    expect(warn).toHaveBeenCalledTimes(3)
  })

  it("prefix 唤醒缺前缀时退回被 @ 才必回", () => {
    const warn = vi.fn()
    const file = parseChatOverrides({ chats: { "group:100": { wake: "prefix" } } }, warn)
    expect(file.chats["group:100"]).toEqual({})
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("wake.prefixes"))
  })

  it("wake.prefixes 不是字符串数组时忽略", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      {
        chats: {
          "group:100": { "wake.prefixes": "bot," },
          "group:200": { "wake.prefixes": ["  "] },
        },
      },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({})
    expect(file.chats["group:200"]).toEqual({})
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it("读取忽略前缀", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      { chats: { "group:100": { "wake.ignorePrefixes": ["!", "bot,"] } } },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({ "wake.ignorePrefixes": ["!", "bot,"] })
    expect(warn).not.toHaveBeenCalled()
  })

  it("wake.ignorePrefixes 写错时只忽略这一项", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      {
        chats: {
          "group:100": { "wake.ignorePrefixes": "!" },
          "group:200": { "wake.ignorePrefixes": ["  "] },
        },
      },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({})
    expect(file.chats["group:200"]).toEqual({})
    expect(warn).toHaveBeenCalledTimes(2)
  })

  it("读取主动说话概率", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      { chats: { "group:100": { "proactive.startProbability": 0.25 } } },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({ "proactive.startProbability": 0.25 })
    expect(warn).not.toHaveBeenCalled()
  })

  it("概率写错时忽略这一项", () => {
    const warn = vi.fn()
    const file = parseChatOverrides(
      {
        chats: {
          "group:100": { "proactive.startProbability": 1.5 },
          "group:200": { "proactive.startProbability": "abc" },
        },
      },
      warn,
    )
    expect(file.chats["group:100"]).toEqual({})
    expect(file.chats["group:200"]).toEqual({})
    expect(warn).toHaveBeenCalledTimes(2)
  })
})

describe("chatMuted", () => {
  it("只有群聊的 none 才静音", () => {
    expect(chatMuted({ wake: "none" }, group(100))).toBe(true)
    expect(chatMuted({ wake: "none" }, priv(200))).toBe(false)
    expect(chatMuted({ wake: "all" }, group(100))).toBe(false)
  })
})

describe("ignoredByPrefix", () => {
  const policy = { ...DEFAULT_WAKE_POLICY, ignorePrefixes: ["!"] }

  it("命中全局忽略前缀", () => {
    expect(ignoredByPrefix({}, "!别的机器人", policy)).toBe(true)
    expect(ignoredByPrefix({}, "  !别的机器人", policy)).toBe(true)
    expect(ignoredByPrefix({}, "闲聊", policy)).toBe(false)
  })

  it("会话覆盖的忽略前缀替换全局的", () => {
    expect(ignoredByPrefix({ "wake.ignorePrefixes": ["@bot"] }, "!别的机器人", policy)).toBe(false)
    expect(ignoredByPrefix({ "wake.ignorePrefixes": ["@bot"] }, "@bot 别理我", policy)).toBe(true)
  })

  it("默认没有忽略前缀", () => {
    expect(ignoredByPrefix({}, "!别的机器人")).toBe(false)
  })
})

describe("wakeDecision", () => {
  it("私聊永远必回", () => {
    expect(wakeDecision({}, priv(200), ctx({ text: "在吗" }))).toEqual({
      required: true,
      reason: "private",
    })
  })

  it("默认只在被 @ 时必回", () => {
    expect(wakeDecision({}, group(100), ctx({ text: "闲聊" }))).toEqual({ required: false })
    expect(wakeDecision({}, group(100), ctx({ mentioned: true, text: "@机器人 你好" }))).toEqual({
      required: true,
      reason: "mention",
    })
  })

  it("all 让群里每条消息都必回", () => {
    expect(wakeDecision({ wake: "all" }, group(100), ctx({ text: "闲聊" }))).toEqual({
      required: true,
      reason: "all",
    })
  })

  it("none 不必回", () => {
    expect(
      wakeDecision({ wake: "none" }, group(100), ctx({ mentioned: true, text: "@机器人 你好" })),
    ).toEqual({
      required: false,
    })
  })

  it("prefix 只在前缀命中时必回，被 @ 也算", () => {
    const override = { wake: "prefix" as const, "wake.prefixes": ["bot,"] }
    expect(wakeDecision(override, group(100), ctx({ text: "bot, 查一下" }))).toEqual({
      required: true,
      reason: "prefix",
    })
    expect(wakeDecision(override, group(100), ctx({ text: "  bot, 查一下" }))).toEqual({
      required: true,
      reason: "prefix",
    })
    expect(wakeDecision(override, group(100), ctx({ text: "闲聊" }))).toEqual({ required: false })
    expect(
      wakeDecision(override, group(100), ctx({ mentioned: true, text: "@机器人 你好" })),
    ).toEqual({
      required: true,
      reason: "mention",
    })
  })

  it("wake.prefixes 可写多个，命中任意一个都必回", () => {
    const override = { wake: "prefix" as const, "wake.prefixes": ["bot,", "小助手"] }
    expect(wakeDecision(override, group(100), ctx({ text: "小助手 在吗" }))).toEqual({
      required: true,
      reason: "prefix",
    })
    expect(wakeDecision(override, group(100), ctx({ text: "bot, 查一下" }))).toEqual({
      required: true,
      reason: "prefix",
    })
    expect(wakeDecision(override, group(100), ctx({ text: "闲聊" }))).toEqual({ required: false })
  })

  it("全局前缀命中时必回", () => {
    expect(wakeDecision({}, group(100), ctx({ text: "/查一下" }))).toEqual({
      required: true,
      reason: "prefix",
    })
    expect(
      wakeDecision({}, group(100), ctx({ text: "/查一下" }), {
        ...DEFAULT_WAKE_POLICY,
        prefixes: ["bot,"],
      }),
    ).toEqual({ required: false })
  })

  it("@全体成员默认忽略，打开后必回", () => {
    expect(wakeDecision({}, group(100), ctx({ atAll: true, text: "在吗" }))).toEqual({
      required: false,
    })
    expect(
      wakeDecision({}, group(100), ctx({ atAll: true, text: "在吗" }), {
        ...DEFAULT_WAKE_POLICY,
        ignoreAtAll: false,
      }),
    ).toEqual({ required: true, reason: "at_all" })
  })

  it("回复机器人自己时必回", () => {
    expect(wakeDecision({}, group(100), ctx({ replyToSelf: true, text: "继续" }))).toEqual({
      required: true,
      reason: "reply",
    })
    expect(
      wakeDecision({}, group(100), ctx({ replyToSelf: true, text: "继续" }), {
        ...DEFAULT_WAKE_POLICY,
        replyToSelf: false,
      }),
    ).toEqual({ required: false })
  })

  it("群里第一个 @ 的是别人时不唤醒", () => {
    expect(
      wakeDecision({}, group(100), ctx({ atOthersFirst: true, text: "@张三 帮忙看下" })),
    ).toEqual({ required: false, suppress: true })
  })

  it("明确 @ 机器人时不受“@了别人”影响", () => {
    expect(
      wakeDecision({}, group(100), ctx({ mentioned: true, atOthersFirst: true, text: "@机器人" })),
    ).toEqual({ required: true, reason: "mention" })
  })

  it("聊天写死 all 时不受“@了别人”影响", () => {
    expect(
      wakeDecision({ wake: "all" }, group(100), ctx({ atOthersFirst: true, text: "@张三" })),
    ).toEqual({ required: true, reason: "all" })
  })

  it("命中忽略前缀时不回，连被 @ 与私聊也不回", () => {
    const policy = { ...DEFAULT_WAKE_POLICY, ignorePrefixes: ["!"] }
    expect(
      wakeDecision({}, group(100), ctx({ mentioned: true, text: "!别的机器人" }), policy),
    ).toEqual({ required: false, ignored: true })
    expect(wakeDecision({ wake: "all" }, group(100), ctx({ text: "!别的机器人" }), policy)).toEqual(
      {
        required: false,
        ignored: true,
      },
    )
    expect(wakeDecision({}, priv(200), ctx({ text: "!别的机器人" }), policy)).toEqual({
      required: false,
      ignored: true,
    })
  })

  it("关掉“@了别人就不理”之后照旧判定", () => {
    expect(
      wakeDecision({}, group(100), ctx({ atOthersFirst: true, text: "@张三 帮忙看下" }), {
        ...DEFAULT_WAKE_POLICY,
        ignoreAtOthers: false,
      }),
    ).toEqual({ required: false })
  })
})

describe("proactiveAllowed", () => {
  it("没写会话覆盖时默认拒绝", () => {
    expect(proactiveAllowed({}, group(100))).toBe(false)
    expect(proactiveAllowed({}, priv(200))).toBe(false)
  })

  it("显式关掉后不主动说话", () => {
    expect(proactiveAllowed({ "proactive.enabled": false }, group(100))).toBe(false)
  })

  it("显式打开后才参与", () => {
    expect(proactiveAllowed({ "proactive.enabled": true }, group(100))).toBe(true)
    expect(proactiveAllowed({ "proactive.enabled": true }, priv(200))).toBe(true)
  })

  it("静音的群即使打开也不主动说话", () => {
    expect(proactiveAllowed({ "proactive.enabled": true, wake: "none" }, group(100))).toBe(false)
    expect(proactiveAllowed({ "proactive.enabled": true, wake: "none" }, priv(200))).toBe(true)
  })
})

describe("describeOverride", () => {
  it("说明唤醒方式与主动说话", () => {
    expect(describeOverride({})).toBe("唤醒 mention（默认），不主动说话")
    expect(describeOverride({ wake: "prefix", "wake.prefixes": ["bot,"] })).toBe(
      "唤醒 prefix，前缀 bot,，不主动说话",
    )
    expect(describeOverride({ "proactive.enabled": true })).toBe("唤醒 mention（默认），主动说话")
    expect(describeOverride({ "proactive.enabled": false })).toBe(
      "唤醒 mention（默认），不主动说话",
    )
    expect(describeOverride({ "wake.ignorePrefixes": ["!", "bot,"] })).toBe(
      "唤醒 mention（默认），忽略前缀 ! / bot,，不主动说话",
    )
    expect(describeOverride({ "diary.enabled": true })).toBe(
      "唤醒 mention（默认），不主动说话，日记",
    )
  })

  it("说明 agent、模型与角色设定", () => {
    expect(
      describeOverride({
        agent: "reviewer",
        model: { providerID: "anthropic", id: "claude-sonnet-4" },
        soulPath: "souls/reviewer.txt",
      }),
    ).toBe(
      "唤醒 mention（默认），不主动说话，agent reviewer，模型 anthropic/claude-sonnet-4，角色设定 souls/reviewer.txt",
    )
  })

  it("说明主动说话概率", () => {
    expect(describeOverride({ "proactive.startProbability": 0.2 })).toBe(
      "唤醒 mention（默认），不主动说话，主动概率 0.2",
    )
  })

  it("soulPath 优先于 soulName", () => {
    expect(describeOverride({ soulPath: "souls/a.txt", soulName: "b.txt" })).toBe(
      "唤醒 mention（默认），不主动说话，角色设定 souls/a.txt",
    )
    expect(describeOverride({ soulName: "b.txt" })).toBe(
      "唤醒 mention（默认），不主动说话，角色设定 b.txt",
    )
  })

  it("说明消息收集窗口", () => {
    expect(describeOverride({}, group(100))).toBe("唤醒 mention（默认），不主动说话，收集 60000ms")
    expect(describeOverride({ "collect.groupMs": 0 }, group(100))).toBe(
      "唤醒 mention（默认），不主动说话，收集 立即",
    )
  })
})

describe("ChatOverrides", () => {
  it("文件不存在时没有覆盖", async () => {
    const overrides = new ChatOverrides(join(tmpdir(), "qq-overrides-missing", "none.json"), logger)
    expect(await overrides.current()).toEqual(defaultChatOverrides())
    expect(await overrides.for(group(100))).toEqual({})
  })

  it("按聊天读取覆盖", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-overrides-"))
    const path = join(dir, "chat-overrides.json")
    await writeFile(
      path,
      JSON.stringify({
        chats: { "group:100": { wake: "all" }, "private:200": { "proactive.enabled": false } },
      }),
      "utf8",
    )
    const overrides = new ChatOverrides(path, logger)
    expect(await overrides.for(group(100))).toEqual({ wake: "all" })
    expect(await overrides.for(priv(200))).toEqual({ "proactive.enabled": false })
    expect(await overrides.for(group(999))).toEqual({})
  })

  it("文件改动后重新读取", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-overrides-"))
    const path = join(dir, "chat-overrides.json")
    await writeFile(path, JSON.stringify({ chats: { "group:100": { wake: "all" } } }), "utf8")
    const overrides = new ChatOverrides(path, logger)
    expect(await overrides.for(group(100))).toEqual({ wake: "all" })

    await writeFile(path, JSON.stringify({ chats: { "group:100": { wake: "none" } } }), "utf8")
    const later = new Date(Date.now() + 5_000)
    await utimes(path, later, later)

    expect(await overrides.for(group(100))).toEqual({ wake: "none" })
  })

  it("文件写坏时沿用上一份配置", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-overrides-"))
    const path = join(dir, "chat-overrides.json")
    await writeFile(path, JSON.stringify({ chats: { "group:100": { wake: "all" } } }), "utf8")
    const overrides = new ChatOverrides(path, logger)
    expect(await overrides.for(group(100))).toEqual({ wake: "all" })

    await writeFile(path, "{ broken", "utf8")
    const later = new Date(Date.now() + 5_000)
    await utimes(path, later, later)

    expect(await overrides.for(group(100))).toEqual({ wake: "all" })
  })
})
