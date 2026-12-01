/**
 * 可用于工具档案的工具名。
 *
 * 清单来自 OpenCode 的工具注册表（内置工具、插件工具与 MCP 工具），
 * 插件只是借 `ctx.tool` 转述；工具的增减要重载插件才会同步。
 */

/** 工具名列表的来源。 */
export interface ToolNameProvider {
  /** 取当前可用的工具名。 */
  list(): Promise<string[]>
}

/** OpenCode 的工具接口：只用 list 一个方法。 */
interface ToolApiLike {
  list(): Promise<ReadonlyArray<{ id?: string }>>
}

/**
 * 把 OpenCode 的工具接口包成面板要的形状。
 *
 * @param api `ctx.tool`。
 */
export function createToolNameProvider(api: ToolApiLike): ToolNameProvider {
  return {
    async list(): Promise<string[]> {
      const tools = await api.list()
      const names = tools.map((tool) => tool.id ?? "").filter((id) => id !== "")
      return [...new Set(names)].sort()
    },
  }
}
