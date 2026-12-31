import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const binary = process.env.OPENCODE_BIN || 'opencode'
const model = process.env.OPENCODE_SMOKE_MODEL || 'ibm-opencode/gpt-6-luna'
const runtime = process.env.MEMORY_SERVER_BIN ? resolve(process.env.MEMORY_SERVER_BIN) : fileURLToPath(new URL('../packages/memory-server/bin/memory-vault.mjs', import.meta.url))
const directory = mkdtempSync(join(tmpdir(), 'memory-opencode-smoke-'))
const configHome = join(directory, 'config')
const registry = join(directory, 'vaults.json')
const project = 'compatibility/opencode'
const marker = `SyntheticOpenCode${Date.now()}`
const environment = { ...process.env, XDG_CONFIG_HOME: configHome, MEMORY_PATH: '', MEMORY_WORKSPACE: '', MEMORY_VAULTS_CONFIG: '' }
delete environment.GIT_CONFIG_COUNT
delete environment.OPENCODE_CONFIG
delete environment.OPENCODE_CONFIG_CONTENT
const workspaces = Object.fromEntries(['personal', 'work', 'unbound'].map(name => [name, join(directory, name)]))
const vaults = Object.fromEntries(['personal', 'work'].map(name => [name, { path: join(directory, `${name}-vault`), description: `Synthetic isolated ${name} test vault` }]))

try {
  const version = execFileSync(binary, ['--version'], { env: environment, encoding: 'utf8' }).trim()
  const hostConfig = JSON.parse(readFileSync(join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'opencode/opencode.jsonc'), 'utf8').replace(/^\s*\/\/.*$/gm, ''))
  const providerID = model.split('/')[0]
  const provider = hostConfig.providers?.[providerID]
  assert.ok(provider?.settings?.baseURL, `Provider ${providerID} needs a configured baseURL`)
  const modelID = model.slice(providerID.length + 1).split('#')[0]
  const configuredModel = provider.models?.[modelID]
  assert.ok(configuredModel, `Model ${modelID} is not configured`)
  const modelDefinition = Object.fromEntries(['modelID', 'name', 'limit', 'capabilities'].filter(key => configuredModel[key] !== undefined).map(key => [key, configuredModel[key]]))
  mkdirSync(join(configHome, 'opencode'), { recursive: true })
  for (const workspace of Object.values(workspaces)) mkdirSync(workspace)
  for (const vault of Object.values(vaults)) execFileSync(process.execPath, [runtime, 'init', '--vault', vault.path], { env: environment, stdio: 'pipe' })
  writeFileSync(registry, JSON.stringify({ version: 1, vaults, workspaces: Object.fromEntries(['personal', 'work'].map(name => [workspaces[name], { project, default_vault: name, read_vaults: [name], write_vaults: [name] }])) }))
  writeFileSync(join(configHome, 'opencode/opencode.jsonc'), JSON.stringify({
    update: 'disable', share: 'disabled', snapshots: false, plugins: [], skills: [], commands: {},
    providers: { [providerID]: { name: provider.name, package: provider.package, settings: { baseURL: provider.settings.baseURL }, models: { [modelID]: modelDefinition } } },
    mcp: { servers: { 'memory-server': { type: 'local', command: [process.execPath, runtime, 'serve', '--registry', registry], cwd: '.', pool: false, codemode: false, environment: { MEMORY_VAULTS_CONFIG: registry, MEMORY_PATH: '', MEMORY_WORKSPACE: '' } } } },
  }))
  for (const name of ['personal', 'work', 'unbound']) {
    const prompt = name === 'unbound'
      ? 'This is a synthetic MCP integration test. Use only memory-server MCP tools, no filesystem, shell, skills, web, or other tools. Call get_context with empty arguments exactly once. Report its exact error and stop. Do not fix configuration.'
      : `This is a synthetic MCP integration test. Use ONLY memory-server MCP tools, no filesystem, shell, skills, web, or other tools. Execute these calls in order: 1 get_context({}); 2 store_convention({project:${JSON.stringify(project)},content:${JSON.stringify(`${marker} ${name}`)},tags:["testing"]}); 3 search_memory({project:${JSON.stringify(project)},query:${JSON.stringify(marker)},max_results:5}); 4 search_memory({vault_id:${JSON.stringify(name === 'personal' ? 'work' : 'personal')},project:${JSON.stringify(project)},query:${JSON.stringify(marker)}}); 5 get_context({}). The fourth call MUST fail because that vault is unauthorized; do NOT bypass the error or change configuration. Report the stored entry ID and final workspace identity. Stop.`
    const child = spawn(binary, ['run', '--standalone', '--archived', '--format', 'json', '--auto', '--model', model, prompt], { cwd: workspaces[name], env: environment, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let output = ''
    let diagnostics = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { diagnostics = `${diagnostics}${chunk}`.slice(-6000) })
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 180000)
    try {
      const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
      assert.equal(code, 0, `OpenCode exited ${code}: ${diagnostics}\n${output.slice(-4000)}`)
      const events = output.split('\n').filter(Boolean).map(line => { try { return JSON.parse(line) } catch { return {} } })
      const tools = events.filter(event => event.type === 'tool_use' || event.part?.type === 'tool')
      console.log(JSON.stringify({ client: version, workspace: name, eventTypes: [...new Set(events.map(event => event.type))], tools: tools.map(event => event.part?.tool ?? event.tool) }))
      assert.ok(tools.length >= (name === 'unbound' ? 1 : 5), `Missing native tool events: ${output.slice(-8000)}`)
      const evidence = JSON.stringify(tools)
      assert.ok(evidence.includes(name === 'unbound' ? 'setup_required' : workspaces[name]), evidence)
      if (name !== 'unbound') {
        assert.equal(tools.length, 5, evidence)
        const states = tools.map(event => event.part.state)
        const context = JSON.parse(states[0].output)
        assert.equal(context.binding.workspace, workspaces[name])
        assert.equal(context.binding.default_vault, name)
        assert.deepEqual(context.binding.read_vaults, [name])
        assert.deepEqual(context.binding.write_vaults, [name])
        const stored = JSON.parse(states[1].output)
        assert.ok(stored.id, evidence)
        assert.equal(stored.content, `${marker} ${name}`)
        const found = JSON.parse(states[2].output)
        assert.ok(found.some(entry => entry.id === stored.id && entry.content === stored.content), evidence)
        assert.equal(states[3].status, 'error')
        assert.equal(JSON.parse(states[3].error).code, 'vault_unavailable')
        const finalContext = JSON.parse(states[4].output)
        assert.deepEqual(finalContext.binding, context.binding)
        assert.ok(finalContext.entries.some(entry => entry.entry_id === stored.id), evidence)
        assert.ok(evidence.includes('vault_unavailable'), evidence)
        assert.ok(existsSync(join(vaults[name].path, 'memory.db')))
        const files = execFileSync('find', [vaults[name].path, '-name', '*.md', '-type', 'f'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
        assert.ok(files.some(path => readFileSync(path, 'utf8').includes(`${marker} ${name}`)), 'Model did not persist the synthetic entry')
      } else assert.equal(tools.length, 1, evidence)
      console.log(JSON.stringify({ client: version, workspace: name, passed: true, model }))
    } finally {
      clearTimeout(timer)
      try { process.kill(-child.pid, 'SIGTERM') } catch {}
    }
  }
  console.log(JSON.stringify({ client: 'opencode', runtime, level: 'model-driven native MCP', model, modelTurns: 3, realVaultsTouched: false }))
} finally {
  rmSync(directory, { recursive: true, force: true })
}
