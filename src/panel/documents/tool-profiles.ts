/** 工具配置档文件（`config/tool-profiles.json`）的读写。 */

import { knownSecrets } from "../../known-secrets"
import { copyToSafeMap, hasKey, isPlainObject, safeMap } from "../../safe-object"
import { parseToolPolicy, resolveToolProfilesPath } from "../../tools/policy"
import type { PanelRuntime } from "../runtime"
import {
  BUILTIN_PROFILES,
  isProfileName,
  maskView,
  readJsonFile,
  TOOL_POLICY_KEYS,
  withDocumentLock,
  writeDocument,
} from "./shared"
import type { DocumentProblem, DocumentSaveResult, DocumentView } from "./types"

export function toolProfilesPath(runtime: PanelRuntime): string {
  return resolveToolProfilesPath(runtime.config, runtime.home.directory)
}

export async function readToolProfiles(runtime: PanelRuntime): Promise<DocumentView> {
  const path = toolProfilesPath(runtime)
  const { raw, exists } = await readJsonFile(path)
  const warnings: string[] = []
  const value = parseToolPolicy(raw, (message) => warnings.push(message))
  const secrets = knownSecrets(runtime.config)
  const maskedValue = maskView(value, secrets)
  const maskedFile = maskView(raw ?? null, secrets)
  return {
    path,
    exists,
    value: maskedValue.value,
    fileValue: maskedFile.value,
    warnings: [...new Set(warnings)],
    masked: [...new Set([...maskedValue.masked, ...maskedFile.masked])],
  }
}

function applyProfilePatch(
  profilePatch: unknown,
  baseProfiles: Record<string, unknown>,
  problems: DocumentProblem[],
  warnings: string[],
): Set<string> {
  const deletedProfiles = new Set<string>()

  for (const [name, entry] of Object.entries(isPlainObject(profilePatch) ? profilePatch : {})) {
    const field = `profiles.${name}`
    if (!isProfileName(name)) {
      problems.push({
        path: field,
        message: "配置档名字不能为空、不能含空格或控制字符，最长 64 个字符",
      })
      continue
    }
    if (entry === null) {
      if (BUILTIN_PROFILES.includes(name) && !hasKey(baseProfiles, name)) {
        problems.push({ path: field, message: `内置配置档 ${name} 不能删除` })
        continue
      }
      if (!hasKey(baseProfiles, name)) {
        problems.push({ path: field, message: `配置档 ${name} 不存在` })
        continue
      }
      delete baseProfiles[name]
      deletedProfiles.add(name)
      continue
    }
    if (!isPlainObject(entry)) {
      problems.push({ path: field, message: "配置档必须是对象" })
      continue
    }
    const exists = hasKey(baseProfiles, name)
    const current = isPlainObject(baseProfiles[name]) ? { ...baseProfiles[name] } : {}
    const known: Array<[string, unknown]> = []
    for (const [key, value] of Object.entries(entry)) {
      if (key !== "allow" && key !== "deny") {
        warnings.push(`配置档 ${name} 的 ${key} 不是支持的字段，已忽略`)
        continue
      }
      known.push([key, value])
    }
    if (known.length === 0) {
      // 这一档没有能保存的字段：只告警，不动文件。
      warnings.push(`配置档 ${name} 没有可保存的字段，已忽略`)
      continue
    }
    // 档本来就不存在，而这次提交的字段全是「删掉」：这是清空，不是新建。
    if (!exists && known.every(([, value]) => value === null)) {
      problems.push({ path: field, message: `配置档 ${name} 不存在，不能靠清空字段来新建` })
      continue
    }
    for (const [key, value] of known) {
      if (value === null) {
        delete current[key]
        continue
      }
      current[key] = value
    }
    // 用解析器把这一档收拾干净：列表里的非字符串项按解析器的规则丢掉。
    const parsed = parseToolPolicy({ profiles: { [name]: current } }, (message) => {
      warnings.push(message)
    })
    baseProfiles[name] = parsed.profiles[name] ?? { allow: [], deny: [] }
  }
  return deletedProfiles
}

/** 应用工具配置的改动并保存。稀疏改动：只改请求里出现的配置档与聊天映射。 */
export async function saveToolProfiles(
  runtime: PanelRuntime,
  body: unknown,
): Promise<{ problems: DocumentProblem[]; result?: DocumentSaveResult }> {
  const problems: DocumentProblem[] = []
  if (!isPlainObject(body)) {
    return { problems: [{ path: "", message: "请求体必须是一个 JSON 对象" }] }
  }
  const profilePatch = body.profiles
  if (profilePatch !== undefined && !isPlainObject(profilePatch)) {
    problems.push({ path: "profiles", message: "profiles 必须是对象" })
  }
  if (problems.length > 0) return { problems }

  const path = toolProfilesPath(runtime)
  const saved = await withDocumentLock(runtime.logger, path, async () => {
    const { raw } = await readJsonFile(path)
    const source = isPlainObject(raw) ? raw : {}
    const baseProfiles: Record<string, unknown> = isPlainObject(source.profiles)
      ? copyToSafeMap(source.profiles)
      : safeMap()
    let defaultProfile = typeof source.defaultProfile === "string" ? source.defaultProfile : ""
    // 置空表示回到内置默认档：文件里干脆不写这个键，界面也就能显示「跟随默认」。
    let omitDefault = false
    const warnings: string[] = []
    for (const key of Object.keys(body)) {
      if (!(TOOL_POLICY_KEYS as readonly string[]).includes(key)) {
        warnings.push(`未知字段 ${key}，已忽略`)
      }
    }
    const deletedProfiles = applyProfilePatch(profilePatch, baseProfiles, problems, warnings)

    for (const key of Object.keys(isPlainObject(body.chats) ? body.chats : {})) {
      warnings.push(
        `chats 段已迁移到 config/chat-overrides.json 的 chats.<聊天>.profile，已忽略 ${key}`,
      )
    }

    if (body.defaultProfile !== undefined) {
      if (body.defaultProfile === null) {
        // 置空表示回到内置默认档。
        defaultProfile = ""
        omitDefault = true
      } else if (typeof body.defaultProfile !== "string" || !body.defaultProfile.trim()) {
        problems.push({ path: "defaultProfile", message: "默认配置档必须是一个配置档名字" })
      } else {
        defaultProfile = body.defaultProfile.trim()
        omitDefault = false
      }
    }
    if (problems.length > 0) return { status: "invalid" }

    // 引用检查：档名必须存在，否则运行时会落到默认档，页面上写的意图等于白写。
    const effective = parseToolPolicy({ defaultProfile, profiles: baseProfiles }, (message) =>
      warnings.push(message),
    )
    if (defaultProfile && !hasKey(effective.profiles, defaultProfile)) {
      problems.push({
        path: "defaultProfile",
        message: deletedProfiles.has(defaultProfile)
          ? `配置档 ${defaultProfile} 已被删除，但 defaultProfile 还在用它`
          : `defaultProfile 指向不存在的配置档 ${defaultProfile}`,
      })
    }
    if (problems.length > 0) return { status: "invalid" }

    // 文件里的其它顶层键原样保留：面板只管自己那几个字段，不该把别的抹掉。
    const next = copyToSafeMap(source)
    delete next.defaultProfile
    delete next.profiles
    // 旧的 chats 段不再有效：按聊天的配置档写在 config/chat-overrides.json 里。
    if (hasKey(source, "chats")) {
      warnings.push(
        "config/tool-profiles.json 的 chats 段已迁移到 config/chat-overrides.json，已删除",
      )
      delete next.chats
    }
    // 默认档没被指定过就不写进文件：写死了就分不清「用户选的」与「内置的」。
    if (!omitDefault && (defaultProfile || hasKey(source, "defaultProfile"))) {
      next.defaultProfile = defaultProfile || effective.defaultProfile
    }
    next.profiles = baseProfiles
    await writeDocument(path, next)

    const document = await readToolProfiles(runtime)
    const expected = parseToolPolicy(next, () => undefined)
    const live = await runtime.handles.policy?.current()
    const applied = live ? JSON.stringify(live) === JSON.stringify(expected) : false
    const restartRequired = runtime.handles.policy ? !applied : true
    const note = restartRequired
      ? "已保存，但运行时没有热加载这条配置，需要重启机器人才能生效。"
      : "已保存，工具配置会在下一次工具调用前生效，无需重启。"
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
