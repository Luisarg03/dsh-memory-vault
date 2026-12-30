// memory-vault-server launcher — run `server.py` with uv when uv can prepare
// its locked environment, otherwise bootstrap a separate pip venv
// (.venv-pip + requirements.txt) and run with that python. Used by both DSH
// launch points (memory-mcp cordis patch, memory-auto digest) so the runner
// decision lives in exactly one place.
//
// stdout is the MCP channel of the spawned server — never print to it here.
// All progress/errors go to stderr.
//
// uv preflight happens before spawning the server: a missing uv or a failed
// `uv sync --locked` falls back to the pip helper. Once the server starts there
// is no retry — `uv run` may already have emitted JSON-RPC bytes, and a second
// server would corrupt the stream. Signals during preflight are forwarded to
// the active child; if preflight is interrupted no server is started.

import { spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const DIR = dirname(fileURLToPath(import.meta.url))
const UV_CACHE_DIR = join(tmpdir(), 'uv-cache')

/** Pure decision: which command runs the server, given uv readiness. */
export function resolveRunner(hasUv, dir = DIR, platform = process.platform) {
  if (hasUv) {
    return {
      command: 'uv',
      args: ['run', '--no-sync', '--directory', dir, 'python', 'server.py'],
    }
  }
  const pyBin = join(dir, platform === 'win32' ? '.venv-pip/Scripts/python.exe' : '.venv-pip/bin/python')
  return { command: pyBin, args: ['server.py'] }
}

let activeChild = null
let stopSignal = null

function log(message) {
  console.error(`[memory-vault-server] ${message}`)
}

function forward(signal) {
  stopSignal ??= signal
  try {
    activeChild?.kill(stopSignal)
  } catch {
    // The child may have already exited.
  }
}

/** Run a preflight/bootstrap command asynchronously, forwarding signals to it. */
export function runTracked(command, args, options) {
  return new Promise((resolve) => {
    if (stopSignal) {
      resolve({ aborted: true, code: null, signal: stopSignal })
      return
    }
    const child = spawn(command, args, options)
    activeChild = child
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      if (activeChild === child) activeChild = null
      resolve({ ...result, aborted: Boolean(stopSignal) })
    }
    child.once('error', (error) => finish({ error, code: null, signal: stopSignal }))
    child.once('exit', (code, signal) => finish({ code, signal }))
  })
}

function uvEnv() {
  return { ...process.env, UV_CACHE_DIR: process.env.UV_CACHE_DIR ?? UV_CACHE_DIR }
}

/** uv is usable only if its binary runs and can prepare the locked env. */
async function prepareUv(dir) {
  const syncOptions = { cwd: dir, env: uvEnv(), stdio: ['ignore', 'ignore', 'inherit'] }
  const sync = await runTracked('uv', ['sync', '--locked', '--directory', dir], syncOptions)
  if (sync.aborted) return { ok: false, aborted: true }
  if (sync.error || sync.code !== 0) {
    return { ok: false, reason: sync.error ? sync.error.message : `uv sync exited ${sync.code}` }
  }
  return { ok: true }
}

/** Ensure the serialized pip fallback env is ready. Returns its python or null. */
async function ensurePipEnv(dir, platform = process.platform) {
  const helper = join(dir, 'pip_bootstrap.py')
  const pyBin = join(dir, platform === 'win32' ? '.venv-pip/Scripts/python.exe' : '.venv-pip/bin/python')
  if (!existsSync(helper)) {
    return { python: null, reason: `pip bootstrap helper missing at ${helper}` }
  }
  const py = platform === 'win32' ? 'py' : 'python3'
  const result = await runTracked(py, [helper], { cwd: dir, env: process.env, stdio: ['ignore', 'ignore', 'inherit'] })
  if (result.aborted) return { python: null, aborted: true }
  if (result.error || result.code !== 0) {
    return {
      python: null,
      reason: result.error
        ? `pip bootstrap failed to start (${py}): ${result.error.message}`
        : `pip bootstrap exited ${result.code}`,
    }
  }
  if (!existsSync(pyBin)) {
    return { python: null, reason: `pip bootstrap reported success but ${pyBin} is missing` }
  }
  return { python: pyBin, reason: null }
}

export async function startLauncher(dir = DIR, { script = 'server.py', args = [] } = {}) {
  if (process.env.MEMORY_VAULTS_CONFIG && !process.env.MEMORY_WORKSPACE) {
    process.env.MEMORY_WORKSPACE = process.cwd()
  }
  const preflight = await prepareUv(dir)
  if (preflight.aborted || stopSignal) return { aborted: true }
  const withUv = preflight.ok
  if (!withUv) {
    log(`uv preflight failed (${preflight.reason}) — falling back to pip venv`)
    const pip = await ensurePipEnv(dir)
    if (pip.aborted || stopSignal) return { aborted: true }
    if (!pip.python) {
      log(`pip fallback failed (${pip.reason}) — install uv, fix the network, or run the pip install manually`)
      return { code: 1 }
    }
  }
  const runner = resolveRunner(withUv, dir)
  const command = runner.command
  const commandArgs = [...runner.args.slice(0, -1), script, ...args]
  const result = await runTracked(command, commandArgs, { cwd: dir, env: uvEnv(), stdio: 'inherit' })
  if (result.error) {
    log(`spawn failed (${command}): ${result.error.message}`)
    return { code: 1 }
  }
  return result.aborted ? { aborted: true } : { code: result.code ?? 1 }
}

export async function main(dir = DIR, options = {}) {
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => forward(signal))
  const result = await startLauncher(dir, options)
  if (result.aborted) {
    process.exitCode = stopSignal === 'SIGINT' ? 130 : 143
    return
  }
  process.exitCode = result.code ?? 0
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main()
