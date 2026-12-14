import { type ChatTarget, targetKey, targetLabel } from "../chat"
import { type CommandDefinition, parseCommandInvocation } from "../commands"
import type { QQBotConfig } from "../config"
import type { Logger } from "../logger"
import type { OutboundMedia } from "../media-path"
import type { QQClient } from "../naplink/client"
import type { SendRateLimiter } from "../rate-limit"
import type { SensitiveChecker } from "../sensitive"
import { createPlainSender, sendFileMessage } from "../messaging/send"
import type { DiaryCollector } from "./collector"
import { dateKey, chatLabel, isDateKey } from "./format"
import { DIARY_LIST_DAYS, diaryEnabled } from "./scope"
import { readDiaryHead, type DiaryStore } from "./store"
import type { DiarySummarizer } from "./summary"

/** 命令名。TUI 侧注册为 `qq-diary`，QQ 私聊里用 `/diary`。 */
export const DIARY_COMMAND = "diary"

/** `/diary` 支持的动作。 */
export type DiaryAction = "write" | "list" | "show" | "auto" | "usage"

/** 解析出来的命令参数。 */
export interface DiaryCommandArgs {
  action: DiaryAction
  /** 日期键，形如 `2026-11-10`。 */
  date?: string
  /** 手写日记的正文。 */
  content?: string
  /** 列出最近几篇。 */
  days?: number
}

/** 日记命令支持的动作与说明；用法文案与 `/help` 都从这里来。 */
const DIARY_ACTIONS = [
  { action: "write", usage: "write [日期] <内容>", description: "写一篇日记（默认今天）" },
  { action: "list", usage: "list [天数]", description: "列出最近几篇日记（默认 7 篇）" },
  { action: "show", usage: "show <日期>", description: "看某天的日记，日期用 YYYY-MM-DD" },
  { action: "auto", usage: "auto [日期]", description: "立刻生成或重生成某天的日记" },
] as const

/** 命令用法说明。 */
export const DIARY_USAGE = [
  `用法：/${DIARY_COMMAND} <${DIARY_ACTIONS.map((item) => item.action).join("|")}>`,
  ...DIARY_ACTIONS.map((item) => `${item.usage.padEnd(15)}  ${item.description}`),
].join("\n")

/**
 * 解析命令参数。
 *
 * 兼容 `/diary write ...`、`/qq-diary write ...` 与 `diary write ...` 三种写法。
 */
export function parseDiaryArgs(text: string): DiaryCommandArgs {
  const parts = parseCommandInvocation(text, DIARY_COMMAND)
  const action = (parts[0] ?? "").toLowerCase()
  const tail = parts.slice(1).join(" ").trim()

  if (action === "write") {
    // 正文前面可以带一个日期：`write 2026-11-10 今天聊了…`。
    const match = /^(\d{4}-\d{2}-\d{2})\s+([\s\S]*)$/.exec(tail)
    const date = match?.[1]
    if (date && isDateKey(date)) {
      return { action: "write", date, content: (match?.[2] ?? "").trim() }
    }
    return { action: "write", content: tail }
  }
  if (action === "list") {
    const days = Number(tail)
    return { action: "list", days: Number.isInteger(days) && days > 0 ? days : DIARY_LIST_DAYS }
  }
  if (action === "show") {
    const date = (parts[1] ?? "").trim()
    return date ? { action: "show", date } : { action: "show" }
  }
  if (action === "auto") {
    const date = (parts[1] ?? "").trim()
    return date ? { action: "auto", date } : { action: "auto" }
  }
  return { action: "usage" }
}

/** 日记命令的执行依赖。 */
export interface DiaryRunnerDeps {
  config: QQBotConfig
  logger: Logger
  client: QQClient
  limiter: SendRateLimiter
  /** 出站媒体的路径把关，发送日记文件时用。 */
  outbound: OutboundMedia
  /** 出站敏感信息检查。 */
  sensitive: SensitiveChecker
  /** 日记读写。 */
  store: DiaryStore
  /** 素材读取。 */
  collector: DiaryCollector
  /** 自动生成。 */
  summarizer: DiarySummarizer
}

/** 日记命令的执行器：TUI 命令与 QQ 私聊共用。 */
export interface DiaryCommandRunner {
  /** 在指定聊天里执行命令文本。 */
  run(target: ChatTarget, text: string): Promise<void>
}

/** 列出日记的文本。 */
export function formatDiaryList(
  chat: string,
  days: number,
  entries: readonly { date: string; title: string }[],
): string {
  const head = `日记（${chatLabel(chat)}，最近 ${days} 篇）`
  if (entries.length === 0) return `${head}\n还没有日记。`
  return [head, ...entries.map((entry) => `${entry.date} ${entry.title}`)].join("\n")
}

/** 创建日记命令执行器；同一时间只跑一个自动生成任务。 */
export function createDiaryRunner(deps: DiaryRunnerDeps): DiaryCommandRunner {
  const { config, logger, client, limiter, outbound, sensitive, store, collector, summarizer } =
    deps
  let running = false

  const report = createPlainSender(client, {
    delayMs: config.sendDelayMs,
    limiter,
    logger,
    failure: (target) => `${targetLabel(target)} 发送日记结果失败`,
  })

  /** 发一篇日记：一行说明加文件本身。 */
  const sendDiaryFile = async (target: ChatTarget, date: string): Promise<void> => {
    const file = store.filePath(targetKey(target), date)
    // `sendFileMessage` 只查文件名和路径，日记正文得自己过一遍出站检查。
    let body: string
    try {
      body = await readDiaryHead(file)
    } catch (error) {
      logger.error(`${targetLabel(target)} 的日记文件读取失败，放弃发送`, error)
      await report(target, `${targetLabel(target)} 的日记文件读取失败，没有发送。`)
      return
    }
    if (!sensitive.check(body).allowed) {
      logger.warn(`${targetLabel(target)} 的日记正文包含敏感信息，已拦截`)
      await report(target, `${targetLabel(target)} 的日记正文包含敏感信息，已拦截。`)
      return
    }
    await sendFileMessage(client, target, file, {
      name: `日记-${date}.md`,
      limiter,
      outbound,
      sensitive,
    })
  }

  const runWrite = async (target: ChatTarget, args: DiaryCommandArgs): Promise<void> => {
    const content = (args.content ?? "").trim()
    if (!content) {
      await report(target, "要写什么？用法：/diary write [日期] <内容>")
      return
    }
    const date = args.date ?? dateKey()
    const entry = await store.write(targetKey(target), date, {
      title: firstLine(content),
      body: content,
      source: "manual",
    })
    await report(target, `已写入 ${chatLabel(targetKey(target))} ${date} 的日记：${entry.title}`)
  }

  const runList = async (target: ChatTarget, args: DiaryCommandArgs): Promise<void> => {
    const days = args.days ?? DIARY_LIST_DAYS
    const entries = await store.list(targetKey(target), days)
    await report(target, formatDiaryList(targetKey(target), days, entries))
  }

  const runShow = async (target: ChatTarget, args: DiaryCommandArgs): Promise<void> => {
    const date = args.date ?? ""
    if (!date || !isDateKey(date)) {
      await report(target, "要看哪天的日记？用法：/diary show <日期>，日期用 YYYY-MM-DD")
      return
    }
    const entry = await store.read(targetKey(target), date)
    if (!entry) {
      await report(target, `没有找到 ${chatLabel(targetKey(target))} ${date} 的日记。`)
      return
    }
    await report(target, `${chatLabel(targetKey(target))} ${date} 的日记`)
    await sendDiaryFile(target, date).catch((error: unknown) => {
      logger.error(`${targetLabel(target)} 发送日记文件失败`, error)
      return report(
        target,
        `日记文件发送失败：${error instanceof Error ? error.message : String(error)}`,
      )
    })
  }

  const runAuto = async (target: ChatTarget, args: DiaryCommandArgs): Promise<void> => {
    const date = args.date ?? dateKey()
    const label = chatLabel(targetKey(target))
    if (!isDateKey(date)) {
      await report(target, "要生成哪天的日记？用法：/diary auto [日期]，日期用 YYYY-MM-DD")
      return
    }
    if (!(await collector.has(targetKey(target), date))) {
      await report(target, `${label} ${date} 没有聊天素材，跳过生成。`)
      return
    }
    // 聊天对象当天没说过话：这一天没有日记可写。
    if (!(await collector.hasOther(targetKey(target), date))) {
      await report(target, `${label} ${date} 聊天对象没有说话，跳过生成。`)
      return
    }
    if (running) {
      await report(target, "已经有日记生成任务在跑了，请等它结束。")
      return
    }
    running = true
    // 生成可能要跑很久，放到后台执行，结果用 QQ 消息回。
    void (async () => {
      await report(target, `开始生成 ${label} ${date} 的日记…`)
      const title = await summarizer.summarize(targetKey(target), date)
      if (!title) {
        await report(target, `${label} ${date} 的日记生成失败，素材保留待下次重试。`)
        return
      }
      await report(target, `${label} ${date} 的日记已生成：${title}`)
      await sendDiaryFile(target, date).catch((error: unknown) => {
        logger.error(`${targetLabel(target)} 发送日记文件失败`, error)
      })
    })()
      .catch((error: unknown) => {
        logger.error("日记生成任务失败", error)
        return report(
          target,
          `${label} 日记生成失败：${error instanceof Error ? error.message : String(error)}`,
        )
      })
      .finally(() => {
        running = false
      })
  }

  const run = async (target: ChatTarget, text: string): Promise<void> => {
    const args = parseDiaryArgs(text)
    switch (args.action) {
      case "write":
        await runWrite(target, args)
        return
      case "list":
        await runList(target, args)
        return
      case "show":
        await runShow(target, args)
        return
      case "auto":
        await runAuto(target, args)
        return
      default:
        await report(target, DIARY_USAGE)
    }
  }

  return { run }
}

/** 取正文的第一行做标题。 */
function firstLine(content: string): string {
  const line = content
    .split(/\r?\n/)
    .map((item) => item.trim())
    .find((item) => item.length > 0)
  return line ?? ""
}

/** 日记命令的用法行，`/help` 直接复用。 */
const DIARY_USAGE_LINES = DIARY_ACTIONS.map(
  (item) => `/${DIARY_COMMAND} ${item.usage} — ${item.description}`,
)

/**
 * 把日记命令接进共享命令表。
 *
 * TUI 侧注册成 `/qq-diary`，QQ 私聊里是 `/diary`；
 * 命令自己负责发消息，所以 `run` 不返回文本。
 */
export function diaryCommand(runner: DiaryCommandRunner): CommandDefinition {
  return {
    name: DIARY_COMMAND,
    description: "写、看、列出聊天日记：write 手写，show 看某天，list 列最近几篇，auto 自动生成。",
    usage: DIARY_USAGE_LINES,
    run: async (context, args) => {
      // 全局开关是总开关：关掉后连每聊天开关都救不回来。
      if (!context.config.diary.enabled) {
        return "日记总开关已关闭，先在配置里把 diary.enabled 打开。"
      }
      // 日记属于「调用所在的聊天」：它得在会话覆盖里开着日记。
      const override = await context.overrides.for(context.target)
      if (!diaryEnabled(override)) {
        return "这个聊天没有开启日记，先在会话覆盖里打开 diary.enabled。"
      }
      await runner.run(context.target, args.join(" "))
    },
  }
}
