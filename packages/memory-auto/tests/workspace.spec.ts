import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { workspaceBinding } from '../src/workspace.js'
import { validateEntries } from '../src/pure.js'
import { writeEntries } from '../src/digest.js'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

describe('fixed workspace routing', () => {
  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'mem-binding-'))
    roots.push(root)
    const workspace = join(root, 'workspace')
    mkdirSync(workspace)
    const configPath = join(root, 'vaults.json')
    const config = { version: 1, vaults: { personal: { path: root, description: 'Personal scope' } },
      workspaces: { [realpathSync(workspace)]: { project: 'explicit/project', default_vault: 'personal',
        read_vaults: ['personal'], write_vaults: ['personal'] } } }
    writeFileSync(configPath, JSON.stringify(config))
    return { root, workspace, configPath, config }
  }

  it('uses the explicit binding and fingerprints changes', () => {
    const { workspace, configPath, config } = fixture()
    const binding = workspaceBinding(configPath, workspace)
    expect(binding.project).toBe('explicit/project')
    expect(binding.scope).toBe('Personal scope')
    config.workspaces[realpathSync(workspace)].project = 'another'
    writeFileSync(configPath, JSON.stringify(config))
    expect(workspaceBinding(configPath, workspace).fingerprint).not.toBe(binding.fingerprint)
  })

  it('does not infer an unbound workspace or accept missing write rights', () => {
    const { root, workspace, configPath, config } = fixture()
    expect(() => workspaceBinding(configPath, root)).toThrow('setup_required')
    config.workspaces[realpathSync(workspace)].write_vaults = []
    writeFileSync(configPath, JSON.stringify(config))
    expect(() => workspaceBinding(configPath, workspace)).toThrow('Invalid workspace binding')
  })

  it('never silently drops a routing conflict or writes a conflicted batch', async () => {
    const entries = validateEntries([{ entry_type: 'fact', content: 'Needs confirmation', routing_conflict: true }])
    expect(entries[0].routing_conflict).toBe(true)
    let calls = 0
    const client = { callTool: async () => { calls += 1 }, close: async () => {} }
    expect(await writeEntries(client, 'project', entries)).toEqual({ upserted: 0, failed: 1, newTags: [] })
    expect(calls).toBe(0)
    expect(validateEntries([{ entry_type: 'fact', content: 'Other vault', vault_id: 'work' }])[0].routing_conflict).toBe(true)
    expect(() => validateEntries([{ entry_type: 'fact', content: 'Malformed', routing_conflict: 'yes' }])).toThrow()
  })
})
