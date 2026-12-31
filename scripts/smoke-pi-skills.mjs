import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { dirname } from 'node:path'
import { inspectSkillRoot } from './check-memory-installation.mjs'

const child = spawn('pi', ['--mode', 'rpc', '--no-session', '--no-extensions'], { stdio: ['pipe', 'pipe', 'ignore'] })
const lines = createInterface({ input: child.stdout })
try {
  const commands = await new Promise((accept, reject) => {
    const timer = setTimeout(() => reject(new Error('PI command discovery timed out')), 20000)
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.stdin.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('exit', () => { clearTimeout(timer); reject(new Error('PI exited before returning its command catalog')) })
    lines.on('line', (line) => {
      let packet
      try { packet = JSON.parse(line) } catch { return }
      if (packet.id !== 'memory-skill-smoke') return
      clearTimeout(timer)
      if (packet.success && Array.isArray(packet.data?.commands)) accept(packet.data.commands)
      else reject(new Error('PI rejected native command discovery'))
    })
    child.stdin.write(`${JSON.stringify({ id: 'memory-skill-smoke', type: 'get_commands' })}\n`)
  })
  for (const name of ['brain', 'checkpoint', 'skill:brain', 'skill:checkpoint']) {
    const command = commands.find((item) => item.name === name)
    assert(command, `PI did not select ${name}`)
    const path = command.sourceInfo?.path ?? command.path ?? command.filePath
    assert(typeof path === 'string', `PI did not report the source of ${name}`)
    if (name.startsWith('skill:')) assert.deepEqual(inspectSkillRoot(dirname(dirname(path))), [])
    if (name === 'checkpoint') {
      const prompt = readFileSync(path, 'utf8')
      assert(/No commitees|Do not commit/.test(prompt), 'The selected checkpoint template must not require an automatic commit')
    }
    console.log(`PASS native PI catalog: ${name} -> ${path}`)
  }
  console.log('Catalog/template discovery only; extensions, live MCP binding and model turns are not tested.')
} finally {
  lines.close()
  child.stdin.end()
  child.kill('SIGTERM')
}
