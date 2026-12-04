import type { Plugin } from "@opencode/plugin"
import type { ChatTarget } from "../chat"
import type { Logger } from "../logger"

/** 会话列表最多翻几页。 */
const MAX_PAGES = 20
/** 每页抓多少条。 */
const PAGE_SIZE = 200
/** 同一个聊天上要带回多少个历史会话候选。 */
export const SESSION_CANDIDATES = 5

type ListResult = Awaited<ReturnType<Plugin.Context["session"]["list"]>>
/** 会话列表里的单条会话。 */
export type ListedSession = ListResult["data"][number]

/** 查找会话时的可调项。 */
export interface FindOptions {
  /** 最多返回多少个命中的会话。 */
  limit?: number
  /** 最多翻几页。 */
  maxPages?: number
  /** 每页抓多少条。 */
  pageSize?: number
}

/**
 * 在指定目录下按谓词查找会话。
 *
 * 列表按创建时间倒序、翻页上限固定，避免会话很多时把整个列表拉一遍。
 *
 * @returns 命中的会话；找不到或查询失败时返回空数组。
 */
export async function findSessions(
  ctx: Plugin.Context,
  directory: NonNullable<Parameters<Plugin.Context["session"]["list"]>[0]>["directory"],
  match: (session: ListedSession) => boolean,
  logger: Logger,
  failure: string,
  options: FindOptions = {},
): Promise<ListedSession[]> {
  const limit = options.limit ?? 1
  const maxPages = options.maxPages ?? MAX_PAGES
  const pageSize = options.pageSize ?? PAGE_SIZE
  const found: ListedSession[] = []
  let cursor: ListResult["cursor"]["next"] | undefined
  try {
    for (let page = 0; page < maxPages && found.length < limit; page += 1) {
      const result = await ctx.session.list({
        directory,
        limit: pageSize,
        order: "desc",
        ...(cursor ? { cursor } : {}),
      })
      for (const session of result.data) {
        if (!match(session)) continue
        found.push(session)
        if (found.length >= limit) break
      }
      cursor = result.cursor.next ?? undefined
      if (!cursor) break
    }
  } catch (error) {
    logger.warn(failure, error)
  }
  return found
}

/**
 * 在指定目录下按谓词查找第一个会话。
 *
 * @returns 命中的会话 ID；找不到或查询失败时返回 `undefined`。
 */
export async function findSession(
  ctx: Plugin.Context,
  directory: NonNullable<Parameters<Plugin.Context["session"]["list"]>[0]>["directory"],
  match: (session: ListedSession) => boolean,
  logger: Logger,
  failure: string,
): Promise<string | undefined> {
  const [first] = await findSessions(ctx, directory, match, logger, failure, { limit: 1 })
  return first?.id
}

/** 目标会话查找的可调项。 */
export interface TargetSessionOptions {
  /** 最多返回多少个命中的会话。 */
  limit?: number
  /** 排除的会话 ID。 */
  exclude?: string
}

/**
 * 在指定目录下按 QQ 目标标记查找历史会话。
 *
 * 只认标记，不认标题：标题能被用户改过，跨目录又容易撞名。
 *
 * @returns 命中的会话；找不到或查询失败时返回空数组。
 */
export async function findTargetSessions(
  ctx: Plugin.Context,
  directory: NonNullable<Parameters<Plugin.Context["session"]["list"]>[0]>["directory"],
  target: ChatTarget,
  logger: Logger,
  failure: string,
  options: TargetSessionOptions = {},
): Promise<ListedSession[]> {
  const limit = options.limit ?? SESSION_CANDIDATES
  return await findSessions(
    ctx,
    directory,
    (session) => {
      const metadata = session.metadata
      if (!metadata) return false
      if (metadata["qqTargetKind"] !== target.kind) return false
      if (metadata["qqTargetId"] !== target.id) return false
      return session.id !== options.exclude
    },
    logger,
    failure,
    { limit },
  )
}

/**
 * 查找带相同目标标记的历史会话，取最近的那一条。
 *
 * 列表按创建时间倒序，第一条就是上一次的会话：
 * 复用要的是「接着上次聊」，不是消息最多的那条（那是找回路径要的）。
 */
export async function findExistingSession(
  ctx: Plugin.Context,
  directory: NonNullable<Parameters<Plugin.Context["session"]["list"]>[0]>["directory"],
  target: ChatTarget,
  logger: Logger,
  failure: string,
  exclude?: string,
): Promise<string | undefined> {
  const candidates = await findTargetSessions(ctx, directory, target, logger, failure, { exclude })
  return candidates[0]?.id
}

/** 选出消息最多的那条会话。 */
export async function pickRichestSession(
  ctx: Plugin.Context,
  candidates: ListedSession[],
  logger: Logger,
): Promise<ListedSession | undefined> {
  let best: ListedSession | undefined
  let bestCount = -1
  for (const candidate of candidates) {
    const count = await countMessages(ctx, candidate.id, logger)
    if (count > bestCount) {
      best = candidate
      bestCount = count
    }
  }
  return best
}

/** 会话里的消息条数；读不到时按 0 算。 */
export async function countMessages(
  ctx: Plugin.Context,
  sessionID: string,
  logger: Logger,
): Promise<number> {
  try {
    const messages = await ctx.session.context({ sessionID })
    return Array.isArray(messages) ? messages.length : 0
  } catch (error) {
    logger.warn(`读取会话 ${sessionID} 的消息失败`, error)
    return 0
  }
}

/** 会话是否还在指定目录里；直查口径不一致时的兜底判断。 */
export async function sessionInDirectory(
  ctx: Plugin.Context,
  directory: NonNullable<Parameters<Plugin.Context["session"]["list"]>[0]>["directory"],
  sessionID: string,
  logger: Logger,
): Promise<boolean> {
  const found = await findSessions(
    ctx,
    directory,
    (session) => session.id === sessionID,
    logger,
    `查找会话 ${sessionID} 失败`,
    { limit: 1 },
  )
  return found.length > 0
}
