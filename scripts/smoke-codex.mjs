import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const binary = process.env.CODEX_BIN || 'codex'
const runtime = process.env.MEMORY_SERVER_BIN ? resolve(process.env.MEMORY_SERVER_BIN) : fileURLToPath(new URL('../packages/memory-server/bin/memory-vault.mjs', import.meta.url))
const directory = mkdtempSync(join(tmpdir(), 'memory-codex-smoke-'))
const home = join(directory, 'codex-home')
const workspace = join(directory, 'workspace')
const unboundWorkspace = join(directory, 'unbound-workspace')
const vault = join(directory, 'vault')
const registry = join(directory, 'vaults.json')
const project = 'compatibility/codex'
const environment = {
  PATH: process.env.PATH,
  HOME: directory,
  USERPROFILE: directory,
  CODEX_HOME: home,
  RUST_LOG: 'error',
  MEMORY_PATH: '',
  MEMORY_WORKSPACE: '',
  MEMORY_VAULTS_CONFIG: '',
}
mkdirSync(home)
mkdirSync(workspace)
mkdirSync(unboundWorkspace)
let child
let serial = 0
let diagnostics = ''
const pending = new Map()

try {
  const version = execFileSync(binary, ['--version'], { env: environment, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  execFileSync(process.execPath, [runtime, 'init', '--vault', vault], { env: environment })
  writeFileSync(registry, JSON.stringify({
    version: 1,
    vaults: { synthetic: { path: vault, description: 'Temporary Codex interoperability test' } },
    workspaces: { [workspace]: { project, default_vault: 'synthetic', read_vaults: ['synthetic'], write_vaults: ['synthetic'] } },
  }))
  writeFileSync(join(home, 'config.toml'), [
    '[mcp_servers.memory-server]',
    `command = ${JSON.stringify(process.execPath)}`,
    `args = ${JSON.stringify([runtime, 'serve', '--registry', registry])}`,
    'startup_timeout_sec = 120',
    'tool_timeout_sec = 30',
    '',
  ].join('\n'))
  child = spawn(binary, ['app-server'], { cwd: workspace, env: environment, stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr.on('data', chunk => { diagnostics = `${diagnostics}${chunk}`.slice(-12000) })
  const send = message => child.stdin.write(`${JSON.stringify(message)}\n`)
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line)
    if (message.method && message.id !== undefined) {
      send({ id: message.id, error: { code: -32601, message: 'Interactive requests are not allowed in this isolated smoke test' } })
      return
    }
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    clearTimeout(request.timer)
    if (message.error) request.reject(new Error(JSON.stringify(message.error)))
    else request.resolve(message.result)
  })
  const rejectPending = error => {
    for (const request of pending.values()) {
      clearTimeout(request.timer)
      request.reject(error)
    }
    pending.clear()
  }
  child.on('error', rejectPending)
  child.on('exit', code => rejectPending(new Error(`Codex exited ${code}: ${diagnostics}`)))
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial
    const timer = setTimeout(() => {
      pending.delete(id)
      reject(new Error(`Timeout on ${method}: ${diagnostics}`))
    }, 120000)
    pending.set(id, { resolve, reject, timer })
    send({ id, method, params })
  })
  await request('initialize', { clientInfo: { name: 'memory-vault-smoke', version: '0' }, capabilities: { experimentalApi: true } })
  send({ method: 'initialized', params: {} })
  const started = await request('thread/start', { cwd: workspace, ephemeral: true })
  const threadId = started.thread.id
  const listing = await request('mcpServerStatus/list', { threadId, serverName: 'memory-server' })
  const server = listing.data.find(entry => entry.name === 'memory-server')
  assert.ok(server, JSON.stringify(listing))
  assert.equal(Object.keys(server.tools).length, 13, JSON.stringify(server))
  const call = (tool, args) => request('mcpServer/tool/call', { threadId, server: 'memory-server', tool, arguments: args })
  const ping = await call('ping', {})
  assert.ok(!ping.isError, JSON.stringify(ping))
  const content = 'Synthetic Codex native MCP test uses an isolated vault.'
  const stored = await call('store_convention', { project, content, tags: ['testing'] })
  assert.ok(!stored.isError, JSON.stringify(stored))
  const context = await call('get_context', {})
  assert.ok(!context.isError, JSON.stringify(context))
  assert.ok(JSON.stringify(context).includes(content), JSON.stringify(context))
  assert.ok(JSON.stringify(context).includes(project), JSON.stringify(context))
  assert.ok(existsSync(join(vault, 'memory.db')))
  assert.ok(!existsSync(join(directory, '.memories')))
  assert.equal(JSON.parse(readFileSync(registry, 'utf8')).workspaces[workspace].project, project)
  const unbound = await request('thread/start', { cwd: unboundWorkspace, ephemeral: true })
  const rejected = await request('mcpServer/tool/call', { threadId: unbound.thread.id, server: 'memory-server', tool: 'get_context', arguments: {} })
  assert.ok(JSON.stringify(rejected).includes('setup_required'), JSON.stringify(rejected))
  assert.ok(!JSON.stringify(rejected).includes(content), JSON.stringify(rejected))
  assert.ok(JSON.stringify(await call('get_context', {})).includes(content))
  if (process.argv.includes('--hot-reload')) {
    const updated = JSON.parse(readFileSync(registry, 'utf8'))
    updated.workspaces[unboundWorkspace] = { project: 'compatibility/codex-onboarded', default_vault: 'synthetic', read_vaults: ['synthetic'], write_vaults: ['synthetic'] }
    writeFileSync(registry, JSON.stringify(updated))
    const onboardedCall = () => request('mcpServer/tool/call', { threadId: unbound.thread.id, server: 'memory-server', tool: 'get_context', arguments: {} })
    assert.ok(JSON.stringify(await onboardedCall()).includes('setup_required'))
    await request('config/mcpServer/reload', null)
    const refreshed = await onboardedCall()
    assert.ok(refreshed.isError && JSON.stringify(refreshed).includes('setup_required'), JSON.stringify(refreshed))
    const fresh = await request('thread/start', { cwd: unboundWorkspace, ephemeral: true })
    const newConnection = await request('mcpServer/tool/call', { threadId: fresh.thread.id, server: 'memory-server', tool: 'get_context', arguments: {} })
    assert.ok(newConnection.isError && JSON.stringify(newConnection).includes('setup_required'), JSON.stringify(newConnection))
    assert.ok(JSON.stringify(await call('get_context', {})).includes(content))
    assert.equal(child.exitCode, null)
    console.log(JSON.stringify({ client: version, sameProcess: true, activeThreadDirectToolCall: 'still setup_required after config/mcpServer/reload', newThreadSameWorkspace: 'still setup_required', modelTurnReload: 'not tested; hot reconnect is not established by this API', realVaultsTouched: false }))
  }
  console.log(JSON.stringify({ client: version, tools: 13, ping: 'passed', storeAndRecall: 'passed', workspaceBinding: 'passed', unboundWorkspace: 'rejected', modelCalls: 0, realVaultsTouched: false }))
} finally {
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit', resolve))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    await exited
    clearTimeout(timer)
  }
  rmSync(directory, { recursive: true, force: true })
}
