import { afterAll, describe, expect, it, vi } from "vitest"
import { mkdtemp, rm } from "node:fs/promises"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createMediaStore,
  MAX_DOCUMENT_BYTES,
  MAX_IMAGE_BYTES,
  MAX_RECEIVE_BYTES,
  safeDocumentName,
  type ImageReceive,
  type StoredImage,
} from "../src/naplink/media"
import type { Logger } from "../src/logger"

const logger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])
const root = await mkdtemp(join(tmpdir(), "qq-media-test-"))

afterAll(async () => {
  await rm(root, { recursive: true, force: true })
})

/** 取图片接收结果里的图片文件；不是正常图片就让用例失败。 */
function expectImage(received: ImageReceive): StoredImage {
  if (received.status !== "image") throw new Error(`期望正常图片，实际 ${received.status}`)
  return received.file
}

/** 构造一份带 PNG 魔数的指定长度内容。 */
function pngOf(size: number): Uint8Array {
  const bytes = new Uint8Array(size)
  bytes.set(PNG, 0)
  return bytes
}

describe("MediaStore 出站下载", () => {
  it("拒绝下载指向回环地址的图片", async () => {
    const hits: string[] = []
    const server = http.createServer((request, response) => {
      hits.push(request.url ?? "")
      response.writeHead(200, { "content-type": "image/png" })
      response.end(Buffer.from(PNG))
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    const port = (server.address() as { port: number }).port
    try {
      const store = await createMediaStore(logger, { root, ttlMs: 0 })
      const received = await store.receiveImage(`http://127.0.0.1:${port}/image.png`)
      expect(received.status).toBe("failed")
      expect(hits).toEqual([])
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})

describe("MediaStore.cleanup", () => {
  it("removes files older than the ttl", async () => {
    const store = await createMediaStore(logger, { root, ttlMs: 0 })
    const stored = expectImage(
      await store.receiveImage(`base64://${Buffer.from(PNG).toString("base64")}`),
    )
    expect(stored).toBeDefined()
    const removed = await store.cleanup(Date.now() + 1000)
    expect(removed).toBe(1)
  })
})

describe("MediaStore HTTP 图片", () => {
  it("按魔数判定而不是信任声明类型", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-http-"))
    try {
      const svg = await createMediaStore(logger, {
        root: dir,
        ttlMs: 0,
        fetcher: async () => ({ status: 200, contentType: "image/svg+xml", bytes: PNG }),
      })
      expect(expectImage(await svg.receiveImage("https://example.com/a.svg")).ext).toBe("png")

      const fake = await createMediaStore(logger, {
        root: dir,
        ttlMs: 0,
        fetcher: async () => ({
          status: 200,
          contentType: "image/png",
          bytes: Buffer.from("not an image"),
        }),
      })
      expect((await fake.receiveImage("https://example.com/b.png")).status).toBe("failed")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("MediaStore data URL", () => {
  it("trusts the magic bytes instead of the declared type", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-data-"))
    try {
      const store = await createMediaStore(logger, { root: dir, ttlMs: 0 })
      const payload = Buffer.from(PNG).toString("base64")
      const stored = expectImage(await store.receiveImage(`data:image/svg+xml;base64,${payload}`))
      expect(stored.ext).toBe("png")
      const invalid = await store.receiveImage(
        `data:image/png;base64,${Buffer.from("not an image").toString("base64")}`,
      )
      expect(invalid.status).toBe("failed")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("MediaStore 图片大小上限", () => {
  it("正常大小的图片照常按图片接收", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-size-ok-"))
    try {
      const store = await createMediaStore(logger, { root: dir, ttlMs: 0 })
      const received = await store.receiveImage(
        `base64://${Buffer.from(pngOf(1024 * 1024)).toString("base64")}`,
      )
      const stored = expectImage(received)
      expect(stored.kind).toBe("image")
      expect(stored.bytes).toBe(1024 * 1024)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("刚好等于上限的图片仍然按图片接收", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-size-edge-"))
    try {
      const store = await createMediaStore(logger, { root: dir, ttlMs: 0 })
      const received = await store.receiveImage(
        `base64://${Buffer.from(pngOf(MAX_IMAGE_BYTES)).toString("base64")}`,
      )
      const stored = expectImage(received)
      expect(stored.kind).toBe("image")
      expect(stored.bytes).toBe(MAX_IMAGE_BYTES)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("超过上限的图片改按文件接收，模型能按 id 取回", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-size-big-"))
    try {
      const store = await createMediaStore(logger, { root: dir, ttlMs: 0 })
      const received = await store.receiveImage(
        `base64://${Buffer.from(pngOf(MAX_IMAGE_BYTES + 1)).toString("base64")}`,
      )
      expect(received.status).toBe("file")
      if (received.status !== "file") return
      expect(received.bytes).toBe(MAX_IMAGE_BYTES + 1)
      expect(received.file.kind).toBe("file")
      expect(received.file.id).toMatch(/^[0-9a-f]{64}$/)
      expect(received.file.uri).toMatch(/^file:/)
      // 落盘了才能按 id 找回来。
      const found = await store.locate(received.file.id as string)
      expect(found?.size).toBe(MAX_IMAGE_BYTES + 1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("超大的 base64 在解码前就被拒绝", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-size-b64-"))
    // 只构造编码后的文本：上限预检应该在解码之前就把它挡住。
    const encoded = "A".repeat(Math.ceil((MAX_RECEIVE_BYTES * 4) / 3) + 8)
    const from = vi.spyOn(Buffer, "from")
    try {
      const store = await createMediaStore(logger, { root: dir, ttlMs: 0 })
      expect((await store.receiveImage(`base64://${encoded}`)).status).toBe("failed")
      const decoded = (from.mock.calls as unknown[][]).filter(
        (call) =>
          call[1] === "base64" && typeof call[0] === "string" && call[0].length > MAX_RECEIVE_BYTES,
      )
      expect(decoded).toEqual([])
    } finally {
      from.mockRestore()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("超过接收上限的内容彻底拿不到", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-size-huge-"))
    try {
      const store = await createMediaStore(logger, {
        root: dir,
        ttlMs: 0,
        fetcher: async () => ({
          status: 200,
          contentType: "image/png",
          bytes: pngOf(MAX_RECEIVE_BYTES + 1),
        }),
      })
      expect((await store.receiveImage("https://example.com/huge.png")).status).toBe("failed")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe("MediaStore 入站文件", () => {
  const dataUrl = (bytes: Uint8Array) =>
    `data:application/octet-stream;base64,${Buffer.from(bytes).toString("base64")}`

  it("文本文件同样落盘，正文与文件一起返回", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-doc-text-"))
    try {
      const store = await createMediaStore(logger, { root: dir, ttlMs: 0 })
      const read = await store.storeDocument(dataUrl(Buffer.from("第一行\n第二行")), "说明.txt")
      expect(read?.text).toBe("第一行\n第二行")
      expect(read?.file.kind).toBe("file")
      expect(read?.file.ext).toBe("txt")
      expect(read?.file.id).toMatch(/^[0-9a-f]{64}$/)
      expect(read?.file.uri).toMatch(/^file:/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("二进制文件落盘成 file 附件，保留原文件名与扩展名", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-doc-bin-"))
    try {
      const store = await createMediaStore(logger, { root: dir, ttlMs: 0 })
      const pdf = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00])
      const read = await store.storeDocument(dataUrl(pdf), "报告.pdf")
      expect(read?.text).toBeUndefined()
      expect(read?.file?.kind).toBe("file")
      expect(read?.file?.name).toBe("报告.pdf")
      expect(read?.file?.ext).toBe("pdf")
      expect(read?.file?.uri).toMatch(/^file:/)
      expect(read?.file?.bytes).toBe(pdf.byteLength)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("带 NUL 字节的内容按二进制处理", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-doc-nul-"))
    try {
      const store = await createMediaStore(logger, { root: dir, ttlMs: 0 })
      const read = await store.storeDocument(dataUrl(Buffer.from("abc\u0000def")), "a.txt")
      expect(read?.text).toBeUndefined()
      expect(read?.file?.kind).toBe("file")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("超过文件上限时仍然落盘，模型可按 id 取回", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-doc-big-"))
    try {
      const store = await createMediaStore(logger, {
        root: dir,
        ttlMs: 0,
        fetcher: async () => ({
          status: 200,
          contentType: "application/octet-stream",
          bytes: new Uint8Array(MAX_DOCUMENT_BYTES + 1),
        }),
      })
      const read = await store.storeDocument("https://example.com/big.bin", "big.bin")
      expect(read?.degraded).toBe(true)
      expect(read?.bytes).toBe(MAX_DOCUMENT_BYTES + 1)
      expect(read?.file.id).toMatch(/^[0-9a-f]{64}$/)
      const found = await store.locate(read?.file.id as string)
      expect(found?.size).toBe(MAX_DOCUMENT_BYTES + 1)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("超过接收上限的文件彻底拿不到", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-doc-huge-"))
    try {
      const store = await createMediaStore(logger, {
        root: dir,
        ttlMs: 0,
        fetcher: async () => ({
          status: 200,
          contentType: "application/octet-stream",
          bytes: new Uint8Array(MAX_RECEIVE_BYTES + 1),
        }),
      })
      expect(await store.storeDocument("https://example.com/huge.bin", "huge.bin")).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("落盘名去掉路径、控制字符与前导点", () => {
    expect(safeDocumentName("../../etc/pa\u0000sswd")).toBe("passwd")
    expect(safeDocumentName("C:\\Users\\a\\报告.pdf")).toBe("报告.pdf")
    expect(safeDocumentName("   ")).toBe("文件")
  })

  it("按 id 前缀定位落盘文件", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-doc-locate-"))
    try {
      const store = await createMediaStore(logger, { root: dir, ttlMs: 0 })
      const read = await store.storeDocument(dataUrl(Buffer.from("正文")), "报告.txt")
      const id = read?.file.id as string
      const found = await store.locate(id.slice(0, 16).toUpperCase())
      expect(found).toMatchObject({ ext: "txt", size: 6 })
      expect(found?.path.startsWith(dir)).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("无效或不存在的 id 返回 undefined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "qq-media-doc-miss-"))
    try {
      const store = await createMediaStore(logger, { root: dir, ttlMs: 0 })
      expect(await store.locate("../etc/passwd")).toBeUndefined()
      expect(await store.locate("0123456789abcdef")).toBeUndefined()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
