import {
  NapLink,
  type GroupMessageEvent,
  type MessageSegment,
  type NoticeEvent,
  type OneBotApi,
  type PrivateMessageEvent,
} from "@naplink/naplink"
import type { Logger } from "../logger"
import type { NapcatConfig } from "../config"
import { redactUrl } from "../sensitive"
import { unrefTimer } from "../async"
import { Backoff } from "./backoff"

const MEDIA_SEGMENT_TYPES = ["image", "video", "record", "audio", "file"] as const

/** NapCat 的连接状态：主动说话等依赖它判断现在能不能发消息。 */
export type ConnectionState = "idle" | "connecting" | "connected" | "backoff" | "closed"

/** SDK 事件监听器的类型。 */
type NapCatListener = Parameters<NapLink["on"]>[1]

type MediaSegmentType = (typeof MEDIA_SEGMENT_TYPES)[number]

interface MediaSegmentData {
  file?: string
  file_id?: string
  url?: string
}

interface MediaFileLike {
  file?: unknown
  url?: unknown
}

/** 补全直链时的上下文：文件链接要带上会话对端，普通 `get_file` 拿不到。 */
export interface HydrateOptions {
  /** 私聊对端 QQ 号。 */
  privateUserId?: number | string
  /** 群号。 */
  groupId?: number | string
}

function isMediaSegmentType(type: string): type is MediaSegmentType {
  return (MEDIA_SEGMENT_TYPES as readonly string[]).includes(type)
}

/** 把 SDK 事件里的关键字段摘出来，便于日志排查。 */
function describeEvent(event: unknown): Record<string, unknown> {
  if (!event || typeof event !== "object") return {}
  const record = event as Record<string, unknown>
  const result: Record<string, unknown> = {}
  for (const key of ["code", "reason", "attempt", "delay", "url"]) {
    if (record[key] !== undefined) result[key] = record[key]
  }
  return result
}

/** 取第一个可下载的 http(s) 直链，忽略本地路径与 base64。 */
export function pickRemoteUrl(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && /^https?:\/\//i.test(value)) return value
  }
  return undefined
}

/**
 * 补全单个媒体段的远程直链。
 *
 * NapCat 同时返回本地路径（`file`）和 CDN 直链（`url`），SDK 自带的补全逻辑
 * 会优先选用本地路径，导致插件无法下载。这里只写入 `url`，且优先使用 http(s) 地址。
 */
export async function hydrateSegment(
  api: OneBotApi,
  segment: MessageSegment,
  logger: Logger,
  options: HydrateOptions = {},
): Promise<void> {
  if (!isMediaSegmentType(segment.type)) return
  const data = segment.data as MediaSegmentData
  // 已有可用的远程直链时不要覆盖。
  if (pickRemoteUrl(data.url)) return
  // 文件段的 `file` 多是本地路径或文件名，优先用 `file_id` 找直链。
  const fileId = segment.type === "file" ? (data.file_id ?? data.file) : (data.file ?? data.file_id)
  if (typeof fileId !== "string" || fileId.length === 0) return
  if (/^(file|base64|data):/i.test(fileId)) return

  // 直链接口失败后走了通用接口：结果可能还能用，但要在日志里留痕。
  let degraded = false
  try {
    // 文件的直链要拿会话对端与 file_id 去换，普通 get_file 拿不到。
    if (segment.type === "file" && options.privateUserId) {
      try {
        const shared = (await api.raw.get_private_file_url({
          user_id: options.privateUserId,
          file_id: fileId,
        })) as (MediaFileLike & { data?: MediaFileLike }) | undefined
        const sharedUrl = pickRemoteUrl(shared?.url, shared?.file, shared?.data?.url)
        if (sharedUrl) {
          data.url = sharedUrl
          return
        }
      } catch (error) {
        degraded = true
        logger.warn(
          `换私聊文件链接失败，改用通用接口 user=${options.privateUserId} file=${fileId}`,
          error,
        )
      }
    } else if (segment.type === "file" && options.groupId) {
      try {
        const busid = (data as { busid?: unknown }).busid
        const shared = (await api.getGroupFileUrl(
          options.groupId,
          fileId,
          typeof busid === "number" ? busid : undefined,
        )) as (MediaFileLike & { data?: MediaFileLike }) | undefined
        const sharedUrl = pickRemoteUrl(shared?.url, shared?.file, shared?.data?.url)
        if (sharedUrl) {
          data.url = sharedUrl
          return
        }
      } catch (error) {
        degraded = true
        logger.warn(`换群文件链接失败，改用通用接口 group=${options.groupId} file=${fileId}`, error)
      }
    }
    const file = (await api.getFile(fileId)) as MediaFileLike | undefined
    const direct = pickRemoteUrl(file?.url, file?.file)
    if (direct) {
      data.url = direct
      if (degraded) logger.warn(`文件直链已降级到通用接口 file=${fileId}`)
      return
    }
    if (segment.type === "image") {
      const image = (await api.getImage(fileId)) as MediaFileLike | undefined
      const imageUrl = pickRemoteUrl(image?.url, image?.file)
      if (imageUrl) data.url = imageUrl
    } else if (segment.type === "record" || segment.type === "audio") {
      const record = (await api.getRecord(fileId, "mp3")) as MediaFileLike | undefined
      const recordUrl = pickRemoteUrl(record?.url, record?.file)
      if (recordUrl) data.url = recordUrl
    }
  } catch (error) {
    logger.warn(`补全媒体直链失败 type=${segment.type} file=${fileId}`, error)
  }
}

/** NapCat 的连接与 API 门面，屏蔽 SDK 细节。 */
export class QQClient {
  private readonly link: NapLink
  private botId: string | undefined
  private botIdRequest: Promise<void> | undefined
  /** 重连次数。 */
  private reconnectCount = 0
  /** 最后一次重连的时间（毫秒）。 */
  private lastReconnect: number | undefined
  /** 自己订阅的消息事件：连接交出去时要摘掉。 */
  private readonly subscriptions: Array<{ event: string; handler: NapCatListener }> = []
  /** 连接失败的退避阶梯：连成功后归零。 */
  private readonly backoff = new Backoff()
  /** 连接状态变化的订阅者。 */
  private readonly stateListeners = new Set<(state: ConnectionState) => void>()
  /** 当前连接状态。 */
  private state: ConnectionState = "idle"
  /** 正在等的那次重试：同时只允许有一个。 */
  private retryTimer: ReturnType<typeof setTimeout> | undefined
  /** 下次重连的时刻（毫秒）：退避等待中才有。 */
  private retryAt: number | undefined
  /** 正在进行的连接尝试：并发调用共用同一个。 */
  private pendingConnect: Promise<boolean> | undefined
  /** 客户端是否已经释放：释放后不再重连。 */
  private disposed = false

  constructor(
    private readonly config: NapcatConfig,
    private readonly logger: Logger,
  ) {
    this.link = new NapLink({
      connection: {
        url: config.url,
        ...(config.token ? { token: config.token } : {}),
        timeout: 15_000,
      },
      // 重连由插件自己调度：SDK 的阶梯没有抖动，发送路径也会绕过它。
      reconnect: { enabled: false },
      logging: { level: "info", logger },
    })
    // 每次（重）连成功都刷新机器人 QQ 号，自动重连后 selfId 依然可用。
    this.link.on("connect", () => {
      void this.refreshBotId().then(() => {
        this.logger.info(
          "NapCat 已连接",
          redactUrl(this.config.url),
          this.botId ? `bot=${this.botId}` : "",
        )
      })
    })
    // 断线要能看到：发送失败往往是因为连接在那一刻正好断了。
    // 断了以后由自己的退避阶梯安排重连。
    this.link.on("disconnect", (event: unknown) => {
      this.logger.warn("NapCat 连接断开", describeEvent(event))
      this.handleDisconnect()
    })
  }

  get api(): OneBotApi {
    return this.link.api
  }

  /**
   * 调用 SDK 类型里没有声明的 OneBot 动作。
   *
   * 收藏表情相关的动作（`fetch_custom_face_detail`、`set_custom_face_desc`）
   * 不在 naplink 的类型表里，只能这样透传。
   */
  callApi<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    return this.link.callApi<T>(method, params)
  }

  get connected(): boolean {
    return this.link.isConnected()
  }

  /** 连接状态：主动说话等据此判断现在能不能发消息。 */
  get connectionState(): ConnectionState {
    return this.state
  }

  /** 重连次数。 */
  get reconnects(): number {
    return this.reconnectCount
  }

  /** 最后一次重连的时间（毫秒）。 */
  get lastReconnectAt(): number | undefined {
    return this.lastReconnect
  }

  /** 下次重连的时刻（毫秒）：正在退避等待时才有。 */
  get nextRetryAt(): number | undefined {
    return this.retryAt
  }

  async connect(): Promise<void> {
    await this.link.connect()
    await this.refreshBotId()
  }

  /**
   * 发送前确保连接可用。
   *
   * 正在退避等待时不强行重连：等着的那次重试才是唯一入口，
   * 每发一条消息就补一次连接会把 NapCat 打爆。
   *
   * @returns 连接是否可用。
   */
  async ensureConnected(): Promise<boolean> {
    if (this.connected) return true
    if (this.retryTimer) {
      this.logger.info("NapCat 未连接，退避重试中，本次发送跳过")
      return false
    }
    this.logger.info("NapCat 未连接，发送前先重连")
    return await this.attemptConnect()
  }

  /** 读取机器人自己的 QQ 号，并发调用时复用同一个请求。 */
  private refreshBotId(): Promise<void> {
    this.botIdRequest ??= this.loadBotId().finally(() => {
      this.botIdRequest = undefined
    })
    return this.botIdRequest
  }

  private async loadBotId(): Promise<void> {
    try {
      const info = (await this.api.getLoginInfo()) as { user_id?: number | string } | undefined
      this.botId = info?.user_id !== undefined ? String(info.user_id) : undefined
    } catch (error) {
      this.logger.warn("读取机器人 QQ 号失败", error)
    }
  }

  /**
   * 连接 NapCat，失败时只记录日志。
   *
   * 失败后由退避阶梯自己重连，插件加载不应该因为 NapCat 暂时离线而失败。
   */
  async connectSafe(): Promise<boolean> {
    return await this.attemptConnect()
  }

  /**
   * 发起一次连接尝试，失败时安排退避重试。
   *
   * @returns 连接是否成功。
   */
  private async attemptConnect(): Promise<boolean> {
    if (this.disposed) return false
    // 已经在连了：共用同一个结果，不要重复握手。
    if (this.pendingConnect) return await this.pendingConnect
    const attempt = (async () => {
      this.setState("connecting")
      try {
        await this.connect()
        this.clearRetryTimer()
        this.backoff.reset()
        this.setState("connected")
        return true
      } catch (error) {
        this.logger.error("连接 NapCat 失败", error)
        this.scheduleRetry()
        return false
      }
    })()
    this.pendingConnect = attempt
    try {
      return await attempt
    } finally {
      if (this.pendingConnect === attempt) this.pendingConnect = undefined
    }
  }

  /** 连接断了：安排一次退避重试。 */
  private handleDisconnect(): void {
    if (this.disposed) return
    // 连接还在就不用重试。
    if (this.connected) return
    // 正在连接时由那次尝试自己安排重试。
    if (this.pendingConnect) return
    this.scheduleRetry()
  }

  /** 安排一次退避重试，同时只会有一个在等。 */
  private scheduleRetry(): void {
    if (this.disposed) return
    if (this.retryTimer) return
    if (this.connected) return
    const delayMs = this.backoff.fail()
    this.setState("backoff")
    this.retryAt = Date.now() + delayMs
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined
      this.retryAt = undefined
      void this.runRetry()
    }, delayMs)
    unrefTimer(this.retryTimer)
    this.logger.info("NapCat 将重连", { attempt: this.backoff.attempts, delayMs })
  }

  /** 执行退避之后的那次重连。 */
  private async runRetry(): Promise<void> {
    if (this.disposed) return
    this.reconnectCount += 1
    this.lastReconnect = Date.now()
    this.logger.info("NapCat 重连中", { attempt: this.backoff.attempts })
    await this.attemptConnect()
  }

  /** 取消正在等的重试。 */
  private clearRetryTimer(): void {
    this.retryAt = undefined
    if (!this.retryTimer) return
    clearTimeout(this.retryTimer)
    this.retryTimer = undefined
  }

  /** 更新连接状态。 */
  private setState(state: ConnectionState): void {
    if (this.state === state) return
    this.state = state
    this.logger.debug("NapCat 连接状态变化", { state })
    for (const listener of [...this.stateListeners]) {
      try {
        listener(state)
      } catch (error) {
        this.logger.warn("连接状态监听器出错", error)
      }
    }
  }

  /**
   * 订阅连接状态变化。
   *
   * @param listener 状态变化时的回调。
   * @returns 退订函数。
   */
  onConnectionStateChange(listener: (state: ConnectionState) => void): () => void {
    this.stateListeners.add(listener)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  dispose(): void {
    // 先标记已释放：断开连接会触发 disconnect 事件，那时不该再重连。
    this.disposed = true
    this.clearRetryTimer()
    this.setState("closed")
    try {
      this.link.dispose()
    } catch (error) {
      this.logger.warn("关闭 NapCat 连接失败", error)
    }
  }

  /** 订阅群消息事件。 */
  onGroupMessage(handler: (event: GroupMessageEvent) => void): void {
    this.subscribe("message.group.normal", handler)
  }

  /** 订阅私聊消息事件（好友、临时会话等）。 */
  onPrivateMessage(handler: (event: PrivateMessageEvent) => void): void {
    this.subscribe("message.private", handler)
  }

  /** 订阅通知类事件（撤回、进退群、戳一戳等）。 */
  onNotice(handler: (event: NoticeEvent) => void): void {
    this.subscribe("notice", handler)
  }

  /**
   * 摘掉自己订阅的消息事件。
   *
   * 连接交给下一任持有者时用：上一任的回调留着就会重复消费同一条消息。
   * 只摘自己订阅的，SDK 自己的连接监听不动。
   */
  clearSubscriptions(): void {
    for (const { event, handler } of this.subscriptions.splice(0)) {
      try {
        this.link.off(event, handler)
      } catch (error) {
        this.logger.warn("摘除 NapCat 事件订阅失败", error)
      }
    }
  }

  /** 订阅消息事件并记下来，方便交接时摘掉。 */
  private subscribe(event: string, handler: NapCatListener): void {
    this.link.on(event, handler)
    this.subscriptions.push({ event, handler })
  }

  /** 机器人自己的 QQ 号，未连接时返回 undefined。 */
  get selfId(): string | undefined {
    return this.botId
  }
}
