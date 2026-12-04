import { z } from "zod"
import type { ParsedConfig } from "../types"
import { leafSchema } from "./leaf"
import { TREE, nodeDefaults, type SchemaNode } from "./tree"
import type { ConfigWarning } from "./types"

/** 递归生成 zod schema。 */
function nodeSchema(node: SchemaNode, warn: ConfigWarning): z.ZodTypeAny {
  if (node.field) return leafSchema(node.field, warn)
  const shape: Record<string, z.ZodTypeAny> = {}
  for (const [key, child] of node.children) {
    shape[key] = nodeSchema(child, warn)
  }
  return z.object(shape).prefault({}).catch(nodeDefaults(node))
}

/**
 * 用字段注册表生成配置校验 schema。
 *
 * 语义与旧版一致：非法值告警并回退到默认值，不让一个手写错的值让插件起不来。
 */
export function createConfigSchema(warn: ConfigWarning): z.ZodType<ParsedConfig> {
  return nodeSchema(TREE, warn) as unknown as z.ZodType<ParsedConfig>
}
