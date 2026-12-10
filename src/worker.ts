// Orca Pulse worker: trusted Node process. It talks to the local Orca Pulse backend
// (the standalone server in this repo) and starts it on demand.
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Snapshot, SnapshotResult } from './protocol'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')
// 分发包把 server.js/lib 放在插件目录里；开发仓库里后端在插件上一级。
const ROOT = process.env.ORCA_PULSE_ROOT
  || (existsSync(path.join(PLUGIN_DIR, 'server.js')) ? PLUGIN_DIR : path.resolve(HERE, '..', '..'))

function resolveApi(): string {
  if (process.env.ORCA_PULSE_API) return process.env.ORCA_PULSE_API.replace(/\/$/, '')
  let port = 8787
  try {
    port = Number(JSON.parse(readFileSync(path.join(ROOT, 'config.json'), 'utf8')).port) || port
  } catch {
    // 没有 config.json 时用默认端口。
  }
  return `http://127.0.0.1:${port}`
}

const API = resolveApi()
const SERVER = path.join(ROOT, 'server.js')
const HEALTH = `${API}/api/health`
const SNAPSHOT = `${API}/api/snapshot`

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function getJson(url: string, init: RequestInit = {}, timeoutMs = 4000): Promise<any> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, { ...init, signal: controller.signal })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

async function healthy(): Promise<boolean> {
  try {
    const value = await getJson(HEALTH, {}, 1200)
    return value?.ok === true
  } catch {
    return false
  }
}

let starting: Promise<boolean> | null = null

async function startBackend(orca: OrcaWorkerApi): Promise<boolean> {
  if (await healthy()) return true
  if (!existsSync(SERVER)) {
    orca.log(`server.js not found at ${SERVER}`)
    return false
  }
  if (!starting) {
    starting = (async () => {
      try {
        // Spawn Node directly instead of going through start.cmd: a detached
        // cmd.exe would flash a console window every time the panel starts it.
        // CREATE_NO_WINDOW (0x08000000) keeps the backend completely invisible.
        const child = spawn(process.execPath, ['--no-warnings', SERVER], {
          cwd: ROOT,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          creationFlags: 0x08000000
        })
        child.unref()
      } catch (error) {
        orca.log(`could not start backend: ${String(error)}`)
        return false
      }
      for (let i = 0; i < 30; i += 1) {
        await sleep(250)
        if (await healthy()) return true
      }
      orca.log('backend did not answer /api/health within 7.5s')
      return false
    })().finally(() => {
      starting = null
    })
  }
  return starting
}

async function loadSnapshot(orca: OrcaWorkerApi, allowStart = true): Promise<SnapshotResult> {
  if (!(await healthy())) {
    if (!allowStart || !(await startBackend(orca))) {
      return { ok: false, error: '本地服务未启动，请点“启动服务”或运行 start.cmd' }
    }
  }
  try {
    return { ok: true, snapshot: (await getJson(SNAPSHOT)) as Snapshot, backend: 'running' }
  } catch (error) {
    return { ok: false, error: `读取快照失败：${String(error)}` }
  }
}

async function refresh(orca: OrcaWorkerApi): Promise<SnapshotResult> {
  if (!(await healthy()) && !(await startBackend(orca))) {
    return { ok: false, error: '本地服务未启动，请点“启动服务”或运行 start.cmd' }
  }
  try {
    const value = await getJson(`${API}/api/refresh`, { method: 'POST' }, 8000)
    if (value?.snapshot) return { ok: true, snapshot: value.snapshot as Snapshot, backend: 'running' }
    return loadSnapshot(orca, false)
  } catch (error) {
    return { ok: false, error: `刷新失败：${String(error)}` }
  }
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.panels.handle('pulse.snapshot', () => loadSnapshot(orca))
  orca.panels.handle('pulse.start', () => loadSnapshot(orca))
  orca.panels.handle('pulse.refresh', () => refresh(orca))
  orca.log(`Orca Pulse ready (${API})`)
}
