import { Ipc } from "@opencode/plugin/gui"
import { Schema } from "effect"

const project = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  directory: Schema.String,
})

export const archiveState = Schema.Struct({
  retentionDays: Schema.Number,
  automatic: Schema.Array(Schema.Struct({ id: Schema.String, archivedAt: Schema.Number })),
  projects: Schema.Array(Schema.Struct({
    ...project.fields,
    archivedAt: Schema.optional(Schema.Number),
    deleted: Schema.Boolean,
  })),
})

export type ArchiveState = typeof archiveState.Type

export const archiveBridge = Ipc.define({
  id: "opencode-archive-manager.archive",
  state: archiveState,
  methods: {
    tabs: { input: Schema.Array(Schema.String) },
    retention: { input: Schema.Number },
    session: { input: Schema.Struct({ id: Schema.String, action: Schema.Literals(["restore", "delete"]) }) },
    archiveProject: { input: project },
    project: { input: Schema.Struct({ id: Schema.String, action: Schema.Literals(["restore", "delete"]) }) },
  },
})
