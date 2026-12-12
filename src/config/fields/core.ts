/**
 * 配置项注册表：全局配置的唯一事实源。
 *
 * 每个配置项在这里声明一次，别的模块（默认值、zod 校验、配置文件键集合、
 * JSON Schema、面板表单）都由它生成，不再各写一份。
 */

/** 配置项的值类型，决定前端渲染成哪种控件。 */
export type FieldType =
  | "boolean"
  | "number"
  | "text"
  | "secret"
  | "enum"
  | "numberList"
  | "stringList"
  | "clock"
  | "timezone"
  | "modelRef"
  | "path"

/** 单个配置项的元数据。 */
export interface ConfigField {
  /** 配置路径，例如 `rateLimit.maxPerMinute`。 */
  path: string
  /** 所属分组，用于表单导航。 */
  group: string
  /** 值的类型，决定前端渲染成哪种控件。 */
  type: FieldType
  /** 中文标签。 */
  label: string
  /** 补充说明。 */
  description?: string
  /** 默认值；`undefined` 表示可以不配置。 */
  default: unknown
  /** 数值下限。 */
  min?: number
  /** 数值上限。 */
  max?: number
  /** 数值步长；`1` 表示只接受整数。 */
  step?: number
  /** 枚举候选值。 */
  options?: readonly string[]
  /** 是否属于敏感字段：不回显、掩码显示。 */
  secret?: boolean
  /** 是否必填：必填项不能删掉，删了配置就装不起来。 */
  required?: boolean
  /** 保存后是否可以立即生效，不必重启。 */
  hot?: boolean
  /** 下限是否取不到：`min` 变成排他下界。 */
  exclusiveMin?: boolean
}

/** 配置分组：表单左侧导航。 */
export interface ConfigGroup {
  /** 分组 id，与 `ConfigField.group` 对应。 */
  id: string
  /** 分组名称。 */
  label: string
}

/** 分组顺序与名称。 */
export const CONFIG_GROUPS: readonly ConfigGroup[] = [
  { id: "general", label: "基础" },
  { id: "napcat", label: "NapCat 连接" },
  { id: "access", label: "准入" },
  { id: "proactive", label: "主动说话" },
  { id: "wake", label: "唤醒" },
  { id: "collect", label: "消息收集" },
  { id: "reply", label: "回复" },
  { id: "rateLimit", label: "出站限流" },
  { id: "sensitive", label: "敏感拦截" },
  { id: "events", label: "事件订阅" },
  { id: "reminder", label: "补发提醒" },
  { id: "resume", label: "续跑" },
  { id: "history", label: "历史补齐" },
  { id: "keepAlive", label: "保活" },
  { id: "trace", label: "调用链追踪" },
  { id: "log", label: "日志" },
  { id: "media", label: "出站媒体" },
  { id: "diary", label: "日记" },
  { id: "panel", label: "状态面板" },
]
