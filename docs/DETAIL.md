# dsh-env-doctor · 环境自检

## 是什么

一个 Host-only 的体检工具，外加一个不经过模型的面板。三个入口、同一条实现路径（`runEnvironmentReport`）：

- 工具 `env_doctor`（模型调）
- 斜杠命令 `/env [ports|disk|session|all]`（你打，不烧 token）
- 左侧导航「环境体检」面板（你点，不烧 token；v0.3.0 起）

一次调用回答四个问题：

1. **ports** —— 配置清单里的端口，哪个在监听、PID、进程名、进程启动时间。
2. **disk** —— 各盘 total/free；系统 Temp 下 `dsh-*` 快照的个数与总大小；Temp 总和与最大的 5 个子项。
3. **session** —— 当前会话的轮数与 token 消耗（数据来自 SurfCore 遥测，按 sessionId 匹配；没配遥测目录就恒 UNKNOWN）。
4. **all** —— 以上全部（默认）。

## 参数

`what`：`ports` / `disk` / `session` / `all`（默认 `all`）。

## 快速开始

装好后 `env_doctor` 默认不带端口清单（不猜你机器上在跑什么）。给它一份要盯的端口：

- 在 Plugin Manager 里给这个实例的 config 加 `ports: [3000, 8080]`；或
- 在 profile 的 `cordis.patch.yml` 里加覆盖条目：

  ```yaml
  - id: env-doctor
    name: dsh-env-doctor
    config:
      ports: [3000, 8080]
  ```

不配 ports 也不会崩：`env_doctor(what=ports)` 返回一段「怎么配」的引导。

## 口径（读输出之前先看这段）

- **进程启动时间**来自定点查询，三级兜底：wmic（~0.9s，名字 + 创建时间）→ wmic 不存在时（Windows 11 24H2 起被移除）PowerShell CIM（~1-2s，`cimTimeoutMs` 上限 4s）→ 都不行才 `tasklist`（~2.3s 全表，只有名字）。启动时间拿不到标 `UNKNOWN`（原因写在该行末尾或报告末尾注）。
- **Temp 根**：显式配了 `tempDir` 就用它；否则用 `os.tmpdir()`。若 `os.tmpdir()` 的路径里含 `dsh-`（DSH 会把子进程的 TEMP 重定向到自己的私有目录），自动退回 `%LOCALAPPDATA%\Temp`。最终扫了哪个目录，输出 detail 里会写。
- **快照扫描**递归全 Temp（几千文件量级，亚秒完成）。防御性上限：20 万文件，触顶后该项标 `partial`（口径写进 detail）。
- **session 数据**按 sessionId 匹配 SurfCore 遥测文件（`token-usage.jsonl` 的 `sid`/`turn`/`b` 字段）。没配 `surfcoreStateDir`、当前会话不走桥接遥测、或遥测里没有该会话的行，字段标 `UNKNOWN` 并写明原因——**不估、不编**。
- 遥测里 `b` 是**每次上报的增量**（不是累计），所以 token 消耗 = 按 sid 求和。

## Config（可配）

| 键 | 默认 | 说明 |
|---|---|---|
| `ports` | `[]` | 要体检的端口清单；空 = 返回配置引导 |
| `drives` | C/D/E/F | 要体检的盘 |
| `tempDir` | 空 = `os.tmpdir()`（含 `dsh-` 时退回 `%LOCALAPPDATA%\Temp`） | 快照扫描根 |
| `snapshotPrefix` | `dsh-` | 快照目录前缀 |
| `surfcoreStateDir` | 空 | SurfCore 遥测目录；不配则 session 段恒 UNKNOWN |
| `scanFileCap` | 200000 | 递归扫描的文件数上限 |
| `autoInject` | `true` | 新会话开场注入开关 |
| `autoInjectChars` | 600 | 注入文本预算（超长截断加 `…`） |
| `autoInjectOrder` | 900 | 注入段在系统提示里的排序 |

用户路径（ports / tempDir / surfcoreStateDir）集中在 Config，代码里不散落。子进程超时（`netstatTimeoutMs` 1200 / `procTimeoutMs` 2000 / `cimTimeoutMs` 4000 / `tasklistTimeoutMs` 2200，单位 ms）只在 `DEFAULTS` 里，要改走实例 config。

## 面板（左侧导航「环境体检」）

浏览器半边是 `client.js`（不打包、零依赖，照 dsh-yubagu 的写法自注册到 `window.__ModuleLoader__`）：

- 进页面自动查一次「全部」；按钮 [全部] [端口] [磁盘] [会话] [刷新]，每次点击现查。
- 数据来自宿主路由 `GET /dsh-env-doctor/report?what=ports|disk|session|all`（`webServer.register`，exact 匹配，只收 GET/HEAD），返回 `{ ok, what, report, detail, elapsedMs, generatedAt }`。路由、工具、`/env` 走同一个 `runEnvironmentReport`，三处数字必然一致。
- `fetch` 带 `credentials: 'same-origin'`——宿主默认要鉴权，同源请求自带。
- 活端口行绿色、警告/UNKNOWN/失败行琥珀色；加载中按钮全禁用；慢的旧响应晚到会被丢弃（序号计数），不会覆盖新结果。
- 客户端中途关掉页面 → 路由这边 `AbortController` 跟着中止扫描，不空跑。
- headless / 老宿主没有 `webServer` 服务时路由安静跳过（日志一行），工具与 `/env` 不受影响。
- 客户端脚本用 `window.__ModuleLoader__.load({ id, factory })` 自注册，**`id` 必须是包名**（0.4 的 client-modules 拿 `package.json` 的 `name` 去查已注册的 factory；对不上只在浏览器控制台抛 `loaded without registering`，宿主那头毫无异样）。本机 `link:` 装在 `@local/dsh-env-doctor` 下，发布版由 `sync.ps1` 去掉 `@local/`，`exports.name` 跟着同一个值走。v0.3.1 修的就是这个——v0.3.0 写成短名 `dsh-env-doctor`，面板在桌面端不出现。

## 斜杠命令与开场注入

- `/env [ports|disk|session|all]`：宿主侧直接执行 `env_doctor` 的**同一条实现路径**（`runEnvironmentReport`，工具 / 命令 / 面板路由共用），结果不进模型历史、不烧 token。0.4 的 `invocation.agent` / `invocation.signal` 原样包成 exec 传下去，session 段才拿得到会话、用户中止才会真的停。headless / 老宿主没有 commands 服务时自动跳过（日志一行「没注册命令」），工具不受影响。
- **新会话开场注入**（默认开，`autoInject=false` 关）：每个新会话第一轮注入一段便宜快照——各盘剩余（<10% 标 ⚠）与 Temp 下 `dsh-*` 快照个数（≥40 标「该清了」，大小引用最近一次 disk 扫描的实测值）。**不探端口**；看板卡数由 task-board 的注入段负责（跨包不重复实现同一逻辑）。每次成功注入在日志留 `auto-inject session=<id> chars=<n>`；`text()` 全分支 try/catch 返回空，不会毁掉请求组装。
- **常驻提示**：通过 `systemPrompt.context` 注册固定文本，告诉模型什么时候主动调 `env_doctor` / `task_board`（话题触发词与「同一工具最多调一次」的规矩见 README）。`systemPrompt.section()` 的完整参数未实测，按任务卡 §2.3 退回已验证的 `context()` 形式。

## 零依赖

只用 Node 内置模块（`node:fs` / `node:fs/promises` / `node:child_process` / `node:path` / `node:os`）。Schemastery 从宿主加载（顺序：bare import → 各 profile 的 `node_modules` → 宿主安装目录的 `resources/app/dsh/node_modules`，见 `lib/schemastery.js`），加载失败则 Config 不导出，一切走 `cordis.patch.yml` 的 config 与内置默认值，功能不降级。

## 平台与性能预算

端口探测用 `netstat -ano` / `wmic` / `tasklist`，仅支持 Windows。单次调用目标 < 5 秒：netstat（~50ms）+ wmic 定点查（~0.9s）与磁盘递归（~0.4s）**并行**；全部子进程带超时，超时按降级路径出数，不空转。

## 兼容的 harness 版本

在 **0.2.2-rc.5** 与 **0.4.0-rc.1** 上实测通过。`package.json` 声明 `engines.dsh: ">=0.2.2-rc.1 <0.5.0-0"`——0.4 起启动器按这个范围拦截插件，范围外的版本不加载（宁可不下，也不带病上）。

0.3.0 为适配 0.4 做的事（0.2.2 上同样生效，不降级）：

- **取消信号**：DSH 0.4 契约要求异步工作响应 `exec.signal`。扫描/子进程前先看一眼，取消时抛 `signal.reason`（没有就抛 `AbortError`），由执行器归为 ABORTED。
- **会话 id**：优先 `exec.agent.id`（0.2.2 与 0.4 的工具执行上下文都是它），旧写法 `exec.sessionId` 只留兜底。
- **工具卡片标题** `presentCall`：「环境体检 · 端口 / 磁盘 / 会话 / 全部」，宿主本地呈现，不进模型。
- **CIM 兜底**：给没有 wmic 的新系统补 PowerShell 路径（见上）。
- **面板 + 路由**（E1 试点）：见上。

用到的宿主接口在两版里形状一致：`tools.register`（原生 ToolDefinition，`parameters` 是原始 JSON Schema）、`commands.register`、`agent/created` · `agent/disposed`、`systemPrompt.context`、`webServer.register`；客户端侧 `slots.inject/register` 与 `locale.register/bind`。
