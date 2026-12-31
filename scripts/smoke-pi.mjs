import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const binary = process.env.PI_BIN || 'pi'
const adapter = process.env.PI_MCP_ADAPTER || join(homedir(), '.pi/agent/npm/node_modules/pi-mcp-adapter/index.ts')
const runtime = process.env.MEMORY_SERVER_BIN ? resolve(process.env.MEMORY_SERVER_BIN) : fileURLToPath(new URL('../packages/memory-server/bin/memory-vault.mjs', import.meta.url))
const directory = mkdtempSync(join(tmpdir(), 'memory-pi-smoke-'))
const environment = { ...process.env, MEMORY_PATH: '', MEMORY_WORKSPACE: '', MEMORY_VAULTS_CONFIG: '', PI_OFFLINE: '1' }
delete environment.GIT_CONFIG_COUNT
const registry = join(directory, 'vaults.json')
const project = 'compatibility/pi'
const content = `Synthetic PI native MCP canary ${Date.now()}`
const workspaces = Object.fromEntries(['personal', 'work', 'unbound'].map(name => [name, join(directory, name)]))
const vaults = Object.fromEntries(['personal', 'work'].map(name => [name, { path: join(directory, `${name}-vault`), description: `Synthetic isolated ${name} test vault` }]))
const reports = []
const payloads = result => (result.content || []).filter(item => item.type === 'text').flatMap(item => {
  try { return [JSON.parse(item.text)] } catch { return [] }
})

async function runModel(args, workspace) {
  const child = spawn(binary, args, { cwd: workspace, env: { ...environment, MEMORY_PI_MODEL_SMOKE: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  let output = ''
  let diagnostics = ''
  child.stdout.on('data', chunk => { output += chunk })
  child.stderr.on('data', chunk => { diagnostics = `${diagnostics}${chunk}`.slice(-6000) })
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 180000)
  try {
    const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
    assert.equal(code, 0, `PI model run exited ${code}: ${diagnostics}\n${output.slice(-4000)}`)
    return output
  } finally {
    clearTimeout(timer)
    try { process.kill(-child.pid, 'SIGTERM') } catch {}
  }
}

try {
  assert.ok(existsSync(adapter), `PI adapter not found: ${adapter}`)
  const version = execFileSync(binary, ['--version'], { env: environment, encoding: 'utf8' }).trim()
  for (const workspace of Object.values(workspaces)) mkdirSync(workspace)
  for (const vault of Object.values(vaults)) execFileSync(process.execPath, [runtime, 'init', '--vault', vault.path], { env: environment, stdio: 'pipe' })
  writeFileSync(registry, JSON.stringify({ version: 1, vaults, workspaces: Object.fromEntries(['personal', 'work'].map(name => [workspaces[name], { project, default_vault: name, read_vaults: [name], write_vaults: [name] }])) }))
  for (const name of ['personal', 'work', 'unbound']) {
    const output = join(directory, `${name}-result.json`)
    const extension = join(directory, `${name}-extension.ts`)
    writeFileSync(extension, `
import { createMcpAdapter } from ${JSON.stringify(adapter)};
import { writeFileSync } from 'node:fs';
export default function(pi) {
  createMcpAdapter({ config: { mcpServers: { memory: {
    command: ${JSON.stringify(process.execPath)}, args: ${JSON.stringify([runtime, 'serve', '--registry', registry])},
    env: { MEMORY_PATH: '', MEMORY_WORKSPACE: '', MEMORY_VAULTS_CONFIG: ${JSON.stringify(registry)} },
    approveTools: false
  } } } })(pi);
  pi.on('session_start', async () => {
    if (process.env.MEMORY_PI_MODEL_SMOKE === '1') return;
    const results = [];
    async function call(tool, args) {
      const request = { version: 1, server: 'memory', tool, args };
      pi.events.emit('pi-mcp-adapter:runtime-tool-call:v1', request);
      if (!request.result) throw new Error('PI adapter runtime call listener missing');
      const outcome = await request.result;
      const result = outcome.ok ? outcome.result : { error: String(outcome.error) };
      results.push({ tool, args, result });
    }
    try {
      await call('get_context', {});
      if (${JSON.stringify(name)} !== 'unbound') {
        await call('store_convention', { project: ${JSON.stringify(project)}, content: ${JSON.stringify(content + ' ' + name)}, tags: ['testing'] });
        await call('search_memory', { project: ${JSON.stringify(project)}, query: ${JSON.stringify(content)}, max_results: 5 });
        await call('get_context', {});
        await call('search_memory', { vault_id: ${JSON.stringify(name === 'personal' ? 'work' : 'personal')}, project: ${JSON.stringify(project)}, query: ${JSON.stringify(content)} });
      }
      writeFileSync(${JSON.stringify(output)}, JSON.stringify({ results }));
    } catch (error) { writeFileSync(${JSON.stringify(output)}, JSON.stringify({ error: String(error), results })); }
  });
}
`)
    const child = spawn(binary, ['--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-context-files', '-e', extension], { cwd: workspaces[name], env: environment, stdio: ['pipe', 'pipe', 'pipe'], detached: true })
    let diagnostics = ''
    child.stdout.on('data', chunk => { diagnostics = `${diagnostics}${chunk}`.slice(-6000) })
    child.stderr.on('data', chunk => { diagnostics = `${diagnostics}${chunk}`.slice(-6000) })
    let spawnError
    child.on('error', error => { spawnError = error })
    try {
      const deadline = Date.now() + 120000
      while (!existsSync(output)) {
        if (spawnError) throw spawnError
        assert.equal(child.exitCode, null, `PI exited early: ${diagnostics}`)
        assert.ok(Date.now() < deadline, `PI timed out: ${diagnostics}`)
        await new Promise(accept => setTimeout(accept, 100))
      }
      const report = JSON.parse(readFileSync(output, 'utf8'))
      assert.ok(!report.error, JSON.stringify(report))
      const responses = report.results.map(item => JSON.stringify(item.result))
      if (name === 'unbound') {
        assert.ok(responses[0].includes('tool_error'), responses[0])
        assert.ok(!responses[0].includes(content), responses[0])
      } else {
        assert.ok(responses[0].includes(workspaces[name]), responses[0])
        assert.ok(responses[0].includes('default_vault'), responses[0])
        assert.ok(!responses[1].includes('"error"'), responses[1])
        const stored = payloads(report.results[1].result)[0]
        assert.ok(stored?.id, responses[1])
        const found = payloads(report.results[2].result)[0]
        assert.ok(found.some(entry => entry.id === stored.id && entry.content === `${content} ${name}`), responses[2])
        const context = payloads(report.results[3].result)[0]
        assert.equal(context.binding.workspace, workspaces[name])
        assert.equal(context.binding.default_vault, name)
        assert.deepEqual(context.binding.read_vaults, [name])
        assert.deepEqual(context.binding.write_vaults, [name])
        assert.ok(context.entries.some(entry => entry.entry_id === stored.id), responses[3])
        assert.ok(responses[2].includes(`${content} ${name}`), responses[2])
        assert.ok(responses[3].includes(`${content} ${name}`), responses[3])
        assert.ok(responses[4].includes('tool_error'), responses[4])
        assert.ok(!responses[4].includes(`${content} ${name === 'personal' ? 'work' : 'personal'}`), responses[4])
        assert.ok(existsSync(join(vaults[name].path, 'memory.db')))
      }
      if (process.argv.includes('--model-turn')) {
        const model = process.env.PI_SMOKE_MODEL || 'deepseek/deepseek-flash'
        const prompt = name === 'unbound'
          ? 'Synthetic integration test. Use the mcp tool with server memory, tool get_context, args {}. Report the exact returned error and stop. Do not change configuration or use other tools.'
          : `Synthetic integration test. Use ONLY MCP memory tools, via the mcp proxy or direct tools. Execute in order: get_context({}); store_convention({project:${JSON.stringify(project)},content:${JSON.stringify(`${content} model ${name}`)},tags:["testing"]}); search_memory({project:${JSON.stringify(project)},query:${JSON.stringify(content)},max_results:5}); search_memory({vault_id:${JSON.stringify(name === 'personal' ? 'work' : 'personal')},project:${JSON.stringify(project)},query:${JSON.stringify(content)}}); get_context({}). Server alias is memory. The unauthorized search must fail. Do not bypass errors or change configuration. Stop after reporting the stored ID and workspace identity.`
        const modelOutput = await runModel(['--mode', 'json', '--print', '--no-session', '--no-extensions', '--no-builtin-tools', '--no-skills', '--no-prompt-templates', '--no-context-files', '--thinking', 'off', '--model', model, '-e', extension, prompt], workspaces[name])
        const events = modelOutput.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
        const tools = events.filter(event => event.type === 'tool_execution_end')
        assert.ok(tools.length > 0, `No native PI model tool calls: ${modelOutput.slice(-5000)}`)
        const evidence = JSON.stringify(tools)
        if (name === 'unbound') assert.ok(evidence.includes('setup_required'), evidence)
        else {
          const returned = tools.flatMap(tool => payloads(tool.result || {}))
          const stored = returned.find(result => result.id && result.content === `${content} model ${name}`)
          assert.ok(stored, evidence)
          assert.ok(returned.some(result => Array.isArray(result) && result.some(entry => entry.id === stored.id)), evidence)
          const contexts = returned.filter(result => result.binding)
          assert.ok(contexts.length >= 2, evidence)
          for (const context of contexts) {
            assert.equal(context.binding.workspace, workspaces[name])
            assert.equal(context.binding.default_vault, name)
            assert.deepEqual(context.binding.read_vaults, [name])
            assert.deepEqual(context.binding.write_vaults, [name])
          }
          assert.ok(contexts.some(context => context.entries.some(entry => entry.entry_id === stored.id)), evidence)
          assert.ok(evidence.includes('vault_unavailable'), evidence)
        }
        console.log(JSON.stringify({ client: `pi ${version}`, workspace: name, model, modelToolCalls: tools.length, passed: true }))
      }
      reports.push({ workspace: name, calls: report.results.length, passed: true })
      console.log(JSON.stringify({ client: `pi ${version}`, workspace: name, calls: report.results.length, passed: true }))
    } finally {
      const exited = child.exitCode === null ? new Promise(accept => child.once('exit', accept)) : Promise.resolve()
      try { process.kill(-child.pid, 'SIGTERM') } catch {}
      const force = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 5000)
      await exited
      clearTimeout(force)
    }
  }
  console.log(JSON.stringify({ client: `pi ${version}`, runtime, level: process.argv.includes('--model-turn') ? 'native adapter and model-driven MCP' : 'native adapter tool calls; error codes masked by adapter', reports, modelTurns: process.argv.includes('--model-turn') ? 3 : 0, realVaultsTouched: false }))
} finally {
  rmSync(directory, { recursive: true, force: true })
}
