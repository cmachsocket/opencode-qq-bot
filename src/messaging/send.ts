/**
 * 公共发送通道。
 *
 * 命令、日记调度、表情标注这些地方都要往聊天里发东西，
 * 但它们不是工具层：把发送能力放在 `src/messaging/` 下，
 * 工具层与业务层都只依赖这里，不再互相 import。
 */

import { basename } from "node:path"
import { delay } from "../async"
import type { ChatTarget } from "../chat"
import type { Logger } from "../logger"
import type { OutboundMedia } from "../media-path"
import type { QQClient } from "../naplink/client"
import { splitMessage } from "../outbound"
import type { SendRateLimiter } from "../rate-limit"
import { pluginSendScope } from "../rate-limit"
import type { SensitiveChecker } from "../sensitive"

/** 按目标类型把消息投递出去：群聊与私聊走不同的 API。 */
export function sendPayload(client: QQClient, target: ChatTarget, payload: string | unknown[]) {
  return target.kind === "group"
    ? client.api.sendGroupMessage(target.id, payload)
    : client.api.sendPrivateMessage(target.id, payload)
}

/** 从 OneBot 发送结果里取出 message_id。 */
export function messageIdOf(response: unknown): string | undefined {
  if (!response || typeof response !== "object") return undefined
  const record = response as { message_id?: unknown; data?: { message_id?: unknown } }
  const value = record.message_id ?? record.data?.message_id
  return value === undefined || value === null ? undefined : String(value)
}

/** 插件自己发的消息同样按操作 id 分组：一次发送拆出的多段共用一个 id。 */
let plainSeq = 0

/** 取下一个插件发送的操作 id。 */
export function nextPlainOperation(): string {
  return `plain-${++plainSeq}`
}

/**
 * 向一个目标发送纯文本消息，超长时按段落拆分。
 *
 * 命令、后台任务这类没有会话轮次的场景用它回消息，
 * 内容由插件自己生成，不做 markdown 剥离；
 * 发送前只做节奏控制，不会被硬上限拦下。
 */
export async function sendPlainMessage(
  client: QQClient,
  target: ChatTarget,
  content: string,
  options: { delayMs?: number; limiter: SendRateLimiter },
): Promise<number> {
  const chunks = splitMessage(content)
  const operation = nextPlainOperation()
  let sent = 0
  for (const [index, chunk] of chunks.entries()) {
    await options.limiter.pace(pluginSendScope(target), operation)
    await sendPayload(client, target, chunk)
    sent += 1
    if (index < chunks.length - 1 && (options.delayMs ?? 0) > 0) {
      await delay(options.delayMs ?? 0)
    }
  }
  return sent
}

/** 命令结果发送通道的配置。 */
export interface PlainSenderOptions {
  delayMs?: number
  limiter: SendRateLimiter
  logger: Logger
  /** 发送失败时写进日志的说明。 */
  failure: (target: ChatTarget) => string
}

/**
 * 创建命令结果的发送通道。
 *
 * 发送失败只记日志，不往上抛：命令已经执行完，不该因为回执失败再报错。
 */
export function createPlainSender(
  client: QQClient,
  options: PlainSenderOptions,
): (target: ChatTarget, content: string) => Promise<void> {
  return async (target, content) => {
    try {
      await sendPlainMessage(client, target, content, {
        delayMs: options.delayMs,
        limiter: options.limiter,
      })
    } catch (error) {
      options.logger.error(options.failure(target), error)
    }
  }
}

/**
 * 向一个目标发送本地文件。
 *
 * 路径先过出站白名单：只允许白名单目录里的普通文件，软链接指向别处也拒绝。
 * 文件内容不扫描，只看显示名与路径，避免把凭证文件指出去。
 */
export async function sendFileMessage(
  client: QQClient,
  target: ChatTarget,
  file: string,
  options: {
    /** 对方看到的文件名；不传时用真实文件名。 */
    name?: string
    limiter: SendRateLimiter
    outbound: OutboundMedia
    sensitive: SensitiveChecker
  },
): Promise<void> {
  const plan = await options.outbound.check(file)
  if (plan.kind !== "local") throw new Error("只能发送本地文件")
  const path = plan.path
  const name = options.name?.trim() || basename(path)
  const verdict = options.sensitive.check(`${name}\n${path}`)
  if (!verdict.allowed) throw new Error(verdict.reason)
  await options.limiter.pace(pluginSendScope(target), nextPlainOperation())
  await sendPayload(client, target, [{ type: "file", data: { file: path, name } }])
}
