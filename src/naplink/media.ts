import { createHash } from "node:crypto"
import { access, mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import type { Logger } from "../logger"
import { type SafeFetcher, safeFetchBytes } from "../safe-fetch"
import { truncateForLog } from "../text"

/**
 * 单张图片按图片附件接收的字节上限。
 *
 * 常见手机照片（12MP–108MP 的 JPEG/HEIC）落在 2–12MB，截图在 0.5–5MB，
 * 20MB 能覆盖这些常规情况；再大的多半是原图或 ProRAW。
 */
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024
/** 单个入站文件按文件附件接收的字节上限。 */
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024
/**
 * 内容接收的总字节上限：下载到这个大小为止。
 *
 * 超过附件上限的内容不算丢失——它按文件落盘，模型可以调用 `qq_download_file` 取回。
 * 只有超过这个上限的内容才彻底拿不到。
 */
export const MAX_RECEIVE_BYTES = 64 * 1024 * 1024
/** 下载远端图片的超时时间。 */
export const IMAGE_FETCH_TIMEOUT_MS = 15_000
/** 临时图片的保留时间。 */
export const MEDIA_TTL_MS = 7 * 24 * 60 * 60 * 1000

export interface PromptFile {
  uri: string
  name: string
  /** 原始字节数，用于图片预算与缓存上限。 */
  bytes?: number
  /** 文件来源；file: 引用会标记为 uri。 */
  source?: { type: "inline" } | { type: "uri"; uri: string }
  /** 附件类型；缺省按图片处理，兼容只带 uri 的旧调用。 */
  kind?: "image" | "file"
  /** 落盘文件的扩展名，不含点。 */
  ext?: string
  /** 落盘文件的内容哈希，用于 `qq_download_file` 定位。 */
  id?: string
}

export interface StoredImage extends PromptFile {
  /** 图片扩展名，不含点。 */
  ext: string
  kind: "image"
}

/** 入站文件的读取结果。 */
export interface DocumentRead {
  /** 原始字节数。 */
  bytes: number
  /** 文本正文；二进制文件为 undefined。 */
  text?: string
  /** 落盘后的附件；文本文件同样落盘，便于按需分页读取。 */
  file: PromptFile
  /** 超过文件附件上限：已按文件落盘，模型按 id 取回，不再作为附件交出。 */
  degraded?: boolean
}

/** 图片接收的结果。 */
export type ImageReceive =
  /** 正常图片：按图片附件交给会话。 */
  | { status: "image"; file: StoredImage }
  /** 超过图片上限：已按文件落盘，模型按 id 取回。 */
  | { status: "file"; file: PromptFile; bytes: number }
  /** 图片拿不到：下载失败或类型无法识别。 */
  | { status: "failed"; reason: string }

/** 按 id 找到的落盘文件。 */
export interface StoredFile {
  path: string
  ext: string
  size: number
}

interface RawBytes {
  bytes: Uint8Array
  /** 响应声明的内容类型，只作参考。 */
  mime?: string
}

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
}

/** 从魔数判断图片类型。 */
export function mimeFromBytes(bytes: Uint8Array): string | undefined {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png"
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg"
  }
  if (bytes.length >= 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return "image/gif"
  }
  if (
    bytes.length >= 12 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp"
  }
  return undefined
}

/** 估算 data URL 里原始图片的字节数。 */
export function inlineImageBytes(uri: string): number {
  const comma = uri.indexOf(",")
  if (comma < 0) return 0
  return Math.floor(((uri.length - comma - 1) * 3) / 4)
}

/** 按 Unicode 码点截断，避免切断代理对；大文本也不会先摊平成数组。 */
function truncateCodePoints(text: string, max: number): string {
  if (max <= 0) return ""
  let kept = ""
  let count = 0
  for (const char of text) {
    if (count >= max) break
    kept += char
    count += 1
  }
  return kept
}

function decodeBase64Bytes(value: string): Uint8Array | undefined {
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(value)) return undefined
  return new Uint8Array(Buffer.from(value, "base64"))
}

/**
 * base64 文本是否已经超过接收上限。
 *
 * 解码前先按长度估算：4 个字符解出 3 字节，多留 4 个字符容忍填充与空白，
 * 避免为一个明显超限的载荷先分配整块内存。
 */
function base64TooLarge(value: string, maxBytes: number): boolean {
  return value.length > Math.ceil((maxBytes * 4) / 3) + 4
}

/**
 * 取一个可以落盘、可以展示的文件名：去掉路径、控制字符与前导点。
 *
 * 文件名会进提示词的占位文本，也会作为附件名交给 OpenCode，
 * 尖括号与引号能伪造结构标签，这里换成全角与单引号。
 */
export function safeDocumentName(value: string): string {
  const base =
    String(value ?? "")
      .split(/[\\/]/u)
      .pop() ?? ""
  const cleaned = base
    .replace(/[\u0000-\u001F\u007F]/gu, "")
    .replace(/^\.+/u, "")
    .trim()
  const neutralized = cleaned
    .replace(/[<>]/gu, (char) => (char === "<" ? "＜" : "＞"))
    .replace(/"/gu, "'")
  return Array.from(neutralized).slice(0, 120).join("") || "文件"
}

/** 从文件名里取扩展名；没有可用扩展名时按内容类型回退。 */
function documentExtension(name: string, mime: string | undefined): string {
  const match = /\.([A-Za-z0-9]{1,10})$/u.exec(name)
  if (match?.[1]) return match[1].toLowerCase()
  return (mime ? MIME_EXTENSIONS[mime] : undefined) ?? "bin"
}

/**
 * 按 UTF-8 解码文本文件，二进制文件返回 `undefined`。
 *
 * NUL 字节是二进制最可靠的信号；UTF-16 文本也会因此按二进制处理。
 * 解码失败（非法 UTF-8）同样按二进制处理。
 */
export function decodeTextDocument(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) return undefined
  if (bytes.includes(0)) return undefined
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
}

interface ParsedDataUrl {
  bytes: Uint8Array
  /** URI 里声明的类型，只作参考。 */
  declared?: string
}

function parseDataUrl(uri: string): ParsedDataUrl | undefined {
  const match = /^data:([^;,]+)?(?:;[^,]*)*;base64,(.*)$/s.exec(uri)
  if (!match) return undefined
  const bytes = decodeBase64Bytes(match[2] ?? "")
  if (!bytes) return undefined
  const declared = match[1]?.trim()
  return declared ? { bytes, declared } : { bytes }
}

/**
 * 受控的图片文件存储。
 *
 * 图片下载后写入临时目录，prompt 里只传 `file:` 引用，
 * 避免 base64 字符串进入插件缓存与会话参数。
 */
export class MediaStore {
  private ready: Promise<void> | undefined

  constructor(
    private readonly root: string,
    private readonly logger: Logger,
    private readonly ttlMs = MEDIA_TTL_MS,
    private readonly fetcher: SafeFetcher = safeFetchBytes,
  ) {}

  private async ensureRoot(): Promise<void> {
    this.ready ??= mkdir(this.root, { recursive: true, mode: 0o700 }).then(() => undefined)
    await this.ready
  }

  /**
   * 接收一张图片。
   *
   * 正常大小的图片按图片附件落盘；超过图片上限时不再直接丢掉，
   * 改按文件落盘并给出文件 id，模型能感知到这次降级。
   */
  async receiveImage(url: string): Promise<ImageReceive> {
    const raw = await this.readRaw(url)
    if (!raw) return { status: "failed", reason: "下载失败" }
    // 声明类型只能当参考：服务器可能把 HTML 标成 image/png，或返回不支持的 svg。
    const mime = mimeFromBytes(raw.bytes)
    if (!mime) {
      this.logger.warn(`图片类型无法识别 url=${truncateForLog(url)} declared=${raw.mime ?? "无"}`)
      return { status: "failed", reason: "类型无法识别" }
    }
    if (raw.mime?.startsWith("image/") === true && raw.mime !== mime) {
      this.logger.warn(`图片类型与声明不一致 declared=${raw.mime} actual=${mime} url=${url}`)
    }
    const ext = MIME_EXTENSIONS[mime] ?? "bin"
    if (raw.bytes.byteLength > MAX_IMAGE_BYTES) {
      const stored = await this.storeBytes(raw.bytes, ext, "file")
      this.logger.warn(
        `图片超过上限，已按文件接收 bytes=${raw.bytes.byteLength} url=${truncateForLog(url)}`,
      )
      const id = stored.id?.slice(0, 8) ?? ""
      return {
        status: "file",
        file: { ...stored, name: `qq-image-${id}.${ext}` },
        bytes: raw.bytes.byteLength,
      }
    }
    const stored = await this.storeBytes(raw.bytes, ext, "image")
    return { status: "image", file: { ...stored, ext, kind: "image" } }
  }

  /**
   * 下载一条入站文件并落盘。
   *
   * 文本文件同样落盘，渲染时能内联就内联，超出额度时留 id 给 `qq_download_file` 定位。
   * 超过文件上限的文件仍然落盘，只是降级成「按 id 取回」。
   */
  async storeDocument(url: string, name: string): Promise<DocumentRead | undefined> {
    const raw = await this.readRaw(url)
    if (!raw) return undefined
    const safe = safeDocumentName(name)
    if (raw.bytes.byteLength > MAX_DOCUMENT_BYTES) {
      const ext = documentExtension(safe, raw.mime)
      const file = await this.storeBytes(raw.bytes, ext, "file", safe)
      this.logger.warn(`文件超过上限，已按文件接收 bytes=${raw.bytes.byteLength}`)
      return { bytes: raw.bytes.byteLength, file, degraded: true }
    }
    const text = decodeTextDocument(raw.bytes)
    const ext = text === undefined ? documentExtension(safe, raw.mime) : "txt"
    const file = await this.storeBytes(raw.bytes, ext, "file", safe)
    return { bytes: raw.bytes.byteLength, file, ...(text === undefined ? {} : { text }) }
  }

  /** 按 id 前缀定位落盘文件；id 只接受内容哈希的十六进制前缀。 */
  async locate(id: string): Promise<StoredFile | undefined> {
    const prefix = id.trim().toLowerCase()
    if (!/^[0-9a-f]{8,64}$/u.test(prefix)) return undefined
    let entries: string[]
    try {
      entries = await readdir(this.root)
    } catch {
      return undefined
    }
    const matches = entries.filter((entry) => entry.startsWith(prefix))
    if (matches.length !== 1) return undefined
    const file = matches[0] as string
    const path = join(this.root, file)
    try {
      const info = await stat(path)
      if (!info.isFile()) return undefined
      return { path, ext: file.slice(file.lastIndexOf(".") + 1), size: info.size }
    } catch {
      return undefined
    }
  }

  /** 下载或解码一份内容；超过接收上限的内容直接放弃。 */
  private async readRaw(url: string): Promise<RawBytes | undefined> {
    if (url.startsWith("base64://")) {
      const value = url.slice("base64://".length)
      if (base64TooLarge(value, MAX_RECEIVE_BYTES)) {
        this.logger.warn(`base64 内容超过接收上限 length=${value.length}`)
        return undefined
      }
      const bytes = decodeBase64Bytes(value)
      if (!bytes) {
        this.logger.warn("base64 内容无效")
        return undefined
      }
      if (bytes.byteLength > MAX_RECEIVE_BYTES) {
        this.logger.warn(`base64 内容超过接收上限 bytes=${bytes.byteLength}`)
        return undefined
      }
      return { bytes }
    }
    if (url.startsWith("data:")) {
      // 解码前先按编码长度预检，别为一个超限载荷先分配整块内存。
      const comma = url.indexOf(",")
      const marker = url.indexOf(";base64,")
      if (
        comma !== -1 &&
        marker !== -1 &&
        marker < comma &&
        base64TooLarge(url.slice(comma + 1), MAX_RECEIVE_BYTES)
      ) {
        this.logger.warn("data URL 内容超过接收上限")
        return undefined
      }
      const parsed = parseDataUrl(url)
      if (!parsed) {
        this.logger.warn("data URL 内容无效")
        return undefined
      }
      if (parsed.bytes.byteLength > MAX_RECEIVE_BYTES) {
        this.logger.warn(`data URL 内容超过接收上限 bytes=${parsed.bytes.byteLength}`)
        return undefined
      }
      return { bytes: parsed.bytes, ...(parsed.declared ? { mime: parsed.declared } : {}) }
    }
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      this.logger.warn(`不支持的地址，跳过下载 url=${truncateForLog(url)}`)
      return undefined
    }

    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return undefined
    }
    const response = await this.fetcher(parsed, {
      maxBytes: MAX_RECEIVE_BYTES,
      timeoutMs: IMAGE_FETCH_TIMEOUT_MS,
      logger: this.logger,
    })
    if (!response) return undefined
    if (response.bytes.byteLength > MAX_RECEIVE_BYTES) {
      this.logger.warn(
        `内容超过接收上限 bytes=${response.bytes.byteLength} url=${truncateForLog(url)}`,
      )
      return undefined
    }
    return { bytes: response.bytes, mime: response.contentType?.split(";")[0]?.trim() }
  }

  private async storeBytes(
    bytes: Uint8Array,
    ext: string,
    kind: "image" | "file",
    name?: string,
  ): Promise<PromptFile> {
    await this.ensureRoot()
    const hash = createHash("sha256").update(bytes).digest("hex")
    const path = join(this.root, `${hash}.${ext}`)
    try {
      await access(path)
    } catch {
      await writeFile(path, bytes, { mode: 0o600 })
    }
    const uri = pathToFileURL(path).href
    return {
      uri,
      name: name ?? `qq-${kind}-${hash.slice(0, 8)}.${ext}`,
      bytes: bytes.byteLength,
      source: { type: "uri", uri },
      ext,
      kind,
      id: hash,
    }
  }

  /** 删除超过 TTL 的临时图片。 */
  async cleanup(now = Date.now()): Promise<number> {
    let removed = 0
    try {
      const entries = await readdir(this.root)
      for (const entry of entries) {
        const path = join(this.root, entry)
        try {
          const info = await stat(path)
          if (!info.isFile() || now - info.mtimeMs <= this.ttlMs) continue
          await unlink(path)
          removed += 1
        } catch {
          // 文件可能已被其它实例删除。
        }
      }
    } catch {
      // 目录不存在时无需清理。
    }
    if (removed > 0) this.logger.debug(`已清理 ${removed} 个过期图片文件`)
    return removed
  }
}

/** 创建媒体存储，并立即清理一次过期文件。 */
export async function createMediaStore(
  logger: Logger,
  options: { root: string; ttlMs?: number; fetcher?: SafeFetcher },
): Promise<MediaStore> {
  const store = new MediaStore(options.root, logger, options.ttlMs, options.fetcher)
  await store.cleanup()
  return store
}

/** 供需要按码点截断的渲染代码复用。 */
export { truncateCodePoints }
