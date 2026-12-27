/**
 * 宿主共享 schemastery 的加载兜底（两个 @local 插件各带一份，互不依赖）。
 *
 * 查找顺序：
 *   1. bare import（宿主的模块解析能提供时最省事）
 *   2. 本机各 profile 的 node_modules（pnpm hoist 出来的那份，desktop 优先）
 *   3. 宿主安装目录：resources/app/dsh/node_modules（dshpurge 解出的明文副本）或
 *      resources/app.asar/dsh/node_modules（Electron 以 node 方式运行时能直接读归档）
 *
 * 取不到就返回 z=null：插件的 Config 导出 undefined，一切走 patch config 与 DEFAULTS，功能不降级。
 */

import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const ENTRIES = ['lib/index.mjs', 'lib/index.cjs', 'lib/index.js', 'index.js', 'dist/index.mjs']

function candidateRoots() {
  const out = []
  const seen = new Set()
  const push = (root) => {
    if (!root) return
    const normalized = String(root).replace(/\\/g, '/')
    const key = normalized.toLowerCase()
    if (!seen.has(key)) { seen.add(key); out.push(normalized) }
  }
  try {
    const home = process.env.DSH_HOME ? String(process.env.DSH_HOME) : join(homedir(), '.dsh')
    const profiles = join(home, 'profiles')
    if (existsSync(profiles)) {
      const names = readdirSync(profiles).sort((a, b) => (a === 'desktop' ? -1 : b === 'desktop' ? 1 : a.localeCompare(b)))
      for (const name of names) push(join(profiles, name, 'node_modules'))
    }
  } catch { /* 推断失败就跳过 */ }
  try {
    const exe = process.execPath.replace(/\\/g, '/')
    const dir = exe.slice(0, exe.lastIndexOf('/'))
    push(`${dir}/resources/app/dsh/node_modules`)
    push(`${dir}/resources/app.asar/dsh/node_modules`)
    push(`${dir}/../resources/app/dsh/node_modules`)
    push(`${dir}/node_modules`)
  } catch { /* 同上 */ }
  return out
}

const toFileUrl = (abs) => `file://${abs.split('/').map(encodeURIComponent).join('/').replace(/%3A/gi, ':')}`

/** @returns {{ z: object | null, from: string | null, tries: string[] }} */
export async function loadSchemastery() {
  const tries = []
  try {
    const m = await import('@deepseek-ai/schemastery')
    const z = m.default ?? m
    if (typeof z?.object === 'function') return { z, from: 'bare import', tries }
  } catch (e) {
    tries.push(`bare import: ${String(e?.code ?? e?.message ?? e)}`)
  }
  for (const root of candidateRoots()) {
    for (const entry of ENTRIES) {
      const abs = `${root}/@deepseek-ai/schemastery/${entry}`
      try {
        if (!existsSync(abs)) continue
        const m = await import(toFileUrl(abs))
        const z = m?.default ?? m
        if (typeof z?.object === 'function') return { z, from: abs, tries }
      } catch (e) {
        tries.push(`${abs}: ${String(e?.code ?? e?.message ?? e)}`)
      }
    }
  }
  return { z: null, from: null, tries }
}

export const _internals = { candidateRoots }
