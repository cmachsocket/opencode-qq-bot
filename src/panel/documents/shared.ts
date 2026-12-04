/** 面板文档共用的读写、掩码与加锁工具。 */

import { mkdir, readFile, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { backupFile, DIR_MODE, writeJsonAtomic } from "../../fs/atomic"
import type { Logger } from "../../logger"
import type { ChatOverrideParseOptions } from "../../overrides"
import { maskKnownSecrets } from "../../sensitive"
import { isPlainObject, isSafeKey } from "../../safe-object"
import { acquireStateLock, type StateLock } from "../../state-lock"
import { defaultToolPolicy } from "../../tools/policy"
import type { PanelRuntime } from "../runtime"

export const PROFILE_NAME = /^[^\s\p{C}]{1,64}$/u

export const BUILTIN_PROFILES = Object.keys(defaultToolPolicy().profiles)

export const CHAT_OVERRIDE_KEYS = ["chats"] as const

export const TOOL_POLICY_KEYS = ["defaultProfile", "profiles"] as const

export const LOCK_RETRIES = { retries: 10, factor: 1.5, minTimeout: 20, maxTimeout: 200 }

export function isProfileName(name: string): boolean {
  return isSafeKey(name) && PROFILE_NAME.test(name)
}

export function maskDocument(
  value: unknown,
  secrets: readonly string[],
  base: string,
  paths: string[],
): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const masked = maskKnownSecrets(value, secrets)
    if (masked === value) return { value, changed: false }
    paths.push(base)
    return { value: masked, changed: true }
  }
  if (Array.isArray(value)) {
    let changed = false
    const next = value.map((item) => {
      const masked = maskDocument(item, secrets, base, paths)
      if (masked.changed) changed = true
      return masked.value
    })
    if (changed) {
      paths.push(base)
      return { value: next, changed: true }
    }
    return { value: next, changed: false }
  }
  if (isPlainObject(value)) {
    let changed = false
    const next: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) {
      const path = base ? `${base}.${key}` : key
      const masked = maskDocument(item, secrets, path, paths)
      if (masked.changed) changed = true
      // 用 defineProperty 复制：`__proto__` 这类键走赋值会落到原型上，
      // 键不再是自有属性，序列化时还会被丢掉，面板看到的内容就和磁盘对不上了。
      Object.defineProperty(next, key, {
        value: masked.value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
    return { value: next, changed }
  }
  return { value, changed: false }
}

export function maskView(
  value: unknown,
  secrets: readonly string[],
): { value: unknown; masked: string[] } {
  if (secrets.length === 0) return { value, masked: [] }
  const paths: string[] = []
  const masked = maskDocument(value, secrets, "", paths)
  return { value: masked.value, masked: paths }
}

export async function readJsonFile(path: string): Promise<{ raw: unknown; exists: boolean }> {
  const info = await stat(path).catch(() => undefined)
  if (!info) return { raw: undefined, exists: false }
  try {
    const text = await readFile(path, "utf8")
    return { raw: JSON.parse(text), exists: true }
  } catch {
    // 文件在但读不了或不是合法 JSON：当作空文档处理，保存时会重写它。
    return { raw: undefined, exists: true }
  }
}

export async function writeDocument(path: string, value: unknown): Promise<void> {
  await backupFile(path)
  await writeJsonAtomic(path, value)
}

export type SaveOutcome<T> =
  { status: "saved"; result: T } | { status: "invalid" } | { status: "busy" }

export async function withDocumentLock<T>(
  logger: Logger,
  path: string,
  run: () => Promise<SaveOutcome<T>>,
): Promise<SaveOutcome<T>> {
  const lockPath = join(dirname(path), `.${basename(path)}.lock`)
  let lock: StateLock | undefined
  let busy = false
  try {
    await mkdir(dirname(lockPath), { recursive: true, mode: DIR_MODE })
    lock = await acquireStateLock(lockPath, { retries: LOCK_RETRIES })
    busy = lock === undefined
  } catch (error) {
    logger.warn("获取文档锁失败，按无锁写入处理", error)
    lock = undefined
  }
  // 锁被占用：有人正在改这份文档，这次先不写。
  if (busy) return { status: "busy" }
  if (!lock) return await run()
  try {
    return await run()
  } finally {
    await lock.release()
  }
}

export function soulParseOptions(runtime: PanelRuntime): ChatOverrideParseOptions {
  return {
    home: runtime.home.directory,
    allowedPaths: runtime.config.soul?.allowedPaths ?? [],
  }
}
