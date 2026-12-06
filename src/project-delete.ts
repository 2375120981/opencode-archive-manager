import { execFile } from "node:child_process"
import { realpath } from "node:fs/promises"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { promisify } from "node:util"
import type { Plugin } from "@opencode/plugin/gui"

type MainContext = Parameters<Plugin.MainSetup>[0]
const run = promisify(execFile)
const version = "2.4.5"

export async function projectDatabase(ctx: MainContext, signal: AbortSignal) {
  if (ctx.app.version !== version || ctx.cli.version !== version || !ctx.serverEndpoints.get("sidecar")?.sameMachine) {
    throw new Error("永久删除项目仅支持 OpenCode Desktop 2.4.5 自带的本地服务器")
  }
  const [cli, ...args] = ctx.cli.command
  if (!cli) throw new Error("找不到 OpenCode 本地 CLI")
  const { stdout } = await run(cli, [...args, "debug", "paths", "data"], {
    encoding: "utf8",
    timeout: 10_000,
    maxBuffer: 8192,
    windowsHide: true,
    signal,
  })
  const directory = stdout.trim()
  if (!path.isAbsolute(directory) || /[\r\n]/.test(directory)) throw new Error("无法确认 OpenCode 数据库的位置")
  return realpath(path.join(directory, "opencode.db"))
}

export function sameDirectory(left: string, right: string) {
  const normalize = (value: string) => {
    const normalized = path.normalize(value)
    const root = path.parse(normalized).root
    const directory = normalized.length > root.length ? normalized.replace(/[\\/]+$/, "") : normalized
    return process.platform === "win32" ? directory.toLowerCase() : directory
  }
  return normalize(left) === normalize(right)
}

export function deleteProjectRecord(
  database: string,
  target: { id: string; directory: string },
  protectedSessions: ReadonlySet<string>,
) {
  if (!target.id || target.id === "global" || !path.isAbsolute(target.directory) ||
      sameDirectory(target.directory, path.parse(target.directory).root)) {
    throw new Error("不能永久删除共享的默认项目或磁盘根目录")
  }
  const db = new DatabaseSync(database, { enableForeignKeyConstraints: true })
  try {
    db.exec("PRAGMA busy_timeout = 1500")
    db.exec("BEGIN IMMEDIATE")
    try {
      // Databases upgraded from v1 may also have a legacy session table.
      const legacy = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'session'").get()
      const cascade = db.prepare(`
        SELECT 1 FROM pragma_foreign_key_list(?)
        WHERE "table" = 'project' AND "from" = 'project_id' AND "to" = 'id' AND on_delete = 'CASCADE'
      `)
      if (!cascade.get("session_v2") || (legacy && !cascade.get("session"))) {
        throw new Error("OpenCode 的项目数据库结构不兼容")
      }
      const project = db.prepare("SELECT worktree FROM project WHERE id = ?").get(target.id)
      if (typeof project?.worktree !== "string" || !sameDirectory(project.worktree, target.directory)) {
        throw new Error("项目路径已变更或项目已移除，请刷新后重试")
      }
      const sessions = new Set(db.prepare("SELECT id FROM session_v2 WHERE project_id = ?")
        .all(target.id).map((row) => String(row.id)))
      if (legacy) {
        for (const row of db.prepare("SELECT id FROM session WHERE project_id = ?").all(target.id)) {
          sessions.add(String(row.id))
        }
      }
      if ([...sessions].some((id) => protectedSessions.has(id))) throw new Error("请先关闭此项目中的会话标签页，并等待正在运行的聊天结束")
      const result = db.prepare("DELETE FROM project WHERE id = ? AND worktree = ?").run(target.id, project.worktree)
      if (result.changes !== 1) throw new Error("OpenCode 未删除该项目")
      db.exec("COMMIT")
      return sessions
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  } finally {
    db.close()
  }
}
