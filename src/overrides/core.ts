import { readFile, stat } from "node:fs/promises"
import { join, resolve } from "node:path"
import { type ChatTarget, targetKey } from "../chat"
import {
  DEFAULT_CONFIG,
  parseModelRef,
  type CollectConfig,
  type ModelRef,
  type WakeConfig,
} from "../config"
import type { Logger } from "../logger"
import { safeMap } from "../safe-object"
import { SOUL_DIR, soulRoots, withinRoots } from "../session/soul-guard"

/** 唤醒方式：决定群里的消息要不要让模型必须回复。 */
export type WakeMode = "all" | "mention" | "prefix" | "none"

/** 全部合法的唤醒方式。 */
export const WAKE_MODES: readonly WakeMode[] = ["all", "mention", "prefix", "none"]

/** 全局唤醒策略：与配置项 `wake` 同构。 */
export type WakePolicy = WakeConfig

/** 内置的全局唤醒策略，取自配置默认值。 */
export const DEFAULT_WAKE_POLICY: WakePolicy = {
  ...DEFAULT_CONFIG.wake,
  prefixes: [...DEFAULT_CONFIG.wake.prefixes],
  ignorePrefixes: [...DEFAULT_CONFIG.wake.ignorePrefixes],
}

/** 全局收集窗口策略：与配置项 `collect` 同构。 */
export type CollectPolicy = CollectConfig

/** 内置的全局收集窗口策略，取自配置默认值。 */
export const DEFAULT_COLLECT_POLICY: CollectPolicy = { ...DEFAULT_CONFIG.collect }

/**
 * 单个聊天的行为覆盖。
 *
 * 键名与全局配置项一致：会话能改哪一项，就用那一项在 `config/config.json` 里的名字。
 */
export interface ChatOverride {
  /** 唤醒方式，缺省按被 @ 才必回；全局没有对应项，只在会话层出现。 */
  wake?: WakeMode
  /** 唤醒前缀，`wake` 为 `prefix` 时用；与全局 `wake.prefixes` 同名同形。 */
  "wake.prefixes"?: string[]
  /** 忽略前缀，命中即整条不理；与全局 `wake.ignorePrefixes` 同名同形。 */
  "wake.ignorePrefixes"?: string[]
  /** 是否允许主动说话，对应全局 `proactive.enabled`；不写表示不参与。 */
  "proactive.enabled"?: boolean
  /** 这个聊天单次心跳的触发概率，对应全局 `proactive.startProbability`。 */
  "proactive.startProbability"?: number
  /** 是否给这个聊天生成日记；不写表示不生成。 */
  "diary.enabled"?: boolean
  /** 私聊的消息收集窗口（毫秒），对应全局 `collect.privateMs`。 */
  "collect.privateMs"?: number
  /** 群聊的消息收集窗口（毫秒），对应全局 `collect.groupMs`。 */
  "collect.groupMs"?: number
  /** 覆盖该聊天使用的 OpenCode agent。 */
  agent?: string
  /** 覆盖该聊天使用的模型，格式 `provider/model[/variant]`。 */
  model?: ModelRef
  /** 覆盖该聊天使用的角色设定文件或目录，对应全局 `soulPath`。 */
  soulPath?: string
  /** 覆盖该聊天使用的角色设定文件名，对应全局 `soulName`。 */
  soulName?: string
  /** 覆盖该聊天使用的工具配置档名，取自 `config/tool-profiles.json` 的配置档。 */
  profile?: string
}

/** `config/chat-overrides.json` 的结构。 */
export interface ChatOverridesFile {
  /** 按聊天指定的行为覆盖：`group:100` / `private:200`。 */
  chats: Record<string, ChatOverride>
}

/**
 * 会话覆盖里允许出现的字段。
 *
 * 与 {@link ChatOverride} 一一对应：面板按这份清单过滤提交的字段，
 * 解析器也按同一批字段校验，两边不再各写一份。
 */
export const CHAT_OVERRIDE_FIELDS = [
  "wake",
  "wake.prefixes",
  "wake.ignorePrefixes",
  "proactive.enabled",
  "proactive.startProbability",
  "diary.enabled",
  "collect.privateMs",
  "collect.groupMs",
  "agent",
  "model",
  "soulPath",
  "soulName",
  "profile",
] as const satisfies readonly (keyof ChatOverride)[]

/** 内置默认值：没有任何覆盖，全部按默认行为走。 */
export function defaultChatOverrides(): ChatOverridesFile {
  return { chats: {} }
}

/** 默认的配置文件位置：工作目录 `config/` 下的 `chat-overrides.json`。 */
export function defaultChatOverridesPath(home: string): string {
  return join(home, "config", "chat-overrides.json")
}

/**
 * 解析会话覆盖文件的实际位置。
 *
 * 配置里写了 `chatOverridesPath` 就按工作目录解析（绝对路径原样使用），
 * 没写就用工作目录下的默认位置。启动与面板共用这一份解析。
 */
export function resolveChatOverridesPath(
  config: { chatOverridesPath?: string },
  home: string,
): string {
  const configured = config.chatOverridesPath?.trim()
  return configured ? resolve(home, configured) : defaultChatOverridesPath(home)
}

/** 解析会话覆盖时的边界选项。 */
export interface ChatOverrideParseOptions {
  /** 机器人工作目录：角色设定路径默认在它下面。 */
  home?: string
  /** 额外允许的角色设定根目录。 */
  allowedPaths?: readonly string[]
}

/** 角色设定路径是否在允许的目录之内。 */
function soulPathAllowed(value: string, options: ChatOverrideParseOptions): boolean {
  if (!options.home) return true
  const roots = soulRoots({ home: options.home, allowedPaths: options.allowedPaths })
  return withinRoots(resolve(options.home, value), roots)
}

/** 角色设定文件名是否落在允许的目录之内。 */
function soulNameAllowed(value: string, options: ChatOverrideParseOptions): boolean {
  if (!options.home) return true
  const roots = soulRoots({ home: options.home, allowedPaths: options.allowedPaths })
  return withinRoots(join(options.home, SOUL_DIR, value), roots)
}

/** 从聊天键判断聊天类型：键形不对就返回 undefined。 */
function chatKindOf(key: string): ChatTarget["kind"] | undefined {
  if (key.startsWith("group:")) return "group"
  if (key.startsWith("private:")) return "private"
  return undefined
}

/** 解析收集窗口的毫秒数：不是 0 或更大的数字就返回 undefined。 */
function parseCollectMs(raw: unknown): number | undefined {
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim()
        ? Number(raw.trim())
        : Number.NaN
  if (!Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

/**
 * 解析前缀列表：必须是字符串数组，空白项丢掉。
 *
 * 全是空白项时视为没写：留着空列表没有意义，还会把全局值顶掉。
 */
function parsePrefixes(
  raw: unknown,
  label: string,
  warn: (message: string) => void,
): string[] | undefined {
  if (!Array.isArray(raw)) {
    warn(`${label} 必须是字符串数组，已忽略`)
    return undefined
  }
  const prefixes = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
  if (prefixes.length === 0) {
    warn(`${label} 至少要有一个非空前缀，已忽略`)
    return undefined
  }
  return prefixes
}

/**
 * 解析并校验覆盖配置。
 *
 * 写错的字段只忽略这一项并告警，其余照常生效：一处笔误不该让整个文件失效。
 */
export function parseChatOverrides(
  value: unknown,
  warn: (message: string) => void,
  options: ChatOverrideParseOptions = {},
): ChatOverridesFile {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    warn("会话覆盖必须是对象，已忽略")
    return defaultChatOverrides()
  }
  const raw = value as Record<string, unknown>
  const source = raw.chats
  if (source === undefined) return defaultChatOverrides()
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    warn("chats 必须是对象，已忽略")
    return defaultChatOverrides()
  }
  const chats = safeMap<ChatOverride>()
  for (const [key, entry] of Object.entries(source as Record<string, unknown>)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      warn(`会话覆盖 ${key} 必须是对象，已忽略`)
      continue
    }
    const record = entry as Record<string, unknown>
    const override: ChatOverride = {}
    if (record.wake !== undefined) {
      if (typeof record.wake === "string" && WAKE_MODES.includes(record.wake as WakeMode)) {
        override.wake = record.wake as WakeMode
      } else {
        warn(`会话覆盖 ${key} 的 wake 只能是 ${WAKE_MODES.join(" / ")}，已忽略`)
      }
    }
    if (record["wake.prefixes"] !== undefined) {
      const prefixes = parsePrefixes(
        record["wake.prefixes"],
        `会话覆盖 ${key} 的 wake.prefixes`,
        warn,
      )
      if (prefixes) override["wake.prefixes"] = prefixes
    }
    if (record["wake.ignorePrefixes"] !== undefined) {
      const prefixes = parsePrefixes(
        record["wake.ignorePrefixes"],
        `会话覆盖 ${key} 的 wake.ignorePrefixes`,
        warn,
      )
      if (prefixes) override["wake.ignorePrefixes"] = prefixes
    }
    if (record["proactive.enabled"] !== undefined) {
      if (typeof record["proactive.enabled"] === "boolean") {
        override["proactive.enabled"] = record["proactive.enabled"]
      } else {
        warn(`会话覆盖 ${key} 的 proactive.enabled 必须是布尔值，已忽略`)
      }
    }
    if (record["diary.enabled"] !== undefined) {
      if (typeof record["diary.enabled"] === "boolean") {
        override["diary.enabled"] = record["diary.enabled"]
      } else {
        warn(`会话覆盖 ${key} 的 diary.enabled 必须是布尔值，已忽略`)
      }
    }
    if (record["proactive.startProbability"] !== undefined) {
      const raw = record["proactive.startProbability"]
      const value =
        typeof raw === "number"
          ? raw
          : typeof raw === "string" && raw.trim()
            ? Number(raw.trim())
            : Number.NaN
      if (Number.isFinite(value) && value >= 0 && value <= 1) {
        override["proactive.startProbability"] = value
      } else {
        warn(`会话覆盖 ${key} 的 proactive.startProbability 必须是 0 到 1 之间的数字，已忽略`)
      }
    }
    if (record.agent !== undefined) {
      if (typeof record.agent === "string" && record.agent.trim()) {
        override.agent = record.agent.trim()
      } else {
        warn(`会话覆盖 ${key} 的 agent 必须是非空字符串，已忽略`)
      }
    }
    if (record.model !== undefined) {
      const model = parseModelRef(record.model)
      if (model) override.model = model
      else warn(`会话覆盖 ${key} 的 model 必须是 provider/model[/variant]，已忽略`)
    }
    if (record.soulPath !== undefined) {
      const value = typeof record.soulPath === "string" ? record.soulPath.trim() : ""
      if (!value) {
        warn(`会话覆盖 ${key} 的 soulPath 必须是非空字符串，已忽略`)
      } else if (!soulPathAllowed(value, options)) {
        warn(`会话覆盖 ${key} 的 soulPath 超出允许的目录，已忽略`)
      } else {
        override.soulPath = value
      }
    }
    if (record.soulName !== undefined) {
      const value = typeof record.soulName === "string" ? record.soulName.trim() : ""
      if (!value) {
        warn(`会话覆盖 ${key} 的 soulName 必须是非空字符串，已忽略`)
      } else if (!soulNameAllowed(value, options)) {
        warn(`会话覆盖 ${key} 的 soulName 超出允许的目录，已忽略`)
      } else {
        override.soulName = value
      }
    }
    if (record.profile !== undefined) {
      const value = typeof record.profile === "string" ? record.profile.trim() : ""
      if (!value) {
        warn(`会话覆盖 ${key} 的 profile 必须是非空字符串，已忽略`)
      } else {
        override.profile = value
      }
    }
    if (record["collect.privateMs"] !== undefined) {
      const value = parseCollectMs(record["collect.privateMs"])
      if (value === undefined) {
        warn(`会话覆盖 ${key} 的 collect.privateMs 必须是 0 或更大的毫秒数，已忽略`)
      } else if (chatKindOf(key) === "group") {
        warn(`会话覆盖 ${key} 是群聊，collect.privateMs 不适用，已忽略`)
      } else {
        override["collect.privateMs"] = value
      }
    }
    if (record["collect.groupMs"] !== undefined) {
      const value = parseCollectMs(record["collect.groupMs"])
      if (value === undefined) {
        warn(`会话覆盖 ${key} 的 collect.groupMs 必须是 0 或更大的毫秒数，已忽略`)
      } else if (chatKindOf(key) === "private") {
        warn(`会话覆盖 ${key} 是私聊，collect.groupMs 不适用，已忽略`)
      } else {
        override["collect.groupMs"] = value
      }
    }
    if (override.wake === "prefix" && !override["wake.prefixes"]?.length) {
      // 没有前缀就没法判断，改回被 @ 才必回，别让群变成完全不回话。
      warn(`会话覆盖 ${key} 使用 prefix 唤醒但没有写 wake.prefixes，已按被 @ 才必回处理`)
      delete override.wake
    }
    chats[key] = override
  }
  return { chats }
}

/** 会话覆盖的读取与热加载。 */
export class ChatOverrides {
  private cached?: { mtime: number; file: ChatOverridesFile }

  constructor(
    private readonly path: string,
    private readonly logger: Logger,
    private readonly options: ChatOverrideParseOptions = {},
  ) {}

  /** 当前生效的覆盖配置；文件改动后按 mtime 重新读取。 */
  async current(): Promise<ChatOverridesFile> {
    const info = await stat(this.path).catch(() => undefined)
    if (!info) {
      if (!this.cached) this.cached = { mtime: 0, file: defaultChatOverrides() }
      return this.cached.file
    }
    if (this.cached && this.cached.mtime === info.mtimeMs) return this.cached.file
    try {
      const text = await readFile(this.path, "utf8")
      const file = parseChatOverrides(
        JSON.parse(text),
        (message) => {
          this.logger.warn(`会话覆盖 ${this.path}：${message}`)
        },
        this.options,
      )
      this.cached = { mtime: info.mtimeMs, file }
      return file
    } catch (error) {
      // 半写或语法错误时保留上一份可用配置，等下一次写入后再加载。
      this.logger.warn(`会话覆盖 ${this.path} 读取失败，继续沿用上一份配置`, error)
      if (!this.cached) this.cached = { mtime: 0, file: defaultChatOverrides() }
      return this.cached.file
    }
  }

  /** 某个聊天生效的覆盖配置。 */
  async for(target: ChatTarget): Promise<ChatOverride> {
    const file = await this.current()
    return file.chats[targetKey(target)] ?? {}
  }
}
