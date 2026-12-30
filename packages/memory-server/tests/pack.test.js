import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'

it('excludes runtime environments, locks and caches even inside the npm files allowlist', () => {
  const directory = mkdtempSync(join(tmpdir(), 'memory-pack-'))
  const server = join(directory, 'server')
  mkdirSync(server)
  try {
    writeFileSync(join(directory, 'package.json'), JSON.stringify({ name: 'memory-pack-fixture', version: '0.0.0', files: ['server/'] }))
    copyFileSync(fileURLToPath(new URL('../../../memory-vault-server/.npmignore', import.meta.url)), join(server, '.npmignore'))
    writeFileSync(join(server, 'runtime.mjs'), 'export {}\n')
    writeFileSync(join(server, '.venv-pip.lock'), 'temporary lock')
    for (const name of ['.venv', '.venv-pip', '.venv-pip.repair', '.venv-pip.old', '__pycache__']) {
      mkdirSync(join(server, name))
      writeFileSync(join(server, name, 'temporary.pyc'), 'must not ship')
    }
    const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: directory,
      encoding: 'utf8',
      env: { ...process.env, HOME: directory, USERPROFILE: directory, NPM_CONFIG_CACHE: join(directory, 'npm-cache') },
    })
    const packed = JSON.parse(output)
    const metadata = Array.isArray(packed) ? packed[0] : packed['memory-pack-fixture']
    const files = metadata.files.map(file => file.path).sort()
    expect(files).toEqual(['package.json', 'server/runtime.mjs'])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}, 15000)
