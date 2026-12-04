/**
 * 面板应用的依赖。
 *
 * 单独放一份：路由文件要拿它，又不能回头依赖 `api.ts`（那是入口）。
 */

import type { PanelAuth } from "./auth"
import type { ConfigController } from "../config/live"
import type { ModelProvider } from "./models"
import type { PanelRuntime } from "./runtime"
import type { ToolNameProvider } from "./tools"

/** 面板应用的依赖。 */
export interface PanelAppOptions {
  /** 令牌与会话管理。 */
  auth: PanelAuth
  /** 配置控制器：读写与热更新都走它。 */
  controller: ConfigController
  /** 运行时句柄。 */
  runtime: PanelRuntime
  /** 可用模型列表。 */
  models: ModelProvider
  /** 可用工具名：工具档案的 allow/deny 从这里选。 */
  tools: ToolNameProvider
  /** 前端构建产物目录；没有就不托管静态资源。 */
  staticDir?: string
  /** 面板触发重启时调用；不传表示当前环境不支持重启。 */
  onRestart?: () => void | Promise<void>
  /** 重启请求先返回响应，再延迟这么久执行（毫秒）。 */
  restartDelayMs?: number
}
