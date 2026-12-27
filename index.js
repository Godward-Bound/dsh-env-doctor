/**
 * dsh-env-doctor —— 环境自检
 *
 * 给 agent 一个工具 env_doctor，给用户一条 /env 斜杠命令，外加一个不经过模型的
 * 「环境体检」面板（左侧导航；v0.3.0 起，浏览器半边见 client.js）。
 * 一次调用回答：常驻端口活没活（PID/进程名/启动时间）、磁盘剩多少、
 * Temp 下 dsh-* 快照占多大、当前会话轮数与 token 消耗。
 *
 * 设计约束：
 *   · 零 npm 依赖，只用 node:fs / node:fs/promises / node:child_process / node:path / node:os
 *   · 子进程全部带超时，并接管宿主的取消信号（DSH 0.4 契约：异步工作必须响应
 *     exec.signal）；单次调用总耗时目标 < 5 秒（ports 与 disk 并行）
 *   · 只读，不改系统任何东西
 *   · 返回给模型的 report ≤ 4KB，完整数据放 detail
 *   · session 拿不到的字段标 UNKNOWN 并写明原因——不估、不编
 *
 * 适配：DSH 0.2.2-rc.5 与 0.4.0-rc.1 实测。用到的宿主接口在两版里形状一致：
 *   tools.register（原生 ToolDefinition，parameters 是原始 JSON Schema）、commands.register、
 *   agent/created · agent/disposed、systemPrompt.context、webServer.register。
 *   0.4 起启动器按 package.json 的 engines.dsh 拦截不兼容插件，范围写在那里。
 *
 * Config 思路：宿主的 Schemastery 能加载就导出 Config（面板可改），加载失败就
 * undefined——一切走 patch config 与 DEFAULTS，功能不降级。用户路径集中在
 * DEFAULTS，代码里不散落；默认值全部通用（不预置任何个人端口/路径）。
 */

import { execFile } from 'node:child_process'
import { readdirSync, statfsSync, readFileSync } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join, sep } from 'node:path'
import { registerEnvCommand } from './lib/command.js'
import { loadSchemastery } from './lib/schemastery.js'

export const name = 'dsh-env-doctor'

/** 面板取数的宿主路由（GET，只读）。 */
export const REPORT_ROUTE = '/dsh-env-doctor/report'

const WHATS = ['ports', 'disk', 'session', 'all']
const WHAT_LABEL = { ports: '端口', disk: '磁盘', session: '会话', all: '全部' }

/* ───────────── 默认配置（用户路径集中在这里） ───────────── */

const DEFAULTS = {
  /** 要体检的端口清单。默认不猜端口：空清单时工具返回「怎么配 ports」的引导，
   *  不崩、不返回空表。在本机 profile 的 cordis.patch.yml 或实例 config 里配。 */
  ports: [],
  drives: ['C:', 'D:', 'E:', 'F:'],
  /** Temp 根：DSH 快照病灶在这里。留空 = 运行时取 os.tmpdir()；
   *  若结果路径里含 dsh-（DSH 会把子进程的 TEMP 重定向到自己的私有目录），
   *  退回 %LOCALAPPDATA%\Temp（见 resolveTempDir）。 */
  tempDir: '',
  snapshotPrefix: 'dsh-',
  /** SurfCore 遥测目录：session 用量的数据源。留空 = session 段恒 UNKNOWN（不报错）。 */
  surfcoreStateDir: '',
  /** 递归扫描的文件数防御上限（正常机器的 Temp 远触不到） */
  scanFileCap: 200000,
  /** 子进程超时（ms）。实测：netstat ~50ms 稳；wmic 定点查 ~0.9s；
   *  tasklist 全表 ~2.3s，仅作 wmic 与 CIM 都拿不到时的名字兜底；
   *  PowerShell CIM 定点查 ~1-2s，只在 wmic 不存在时（Win11 24H2 起被移除）顶上。
   *  最坏路径 ≈ 1.2s(netstat) + 4s(CIM) ≈ 5.2s；常规路径 < 3.4s。 */
  netstatTimeoutMs: 1200,
  tasklistTimeoutMs: 2200,
  procTimeoutMs: 2000,
  cimTimeoutMs: 4000,
  /** 新会话开场注入（一次性、便宜数据，不探端口）：autoInject=false 关闭；
   *  autoInjectChars=注入文本预算（超长截断加 …）；autoInjectOrder=段落在系统提示里的排序。 */
  autoInject: true,
  autoInjectChars: 600,
  autoInjectOrder: 900,
}

/** 解析 Temp 根（口径见 DEFAULTS.tempDir 注释）：显式配置优先；其次 os.tmpdir()；
 *  命中 DSH 的私有 TEMP 重定向（路径里含 dsh-）时退回 %LOCALAPPDATA%\Temp。 */
export function resolveTempDir(cfg) {
  const explicit = String(cfg.tempDir ?? '').trim()
  if (explicit) return explicit
  const sys = tmpdir()
  if (!sys.includes('dsh-')) return sys
  return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData\\Local'), 'Temp')
}

/* ───────────── Config（Schemastery，宿主包兜底加载） ───────────── */

const { z, from: SCHEMA_FROM, tries: SCHEMA_TRIES } = await loadSchemastery()

export const Config = z
  ? z.object({
      ports: z.array(z.number()).default(DEFAULTS.ports),
      drives: z.array(z.string()).default(DEFAULTS.drives),
      tempDir: z.string().default(DEFAULTS.tempDir),
      snapshotPrefix: z.string().default(DEFAULTS.snapshotPrefix),
      surfcoreStateDir: z.string().default(DEFAULTS.surfcoreStateDir),
      scanFileCap: z.number().default(DEFAULTS.scanFileCap),
      autoInject: z.boolean().default(DEFAULTS.autoInject),
      autoInjectChars: z.number().default(DEFAULTS.autoInjectChars),
      autoInjectOrder: z.number().default(DEFAULTS.autoInjectOrder),
    })
  : undefined

/* ───────────── 取消（DSH 0.4 契约：异步工作必须响应 exec.signal） ───────────── */

/** 取消时抛给宿主的原因：优先 signal.reason（宿主自己的取消原因），否则标准 AbortError。
 *  0.4 的执行器把「抛出 signal.reason」和「name 为 AbortError 的 Error」都归为 ABORTED。 */
function abortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const e = new Error('The operation was aborted')
  e.name = 'AbortError'
  return e
}

const throwIfAborted = (signal) => {
  if (signal?.aborted) throw abortError(signal)
}

/* ───────────── 子进程封装（全部带超时 + 接管取消信号） ───────────── */

const run = (cmd, args, timeoutMs, { signal, maxBuffer = 32 * 1024 * 1024 } = {}) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError(signal)); return }
    execFile(cmd, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true, maxBuffer, signal }, (err, stdout) => {
      if (err) reject(signal?.aborted ? abortError(signal) : err)
      else resolve(String(stdout ?? ''))
    })
  })

/** 解析 netstat -ano 的 LISTENING 行：port -> pid（同端口 v4/v6 去重）。 */
export function parseNetstatListeners(text) {
  const map = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.includes('LISTENING')) continue
    const cols = line.trim().split(/\s+/)
    const local = cols[1] ?? ''
    const port = Number(local.split(':').pop())
    const pid = Number(cols[cols.length - 1])
    if (Number.isFinite(port) && Number.isFinite(pid) && pid > 0 && !map.has(port)) map.set(port, pid)
  }
  return map
}

/** 定点查进程名与启动时间：wmic 一次调用全拿到（实测 ~0.9s，远快于 PowerShell 的 3~6s）。
 *  输出 CSV：`Node,CreationDate,Name,ProcessId`；CreationDate 形如 20261121020809.636463+480，
 *  前 14 位是本地时间（+480 = UTC+8 偏移说明），与 PS 的 StartTime 交叉验证过一致。 */
export async function procInfo(pids, timeoutMs, opts) {
  const text = await run('wmic', [
    'process', 'where', pids.map((id) => `ProcessId=${id}`).join(' or '),
    'get', 'ProcessId,Name,CreationDate', '/format:csv',
  ], timeoutMs, opts)
  const map = new Map()
  const lines = String(text).split(/\r?\n/).filter((l) => l.trim())
  if (!lines.length) return map
  // wmic 的 CSV 列按字母序排（Node,CreationDate,Name,ProcessId），按表头定位更稳。
  const header = lines[0].split(',').map((c) => c.trim().toLowerCase())
  const ix = (name) => header.indexOf(name)
  for (const line of lines.slice(1)) {
    const cols = line.split(',').map((c) => c.trim())
    const pid = Number(cols[ix('processid')])
    if (!Number.isFinite(pid) || !pid) continue
    let start = null
    const mt = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(cols[ix('creationdate')] ?? '')
    if (mt) start = `${mt[1]}-${mt[2]}-${mt[3]} ${mt[4]}:${mt[5]}:${mt[6]}（本地）`
    map.set(pid, { name: String(cols[ix('name')] ?? '').replace(/\.exe$/i, ''), start })
  }
  return map
}

/** PowerShell CIM 兜底（Windows 11 24H2 起 wmic 被移除）：定点查进程名与创建时间，实测 ~1-2s。
 *  脚本里只用单引号、不用双引号（execFile 不经 shell，但要防 PowerShell 自己的转化）；
 *  时间在 PowerShell 侧就格式化成 yyyy-MM-dd HH:mm:ss，避开 PS5.1 的 /Date()/ 与 PS7 的 ISO 两种序列化。 */
export async function cimInfo(pids, timeoutMs, opts) {
  const filter = pids.map((id) => `ProcessId=${id}`).join(' OR ')
  const script = "Get-CimInstance Win32_Process -Filter '" + filter + "' | ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId, ($_.Name -replace '\\.exe$', ''), $_.CreationDate.ToString('yyyy-MM-dd HH:mm:ss') }"
  const text = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], timeoutMs, opts)
  return parseCimLines(text)
}

/** 解析 cimInfo 的输出：每行 `pid|name|yyyy-MM-dd HH:mm:ss`。 */
export function parseCimLines(text) {
  const map = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    const cols = line.trim().split('|')
    const pid = Number(cols[0])
    if (!Number.isFinite(pid) || !pid) continue
    map.set(pid, { name: String(cols[1] ?? ''), start: cols[2] ? `${cols[2]}（本地）` : null })
  }
  return map
}

/** tasklist 兜底：只有进程名，没有启动时间。 */
export async function tasklistNames(timeoutMs, opts) {
  const text = await run('tasklist', ['/fo', 'csv', '/nh'], timeoutMs, opts)
  const map = new Map()
  for (const line of String(text).split(/\r?\n/)) {
    const m = line.match(/^"([^"]+)","(\d+)"/)
    if (m) map.set(Number(m[2]), { name: m[1], start: null })
  }
  return map
}

/* ───────────── ports ───────────── */

/**
 * 探测端口清单。返回 { rows, psError, nameSource }：
 * 每行 { port, listening, pid?, name?, start?, note? }；
 * 启动时间拿不到就 'UNKNOWN'，原因写在该行 note 里。
 * opts.signal：宿主的取消信号，取消时抛出（由执行器归为 ABORTED）。
 */
export async function probePorts(cfg, opts = {}) {
  const signal = opts.signal
  throwIfAborted(signal)
  let map
  try {
    map = parseNetstatListeners(await run('netstat', ['-ano', '-p', 'TCP'], cfg.netstatTimeoutMs, { signal }))
  } catch (e) {
    if (signal?.aborted) throw abortError(signal)
    return { error: `netstat 失败：${e.message ?? e}`, rows: [] }
  }
  const listening = cfg.ports.filter((p) => map.has(p))
  let infos = new Map()
  let psError = null
  let nameSource = null
  if (listening.length) {
    const pids = [...new Set(listening.map((p) => map.get(p)))]
    // wmic（~0.9s，名字+启动时间）先行；wmic 不存在时走 CIM（~1-2s）；都不行才 tasklist（~2.3s 全表，只有名字）。
    try {
      infos = await procInfo(pids, cfg.procTimeoutMs, { signal })
      if (infos.size) nameSource = 'wmic'
    } catch (e) {
      if (signal?.aborted) throw abortError(signal)
      psError = String(e.message ?? e)
      if (e?.code === 'ENOENT') {
        try {
          infos = await cimInfo(pids, cfg.cimTimeoutMs ?? DEFAULTS.cimTimeoutMs, { signal })
          if (infos.size) { nameSource = 'cim'; psError = null }
        } catch (e2) {
          if (signal?.aborted) throw abortError(signal)
          psError = `${psError}；CIM：${String(e2.message ?? e2)}`
        }
      }
    }
    if (!infos.size) {
      try { infos = await tasklistNames(cfg.tasklistTimeoutMs, { signal }) } catch (e) { /* 名字也拿不到 → UNKNOWN */ if (signal?.aborted) throw abortError(signal) }
      if (infos.size) nameSource = 'tasklist'
    }
  }
  const rows = cfg.ports.map((p) => {
    if (!map.has(p)) return { port: p, listening: false }
    const pid = map.get(p)
    const info = infos.get(pid)
    const unknownNote = psError
      ? 'UNKNOWN（进程启动时间查询失败，原因见报告末尾注）'
      : (info && info.start == null ? 'UNKNOWN（该进程拿不到创建时间）' : '')
    return {
      port: p,
      listening: true,
      pid,
      name: info?.name || 'UNKNOWN',
      start: info?.start || unknownNote || 'UNKNOWN',
      nameSource: info?.start ? undefined : nameSource,
    }
  })
  return { rows, psError: psError ?? undefined, nameSource }
}

/* ───────────── disk ───────────── */

/** 最近一次 disk 扫描的快照统计（供开场注入引用，避免在注入期做昂贵的递归统计）。 */
let lastDiskStats = null

/** 单个条目的递归大小；全局文件数上限，触顶后停止扩张（口径标注 partial）。 */
function makeDupper(cap, signal) {
  let files = 0
  let capped = false
  // 每层的文件 stat 并发（串行 await 7k+ 次实测 >3s，是整条链的瓶颈）；子目录递归保持串行控深度。
  const du = async (dir, depth) => {
    if (capped || depth > 12) return 0
    throwIfAborted(signal)
    let list
    try { list = await readdir(dir, { withFileTypes: true }) } catch { return 0 }
    const subDirs = []
    const sizes = await Promise.all(list.map(async (it) => {
      const p = join(dir, it.name)
      if (it.isDirectory()) { subDirs.push(p); return 0 }
      files++
      try { return (await stat(p)).size } catch { return 0 }
    }))
    let sum = sizes.reduce((a, b) => a + b, 0)
    if (files >= cap) { capped = true; return sum }
    for (const p of subDirs) {
      sum += await du(p, depth + 1)
      if (capped) break
    }
    return sum
  }
  return { du, capped: () => capped, files: () => files }
}

/**
 * 磁盘体检。返回 { drives, temp }：
 * temp 含 totalBytes / items / snapshotCount / snapshotBytes / top5 / partial。
 */
export async function scanDisk(cfg, opts = {}) {
  const signal = opts.signal
  const drives = []
  for (const d of cfg.drives) {
    try {
      const s = statfsSync(d + sep)
      const totalGb = (s.blocks * s.bsize) / 2 ** 30
      const freeGb = (s.bfree * s.bsize) / 2 ** 30
      drives.push({ drive: d, totalGb: +totalGb.toFixed(1), freeGb: +freeGb.toFixed(1), freePct: `${Math.round((freeGb / totalGb) * 100)}%` })
    } catch (e) {
      drives.push({ drive: d, error: String(e.code ?? e.message ?? e) })
    }
  }
  const tempRoot = resolveTempDir(cfg)
  const temp = { dir: tempRoot }
  let entries
  try {
    entries = await readdir(tempRoot, { withFileTypes: true })
  } catch (e) {
    temp.error = String(e.code ?? e.message ?? e)
    return { drives, temp }
  }
  const { du, capped, files } = makeDupper(cfg.scanFileCap, signal)
  const items = []
  for (const e of entries) {
    throwIfAborted(signal)
    const p = join(tempRoot, e.name)
    let sizeBytes = 0
    if (e.isDirectory()) sizeBytes = await du(p, 0)
    else { try { sizeBytes = (await stat(p)).size } catch { /* 跳过 */ } }
    items.push({
      name: e.name,
      isDir: e.isDirectory(),
      sizeBytes,
      snapshot: e.isDirectory() && e.name.startsWith(cfg.snapshotPrefix),
    })
  }
  const snapshots = items.filter((i) => i.snapshot)
  temp.totalBytes = items.reduce((s, i) => s + i.sizeBytes, 0)
  temp.items = items.length
  temp.scannedFiles = files()
  temp.partial = capped()
  temp.snapshotCount = snapshots.length
  temp.snapshotBytes = snapshots.reduce((s, i) => s + i.sizeBytes, 0)
  lastDiskStats = { snapshotCount: temp.snapshotCount, snapshotBytes: temp.snapshotBytes }
  temp.top5 = [...items].sort((a, b) => b.sizeBytes - a.sizeBytes).slice(0, 5)
    .map((i) => ({ name: i.name, sizeBytes: i.sizeBytes }))
  return { drives, temp }
}

/* ───────────── session ───────────── */

/**
 * 当前会话 id。0.2.2 与 0.4 里工具执行上下文都是 exec.agent（Agent.id 就是 SessionId）；
 * 斜杠命令那边把 invocation.agent 包成同样的形状传进来。旧写法 exec.sessionId 只留作兜底。
 * @returns {{ id: string, from: string | null }}
 */
export function sessionIdOf(exec) {
  const fromAgent = exec?.agent?.id
  if (fromAgent != null && String(fromAgent)) return { id: String(fromAgent), from: 'exec.agent.id' }
  if (exec?.sessionId != null && String(exec?.sessionId)) return { id: String(exec.sessionId), from: 'exec.sessionId' }
  return { id: '', from: null }
}

/**
 * 当前会话用量。数据源：SurfCore 遥测（token-usage.jsonl，b 是每次上报的增量）。
 * 拿不到的字段一律 'UNKNOWN' + 原因，不估、不编。
 */
export function scanSession(cfg, exec) {
  const { id: sid, from: sidSource } = sessionIdOf(exec)
  const out = {
    sessionId: sid || 'UNKNOWN',
    sessionIdFrom: sidSource ?? '执行上下文里没有会话标识（exec.agent.id / exec.sessionId 都是空）',
  }
  if (!sid) {
    out.turns = 'UNKNOWN'
    out.tokens = 'UNKNOWN'
    out.reason = '上下文里拿不到 sessionId，无法在遥测里定位本会话'
    return out
  }
  if (!String(cfg.surfcoreStateDir ?? '').trim()) {
    out.turns = 'UNKNOWN'
    out.tokens = 'UNKNOWN'
    out.reason = '未配置 surfcoreStateDir——session 段需要 SurfCore 遥测目录（config.surfcoreStateDir），没配就恒 UNKNOWN'
    return out
  }
  const needle = `"sid":"${sid}"`
  let turns = 0
  const b = { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0 }
  let lastTs = 0
  let hit = false
  let text = ''
  try {
    text = readFileSync(join(cfg.surfcoreStateDir, 'token-usage.jsonl'), 'utf8')
  } catch (e) {
    out.turns = 'UNKNOWN'
    out.tokens = 'UNKNOWN'
    out.reason = `遥测读取失败：${String(e.code ?? e.message ?? e)}`
    return out
  }
  for (const line of text.split('\n')) {
    if (!line.includes(needle)) continue
    let j
    try { j = JSON.parse(line) } catch { continue }
    if (j?.sid !== sid) continue
    hit = true
    if (j.k === 'turn') turns = Math.max(turns, Number(j.turn) || 0)
    for (const key of Object.keys(b)) b[key] += Number(j.b?.[key]) || 0
    lastTs = Math.max(lastTs, Number(j.t) || 0)
  }
  if (!hit) {
    out.turns = 'UNKNOWN'
    out.tokens = 'UNKNOWN'
    out.reason = `遥测（token-usage.jsonl）里没有本会话（${sid}）的行——本会话可能不走 SurfCore 桥接遥测`
    return out
  }
  out.turns = turns
  out.tokens = b
  out.tokensNote = 'b 为每次上报的增量，按 sid 求和（非累计口径）'
  out.lastReportAt = new Date(lastTs).toISOString()
  return out
}

/* ───────────── 报告渲染 ───────────── */

const MB = (n) => (n >= 1024 * 1024 * 1024 ? `${(n / 2 ** 30).toFixed(2)}G` : `${(n / 1024 / 1024).toFixed(1)}M`)

/** 组装 ≤4KB 的 report；detail 另附完整 JSON。 */
export function buildReport({ ports, disk, session, elapsedMs, generatedAt }) {
  const lines = []
  lines.push(`【环境自检】${generatedAt}（耗时 ${(elapsedMs / 1000).toFixed(1)}s）`)
  if (ports?.disabled) {
    lines.push('— 端口：未配置 ports（Config.ports 为空）。')
    lines.push('  在 profile 的 cordis.patch.yml 里给本插件加 config: { ports: [3000, 8080] }，或改面板里的实例 config。')
  } else if (ports?.error) {
    lines.push(`— 端口：${ports.error}`)
  } else if (ports) {
    const alive = ports.rows.filter((r) => r.listening)
    const dead = ports.rows.filter((r) => !r.listening).map((r) => r.port)
    lines.push(`— 端口（活 ${alive.length}/${ports.rows.length}）`)
    for (const r of alive) {
      lines.push(`${r.port} ● ${r.name} pid=${r.pid} 启动=${r.start}`)
    }
    lines.push(`未监听：${dead.join(' ') || '（无）'}`)
    if (ports.psError) lines.push(`注：进程启动时间查询失败（${ports.psError.slice(0, 80)}），名字走 tasklist 兜底`)
  }
  if (disk) {
    lines.push('— 磁盘')
    for (const d of disk.drives) {
      lines.push(d.error ? `${d.drive} 读取失败：${d.error}` : `${d.drive} 总 ${d.totalGb}G / 余 ${d.freeGb}G（${d.freePct}）`)
    }
    const t = disk.temp
    if (t.error) {
      lines.push(`— Temp：读取失败 ${t.error}`)
    } else {
      lines.push(`— Temp（${t.items} 项${t.partial ? '，partial：超扫描上限，数值偏小' : ''}）：合计 ${MB(t.totalBytes)}；dsh-* 快照 ${t.snapshotCount} 个 / ${MB(t.snapshotBytes)}`)
      const top = t.top5.map((i) => `${i.name} ${MB(i.sizeBytes)}`).join('、')
      lines.push(`最大 5 项：${top}`)
    }
  }
  if (session) {
    lines.push('— 本会话')
    lines.push(`sessionId=${session.sessionId}（来自 ${session.sessionIdFrom}）`)
    if (session.turns === 'UNKNOWN') {
      lines.push(`轮数/token：UNKNOWN —— ${session.reason ?? ''}`)
    } else {
      const b = session.tokens
      lines.push(`轮数 ${session.turns}；token：入(未缓存) ${b.cacheMiss} / 缓存读 ${b.cacheHit} / 缓存写 ${b.cacheWrite} / 出 ${b.output} / 推理 ${b.reasoning}（增量求和口径，末次上报 ${session.lastReportAt}）`)
    }
  }
  let text = lines.join('\n')
  const LIMIT = 4096
  if (text.length > LIMIT) text = `${text.slice(0, LIMIT - 40)}\n…（超 ${LIMIT}B 已截断，完整数据在 detail）`
  return text
}

/* ───────────── 共享执行路径（工具、/env 命令、面板路由的同一份实现） ───────────── */

/** one operation, three callers：env_doctor 工具、/env 命令、面板路由都走这里，不许各写一份扫描逻辑。
 *  exec：{ agent?, sessionId?, signal? }——工具原样透传宿主的 exec；命令层包 invocation.agent；路由层只给 signal。 */
export async function runEnvironmentReport(cfg, what, exec) {
  what = WHATS.includes(what) ? what : 'all'
  const signal = exec?.signal
  throwIfAborted(signal)
  const t0 = Date.now()
  const wantPorts = what === 'ports' || what === 'all'
  const wantDisk = what === 'disk' || what === 'all'
  const wantSession = what === 'session' || what === 'all'
  // ports（子进程串行链）与 disk（fs 扫描）并行；session 读 ~0.5MB 同步文件。
  const portsEmpty = wantPorts && (!Array.isArray(cfg.ports) || cfg.ports.length === 0)
  const [ports, disk] = await Promise.all([
    portsEmpty ? Promise.resolve({ disabled: true }) : (wantPorts ? probePorts(cfg, { signal }) : Promise.resolve(null)),
    wantDisk ? scanDisk(cfg, { signal }) : Promise.resolve(null),
  ])
  const session = wantSession ? scanSession(cfg, exec) : null
  const elapsedMs = Date.now() - t0
  const generatedAt = new Date().toISOString()
  const report = buildReport({ ports, disk, session, elapsedMs, generatedAt })
  const detail = JSON.stringify({ generatedAt, elapsedMs, ports, disk, session })
  return { report, detail }
}

/* ───────────── 面板数据路由（浏览器半边 fetch 这里；不经过模型） ───────────── */

/** GET /dsh-env-doctor/report?what=ports|disk|session|all → JSON。
 *  客户端断开（res 关闭而未写完）就中止扫描——与工具侧响应 exec.signal 是同一个道理。 */
function makeReportHandler(cfg, log) {
  return async (req, res) => {
    const started = Date.now()
    const controller = new AbortController()
    res.on('close', () => { if (!res.writableEnded) controller.abort() })
    const send = (status, body) => {
      if (res.writableEnded) return
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { send(405, { ok: false, error: '只支持 GET' }); return }
    let what = 'all'
    try { what = String(new URL(req.url ?? '/', 'http://localhost').searchParams.get('what') ?? 'all') } catch { /* 保持 all */ }
    if (!WHATS.includes(what)) { send(400, { ok: false, error: 'what 只能是 ports|disk|session|all' }); return }
    try {
      const { report, detail } = await runEnvironmentReport(cfg, what, { signal: controller.signal })
      send(200, { ok: true, what, report, detail, elapsedMs: Date.now() - started, generatedAt: new Date().toISOString() })
    } catch (e) {
      if (controller.signal.aborted) return // 客户端已经走了，不用回
      log(`面板路由出错：${e?.message ?? e}`)
      send(500, { ok: false, error: String(e?.message ?? e) })
    }
  }
}

/* ───────────── 开场注入与常驻提示 ───────────── */

/** 新会话开场注入的便宜快照：只读盘符元数据与 Temp 一层目录，不探端口（spawn 一串
 *  子进程会拖慢首轮，端口留给 /env 与工具按需查）。看板卡数归 task-board 的注入段——
 *  跨包不重复实现同一逻辑。 */
function buildStartupSnapshot(cfg) {
  const lines = []
  try {
    for (const d of cfg.drives) {
      try {
        const s = statfsSync(d + sep)
        const total = s.blocks * s.bsize
        const free = s.bfree * s.bsize
        if (total > 0) {
          const pct = Math.round((free / total) * 100)
          lines.push(`${d} 余 ${(free / 2 ** 30).toFixed(1)}G（${pct}%）${pct < 10 ? ' ⚠' : ''}`)
        }
      } catch { /* 盘不可读就跳过这一行 */ }
    }
    try {
      const tempRoot = resolveTempDir(cfg)
      let count = 0
      for (const e of readdirSync(tempRoot, { withFileTypes: true })) {
        if (e.isDirectory() && e.name.startsWith(cfg.snapshotPrefix)) count += 1
      }
      if (count > 0) {
        const cached = lastDiskStats?.snapshotCount === count && lastDiskStats.snapshotBytes
          ? `，上次实测 ${MB(lastDiskStats.snapshotBytes)}`
          : ''
        const warn = count >= 40 ? ' ⚠ 该清了' : ''
        lines.push(`Temp 下 ${cfg.snapshotPrefix}* 快照 ${count} 个${cached}${warn}`)
      }
    } catch { /* Temp 不可读就跳过这一行 */ }
    lines.push('要端口明细打 /env（或点左侧「环境体检」），要看板打 /board。')
  } catch { /* 组装期任何异常都返回空，绝不让注入毁掉请求 */ }
  return lines.join('\n')
}

/** 监听 agent/created、agent/disposed：每个新会话注入一次快照（返回非空文本才记「给过」，
 *  工作区/数据没就绪时留着下次再试），并按会话注册常驻提示。
 *  两个 systemPrompt 段都挂在 **agent 作用域**（root 上没有 systemPrompt 服务——
 *  真宿主实测 `cannot get property "systemPrompt" without inject`，报告 §7.3）。
 *  注册到 agent.ctx 的 effect 自己另存 disposer（键 sessionId，数组）——别人 dispose
 *  agent.ctx 不代表这张表干净了。 */
function watchAgentsForInjection(root, { cfg, log, buildSnapshot }) {
  if (typeof root.on !== 'function') { log('宿主 ctx 没有 .on，跳过开场注入监听'); return null }
  const injected = new Set()
  const perSession = new Map() // sid → [disposer, …]：常驻提示 + 一次性快照，同生命周期
  const track = (sid, d) => {
    if (typeof d !== 'function') return
    const arr = perSession.get(sid) ?? []
    arr.push(d)
    perSession.set(sid, arr)
  }
  const fixed = [
    '【这台机器的现状工具】只读、无副作用，随时可调：',
    '- 话题里出现 端口/服务/没起来/磁盘/空间/C 盘/token/会话/重启 → 先调 env_doctor，别凭印象说',
    '- 话题里出现 卡/任务/待办/进度/哪张没做完/谁卡住 → 先调 task_board',
    '- 用户只是聊天、打招呼、问概念 → 不要调',
    '- 一次回答里同一工具最多调一次，结论要带上实测数字（UNKNOWN 就写 UNKNOWN 和原因）',
    '用户也可以直接打 /env、/board 自己看，或点左侧「环境体检」面板，不经过你。',
  ].join('\n')
  const offCreated = root.on('agent/created', (payload) => {
    try {
      const agent = payload?.agent
      const sid = String(agent?.id ?? '')
      if (!sid || typeof agent?.ctx?.effect !== 'function') return
      // 常驻提示（每轮都在）：agent 作用域注册，有自证日志
      const hintDispose = agent.ctx.effect(() => agent.ctx.systemPrompt.context({
        name: 'env-doctor:tool-hints',
        order: 910,
        interpolate: false,
        text: () => fixed,
      }), `env-doctor.hints.${sid}`)
      track(sid, hintDispose)
      log(`hints registered session=${sid}`)
      // 一次性快照注入
      const dispose = agent.ctx.effect(() => agent.ctx.systemPrompt.context({
        name: 'env-doctor:snapshot',
        order: cfg.autoInjectOrder,
        interpolate: false,
        text: () => {
          try {
            if (!cfg.autoInject || injected.has(sid)) return ''
            let text = buildSnapshot()
            if (!text) return ''
            if (text.length > cfg.autoInjectChars) text = `${text.slice(0, cfg.autoInjectChars)}…`
            injected.add(sid)
            log(`auto-inject session=${sid} chars=${text.length}`)
            return text
          } catch (e) {
            log(`注入渲染失败：${e?.message ?? e}`)
            return ''
          }
        },
      }), `env-doctor.inject.${sid}`)
      track(sid, dispose)
    } catch (e) { log(`agent/created 处理失败：${e?.message ?? e}`) }
  })
  const offDisposed = root.on('agent/disposed', (payload) => {
    try {
      const sid = String(payload?.agent?.id ?? '')
      for (const d of perSession.get(sid) ?? []) { try { d?.() } catch { /* 忽略 */ } }
      perSession.delete(sid)
      injected.delete(sid)
    } catch { /* 清理失败不影响主流程 */ }
  })
  return () => {
    try { if (typeof offCreated === 'function') offCreated() } catch { /* 忽略 */ }
    try { if (typeof offDisposed === 'function') offDisposed() } catch { /* 忽略 */ }
    for (const arr of perSession.values()) { for (const d of arr) { try { d?.() } catch { /* 忽略 */ } } }
    perSession.clear()
    injected.clear()
  }
}

/* ───────────── 插件入口 ───────────── */

export function apply(root, config = {}) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  const disposers = []
  const log = (m) => { try { console.log(`[env-doctor] ${m}`) } catch { /* 日志失败不影响功能 */ } }
  if (z) log(`schemastery 已加载（${SCHEMA_FROM}）`)
  else log(`schemastery 没找到，Config 面板不可用（走 patch config，功能不降级）：${SCHEMA_TRIES.slice(-2).join('；')}`)
  try {
    root.inject(['tools'], (ctx) => {
      try {
        ctx.tools.register({
          name: 'env_doctor',
          description:
            '查这台机器的现状：常驻端口活没活（PID/进程名/启动时间）、磁盘剩多少、Temp 下 dsh-* 快照占多大、当前会话轮数与 token 消耗。'
            + '拿不到的字段标 UNKNOWN 并写明原因，不估不编。',
          parameters: {
            type: 'object',
            properties: {
              what: {
                type: 'string',
                enum: WHATS,
                description: '要查哪一类，默认 all。',
              },
            },
            required: [],
          },
          output: {
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['report', 'detail'],
              properties: {
                report: { type: 'string' },
                detail: { type: 'string' },
              },
            },
            render: (_args, value) => [{ type: 'text', text: String(value?.report ?? '') }],
          },
          // 工具卡片的待处理态标题（宿主本地呈现；不进模型）
          presentCall: (args) => ({ card: 'generic', title: `环境体检 · ${WHAT_LABEL[args?.what] ?? WHAT_LABEL.all}`, kind: 'read' }),
          // 与 /env 命令、面板路由共用 runEnvironmentReport（one operation, three callers）
          execute: async (args, exec) => runEnvironmentReport(cfg, args?.what ?? 'all', exec),
        })
      } catch (e) { log(`工具注册失败：${e?.message ?? e}`) }
    })
    // 面板数据路由：没有 webServer 服务（headless 宿主）就安静跳过
    root.inject(['webServer'], (ctx) => {
      try {
        ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: REPORT_ROUTE, handler: makeReportHandler(cfg, log) }), 'env-doctor: report route')
        log(`面板路由已注册 GET ${REPORT_ROUTE}`)
      } catch (e) { log(`面板路由注册失败（面板不可用，工具与 /env 不受影响）：${e?.message ?? e}`) }
    })
    // 命令层拿到的是绑定好 cfg 的包装（one operation, three callers 的同一份实现）
    const cmd = registerEnvCommand(root, { runEnvironmentReport: (what, exec) => runEnvironmentReport(cfg, what, exec), cfg, log })
    if (cmd) disposers.push(cmd)
    else log('没注册命令：宿主没有 commands 服务')
    const watch = watchAgentsForInjection(root, { cfg, log, buildSnapshot: () => buildStartupSnapshot(cfg) })
    if (watch) disposers.push(watch)
  } catch (e) { log(`apply 失败（已吞掉，功能可能不全）：${e?.message ?? e}`) }
  return () => { for (const d of disposers.reverse()) { try { d?.() } catch { /* 忽略 */ } } }
}

export const _internals = {
  DEFAULTS, WHATS, parseNetstatListeners, procInfo, cimInfo, parseCimLines, tasklistNames,
  probePorts, scanDisk, sessionIdOf, scanSession, buildReport, runEnvironmentReport, makeReportHandler, abortError,
}
