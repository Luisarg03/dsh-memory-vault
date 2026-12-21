import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { buildMcpEntry, loadSpec, SERVER_NAME } from './lib.js'

const PKG_DIR = dirname(fileURLToPath(import.meta.url))
const SKILL_NAMES = ['brain', 'checkpoint', 'checkpoint-auto']

async function loadSkill(name) {
  const path = join(PKG_DIR, 'skills', name, 'SKILL.md')
  const raw = await readFile(path, 'utf8')
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw)
  if (!frontmatter) throw new Error(`${path} has no YAML frontmatter`)
  const data = parseYaml(frontmatter[1])
  if (data?.name !== name || typeof data.description !== 'string' || !data.description.trim()) {
    throw new Error(`${path} must declare its name (${name}) and a description`)
  }
  return {
    id: name,
    name,
    description: data.description,
    path,
    content: raw.slice(frontmatter[0].length).trim(),
  }
}

export default {
  id: '@luisarg/memory-opencode',
  async setup(ctx) {
    const server = buildMcpEntry(loadSpec(PKG_DIR), { serverDir: join(PKG_DIR, 'server') })
    const skills = await Promise.all(SKILL_NAMES.map(loadSkill))

    await ctx.mcp.transform((editor) => {
      if (!editor.get(SERVER_NAME)) editor.set(SERVER_NAME, server)
    })
    await ctx.skill.transform((editor) => {
      const names = new Set(editor.list().map((skill) => skill.name))
      for (const skill of skills) {
        if (!editor.get(skill.id) && !names.has(skill.name)) editor.add(skill)
      }
    })
  },
}
