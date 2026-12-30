// Launcher runner selection and the isolated pip fallback bootstrap.
// Integration cases copy the launcher under test into temporary directories
// and put fake uv/python executables first on PATH. No network, no real uv, no
// real pip install, no live vault.
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { resolveRunner, runTracked } from '../../../memory-vault-server/launcher.mjs'

const LAUNCHER = fileURLToPath(new URL('../../../memory-vault-server/launcher.mjs', import.meta.url))
const HELPER = fileURLToPath(new URL('../../../memory-vault-server/pip_bootstrap.py', import.meta.url))
const NODE = process.execPath
const POSIX = process.platform !== 'win32'
const REAL_PYTHON =
  POSIX && spawnSync('python3', ['-c', 'print("ok")'], { encoding: 'utf8' }).stdout.trim() === 'ok'
const SYSTEM_PYTHON = POSIX ? spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim() || '/usr/bin/python3' : 'python3'

describe('vault server launcher — runner selection', () => {
  it('uses `uv run` after a successful uv preflight', () => {
    expect(resolveRunner(true, '/srv')).toEqual({
      command: 'uv',
      args: ['run', '--no-sync', '--directory', '/srv', 'python', 'server.py'],
    })
  })

  it('uses the separate pip venv python on posix', () => {
    expect(resolveRunner(false, '/srv', 'linux')).toEqual({
      command: '/srv/.venv-pip/bin/python',
      args: ['server.py'],
    })
  })

  it('uses the separate pip venv python on win32', () => {
    expect(resolveRunner(false, 'C:\\srv', 'win32')).toEqual({
      command: join('C:\\srv', '.venv-pip/Scripts/python.exe'),
      args: ['server.py'],
    })
  })

  it('never points the pip fallback at the uv-managed .venv', () => {
    expect(resolveRunner(false, '/srv', 'linux').command).not.toContain('/.venv/')
  })

  it('reports a non-zero tracked child without aborting', async () => {
    const result = await runTracked(
      NODE,
      ['-e', 'process.exit(7)'],
      { cwd: '/tmp', env: process.env, stdio: ['ignore', 'ignore', 'ignore'] },
    )
    expect(result).toEqual({ aborted: false, code: 7, signal: null })
  })

  it('reports a missing tracked executable as an error', async () => {
    const result = await runTracked(
      join(tmpdir(), 'definitely-missing-memory-vault-command'),
      [],
      { cwd: '/tmp', env: process.env, stdio: ['ignore', 'ignore', 'ignore'] },
    )
    expect(result.aborted).toBe(false)
    expect(result.code).toBeNull()
    expect(result.error).toBeInstanceOf(Error)
  })

})

/** A small self-contained Node fake for the server venv's python. */
const VENV_PYTHON_SOURCE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const appendFileSync = fs.appendFileSync;
const existsSync = fs.existsSync;
const writeFileSync = fs.writeFileSync;
const argv = process.argv.slice(2);
const own = process.argv[1];
const venv = path.dirname(path.dirname(own));
const dir = path.dirname(venv);
const log = (entry) => appendFileSync(path.join(dir, 'bootstrap-events.log'), JSON.stringify(entry) + '\\n');
if (argv[0] === '-c' && argv[1] === 'import mcp, yaml') {
  process.exit(existsSync(path.join(venv, '.deps-ok')) ? 0 : 1);
}
if (argv[0] === '-c' && argv[1] === 'import sys') process.exit(0);
if (argv[0] === '-m' && argv[1] === 'pip') {
  log(['pip', ...argv.slice(2)]);
  if (existsSync(path.join(dir, 'pip-slow'))) {
    process.on('SIGTERM', () => process.exit(143));
    for (;;) {}
  }
  if (existsSync(path.join(dir, 'pip-fail'))) process.exit(7);
  fs.writeFileSync(path.join(venv, '.deps-ok'), '1');
  process.exit(0);
}
if (argv[0] === 'server.py') {
  log(['server', 'pip']);
  process.stdin.setEncoding('utf8');
  let buf = '';
  let answered = 0;
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { server: 'pip' } }) + '\\n');
      answered += 1;
    }
  });
  process.stdin.on('end', () => setTimeout(() => process.exit(0), answered ? 20 : 0));
  return;
}
process.exit(0);
`

function writeExecutable(path: string, text: string) {
  writeFileSync(path, text, { mode: 0o755 })
  chmodSync(path, 0o755)
}

const roots: string[] = []
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

function makeEnv(opts: {
  uv?: { sync?: number; run?: number; runOutput?: boolean } | null
  python3?: 'real' | 'missing' | 'venv-fail'
  venvDelayMs?: number
} = {}) {
  const root = mkdtempSync(join(tmpdir(), 'memory-launcher-'))
  roots.push(root)
  const dir = join(root, 'srv')
  const bin = join(root, 'bin')
  mkdirSync(dir, { recursive: true })
  mkdirSync(bin, { recursive: true })
  copyFileSync(LAUNCHER, join(dir, 'launcher.mjs'))
  copyFileSync(HELPER, join(dir, 'pip_bootstrap.py'))
  writeFileSync(join(dir, 'requirements.txt'), 'mcp>=1.2.0\nPyYAML>=6.0\n')
  writeFileSync(join(dir, 'server.py'), '# fake server\n')
  writeFileSync(join(dir, 'uv.lock'), 'version = 1\n')
  writeFileSync(join(root, 'healthy-python.js'), VENV_PYTHON_SOURCE)
  writeFileSync(join(root, 'broken-python.js'), '#!/bin/sh\nexit 3\n')
  chmodSync(join(root, 'healthy-python.js'), 0o755)
  chmodSync(join(root, 'broken-python.js'), 0o755)

  const uv = opts.uv ?? null
  if (uv) {
    const uvScript = `#!/usr/bin/env node

const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(root, 'uv-events.log'))}, JSON.stringify(argv) + '\\n');
if (argv[0] === 'sync') process.exit(${uv.sync ?? 0});
if (argv[0] === 'run') {
  fs.writeFileSync(${JSON.stringify(join(root, 'workspace-env.json'))}, JSON.stringify({ workspace: process.env.MEMORY_WORKSPACE, cwd: process.cwd() }));
  const code = ${uv.run ?? 0};
  if (code !== 0) {
    ${uv.runOutput ? "process.stdout.write('partial-json-rpc\\n');" : ''}
    process.exit(code);
  }
  process.stdin.setEncoding('utf8');
  let buf = '';
  let answered = 0;
  process.stdin.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\\n');
    buf = lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { server: 'uv' } }) + '\\n');
      answered += 1;
    }
  });
  process.stdin.on('end', () => setTimeout(() => process.exit(0), answered ? 20 : 0));
  return;
}
process.exit(0);
`
    writeExecutable(join(bin, 'uv'), uvScript)
  }

  if (opts.python3 !== 'missing') {
    writeExecutable(
      join(bin, 'python3'),
      `#!/bin/sh
if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then
  ${opts.python3 === 'venv-fail' ? 'exit 9' : ''}
  echo "venv $3" >> ${JSON.stringify(join(dir, 'bootstrap-events.log'))}
  ${opts.venvDelayMs ? `sleep ${opts.venvDelayMs / 1000}` : 'true'}
  mkdir -p "$3/bin"
  if [ -f ${JSON.stringify(join(dir, 'venv-broken'))} ]; then
    cp ${JSON.stringify(join(root, 'broken-python.js'))} "$3/bin/python"
  else
    cp ${JSON.stringify(join(root, 'healthy-python.js'))} "$3/bin/python"
  fi
  chmod +x "$3/bin/python"
  exit 0
fi
exec ${JSON.stringify(SYSTEM_PYTHON)} "$@"
`,
    )
  }
  return { root, dir, bin }
}

/** Minimal PATH containing only the Node directory plus safe system tools. */
function spawnLauncher(env: { root: string; dir: string; bin: string }, extraEnv: Record<string, string> = {}, cwd = env.dir) {
  return spawn(NODE, [join(env.dir, 'launcher.mjs')], {
    cwd,
    env: { ...process.env, PATH: `${env.bin}:${process.env.PATH ?? ''}`, ...extraEnv },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
}

function capture(proc: ReturnType<typeof spawnLauncher>) {
  let stdout = ''
  let stderr = ''
  proc.stdout?.on('data', (d) => {
    stdout += String(d)
  })
  proc.stderr?.on('data', (d) => {
    stderr += String(d)
  })
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
    proc.on('error', reject)
    proc.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }))
  })
  const send = (input = '{"jsonrpc":"2.0","id":1,"method":"ping"}\n') => {
    proc.stdin?.write(input)
    proc.stdin?.end()
  }
  return { done, send }
}

async function collect(
  proc: ReturnType<typeof spawnLauncher>,
  input = '{"jsonrpc":"2.0","id":1,"method":"ping"}\n',
) {
  const pending = capture(proc)
  pending.send(input)
  return pending.done
}

describe.skipIf(!POSIX || !REAL_PYTHON)('vault server launcher — isolated fake integration', () => {
  it('pins the caller workspace before running the server in its own directory', async () => {
    const env = makeEnv({ uv: { sync: 0 } })
    const workspace = join(env.root, 'project')
    mkdirSync(workspace)
    const result = await collect(spawnLauncher(env, {
      MEMORY_VAULTS_CONFIG: join(env.root, 'vaults.json'), MEMORY_WORKSPACE: '',
    }, workspace))
    expect(result.code).toBe(0)
    expect(JSON.parse(readFileSync(join(env.root, 'workspace-env.json'), 'utf8'))).toEqual({
      workspace, cwd: env.dir,
    })
  })

  it('keeps an explicitly pinned workspace unchanged', async () => {
    const env = makeEnv({ uv: { sync: 0 } })
    const workspace = join(env.root, 'explicit-project')
    const result = await collect(spawnLauncher(env, {
      MEMORY_VAULTS_CONFIG: join(env.root, 'vaults.json'), MEMORY_WORKSPACE: workspace,
    }))
    expect(result.code).toBe(0)
    expect(JSON.parse(readFileSync(join(env.root, 'workspace-env.json'), 'utf8')).workspace).toBe(workspace)
  })

  it('starts under uv after sync succeeds and keeps diagnostics off stdout', async () => {
    const env = makeEnv({ uv: { sync: 0 } })
    const result = await collect(spawnLauncher(env))
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout.trim())).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: { server: 'uv' },
    })
    const events = readFileSync(join(env.root, 'uv-events.log'), 'utf8')
    expect(events).toContain(`"sync","--locked","--directory","${env.dir}"`)
    expect(events).toContain('"run","--no-sync","--directory"')
    expect(existsSync(join(env.dir, '.venv-pip'))).toBe(false)
  })

  it('falls back to the pip venv when uv sync fails', async () => {
    const env = makeEnv({ uv: { sync: 2 } })
    const result = await collect(spawnLauncher(env))
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout.trim()).result.server).toBe('pip')
    expect(result.stderr).toContain('uv preflight failed')
    expect(existsSync(join(env.dir, '.venv-pip', 'bin', 'python'))).toBe(true)
  })

  it('falls back when uv is absent and uses .venv-pip, not .venv', async () => {
    const env = makeEnv({ uv: null })
    const result = await collect(spawnLauncher(env))
    expect(result.code).toBe(0)
    expect(result.stdout.trim()).toBe('{"jsonrpc":"2.0","id":1,"result":{"server":"pip"}}')
    const events = readFileSync(join(env.dir, 'bootstrap-events.log'), 'utf8')
    expect(events.match(/^venv /gm)?.length).toBe(1)
    expect(events.match(/^\["pip"/gm)?.length).toBe(1)
    expect(existsSync(join(env.dir, '.venv'))).toBe(false)
  })

  it('serializes concurrent starts: one venv/pip, all four servers answer', async () => {
    const env = makeEnv({ uv: null, venvDelayMs: 250 })
    const results = await Promise.all([0, 1, 2, 3].map(() => collect(spawnLauncher(env))))
    for (const result of results) {
      expect(result.code).toBe(0)
      expect(result.stdout).toBe('{"jsonrpc":"2.0","id":1,"result":{"server":"pip"}}\n')
    }
    const events = readFileSync(join(env.dir, 'bootstrap-events.log'), 'utf8')
    expect(events.match(/^venv /gm)?.length).toBe(1)
    expect(events.match(/^\["pip"/gm)?.length).toBe(1)
    expect(events.match(/"server","pip"/g)?.length).toBe(4)
  })

  it('repairs a broken partial .venv-pip and retries the failed bootstrap', async () => {
    const env = makeEnv({ uv: null })
    mkdirSync(join(env.dir, '.venv-pip', 'bin'), { recursive: true })
    writeExecutable(join(env.dir, '.venv-pip', 'bin', 'python'), '#!/bin/sh\nexit 3\n')
    const result = await collect(spawnLauncher(env))
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('broken')
    expect(readFileSync(join(env.dir, '.venv-pip', '.deps-ok'), 'utf8')).toBe('1')
  })

  it('repairs a missing-deps .venv-pip with one pip install and then starts', async () => {
    const env = makeEnv({ uv: null })
    mkdirSync(join(env.dir, '.venv-pip', 'bin'), { recursive: true })
    writeExecutable(join(env.dir, '.venv-pip', 'bin', 'python'), VENV_PYTHON_SOURCE)
    const result = await collect(spawnLauncher(env))
    expect(result.code).toBe(0)
    const ev = readFileSync(join(env.dir, 'bootstrap-events.log'), 'utf8')
    expect(ev.match(/^\["pip"/gm)?.length).toBe(1)
  })

  it('refreshes an importable pip venv when the bundled requirements change', async () => {
    const env = makeEnv({ uv: null })
    expect((await collect(spawnLauncher(env))).code).toBe(0)
    writeFileSync(join(env.dir, 'requirements.txt'), 'mcp>=2.2.0,<3\nPyYAML>=6.0\n')
    expect((await collect(spawnLauncher(env))).code).toBe(0)
    expect((await collect(spawnLauncher(env))).code).toBe(0)
    const events = readFileSync(join(env.dir, 'bootstrap-events.log'), 'utf8')
    expect(events.match(/^venv /gm)?.length).toBe(1)
    expect(events.match(/^\["pip"/gm)?.length).toBe(2)
  })

  it('recovers from a pip failure on the next run without spawning a server', async () => {
    const env = makeEnv({ uv: null })
    writeFileSync(join(env.dir, 'pip-fail'), '1')
    const failed = await collect(spawnLauncher(env))
    expect(failed.code).toBe(1)
    expect(failed.stdout).toBe('')
    expect(failed.stderr).toContain('pip install failed')
    expect(readFileSync(join(env.dir, 'bootstrap-events.log'), 'utf8')).not.toContain('"server"')
    rmSync(join(env.dir, 'pip-fail'))
    const ok = await collect(spawnLauncher(env))
    expect(ok.code).toBe(0)
    expect(JSON.parse(ok.stdout.trim()).result.server).toBe('pip')
  })

  it('bounds a hanging pip install and does not retain the fallback lock', async () => {
    const env = makeEnv({ uv: null })
    mkdirSync(join(env.dir, '.venv-pip', 'bin'), { recursive: true })
    writeExecutable(join(env.dir, '.venv-pip', 'bin', 'python'), VENV_PYTHON_SOURCE)
    writeFileSync(join(env.dir, 'pip-slow'), '1')
    // No public timeout knob: exercise the helper directly with its internal
    // parameter so the default stays a fixed 300s/120s limit.
    const probe = join(env.dir, 'timeout_probe.py')
    writeFileSync(
      probe,
      `from pathlib import Path\n` +
        `import sys\n` +
        `sys.path.insert(0, str(Path(__file__).resolve().parent))\n` +
        `import pip_bootstrap\n` +
        `raise SystemExit(pip_bootstrap.bootstrap(Path(__file__).resolve().parent, pip_timeout=1.0, venv_timeout=1.0))\n`,
    )
    const result = spawnSync(SYSTEM_PYTHON, [probe], { cwd: env.dir, encoding: 'utf8', timeout: 10_000 })
    expect(result.status).toBe(1)
    expect(result.error).toBeUndefined()
    expect(result.stderr).toContain('timed out')
    expect(result.stdout).toBe('')
    expect(readFileSync(join(env.dir, 'bootstrap-events.log'), 'utf8')).not.toContain('"server"')
    rmSync(join(env.dir, 'pip-slow'))
    const ok = await collect(spawnLauncher(env))
    expect(ok.code).toBe(0)
    expect(JSON.parse(ok.stdout.trim()).result.server).toBe('pip')
  })

  it('does not retry through pip after uv run starts and fails', async () => {
    const env = makeEnv({ uv: { sync: 0, run: 4, runOutput: true } })
    const result = await collect(spawnLauncher(env))
    expect(result.code).toBe(4)
    expect(result.stdout).toBe('partial-json-rpc\n')
    expect(existsSync(join(env.dir, '.venv-pip'))).toBe(false)
    expect(existsSync(join(env.dir, 'bootstrap-events.log'))).toBe(false)
    expect(readFileSync(join(env.root, 'uv-events.log'), 'utf8')).toContain('"run"')
  })

  it('keeps the lock held by a departing child and recovers after a launcher dies', async () => {
    const env = makeEnv({ uv: null, venvDelayMs: 700 })
    const first = spawnLauncher(env)
    await waitFor(() => existsSync(join(env.dir, 'bootstrap-events.log')))
    first.kill('SIGKILL')
    await new Promise<void>((resolve) => first.on('close', () => resolve()))
    // The venv creator is still sleeping while holding the inherited lock, so
    // the second launcher must wait for it rather than racing the venv dir.
    const second = await collect(spawnLauncher(env))
    expect(second.code).toBe(0)
    const events = readFileSync(join(env.dir, 'bootstrap-events.log'), 'utf8')
    const lines = events.trim().split('\n')
    expect(lines.filter((l) => l.startsWith('venv ')).length).toBe(1)
    expect(lines.filter((l) => l.startsWith('["pip"')).length).toBe(1)
    // A third start after the lock is free does not re-run bootstrap.
    const third = await collect(spawnLauncher(env))
    expect(third.code).toBe(0)
    expect(readFileSync(join(env.dir, 'bootstrap-events.log'), 'utf8').match(/^venv /gm)?.length).toBe(1)
    expect(existsSync(join(env.dir, '.venv-pip', '.deps-ok'))).toBe(true)
  })

  it('aborts cleanly when SIGTERM arrives during uv preflight without starting a server', async () => {
    const uvEnv = makeEnv({ uv: null })
    writeExecutable(
      join(uvEnv.bin, 'uv'),
      `#!/bin/sh
if [ "$1" = "sync" ]; then
  echo sync >> "${join(uvEnv.root, 'uv-events.log')}"
  trap 'echo sync-terminated > "${join(uvEnv.dir, 'uv-signal.log')}"; exit 143' TERM
  while true; do sleep 0.05; done
fi
exit 0
`,
    )
    const proc = spawnLauncher(uvEnv)
    const pending = capture(proc)
    await waitFor(() => existsSync(join(uvEnv.root, 'uv-events.log')))
    proc.kill('SIGTERM')
    const result = await pending.done
    expect(result.code).toBe(143)
    expect(result.stdout).toBe('')
    await waitFor(() => existsSync(join(uvEnv.dir, 'uv-signal.log')))
    expect(existsSync(join(uvEnv.dir, '.venv-pip'))).toBe(false)
    expect(readFileSync(join(uvEnv.root, 'uv-events.log'), 'utf8')).not.toContain('"run"')
  })

  it('forwards SIGTERM to the running server', async () => {
    const uvEnv = makeEnv({ uv: { sync: 0 } })
    const uvbin = join(uvEnv.bin, 'uv')
    writeExecutable(
      uvbin,
      `#!/bin/sh
if [ "$1" = "sync" ]; then exit 0; fi
echo server >> "${join(uvEnv.root, 'uv-events.log')}"
trap 'echo uv-terminated > "${join(uvEnv.dir, 'uv-signal.log')}"; exit 0' TERM
while true; do sleep 0.05; done
`,
    )
    const proc = spawnLauncher(uvEnv)
    const pending = capture(proc)
    await waitFor(() => existsSync(join(uvEnv.root, 'uv-events.log')))
    proc.kill('SIGTERM')
    await pending.done
    await waitFor(() => existsSync(join(uvEnv.dir, 'uv-signal.log')))
    expect(readFileSync(join(uvEnv.dir, 'uv-signal.log'), 'utf8')).toContain('uv-terminated')
  })

  it('fails clearly when no python3 exists for the pip fallback', async () => {
    const env = makeEnv({ uv: null, python3: 'missing' })
    // A PATH with node only (no python3) plus /bin for the sh utilities.
    const isolate = mkdtempSync(join(tmpdir(), 'memory-nopy-'))
    roots.push(isolate)
    const nodeOnly = join(isolate, 'bin')
    mkdirSync(nodeOnly, { recursive: true })
    const link = join(nodeOnly, 'node')
    try {
      spawnSync('ln', ['-s', NODE, link])
    } catch {
      // Windows is skipped by this describe block.
    }
    const result = await collect(
      spawn(join(nodeOnly, 'node'), [join(env.dir, 'launcher.mjs')], {
        cwd: env.dir,
        env: { ...process.env, PATH: nodeOnly },
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
    )
    expect(result.code).toBe(1)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('pip fallback failed')
  })
})

async function waitFor(check: () => boolean, timeoutMs = 5000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timed out')
    await new Promise((r) => setTimeout(r, 25))
  }
}
