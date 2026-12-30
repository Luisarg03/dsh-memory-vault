// Adapter logic tests: the spec → PI transformation and the extension's
// registration call. Run against the bundled server/ (`pnpm bundle` first);
// CI builds before testing.
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import memoryServerExtension from '../extension.js'
import { buildMcpConfig, loadSpec, resolveVars, SERVER_NAME } from '../lib.js'

const PKG_DIR = fileURLToPath(new URL('..', import.meta.url))
const SERVER_DIR = join(PKG_DIR, 'server')

describe('resolveVars', () => {
  it('substitutes known variables', () => {
    expect(resolveVars('${HOME}/.memories', { HOME: '/home/u' })).toBe('/home/u/.memories')
  })

  it('resolves unknown variables to empty, never a literal ${VAR}', () => {
    expect(resolveVars('${NOPE}', {})).toBe('')
  })

  it('leaves unrelated text alone', () => {
    expect(resolveVars('run --directory x python server.py', {})).toBe('run --directory x python server.py')
  })
})

describe('buildMcpConfig', () => {
  const entry = {
    command: 'uv',
    args: ['run', '--directory', '${SERVER_DIR}', 'python', 'server.py'],
    env: { MEMORY_PATH: '${HOME}/.memories' },
  }

  it('produces PI\'s command/args/env shape with absolute paths', () => {
    const config = buildMcpConfig(entry, { serverDir: '/pkg/server', env: { HOME: '/home/u' } })
    expect(config).toEqual({
      command: 'uv',
      args: ['run', '--directory', '/pkg/server', 'python', 'server.py'],
      env: { MEMORY_PATH: '/home/u/.memories' },
    })
  })

  it('defaults env to process.env', () => {
    const config = buildMcpConfig(entry, { serverDir: '/pkg/server' })
    expect(config.env.MEMORY_PATH).toBe(`${process.env.HOME ?? ''}/.memories`)
  })
})

describe('loadSpec', () => {
  it('forwards explicit router identity from the canonical spec', () => {
    const env = { HOME: '/home/u', MEMORY_VAULTS_CONFIG: '/config/vaults.json', MEMORY_WORKSPACE: '/workspace/repo' }
    const server = buildMcpConfig(loadSpec(PKG_DIR), { serverDir: SERVER_DIR, env })
    expect(server.env.MEMORY_VAULTS_CONFIG).toBe(env.MEMORY_VAULTS_CONFIG)
    expect(server.env.MEMORY_WORKSPACE).toBe(env.MEMORY_WORKSPACE)
  })

  it('reads the bundled spec', () => {
    const spec = loadSpec(PKG_DIR)
    expect(spec.command).toBe('${NODE_BINARY}')
    expect(spec.args).toEqual(['${SERVER_DIR}/runtime.mjs'])
  })

  it('throws a build hint when the bundle is missing', () => {
    expect(() => loadSpec(join(PKG_DIR, 'does-not-exist'))).toThrow(/pnpm bundle/)
  })
})

describe('extension registration', () => {
  it('loads and validates the package through the native PI host', async () => {
    const { discoverAndLoadExtensions } = await import('@earendil-works/pi-coding-agent')
    const isolatedDir = await mkdtemp(join(tmpdir(), 'memory-pi-host-'))
    try {
      const loaded = await discoverAndLoadExtensions([PKG_DIR], isolatedDir, isolatedDir)
      expect(loaded.errors).toEqual([])
      expect(loaded.extensions).toHaveLength(1)
      const servers = loaded.runtime.mcpServers.list()
      expect(servers).toHaveLength(1)
      expect(servers[0].name).toBe(SERVER_NAME)
      expect(servers[0].config.command).toBe(process.execPath)
      expect(servers[0].config.args).toEqual([join(SERVER_DIR, 'runtime.mjs')])
    } finally {
      await rm(isolatedDir, { recursive: true, force: true })
    }
  }, 15000)

  it('registers memory-server exactly once, with a resolved config', () => {
    const calls = []
    memoryServerExtension({ registerMcpServer: (name, config) => calls.push([name, config]) })

    expect(calls).toHaveLength(1)
    const [name, config] = calls[0]
    expect(name).toBe(SERVER_NAME)
    expect(config.command).toBe(process.execPath)
    expect(config.args).toEqual([join(SERVER_DIR, 'runtime.mjs')])
    expect(config.env.MEMORY_PATH).toBe(`${process.env.HOME ?? ''}/.memories`)
    expect(config.description).toMatch(/memory vault/i)
  })

  it('is the default export PI expects', async () => {
    expect(typeof (await import('../extension.js')).default).toBe('function')
  })
})
