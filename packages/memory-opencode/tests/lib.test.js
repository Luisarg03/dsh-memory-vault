// Adapter logic tests: the spec → OpenCode transformation and the plugin's
// "don't clobber the user" behaviour. Run against the bundled server/
// (`pnpm bundle` first); CI builds before testing.
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import plugin from '../index.js'
import { buildMcpEntry, loadSpec, resolveVars, SERVER_NAME } from '../lib.js'

const PKG_DIR = fileURLToPath(new URL('..', import.meta.url))
const SERVER_DIR = join(PKG_DIR, 'server')

describe('resolveVars', () => {
  it('substitutes known variables', () => {
    expect(resolveVars('${HOME}/.memories', { HOME: '/home/u' })).toBe('/home/u/.memories')
  })

  it('resolves unknown variables to empty, never a literal ${VAR}', () => {
    expect(resolveVars('${NOPE}', {})).toBe('')
  })
})

describe('buildMcpEntry', () => {
  const entry = {
    command: 'uv',
    args: ['run', '--directory', '${SERVER_DIR}', 'python', 'server.py'],
    env: { MEMORY_PATH: '${HOME}/.memories' },
  }

  it('produces opencode\'s local shape: argv array + `environment`', () => {
    const mcp = buildMcpEntry(entry, { serverDir: '/pkg/server', env: { HOME: '/home/u' } })
    expect(mcp).toEqual({
      type: 'local',
      cwd: '.',
      pool: false,
      command: ['uv', 'run', '--directory', '/pkg/server', 'python', 'server.py'],
      codemode: false,
      environment: { MEMORY_PATH: '/home/u/.memories' },
    })
  })

  it('uses no shell: no `~` may survive into command or env', () => {
    const mcp = buildMcpEntry(entry, { serverDir: '/pkg/server', env: { HOME: '/home/u' } })
    expect(mcp.command.join(' ')).not.toContain('~')
    expect(Object.values(mcp.environment).join(' ')).not.toContain('~')
  })

  it('defaults env to process.env', () => {
    const mcp = buildMcpEntry(entry, { serverDir: '/pkg/server' })
    expect(mcp.environment.MEMORY_PATH).toBe(`${process.env.HOME ?? ''}/.memories`)
  })
})

describe('loadSpec', () => {
  it('forwards explicit router identity from the canonical spec', () => {
    const env = { HOME: '/home/u', MEMORY_VAULTS_CONFIG: '/config/vaults.json', MEMORY_WORKSPACE: '/workspace/repo' }
    const server = buildMcpEntry(loadSpec(PKG_DIR), { serverDir: SERVER_DIR, env })
    expect(server.environment.MEMORY_VAULTS_CONFIG).toBe(env.MEMORY_VAULTS_CONFIG)
    expect(server.environment.MEMORY_WORKSPACE).toBe(env.MEMORY_WORKSPACE)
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

describe('OpenCode V2 plugin', () => {
  async function setup({ servers = new Map(), skills = new Map() } = {}) {
    const editor = {
      get: (id) => skills.get(id),
      list: () => [...skills.values()],
      add: (skill) => skills.set(skill.id, skill),
    }
    await plugin.setup({
      mcp: { transform: async (apply) => apply(servers) },
      skill: {
        transform: async (apply) => {
          apply(editor)
          apply(editor)
        },
      },
    })
    return { servers, skills }
  }

  it('injects the server when the user declared none', async () => {
    const { servers } = await setup()
    const server = servers.get(SERVER_NAME)

    expect(server.type).toBe('local')
    expect(server.command[0]).toBe(process.execPath)
    expect(server.command).toContain(join(SERVER_DIR, 'runtime.mjs'))
    expect(server.cwd).toBe('.')
    expect(server.pool).toBe(false)
    expect(server.codemode).toBe(false)
    expect(server.environment.MEMORY_PATH).toBe(`${process.env.HOME ?? ''}/.memories`)
  })

  it('keeps the user\'s own disabled memory-server entry untouched', async () => {
    const userServer = { type: 'remote', url: 'http://mine', disabled: true }
    const { servers } = await setup({ servers: new Map([[SERVER_NAME, userServer]]) })
    expect(servers.get(SERVER_NAME)).toBe(userServer)
  })

  it('registers bundled Markdown with descriptions and catalog-resolved MCP tools', async () => {
    const { skills } = await setup()
    expect([...skills.keys()]).toEqual(['brain', 'checkpoint', 'checkpoint-auto'])
    for (const [name, skill] of skills) {
      expect(skill.name).toBe(name)
      expect(skill.path).toBe(join(PKG_DIR, 'skills', name, 'SKILL.md'))
      expect(skill.description).toMatch(/\S/)
      expect(skill.content).not.toMatch(/^---\r?\n/)
    }
    for (const name of ['brain', 'checkpoint']) {
      expect(skills.get(name).content).toContain("host's catalog")
      expect(skills.get(name).content).toContain('binding.default_vault')
      expect(skills.get(name).content).not.toContain('mcp__memory__')
    }
  })

  it('keeps a user skill with the same name and a different ID', async () => {
    const userSkill = { id: 'my-brain', name: 'brain', content: 'My skill' }
    const { skills } = await setup({ skills: new Map([[userSkill.id, userSkill]]) })
    expect([...skills.keys()]).toEqual(['my-brain', 'checkpoint', 'checkpoint-auto'])
    expect(skills.get('my-brain')).toBe(userSkill)
  })
})
