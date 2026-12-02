/**
 * 首次启动时生成到 `config/config.json` 的内容。
 *
 * 配置文件是唯一来源：缺文件时先落一份默认配置，主人改掉需要的那几项即可，
 * 不然插件只能拒绝启动。
 */

/** 新装时写进配置文件的 NapCat 地址：NapCat 默认监听的 WebSocket 端口。 */
export const INITIAL_NAPCAT_URL = "ws://127.0.0.1:3001"

/**
 * 配置文件里始终保留的路径。
 *
 * 这几项是主人上手要填的：留在文件里，配置文件自己就说明了该改哪几处。
 */
export const TEMPLATE_PATHS: readonly string[] = [
  "ownerQQ",
  "napcat.url",
  "access.allow.groups",
  "access.allow.users",
]

/**
 * 生成初始配置内容。
 *
 * 只写主人要填的几项，其余交给注册表里的默认值：
 * 默认值以后调整，已经装好的机器也得跟着变。
 * `ownerQQ` 写 `null` 表示「还没填」，解析时按未配置处理。
 */
export function initialConfig(): Record<string, unknown> {
  return {
    ownerQQ: null,
    napcat: { url: INITIAL_NAPCAT_URL },
    access: { allow: { groups: [], users: [] } },
  }
}
