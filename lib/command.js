import { serviceOf } from './shared.js'

/** /env 斜杠命令：宿主侧直接执行，不产生模型消息、不烧 token。
 *  拿不到 commands 服务就安静跳过（headless / 老宿主），只记一行日志——
 *  不要把 'commands' 写进 inject 数组，那会让 headless 环境整棵树挂。
 *  runEnvironmentReport 由 index.js 传入（one operation, three callers）——注意是
 *  绑定好 cfg 的包装 `(what, exec) => …`，本文件不碰 cfg。
 *  0.2.2 与 0.4 的 invocation 都带 agent（接收这条命令的智能体，其 id 就是会话 id）
 *  与 signal（调用方的中止信号），原样包成 exec 传下去，session 段才拿得到会话。 */
export function registerEnvCommand(ctx, { runEnvironmentReport, log } = {}) {
  const commands = serviceOf(ctx, 'commands')
  if (!commands || typeof commands.register !== 'function') {
    log?.('没注册命令：宿主没有 commands 服务')
    return null
  }
  const WHATS = ['ports', 'disk', 'session', 'all']
  return commands.register({
    name: 'env',
    description: '查这台机器：常驻端口、磁盘剩余、DSH 快照占用、本会话 token（左侧「环境体检」面板同款数据）',
    input: { hint: '[ports|disk|session|all]' },
    handler(invocation) {
      const what = String(invocation?.rawInput ?? '').trim().toLowerCase() || 'all'
      if (!WHATS.includes(what)) {
        return { kind: 'error', text: '用法：/env [ports|disk|session|all]（也可以在左侧「环境体检」面板点按钮）' }
      }
      const exec = { agent: invocation?.agent, signal: invocation?.signal }
      return Promise.resolve()
        .then(() => runEnvironmentReport(what, exec))
        .then((r) => ({ kind: 'success', text: r.report }))
        .catch((e) => ({ kind: 'error', text: `/env 出错：${String(e?.message ?? e)}` }))
    },
  })
}
