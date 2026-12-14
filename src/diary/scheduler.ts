import { Mutex } from "async-mutex"
import { isTargetAllowed } from "../access"
import { type ChatTarget, targetKey, targetLabel } from "../chat"
import type { QQBotConfig } from "../config"
import type { Logger } from "../logger"
import type { OutboundMedia } from "../media-path"
import type { QQClient } from "../naplink/client"
import type { ChatOverrides } from "../overrides"
import type { SendRateLimiter } from "../rate-limit"
import type { SensitiveChecker } from "../sensitive"
import { sendFileMessage, sendPlainMessage } from "../messaging/send"
import type { DiaryCollector } from "./collector"
import { dateKey } from "./format"
import { diaryScopeChats } from "./scope"
import { readDiaryHead, type DiaryStore } from "./store"
import type { DiarySummarizer } from "./summary"

/** 日记调度器的依赖。 */
export interface DiarySchedulerDeps {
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
  /** 会话覆盖：决定哪些聊天生成日记。 */
  overrides: ChatOverrides
  /**
   * 聊天归属判定：不在本实例名下的聊天不生成也不推送日记。
   *
   * 归属按聊天判定后，日记的生命周期跟着属主走：
   * 谁负责这个聊天，谁负责它的日记。
   */
  ownsChat?: (target: ChatTarget) => boolean
}

/**
 * 时刻转成当天第几分钟。
 *
 * 格式不对时按 0 处理：调度器会因此认为还没到点，不会误触发。
 */
export function minutesOfDay(time: string): number {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time.trim())
  if (!match) return 0
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return 0
  return hour * 60 + minute
}

/**
 * 定时生成当天的日记并推送。
 *
 * 定时器随插件一起卸载：要保证定时跑，需要
 * `experimental.location_idle_timeout: false`。
 */
export class DiaryScheduler {
  private timer: ReturnType<typeof setInterval> | undefined
  /** 整个调度只允许一个任务在跑。 */
  private readonly mutex = new Mutex()
  /** 正在生成中的聊天，同一聊天同一时刻只跑一个任务。 */
  private readonly running = new Set<string>()
  /** 上一次调度的时间（毫秒）。 */
  private lastTick: number | undefined
  /** 上一次调度结果的说明。 */
  private lastOutcome = ""

  constructor(private readonly deps: DiarySchedulerDeps) {}

  /** 下次轮询的时间（毫秒）；还没跑过就是 undefined。 */
  nextRunAt(): number | undefined {
    if (this.lastTick === undefined) return undefined
    const seconds = Math.max(60, this.deps.config.diary.tickSeconds)
    return this.lastTick + seconds * 1000
  }

  /** 上次轮询的时间（毫秒）。 */
  lastRunAt(): number | undefined {
    return this.lastTick
  }

  /** 下次生成时刻（毫秒）：按配置里的时刻算，今天过了就顺延到明天。 */
  nextSummaryAt(now: Date = new Date()): number {
    const minutes = minutesOfDay(this.deps.config.diary.summaryTime)
    const target = new Date(now)
    target.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0)
    if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1)
    return target.getTime()
  }

  /** 上次轮询结果的说明。 */
  lastResult(): string {
    return this.lastOutcome
  }

  /** 开始轮询。 */
  start(): void {
    if (this.timer) return
    const seconds = Math.max(60, this.deps.config.diary.tickSeconds)
    this.timer = setInterval(() => {
      void this.tick().catch((error: unknown) => this.deps.logger.error("日记调度失败", error))
    }, seconds * 1000)
    const handle = this.timer as { unref?: () => void }
    handle.unref?.()
    this.deps.logger.info(`日记调度已启动，轮询间隔 ${seconds} 秒`)
  }

  /** 停止轮询。 */
  async dispose(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
  }

  /**
   * 跑一轮调度。
   *
   * 已经过了生成时刻、该聊天今天还没有自动日记时才动手；
   * 当天聊天对象没说过话就跳过，不调用模型也不推送。
   */
  async tick(now: Date = new Date()): Promise<void> {
    if (!this.deps.config.diary.enabled) return
    if (this.mutex.isLocked()) return
    await this.mutex.runExclusive(async () => {
      this.lastTick = now.getTime()
      // 素材是中间产物，过期就清掉；日记成品不动。
      await this.deps.collector.cleanup(this.deps.config.diary.retentionDays)
      const target = minutesOfDay(this.deps.config.diary.summaryTime)
      const current = now.getHours() * 60 + now.getMinutes()
      if (current < target) {
        this.lastOutcome = `未到生成时刻（${this.deps.config.diary.summaryTime}）`
        return
      }
      const date = dateKey(now)
      let done = 0
      for (const chat of await this.targets()) {
        await this.runFor(chat, date)
        done += 1
      }
      this.lastOutcome =
        done > 0 ? `已检查 ${done} 个聊天（${date}）` : `没有可生成日记的聊天（${date}）`
    })
  }

  /** 本轮要处理的目标聊天：会话覆盖里开着日记、且准入名单放行的聊天。 */
  private async targets(): Promise<ChatTarget[]> {
    const chats = diaryScopeChats(await this.deps.overrides.current())
    return chats.filter((chat) =>
      isTargetAllowed(this.deps.config.access, chat, this.deps.config.ownerQQ),
    )
  }

  /** 为一个聊天生成当天的日记。 */
  private async runFor(chat: ChatTarget, date: string): Promise<void> {
    const key = targetKey(chat)
    if (this.running.has(key)) return
    // 归属按聊天判定：不归本实例管的聊天，日记交给属主生成与推送。
    if (this.deps.ownsChat && !this.deps.ownsChat(chat)) return
    if (await this.deps.store.hasAuto(key, date)) return
    // 聊天对象当天没说过话：这一天没有日记可写，也不必调用模型。
    if (!(await this.deps.collector.hasOther(key, date))) {
      this.deps.logger.info(`${targetLabel(chat)} ${date} 聊天对象没有说话，跳过日记生成`)
      return
    }
    this.running.add(key)
    try {
      const title = await this.deps.summarizer.summarize(key, date)
      if (!title) return
      await this.push(chat, date)
    } catch (error) {
      this.deps.logger.error(`${targetLabel(chat)} 的日记生成失败`, error)
    } finally {
      this.running.delete(key)
    }
  }

  /** 按配置推送日记产物。 */
  private async push(chat: ChatTarget, date: string): Promise<void> {
    const mode = this.deps.config.diary.push
    if (mode === "none") return
    const file = this.deps.store.filePath(targetKey(chat), date)
    const owner = this.deps.config.ownerQQ
    const toOwner = mode === "owner"
    let target: ChatTarget = chat
    if (toOwner) {
      if (owner === undefined) {
        this.deps.logger.warn("没有配置 ownerQQ，日记生成后不推送")
        return
      }
      target = { kind: "private", id: owner }
    }
    const text = toOwner
      ? `${targetLabel(chat)} ${date} 的日记已生成\n文件：${file}`
      : `${targetLabel(chat)} ${date} 的日记已生成`
    // 推送走插件自己的通道，不经过模型侧的出站检查，这里自己过一遍。
    const verdict = this.deps.sensitive.check(text)
    if (!verdict.allowed) {
      this.deps.logger.warn(`${targetLabel(target)} 的日记推送包含敏感信息，已拦截`)
      return
    }
    // 日记正文是模型写的，可能带进群友原文里的敏感信息；发文件前必须过一遍内容。
    let body: string
    try {
      body = await readDiaryHead(file)
    } catch (error) {
      this.deps.logger.error(`${targetLabel(target)} 的日记文件读取失败，放弃推送`, error)
      return
    }
    const bodyVerdict = this.deps.sensitive.check(body)
    if (!bodyVerdict.allowed) {
      this.deps.logger.warn(`${targetLabel(target)} 的日记正文包含敏感信息，已拦截`)
      return
    }
    await sendFileMessage(this.deps.client, target, file, {
      name: `日记-${date}.md`,
      limiter: this.deps.limiter,
      outbound: this.deps.outbound,
      sensitive: this.deps.sensitive,
    })
    await sendPlainMessage(this.deps.client, target, text, { limiter: this.deps.limiter })
  }
}
