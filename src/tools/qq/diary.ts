import { type ChatTarget, targetKey, targetLabel } from "../../chat"
import { chatLabel, dateKey, isDateKey } from "../../diary/format"
import { DIARY_LIST_DAYS, diaryEnabled } from "../../diary/scope"
import type { DiaryStore } from "../../diary/store"
import { neutralizeStructureTags, sanitizeUntrustedText } from "../../model-view"
import type { ChatOverrides } from "../../overrides"
import { softTruncate } from "../../text"
import { type ToolContext, type ToolEditor } from "./context"
import { qqToolOptions, text } from "./result"
import { type DiaryWriteInput, type DiaryReadInput, type DiaryListInput } from "./inputs"

/** 日记正文进模型上下文的固定上限，超出部分截断。 */
const DIARY_READ_MAX_CHARS = 4000

/**
 * 净化日记正文。
 *
 * 逐行净化再整体中和结构标签：日记是多段文本，
 * 整体净化会把换行压成空格，段落就没了。
 */
function sanitizeDiaryBody(body: string): string {
  const lines = String(body ?? "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => sanitizeUntrustedText(line))
  return neutralizeStructureTags(lines.join("\n"))
}

/** 组装给模型看的日记正文：带聊天标识的标题加正文，超长时按自然边界截断。 */
function formatDiaryBody(date: string, chat: string, title: string, body: string): string {
  const plain = sanitizeDiaryBody(body)
  const clipped = softTruncate(plain, DIARY_READ_MAX_CHARS)
  return [`${chatLabel(chat)} ${date} 的日记：${sanitizeUntrustedText(title)}`, "", clipped].join(
    "\n",
  )
}

/** 日记类工具用到的额外依赖。 */
export interface DiaryDeps {
  /** 日记读写。 */
  diary: DiaryStore
  /** 会话覆盖：决定哪些聊天开着日记。 */
  overrides: ChatOverrides
}

/**
 * 注册日记类工具：写、读与列出最近几篇。
 */
export function registerDiaryTools(ctx: ToolContext, editor: ToolEditor, deps: DiaryDeps): void {
  /**
   * 日记工具的目标：全局开关必须开着、目标聊天必须开着日记，且调用者是 owner。
   *
   * owner 与 admin 共用 admin 配置档，只在配置里收权限不够，
   * 这里按会话实际角色再判一次。
   */
  const diaryTarget = async (sessionID: string): Promise<ChatTarget | undefined> => {
    const target = ctx.requireTarget(sessionID)
    if (!target) return undefined
    // 全局开关是总开关：关掉后连每聊天开关都救不回来。
    if (!ctx.config.diary.enabled) {
      ctx.logger.warn("日记总开关已关闭，拒绝日记工具调用")
      return undefined
    }
    if (!diaryEnabled(await deps.overrides.for(target))) {
      ctx.logger.warn(`${targetLabel(target)} 没有开启日记，拒绝日记工具调用`)
      return undefined
    }
    if (!ctx.requireOwner(sessionID, target)) return undefined
    return target
  }

  /** 找不到日记时把可用的日期一起回给模型，省得它来回试。 */
  const diaryMissing = async (chat: string, date: string): Promise<string> => {
    const available = (await deps.diary.list(chat, 10)).map((item) => item.date)
    const hint = available.length > 0 ? `（可用的日期：${available.join("、")}）` : ""
    return `error: 没有找到 ${chatLabel(chat)} ${date} 的日记${hint}`
  }

  editor.add({
    name: "diary_write",
    description:
      "给当前 QQ 群聊或私聊写一篇日记。同一个聊天同一天只有一篇日记，重复写会覆盖当天那一篇。content 是日记正文；date 是日期，格式 YYYY-MM-DD，省略表示今天；title 是标题，省略时用日期做标题。",
    input: {
      type: "object",
      properties: {
        content: { type: "string", description: "日记正文（必填）" },
        date: { type: "string", description: "日期，格式 YYYY-MM-DD；省略表示今天" },
        title: { type: "string", description: "日记标题；省略时用日期做标题" },
      },
      required: ["content"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as DiaryWriteInput
      const target = await diaryTarget(context.sessionID)
      if (!target) return text("error: 这个聊天没有开启日记，或调用者不是 owner")
      const content = (input.content ?? "").trim()
      if (!content) return text("error: 缺少 content")
      const date = input.date?.trim() || dateKey()
      if (!isDateKey(date)) return text(`error: 日期格式不对：${date}，请用 YYYY-MM-DD`)
      const entry = await deps.diary.write(targetKey(target), date, {
        title: input.title?.trim() ?? "",
        body: content,
        source: "model",
      })
      return text(`已写入 ${chatLabel(targetKey(target))} ${date} 的日记：${entry.title}`)
    },
  })

  editor.add({
    name: "diary_read",
    description:
      "读取当前 QQ 群聊或私聊的日记正文。date 是日期，格式 YYYY-MM-DD；省略时返回最近一篇。返回的是日记文本，不是文件列表。",
    input: {
      type: "object",
      properties: {
        date: { type: "string", description: "日期，格式 YYYY-MM-DD；省略表示最近一篇" },
      },
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as DiaryReadInput
      const target = await diaryTarget(context.sessionID)
      if (!target) return text("error: 这个聊天没有开启日记，或调用者不是 owner")
      const chat = targetKey(target)
      const date = input.date?.trim()
      if (!date) {
        const latest = await deps.diary.latest(chat)
        if (!latest) return text(`error: ${chatLabel(chat)} 还没有日记`)
        return text(formatDiaryBody(latest.date, chat, latest.title, latest.body))
      }
      if (!isDateKey(date)) return text(`error: 日期格式不对：${date}，请用 YYYY-MM-DD`)
      const entry = await deps.diary.read(chat, date)
      if (!entry) return text(await diaryMissing(chat, date))
      return text(formatDiaryBody(entry.date, chat, entry.title, entry.body))
    },
  })

  editor.add({
    name: "diary_list",
    description: `列出当前 QQ 群聊或私聊最近的日记，只返回日期和标题。days 是看几篇，默认 ${DIARY_LIST_DAYS} 篇。`,
    input: {
      type: "object",
      properties: {
        days: { type: "number", description: `看最近几篇，默认 ${DIARY_LIST_DAYS}` },
      },
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as DiaryListInput
      const target = await diaryTarget(context.sessionID)
      if (!target) return text("error: 这个聊天没有开启日记，或调用者不是 owner")
      const days =
        Number.isInteger(input.days) && (input.days ?? 0) > 0 ? input.days! : DIARY_LIST_DAYS
      const chat = targetKey(target)
      const entries = await deps.diary.list(chat, days)
      if (entries.length === 0) return text(`${chatLabel(chat)} 还没有日记。`)
      return text(
        [
          `${chatLabel(chat)} 最近的日记`,
          ...entries.map((entry) => `${entry.date} ${entry.title}`),
        ].join("\n"),
      )
    },
  })
}
