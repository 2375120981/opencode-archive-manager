import type { Plugin } from "@opencode/plugin/gui"
import { archiveBridge, archiveState } from "./bridge"
import { deleteProjectRecord, projectDatabase, sameDirectory } from "./project-delete"

const day = 86_400_000
const request = () => ({ signal: AbortSignal.timeout(10_000) })

export const main: Plugin.MainSetup = (ctx) => {
  const store = ctx.storage.store("archive", {
    schema: archiveState,
    initial: { retentionDays: 30, automatic: [], projects: [] },
  })
  const open = new Map<number, Set<string>>()
  const pending = new Map<string, number>()
  let stopped = false
  let work = Promise.resolve()
  let tick: ReturnType<typeof setTimeout> | undefined

  const enqueue = (run: () => Promise<void>) => {
    const next = work.then(async () => {
      if (!stopped) await run()
    })
    work = next.catch(() => {})
    return next
  }
  const isOpen = (id: string) => [...open.values()].some((ids) => ids.has(id))
  const windowsReady = () => {
    const windows = ctx.windows.list()
    return windows.length > 0 && windows.every((window) => open.has(window.id))
  }
  const forgetSession = (id: string) => {
    if (!store.value.automatic.some((entry) => entry.id === id)) return
    store.update((draft) => { draft.automatic = draft.automatic.filter((entry) => entry.id !== id) })
    bridge.changed()
  }
  const defer = (delay: number) => {
    if (tick) clearTimeout(tick)
    tick = setTimeout(() => {
      tick = undefined
      void enqueue(sweep).catch((error) => ctx.log.write("warn", "Archive sweep failed", { error: String(error) }))
    }, delay)
  }
  const bridge = ctx.provide(archiveBridge, {
    state: () => store.value,
    tabs(ids, caller) {
      const previous = open.get(caller.window)
      const current = new Set(ids)
      open.set(caller.window, current)
      for (const id of current) pending.delete(id)
      for (const id of previous ?? []) {
        if (!isOpen(id)) pending.set(id, Date.now() + 1000)
      }
      if (pending.size && !tick) defer(1100)
    },
    retention(days) {
      if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error("请输入 0 至 3650 天")
      store.update((draft) => { draft.retentionDays = days })
      bridge.changed()
    },
    session({ id, action }) {
      return enqueue(async () => {
        const client = ctx.client
        const session = await client.session.get({ sessionID: id }, request())
        if (session.time.archived == null) throw new Error("会话已取消归档，请刷新列表")
        if (action === "delete") {
          const active = await protectedSessions(client)
          if (isOpen(id) || active.has(id)) throw new Error("请先关闭标签页并等待会话执行结束")
          await client.session.remove({ sessionID: id }, request())
        } else {
          await client.session.update({ sessionID: id, archived: false }, request())
        }
        pending.delete(id)
        forgetSession(id)
      })
    },
    archiveProject(project) {
      store.update((draft) => {
        draft.projects = draft.projects.filter((item) => item.id !== project.id)
        draft.projects.push({ ...project, archivedAt: Date.now(), deleted: false })
      })
      bridge.changed()
    },
    project({ id, action }, caller) {
      return enqueue(async () => {
        const entry = store.value.projects.find((item) => item.id === id && item.archivedAt !== undefined)
        if (!entry) throw new Error("找不到此项目的归档记录")
        if (action === "restore") {
          store.update((draft) => {
            const item = draft.projects.find((project) => project.id === id)!
            delete item.archivedAt
            item.deleted = false
          })
          bridge.changed()
          return
        }

        const signal = AbortSignal.any([ctx.signal, caller.signal, AbortSignal.timeout(15_000)])
        const client = ctx.client
        const [database, projects, info] = await Promise.all([
          projectDatabase(ctx, signal),
          client.project.list({ archived: true }, { signal }),
          client.server.info({ signal }),
        ])
        if (info.version !== ctx.cli.version) throw new Error("本地 OpenCode 服务器版本不匹配")
        const matches = projects.filter((project) => project.id !== "global" && sameDirectory(project.canonical, entry.directory))
        if (matches.length !== 1) throw new Error("无法唯一匹配此目录在 OpenCode 中的项目记录，请刷新后重试")
        if (!windowsReady()) throw new Error("请等所有 OpenCode 窗口加载完成后重试")
        const running = await client.session.active({ signal })
        signal.throwIfAborted()
        if (!windowsReady()) throw new Error("OpenCode 窗口状态已变化，请重试")
        const protectedIDs = new Set(Object.keys(running))
        for (const ids of open.values()) for (const sessionID of ids) protectedIDs.add(sessionID)
        const deleted = new Set(deleteProjectRecord(database, {
          id: matches[0].id, directory: matches[0].canonical,
        }, protectedIDs))
        for (const sessionID of deleted) pending.delete(sessionID)
        store.update((draft) => {
          draft.projects = draft.projects.filter((project) => !sameDirectory(project.directory, entry.directory))
          draft.automatic = draft.automatic.filter((session) => !deleted.has(session.id))
        })
        bridge.changed()
      })
    },
  })

  async function protectedSessions(client: typeof ctx.client) {
    const active = await client.session.active(request())
    const seeds = new Set([...Object.keys(active), ...[...open.values()].flatMap((ids) => [...ids])])
    const protectedIDs = new Set<string>()
    for (const seed of seeds) {
      let id: string | undefined = seed
      while (id && !protectedIDs.has(id)) {
        protectedIDs.add(id)
        try {
          const session = await client.session.get({ sessionID: id }, request())
          id = session.parentID ?? undefined
        } catch (error) {
          if (!missing(error)) throw error
          break
        }
      }
    }
    return protectedIDs
  }

  async function sweep() {
    if (!windowsReady() || stopped) return
    const client = ctx.client
    const now = Date.now()
    const due = [...pending].filter(([, after]) => after <= now)
    const days = store.value.retentionDays
    const expired = days === 0 ? [] : store.value.automatic.filter((entry) => entry.archivedAt + days * day <= now)
    if (!due.length && !expired.length) return
    const active = await protectedSessions(client)
    for (const [id, after] of due) {
      if (stopped) return
      if (isOpen(id) || pending.get(id) !== after || active.has(id)) continue
      try {
        const session = await client.session.get({ sessionID: id }, request())
        if (stopped || isOpen(id) || pending.get(id) !== after) continue
        if (session.time.archived == null && !session.parentID) {
          await client.session.update({ sessionID: id, archived: true }, request())
          const archived = await client.session.get({ sessionID: id }, request())
          const archivedAt = archived.time.archived
          if (archivedAt != null) {
            store.update((draft) => {
              draft.automatic = draft.automatic.filter((entry) => entry.id !== id)
              draft.automatic.push({ id, archivedAt })
            })
            bridge.changed()
          }
        }
        if (pending.get(id) === after) pending.delete(id)
      } catch (error) {
        if (missing(error)) pending.delete(id)
        else ctx.log.write("warn", "Could not archive session", { id, error: String(error) })
      }
    }
    for (const entry of expired) {
      if (stopped) return
      if (isOpen(entry.id) || active.has(entry.id)) continue
      try {
        const session = await client.session.get({ sessionID: entry.id }, request())
        if (session.time.archived !== entry.archivedAt) {
          forgetSession(entry.id)
          continue
        }
        const days = store.value.retentionDays
        if (stopped || !windowsReady() || isOpen(entry.id) || days === 0 || entry.archivedAt + days * day > Date.now()) continue
        await client.session.remove({ sessionID: entry.id }, request())
        forgetSession(entry.id)
      } catch (error) {
        if (missing(error)) forgetSession(entry.id)
        else ctx.log.write("warn", "Could not clean archived session", { id: entry.id, error: String(error) })
      }
    }
  }

  ctx.windows.on("close", (window) => open.delete(window.id))
  const interval = setInterval(() => void enqueue(sweep).catch((error) => {
    ctx.log.write("warn", "Archive sweep failed", { error: String(error) })
  }), 60_000)
  defer(5000)
  return () => {
    stopped = true
    clearTimeout(tick)
    clearInterval(interval)
  }
}

function missing(error: unknown) {
  return typeof error === "object" && error !== null &&
    "_tag" in error && error._tag === "SessionNotFoundError"
}
