/**
 * 核心服务：角色设定、NapCat 连接、工作目录、限流与策略。
 *
 * 这些部件不依赖会话状态，先装好，后面的会话与日记都建立在它们之上。
 */

import type { ChatTarget } from "../chat"
import type { QQBotConfig } from "../config"
import type { ConfigController } from "../config/live"
import { Cleanup, CleanupOrder } from "../cleanup"
import { NoticeStore } from "../events/store"
import type { BotHome } from "../home"
import { knownSecrets } from "../known-secrets"
import { defaultLogDir, type Logger } from "../logger"
import { OutboundMedia } from "../media-path"
import { QQClient } from "../naplink/client"
import { createHistoryProvider, type HistoryProvider } from "../naplink/history"
import { createMediaStore, type MediaStore } from "../naplink/media"
import type { RenderContext } from "../naplink/render"
import { ChatOverrides, resolveChatOverridesPath } from "../overrides"
import type { PanelRuntime } from "../panel/runtime"
import { SendRateLimiter } from "../rate-limit"
import { seedContent } from "../seed"
import { SensitiveChecker } from "../sensitive"
import { packageDirectory, seedSouls, SoulLibrary } from "../session/soul"
import { resolveToolProfilesPath, roleOf, ToolPolicy, toolPolicyExampleJson } from "../tools/policy"
import { Tracer } from "../trace"
import { UserInjector } from "../user/inject"
import { UserStore } from "../user/store"
import { ChatWorkspaces } from "../workspace"

export interface CoreServicesOptions {
  config: QQBotConfig
  logger: Logger
  home: BotHome
  /** 配置控制器：敏感检查开关是热字段，跟着它改。 */
  controller: ConfigController
  cleanup: Cleanup
  panelRuntime: PanelRuntime
  /** 登记本实例的 NapCat 连接，卸载时断开。 */
  setActiveClient: (client: QQClient) => void
}

/** 核心服务：面板与工具都从这里取依赖。 */
export interface CoreServices {
  souls: SoulLibrary
  client: QQClient
  workspaces: ChatWorkspaces
  users: UserStore
  userInjector: UserInjector
  media: MediaStore
  outbound: OutboundMedia
  /** 渲染上下文：上游 API、媒体存储与昵称缓存都在这里绑定。 */
  renderContext: (target: ChatTarget, selfId?: string) => RenderContext
  history: HistoryProvider
  limiter: SendRateLimiter
  sensitive: SensitiveChecker
  noticeStore: NoticeStore
  policy: ToolPolicy
  overrides: ChatOverrides
  tracer: Tracer | undefined
}

/** 装好核心服务。 */
export async function createCoreServices(options: CoreServicesOptions): Promise<CoreServices> {
  const { config, logger, home, controller, cleanup, panelRuntime } = options

  // 角色设定：先把随包分发的初始文件补进工作目录，之后一直读工作目录里的副本，
  // 升级插件不会覆盖掉用户改过的设定。默认档之外还能按聊天覆盖，改完下一轮即生效。
  const soulOptions = {
    soulPath: config.soulPath,
    soulName: config.soulName,
    home: home.directory,
    moduleDir: packageDirectory(),
    // 允许根之外的目录要显式放开；角色设定的内容会随每一轮发给模型服务商。
    allowedPaths: config.soul.allowedPaths,
    // 已知凭证明文：人格文件里出现就拒绝加载或掩码。
    secrets: knownSecrets(config),
  }
  await seedSouls(soulOptions, logger)
  const souls = new SoulLibrary(soulOptions, logger)
  cleanup.add("停止角色设定热重载", () => souls.dispose(), CleanupOrder.souls)
  await souls.loadDefault()

  // 每个实例一条 NapCat 连接：入站消息各自收到一份，按聊天归属过滤。
  const client = new QQClient(config.napcat, logger)
  options.setActiveClient(client)
  panelRuntime.attach({ client })
  // 每个聊天各自的工作目录：会话与入站媒体都按聊天隔离，出站白名单也按角色收窄。
  const workspaces = new ChatWorkspaces(home.directory, logger, config.media.allowedDirs)
  await workspaces.cleanup()
  // 用户档案（USER.md，用户自己写）与用户画像（模型自己维护）：都按聊天隔离。
  const users = new UserStore(home.directory, logger)
  const userInjector = new UserInjector(users)
  // 机器人共用媒体目录：收藏表情这类不属于任何聊天的文件。
  const media = await createMediaStore(logger, { root: workspaces.sharedMediaDir })
  // 插件自己发的文件（日记等）不经过模型，按工作目录整体放行。
  const outbound = new OutboundMedia({
    workspace: home.directory,
    allowedDirs: [home.directory, ...config.media.allowedDirs],
  })
  const nameCache = new Map<string, { name: string; expires: number }>()
  /** 渲染上下文：上游 API、媒体存储与昵称缓存都在这里一次性绑定。 */
  const renderContext = (target: ChatTarget, selfId?: string) => ({
    api: client.api,
    target,
    logger,
    media: workspaces.mediaFor(target),
    names: nameCache,
    ...(selfId ? { selfId } : {}),
  })
  const history = createHistoryProvider({
    api: client.api,
    logger,
    mediaFor: (target) => workspaces.mediaFor(target),
    names: nameCache,
    timeZone: config.timezone,
    roleOf: (userId) => roleOf(config, userId),
  })
  // 出站限流：模型驱动的发送与插件自己发的消息共用一个限流器。
  const limiter = new SendRateLimiter(config.rateLimit)
  panelRuntime.attach({ limiter })
  // 出站敏感信息拦截：环境变量里的凭证与 NapCat 令牌都当作已知凭证。
  const sensitive = new SensitiveChecker({
    enabled: config.sensitive.enabled,
    knownSecrets: knownSecrets(config),
  })
  // 敏感拦截开关是热字段：改完立即生效。
  const unsubscribeSensitive = controller.onChange((next) => {
    sensitive.setEnabled(next.sensitive.enabled)
  })
  cleanup.add("取消敏感检查订阅", () => unsubscribeSensitive(), CleanupOrder.panel)
  // 通知缓存：通知不自己起一轮，只在下一次该聊天的上下文里附带出现。
  const noticeStore = new NoticeStore()
  // 工具配置：按聊天与角色决定模型能看到、能调用哪些工具。
  // 走默认位置时把随包的示例复制过去，占位目标得自己改成真实的群 / 私聊。
  const profilesPath = resolveToolProfilesPath(config, home.directory)
  if (!config.toolProfilesPath) {
    await seedContent(profilesPath, toolPolicyExampleJson(), logger)
  }
  const policy = new ToolPolicy(profilesPath, logger)
  panelRuntime.attach({ policy })
  // 会话行为覆盖：按聊天决定怎么唤醒、要不要主动说话。
  // 不复制随包示例：覆盖的对象就是准入放行的聊天，
  // 机器人不替用户凭空造一份默认配置，文件没有就不动。
  const overridesPath = resolveChatOverridesPath(config, home.directory)
  const overrides = new ChatOverrides(overridesPath, logger, {
    home: home.directory,
    allowedPaths: config.soul.allowedPaths,
  })
  panelRuntime.attach({ overrides })
  // 调用链追踪：一条入站消息拿一个 trace_id，事后能把这轮串起来。
  // 追踪文件与日志放在一起，容量与保留天数都有上限。
  const tracer = config.trace.enabled
    ? new Tracer({
        dir: config.trace.dir.trim() || config.log.dir.trim() || defaultLogDir(),
        maxSizeMb: config.trace.maxSizeMb,
        retentionDays: config.trace.retentionDays,
        logger,
      })
    : undefined
  await tracer?.prune()
  panelRuntime.attach({ tracer })
  return {
    souls,
    client,
    workspaces,
    users,
    userInjector,
    media,
    outbound,
    renderContext,
    history,
    limiter,
    sensitive,
    noticeStore,
    policy,
    overrides,
    tracer,
  }
}
