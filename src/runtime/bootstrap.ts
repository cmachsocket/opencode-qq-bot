/**
 * 启动引导：读配置、起正式日志器。
 *
 * 配置还没解析出来时先用只写控制台的日志器兜底，解析完再换成正式日志器。
 * 正式日志器就绪之前的告警先攒着，就绪之后补写一遍。
 */

import type { Plugin } from "@opencode/plugin"
import type { QQBotConfig } from "../config"
import { ConfigController } from "../config/live"
import { ConfigStore, defaultConfigPath } from "../config/store"
import { resolveHome, type BotHome } from "../home"
import { closeLogger, createLogger, type Logger } from "../logger"
import { knownSecrets } from "../known-secrets"
import { pluginVersion } from "../version"

/** 启动引导的结果。 */
export interface Bootstrap {
  config: QQBotConfig
  /** 配置控制器：负责热加载与订阅变更。 */
  controller: ConfigController
  logger: Logger
  home: BotHome
  version: string
}

/**
 * 从插件选项里取 agent。
 *
 * `opencode.json` 里只有 agent 一项会被读：agent 是 OpenCode 侧的路由语义，
 * 其余插件选项一律忽略，不生效也不告警。
 */
function agentFromOptions(options: unknown): string | undefined {
  if (!options || typeof options !== "object" || Array.isArray(options)) return undefined
  const agent = (options as Record<string, unknown>).agent
  if (typeof agent !== "string") return undefined
  const trimmed = agent.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/**
 * 读配置并把日志器换成正式的那个。
 *
 * @param ctx 插件上下文。
 * @returns 引导结果；配置读不出来时返回 undefined。
 */
export async function bootstrapRuntime(ctx: Plugin.Context): Promise<Bootstrap | undefined> {
  // 配置还没解析出来，先用一个只写控制台的日志器兜底，解析完再换成正式日志器。
  const bootstrap = createLogger("[qq-bot]", { file: false })
  const version = pluginVersion()
  const warnings: string[] = []
  // 配置告警的出口：正式日志器就绪前先攒着，就绪之后直接写日志。
  const sink: { warn: (message: string) => void } = {
    warn: (message) => {
      warnings.push(message)
    },
  }
  // 工作目录固定：配置文件就在工作目录里，位置固定才不会自举。
  const home = await resolveHome(bootstrap)
  const store = new ConfigStore(defaultConfigPath(home.directory))
  const agent = agentFromOptions(ctx.options)
  const controller = new ConfigController({
    store,
    ...(agent ? { agent } : {}),
    warn: (message) => sink.warn(message),
  })

  let config: QQBotConfig
  try {
    config = await controller.load()
  } catch (error) {
    bootstrap.info(`opencode-qq-bot v${version}`)
    bootstrap.error(error instanceof Error ? error.message : String(error))
    await closeLogger(bootstrap)
    return undefined
  }

  const logger = createLogger("[qq-bot]", {
    level: config.log.level,
    dir: config.log.dir,
    maxSize: config.log.maxSize,
    maxFiles: config.log.maxFiles,
    knownSecrets: knownSecrets(config),
  })
  logger.info(`opencode-qq-bot v${version}`)
  sink.warn = (message) => logger.warn(message)
  for (const warning of warnings) logger.warn(warning)
  // 正式日志器已经接管，兜底日志器只写控制台，用完就关掉。
  await closeLogger(bootstrap)

  return { config, controller, logger, home, version }
}
