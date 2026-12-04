import { CONFIG_FIELDS, type ConfigField } from "../fields"
import { clone } from "./values"

/** 字段树：一个节点要么是叶子字段，要么是下一层对象。 */
export interface SchemaNode {
  /** 子节点，键是路径的一段。 */
  children: Map<string, SchemaNode>
  /** 叶子字段；对象节点为 undefined。 */
  field?: ConfigField
}

/** 由注册表长出字段树。 */
function buildTree(): SchemaNode {
  const root: SchemaNode = { children: new Map() }
  for (const field of CONFIG_FIELDS) {
    let node = root
    for (const segment of field.path.split(".")) {
      let child = node.children.get(segment)
      if (!child) {
        child = { children: new Map() }
        node.children.set(segment, child)
      }
      node = child
    }
    node.field = field
  }
  return root
}

export const TREE = buildTree()

/** 取某个路径在对象里的值。 */
export function getConfigValue(target: unknown, path: string): unknown {
  let current: unknown = target
  for (const segment of path.split(".")) {
    if (!current || typeof current !== "object") return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

/** 把值写进对象的指定路径；中间对象必须已经存在。 */
export function setPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split(".")
  let current: Record<string, unknown> = target
  for (const segment of segments.slice(0, -1)) {
    const child = current[segment]
    if (!child || typeof child !== "object") return
    current = child as Record<string, unknown>
  }
  const leaf = segments[segments.length - 1]
  if (leaf === undefined) return
  current[leaf] = value
}

/** 对象节点的默认值：只包含这一层注册表声明过的字段。 */
export function nodeDefaults(node: SchemaNode): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const [key, child] of node.children) {
    if (child.field) {
      if (child.field.default === undefined) continue
      result[key] = clone(child.field.default)
      continue
    }
    result[key] = nodeDefaults(child)
  }
  return result
}
