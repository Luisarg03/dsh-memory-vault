import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { inspectPiConfig, inspectSkillRoot } from '../../../scripts/check-memory-installation.mjs'

const ROOT = fileURLToPath(new URL('../../../', import.meta.url))
let directory: string

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'memory-installation-')) })
afterEach(() => { rmSync(directory, { recursive: true, force: true }) })

function configFile(server: Record<string, unknown> | null) {
  const file = join(directory, 'mcp.json')
  writeFileSync(file, JSON.stringify({ mcpServers: { memory: server } }))
  return file
}

describe('installed memory skill conformance', () => {
  it('accepts source and generated adapter skill roots', () => {
    for (const name of ['memory-mcp', 'memory-pi', 'memory-opencode']) {
      expect(inspectSkillRoot(join(ROOT, 'packages', name, 'skills'))).toEqual([])
    }
  })

  it('rejects missing or stale installed skills', () => {
    mkdirSync(join(directory, 'brain'))
    writeFileSync(join(directory, 'brain', 'SKILL.md'), '---\nname: brain\n---\nUse the old vault.')
    expect(inspectSkillRoot(directory)).toEqual(expect.arrayContaining([
      expect.stringContaining('stale or missing'), expect.stringContaining('missing or invalid'),
    ]))
  })

  it('does not trust a version marker without the binding safeguards', () => {
    for (const name of ['brain', 'checkpoint']) {
      mkdirSync(join(directory, name))
      writeFileSync(join(directory, name, 'SKILL.md'), `---\nname: ${name}\nmetadata:\n  memory-vault-contract: workspace-binding-v1\n---\nUse ~/.memories.`)
    }
    const issues = inspectSkillRoot(directory)
    expect(issues).toContainEqual(expect.stringContaining('missing binding.workspace'))
    expect(issues).toContainEqual(expect.stringContaining('legacy vault-path instructions'))
  })
})

describe('PI client routing conformance', () => {
  it('rejects a new runtime still configured for the legacy vault', () => {
    const file = configFile({ command: 'node', args: ['/runtime/0.7.1/memory-vault.mjs'], env: { MEMORY_PATH: '/legacy' } })
    expect(inspectPiConfig(file)).toContainEqual(expect.stringContaining('no router registry'))
    expect(inspectPiConfig(file)).toContainEqual(expect.stringContaining('legacy MEMORY_PATH'))
  })

  it('rejects a router launched from the server directory instead of the session', () => {
    const file = configFile({ cwd: '/runtime/server', env: { MEMORY_VAULTS_CONFIG: '/registry.json' } })
    expect(inspectPiConfig(file)).toContainEqual(expect.stringContaining('pins cwd'))
  })

  it('accepts registry routing with inherited cwd or an explicit workspace', () => {
    expect(inspectPiConfig(configFile({ env: { MEMORY_VAULTS_CONFIG: '/registry.json' } }))).toEqual([])
    expect(inspectPiConfig(configFile({ cwd: '/runtime/server', args: ['serve', '--registry', '/registry.json'], env: { MEMORY_WORKSPACE: '/workspace' } }))).toEqual([])
  })

  it('checks shared project overrides through symlinks without modifying them', () => {
    const file = configFile({ env: { MEMORY_PATH: '/legacy-work' } })
    const before = readFileSync(file, 'utf8')
    const alias = join(directory, 'project-mcp.json')
    symlinkSync(file, alias)
    expect(inspectPiConfig(alias)).toContainEqual(expect.stringContaining('no router registry'))
    expect(readFileSync(file, 'utf8')).toBe(before)
  })

  it('reports invalid configs without echoing their contents', () => {
    const file = configFile({})
    writeFileSync(file, 'sensitive-invalid-content')
    expect(inspectPiConfig(file)).toEqual([`${file}: missing or invalid plain JSON config`])
    writeFileSync(file, 'null')
    expect(inspectPiConfig(file)).toEqual([`${file}: invalid MCP server map`])
    expect(inspectPiConfig(configFile(null))).toEqual([`${file}: memory has an invalid server definition`])
  })
})
