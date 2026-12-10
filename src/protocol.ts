// Panel <-> worker contract. Orca erases these types at load time; no build step.
export {}

export type Snapshot = {
  generatedAt: number
  serverTime: string
  version: string
  ds: any
  agy: any
  codex: any
  timeline: any[]
  daily: any[]
  status: any
}

export type SnapshotResult =
  | { ok: true; snapshot: Snapshot; backend: 'running' }
  | { ok: false; error: string }

declare module 'orca' {
  interface PluginRequests {
    'pulse.snapshot': { output: SnapshotResult }
    'pulse.start': { output: SnapshotResult }
    'pulse.refresh': { output: SnapshotResult }
  }
}
