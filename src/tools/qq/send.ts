import { basename } from "node:path"
import { delay } from "../../async"
import { type ChatTarget, targetLabel } from "../../chat"
import type { CollectionStore } from "../../emoji/collection"
import type { FavoriteIndex } from "../../emoji/favorite-index"
import { CUSTOM_FACE_SUB_TYPE, type FavoriteStore, formatFavoriteIds } from "../../emoji/favorites"
import { sendPayload } from "../../messaging/send"
import { splitGraphemes, splitMessage, segmentDelayMs, toPlainText } from "../../outbound"
import { modelSendScope } from "../../rate-limit"
import { type ToolContext, type ToolEditor } from "./context"
import {
  qqToolOptions,
  sentFileText,
  sentImageText,
  sentMessageText,
  sentRecordText,
  text,
  toNumberList,
  toStringList,
  toStringSlots,
  type ToolResult,
} from "./result"
import {
  type SendMessageInput,
  type MediaInput,
  type StickerInput,
  type ForwardInput,
  type UserInput,
  type MessageIdInput,
  type FileInput,
} from "./inputs"

/** 合并转发里的一个节点：发送者固定为机器人自己，正文是纯文本。 */
interface ForwardNode {
  user_id: number
  nickname: string
  content: { type: "text"; data: { text: string } }[]
}

/** 一条待发消息：纯文本、媒体段，或要合并转发出去的节点。 */
type Outgoing =
  | { kind: "text"; text: string }
  | { kind: "segments"; payload: unknown[] }
  | { kind: "forward"; nodes: ForwardNode[] }

/** 一批发送的文案口径：名目与量词。 */
interface SendWording {
  /** 名目，如「消息」「图片」。 */
  noun: string
  /** 量词，如「条」「张」。 */
  unit: string
}

/** 一批发送的参数。 */
interface BatchSend {
  /** 这批消息的出站形式，按发送顺序排列。 */
  messages: Outgoing[]
  /** 名目与量词，用于报错文案。 */
  wording: SendWording
  /** 成功文案；参数是实际发出的条数。 */
  successText: (count: number) => string
  /** 记进追踪的字数；媒体类工具没有字数，不传就不记。 */
  chars?: number
}

/** 合并转发里单个节点的字数上限，留出余量避免被 NapCat 截断。 */
const FORWARD_NODE_CHARS = 3000

/** 内联数据解码后的大小上限：5MB。 */
const MAX_INLINE_BYTES = 5 * 1024 * 1024

/** base64 每 4 个字符解出 3 字节，字符上限按这个比例算。 */
const MAX_INLINE_CHARS = Math.ceil((MAX_INLINE_BYTES * 4) / 3)

/** 发送类工具用到的额外依赖。 */
export interface SendDeps {
  /** 收藏表情读写，供 qq_send_sticker 使用。 */
  favorites: FavoriteStore
  /** 收藏表情编号索引，供 qq_send_sticker 使用。 */
  favoriteIndex: FavoriteIndex
  /** 本机收集的表情清单。 */
  collection: CollectionStore
}

/**
 * 注册发送类工具：文字、媒体、合并转发与撤回。
 */
export function registerSendTools(ctx: ToolContext, editor: ToolEditor, deps: SendDeps): void {
  const send = (target: ChatTarget, payload: string | unknown[]) =>
    sendPayload(ctx.client, target, payload)

  const sendForward = (target: ChatTarget, nodes: unknown[]) =>
    target.kind === "group"
      ? ctx.client.api.sendGroupForwardMessage(target.id, nodes)
      : ctx.client.api.sendPrivateForwardMessage({ user_id: target.id, messages: nodes })

  const sendPoke = (target: ChatTarget, userId: string | number) =>
    target.kind === "group"
      ? ctx.client.api.sendGroupPoke(target.id, userId)
      : ctx.client.api.sendFriendPoke(userId)

  // 合并转发时机器人自己的昵称，取一次就够。
  let botName: string | undefined

  /** 机器人在合并转发里的身份。 */
  const botIdentity = async (): Promise<{ userId: number; nickname: string }> => {
    if (!botName) {
      const info = (await ctx.client.api.getLoginInfo().catch(() => undefined)) as
        { nickname?: string } | undefined
      botName = info?.nickname?.trim() || "机器人"
    }
    const userId = Number(ctx.client.selfId ?? 0)
    return { userId: Number.isFinite(userId) ? userId : 0, nickname: botName }
  }

  /**
   * 合并转发里的节点：发送者固定为机器人自己，正文按节点字数上限拆开。
   *
   * 一口气刷十几条会把群刷爆，合并转发只占一条消息。
   */
  const buildForwardNodes = async (plain: string): Promise<ForwardNode[]> => {
    const identity = await botIdentity()
    return splitMessage(plain, FORWARD_NODE_CHARS).map((chunk) => ({
      user_id: identity.userId,
      nickname: identity.nickname,
      content: [{ type: "text", data: { text: chunk } }],
    }))
  }

  /** 按消息类型投递出去。 */
  const deliver = async (target: ChatTarget, message: Outgoing) => {
    if (message.kind === "text") return send(target, message.text)
    if (message.kind === "segments") return send(target, message.payload)
    return sendForward(target, message.nodes)
  }

  /** base64:// 载荷是二进制数据，按文本扫描既没意义也慢。 */
  const isInlineData = (value: string): boolean => value.startsWith("base64://")

  /**
   * 内联数据的大小检查。
   *
   * 内联数据不经过路径与网络校验，超大载荷会把内存和对端一起撑爆，这里直接拒掉。
   */
  const checkInlineSize = (value: string, kind: string): string | undefined => {
    if (!isInlineData(value)) return undefined
    if (value.length <= MAX_INLINE_CHARS) return undefined
    return `error: ${kind}数据过大，超过 ${Math.floor(MAX_INLINE_BYTES / 1024 / 1024)}MB 上限`
  }

  /**
   * 按顺序发一批消息。
   *
   * 一条一次出站许可，条与条之间按节奏等待，看起来像人在分条打字；
   * 中途被限流或失败时如实报出已发出几条。
   */
  const sendOutgoing = async (
    sessionID: string,
    target: ChatTarget,
    operation: string,
    batch: BatchSend,
  ): Promise<ToolResult> => {
    const label = targetLabel(target)
    const { messages, wording } = batch
    // 段与段之间的间隔：配了随机区间就在区间里等。
    const wait = segmentDelayMs({
      sendDelayMs: ctx.config.sendDelayMs,
      minDelayMs: ctx.config.reply.minDelayMs,
      maxDelayMs: ctx.config.reply.maxDelayMs,
    })
    let sent = 0
    try {
      for (const [index, message] of messages.entries()) {
        const verdict = await ctx.permit(target, operation)
        if (!verdict.allowed) return ctx.refuse(sessionID, verdict, sent, messages.length)
        const response = await deliver(target, message)
        ctx.trackSent(target, response)
        sent += 1
        if (index < messages.length - 1 && wait > 0) {
          await delay(wait)
        }
      }
    } catch (error) {
      if (sent > 0) ctx.manager.markMessageSent(sessionID)
      ctx.logger.error(`${label} 发送${wording.noun}失败，已发送 ${sent}/${messages.length}`, error)
      // 已经发出部分消息时不要允许整条重试，否则会重复发送。
      return text(`error: ${wording.noun}只发送了 ${sent}/${messages.length} ${wording.unit}`, {
        retryable: sent === 0,
      })
    }
    ctx.manager.markMessageSent(sessionID)
    if (batch.chars !== undefined) {
      const nodes = messages.reduce(
        (sum, message) => sum + (message.kind === "forward" ? message.nodes.length : 0),
        0,
      )
      ctx.logger.info(
        nodes > 0
          ? `${label} 已发送 ${batch.chars} 字（合并转发 ${nodes} 个节点）`
          : `${label} 已发送 ${batch.chars} 字`,
        ctx.traceMeta(sessionID),
      )
      await ctx.traceSent(
        sessionID,
        target,
        nodes > 0
          ? { chars: batch.chars, mode: "forward", nodes }
          : { chars: batch.chars, mode: "plain", segments: sent },
      )
    }
    return text(batch.successText(sent))
  }

  editor.add({
    name: "request_reply",
    description:
      "说明本轮为什么要回复。群里按约定不主动发言：要回复用户，先调用这个工具并说明为什么要回复，说明之后才能调用 qq_send_message；这个约定只在本轮有效，轮次结束就作废。私聊默认直接回复，不用说明。",
    input: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          description: "为什么要回复这条消息（必填）：说清楚回复的理由，不要只写「需要回复」",
        },
      },
      required: ["reason"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as { reason?: unknown }
      const reason = typeof input.reason === "string" ? input.reason.trim() : ""
      if (!reason) return text("error: 必须说明为什么回复（reason 不能为空）")
      const target = ctx.manager.targetForSession(context.sessionID)
      if (!target) return text("error: 当前会话没有绑定 QQ 群聊或私聊")
      const granted = ctx.manager.requestReply(context.sessionID, reason)
      if (!granted.granted) {
        return text("error: 当前没有进行中的 QQ 消息轮次，说不了回复理由")
      }
      if (target.kind === "private") {
        return text("私聊默认就直接回复，不用说明理由。")
      }
      return text(
        `已按约定说明本轮回复理由（理由：${reason}）。现在可以调用 qq_send_message 回复；这个约定只在本轮有效。`,
      )
    },
  })

  editor.add({
    name: "send_message",
    description:
      "向当前 QQ 群聊或私聊发送消息。content 是文本列表：一条内容发一条消息，要分多条说就一次给全。reply: true 表示发送，false 表示选择不发送（已读不回）；unlimit_length: 设为 true 可解除默认的长度告警限制。",
    input: {
      type: "object",
      properties: {
        content: {
          type: "array",
          description: "要发送的文本内容列表，一条内容发一条消息；reply=false 时可省略",
          items: { type: "string" },
        },
        reply: { type: "boolean", description: "true 表示发送，false 表示本轮不回复" },
        unlimit_length: { type: "boolean", description: "解除默认的消息长度限制" },
      },
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as SendMessageInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const label = targetLabel(target)

      if (input.reply === false) {
        ctx.logger.info(`${label} 模型选择不回复`)
        ctx.manager.markMessageSent(context.sessionID)
        return text("skipped")
      }
      // 模型偶尔不听话写 markdown，剥成纯文本再发出去。
      const plains = toStringList(input.content)
        .map((item) => toPlainText(item).trim())
        .filter((item) => item.length > 0)
      if (plains.length === 0) {
        ctx.logger.info(`${label} 回复内容为空`)
        ctx.manager.markMessageSent(context.sessionID)
        return text("skipped")
      }

      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      // 整批先过出站检查：有一条命中敏感信息就整批不发。
      for (const plain of plains) ctx.guardOutbound(target, plain)

      // 长度按字素簇算，和拆段的口径一致：一个 emoji 只算一个。
      const chars = plains.reduce((sum, plain) => sum + splitGraphemes(plain).length, 0)
      for (const plain of plains) {
        const length = splitGraphemes(plain).length
        if (length > ctx.config.warnLength && input.unlimit_length !== true) {
          ctx.logger.warn(`send_message 内容长度 ${length} 超过 ${ctx.config.warnLength}`)
        }
      }

      const operation = ctx.nextOperation()
      // 太长的回复改成合并转发，别一口气刷屏。
      const forwardThreshold = ctx.config.reply.forwardThresholdChars
      const messages: Outgoing[] = []
      for (const plain of plains) {
        const length = splitGraphemes(plain).length
        if (forwardThreshold > 0 && length > forwardThreshold) {
          messages.push({ kind: "forward", nodes: await buildForwardNodes(plain) })
          continue
        }
        // 单条超过配置的字数就拆成多段发。
        for (const chunk of splitMessage(plain, ctx.config.reply.segmentChars)) {
          messages.push({ kind: "text", text: chunk })
        }
      }
      // 剩余额度不够时，宁可把整批合成一条合并转发，也不要把回复截成半截。
      if (forwardThreshold > 0 && messages.length > ctx.limiter.remaining(modelSendScope(target))) {
        const nodes: ForwardNode[] = []
        for (const plain of plains) nodes.push(...(await buildForwardNodes(plain)))
        messages.length = 0
        messages.push({ kind: "forward", nodes })
      }
      return await sendOutgoing(context.sessionID, target, operation, {
        messages,
        wording: { noun: "消息", unit: "条" },
        successText: sentMessageText,
        chars,
      })
    },
  })

  editor.add({
    name: "send_image",
    description:
      "向当前 QQ 群聊或私聊发送图片。file 是图片来源列表（本地路径或 http(s) 地址），base64 是 base64 数据列表；两个列表合成一批图片，一条一个。本地路径：owner/admin 可取机器人工作目录、本聊天目录和配置放开的目录，普通成员只能取本聊天目录；http(s) 地址只允许公网地址。",
    input: {
      type: "object",
      properties: {
        file: {
          type: "array",
          description: "本地文件路径或图片 URL 列表，一条一个",
          items: { type: "string" },
        },
        base64: {
          type: "array",
          description: "base64 编码的图片数据列表，一条一个",
          items: { type: "string" },
        },
      },
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as MediaInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      const sources = [
        ...toStringList(input.file),
        ...toStringList(input.base64).map((value) =>
          isInlineData(value) ? value : `base64://${value}`,
        ),
      ]
      if (sources.length === 0) return text("error: 缺少 file 或 base64")
      // 整批先校验：一条不过关就整批不发。
      const mediaCheck = ctx.outboundFor(context.sessionID, target)
      const payloads: unknown[][] = []
      for (const source of sources) {
        const tooLarge = checkInlineSize(source, "图片")
        if (tooLarge) return text(tooLarge)
        if (!isInlineData(source)) ctx.guardOutbound(target, source)
        // 路径白名单在这里就判定：不过就不占发送额度。内联数据不涉及路径与网络。
        const plan = isInlineData(source) ? undefined : await mediaCheck.check(source)
        const media = plan ? mediaCheck.materialize(plan) : source
        payloads.push([{ type: "image", data: { file: media } }])
      }
      return await sendOutgoing(context.sessionID, target, ctx.nextOperation(), {
        messages: payloads.map((payload) => ({ kind: "segments", payload })),
        wording: { noun: "图片", unit: "张" },
        successText: sentImageText,
      })
    },
  })

  editor.add({
    name: "send_sticker",
    description:
      "发送收藏表情（表情包）。id 是收藏表情编号列表，一条编号发一张；先用 qq_favorite_list 查看编号与标签的对应关系。",
    input: {
      type: "object",
      properties: {
        id: {
          type: "array",
          description: "收藏表情编号列表，一条编号发一张",
          items: { type: "number" },
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as StickerInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      const ids = toNumberList(input.id)
      if (ids.length === 0) {
        return text("error: 缺少 id（收藏表情编号）")
      }
      const faces = await deps.favorites.list()
      const rows = await deps.favoriteIndex.sync(faces, await deps.collection.list())
      // 整批先校验：编号有一个对不上就整批不发。
      const mediaCheck = ctx.outboundFor(context.sessionID, target)
      const stickers: { id: number; tag: string; payload: unknown[] }[] = []
      for (const id of ids) {
        const row = rows.find((item) => item.id === id)
        if (!row) {
          return text(`error: 没有找到编号 ${id} 的收藏表情，可用编号：${formatFavoriteIds(rows)}`)
        }
        const url = typeof row.face.url === "string" ? row.face.url : undefined
        if (!url) return text(`error: 编号 ${id} 的收藏表情缺少可用地址`)
        ctx.guardOutbound(target, url)
        // 收藏表情的地址同样来自外部，要走和图片一致的路径与地址白名单。
        let plan
        try {
          plan = await mediaCheck.check(url)
        } catch (error) {
          return text(`error: ${error instanceof Error ? error.message : String(error)}`)
        }
        // QQ 收藏表情带 sub_type=1（KCUSTOM）；本机收集的表情不在 QQ 收藏里，按普通图片发。
        const data: { file: string; sub_type?: number } = { file: mediaCheck.materialize(plan) }
        if (!row.collected) data.sub_type = CUSTOM_FACE_SUB_TYPE
        stickers.push({ id, tag: row.tag || "未标注", payload: [{ type: "image", data }] })
      }
      return await sendOutgoing(context.sessionID, target, ctx.nextOperation(), {
        messages: stickers.map((sticker) => ({ kind: "segments", payload: sticker.payload })),
        wording: { noun: "收藏表情", unit: "个" },
        successText: (count) =>
          count === 1
            ? `你已成功发送收藏表情 ${stickers[0]?.id}「${stickers[0]?.tag}」，可以选择结束对话`
            : `你已成功发送 ${count} 个收藏表情，可以选择结束对话`,
      })
    },
  })

  editor.add({
    name: "send_record",
    description:
      "向当前 QQ 群聊或私聊发送语音。file 是语音来源列表（本地路径、http(s) 音频地址或 base64:// 数据），一条一个。本地路径：owner/admin 可取机器人工作目录、本聊天目录和配置放开的目录，普通成员只能取本聊天目录；http(s) 地址只允许公网地址。",
    input: {
      type: "object",
      properties: {
        file: {
          type: "array",
          description: "本地文件路径、音频 URL 或 base64:// 数据列表，一条一个",
          items: { type: "string" },
        },
      },
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as MediaInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      const sources = toStringList(input.file)
      if (sources.length === 0) return text("error: 缺少 file")
      // 整批先校验：一条不过关就整批不发。
      const mediaCheck = ctx.outboundFor(context.sessionID, target)
      const payloads: unknown[][] = []
      for (const source of sources) {
        const tooLarge = checkInlineSize(source, "语音")
        if (tooLarge) return text(tooLarge)
        if (!isInlineData(source)) ctx.guardOutbound(target, source)
        const plan = isInlineData(source) ? undefined : await mediaCheck.check(source)
        const media = plan ? mediaCheck.materialize(plan) : source
        payloads.push([{ type: "record", data: { file: media } }])
      }
      return await sendOutgoing(context.sessionID, target, ctx.nextOperation(), {
        messages: payloads.map((payload) => ({ kind: "segments", payload })),
        wording: { noun: "语音", unit: "条" },
        successText: sentRecordText,
      })
    },
  })

  editor.add({
    name: "send_forward",
    description:
      "向当前 QQ 群聊或私聊发送一条合并转发消息。nodes 为节点列表，每个节点只包含纯文本 content；发送者统一显示为机器人自己。",
    input: {
      type: "object",
      properties: {
        nodes: {
          type: "array",
          description: "合并转发的节点列表",
          items: {
            type: "object",
            properties: {
              content: { type: "string", description: "节点文本内容" },
            },
            required: ["content"],
            additionalProperties: false,
          },
        },
      },
      required: ["nodes"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as ForwardInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      const identity = await botIdentity()
      const nodes: ForwardNode[] = []
      for (const node of input.nodes ?? []) {
        const body = toPlainText(node.content ?? "").trim()
        // 合并转发里每段都要扫：昵称由插件固定，模型只能控制正文。
        ctx.guardOutbound(target, body)
        nodes.push({
          user_id: identity.userId,
          nickname: identity.nickname,
          content: [{ type: "text", data: { text: body } }],
        })
      }
      if (nodes.length === 0) return text("error: nodes 为空")
      const verdict = await ctx.permit(target, ctx.nextOperation())
      if (!verdict.allowed) return ctx.refuse(context.sessionID, verdict)
      const response = await sendForward(target, nodes)
      ctx.trackSent(target, response)
      ctx.manager.markMessageSent(context.sessionID)
      await ctx.traceSent(context.sessionID, target, { mode: "forward", nodes: nodes.length })
      return text("你已成功发送合并转发消息，可以选择结束对话")
    },
  })

  editor.add({
    name: "send_poke",
    description: "在当前 QQ 会话戳一下某个用户。",
    input: {
      type: "object",
      properties: {
        user_id: { type: "string", description: "被戳的 QQ 号" },
      },
      required: ["user_id"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as UserInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      if (!input.user_id) return text("error: 缺少 user_id")
      const verdict = await ctx.permit(target, ctx.nextOperation())
      if (!verdict.allowed) return ctx.refuse(context.sessionID, verdict)
      await sendPoke(target, input.user_id)
      ctx.manager.markMessageSent(context.sessionID)
      return text("你已成功戳一下用户，可以选择结束对话")
    },
  })

  editor.add({
    name: "delete_message",
    description: "撤回一条机器人自己发过的消息。",
    input: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "要撤回的消息 ID" },
      },
      required: ["message_id"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as MessageIdInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      if (input.message_id === undefined) return text("error: 缺少 message_id")
      if (!ctx.manager.isOutgoing(target, String(input.message_id))) {
        return text("error: 只能撤回机器人自己发送过的消息")
      }
      await ctx.client.api.deleteMessage(input.message_id)
      return text("deleted")
    },
  })

  editor.add({
    name: "send_file",
    description:
      "向当前 QQ 群聊或私聊发送本地文件。file 是文件路径列表，只能是机器人允许发送的目录里的普通文件；name 是对方看到的文件名列表，与 file 一一对应，省略时用原文件名。本地路径：owner/admin 可取机器人工作目录、本聊天目录和配置放开的目录，普通成员只能取本聊天目录。",
    input: {
      type: "object",
      properties: {
        file: {
          type: "array",
          description: "本地文件路径列表（必填），一条一个",
          items: { type: "string" },
        },
        name: {
          type: "array",
          description: "对方看到的文件名列表，与 file 一一对应；省略时用原文件名",
          items: { type: "string" },
        },
      },
      required: ["file"],
      additionalProperties: false,
    },
    options: qqToolOptions(),
    execute: async (raw, context) => {
      const input = (raw ?? {}) as FileInput
      const prepared = await ctx.prepareSend(context.sessionID)
      if (prepared.error) return prepared.error
      const target = prepared.target
      const denied = ctx.checkReplyPermission(context.sessionID, target)
      if (denied) return text(denied)
      const files = toStringList(input.file)
      if (files.length === 0) return text("error: 缺少 file")
      const names = toStringSlots(input.name)
      const mediaCheck = ctx.outboundFor(context.sessionID, target)
      // 整批先校验：一条不过关就整批不发。
      const payloads: unknown[][] = []
      for (const [index, file] of files.entries()) {
        let plan
        try {
          plan = await mediaCheck.check(file)
        } catch (error) {
          return text(`error: ${error instanceof Error ? error.message : String(error)}`)
        }
        if (plan.kind !== "local") return text("error: 只能发送本地文件")
        const path = plan.path
        const name = names[index] || basename(path)
        // 文件内容没法扫描，路径与显示名同样过一遍出站检查。
        ctx.guardOutbound(target, `${name}\n${path}`)
        payloads.push([{ type: "file", data: { file: path, name } }])
      }
      return await sendOutgoing(context.sessionID, target, ctx.nextOperation(), {
        messages: payloads.map((payload) => ({ kind: "segments", payload })),
        wording: { noun: "文件", unit: "个" },
        successText: sentFileText,
      })
    },
  })
}
