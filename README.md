<div align="center">

# 🔍 dsh-env-doctor

**一条调用，看清这台 Windows 机器现在的状态**
**哪些端口在监听 · 各盘还剩多少 · DSH 的快照在 Temp 里占了多少**
**工具一句话问 · `/env` 一条命令看 · 左侧面板一键体检，都不经过模型**

[![Platform](https://img.shields.io/badge/platform-Windows%20only-0078d4)](https://github.com/Godward-Bound/dsh-env-doctor)
[![License](https://img.shields.io/badge/license-MIT-3fb950)](LICENSE)
[![Dependencies](https://img.shields.io/badge/dependencies-zero-3fb950)](https://github.com/Godward-Bound/dsh-env-doctor)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-8a63d2)](https://nodejs.org)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--rc.1%20%3C0.5.0-8a63d2)](https://github.com/deepseek-ai/deepseek-harness)
[![Network](https://img.shields.io/badge/network-calls-none-3fb950)](https://github.com/Godward-Bound/dsh-env-doctor)

**简体中文** · [English](README.en.md)

</div>

---

DSH 插件：注册一个只读工具 `env_doctor`、一条 `/env` 斜杠命令，外加左侧导航里一个不经过模型的「环境体检」面板——三个入口走同一条实现路径，数字必然一致。零依赖、不联网、不改主机任何东西。

DSH 每次会话动作都在 Temp 下落一个 `dsh-*` 快照目录，从不自动回收，日积月累能把 C 盘吃满——实测见过一台机器一次扫出 **182 个 / 6.93 GB**，是那块盘上的第一大项。这个插件把这件事变成一句话就能问清楚的事。

## 📦 安装

在 DSH 会话里：

```bash
dsh plugin --profile desktop add github:Godward-Bound/dsh-env-doctor
```

> 桌面版没有 `dsh` 命令时，也可以走 DSH 的 **Settings → Plugins** 搜索安装，或让 agent 调 `plugin_manager install_bundle`，target 传本仓库地址。

> 想锁定版本就用 `github:Godward-Bound/dsh-env-doctor#<commit-sha>`。官方发布文档建议锁 commit，避免上游后续推送悄悄改变实际运行内容。

> `desktop` 换成你的 profile 名。
> **仅支持 Windows**——端口探测走 `netstat -ano` / `wmic` / `tasklist`。

## 🔌 用法

工具名 `env_doctor`，参数 `what`：

| `what` | 报告什么 |
|:--|:--|
| `ports` | 配置里的端口哪些在监听：PID、进程名、进程启动时间 |
| `disk` | 各盘总量/余量 · Temp 合计 · `dsh-*` 快照个数与大小 · 最大 5 项 |
| `session` | 本会话轮数与 token 消耗（读 SurfCore 遥测，需配置） |
| `all`（默认） | 以上全部 |

装好之后**默认不带端口清单**——它不猜你机器上跑着什么。要盯哪些端口，在 Plugin Manager 的实例 config 里加，或在 profile 的 `cordis.patch.yml` 里加覆盖条目：

```yaml
- id: env-doctor
  name: dsh-env-doctor
  config:
    ports: [3000, 8080]
```

没配 ports 也不会崩、不会返回空表——它会告诉你这段配置该写在哪。

## ⌨️ 斜杠命令

宿主侧直接执行，**不产生模型消息、不烧 token**：

| 命令 | 作用 |
|---|---|
| `/env [ports\|disk\|session\|all]` | 跑一遍 `env_doctor`，默认 `all` |

> headless / 老宿主没有 commands 服务时会自动跳过，`env_doctor` 工具本身不受影响。

## 🖱 面板（左侧导航「环境体检」）

不经过模型、不花 token 的按钮页（v0.3.0 起）：

- 进页面自动查一次**全部**；按钮 **[全部] [端口] [磁盘] [会话] [刷新]**，每次点击现查。
- 数据来自插件自己开的只读路由 `GET /dsh-env-doctor/report?what=…`，与工具、`/env` 同源。
- 活端口行绿色、警告 / `UNKNOWN` / 失败行琥珀色；加载中按钮禁用；慢的旧响应晚到会被丢弃，不会盖掉新结果。
- 桌面版才有（需要宿主的 `webServer` 与客户端 slots 服务）；headless / 老宿主没有这些服务时安静跳过，工具与 `/env` 不受影响。

> 装好或升级后**重启一次 DSH**，左侧导航才会出现「环境体检」。

## 🌅 新会话自动注入

每个新会话的第一轮请求会自动注入一段**便宜快照**（一次性，之后不再重复）：各盘剩余空间（低于 10% 标 ⚠）、Temp 下 `dsh-*` 快照个数（≥40 标「该清了」）。**不探端口**——明细留给 `/env` 按需查。看板卡数由 task-board 的注入段负责。

| 键 | 默认 | 作用 |
|---|---|---|
| `autoInject` | `true` | 关掉后新会话不再注入 |
| `autoInjectChars` | `600` | 注入文本预算，超长截断加 `…` |
| `autoInjectOrder` | `900` | 注入段在系统提示里的排序 |

每次成功注入都会在日志里留一行 `auto-inject session=<id> chars=<n>`。

## 🖥 输出示例

`env_doctor(what=ports)` 的真实格式（端口与进程名是示例值）：

```text
【环境自检】2026-11-21T14:07:26.562Z（耗时 0.4s）
— 端口（活 10/11）
3000 ● node pid=17368 启动=2026-11-21 21:50:55（本地）
5432 ● postgres pid=10000 启动=2026-11-20 23:55:05（本地）
8080 ● my-app pid=20992 启动=2026-11-20 23:54:53（本地）
未监听：3306
```

`disk` 段的真实格式（Temp 内容因机器而异）：

```text
— 磁盘
C: 总 100G / 余 7.3G（7%）
D: 总 189G / 余 21.4G（11%）
— Temp（97 项）：合计 534.3M；dsh-* 快照 24 个 / 117.2M
最大 5 项：restore-test 367.4M、dsh-workspace-changes-cH3ke7 20.0M、…
```

> `session` 段需要 SurfCore 遥测（`surfcoreStateDir`）。没配就恒为 `UNKNOWN`，**并把原因写在输出里**——不估、不编。

## 🧠 原理

- **端口**：一次 `netstat -ano`（约 50 ms）拿到 PIDs → 一次定点 `wmic`（约 0.9 s）拿进程名与创建时间；没有 wmic 的系统（Windows 11 24H2 起）改走 PowerShell CIM（约 1–2 s）；都不行才用只读名字的 `tasklist` 兜底。每个子进程都有超时，端口与磁盘并行跑，整次调用控制在 5 秒内。
- **磁盘**：各盘 `statfs` + 对 Temp 的一次并发递归统计，带文件数上限。几千个文件不到一秒。
- **会话**：按 `sessionId` 扫 SurfCore 的 `token-usage.jsonl`，token 按每次上报的增量累加。

全程只读。细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## ⚙️ 配置

| 键 | 默认 | 作用 |
|:--|:--|:--|
| `ports` | `[]` | 要体检的端口；空 = 返回配置引导 |
| `drives` | `["C:", "D:", "E:", "F:"]` | 要体检的盘 |
| `tempDir` | 空 = `os.tmpdir()`¹ | 快照扫描根 |
| `snapshotPrefix` | `"dsh-"` | 认作快照的目录前缀 |
| `surfcoreStateDir` | 空 | SurfCore 遥测目录；不配则 session 恒 `UNKNOWN` |
| `scanFileCap` | `200000` | 递归扫描的文件数上限（超了标 `partial`） |
| `autoInject` | `true` | 新会话开场注入开关 |
| `autoInjectChars` | `600` | 注入文本预算（超长截断） |
| `autoInjectOrder` | `900` | 注入段在系统提示里的排序 |

¹ 若 `os.tmpdir()` 路径里含 `dsh-`（DSH 会把子进程的 TEMP 重定向到私有目录），自动退回 `%LOCALAPPDATA%\Temp`。实际扫的是哪个目录，输出里会写明。

## ✅ 兼容的 DSH 版本

在 **0.2.2-rc.5** 与 **0.4.0-rc.1** 上实测通过。`package.json` 里声明了 `engines.dsh: ">=0.2.2-rc.1 <0.5.0-0"`——0.4 起启动器按这个范围拦截插件，范围外的版本直接不加载（宁可不下，也不带病上）。

v0.3.0 为适配 0.4 做的事（在 0.2.2 上同样生效）：

- 响应宿主的取消信号（`exec.signal`）：你点中止，扫描和子进程真的会停。
- 会话 id 改取 `exec.agent.id`（两版的工具执行上下文都是它），`session` 段不再依赖旧字段。
- 工具卡片有了标题（「环境体检 · 端口 / 磁盘 / 会话 / 全部」）。
- 进程信息加了 PowerShell CIM 兜底，给没有 wmic 的新系统用。
- 新增左侧「环境体检」面板与只读路由。

## 📄 License

[MIT](LICENSE) © 2026 Godward-Bound
