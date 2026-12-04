/**
 * 面板里的两个独立配置文件：`config/chat-overrides.json` 与 `config/tool-profiles.json`。
 *
 * 两个文件都不是全局配置，粒度与生命周期都不一样，所以各自独立成页。
 * 校验一律复用运行时的解析函数：面板不该自己写一套规则，
 * 否则「面板里能过、机器人不认」的事迟早发生。
 */

export {
  chatOverridesPath,
  admittedChats,
  readChatOverrides,
  saveChatOverrides,
} from "./chat-overrides"
export { toolProfilesPath, readToolProfiles, saveToolProfiles } from "./tool-profiles"
export type {
  AdmittedChats,
  ChatOverridesView,
  DocumentProblem,
  DocumentSaveResult,
  DocumentView,
} from "./types"
