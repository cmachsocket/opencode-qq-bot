import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { allowedTargets, isTargetAllowed } from "../access"
import { parseTargetKey, targetKey, type ChatTarget } from "../chat"
import { backupFile, writeTextAtomic } from "../fs/atomic"
import { knownSecrets } from "../known-secrets"
import { isPlainObject } from "../safe-object"
import { maskKnownSecrets } from "../sensitive"
import { userMdPath, USER_MD_NAME } from "../user/store"
import type { DocumentProblem } from "./documents"
import type { PanelRuntime } from "./runtime"

/**
 * 面板里的用户档案（USER.md）。
 *
 * 档案按聊天隔离：每个聊天一份，路径由聊天目标算出。
 * 运行时只读它，写它的只有面板：主人在面板里上传的是自己那份文件，
 * 模型与工具依旧不改它。
 */

/** 档案正文的大小上限：超过就不接受上传。 */
export const MAX_USER_MD_BYTES = 64 * 1024

/** 一个聊天的用户档案在接口里的样子。 */
export interface UserMdView {
  /** 聊天键，例如 `group:100`。 */
  chat: string
  /** 档案路径。 */
  path: string
  /** 档案是否存在。 */
  exists: boolean
  /** 档案大小（字节）。 */
  bytes: number
  /** 这个聊天当前是否放行。 */
  admitted: boolean
  /** 档案正文；命中已知凭证时已掩码。没放行或正文过大时没有这一项。 */
  content?: string
  /** 正文超过上限，列表里没有正文：手写的大档案不整份读进内存。 */
  oversized?: boolean
}

/** 用户档案列表。 */
export interface UserMdListView {
  /** 每个聊天一条。 */
  chats: UserMdView[]
  /** 上传时接受的最大字节数，页面按它提前拦下过大的文件。 */
  maxBytes: number
}

/** 上传档案的结果。 */
export interface UserMdSaveResult {
  /** 写入的聊天键。 */
  chat: string
  /** 写入的路径。 */
  path: string
  /** 写入后的字节数。 */
  bytes: number
  /** 生效时机说明。 */
  note: string
  /** 保存后的档案列表。 */
  chats: UserMdView[]
  /** 上传时接受的最大字节数。 */
  maxBytes: number
}

/** 档案路径：`<home>/chats/<kind>-<id>/USER.md`。 */
function pathOf(runtime: PanelRuntime, target: ChatTarget): string {
  return userMdPath(runtime.home.directory, target)
}

/** 下载用的文件名：`group-100-USER.md`。 */
export function userMdFilename(target: ChatTarget): string {
  return `${target.kind}-${target.id}-${USER_MD_NAME}`
}

/**
 * 读档案原文：下载用。
 *
 * 面板里显示的正文是掩码过的，这里给的是原文——主人下载的是自己写的文件。
 * 文件不在时返回 undefined。
 */
export async function readUserMdText(
  runtime: PanelRuntime,
  target: ChatTarget,
): Promise<string | undefined> {
  return await readFile(pathOf(runtime, target), "utf8").catch(() => undefined)
}

/**
 * 磁盘上已经写了档案的聊天。
 *
 * 扫聊天目录即可：目录名就是 `group-<id>` / `private-<id>`。
 * 这些档案原样留着——聊天还没放行时它不生效，等放行了自然接着用。
 */
async function chatsWithArchive(runtime: PanelRuntime): Promise<ChatTarget[]> {
  const root = join(runtime.home.directory, "chats")
  let entries: string[]
  try {
    entries = await readdir(root)
  } catch {
    return []
  }
  const targets: ChatTarget[] = []
  for (const entry of entries) {
    const match = /^(group|private)-(\d+)$/.exec(entry)
    if (!match) continue
    const target = parseTargetKey(`${match[1]}:${match[2]}`)
    if (!target) continue
    const info = await stat(pathOf(runtime, target)).catch(() => undefined)
    if (!info?.isFile()) continue
    targets.push(target)
  }
  return targets
}

/**
 * 列出各聊天的档案状态。
 *
 * 名单里是当前放行的聊天，另有磁盘上已经写了档案的聊天：
 * 后者可能还没放行，页面标出来，档案本身不动。
 * 正文只给放行的聊天看：没放行的档案只报元信息。
 */
export async function listUserMd(runtime: PanelRuntime): Promise<UserMdListView> {
  const secrets = knownSecrets(runtime.config)
  const targets = new Map<string, ChatTarget>()
  for (const target of allowedTargets(runtime.config.access, runtime.config.ownerQQ)) {
    targets.set(targetKey(target), target)
  }
  for (const target of await chatsWithArchive(runtime)) {
    targets.set(targetKey(target), target)
  }

  const chats: UserMdView[] = []
  for (const key of [...targets.keys()].sort()) {
    const target = targets.get(key)
    if (!target) continue
    const path = pathOf(runtime, target)
    const info = await stat(path).catch(() => undefined)
    const exists = info?.isFile() ?? false
    const view: UserMdView = {
      chat: key,
      path,
      exists,
      bytes: info?.size ?? 0,
      admitted: isTargetAllowed(runtime.config.access, target, runtime.config.ownerQQ),
    }
    if (exists && view.admitted) {
      if ((info?.size ?? 0) > MAX_USER_MD_BYTES) {
        // 手写的大档案不整份读进内存：列表只给元信息。
        view.oversized = true
      } else {
        const text = await readFile(path, "utf8").catch(() => undefined)
        if (text !== undefined) view.content = maskKnownSecrets(text, secrets)
      }
    }
    chats.push(view)
  }
  return { chats, maxBytes: MAX_USER_MD_BYTES }
}

/**
 * 上传一个聊天的档案。
 *
 * 整份覆盖：上传的就是全部内容，写之前把旧内容存成 `.bak`。
 * 档案只给放行的聊天写：还没放行的聊天先在准入名单里放行，再上传。
 */
export async function saveUserMd(
  runtime: PanelRuntime,
  body: unknown,
): Promise<{ problems: DocumentProblem[]; result?: UserMdSaveResult }> {
  const problems: DocumentProblem[] = []
  if (!isPlainObject(body)) {
    return { problems: [{ path: "", message: "请求体必须是一个 JSON 对象" }] }
  }
  const target = typeof body.chat === "string" ? parseTargetKey(body.chat) : undefined
  if (!target) {
    problems.push({ path: "chat", message: "聊天键必须是 group:<群号> 或 private:<账号>" })
  }
  const content = typeof body.content === "string" ? body.content : undefined
  if (content === undefined) {
    problems.push({ path: "content", message: "档案内容必须是字符串" })
  }
  if (!target || content === undefined) return { problems }

  if (content.trim() === "") {
    problems.push({ path: "content", message: "档案内容不能为空" })
  }
  const bytes = Buffer.byteLength(content, "utf8")
  if (bytes > MAX_USER_MD_BYTES) {
    problems.push({
      path: "content",
      message: `档案太大：最多 ${MAX_USER_MD_BYTES / 1024} KiB`,
    })
  }
  if (!isTargetAllowed(runtime.config.access, target, runtime.config.ownerQQ)) {
    problems.push({
      path: "chat",
      message: "这个聊天还没放行：先在准入名单里放行，再上传档案",
    })
  }
  if (problems.length > 0) return { problems }

  const path = pathOf(runtime, target)
  await backupFile(path)
  await writeTextAtomic(path, content)
  const list = await listUserMd(runtime)
  return {
    problems: [],
    result: {
      chat: targetKey(target),
      path,
      bytes,
      note: "已保存档案：新会话开始时会带上它，进行中的会话可以用 qq_read_user_md 读取。",
      chats: list.chats,
      maxBytes: MAX_USER_MD_BYTES,
    },
  }
}
