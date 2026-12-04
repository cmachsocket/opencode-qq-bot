/**
 * 表情与日记。
 *
 * 收藏表情、表情标注、日记素材与日记生成都在这里装起来。
 */

import { join, resolve } from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { ChatTarget } from "../chat"
import { Cleanup, CleanupOrder } from "../cleanup"
import type { QQBotConfig } from "../config"
import { DiaryCollector } from "../diary/collector"
import { DiaryScheduler } from "../diary/scheduler"
import { DiaryStore } from "../diary/store"
import { DiarySummarizer } from "../diary/summary"
import { CollectionStore, RecentImages } from "../emoji/collection"
import { FavoriteIndex } from "../emoji/favorite-index"
import { FavoriteStore } from "../emoji/favorites"
import { EmojiLabeler } from "../emoji/label"
import type { BotHome } from "../home"
import type { Logger } from "../logger"
import type { PanelRuntime } from "../panel/runtime"
import type { ChatOwnership } from "./chat-ownership"
import type { CoreServices } from "./services"

export interface DiaryPartOptions {
  ctx: Plugin.Context
  config: QQBotConfig
  logger: Logger
  home: BotHome
  services: CoreServices
  ownership: ChatOwnership
  cleanup: Cleanup
  panelRuntime: PanelRuntime
}

/** 表情与日记这一摊的部件。 */
export interface DiaryParts {
  favorites: FavoriteStore
  favoriteIndex: FavoriteIndex
  collection: CollectionStore
  recentImages: RecentImages
  labeler: EmojiLabeler
  diaryStore: DiaryStore
  diaryCollector: DiaryCollector
  diarySummarizer: DiarySummarizer
  diaryScheduler: DiaryScheduler
}

/** 装好表情与日记。 */
export function createDiaryPart(options: DiaryPartOptions): DiaryParts {
  const { ctx, config, logger, home, ownership, cleanup, panelRuntime } = options
  const { client, workspaces, media, limiter, sensitive, overrides, outbound } = options.services

  // 收藏表情：标签只存在 NapCat 侧，插件不保存副本；编号由插件自己维护。
  const favorites = new FavoriteStore((method, params) => client.callApi(method, params), logger)
  const favoriteIndex = new FavoriteIndex(ctx.storage, logger)
  // 本机收集的表情：QQ 收藏表情写不进 NapCat，收集的动图自己存在媒体目录里。
  const collection = new CollectionStore(ctx.storage, workspaces.sharedMediaDir, logger)
  // 各聊天最近收到的图片：收藏表情时从中挑素材。
  const recentImages = new RecentImages()
  const labeler = new EmojiLabeler({ ctx, config, home, logger, media, favorites })
  cleanup.add("注销表情标注", () => labeler.dispose(), CleanupOrder.labeler)
  // 日记：素材累积在 raw/ 下，成品是按天一个的 Markdown 文件。
  // 日记目录默认落在机器人工作目录里，因此天然在出站媒体白名单内。
  const diaryRoot = config.diary.path.trim()
    ? resolve(home.directory, config.diary.path)
    : join(home.directory, "diary")
  const diaryStore = new DiaryStore({ root: diaryRoot, logger })
  const diaryCollector = new DiaryCollector({
    root: diaryRoot,
    logger,
    maxLineChars: config.diary.maxLineChars,
    maxLinesPerDay: config.diary.maxLinesPerDay,
  })
  const diarySummarizer = new DiarySummarizer({
    ctx,
    config,
    home,
    logger,
    collector: diaryCollector,
    store: diaryStore,
    timeoutMs: config.diary.timeoutMs,
  })
  cleanup.add("注销日记生成", () => diarySummarizer.dispose(), CleanupOrder.labeler)
  const diaryScheduler = new DiaryScheduler({
    config,
    logger,
    client,
    limiter,
    outbound,
    sensitive,
    store: diaryStore,
    collector: diaryCollector,
    summarizer: diarySummarizer,
    overrides,
    // 日记跟着聊天属主走：不归本实例管的聊天不生成也不推送。
    ownsChat: (target: ChatTarget) => ownership.owns(target),
  })
  cleanup.add("停止日记调度", () => diaryScheduler.dispose(), CleanupOrder.events)
  panelRuntime.attach({ diary: diaryScheduler })
  return {
    favorites,
    favoriteIndex,
    collection,
    recentImages,
    labeler,
    diaryStore,
    diaryCollector,
    diarySummarizer,
    diaryScheduler,
  }
}
