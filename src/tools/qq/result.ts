import { TOOL_NAMESPACE } from "../names"

/**
 * 工具返回值：content 是给模型看的文本，metadata 带失败标记。
 */
export function text(value: string, metadata?: Record<string, unknown>) {
  // 工具返回 error 文本时状态仍是 completed；把失败标记带给发送守卫。
  const marks = { ...(value.startsWith("error:") ? { failed: true } : {}), ...metadata }
  return { content: value, ...(Object.keys(marks).length > 0 ? { metadata: marks } : {}) }
}

/** 工具返回值的类型。 */
export type ToolResult = ReturnType<typeof text>

/** QQ 工具的统一注册选项：独立工具、不进 Code Mode。 */
export function qqToolOptions() {
  return { namespace: TOOL_NAMESPACE, codemode: false }
}

/**
 * 把模型给的入参归一成字符串列表。
 *
 * 单个字符串按一条处理：模型偶尔不按 schema 传数组。
 * 空串与空白丢掉：它们不构成一条消息。
 */
export function toStringList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : [value]
  return raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/**
 * 把模型给的入参归一成字符串列表，保留原有下标。
 *
 * 用于与 `file` 一一对应的 `name`：空串占位，后面的名字才不会错位。
 */
export function toStringSlots(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : [value]
  return raw.map((item) => (typeof item === "string" ? item.trim() : ""))
}

/** 把模型给的入参归一成整数列表：非整数丢掉。 */
export function toNumberList(value: unknown): number[] {
  const raw = Array.isArray(value) ? value : [value]
  return raw.filter((item): item is number => typeof item === "number" && Number.isInteger(item))
}

/** 消息发送成功的文案：一条按单数说，多条报出条数。 */
export function sentMessageText(count: number): string {
  return count === 1
    ? "你已成功发送消息，可以选择结束对话"
    : `你已成功发送 ${count} 条消息，可以选择结束对话`
}

/** 图片发送成功的文案：一张按单数说，多张报出数量。 */
export function sentImageText(count: number): string {
  return count === 1
    ? "你已成功发送图片，可以选择结束对话"
    : `你已成功发送 ${count} 张图片，可以选择结束对话`
}

/** 语音发送成功的文案：一条按单数说，多条报出数量。 */
export function sentRecordText(count: number): string {
  return count === 1
    ? "你已成功发送语音，可以选择结束对话"
    : `你已成功发送 ${count} 条语音，可以选择结束对话`
}

/** 文件发送成功的文案：一个按单数说，多个报出数量。 */
export function sentFileText(count: number): string {
  return count === 1
    ? "你已成功发送文件，可以选择结束对话"
    : `你已成功发送 ${count} 个文件，可以选择结束对话`
}
