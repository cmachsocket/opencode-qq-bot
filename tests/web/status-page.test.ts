/**
 * 状态页的连接卡片：组件用例。
 *
 * 要盯住的是：面板能看出 NapCat 现在处在哪个状态（连上、连接中、退避等待中），
 * 以及退避时下一次重连的时刻。
 */

import { render, screen } from "@testing-library/svelte"
import { describe, expect, it } from "vitest"
import StatusPage from "../../web/src/routes/StatusPage.svelte"
import type { Status } from "../../web/src/lib/types"

/** 造一份状态快照，只把连接部分换掉。 */
function statusWith(connection: Status["connection"]): Status {
  return {
    version: "2.5.0",
    startedAt: 0,
    uptimeMs: 1000,
    runtime: {
      home: "/home/test",
      logDir: "/home/test/logs",
      panel: { enabled: true, host: "127.0.0.1", port: 7391, state: "ready", lockHeld: true },
    },
    connection,
    sessions: [],
    rateLimit: [],
    traces: [],
    diary: { enabled: false, summaryTime: "03:00" },
    policy: { defaultProfile: "chat", profiles: [], chats: {} },
  }
}

describe("状态页的连接卡片", () => {
  it("已连接时显示已连接", () => {
    render(StatusPage, {
      props: { status: statusWith({ connected: true, state: "connected", reconnects: 0 }) },
    })
    expect(screen.getByText("已连接")).toBeTruthy()
  })

  it("退避等待时显示退避等待中与下次重连时刻", () => {
    render(StatusPage, {
      props: {
        status: statusWith({
          connected: false,
          state: "backoff",
          reconnects: 2,
          nextRetryAt: 1_700_000_000_000,
        }),
      },
    })
    expect(screen.getByText("退避等待中")).toBeTruthy()
    expect(screen.getByText("下次重连")).toBeTruthy()
  })

  it("连接中时显示连接中", () => {
    render(StatusPage, {
      props: { status: statusWith({ connected: false, state: "connecting", reconnects: 0 }) },
    })
    expect(screen.getByText("连接中")).toBeTruthy()
  })

  it("没有状态字段时退回按连不连得上来判断", () => {
    render(StatusPage, {
      props: { status: statusWith({ connected: true, reconnects: 0 }) },
    })
    expect(screen.getByText("已连接")).toBeTruthy()
  })
})
