/**
 * 首次启动时生成到 `config/config.json` 的内容。
 *
 * 配置文件是唯一来源：缺文件时先落一份默认配置，主人改掉需要的那几项即可，
 * 不然插件只能拒绝启动。
 */
import { DEFAULT_CONFIG } from "./registry"

/** 新装时写进配置文件的 NapCat 地址：NapCat 默认监听的 WebSocket 端口。 */
export const INITIAL_NAPCAT_URL = "ws://127.0.0.1:3001"

/**
 * 生成初始配置内容。
 *
 * 写的是全部默认项加上必填的 `napcat.url` 占位；
 * 每次调用都返回新对象，调用方改它不会影响注册表里的默认值。
 */
export function initialConfig(): Record<string, unknown> {
  const defaults = structuredClone(DEFAULT_CONFIG) as Record<string, unknown>
  return { ...defaults, napcat: { url: INITIAL_NAPCAT_URL } }
}
