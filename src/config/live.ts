import { randomBytes } from "node:crypto"
import { applyHotFields, resolveConfig, type ConfigWarning, type QQBotConfig } from "../config"
import { CONFIG_FIELDS } from "../config/fields"
import { pruneDefaultEntries, requiredFieldProblem } from "../config/registry"
import { initialConfig, TEMPLATE_PATHS } from "./initial"
import type { Logger } from "../logger"
import { ConfigMissingError, type ConfigPatch, type ConfigStore } from "./store"

/**
 * 生效中的配置：文件内容、内存配置与热更新都归它管。
 *
 * 配置的唯一来源是 `config/config.json`：外部改了文件会被监听到并热更新，
 * 面板保存也走同一条路径，落盘的就是权威值。
 */

/** 配置变化的回调。 */
export type ConfigListener = (config: QQBotConfig, raw: Record<string, unknown>) => void

/** 配置控制器的依赖。 */
export interface ConfigControllerOptions {
  /** 配置文件读写器。 */
  store: ConfigStore
  /** `opencode.json` 里的 agent。 */
  agent?: string
  /** 告警回调。 */
  warn?: ConfigWarning
  /** 日志器；没有单独的告警回调时把告警写进日志。 */
  logger?: Logger
}

/** 保存后的结果。 */
export interface ConfigUpdateResult {
  /** 更新后的生效配置。 */
  config: QQBotConfig
  /** 这次改动里需要重启才能生效的字段路径。 */
  restartRequired: string[]
}

export class ConfigController {
  /** 配置文件里的原始内容。 */
  private raw: Record<string, unknown> = {}
  /** 生效中的配置对象：热更新只改它的叶子值，对象身份保持不变。 */
  private config: QQBotConfig | undefined
  private readonly listeners = new Set<ConfigListener>()
  private stopWatching: (() => void) | undefined

  constructor(private readonly options: ConfigControllerOptions) {}

  /** 输出一条配置告警：优先用注入的回调，否则写日志。 */
  private warn(message: string): void {
    if (this.options.warn) {
      this.options.warn(message)
      return
    }
    this.options.logger?.warn(message)
  }

  /** 生效中的配置；尚未加载时是 undefined。 */
  get current(): QQBotConfig | undefined {
    return this.config
  }

  /** 配置文件里的原始内容。 */
  get file(): Record<string, unknown> {
    return this.raw
  }

  /**
   * 读取配置文件并解析成生效配置。
   *
   * 文件不存在时先生成一份默认配置落盘，主人改掉需要的那几项即可。
   *
   * @throws 配置文件内容非法时抛出：配置来源只有一个，写坏了不能静默按默认值跑。
   */
  async load(): Promise<QQBotConfig> {
    this.raw = await this.readOrCreate()
    this.raw = await this.pruneDefaults(this.raw)
    this.config = this.resolve(this.raw)
    await this.ensureSecrets()
    return this.config
  }

  /**
   * 把配置文件里与默认值相同的项删掉并落盘。
   *
   * 配置文件只留主人改过的值：默认值以后调整，已经装好的机器也跟着变。
   * 写不进去只告警：这一份配置照常用，只是默认值暂时传不过来。
   */
  private async pruneDefaults(raw: Record<string, unknown>): Promise<Record<string, unknown>> {
    const pruned = pruneDefaultEntries(raw, TEMPLATE_PATHS)
    if (JSON.stringify(pruned) === JSON.stringify(raw)) return raw
    try {
      await this.options.store.write(pruned)
    } catch (error) {
      this.warn(
        `配置文件精简失败，继续沿用原文件：${error instanceof Error ? error.message : String(error)}`,
      )
      return raw
    }
    return pruned
  }

  /**
   * 读配置文件；文件不存在时先生成一份默认配置。
   *
   * 缺文件不该让插件起不来：生成一份落盘，主人改完接着用。
   */
  private async readOrCreate(): Promise<Record<string, unknown>> {
    try {
      return await this.options.store.read()
    } catch (error) {
      if (!(error instanceof ConfigMissingError)) throw error
      const raw = initialConfig()
      await this.options.store.write(raw)
      this.warn(
        `配置文件不存在，已生成默认配置：${this.options.store.path}（请填写 ownerQQ 与 access.allow）`,
      )
      return raw
    }
  }

  /**
   * 补齐缺失的随机凭据。
   *
   * 面板开着却没有令牌时生成一个并写回配置文件：令牌要留在文件里，
   * 重启后不变，面板也才有得登录。写不进去只告警，不影响机器人本身。
   *
   * 令牌被吊销时不再补：吊销的语义就是「这个令牌永远不能用」，
   * 补一个新的只会让人以为已经吊销成功。
   */
  private async ensureSecrets(): Promise<void> {
    const live = this.config
    if (!live?.panel.enabled) return
    if (live.panel.tokenRevoked) {
      // 文件里的旧令牌一并删掉：留着就还有被捡回来的机会。
      if (!live.panel.token) return
      try {
        await this.applyPatch({ "panel.token": null })
        this.warn("面板访问令牌已吊销，面板不再对外服务")
      } catch (error) {
        this.warn(`面板访问令牌吊销失败：${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    if (live.panel.token) {
      if (live.panel.token.length < 16) this.warn("面板访问令牌太短，建议至少 16 个字符")
      return
    }
    const token = randomBytes(32).toString("hex")
    try {
      await this.applyPatch({ "panel.token": token })
      this.warn("面板访问令牌已生成，请查看 config/config.json 里的 panel.token")
    } catch (error) {
      this.warn(`面板访问令牌生成失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * 规整补丁：令牌与吊销状态保持一致。
   *
   * 写入新令牌就是恢复使用：顺带把吊销标记清掉，
   * 否则会留下「令牌有了但面板还是关着」这种看不懂的状态。
   * 清空令牌不当作吊销：吊销由 `panel.tokenRevoked` 单独表达，
   * 这样「重置令牌」和「吊销面板」是两件事。
   */
  private normalizePatch(patch: ConfigPatch): ConfigPatch {
    if (!("panel.token" in patch)) return patch
    const value = patch["panel.token"]
    if (typeof value !== "string" || !value.trim()) return patch
    return { ...patch, "panel.tokenRevoked": false }
  }

  /** 解析文件内容；非法值告警并回退默认值。 */
  private resolve(raw: Record<string, unknown>): QQBotConfig {
    return resolveConfig(raw, this.options.agent, (message) => this.warn(message))
  }

  /**
   * 应用稀疏补丁并落盘。
   *
   * 只改动补丁里出现的路径；值为 `null` 表示删掉这个键，回到默认值。
   * 落盘的是权威值，下次启动仍然生效。
   *
   * @throws 补丁要删掉必填项，或改完之后配置解析不出来时抛出；此时文件保持原样。
   */
  async applyPatch(patch: ConfigPatch): Promise<ConfigUpdateResult> {
    const live = this.config
    if (!live) throw new Error("配置尚未加载")
    const normalized = this.normalizePatch(patch)
    for (const [path, value] of Object.entries(normalized)) {
      const problem = requiredFieldProblem(path, value)
      if (problem) throw new Error(problem)
    }
    const raw = await this.options.store.patch(normalized)
    // 先解析再落盘：配置装不起来时不能把文件改坏，旧配置继续用着。
    const next = this.resolve(raw)
    await this.options.store.write(raw)
    this.raw = raw
    applyHotFields(live, next)
    this.config = live
    this.notify()
    // 面板刚被打开时补一个令牌：补完会再通知一次，订阅者这时看到的配置是完整的。
    await this.ensureSecrets()
    return {
      config: live,
      restartRequired: Object.keys(normalized).filter((path) => !isHotField(path)),
    }
  }

  /**
   * 监听配置文件的外部改动。
   *
   * 改动合法就热更新并通知；不合法只告警，继续用上一份配置。
   */
  async startWatching(): Promise<void> {
    if (this.stopWatching) return
    this.stopWatching = await this.options.store.watch((raw) => {
      if (JSON.stringify(raw) === JSON.stringify(this.raw)) return
      const live = this.config
      if (!live) return
      let next: QQBotConfig
      try {
        next = this.resolve(raw)
      } catch (error) {
        this.warn(
          `配置文件改动后无法解析，继续沿用上一份配置：${error instanceof Error ? error.message : String(error)}`,
        )
        return
      }
      this.raw = raw
      applyHotFields(live, next)
      this.config = live
      this.notify()
      // 面板刚被打开时补一个令牌：补完会再通知一次，订阅者这时看到的配置是完整的。
      void this.ensureSecrets()
    })
  }

  /** 停止监听。 */
  stop(): void {
    this.stopWatching?.()
    this.stopWatching = undefined
  }

  /** 订阅配置变化。 */
  onChange(listener: ConfigListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** 通知订阅者。 */
  private notify(): void {
    const live = this.config
    if (!live) return
    for (const listener of this.listeners) listener(live, this.raw)
  }
}

/** 字段是不是热更新：热字段保存后立即生效，不必重启。 */
export function isHotField(path: string): boolean {
  return CONFIG_FIELDS.find((field) => field.path === path)?.hot === true
}
