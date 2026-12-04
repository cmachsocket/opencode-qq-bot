/** 会话覆盖文件（`config/chat-overrides.json`）的读写。 */

import { allowedTargets, isTargetAllowed } from "../../access"
import { parseTargetKey, targetKey } from "../../chat"
import { knownSecrets } from "../../known-secrets"
import {
  CHAT_OVERRIDE_FIELDS,
  parseChatOverrides,
  resolveChatOverridesPath,
  type ChatOverride,
} from "../../overrides"
import { copyToSafeMap, hasKey, isPlainObject, safeMap } from "../../safe-object"
import type { PanelRuntime } from "../runtime"
import {
  CHAT_OVERRIDE_KEYS,
  maskView,
  readJsonFile,
  soulParseOptions,
  withDocumentLock,
  writeDocument,
} from "./shared"
import { parseToolPolicy } from "../../tools/policy"
import { toolProfilesPath } from "./tool-profiles"
import type { AdmittedChats, ChatOverridesView, DocumentProblem, DocumentSaveResult } from "./types"

export function chatOverridesPath(runtime: PanelRuntime): string {
  return resolveChatOverridesPath(runtime.config, runtime.home.directory)
}

export function admittedChats(runtime: PanelRuntime): AdmittedChats {
  const access = runtime.config.access
  const keys = allowedTargets(access, runtime.config.ownerQQ).map(targetKey)
  // 某一类名单为空且打开「名单为空时全放行」时，这一类的放行范围无法枚举。
  const allowAll =
    access.allowAllWhenEmpty &&
    (access.allow.groups.length === 0 || access.allow.users.length === 0)
  return { keys, allowAll }
}

export async function readChatOverrides(runtime: PanelRuntime): Promise<ChatOverridesView> {
  const path = chatOverridesPath(runtime)
  const { raw, exists } = await readJsonFile(path)
  const warnings: string[] = []
  const value = parseChatOverrides(
    raw,
    (message) => warnings.push(message),
    soulParseOptions(runtime),
  )
  const secrets = knownSecrets(runtime.config)
  const maskedValue = maskView(value, secrets)
  const maskedFile = maskView(raw ?? null, secrets)
  return {
    path,
    exists,
    value: maskedValue.value,
    fileValue: maskedFile.value,
    // 告警去重：同一句话出现两次时，页面上不该挂两个一模一样的条目。
    warnings: [...new Set(warnings)],
    masked: [...new Set([...maskedValue.masked, ...maskedFile.masked])],
    admitted: admittedChats(runtime),
  }
}

export async function saveChatOverrides(
  runtime: PanelRuntime,
  body: unknown,
): Promise<{ problems: DocumentProblem[]; result?: DocumentSaveResult<ChatOverridesView> }> {
  const problems: DocumentProblem[] = []
  if (!isPlainObject(body)) {
    return { problems: [{ path: "", message: "请求体必须是一个 JSON 对象" }] }
  }
  const patch = body.chats
  if (patch !== undefined && !isPlainObject(patch)) {
    problems.push({ path: "chats", message: "chats 必须是对象" })
  }
  if (problems.length > 0) return { problems }

  const path = chatOverridesPath(runtime)
  const saved = await withDocumentLock(runtime.logger, path, async () => {
    const { raw } = await readJsonFile(path)
    const source = isPlainObject(raw) ? raw : {}
    // 文件里的其它顶层键原样保留：面板只管自己那几个字段，不该把别的抹掉。
    const base = isPlainObject(source.chats) ? copyToSafeMap(source.chats) : safeMap()
    const chats = isPlainObject(patch) ? patch : {}
    const warnings: string[] = []
    // 配置档名字来自 config/tool-profiles.json：写进去的档位必须真的存在。
    // 直接读文件，不依赖运行时：面板比运行时先监听，不能因为还没接好就拒绝写入。
    const { raw: policyRaw } = await readJsonFile(toolProfilesPath(runtime))
    const profileNames = Object.keys(parseToolPolicy(policyRaw, () => undefined).profiles)
    for (const key of Object.keys(body)) {
      if (!(CHAT_OVERRIDE_KEYS as readonly string[]).includes(key)) {
        warnings.push(`未知字段 ${key}，已忽略`)
      }
    }

    for (const [key, entry] of Object.entries(chats)) {
      const field = `chats.${key}`
      const target = parseTargetKey(key)
      if (!target) {
        problems.push({ path: field, message: "聊天键必须是 group:<群号> 或 private:<账号>" })
        continue
      }
      if (entry === null) {
        if (!hasKey(base, key)) {
          problems.push({ path: field, message: `会话覆盖 ${key} 不存在` })
          continue
        }
        delete base[key]
        continue
      }
      // 覆盖只对已放行的聊天有效：和档案上传一样，没放行的聊天先放行再配。
      // 删掉旧条目不受这条限制：清理不需要放行。
      if (!isTargetAllowed(runtime.config.access, target, runtime.config.ownerQQ)) {
        problems.push({
          path: field,
          message: "这个聊天还没放行：先在准入名单里放行，再配置会话覆盖",
        })
        continue
      }
      if (!isPlainObject(entry)) {
        problems.push({ path: field, message: "会话覆盖必须是对象" })
        continue
      }
      const exists = hasKey(base, key)
      const current = isPlainObject(base[key]) ? { ...base[key] } : {}
      const known = Object.entries(entry).filter(([name]) =>
        (CHAT_OVERRIDE_FIELDS as readonly string[]).includes(name),
      )
      for (const [name] of Object.entries(entry)) {
        if (!(CHAT_OVERRIDE_FIELDS as readonly string[]).includes(name)) {
          warnings.push(`会话覆盖 ${key} 的 ${name} 不是支持的字段，已忽略`)
        }
      }
      if (known.length === 0) {
        // 这一条没有能保存的字段：只告警，不动文件。
        warnings.push(`会话覆盖 ${key} 没有可保存的字段，已忽略`)
        continue
      }
      // 键本来就不存在，而这次提交的字段全是「删掉」：这是清空，不是新建。
      if (!exists && known.every(([, value]) => value === null)) {
        problems.push({ path: field, message: `会话覆盖 ${key} 不存在，不能靠清空字段来新建` })
        continue
      }
      for (const [name, value] of known) {
        if (value === null) {
          delete current[name]
          continue
        }
        current[name] = value
      }
      // 字段被删光了：这一条已经没有内容，等同于删掉它。
      if (CHAT_OVERRIDE_FIELDS.every((name) => current[name] === undefined)) {
        delete base[key]
        continue
      }
      if (current.wake === "prefix") {
        const prefixes = current["wake.prefixes"]
        if (!Array.isArray(prefixes) || prefixes.length === 0) {
          problems.push({
            path: `chats.${key}.wake.prefixes`,
            message: "选择 prefix 唤醒时必须写至少一个前缀",
          })
          continue
        }
      }
      // 用解析器把这一条覆盖收拾干净：写错的字段只丢这一项，其余照常写进去。
      const parsed = parseChatOverrides(
        { chats: { [key]: current } },
        (message) => {
          warnings.push(message)
        },
        soulParseOptions(runtime),
      )
      const normalized: ChatOverride = { ...(parsed.chats[key] ?? {}) }
      // 角色设定路径超出允许目录时解析器会丢掉它：文件里保留用户的原意，
      // 运行时不会加载，告警里说清楚。
      if (typeof current.soulPath === "string" && normalized.soulPath === undefined) {
        normalized.soulPath = current.soulPath
      }
      if (typeof current.soulName === "string" && normalized.soulName === undefined) {
        normalized.soulName = current.soulName
      }
      // 档名必须真的存在：读不到工具配置时一律拒绝写入，而不是放行任意档名。
      if (normalized.profile && !profileNames.includes(normalized.profile)) {
        problems.push({
          path: `${field}.profile`,
          message: `配置档 ${normalized.profile} 不存在`,
        })
        continue
      }
      base[key] = normalized
    }
    if (problems.length > 0) return { status: "invalid" }

    const next = copyToSafeMap(source)
    delete next.chats
    next.chats = base
    await writeDocument(path, next)

    const document = await readChatOverrides(runtime)
    const expected = parseChatOverrides(next, () => undefined, soulParseOptions(runtime))
    const live = await runtime.handles.overrides?.current()
    const applied = live ? JSON.stringify(live.chats) === JSON.stringify(expected.chats) : false
    const restartRequired = runtime.handles.overrides ? !applied : true
    const note = restartRequired
      ? "已保存，但运行时没有热加载这条配置，需要重启机器人才能生效。"
      : "已保存，会话覆盖会在下一条消息到达时生效，无需重启。"
    return {
      status: "saved",
      result: {
        document,
        warnings: [...new Set([...warnings, ...document.warnings])],
        restartRequired,
        note,
      },
    }
  })

  if (saved.status === "busy") {
    return { problems: [{ path: "", message: "文件正被其它请求修改，请稍后重试" }] }
  }
  if (saved.status === "invalid") return { problems }
  return { problems: [], result: saved.result }
}

/**
 * 应用工具配置的改动并保存。
 *
 * 改动是稀疏的：只有请求里出现的配置档与聊天映射才会变。
 */
