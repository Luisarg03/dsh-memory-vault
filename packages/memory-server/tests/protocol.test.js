import { execFile, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const BIN = fileURLToPath(new URL('../bin/memory-vault.mjs', import.meta.url))

function connect(args, directory) {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: directory,
    env: { ...process.env, HOME: directory, USERPROFILE: directory, MEMORY_PATH: '', MEMORY_VAULTS_CONFIG: '', MEMORY_WORKSPACE: '', PYTHONDONTWRITEBYTECODE: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let errors = ''
  let serial = 0
  const pending = new Map()
  child.stderr.on('data', chunk => { errors += chunk })
  createInterface({ input: child.stdout }).on('line', line => {
    try {
      const message = JSON.parse(line)
      const request = pending.get(message.id)
      if (request) {
        pending.delete(message.id)
        if (message.error) request.reject(new Error(JSON.stringify(message.error)))
        else request.resolve(message.result)
      }
    } catch (error) {
      for (const request of pending.values()) request.reject(error)
      pending.clear()
    }
  })
  child.on('exit', code => {
    for (const request of pending.values()) request.reject(new Error(`MCP exited ${code}: ${errors}`))
    pending.clear()
  })
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const request = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++serial
    pending.set(id, { resolve, reject })
    send({ id, method, params })
  })
  const close = async () => {
    if (child.exitCode !== null) return
    const exited = new Promise(resolve => child.once('exit', resolve))
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    await exited
    clearTimeout(timer)
  }
  return { request, send, close }
}

it('runs the standalone package and stores/recalls synthetic memories over MCP', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'standalone-mcp-'))
  const vault = join(directory, 'vault')
  const client = connect(['serve', '--vault', vault], directory)
  try {
    const initialized = await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'neutral-test', version: '0' } })
    expect(initialized.protocolVersion).toBeTruthy()
    client.send({ method: 'notifications/initialized' })
    const listing = await client.request('tools/list')
    expect(listing.tools).toHaveLength(13)
    const call = (name, args) => client.request('tools/call', { name, arguments: args })
    expect((await call('ping', {})).isError).not.toBe(true)
    const content = 'Synthetic neutral server uses temporary test data.'
    const stored = await call('store_convention', { project: 'compatibility/test', content, tags: ['testing'] })
    expect(stored.isError).not.toBe(true)
    expect(JSON.stringify(await call('get_context', { project: 'compatibility/test' }))).toContain(content)
    expect(existsSync(join(vault, 'memory.db'))).toBe(true)
    expect(existsSync(join(directory, '.memories'))).toBe(false)
  } finally {
    await client.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 120000)

it('fails closed for an unbound router workspace without creating a legacy vault', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'standalone-router-'))
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  const registry = join(directory, 'vaults.json')
  writeFileSync(registry, JSON.stringify({ version: 1, vaults: {}, workspaces: {} }))
  const client = connect(['serve', '--registry', registry, '--workspace', workspace], directory)
  try {
    await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'neutral-test', version: '0' } })
    client.send({ method: 'notifications/initialized' })
    const context = await client.request('tools/call', { name: 'get_context', arguments: {} })
    expect(JSON.stringify(context)).toContain('setup_required')
    expect(existsSync(join(directory, '.memories'))).toBe(false)
    expect(existsSync(join(workspace, 'memory.db'))).toBe(false)
  } finally {
    await client.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 120000)

it('creates and binds a routed vault through standalone administration', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'standalone-admin-'))
  const workspace = join(directory, 'workspace')
  mkdirSync(workspace)
  const registry = join(directory, 'vaults.json')
  const vault = join(directory, 'vault')
  const execute = promisify(execFile)
  const admin = args => execute(process.execPath, [BIN, 'admin', '--config', registry, ...args], {
    cwd: directory,
    env: { ...process.env, HOME: directory, USERPROFILE: directory, MEMORY_PATH: '', MEMORY_VAULTS_CONFIG: '', MEMORY_WORKSPACE: '' },
    timeout: 90000,
  })
  let client
  try {
    await admin(['vault', 'add', 'synthetic', '--path', vault, '--description', 'Synthetic CLI test', '--create'])
    await admin(['workspace', 'bind', workspace, '--project', 'compatibility/admin', '--default', 'synthetic', '--read', 'synthetic', '--write', 'synthetic'])
    client = connect(['serve', '--registry', registry, '--workspace', workspace], directory)
    await client.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'admin-test', version: '0' } })
    client.send({ method: 'notifications/initialized' })
    const context = await client.request('tools/call', { name: 'get_context', arguments: {} })
    expect(JSON.stringify(context)).toContain('compatibility/admin')
    expect(JSON.stringify(context)).not.toContain('setup_required')
    expect(existsSync(join(directory, '.memories'))).toBe(false)
  } finally {
    await client?.close()
    rmSync(directory, { recursive: true, force: true })
  }
}, 120000)
