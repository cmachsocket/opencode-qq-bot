import type { AccessConfig, DiaryPush, LogLevel } from "../types"

/** 日志级别与日记推送方式的取值集合，供外部复用。 */
export const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"]
export const DIARY_PUSH_MODES: readonly DiaryPush[] = ["owner", "group", "none"]
export const EVENT_CATEGORIES: readonly string[] = ["message", "notice"]

/** 准入配置的默认值。 */
export const DEFAULT_ACCESS: AccessConfig = {
  allow: { groups: [], users: [] },
  deny: { groups: [], users: [] },
  allowAllWhenEmpty: false,
}
