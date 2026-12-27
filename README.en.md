<div align="center">

# 🔍 dsh-env-doctor

**One agent call to check what this Windows box is doing —**
**which ports are listening, how much disk is left, and how much space
DSH's `dsh-*` snapshot folders are wasting under Temp.**
**Ask the tool, type `/env`, or click the sidebar panel — none of them touch the model.**

[![Platform](https://img.shields.io/badge/platform-Windows%20only-0078d4)](https://github.com/Godward-Bound/dsh-env-doctor)
[![License](https://img.shields.io/badge/license-MIT-3fb950)](LICENSE)
[![Dependencies](https://img.shields.io/badge/dependencies-zero-3fb950)](https://github.com/Godward-Bound/dsh-env-doctor)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A518-8a63d2)](https://nodejs.org)
[![DSH](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--rc.1%20%3C0.5.0-8a63d2)](https://github.com/deepseek-ai/deepseek-harness)
[![Network](https://img.shields.io/badge/network-calls-none-3fb950)](https://github.com/Godward-Bound/dsh-env-doctor)

[简体中文](README.md) · **English**

</div>

---

A DSH plugin that registers a read-only agent tool `env_doctor`, a `/env` slash command, and a
model-free **Env doctor** panel in the sidebar — three entry points over one implementation, so
the numbers always agree. Zero npm dependencies, no network calls, nothing on your machine is modified.

DSH leaves `dsh-*` snapshot folders under Temp, and they pile up until the C: drive is full —
one machine was scanned at **182 folders / 6.93 GB**, the single largest item on the disk.
This plugin turns that chore into one question.

## 📦 Install

In a DSH session:

```bash
dsh plugin --profile desktop add github:Godward-Bound/dsh-env-doctor
```

> If your desktop app has no `dsh` CLI, install from DSH's **Settings → Plugins** (search for it), or have the agent call `plugin_manager install_bundle` with this repo's URL as the target.

> To pin a version, use `github:Godward-Bound/dsh-env-doctor#<commit-sha>`. The official publishing docs recommend pinning a commit so later upstream pushes can't silently change what actually runs.

> Replace `desktop` with your profile name.
> **Windows only** — port probing uses `netstat -ano`, `wmic` and `tasklist`.

## 🔌 Usage

| `what` | Reports |
|:--|:--|
| `ports` | Configured ports: listening? PID, process name, process start time |
| `disk` | Per-drive total/free · Temp totals · `dsh-*` snapshot count & size · top 5 items |
| `session` | Current session's turns & token usage (from SurfCore telemetry, if configured) |
| `all` *(default)* | Everything above |

Out of the box the plugin ships **no port list** — it won't guess what's running on your machine.
Point it at the ports you care about, in the Plugin Manager (instance config) or in your
profile's `cordis.patch.yml`:

```yaml
- id: env-doctor
  name: dsh-env-doctor
  config:
    ports: [3000, 8080]
```

No ports configured? It won't crash or return an empty table — you get a hint telling you
exactly where to put the list.

## ⌨️ Slash commands

Executed host-side — **no model messages, no tokens burned**:

| Command | What it does |
|---|---|
| `/env [ports\|disk\|session\|all]` | Runs `env_doctor`, defaults to `all` |

> On headless hosts without a `commands` service the command is skipped quietly —
> the `env_doctor` tool itself is unaffected.

## 🖱 Panel (sidebar → "Env doctor")

A page of buttons that never touches the model and burns no tokens (since v0.3.0):

- Entering the page runs **All** once; buttons **[All] [Ports] [Disk] [Session] [Refresh]** re-run on every click.
- Data comes from the plugin's own read-only route, `GET /dsh-env-doctor/report?what=…` — same source as the tool and `/env`.
- Listening ports in green, warnings / `UNKNOWN` / failures in amber; buttons disable while loading; a slow stale response that arrives late is dropped, never overwriting the newer one.
- Desktop app only (it needs the host's `webServer` and the client slots service). On headless / older hosts those services are absent and the panel is skipped quietly — the tool and `/env` are unaffected.

> **Restart DSH once** after installing or upgrading for "Env doctor" to show up in the sidebar.

## 🌅 Session-start injection

Each new session's first request gets a **cheap snapshot** injected once (never repeated in
the same session): per-drive free space (⚠ under 10%) and the count of `dsh-*` snapshot
folders under Temp (≥40 marks "worth cleaning"). **No port probing** — details stay
on-demand via `/env`. Card counts come from task-board's own injection.

| Key | Default | What it does |
|---|---|---|
| `autoInject` | `true` | Turn the session-start injection off |
| `autoInjectChars` | `600` | Budget for the injected text (truncated with `…`) |
| `autoInjectOrder` | `900` | Ordering of the injected section |

Every successful injection logs `auto-inject session=<id> chars=<n>`.

## 🖥 Example output

Real `env_doctor(what=ports)` output (labels are Chinese — this is the genuine format;
ports and process names below are examples):

```text
【环境自检】2026-11-21T14:07:26.562Z（耗时 0.4s）
— 端口（活 10/11）
3000 ● node pid=17368 启动=2026-11-21 21:50:55（本地）
5432 ● postgres pid=10000 启动=2026-11-20 23:55:05（本地）
8080 ● my-app pid=20992 启动=2026-11-20 23:54:53（本地）
未监听：3306
```

Real `disk` section (your Temp contents will differ):

```text
— 磁盘
C: 总 100G / 余 7.3G（7%）
D: 总 189G / 余 21.4G（11%）
— Temp（97 项）：合计 534.3M；dsh-* 快照 24 个 / 117.2M
最大 5 项：restore-test 367.4M、dsh-workspace-changes-cH3ke7 20.0M、…
```

> The `session` section needs SurfCore telemetry (`surfcoreStateDir`).
> Without it the section reports `UNKNOWN` **with the reason spelled out** —
> it never guesses and never invents numbers.

## ⚙️ Configuration

| Key | Default | What it does |
|:--|:--|:--|
| `ports` | `[]` | Ports to probe; empty → config hint instead of a scan |
| `drives` | `["C:", "D:", "E:", "F:"]` | Drives to report |
| `tempDir` | empty = `os.tmpdir()`¹ | Root of the snapshot scan |
| `snapshotPrefix` | `"dsh-"` | Prefix that marks a Temp folder as a snapshot |
| `surfcoreStateDir` | empty | SurfCore telemetry dir; unset → session stays `UNKNOWN` |
| `scanFileCap` | `200000` | Safety cap for the recursive scan (flags the result as `partial`) |
| `autoInject` | `true` | Session-start injection switch |
| `autoInjectChars` | `600` | Injected-text budget (truncated) |
| `autoInjectOrder` | `900` | Ordering of the injected section |

¹ If `os.tmpdir()` contains `dsh-` (DSH redirects child-process TEMP into a private folder),
it automatically falls back to `%LOCALAPPDATA%\Temp`. The directory that was actually scanned
is always shown in the output detail.

## ✅ Compatible DSH versions

Tested on **0.2.2-rc.5** and **0.4.0-rc.1**. The package declares `engines.dsh: ">=0.2.2-rc.1 <0.5.0-0"` —
since 0.4 the launcher gates plugins on that range and simply does not load a plugin outside it.

What v0.3.0 changed for 0.4 (all of it also works on 0.2.2):

- Honors the host's cancellation signal (`exec.signal`): when you hit stop, the scan and its subprocesses actually stop.
- Session id now comes from `exec.agent.id` (the tool execution context in both versions); the `session` section no longer relies on the old field.
- Tool cards get a title ("环境体检 · ports / disk / session / all").
- Process lookup gains a PowerShell CIM fallback for systems without wmic.
- New sidebar "Env doctor" panel with its read-only route.

## 🧠 How it works

- **Ports** — one `netstat -ano` call (~50 ms) → PIDs → one targeted `wmic` query (~0.9 s)
  for names + creation dates; on systems without wmic (Windows 11 24H2 onward) it switches to
  PowerShell CIM (~1–2 s); `tasklist` as a name-only fallback of last resort. Every subprocess has a
  timeout; the whole call stays under a 5-second budget (ports and disk run in parallel).
- **Disk** — `statfs` per drive + a concurrent recursive size walk over Temp with a
  file-count cap. A few thousand files finish well under a second.
- **Session** — scans SurfCore's `token-usage.jsonl` for the current `sessionId`;
  token values are per-report deltas summed by session.

Strictly read-only, end to end. Full details in [docs/DETAIL.md](docs/DETAIL.md) (Chinese).

## 📄 License

[MIT](LICENSE) © 2026 Godward-Bound
