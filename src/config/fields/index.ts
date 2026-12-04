/**
 * 配置项注册表：全局配置的唯一事实源。
 *
 * 每个配置项在这里声明一次，别的模块（默认值、zod 校验、配置文件键集合、
 * JSON Schema、面板表单）都由它生成，不再各写一份。
 *
 * 清单按主题拆在同目录的多个文件里，顺序在这里汇总。
 */

import { BASICS_FIELDS } from "./basics"
import { MESSAGING_FIELDS } from "./messaging"
import { OUTPUT_FIELDS } from "./output"
import { RUNTIME_FIELDS } from "./runtime"
import type { ConfigField } from "./core"

export type { ConfigField, ConfigGroup, FieldType } from "./core"
export { CONFIG_GROUPS } from "./core"

/** 全部配置项。 */
export const CONFIG_FIELDS: readonly ConfigField[] = [
  ...BASICS_FIELDS,
  ...MESSAGING_FIELDS,
  ...RUNTIME_FIELDS,
  ...OUTPUT_FIELDS,
]
