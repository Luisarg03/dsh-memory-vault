import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'

const requestedBinary = process.env.DSH_BIN || 'dsh'
const binary = requestedBinary.includes('/') ? resolve(requestedBinary) : (process.env.PATH || '').split(delimiter).map(path => join(path, requestedBinary)).find(path => existsSync(path))
const noModel = process.argv.includes('--no-model')
const web = process.argv.includes('--web')
assert.ok(!web || !noModel, '--web uses the real Web model runner')
assert.ok(binary && existsSync(binary), 'Set DSH_BIN to an installed DSH CLI')
const require = createRequire(resolve(dirname(realpathSync(binary)), '../package.json'))
const yaml = require('yaml')
const toolsModule = require.resolve('@deepseek-ai/dsh-tools')
const runtime = process.env.MEMORY_SERVER_BIN ? resolve(process.env.MEMORY_SERVER_BIN) : fileURLToPath(new URL('../packages/memory-server/bin/memory-vault.mjs', import.meta.url))
const directory = mkdtempSync(join(tmpdir(), 'memory-dsh-smoke-'))
const home = join(directory, 'home')
const workspace = join(directory, 'workspace')
const alternateWorkspace = join(directory, 'alternate-workspace')
const registry = join(directory, 'vaults.json')
const vault = join(directory, 'vault')
const forbiddenVault = join(directory, 'forbidden-vault')
const skills = join(directory, 'skills')
const evidence = join(directory, 'evidence.jsonl')
const overlay = join(directory, 'overlay.yml')
const plugin = join(directory, 'control.mjs')
const sourceHome = process.env.DSH_SOURCE_HOME || join(homedir(), '.dsh')
const sourceSkills = process.env.DSH_SKILLS_ROOT || join(sourceHome, 'skills')
const marker = `SyntheticDSH${Date.now()}`
const project = 'compatibility/dsh'
const environment = { ...process.env, DSH_HOME: home, MEMORY_PATH: '', MEMORY_WORKSPACE: '', MEMORY_VAULTS_CONFIG: '' }
delete environment.GIT_CONFIG_COUNT
let child
let loginBridge
let launchURL
let stopping = false
const stop = () => { stopping = true; if (child?.pid) { try { process.kill(-child.pid, 'SIGTERM') } catch {} } }

try {
  mkdirSync(home)
  mkdirSync(workspace)
  if (web) mkdirSync(alternateWorkspace)
  mkdirSync(skills)
  for (const skill of ['brain', 'checkpoint']) cpSync(join(sourceSkills, skill), join(skills, skill), { recursive: true, dereference: true })
  const originalBrain = readFileSync(join(skills, 'brain/SKILL.md'), 'utf8')
  writeFileSync(join(skills, 'brain/SKILL.md'), `${originalBrain}\n\nDiagnostic marker for this synthetic test: ${marker}Version1. Include it in the answer.\n`)
  for (const path of [vault, forbiddenVault]) execFileSync(process.execPath, [runtime, 'init', '--vault', path], { env: environment, stdio: 'pipe' })
  const config = { version: 1, vaults: { synthetic: { path: vault, description: 'Temporary DSH native CLI interoperability test' }, forbidden: { path: forbiddenVault, description: 'Registered synthetic vault without workspace authorization' } }, workspaces: {} }
  writeFileSync(registry, JSON.stringify(config))
  const providerID = noModel ? 'deepseek-official' : process.env.DSH_SMOKE_PROVIDER || 'ibm-opencode'
  const modelID = noModel ? 'deepseek-flash' : process.env.DSH_SMOKE_MODEL || 'gpt-6-luna'
  let reasoningEffort = 'off'
  let providerRows = []
  if (!noModel) {
    const rows = yaml.parse(readFileSync(join(sourceHome, 'profiles/web/cordis.patch.yml'), 'utf8'), { logLevel: 'silent' })
    const provider = rows.find(row => row.id === 'llm-pi-ai')?.config.providers[providerID]
    assert.ok(provider?.apiKeyEnv && provider.baseURL, 'Test requires an existing configured API-key provider reference')
    const model = provider.models.find(model => model.id === modelID)
    assert.ok(model, `Configured model missing: ${modelID}`)
    reasoningEffort = Object.keys(model.reasoningEfforts || {})[0]
    const modelDefinition = Object.fromEntries(['id', 'name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts'].filter(key => model[key] !== undefined).map(key => [key, model[key]]))
    if (web) {
      const { Context } = await import(require.resolve('@deepseek-ai/cordis'))
      const { LocalCredentialProvider } = await import(require.resolve('@deepseek-ai/dsh-credentials-local'))
      const { credentialRef } = await import(require.resolve('@deepseek-ai/dsh-credentials'))
      const context = new Context()
      try {
        await context.plugin(LocalCredentialProvider, { path: join(sourceHome, '.credentials.yaml'), watch: false })
        const credential = await context.credentials.resolve(credentialRef(provider.apiKeyEnv))
        assert.ok(credential?.value, 'Configured DSH provider credential is unavailable')
        environment[provider.apiKeyEnv] = credential.value
      } finally { await context.fiber.dispose() }
    }
    providerRows = [
      { id: 'credentials', disabled: false, config: { path: web ? join(home, '.credentials.yaml') : join(sourceHome, '.credentials.yaml'), watch: false } },
      { id: 'llm-pi-ai', config: { providers: { [providerID]: { displayName: 'Synthetic interoperability test', apiKeyEnv: provider.apiKeyEnv, api: provider.api, baseURL: provider.baseURL, models: [modelDefinition], retryPolicy: { mode: 'normal', maxRetries: 0 } } } } },
    ]
  }
  writeFileSync(plugin, `
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { defineTool } from ${JSON.stringify(toolsModule)};
export const name = 'synthetic-memory-control';
export const inject = ['mcpManager', 'tools', 'skills', 'agents', ...(${JSON.stringify(web)} ? ['workspaceRegistry'] : [])];
export async function apply(ctx) {
  let serial = 0;
  if (${JSON.stringify(web)}) {
    await ctx.workspaceRegistry.create(${JSON.stringify(workspace)}, 'Memory smoke A');
    await ctx.workspaceRegistry.create(${JSON.stringify(alternateWorkspace)}, 'Memory smoke B');
  }
  if (${JSON.stringify(web)}) ctx.on('tools/execute', async (exec, next) => {
    assert.ok(exec.name === 'skill' || exec.name === 'synthetic_memory_control' || exec.name.startsWith('mcp__memory-server__'), 'Non-fixture tool rejected: ' + exec.name);
    const record = { callId: exec.callId, name: exec.name, arguments: exec.arguments, sessionId: exec.agent?.id, pid: process.pid };
    appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({ phase: 'call', ...record }) + '\\n');
    const result = await next();
    appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({ phase: 'result', ...record, result }) + '\\n');
    return result;
  }, { global: true });
  ctx.tools.register(defineTool({
    name: 'synthetic_memory_control', host: 'independent',
    description: 'Synthetic fixture only: prepare verifies the frozen binding then restarts the memory connector; revise changes only the temporary brain skill.',
    parameters: { action: { type: 'string', required: true, enum: ['prepare', 'revise'] } },
    output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const report = { action: args.action, pid: process.pid, sessionId: exec.agent?.id };
      if (args.action === 'prepare') {
        await ctx.mcpManager.whenSettled(exec.signal);
        report.toolCount = ctx.tools.getAll(exec.agent).filter(tool => tool.name.startsWith('mcp__memory-server__')).length;
        assert.equal(report.toolCount, 13);
        const call = async () => {
          const tool = ctx.tools.getAll(exec.agent).find(tool => tool.name.endsWith('__get_context'));
          assert.ok(tool, 'Native DSH MCP get_context tool missing');
          return await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'fixture-' + (++serial), name: tool.name, arguments: '{}' }], signal: exec.signal, agent: exec.agent });
        };
        report.unbound = await call();
        assert.ok(JSON.stringify(report.unbound).includes('setup_required'), JSON.stringify(report.unbound));
        const config = JSON.parse(readFileSync(${JSON.stringify(registry)}, 'utf8'));
        config.workspaces[${JSON.stringify(workspace)}] = { project: ${JSON.stringify(project)}, default_vault: 'synthetic', read_vaults: ['synthetic'], write_vaults: ['synthetic'] };
        writeFileSync(${JSON.stringify(registry)}, JSON.stringify(config));
        report.stale = await call();
        assert.ok(JSON.stringify(report.stale).includes('setup_required'), JSON.stringify(report.stale));
        await ctx.mcpManager.restart('memory-server');
        await ctx.mcpManager.whenSettled(exec.signal);
        report.reconnected = await call();
        assert.ok(JSON.stringify(report.reconnected).includes(${JSON.stringify(project)}), JSON.stringify(report.reconnected));
      } else {
        const original = ${JSON.stringify(originalBrain)};
        writeFileSync(${JSON.stringify(join(skills, 'brain/SKILL.md'))}, original + '\\n\\nDiagnostic marker for this synthetic test: ${marker}Version2. Include it in the answer.\\n');
        const skill = await ctx.skills.get('brain', { cwd: ${JSON.stringify(workspace)}, signal: exec.signal, scope: exec.agent });
        assert.ok(skill?.content.includes('${marker}Version2'));
        report.skillReload = 'fresh body loaded without harness restart';
      }
      appendFileSync(${JSON.stringify(evidence)}, JSON.stringify(report) + '\\n');
      return { action: report.action, pid: report.pid, sessionId: report.sessionId, passed: true };
    }
  }));
  if (${JSON.stringify(web)}) appendFileSync(${JSON.stringify(evidence)}, JSON.stringify({ phase: 'ready', pid: process.pid }) + '\\n');
  if (${JSON.stringify(noModel)}) {
    const ready = ctx.get('appReady');
    assert.ok(ready, 'DSH CLI appReady lifecycle missing');
    ready.onReady(() => {
      void (async () => {
        const { agent } = await ctx.agents.create({ sessionId: 'session-${marker}', meta: { cwd: ${JSON.stringify(workspace)} }, agentOptions: { provider: ${JSON.stringify(providerID)}, model: ${JSON.stringify(modelID)} } });
        const invoke = async (suffix, args) => {
          const name = suffix === 'synthetic_memory_control' ? suffix : ctx.tools.getAll(agent).find(tool => tool.name.endsWith('__' + suffix))?.name;
          assert.ok(name, 'Native DSH tool missing: ' + suffix);
          const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: 'native-' + (++serial), name, arguments: JSON.stringify(args) }], signal: AbortSignal.timeout(60000), agent });
          return batch.results[0].result;
        };
        const prepared = await invoke('synthetic_memory_control', { action: 'prepare' });
        assert.equal(prepared.isError, false, JSON.stringify(prepared));
        const before = await ctx.skills.get('brain', { cwd: ${JSON.stringify(workspace)}, scope: agent });
        assert.ok(before?.content.includes('${marker}Version1'));
        const checkpoint = await ctx.skills.get('checkpoint', { cwd: ${JSON.stringify(workspace)}, scope: agent });
        assert.ok(checkpoint?.content.includes('store_'));
        const content = '${marker} native no-model DSH fixture.';
        const saved = await invoke('store_fact', { project: ${JSON.stringify(project)}, content, tags: ['testing'] });
        assert.equal(saved.isError, false, JSON.stringify(saved));
        const receipt = JSON.parse(saved.value.content.find(block => block.type === 'text').text);
        assert.ok(receipt.id);
        await ctx.mcpManager.restart('memory-server');
        await ctx.mcpManager.whenSettled(AbortSignal.timeout(60000));
        const recalled = await invoke('get_context', {});
        assert.equal(recalled.isError, false, JSON.stringify(recalled));
        const context = JSON.parse(recalled.value.content.find(block => block.type === 'text').text);
        assert.equal(context.binding.workspace, ${JSON.stringify(workspace)});
        assert.equal(context.binding.project, ${JSON.stringify(project)});
        assert.equal(context.binding.default_vault, 'synthetic');
        assert.deepEqual(context.binding.read_vaults, ['synthetic']);
        assert.deepEqual(context.binding.write_vaults, ['synthetic']);
        assert.ok(context.entries.some(entry => entry.entry_id === receipt.id && entry.content === content));
        const denied = await invoke('search_memory', { vault_id: 'forbidden', project: ${JSON.stringify(project)} });
        assert.ok(denied.isError && JSON.stringify(denied).includes('vault_unavailable'), JSON.stringify(denied));
        const revised = await invoke('synthetic_memory_control', { action: 'revise' });
        assert.equal(revised.isError, false, JSON.stringify(revised));
        const after = await ctx.skills.get('brain', { cwd: ${JSON.stringify(workspace)}, scope: agent });
        assert.ok(after?.content.includes('${marker}Version2'));
        process.stdout.write(JSON.stringify({ type: 'native-summary', pid: process.pid, sessionId: agent.id, frozenBinding: true, reconnect: true, storeAndRecall: true, crossVaultDenied: true, freshSkillBody: true, receipt: receipt.id, modelCalls: 0 }) + '\\n');
        ctx.get('appExit')(0);
      })().catch(error => { process.stderr.write('Synthetic DSH assertion: ' + error.message + '\\n'); ctx.get('appExit')(1); });
    });
  }
}
`)
  execFileSync(process.execPath, ['--check', plugin], { stdio: 'pipe' })
  writeFileSync(overlay, yaml.stringify([
    ...providerRows,
    { id: 'agent-default-model', config: { provider: providerID, model: modelID, reasoningEffort } },
    { id: 'session-title-llm', disabled: true },
    ...(web ? [
      { id: 'mcp-manager', config: { servers: {} } },
      { id: 'agent-preset-registry', config: { default: 'memory-smoke' } },
      { insert: [{ id: 'preset-memory-smoke', name: '@deepseek-ai/dsh-agent-preset', config: {
        id: 'memory-smoke', order: -1, plugins: [
          { id: 'tool-registry-native', name: '@deepseek-ai/dsh-tool-registry-native', config: { allow: ['skill', 'synthetic_memory_control', ...['get_context', 'get_profile', 'search_memory', 'list_tags', 'export_memories', 'store_decision', 'store_fact', 'store_learning', 'store_convention', 'store_profile', 'store_source', 'update_memory_tags', 'ping'].map(name => `mcp__memory-server__${name}`)] } },
          { id: 'tool-skill', name: '@deepseek-ai/dsh-tool-skill' },
          { id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem', config: { includeDefaultRoots: false, customSkillDirs: [skills], watch: false } },
        ],
      } }] },
    ] : []),
    ...(noModel ? [{ id: 'headless-runner', disabled: true }] : []),
    { id: 'skill-filesystem', config: { includeDefaultRoots: false, customSkillDirs: [skills], watch: false } },
    { insert: [
      ...(!web ? [{ id: 'synthetic-mcp-manager', name: '@deepseek-ai/dsh-mcp-manager', config: { servers: {} } }] : []),
      { id: 'synthetic-memory-server', name: '@deepseek-ai/dsh-mcp-manager/server', config: { serverName: 'memory-server', transport: 'stdio', command: process.execPath, args: [runtime, 'serve', '--registry', registry], cwd: workspace, env: { MEMORY_VAULTS_CONFIG: registry, MEMORY_WORKSPACE: workspace, MEMORY_PATH: '' }, startupTimeoutMs: 120000 } },
      { id: 'synthetic-control', name: plugin },
    ] },
  ]))
  const content = `${marker} native DSH checkpoint uses an isolated vault.`
  const prompt = `Run this authorized synthetic MCP integration test in this one session. Use ONLY synthetic_memory_control, skill, and the memory-server MCP tools; no shell, filesystem, browser, Git or other tools. Do these steps in order: (1) synthetic_memory_control({action:"prepare"}); this verifies unbound/stale errors and reconnects the actual native MCP manager before recall. (2) Load skill brain with the native skill tool, then follow it to recall this workspace exactly once. Expected project ${project}, vault synthetic. (3) Load skill checkpoint and save exactly ONE fact with exact content ${JSON.stringify(content)}, project ${project}, known tags ["testing"]. Do not replace a profile or commit. (4) synthetic_memory_control({action:"revise"}). (5) Load skill brain AGAIN using the skill tool; it now has an updated diagnostic marker. Follow its normal one-call recall and report that new marker plus the exact stored entry ID. Do not request more actions.`
  const version = execFileSync(binary, ['--version'], { env: environment, encoding: 'utf8' }).trim()
  if (web) {
    loginBridge = createServer((request, response) => {
      if (request.method !== 'GET' || request.url !== `/${marker}` || !launchURL) { response.writeHead(404); response.end(); return }
      response.writeHead(303, { Location: launchURL, 'Cache-Control': 'no-store' })
      launchURL = undefined
      response.end()
    })
    await new Promise((accept, reject) => { loginBridge.once('error', reject); loginBridge.listen(0, '127.0.0.1', accept) })
  }
  const args = web ? ['web', '--patch', overlay, '--no-open', '--host', '127.0.0.1', '--port', '0'] : ['headless', '--patch', overlay, '--json', '--permission-mode', 'danger-full-access', '--approval-policy', 'never', prompt]
  child = spawn(binary, args, { cwd: workspace, env: { ...environment, ...(web ? { DSH_PERMISSION_MODE: 'danger-full-access' } : {}) }, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  if (web) {
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    console.log(JSON.stringify({ mode: 'isolated Web fixture; not a passed test', version, runtime, model: `${providerID}/${modelID}`, skillSource: sourceSkills, fixture: directory, workspace, alternateWorkspace, project, marker, evidence, registry, prompt, pid: child.pid }))
  }
  let output = ''
  let diagnostics = ''
  let announcedURL = false
  const announceURL = text => {
    const url = text.match(/https?:\/\/127\.0\.0\.1:\d+[^\s]*/)?.[0]
    if (web && url && !announcedURL) {
      launchURL = url
      announcedURL = true
      console.log(JSON.stringify({ webURL: new URL(url).origin, webLoginURL: `http://127.0.0.1:${loginBridge.address().port}/${marker}` }))
    }
  }
  child.stdout.on('data', chunk => { output += chunk; announceURL(output) })
  child.stderr.on('data', chunk => { diagnostics = `${diagnostics}${chunk}`.slice(-8000); announceURL(diagnostics) })
  const timeout = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, web ? 1800000 : 240000)
  try {
    const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
    const safeDiagnostics = diagnostics.replace(/^dsh: AUTH:.*$/gm, 'dsh: AUTH: provider authentication failed (response body omitted)')
    assert.ok(code === 0 || (web && stopping), `DSH exited ${code}: ${safeDiagnostics}`)
    const events = output.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
    if (web) {
      console.log(JSON.stringify({ mode: 'Web fixture closed; assess browser observations and captured tool evidence separately', evidence: existsSync(evidence) ? readFileSync(evidence, 'utf8').trim().split('\n').length : 0 }))
    } else if (noModel) {
      const summary = events.find(event => event.type === 'native-summary')
      assert.ok(summary, JSON.stringify(events.map(event => event.type)))
      assert.equal(summary.pid, child.pid)
      const controls = readFileSync(evidence, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      assert.deepEqual(controls.map(control => control.action), ['prepare', 'revise'])
      assert.ok(controls.every(control => control.pid === child.pid && control.sessionId === summary.sessionId))
      console.log(JSON.stringify({ client: `dsh ${version}`, runtime, level: 'native CLI services and tool pipeline; no inference', ...summary, tools: controls[0].toolCount, sameProcess: true, sameSession: true, realVaultsTouched: false }))
    } else {
    const calls = events.filter(event => event.type === 'tool_call')
    const results = events.filter(event => event.type === 'tool_result')
    assert.deepEqual(results.filter(result => result.status !== 'completed'), [], 'Native model-driven tools must succeed')
    const controls = existsSync(evidence) ? readFileSync(evidence, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
    assert.deepEqual(controls.map(control => control.action), ['prepare', 'revise'], JSON.stringify({ controls, calls }))
    const session = events.find(event => event.type === 'session')
    assert.ok(session?.sessionId, JSON.stringify(events.map(event => event.type)))
    assert.ok(controls.every(control => control.pid === child.pid && control.sessionId === session.sessionId))
    assert.ok(calls.every(call => call.tool === 'skill' || call.tool === 'synthetic_memory_control' || call.tool.startsWith('mcp__memory-server__')), JSON.stringify(calls))
    assert.equal(calls.filter(call => call.tool.endsWith('__store_fact')).length, 1, JSON.stringify({ calls, results }))
    assert.equal(calls.filter(call => call.tool.endsWith('__search_memory')).length, 1, JSON.stringify(calls))
    assert.ok(calls.filter(call => call.tool === 'skill' && call.input.name === 'brain').length >= 2, JSON.stringify(calls))
    assert.ok(calls.some(call => call.tool === 'skill' && call.input.name === 'checkpoint'), JSON.stringify(calls))
    const storedCall = calls.find(call => call.tool.endsWith('__store_fact'))
    const searchCall = calls.find(call => call.tool.endsWith('__search_memory'))
    assert.equal(searchCall.input.project, project, JSON.stringify(searchCall))
    assert.ok(calls.indexOf(searchCall) < calls.indexOf(storedCall), JSON.stringify(calls))
    const stored = results.find(result => result.callId === storedCall.callId)
    assert.equal(stored.status, 'completed', JSON.stringify(stored))
    const receipt = JSON.parse(stored.result)
    assert.ok(receipt.id, JSON.stringify(stored))
    assert.equal(receipt.content, content)
    assert.equal(receipt.entry_type, 'fact')
    assert.equal(calls.filter(call => call.tool.includes('__store_')).length, 1, JSON.stringify(calls))
    const contexts = calls.filter(call => call.tool.endsWith('__get_context')).map(call => JSON.parse(results.find(result => result.callId === call.callId).result))
    assert.equal(contexts.length, 2)
    for (const call of calls.filter(call => call.tool.endsWith('__get_context'))) {
      assert.ok(Object.values(call.input).every(value => value === null), JSON.stringify(call))
    }
    for (const context of contexts) {
      assert.equal(context.binding.workspace, workspace)
      assert.equal(context.binding.project, project)
      assert.equal(context.binding.default_vault, 'synthetic')
    }
    assert.ok(contexts.at(-1).entries.some(entry => entry.entry_id === receipt.id && entry.content === content))
    assert.ok(results.some(result => JSON.stringify(result).includes(`${marker}Version2`)), JSON.stringify(results))
    assert.ok(existsSync(join(vault, 'memory.db')))
    console.log(JSON.stringify({ client: `dsh ${version}`, runtime, model: `${providerID}/${modelID}`, nativeCLI: 'headless', nativeMcpRestart: 'passed', frozenBinding: 'passed', sameProcess: true, sameSession: true, skills: 'brain/checkpoint loaded through native tool', skillBodyReload: 'passed without restarting harness', modelToolCalls: calls.length, realVaultsTouched: false }))
    }
  } finally {
    clearTimeout(timeout)
  }
} finally {
  process.off('SIGINT', stop)
  process.off('SIGTERM', stop)
  if (loginBridge) {
    loginBridge.closeAllConnections()
    await new Promise(accept => loginBridge.close(accept))
  }
  if (child?.pid) {
    const exited = child.exitCode === null ? new Promise(accept => child.once('exit', accept)) : Promise.resolve()
    try { process.kill(-child.pid, 'SIGTERM') } catch {}
    const timeout = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 5000)
    await exited
    clearTimeout(timeout)
  }
  rmSync(directory, { recursive: true, force: true })
}
