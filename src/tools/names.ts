/**
 * QQ 工具的名字清单。
 *
 * 名单是工具注册的唯一真相：策略表按它判断权限，发送守卫按它判断哪些工具
 * 会真的往聊天里发东西。新增工具忘了登记，`tests/tools.test.ts` 会失败。
 */

import { READ_USER_MD_TOOL, USER_PROFILE_TOOL, USER_PROFILE_WRITE_TOOL } from "../user/names"

/** 工具命名空间，最终工具名为 qq_send_message 等。 */
export const TOOL_NAMESPACE = "qq"

/**
 * 申请回复权限的工具名。
 *
 * 群里默认没有发送权限：模型得先说明为什么要回复，拿到权限才能发送；
 * 权限只在本轮有效。私聊默认开放，不需要申请。
 */
export const QQ_REQUEST_REPLY_TOOL = "qq_request_reply"

/** 一个 QQ 工具的名字与出站标记。 */
export interface QQTool {
  /** 完整工具名，带 `qq_` 前缀。 */
  name: string
  /** 是否会往聊天里发东西：发送守卫与重复发送检测盯的就是这些。 */
  outbound: boolean
}

/** 暴露给模型的全部 QQ 工具。 */
export const QQ_TOOLS: readonly QQTool[] = [
  { name: QQ_REQUEST_REPLY_TOOL, outbound: false },
  { name: "qq_send_message", outbound: true },
  { name: "qq_send_image", outbound: true },
  { name: "qq_send_sticker", outbound: true },
  { name: "qq_send_record", outbound: true },
  { name: "qq_send_forward", outbound: true },
  { name: "qq_send_poke", outbound: true },
  { name: "qq_delete_message", outbound: true },
  { name: "qq_send_file", outbound: true },
  { name: "qq_favorite_list", outbound: false },
  { name: "qq_collect_sticker", outbound: false },
  { name: "qq_get_group_member_info", outbound: false },
  { name: "qq_fetch_ptt_text", outbound: false },
  { name: "qq_download_file", outbound: false },
  { name: "qq_get_login_info", outbound: false },
  { name: "qq_diary_write", outbound: false },
  { name: "qq_diary_read", outbound: false },
  { name: "qq_diary_list", outbound: false },
  { name: READ_USER_MD_TOOL, outbound: false },
  { name: USER_PROFILE_TOOL, outbound: false },
  { name: USER_PROFILE_WRITE_TOOL, outbound: false },
]

/** 全部 QQ 工具名。 */
export const QQ_TOOL_NAMES: readonly string[] = QQ_TOOLS.map((tool) => tool.name)

/** 会往聊天里发东西的工具名。 */
export const QQ_OUTBOUND_TOOL_NAMES: readonly string[] = QQ_TOOLS.filter(
  (tool) => tool.outbound,
).map((tool) => tool.name)

/**
 * 这个工具名是不是出站动作。
 *
 * 钩子里的工具名可能带 `qq_` 前缀也可能不带，两种写法都算。
 */
export function isOutboundTool(name: string): boolean {
  const full = name.startsWith("qq_") ? name : `qq_${name}`
  return QQ_OUTBOUND_TOOL_NAMES.includes(full)
}
