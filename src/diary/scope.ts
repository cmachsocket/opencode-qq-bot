import { type ChatTarget, parseTargetKey } from "../chat"
import type { ChatOverride, ChatOverridesFile } from "../overrides"

/** 列出日记时默认看几篇。 */
export const DIARY_LIST_DAYS = 7

/** 这个聊天是否开着日记：会话覆盖里写了 `diary.enabled: true` 才算开。 */
export function diaryEnabled(override: ChatOverride | undefined): boolean {
  return override?.["diary.enabled"] === true
}

/** 日记范围：会话覆盖里开着日记、且聊天键合法的那些聊天。 */
export function diaryScopeChats(file: ChatOverridesFile): ChatTarget[] {
  const chats: ChatTarget[] = []
  for (const [key, override] of Object.entries(file.chats)) {
    if (!diaryEnabled(override)) continue
    const target = parseTargetKey(key)
    if (target) chats.push(target)
  }
  return chats
}
