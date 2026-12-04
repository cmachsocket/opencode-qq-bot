/** 面板文档接口的公共类型。 */

export interface DocumentProblem {
  /** 字段路径，例如 `chats.group:100`。 */
  path: string
  /** 出错原因，直接给用户看。 */
  message: string
}

export interface DocumentView {
  /** 文件的实际位置。 */
  path: string
  /** 文件是否存在。 */
  exists: boolean
  /** 生效值：解析之后的文档。 */
  value: unknown
  /** 文件里的原始内容。 */
  fileValue: unknown
  /** 解析告警：写错的字段只忽略这一项，其余照常生效。 */
  warnings: string[]
  /** 命中已知凭证、被掩码的字段路径。 */
  masked: string[]
}

export interface DocumentSaveResult<T extends DocumentView = DocumentView> {
  /** 保存后的文档视图。 */
  document: T
  /** 这次改动里的告警。 */
  warnings: string[]
  /** 是否需要重启才能生效。 */
  restartRequired: boolean
  /** 生效时机说明。 */
  note: string
}

export interface AdmittedChats {
  /** 配置里明确放行的聊天键。 */
  keys: string[]
  /** 有一整类聊天是「名单为空就全放行」：放行范围无法枚举，不能断言某个聊天没放行。 */
  allowAll: boolean
}

export interface ChatOverridesView extends DocumentView {
  /** 当前准入放行的聊天。 */
  admitted: AdmittedChats
}
