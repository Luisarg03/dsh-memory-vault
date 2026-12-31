import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { meta, rows } = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const calls = rows.filter(row => row.phase === 'call')
const results = rows.filter(row => row.phase === 'result')
const controls = rows.filter(row => row.action)
const resultOf = call => {
  const result = results.find(row => row.callId === call.callId)?.result
  assert.ok(result, `Missing result for ${call.name}`)
  return result
}
const packetOf = call => {
  const result = resultOf(call)
  assert.equal(result.isError, false, JSON.stringify(result))
  return JSON.parse((result.value?.content ?? result.content).find(block => block.type === 'text').text)
}

assert.ok(rows.some(row => row.phase === 'ready' && row.pid === meta.pid))
assert.ok(calls.length > 0 && calls.every(call => call.pid === meta.pid))
assert.deepEqual(controls.map(row => row.action), ['prepare', 'revise'])
const session = controls[0].sessionId
assert.ok(session && controls.every(row => row.pid === meta.pid && row.sessionId === session))
assert.ok(JSON.stringify(controls[0].unbound).includes('setup_required'))
assert.ok(JSON.stringify(controls[0].stale).includes('setup_required'))
assert.ok(JSON.stringify(controls[0].reconnected).includes(meta.workspace))
assert.equal(controls[0].toolCount, 13)
const writes = calls.filter(call => call.name.includes('__store_') || call.name.endsWith('__update_memory_tags'))
assert.equal(writes.length, 1)
assert.equal(writes[0].name, 'mcp__memory-server__store_fact')
assert.equal(writes[0].sessionId, session)
const receipt = packetOf(writes[0])
assert.ok(receipt.id && receipt.created)
assert.equal(receipt.project, meta.project)
assert.equal(receipt.content, `${meta.marker} native DSH checkpoint uses an isolated vault.`)
const searches = calls.filter(call => call.name.endsWith('__search_memory'))
assert.equal(searches.length, 1)
assert.equal(searches[0].sessionId, session)
assert.equal(searches[0].arguments.project, meta.project)
assert.equal(searches[0].arguments.max_results, 20)
assert.ok(calls.indexOf(searches[0]) < calls.indexOf(writes[0]))
assert.equal(resultOf(searches[0]).isError, false)
assert.equal(calls.filter(call => call.sessionId === session && call.name === 'skill' && call.arguments.name === 'checkpoint').length, 2)
const contexts = calls.filter(call => call.name.endsWith('__get_context') && !resultOf(call).isError)
assert.ok(contexts.some(call => call.sessionId === session && packetOf(call).entries.some(entry => entry.entry_id === receipt.id && entry.content === receipt.content)))
assert.ok(results.some(row => row.sessionId === session && row.name === 'skill' && JSON.stringify(row.result).includes(`${meta.marker}Version2`)))
const alternate = calls.filter(call => call.sessionId !== session)
assert.deepEqual(alternate.map(call => call.name), ['skill', 'mcp__memory-server__get_context'])
assert.equal(alternate[0].arguments.name, 'checkpoint')
assert.equal(packetOf(alternate[1]).binding.workspace, meta.workspace)
assert.notEqual(meta.workspace, meta.alternateWorkspace)
for (const result of results.filter(row => row.result.isError)) {
  assert.equal(result.name, 'mcp__memory-server__get_context')
  assert.ok(JSON.stringify(result.result).includes('setup_required'))
}
console.log(JSON.stringify({ client: 'DSH Web', version: meta.version ?? 'not recorded', model: meta.model ?? 'not recorded', nativeUI: 'observed separately in browser', sameProcess: true, sameSession: true, frozenBindingAndReconnect: 'passed via native test control', checkpointSearchBeforeWrite: 'passed', receiptReadback: 'passed', freshSkillBody: 'passed', repeatedCheckpoint: 'no additional writes', alternateWorkspace: 'still bound to launch workspace; no search or writes', receipt: receipt.id, realVaultsTouched: false }))
