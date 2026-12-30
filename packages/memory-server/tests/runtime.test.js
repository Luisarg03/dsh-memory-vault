import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../../memory-vault-server/launcher.mjs', () => ({ main: vi.fn() }))

import { main as launch } from '../../../memory-vault-server/launcher.mjs'
import { initializeVault, runCli } from '../../../memory-vault-server/runtime.mjs'

const ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const STARTER = join(ROOT, 'memory-vault')
let directory

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'neutral-runtime-'))
  vi.stubEnv('HOME', directory)
  vi.stubEnv('USERPROFILE', directory)
  vi.stubEnv('MEMORY_PATH', '')
  vi.stubEnv('MEMORY_VAULTS_CONFIG', '')
  vi.stubEnv('MEMORY_WORKSPACE', '')
  vi.spyOn(process.stdout, 'write').mockReturnValue(true)
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.mocked(launch).mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(directory, { recursive: true, force: true })
})

describe('safe vault initialization', () => {
  it('initializes a new vault with metadata but no memories', () => {
    const target = join(directory, 'new', 'vault')
    expect(initializeVault(target, STARTER)).toEqual({ path: target, created: true })
    expect(readFileSync(join(target, 'type-registry.yaml'), 'utf8')).toBe(readFileSync(join(STARTER, 'type-registry.yaml'), 'utf8'))
    expect(existsSync(join(target, 'templates', 'fact.md'))).toBe(true)
    expect(existsSync(join(target, 'projects'))).toBe(false)
    expect(existsSync(join(target, 'memory.db'))).toBe(false)
  })

  it('initializes an empty directory', () => {
    const target = join(directory, 'empty')
    mkdirSync(target)
    expect(initializeVault(target, STARTER).created).toBe(true)
  })

  it('initializes safely across concurrent client processes', async () => {
    const target = join(directory, 'concurrent-vault')
    const execute = promisify(execFile)
    const receipts = await Promise.all([0, 1].map(() => execute(process.execPath, [join(ROOT, 'memory-vault-server', 'runtime.mjs'), 'init', '--vault', target], { env: process.env })))
    expect(receipts.map(result => JSON.parse(result.stdout).created).filter(Boolean)).toHaveLength(1)
    expect(readdirSync(directory)).toEqual(['concurrent-vault'])
  })

  it('preserves an existing vault and all user files', () => {
    const target = join(directory, 'existing')
    initializeVault(target, STARTER)
    const marker = join(target, 'type-registry.yaml')
    writeFileSync(marker, '# user registry\n')
    writeFileSync(join(target, 'private.md'), 'user memory')
    expect(initializeVault(target, STARTER).created).toBe(false)
    expect(readFileSync(marker, 'utf8')).toBe('# user registry\n')
    expect(readFileSync(join(target, 'private.md'), 'utf8')).toBe('user memory')
  })

  it('refuses a nonempty uninitialized directory without changing it', () => {
    const target = join(directory, 'private')
    mkdirSync(target)
    writeFileSync(join(target, 'notes.md'), 'do not overwrite')
    expect(() => initializeVault(target, STARTER)).toThrow('non-empty')
    expect(readdirSync(target)).toEqual(['notes.md'])
  })

  it('refuses files and symlinks as vault roots', () => {
    const target = join(directory, 'file')
    writeFileSync(target, 'private')
    expect(() => initializeVault(target, STARTER)).toThrow('not a file or symlink')
    const link = join(directory, 'link')
    symlinkSync(directory, link, 'dir')
    expect(() => initializeVault(link, STARTER)).toThrow('not a file or symlink')
  })

  it('refuses a symlink registry and missing starter', () => {
    const target = join(directory, 'vault')
    mkdirSync(target)
    symlinkSync(join(STARTER, 'type-registry.yaml'), join(target, 'type-registry.yaml'))
    expect(() => initializeVault(target, STARTER)).toThrow('non-empty')
    const missing = join(directory, 'missing-vault')
    expect(() => initializeVault(missing, join(directory, 'missing-starter'))).toThrow('starter is missing')
    expect(existsSync(missing)).toBe(false)
  })

  it('removes staging files if initialization fails', () => {
    const starter = join(directory, 'partial-starter')
    mkdirSync(starter)
    writeFileSync(join(starter, 'type-registry.yaml'), 'types: {}')
    expect(() => initializeVault(join(directory, 'vault'), starter)).toThrow()
    expect(readdirSync(directory)).toEqual(['partial-starter'])
  })
})

describe('host-independent CLI', () => {
  it('runs an adapter entry point through a symlink', () => {
    const script = join(directory, 'runtime.mjs')
    const target = join(directory, 'linked-vault')
    symlinkSync(join(ROOT, 'memory-vault-server', 'runtime.mjs'), script)
    const output = execFileSync(process.execPath, [script, 'init', '--vault', target], { env: process.env, encoding: 'utf8' })
    expect(JSON.parse(output)).toEqual({ path: target, created: true })
  })

  it('initializes explicitly without starting Python', async () => {
    const target = join(directory, 'vault')
    await runCli(['init', '--vault', target])
    expect(launch).not.toHaveBeenCalled()
    expect(process.stdout.write).toHaveBeenCalledWith(`${JSON.stringify({ path: target, created: true })}\n`)
  })

  it('serves a fresh single vault with no host services', async () => {
    const target = join(directory, 'vault')
    await runCli(['serve', '--vault', target])
    expect(process.env.MEMORY_PATH).toBe(target)
    expect(existsSync(join(target, 'type-registry.yaml'))).toBe(true)
    expect(launch).toHaveBeenCalledOnce()
    expect(process.stdout.write).not.toHaveBeenCalled()
  })

  it('uses the OS home when MEMORY_PATH is empty', async () => {
    await runCli(['init'])
    expect(process.env.MEMORY_PATH).toBe(join(directory, '.memories'))
  })

  it('never initializes a fallback vault when routing is configured', async () => {
    const registry = join(directory, 'missing.json')
    const workspace = join(directory, 'workspace')
    await runCli(['serve', '--registry', registry, '--workspace', workspace])
    expect(process.env.MEMORY_VAULTS_CONFIG).toBe(registry)
    expect(process.env.MEMORY_WORKSPACE).toBe(workspace)
    expect(existsSync(join(directory, '.memories'))).toBe(false)
    expect(launch).toHaveBeenCalledOnce()
  })

  it('keeps administration out of MCP and does not initialize a vault', async () => {
    await runCli(['admin', '--config', '/config.json', 'vault', 'list'])
    expect(launch).toHaveBeenCalledWith(expect.any(String), { script: 'cli.py', args: ['--config', '/config.json', 'vault', 'list'] })
    expect(readdirSync(directory)).toEqual([])
  })

  it.each([
    ['unknown'], ['serve', '--bad', 'value'], ['serve', '--vault'],
    ['serve', '--vault', '/one', '--vault', '/two'],
    ['serve', '--vault', '/vault', '--registry', '/registry.json'],
    ['init', '--registry', '/registry.json'], ['init', '--workspace', '/workspace'],
  ])('rejects invalid arguments %j', async (...args) => {
    await expect(runCli(args)).rejects.toThrow()
    expect(launch).not.toHaveBeenCalled()
    expect(readdirSync(directory)).toEqual([])
  })
})
