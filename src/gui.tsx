import { Command, Plugin, Slot, Style, type Context } from "@opencode/plugin/gui"
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { Portal } from "solid-js/web"
import { archiveBridge, type ArchiveState } from "./bridge"
import { main } from "./main"
import css from "./archive.css?inline"

type Client = Context["client"]
type Session = Awaited<ReturnType<Client["session"]["get"]>>
type Page = "sessions" | "projects" | "active" | "settings"

const projectName = (path: string) => path.split(/[\\/]+/).filter(Boolean).at(-1) || path
const date = (timestamp: number) => new Date(timestamp).toLocaleString()
const errorText = (error: unknown) => {
  if (typeof error === "object" && error && "message" in error) return String(error.message)
  return String(error)
}

const archiveClient = (ctx: Context) => ctx.main(archiveBridge)

export default Plugin.define({
  main,
  setup(ctx) {
    const archive = archiveClient(ctx)
    ctx.add(Style, css)
    let sent: string | undefined
    let reporting = false
    let snapshot: string[] | undefined
    async function report() {
      if (reporting || !snapshot || ctx.signal.aborted) return
      reporting = true
      try {
        while (snapshot && !ctx.signal.aborted) {
          const ids = snapshot
          const key = JSON.stringify(ids)
          if (key === sent) break
          await archive.tabs(ids, { signal: AbortSignal.any([ctx.signal, AbortSignal.timeout(5000)]) })
          sent = key
        }
      } catch {
        sent = undefined
      } finally {
        reporting = false
      }
    }
    createEffect(() => {
      if (!ctx.layout.ready()) return
      snapshot = ctx.tabs.list().flatMap(({ session }) =>
        session && !session.pending && session.server.builtin ? [session.id] : []).sort()
      void report()
    })
    const retry = setInterval(() => void report(), 5000)
    onCleanup(() => clearInterval(retry))

    const open = (page: Page = "sessions") => ctx.dialogs.open(() => <Archive ctx={ctx} initialPage={page} />)
    ctx.add(Slot, {
      at: "window.bottom",
      render: () => <ArchiveEntry ctx={ctx} open={() => open()} />,
    })
    ctx.add(Command, { id: "open", title: "打开归档", keywords: "archive", run: () => { open() } })
    ctx.add(Command, {
      id: "manage-projects",
      title: "管理项目归档",
      run: () => { open("active") },
    })
    ctx.add(Command, () => ({
      id: "archive-current-project",
      title: "归档当前项目",
      enabled: !!ctx.sessions.current()?.listedProject && !!ctx.sessions.current()?.server.builtin,
      async run() {
        const current = ctx.sessions.current()
        const project = current?.listedProject
        if (!current?.server.builtin || !project) return
        try {
          await archive.archiveProject({
            id: project.worktree,
            directory: project.worktree,
            name: project.name || projectName(project.worktree),
          })
          ctx.toast.show({ title: "已归档项目" })
        } catch (error) {
          ctx.toast.show({ variant: "error", title: errorText(error) })
        }
      },
    }))
  },
})

function ArchiveEntry(props: { ctx: Context; open: () => void }) {
  const mount = document.createElement("div")
  mount.className = "oc-archive-sidebar-entry"
  onMount(() => {
    // Desktop 2.4.5 exposes no sidebar slot. Follow the settings row across sidebar remounts.
    const selector = '#vertical-tabs-sidebar [data-action="vertical-tabs-settings"]'
    const place = () => {
      const settings = document.querySelector(selector)
      if (settings && settings.nextElementSibling !== mount) settings.after(mount)
      else if (!settings) mount.remove()
    }
    const observer = new MutationObserver(place)
    observer.observe(document.body, { childList: true, subtree: true })
    place()
    onCleanup(() => {
      observer.disconnect()
      mount.remove()
    })
  })
  return (
    <Portal mount={mount}>
      <props.ctx.ui.Button class="oc-archive-sidebar-button" icon="archive" variant="ghost-muted" onClick={props.open}>
        归档
      </props.ctx.ui.Button>
    </Portal>
  )
}

function Archive(props: { ctx: Context; initialPage: Page }) {
  const { ctx } = props
  const ui = ctx.ui
  const archive = archiveClient(ctx)
  const [page, setPage] = createSignal(props.initialPage)
  const [query, setQuery] = createSignal("")
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [days, setDays] = createSignal<string>()
  const [sessions, { refetch: reloadSessions }] = createResource(
    () => page() === "sessions",
    async () => {
      try {
        const client = ctx.client
        const rows = new Map<string, Session>()
        let cursor: string | undefined
        do {
          const batch = await client.session.list({ archived: true, limit: 100, cursor }, { signal: ctx.signal })
          batch.data.forEach((row) => rows.set(row.id, row))
          cursor = batch.cursor.next ?? undefined
        } while (cursor)
        return {
          rows: [...rows.values()].sort((a, b) => (b.time.archived ?? 0) - (a.time.archived ?? 0)),
          error: "",
        }
      } catch (cause) {
        return { rows: [], error: errorText(cause) }
      }
    },
  )
  const [projects, { refetch: reloadProjects }] = createResource(
    () => page() === "active",
    async () => {
      try {
        const rows = await ctx.client.project.list({}, { signal: ctx.signal })
        return { rows: rows.filter((row) => row.id !== "global" && !row.time.archived), error: "" }
      } catch (cause) {
        return { rows: [], error: errorText(cause) }
      }
    },
  )
  const current = () => {
    const session = ctx.sessions.current()
    if (!session?.server.builtin || !session.listedProject) return undefined
    return {
      directory: session.listedProject.worktree,
      name: session.listedProject.name,
    }
  }
  const active = createMemo(() => {
    const rows = new Map(projects()?.rows.map((row) => [row.canonical, {
      directory: row.canonical, name: row.name || projectName(row.canonical),
    }]))
    const project = current()
    if (project) rows.set(project.directory, { ...project, name: project.name || projectName(project.directory) })
    for (const row of archive.state()?.projects ?? []) {
      if (row.deleted || row.archivedAt !== undefined) rows.delete(row.directory)
      else if (!rows.has(row.directory)) rows.set(row.directory, row)
    }
    return [...rows.values()]
  })
  const matches = (...values: (string | undefined)[]) =>
    values.some((value) => value?.toLocaleLowerCase().includes(query().trim().toLocaleLowerCase()))
  const move = (next: Page) => {
    setPage(next)
    setError("")
    setQuery("")
  }
  async function run(action: () => Promise<unknown>) {
    if (busy()) return
    setBusy(true)
    setError("")
    try {
      await action()
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }
  const alterSession = (row: Session, action: "restore" | "delete") => run(async () => {
    if (action === "delete" && !await ctx.dialogs.confirm({
      title: "永久删除会话？",
      description: `将删除「${row.title || row.id}」的聊天记录及其子会话。`,
      confirm: "删除",
      cancel: "取消",
      danger: true,
    })) return
    await archive.session({ id: row.id, action })
    await reloadSessions()
  })
  const alterProject = (row: ArchiveState["projects"][number], action: "restore" | "delete") => run(async () => {
    if (action === "delete" && !await ctx.dialogs.confirm({
      title: "永久删除项目及所有聊天？",
      description: `「${row.name}」(${row.directory}) 在 OpenCode 中的项目记录、所有聊天及子会话都会被永久删除。磁盘上的目录和文件会保留。`,
      confirm: "永久删除",
      cancel: "取消",
      danger: true,
    })) return
    await archive.project({ id: row.id, action })
    if (action === "delete") {
      ctx.toast.show({ title: "已永久删除项目及聊天", description: "如原生项目列表仍显示旧记录，重启 OpenCode 后再查看。" })
    }
  })
  const retention = () => days() ?? String(archive.state()?.retentionDays ?? 0)
  const save = () => run(async () => {
    const value = Number(retention())
    if (!retention().trim() || !Number.isInteger(value) || value < 0 || value > 3650)
      throw new Error("请输入 0 至 3650 天")
    if (value > 0 && value !== archive.state()?.retentionDays && !await ctx.dialogs.confirm({
      title: "启用会话自动清理？",
      description: `由插件自动归档的会话保留 ${value} 天。已超过期限的会话将在插件运行时永久删除。`,
      confirm: "保存",
      cancel: "取消",
      danger: true,
    })) return
    await archive.retention(value)
    setDays(undefined)
    ctx.toast.show({ title: "已保存保留期限" })
  })

  return (
    <ui.Dialog title="归档" size="large">
      <div class="oc-archive">
        <nav class="oc-archive-toolbar" aria-label="归档视图">
          <For each={[
            ["sessions", "已归档会话"], ["projects", "已归档项目"], ["active", "可归档项目"], ["settings", "保留设置"],
          ] as const}>
            {([id, label]) => <ui.Button size="small" disabled={busy()}
              variant={page() === id ? "contrast" : "ghost-muted"} onClick={() => move(id)}>{label}</ui.Button>}
          </For>
        </nav>
        <Show when={error()}>{(message) => <p role="alert">{message()}</p>}</Show>
        <Show when={page() !== "settings"}>
          <div class="oc-archive-toolbar">
            <ui.TextInput class="oc-archive-search" type="search" label="搜索" placeholder="搜索名称或目录"
              value={query()} onInput={setQuery} />
            <Show when={page() !== "projects"}>
              <ui.Button disabled={busy()} onClick={() => void (page() === "sessions" ? reloadSessions() : reloadProjects())}>
                刷新
              </ui.Button>
            </Show>
          </div>
        </Show>

        <Show when={page() === "sessions"}>
          <Show when={!sessions.loading} fallback={<p role="status">正在读取会话…</p>}>
            <Show when={sessions()?.error}>{(message) => <p role="alert">{message()}</p>}</Show>
            <For each={sessions()?.rows.filter((row) => matches(row.title, row.location.directory, row.id))}
              fallback={<Show when={!sessions()?.error}><p>没有匹配的归档会话。</p></Show>}>
              {(row) => <div class="oc-archive-row">
                <div class="oc-archive-detail">
                  <strong>{row.title || row.id}</strong>
                  <span>{row.location.directory}</span>
                  <Show when={row.time.archived != null}><span>归档于 {date(row.time.archived!)}</span></Show>
                </div>
                <ui.Button size="small" disabled={busy()} onClick={() => void alterSession(row, "restore")}>取消归档</ui.Button>
                <ui.Button size="small" variant="danger" disabled={busy()} onClick={() => void alterSession(row, "delete")}>删除</ui.Button>
              </div>}
            </For>
          </Show>
        </Show>

        <Show when={page() === "projects"}>
          <Show when={archive.state()} fallback={<p role="status">正在读取项目…</p>}>
            {(state) => <For each={state().projects.filter((row) => row.archivedAt !== undefined && matches(row.name, row.directory))
              .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))} fallback={<p>没有匹配的归档项目。</p>}>
              {(row) => <div class="oc-archive-row">
                <div class="oc-archive-detail">
                  <strong>{row.name}</strong><span>{row.directory}</span><span>归档于 {date(row.archivedAt!)}</span>
                  <Show when={row.deleted}><span>旧版仅从插件列表移除，尚未永久删除</span></Show>
                </div>
                <ui.Button size="small" disabled={busy()} onClick={() => void alterProject(row, "restore")}>取消归档</ui.Button>
                <ui.Button size="small" variant="danger" disabled={busy()} onClick={() => void alterProject(row, "delete")}>永久删除</ui.Button>
              </div>}
            </For>}
          </Show>
        </Show>

        <Show when={page() === "active"}>
          <p>在插件内归档项目。侧栏可通过项目菜单的「关闭」收起项目。</p>
          <Show when={projects()?.error}>{(message) => <p role="alert">{message()}</p>}</Show>
          <Show when={!projects.loading && archive.state()} fallback={<p role="status">正在读取项目…</p>}>
            <For each={active().filter((row) => matches(row.name, row.directory))}
              fallback={<Show when={!projects()?.error}><p>没有匹配的项目。</p></Show>}>
              {(row) => <div class="oc-archive-row">
                <div class="oc-archive-detail"><strong>{row.name}</strong><span>{row.directory}</span></div>
                <ui.Button size="small" disabled={busy()} onClick={() => void run(() =>
                  archive.archiveProject({ ...row, id: row.directory }))}>归档</ui.Button>
              </div>}
            </For>
          </Show>
        </Show>

        <Show when={page() === "settings"}>
          <Show when={archive.state()} fallback={<p role="status">正在读取设置…</p>}>
            <p>会话标签页关闭后自动归档。保留期限仅适用于插件自动归档的会话。</p>
            <form class="oc-archive-toolbar" onSubmit={(event) => { event.preventDefault(); void save() }}>
              <label>保留天数 <input type="number" min="0" max="3650" step="1" required disabled={busy()}
                value={retention()} onInput={(event) => setDays(event.currentTarget.value)} /></label>
              <ui.Button disabled={busy()} variant="contrast" onClick={() => void save()}>保存</ui.Button>
            </form>
            <p>填 0 永久保留。开启后，过期会话会在 OpenCode Desktop 运行时永久删除。</p>
          </Show>
        </Show>
      </div>
    </ui.Dialog>
  )
}
