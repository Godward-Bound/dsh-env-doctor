/**
 * dsh-env-doctor —— 浏览器半边：左侧导航的「环境体检」页
 *
 * 约定（0.4 实测：照 dsh-see-now 的写法，不打包、零依赖）：
 *   1. 自注册脚本：window.__ModuleLoader__.load({ id, factory })；factory 里 require('react')
 *   2. **id 必须是包名，不是短名**：0.4 的 client-modules 拿包名去查已注册的 factory，对不上就
 *      只往浏览器控制台抛 `loaded without registering "<包名>"`，宿主那头毫无异样、页面就是不出。
 *      本机 link 装在 @local/ 下所以包名是 @local/dsh-env-doctor；发布版由 sync.ps1 去掉 @local/，
 *      两边的 id / exports.name 都跟着 package.json 的 name 走。
 *   3. 进主导航靠 slots.inject('main') 注册页面、slots.inject('sidebar.panellist') 注册图标，
 *      两者的 id 相同，宿主点图标就打开那一页
 *   4. 宿主那边开 GET /dsh-env-doctor/report，这一页只做 fetch——不经过模型、不花 token
 */
window.__ModuleLoader__.load({
  // id 必须是包名（见上第 2 条）。不要在顶层再声明变量：宿主会把多个 bundle 拼进同一个
  // script 执行，顶层 const 会和别的插件撞名。名字只在 factory 里声明一次。
  id: 'dsh-env-doctor',
  factory: (require) => {
    const PKG = 'dsh-env-doctor'
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const API = '/dsh-env-doctor/report'
    const PANEL_ID = 'env-doctor.panel'
    const NS = 'dsh-env-doctor'
    // [key, 文案键]
    const WHATS = [['all', 'all'], ['ports', 'ports'], ['disk', 'disk'], ['session', 'session']]

    const zh = {
      title: '环境体检',
      nav: '环境体检',
      subtitle: '只读 · 不经过模型 · 每次点击现查',
      all: '全部',
      ports: '端口',
      disk: '磁盘',
      session: '会话',
      refresh: '刷新',
      loading: '检查中…',
      updated: '更新于',
      cost: '耗时',
      failed: '读取失败',
      empty: '点上面的按钮开始检查。',
      hint: '数据与 env_doctor 工具、/env 命令同源：netstat、statfs、Temp 扫描。',
    }
    const en = {
      title: 'Env doctor',
      nav: 'Env doctor',
      subtitle: 'Read-only · no model call · fresh on every click',
      all: 'All',
      ports: 'Ports',
      disk: 'Disk',
      session: 'Session',
      refresh: 'Refresh',
      loading: 'Checking…',
      updated: 'Updated',
      cost: 'in',
      failed: 'Failed to read',
      empty: 'Pick a section above to start.',
      hint: 'Same source as the env_doctor tool and /env: netstat, statfs and a Temp scan.',
    }

    let T = (key) => zh[key] ?? key

    const CSS = [
      '.ed-page{height:100%;min-height:0;display:flex;flex-direction:column;box-sizing:border-box;padding:20px 24px 16px;gap:12px;color:inherit;font-size:14px;line-height:1.6}',
      '.ed-head{display:flex;flex-wrap:wrap;align-items:flex-start;justify-content:space-between;gap:12px}',
      '.ed-title h1{margin:0;font-size:18px;font-weight:600;line-height:1.3}',
      '.ed-sub{margin:2px 0 0;color:rgba(128,128,128,.95);font-size:12px}',
      '.ed-actions{display:flex;flex-wrap:wrap;gap:6px}',
      '.ed-btn{appearance:none;border:1px solid rgba(128,128,128,.38);background:transparent;color:inherit;border-radius:8px;padding:5px 12px;font:inherit;font-size:13px;cursor:pointer;line-height:1.4}',
      '.ed-btn:hover:not(:disabled){background:rgba(128,128,128,.14)}',
      '.ed-btn:disabled{opacity:.55;cursor:default}',
      '.ed-btn.is-on{background:rgba(128,128,128,.22);border-color:rgba(128,128,128,.7)}',
      '.ed-btn:focus-visible{outline:2px solid currentColor;outline-offset:2px}',
      '.ed-status{margin:0;font-size:12px;color:rgba(128,128,128,.95);min-height:1.4em}',
      '.ed-report{flex:1 1 auto;min-height:0;margin:0;overflow:auto;white-space:pre-wrap;word-break:break-word;border:1px solid rgba(128,128,128,.25);border-radius:10px;padding:12px 14px;font:12.5px/1.65 ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace;background:rgba(128,128,128,.07)}',
      '.ed-report.is-loading{opacity:.6}',
      '.ed-ok{color:#3fae6c}',
      '.ed-warn{color:#d49a2a}',
      '.ed-hint{margin:0;font-size:12px;color:rgba(128,128,128,.95)}',
    ].join('\n')

    function installStyles() {
      const style = document.createElement('style')
      style.setAttribute('data-dsh-env-doctor', '')
      style.textContent = CSS
      document.head.appendChild(style)
      return () => style.remove()
    }

    /** 导航图标：圆角方框里一条心跳线。纯几何、无外链。 */
    function Mark({ size = 20 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 20 20', 'aria-hidden': 'true',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
      },
        h('rect', { x: 2.5, y: 3.5, width: 15, height: 13, rx: 3 }),
        h('path', { d: 'M4.5 10.5h3l1.6-3.6 2.4 6.2 1.7-2.6h2.3' }))
    }

    /** 报告里哪些行值得换个颜色：活着的端口行绿色；警告/UNKNOWN/失败行琥珀色。 */
    function lineClass(line) {
      if (/ ● /.test(line)) return 'ed-ok'
      if (/⚠|UNKNOWN|读取失败|未监听：(?!（无）)/.test(line)) return 'ed-warn'
      return ''
    }

    function fmtClock(ms) {
      const d = new Date(ms)
      const p = (n) => String(n).padStart(2, '0')
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    }

    function Panel() {
      const [what, setWhat] = useState('all')
      const [state, setState] = useState({ status: 'idle', what: null })
      const seq = useRef(0)

      const load = useCallback(async (next) => {
        const target = next ?? what
        const id = ++seq.current
        setState((s) => ({ status: 'loading', what: target, report: s.report }))
        try {
          const res = await fetch(`${API}?what=${encodeURIComponent(target)}`, { credentials: 'same-origin', headers: { accept: 'application/json' } })
          const body = await res.json().catch(() => null)
          if (id !== seq.current) return // 已有更新的请求，丢弃旧结果
          if (!res.ok || !body || body.ok !== true) {
            setState({ status: 'error', what: target, error: (body && body.error) || `HTTP ${res.status}` })
          } else {
            setState({ status: 'ready', what: target, report: String(body.report ?? ''), elapsedMs: body.elapsedMs, at: Date.now() })
          }
        } catch (e) {
          if (id !== seq.current) return
          setState({ status: 'error', what: target, error: String((e && e.message) || e) })
        }
      }, [what])

      // 首次进入自动查一次「全部」
      useEffect(() => { load('all') }, [])

      const loading = state.status === 'loading'
      const pick = (key) => { setWhat(key); load(key) }
      const statusText = loading
        ? `${T('loading')} ${T(what)}`
        : state.status === 'ready'
          ? `${T('updated')} ${fmtClock(state.at)} · ${T('cost')} ${(Number(state.elapsedMs) / 1000 || 0).toFixed(1)}s`
          : ''

      const body = state.status === 'error'
        ? `${T('failed')}：${state.error}`
        : (state.status === 'ready' || loading) && state.report
          ? state.report
          : T('empty')

      return h('main', { className: 'ed-page', 'aria-label': T('title') },
        h('header', { className: 'ed-head' },
          h('div', { className: 'ed-title' }, h('h1', null, T('title')), h('p', { className: 'ed-sub' }, T('subtitle'))),
          h('div', { className: 'ed-actions', role: 'group', 'aria-label': T('title') },
            WHATS.map(([key, label]) => h('button', {
              key,
              type: 'button',
              className: 'ed-btn' + (what === key ? ' is-on' : ''),
              'aria-pressed': what === key ? 'true' : 'false',
              disabled: loading,
              onClick: () => pick(key),
            }, T(label))),
            h('button', {
              type: 'button',
              className: 'ed-btn',
              disabled: loading,
              onClick: () => load(what),
              title: T('refresh'),
            }, T('refresh')))),
        h('p', { className: 'ed-status', 'aria-live': 'polite' }, statusText),
        h('pre', { className: 'ed-report' + (loading ? ' is-loading' : ''), 'aria-busy': loading ? 'true' : 'false' },
          body.split('\n').map((line, i) => h('span', { key: i, className: lineClass(line) || undefined }, `${line}\n`))),
        h('p', { className: 'ed-hint' }, T('hint')))
    }

    function apply(ctx) {
      ctx.effect(() => installStyles(), 'dsh-env-doctor: styles')
      if (typeof ctx.locale?.register === 'function') {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-env-doctor: locale')
      }
      if (typeof ctx.locale?.bind === 'function') {
        const bound = ctx.locale.bind(NS)
        // 宿主字典里缺键时 bind 多半原样返回键名——这时退回内置中文
        T = (key) => { try { const v = bound(key); return typeof v === 'string' && v && v !== key ? v : (zh[key] ?? key) } catch { return zh[key] ?? key } }
      }
      ctx.effect(() => ctx.slots.inject('main', () => {
        const removePage = ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel)
        const removeIcon = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_ID, order: 68, label: () => T('nav'),
        }, Mark))
        return () => { removeIcon?.(); removePage?.() }
      }), 'dsh-env-doctor: panel')
    }

    exports.name = PKG
    exports.inject = ['slots', 'locale']
    exports.apply = apply
    return module.exports
  },
})
