import type { Plugin } from "@opencode/plugin/gui"
import { archiveBridge, archiveState } from "./bridge"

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
    project({ id, action }) {
      store.update((draft) => {
        const entry = draft.projects.find((item) => item.id === id && !item.deleted && item.archivedAt !== undefined)
        if (!entry) return
        if (action === "delete") entry.deleted = true
        else delete entry.archivedAt
      })
      bridge.changed()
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
