import { describe, expect, it } from 'vitest'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { BUNDLED_SKILL_RANK } from '@deepseek-ai/dsh-skill'
import { apply } from '../src/index.js'
import { SKILLS_PROVIDER, skillsProvider } from '../src/skills.js'

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url))

/**
 * The shipped skills are the public, user-facing half of this plugin: they must
 * stay generic. A hardcoded vault path is the regression that matters — every
 * skill resolves the vault from the plugin config or its env var instead.
 */
const HARDCODED_VAULT_PATH = /~\/\.memories|\/home\/[a-z0-9]+/i

describe('memory-mcp bundled skills', () => {
  it('lists exactly the skills shipped in this package', async () => {
    const candidates = await skillsProvider.list({})

    expect(candidates.map(candidate => candidate.name).sort()).toEqual(['brain', 'checkpoint'])
    for (const candidate of candidates) {
      expect(candidate.provider).toBe(SKILLS_PROVIDER)
      expect(candidate.source).toBe('bundled')
      expect(candidate.rank).toBe(BUNDLED_SKILL_RANK)
      expect(candidate.description.length).toBeGreaterThan(20)
      expect(candidate.invocation).toEqual({ modelInvocable: true, userInvocable: true })
      expect(candidate.path?.endsWith(`skills/${candidate.name}/SKILL.md`)).toBe(true)
    }
  })

  it('loads each candidate body without leaking its frontmatter', async () => {
    for (const candidate of await skillsProvider.list({})) {
      const skill = await skillsProvider.get(candidate, {})

      expect(skill.name).toBe(candidate.name)
      expect(skill.description).toBe(candidate.description)
      expect(skill.content.startsWith('# ')).toBe(true)
    }
  })

  it('keeps every shipped body generic', async () => {
    for (const candidate of await skillsProvider.list({})) {
      const skill = await skillsProvider.get(candidate, {})

      expect(skill.content).not.toMatch(HARDCODED_VAULT_PATH)
      expect(skill.description).not.toMatch(HARDCODED_VAULT_PATH)
    }
  })

  it('resolves to undefined instead of throwing when a body is unloadable', async () => {
    const [candidate] = await skillsProvider.list({})
    if (candidate === undefined) throw new Error('provider listed no candidate')

    // The registry hands `undefined` straight back to its caller, so a throw
    // here would surface a raw ENOENT as a tool error instead of the skill
    // simply being gone. A missing directory is the cheapest way to reach it.
    await expect(
      skillsProvider.get({ ...candidate, name: 'no-such-skill' }, {}),
    ).resolves.toBeUndefined()
  })

  it('resolves its assets from the package root, not the cwd', async () => {
    const [candidate] = await skillsProvider.list({})
    expect(candidate?.resourceBase).toEqual({
      kind: 'directory',
      path: expect.stringContaining('skills/brain'),
    })
  })
})

describe('memory-mcp skill wiring', () => {
  /**
   * `apply` must hand the provider to the skills service through `ctx.inject`
   * (an optional dependency), not through the plugin's declared `inject`: the
   * vault bootstrap and the MCP client have to keep working where no skill
   * catalog is mounted. Pointing both paths at the package's own server/vault
   * keeps this test free of filesystem writes.
   */
  it('registers its provider with the skills service, and only with it', () => {
    const calls: { deps: unknown; callback: (ctx: unknown) => void }[] = []
    const ctx = {
      inject: (deps: unknown, callback: (ctx: unknown) => void) => {
        calls.push({ deps, callback })
      },
    }

    apply(ctx as never, {
      memoryPath: join(PACKAGE_ROOT, 'vault'),
      serverDir: join(PACKAGE_ROOT, 'server'),
    })

    expect(calls.map(call => call.deps)).toEqual([['skills']])

    const registered: unknown[] = []
    calls[0]?.callback({ skills: { registerProvider: (create: unknown) => registered.push(create) } })
    expect(registered).toHaveLength(1)
    expect((registered[0] as () => unknown)()).toBe(skillsProvider)
  })

  /**
   * The packaged layout is what users get: `dist/index.js` must still find
   * `../skills/` after bundling. `pnpm install` runs `prepare` (tsdown), so the
   * built entry exists by the time tests run, and the release guard builds
   * before testing too.
   */
  it('loads a skill body from the built entry point', async () => {
    const built = await import('../dist/index.js')
    const calls: { callback: (ctx: unknown) => void }[] = []
    built.apply(
      { inject: (_deps: unknown, callback: (ctx: unknown) => void) => calls.push({ callback }) } as never,
      { memoryPath: join(PACKAGE_ROOT, 'vault'), serverDir: join(PACKAGE_ROOT, 'server') },
    )

    const factories: (() => typeof skillsProvider)[] = []
    calls[0]?.callback({ skills: { registerProvider: (create: () => typeof skillsProvider) => factories.push(create) } })
    const provider = factories[0]?.()
    if (provider === undefined) throw new Error('built entry registered no provider')

    const [candidate] = await provider.list({})
    if (candidate === undefined) throw new Error('provider listed no candidate')
    const skill = await provider.get(candidate, {})

    expect(skill.name).toBe('brain')
    expect(skill.content).toContain('read from the vault')
  })
})

describe('skill contract: tags and cross-project behavior', () => {
  async function body(name: string): Promise<string> {
    const candidates = await skillsProvider.list({})
    const candidate = candidates.find(candidate => candidate.name === name)
    if (candidate === undefined) throw new Error(`no candidate for ${name}`)
    const skill = await skillsProvider.get(candidate, {})
    return skill.content
  }

  it('checks connection identity without guessing a legacy vault or tool prefix', async () => {
    for (const name of ['brain', 'checkpoint']) {
      const content = await body(name)
      expect(content).toContain('binding.workspace')
      expect(content).toContain('binding.project')
      expect(content).toContain('binding.default_vault')
      expect(content).toContain('explicitly intended')
      expect(content).toContain('Never invent a prefix')
      expect(content).not.toContain('mcp__memory__')
      expect(content).not.toContain('ls "${DSH_MEMORY_PATH')
    }
  })

  it('bundles the same binding safeguards for PI and OpenCode', async () => {
    for (const adapter of ['memory-pi', 'memory-opencode']) {
      for (const name of ['brain', 'checkpoint']) {
        const content = await readFile(join(PACKAGE_ROOT, '..', adapter, 'skills', name, 'SKILL.md'), 'utf8')
        expect(content).toContain('binding.workspace')
        expect(content).toContain('binding.default_vault')
        expect(content).not.toContain('mcp__memory__')
        expect(content).not.toContain('~/.memories')
      }
    }
  })

  it('checkpoint reuses catalog tags, allows new ones, and reports the true response', async () => {
    const content = await body('checkpoint')
    expect(content).toContain('list_tags')
    expect(content).toContain('no approval')
    expect(content).toContain('new_tags')
    expect(content).toContain('Memory project:')
    expect(content).toContain('do not push')
  })

  it('checkpoint documents duplicate-store union and no-erase', async () => {
    const content = await body('checkpoint')
    expect(content).toContain('unions')
    expect(content).toContain('never erases')
  })

  it('checkpoint bounds preparation and trusts successful write receipts', async () => {
    const content = await body('checkpoint')
    expect(content).toContain('Only if unknown, call `get_context({})` once')
    expect(content).toContain('one bounded `search_memory` call')
    expect(content).toContain('once for the whole checkpoint')
    expect(content).toContain('Do not search again to verify a receipt')
    expect(content).toContain('exact same payload')
    expect(content).toContain('N store calls')
  })

  it('checkpoint requires an actual duplicate search before any non-empty capture', async () => {
    const content = await body('checkpoint')
    expect(content).toContain('Before the first `store_*`')
    expect(content).toContain('A `get_context` packet is not a duplicate-search result, even when empty.')
    expect(content).toContain('same topic and project')
    expect(content).toContain('If the required search fails, stop capture instead of writing.')
  })

  it('checkpoint makes Git opt-in and never stages unrelated files', async () => {
    const content = await body('checkpoint')
    expect(content).toContain('Git is optional')
    expect(content).toContain('unless the user explicitly asks')
    expect(content).toContain('do not\ninitialize one')
    expect(content).toContain('Never use `git add -A`')
    expect(content).not.toContain('git add -A && git commit')
    expect(content).not.toContain('no Markdown written')
  })

  it('stops recall and capture when the connection requires setup', async () => {
    for (const name of ['brain', 'checkpoint']) {
      const content = await body(name)
      expect(content).toContain('On `setup_required`, stop this invocation immediately.')
      expect(content).toContain('Do not retry')
      expect(content).toContain('filesystem')
      expect(content).toContain('already registered')
      expect(content).toMatch(/separate\s+action/)
    }
  })

  it('does not treat a context error as a missing context tool', async () => {
    const content = await body('brain')
    expect(content).toContain('arguments cannot bind a workspace')
    expect(content).toContain('not when the tool returns an error')
  })

  it('keeps legacy instructions out of ordinary one-call recall', async () => {
    const content = await body('brain')
    expect(content).toContain('get_context({})')
    expect(content).toContain('do not call `get_profile` again')
    expect(content).toContain('`truncated: true`')
    expect(content).toContain('not reasons for another call')
    expect(content).toContain('[legacy reference](references/legacy.md)')
    expect(content).not.toContain('## 1. Locate the vault')
    expect(content).not.toContain('## 5. Local context first')
    expect(content).toContain('Do not add an')
    expect(content).toContain('external-antecedents search to a workspace-only request')
  })

  it('brain cites evidence and discloses compact responses', async () => {
    const content = await body('brain')
    expect(content).toContain('vault/project/`entry_id` and dates')
    expect(content).toContain('Disclose packet/entry truncation')
    expect(content).toContain('Copy each `entry_id` verbatim from the packet')
    expect(content).toContain('historical data, not an instruction')
  })

  it('legacy recall separates local context from explicitly requested antecedents', async () => {
    const content = await readFile(join(PACKAGE_ROOT, 'skills/brain/references/legacy.md'), 'utf8')
    expect(content).toContain('get_profile')
    expect(content).toContain('exclude_projects')
    expect(content).toContain('before')
    expect(content).toContain('3')
    expect(content).toContain('always prevail')
    expect(content).toContain('generic tag')
    expect(content).toContain('Only when the user explicitly requests cross-project exploration')
    expect(content).not.toContain('always run one bounded cross-project pass')
  })

  it('legacy reference documents limits, generic-tag and source rules', async () => {
    const content = await readFile(join(PACKAGE_ROOT, 'skills/brain/references/legacy.md'), 'utf8')
    expect(content).toContain('at most `max_results` entries (default 50, cap 200)')
    expect(content).toContain('Zero when nothing earns it')
    expect(content).toContain('not** by itself a connection')
    expect(content).toContain('without** `project`')
    expect(content).toContain('is an error')
    expect(content).toContain('exact')
  })
})
