/**
 * 由字段注册表生成配置产物：默认值、zod 校验、配置文件键集合与 JSON Schema。
 *
 * 注册表是唯一事实源：新增一个配置项只需要改 `fields/`。
 */

export { DEFAULT_ACCESS, DIARY_PUSH_MODES, EVENT_CATEGORIES, LOG_LEVELS } from "./constants"
export {
  applyHotFields,
  DEFAULT_CONFIG,
  DEFAULT_NAPCAT,
  FILE_KEYS,
  HOT_FIELDS,
  pruneDefaultEntries,
  warnUnknownFileKeys,
} from "./file"
export {
  configJsonSchema,
  createStrictFieldSchema,
  isSecretField,
  requiredFieldProblem,
} from "./json-schema"
export { createConfigSchema } from "./schema"
export { getConfigValue } from "./tree"
export type { ConfigWarning } from "./types"
export { parseModelRef } from "./values"
