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

const MEDIA_SEGMENT_TYPES = ["image", "video", "record", "audio", "file"] as const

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
      reconnect: {
        enabled: true,
        maxAttempts: Number.POSITIVE_INFINITY,
        backoff: { initial: 1000, max: 30_000, multiplier: 2 },
      },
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
    // 断线与重连要能看到：发送失败往往是因为连接在那一刻正好断了。
    this.link.on("disconnect", (event: unknown) => {
      this.logger.warn("NapCat 连接断开", describeEvent(event))
    })
    this.link.on("reconnecting", (event: unknown) => {
      this.reconnectCount += 1
      this.lastReconnect = Date.now()
      this.logger.info("NapCat 正在重连", describeEvent(event))
    })
    this.link.on("connection:restored", (event: unknown) => {
      this.logger.info("NapCat 连接已恢复", describeEvent(event))
    })
    this.link.on("connection:lost", (event: unknown) => {
      this.logger.error("NapCat 连接丢失", describeEvent(event))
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

  /** 重连次数。 */
  get reconnects(): number {
    return this.reconnectCount
  }

  /** 最后一次重连的时间（毫秒）。 */
  get lastReconnectAt(): number | undefined {
    return this.lastReconnect
  }

  async connect(): Promise<void> {
    await this.link.connect()
    await this.refreshBotId()
  }

  /**
   * 发送前确保连接可用。
   *
   * NapLink 在正常关闭（code 1000）后不会自动重连，这时发送会报
   * 「连接未建立，请先调用 connect()」。这里补一次连接。
   *
   * @returns 连接是否可用。
   */
  async ensureConnected(): Promise<boolean> {
    if (this.connected) return true
    this.logger.info("NapCat 未连接，发送前先重连")
    return await this.connectSafe()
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
   * 后续重连由 NapLink 自己负责，插件加载不应该因为 NapCat 暂时离线而失败。
   */
  async connectSafe(): Promise<boolean> {
    try {
      await this.connect()
      return true
    } catch (error) {
      this.logger.error("连接 NapCat 失败", error)
      return false
    }
  }

  dispose(): void {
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
