// Tests for the release guardrails. If these break, the publish workflow is
// lying about what it verified — so they run in CI on every push.
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  PACKAGES,
  REQUIRED_ADAPTER_FILES,
  REQUIRED_DSH_FILES,
  ROOT,
  SERVER_FILES,
  dirForTarballName,
  packageVersions,
  remoteTagIsAnnotated,
  requiredFilesFor,
  tagProblems,
  tarballProblems,
  versionProblems,
} from '../../../scripts/release-lib.mjs'

const run = (args, opts = {}) => {
  try {
    return {
      status: 0,
      stdout: execFileSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', ...opts }),
    }
  } catch (err) {
    return { status: err.status ?? 1, stdout: String(err.stdout ?? ''), stderr: String(err.stderr ?? '') }
  }
}

const RELEASE_CHECK = join(ROOT, 'scripts', 'release-check.mjs')

describe('version lockstep', () => {
  it('accepts two packages on the same version', () => {
    expect(versionProblems({ a: { version: '1.2.3' }, b: { version: '1.2.3' } })).toEqual([])
  })

  it('rejects packages that drifted apart', () => {
    const problems = versionProblems({ 'packages/a': { version: '1.2.3' }, 'packages/b': { version: '1.2.4' } })
    expect(problems).toHaveLength(1)
    expect(problems[0]).toContain('lockstep')
  })

  it('rejects a missing version', () => {
    expect(versionProblems({ a: {} })[0]).toContain('no version')
  })

  it('holds for the real tree', () => {
    const versions = packageVersions()
    expect(PACKAGES.length).toBeGreaterThan(1)
    expect(versions.map(([, v]) => v)).toEqual(versions.map(() => versions[0][1]))
    expect(versions[0][1]).toMatch(/^\d+\.\d+\.\d+$/)
  })
})

describe('tag matching', () => {
  it('accepts the matching tag', () => {
    expect(tagProblems('v1.2.3', '1.2.3')).toEqual([])
  })

  it('rejects a tag for another version', () => {
    expect(tagProblems('v1.2.4', '1.2.3')[0]).toContain('!= package.json version')
  })

  it('rejects a tag outside the v<semver> scheme', () => {
    expect(tagProblems('release-1.2.3', '1.2.3')[0]).toContain('scheme')
    expect(tagProblems(undefined, '1.2.3')[0]).toContain('scheme')
  })
})

describe('tarball contents', () => {
  const good = [...REQUIRED_DSH_FILES, ...Array.from({ length: 20 }, (_, i) => `package/vault/templates/t${i}.md`)]
  const adapterDir = PACKAGES.find((d) => requiredFilesFor(d) === REQUIRED_ADAPTER_FILES)
  const adapterGood = [
    ...REQUIRED_ADAPTER_FILES,
    ...Array.from({ length: 10 }, (_, i) => `package/skills/extra${i}/SKILL.md`),
  ]

  it('accepts a well-formed tarball', () => {
    expect(tarballProblems(good)).toEqual([])
  })

  it('requires the license in DSH and adapter tarballs', () => {
    for (const [files, dir] of [[good, 'packages/memory-mcp'], [adapterGood, adapterDir]] as const) {
      expect(tarballProblems(files.filter((f) => f !== 'package/LICENSE'), dir)).toContain('missing required file: package/LICENSE')
    }
  })

  it('rejects a bundle that lost the server (the 0.1.0 failure)', () => {
    const problems = tarballProblems(good.filter((f) => !f.startsWith('package/server/')))
    expect(problems.some((p) => p.includes('missing required file'))).toBe(true)
  })

  it('rejects vault data leaking into the package', () => {
    for (const leak of [
      'package/projects/x/decisions/a.md', 'package/memory.db', 'package/logs/x.log',
      'package/server/benchmarks/results/parity-baseline.json', 'package/server/test_retrieval_caches.py',
    ]) {
      expect(tarballProblems([...good, leak]).some((p) => p.includes('forbidden'))).toBe(true)
    }
  })

  it('bundles only the server files needed in production', () => {
    const transient = new Set(['.venv', '.venv-pip', '.venv-pip.lock', '.venv-pip.repair', '.venv-pip.old', '__pycache__'])
    for (const dir of PACKAGES) {
      expect(readdirSync(join(ROOT, dir, 'server')).filter(name => !transient.has(name)).sort(), dir).toEqual([...SERVER_FILES, '.npmignore'].sort())
      expect(readFileSync(join(ROOT, dir, 'server', '.npmignore'), 'utf8')).toBe(readFileSync(join(ROOT, 'memory-vault-server', '.npmignore'), 'utf8'))
    }
  })

  it('rejects build residue', () => {
    for (const junk of [
      'package/server/__pycache__/x.pyc',
      'package/server/.venv/bin/python',
      'package/server/.venv-pip/bin/python',
      'package/server/.venv-pip.lock',
      'package/server/.venv-pip.repair/x',
      'package/server/.venv-pip.old/x',
    ]) {
      expect(tarballProblems([...good, junk]).some((p) => p.includes('forbidden'))).toBe(true)
    }
  })

  it('requires the pip fallback helper in server tarballs', () => {
    expect(tarballProblems(good.filter((f) => f !== 'package/server/pip_bootstrap.py')).some((p) =>
      p.includes('missing required file: package/server/pip_bootstrap.py'),
    )).toBe(true)
  })

  it('is not fooled by a file that merely mentions node_modules', () => {
    expect(tarballProblems([...good, 'package/dist/node_modules.js'])).toEqual([])
  })

  it('rejects a suspiciously small tarball', () => {
    expect(tarballProblems(REQUIRED_DSH_FILES).some((p) => p.includes('expected >='))).toBe(true)
  })

  it('accepts a well-formed adapter tarball and demands its skills', () => {
    expect(tarballProblems(adapterGood, adapterDir)).toEqual([])
    const noSkills = adapterGood.filter((f) => !f.startsWith('package/skills/'))
    expect(tarballProblems(noSkills, adapterDir).some((p) => p.includes('missing required file'))).toBe(true)
  })

  it('maps a tarball file name back to its package directory', () => {
    for (const dir of PACKAGES) {
      const name = JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8')).name.replace('@', '').replace('/', '-')
      expect(dirForTarballName(`/tmp/dist-tarballs/${name}-0.3.0.tgz`)).toBe(dir)
    }
    expect(dirForTarballName('luisarg-unknown-1.0.0.tgz')).toBeNull()
  })
})

describe('release-check CLI', () => {
  it('passes on the current tree', () => {
    const result = run([RELEASE_CHECK])
    expect(result.stdout).toContain('release-check: OK')
  })

  it('fails when the tag does not match the version', () => {
    const result = run([RELEASE_CHECK, '--tag', 'v9.9.9'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('!= package.json version')
  })

  it('fails on a tag that is not in this repository', () => {
    const result = run([RELEASE_CHECK, '--tag', 'v0.1.903'])
    expect(result.status).toBe(1)
    // Names the offending tag, whichever check rejected it first, and never
    // claims success on stderr.
    expect(result.stderr).toContain('v0.1.903')
    expect(result.stdout).not.toContain('release-check: OK')
  })

  it('reports one clear reason on a version mismatch', () => {
    const result = run([RELEASE_CHECK, '--tag', 'v0.1.1003'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('!= package.json version')
    expect(result.stdout).not.toContain('release-check: OK')
  })

  it('rejects a malformed --bump argument before writing anything', () => {
    const result = run([RELEASE_CHECK, '--bump', 'not-a-version'])
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('major.minor.patch')
  })
})

describe('bundle-assets call sites', () => {
  // Regression guard for the race CI caught: bundle-assets.mjs does
  // rmSync+cpSync on the same two target directories, so two concurrent
  // invocations (one per package `prepare`) produced
  // "ENOENT: chmod .../server" and "ENOTEMPTY". The fix was to call it once
  // from the root build instead of from both packages. This asserts the single
  // call site — the part that actually keeps the race from happening — and that
  // the script still serializes if something calls it twice (the lock).
  it('is invoked only by the root build, not by each package', () => {
    const rootScripts = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).scripts
    // The root build is the single call site, through its own `bundle` script.
    expect(rootScripts.build).toContain('pnpm bundle')
    expect(rootScripts.bundle).toContain('bundle-assets.mjs')

    for (const pkg of PACKAGES) {
      const scripts = JSON.parse(readFileSync(join(ROOT, pkg, 'package.json'), 'utf8')).scripts
      expect(scripts.prepare ?? '', `${pkg} prepare must not bundle`).not.toContain('bundle-assets')
      for (const [name, cmd] of Object.entries(scripts)) {
        expect(cmd, `${pkg}:${name}`).not.toContain('bundle-assets')
      }
    }
  })
})

describe('bundled adapter skills', () => {
  // These files are generated artifacts (`pnpm bundle`), not tracked by hand.
  // That is why the skill-name assertions live here instead of in the
  // canonical SKILL.md sources: a stale bundle should fail CI after the root
  // build rather than silently shipping the wrong server name. The check is
  // deliberately cheap and reads only the generated files.
  const adapterSkills = [
    { pkg: 'packages/memory-pi', prefix: 'mcp__memory-server__*' },
    { pkg: 'packages/memory-opencode', prefix: 'memory-server_*' },
  ]

  it('ships legacy recall as a separate, optional skill reference', () => {
    for (const { pkg } of adapterSkills) {
      const skill = readFileSync(join(ROOT, pkg, 'skills/brain/SKILL.md'), 'utf8')
      const legacy = readFileSync(join(ROOT, pkg, 'skills/brain/references/legacy.md'), 'utf8')
      expect(skill).toContain('[legacy reference](references/legacy.md)')
      expect(skill).not.toContain('## 1. Locate the vault')
      expect(legacy).toContain('Only when the user explicitly requests cross-project exploration')
      expect(legacy).not.toContain('mcp__memory__')
      expect(legacy).not.toContain('named `memory`')
    }
  })

  it('generates every adapter skill with that adapter\'s server name and prefix', () => {
    for (const { pkg, prefix } of adapterSkills) {
      const skillsDir = join(ROOT, pkg, 'skills')
      const skillFiles = existsSync(skillsDir)
        ? readdirSync(skillsDir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => join(skillsDir, entry.name, 'SKILL.md'))
          .filter((file) => existsSync(file))
        : []
      expect(skillFiles.length, `${pkg}: run pnpm bundle first`).toBeGreaterThan(0)
      for (const file of skillFiles) {
        const text = readFileSync(file, 'utf8')
        expect(text, `${file} still carries the DSH name`).not.toContain('named `memory`')
        expect(text, `${file} still carries the DSH prefix`).not.toContain('mcp__memory__')
        if (text.includes('plugin\'s tools')) {
          expect(text, `${file} should name memory-server`).toContain('named `memory-server`')
          expect(text, `${file} should use the adapter prefix`).toContain(prefix)
          if (pkg.endsWith('memory-opencode')) {
            expect(text, `${file} still carries the PI prefix`).not.toContain('mcp__memory-server__')
          }
        }
      }
    }
  })
})

describe('published entry points', () => {
  // tsdown 0.23 began emitting index.mjs + index.d.mts (fixedExtension defaults
  // to true on platform "node"), while package.json kept pointing at
  // index.js + index.d.ts. Every check stayed green because nothing ever loaded
  // the built package; the published plugin was simply unresolvable. Build first
  // (pnpm test runs after pnpm -r build in CI), then assert the paths are real.
  const readPkg = (dir) => JSON.parse(readFileSync(join(ROOT, dir, 'package.json'), 'utf8'))

  it('declares main/exports paths that exist on disk', () => {
    for (const dir of PACKAGES) {
      const pkg = readPkg(dir)
      expect(pkg.type, `${dir} must be ESM so the .js output is a module`).toBe('module')
      // types are optional: the adapters ship plain ESM with no build step.
      const declared = [pkg.main, pkg.exports?.['.']?.default, pkg.exports?.['.']?.types, ...Object.values(pkg.bin ?? {})].filter(Boolean)
      expect(declared.length, `${dir} has no entry points`).toBeGreaterThan(0)
      for (const rel of declared) {
        expect(rel, `${dir} declares no path`).toBeTruthy()
        expect(existsSync(join(ROOT, dir, rel)), `${dir}: ${rel} is missing after build`).toBe(true)
      }
    }
  })

  /**
   * The exact published surface, per package: `inject` is how cordis learns a
   * plugin's required services, so dropping it from the entry quietly turns the
   * declaration into dead code — memory-auto shipped that way until now.
   */
  const EXPORT_SURFACE = {
    'packages/memory-mcp': ['Config', 'apply', 'name'],
    'packages/memory-auto': ['Config', 'apply', 'inject', 'name'],
    'packages/memory-pi': ['default'],
    'packages/memory-opencode': ['default'],
  }

  it('built output is importable and exports the plugin surface', async () => {
    for (const dir of PACKAGES) {
      const pkg = readPkg(dir)
      if (dir === 'packages/memory-server') {
        expect(pkg.bin).toEqual({ 'memory-vault': 'bin/memory-vault.mjs' })
        expect(pkg.dependencies).toBeUndefined()
        expect(pkg.peerDependencies).toBeUndefined()
        continue
      }
      const mod = await import(pathToFileURL(join(ROOT, dir, pkg.exports['.'].default)).href)
      expect(Object.keys(mod).sort(), `${dir} export surface changed`).toEqual(EXPORT_SURFACE[dir])
    }
  })
})

describe('annotated tag detection', () => {
  // The guard asks the *remote* whether the tag is annotated, because a shallow
  // CI checkout can hold the tag ref without the annotated tag object. This
  // covers both answers without touching the real repository.
  const bare = join(tmpdir(), `memtag-remote-${process.pid}.git`)
  const work = join(tmpdir(), `memtag-work-${process.pid}`)
  const gitIn = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  // A CI runner has no git identity, and `git tag -a` insists on one for the
  // tagger. Set it on the fixture repo rather than trusting the environment.
  const IDENT = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid']

  beforeAll(() => {
    rmSync(work, { recursive: true, force: true })
    rmSync(bare, { recursive: true, force: true })
    execFileSync('git', ['init', '-q', '--bare', bare])
    execFileSync('git', ['init', '-q', work])
    mkdirSync(join(work, 'scripts'))
    for (const script of ['release-check.mjs', 'release-lib.mjs']) {
      copyFileSync(join(ROOT, 'scripts', script), join(work, 'scripts', script))
    }
    for (const dir of PACKAGES) {
      mkdirSync(join(work, dir), { recursive: true })
      writeFileSync(join(work, dir, 'package.json'), JSON.stringify({ version: '9.9.10' }))
    }
    gitIn(work, 'add', '.')
    gitIn(work, ...IDENT, 'commit', '-qm', 'init')
    gitIn(work, 'remote', 'add', 'origin', bare)
    gitIn(work, 'tag', 'v9.9.9')
    gitIn(work, ...IDENT, 'tag', '-a', 'v9.9.10', '-m', 'annotated')
    gitIn(work, 'push', '-q', 'origin', 'HEAD:main', '--tags')
  })

  afterAll(() => {
    rmSync(work, { recursive: true, force: true })
    rmSync(bare, { recursive: true, force: true })
  })

  it('detects an annotated tag on the remote', () => {
    expect(remoteTagIsAnnotated(work, 'v9.9.10', gitIn)).toBe(true)
  })

  it('detects a lightweight tag on the remote', () => {
    expect(remoteTagIsAnnotated(work, 'v9.9.9', gitIn)).toBe(false)
  })

  it('returns null when there is no origin to ask', () => {
    expect(remoteTagIsAnnotated(bare, 'v9.9.10', gitIn)).toBeNull()
  })

  it('requires strict publishing to run from the tagged commit', () => {
    const args = [join(work, 'scripts', 'release-check.mjs'), '--tag', 'v9.9.10', '--strict']
    expect(run(args).status).toBe(0)
    gitIn(work, ...IDENT, 'commit', '--allow-empty', '-qm', 'another commit with the same version')
    const result = run(args)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('not HEAD; check out v9.9.10 before publishing')
  })
})

describe('workflow wiring', () => {
  it('packs every release package without a fixed artifact count', () => {
    const text = readFileSync(join(ROOT, '.github/workflows/publish.yml'), 'utf8')
    const script = text.match(/      - name: Pack\n        run: \|\n([\s\S]*?)\n      # The tarball/)?.[1]
    expect(script).toBeDefined()
    const directory = mkdtempSync(join(tmpdir(), 'memory-release-pack-'))
    try {
      mkdirSync(join(directory, 'scripts'))
      copyFileSync(join(ROOT, 'scripts/release-lib.mjs'), join(directory, 'scripts/release-lib.mjs'))
      for (const packageDirectory of PACKAGES) mkdirSync(join(directory, packageDirectory), { recursive: true })
      execFileSync('bash', ['-e', '-c', `npm() { touch "$4/$(basename "$PWD").tgz"; }\n${script}`], { cwd: directory })
      expect(readdirSync(join(directory, 'dist-tarballs')).sort()).toEqual(
        PACKAGES.map(packageDirectory => `${packageDirectory.split('/').at(-1)}.tgz`).sort(),
      )
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  it('publishes on version tags from a pinned workflow', () => {
    const publish = join(ROOT, '.github', 'workflows', 'publish.yml')
    expect(existsSync(publish)).toBe(true)
    const text = execFileSync('cat', [publish], { encoding: 'utf8' })
    expect(text).toContain('- "v*"')
    expect(text).toContain('id-token: write')
    expect(text).toContain('scripts/release-check.mjs')
    expect(text).toContain('scripts/check-tarball.mjs')
    // `pnpm -r build` does NOT run the root build, so the bundling step must be
    // explicit. Without it the tarballs ship 8 files and no server — which the
    // tarball guard then catches, after a wasted run.
    expect(text).toContain('pnpm bundle')
    // Every action must be pinned to a 40-char SHA, never a moving tag.
    for (const line of text.split('\n').filter((l) => l.includes('uses:'))) {
      expect(line).toMatch(/uses:\s+\S+@[0-9a-f]{40}/)
    }
  })

  it('keeps every workflow action pinned and least-privilege', () => {
    for (const file of ['ci.yml', 'publish.yml', 'security.yml']) {
      const text = execFileSync('cat', [join(ROOT, '.github', 'workflows', file)], { encoding: 'utf8' })
      expect(text).toMatch(/^permissions:/m)
      for (const line of text.split('\n').filter((l) => l.includes('uses:'))) {
        expect(line, `${file}: ${line}`).toMatch(/uses:\s+\S+@[0-9a-f]{40}/)
      }
    }
  })
})
