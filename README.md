<div align="center">

# Browser MCP

**Drive your real Chromium browser from any AI Agent — with zero-vision Canvas/SVG intelligence, live CDP HTTP/WS debugging, Fetch mocking, native Rust GIF recording, and authoritative extension guardrails.**

**用任意 AI Agent 操控你的真实 Chrome / Edge 浏览器 —— 内置非视觉 Canvas/SVG 理解引擎、实时 CDP 抓包与 Fetch Mock 注入、原生 Rust GIF 录制与强权限安全护栏。**

[![CI](https://github.com/Bahtya/browser-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/Bahtya/browser-mcp/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Bahtya/browser-mcp?color=6366f1)](https://github.com/Bahtya/browser-mcp/releases/latest)
[![Rust](https://img.shields.io/badge/Rust-Workspace-orange?logo=rust)](Cargo.toml)
[![Extension](https://img.shields.io/badge/Chromium-MV3%20Extension-4285F4?logo=googlechrome)](extension/manifest.json)
[![MCP](https://img.shields.io/badge/MCP-2025--03--26-10b981)](crates/server/src/mcp.rs)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

[English](#-what-real-problems-browser-mcp-solves) · [中文](#-核心能力与解决的实际问题) · [Quick Start](#-quick-start--快速上手) · [33 Actions](#-33-action-tool-reference) · [Security](#-security--permission-guardrails)

</div>

---

## 🎯 What Real Problems Browser MCP Solves

Most browser MCP servers either **launch an unauthenticated headless browser** (forcing repetitive logins and triggering bot detection) or **burn massive vision tokens on full-page screenshots** whenever the page uses HTML5 `<canvas>`, SVG diagrams, or SPAs.

**Browser MCP** runs **1 central `browser-mcp-server`** that bridges **M concurrent AI Agent sessions** (via Windows Named Pipe `\\.\pipe\browser-mcp`) to **N real Chrome / Edge browser extension nodes** (via a single localhost WebSocket `ws://127.0.0.1:19225/ws/extension`), solving four concrete engineering pain points:

1. **Zero-Vision `<canvas>` & SVG Intelligence (`canvas_text`, `snapshot`)** — Hooks Canvas2D text calls and inspects SVG shapes/connectors directly in the browser, extracting **exact pixel coordinates, spreadsheet `A1` grids, directed `A -> B` edges, `T/B/L/R` shape ports, and layout audits (`overlaps`, `clipped`, `dangling`, `isolated`)** with **zero screenshots, zero OCR, and `evaluate` disabled**.
2. **Real-Browser Live API Capture & Fetch Mocking (`network`, `network_detail`, `intercept`)** — Debug live XHR/Fetch JSON payloads and WebSocket frames right inside authenticated sessions without setting up Charles/Fiddler HTTPS certificates—while **automatically redacting `Cookie`, `Authorization`, and `Set-Cookie` headers** unless explicitly permitted.
3. **Isolated Tab Groups & Real Signed-In Sessions (`"MCP"`, `"MCP 2"`, ...)** — AI agents operate inside dedicated background tab groups without hijacking your active tabs. Targeting a user tab opens a safe isolated copy by default.
4. **Native Rust Animated GIF Recorder (`record`)** — Built straight into `browser-mcp-server` with automatic action keyframing, click highlight rings, bottom progress bar, and static-frame deduplication—**zero OBS or `ffmpeg` required**.

---

## ⚡ Live Showcases *(Recorded Natively by `browser-mcp`)*

> Every GIF below was captured directly by `browser-mcp`'s built-in Rust `record` tool during live Edge execution.

### 1. Zero-Vision `<canvas>` Control — *No Screenshots, No OCR, `evaluate` Blocked*

Standard DOM/Playwright MCPs only see an empty `<canvas></canvas>` on BI charts, financial dashboards, or canvas spreadsheets. `browser-mcp` extracts live Canvas2D text draws + viewport coordinates, drives interactive legend toggles and bar hover tooltips accurately, and enforces `evaluate: "deny"` by default:

<p align="center">
  <img src="assets/demo-canvas-chart.gif" alt="Zero-Vision Canvas Chart Control" width="820" />
</p>

<details>
<summary>Inspect real <code>canvas_text</code> coordinate output &amp; <code>evaluate</code> security block</summary>

```text
> browser(action="canvas_text", mode="canvas")

Canvas "canvas#0" @(360,76,800x400) [canvas text, 20 text draws]:
y=93:  "Chart.js Bar Chart" @(760,93)
y=126: "Dataset 1" @(704,126) | "Dataset 2" @(811,126)
y=142: "80" @(387,142) ... y=278: "0" @(387,278) ... y=447: "-100" @(387,447)
y=466: "January" @(452,466) | "February" @(561,466) | "March" @(670,466) | "April" @(779,466) | "May" @(888,466) | "June" @(997,466) | "July" @(1106,466)
```

```text
> browser(action="evaluate", code="1+1")

PERMISSION_DENIED: Capability "evaluate" is disabled in Browser MCP permission settings
Do not retry this blocked action; inform the user of the policy.
```

</details>

---

### 2. Live SPA API Capture & Redacted Payload Inspection — *No Proxy Certs Required*

Navigate SPAs naturally via semantic `snapshot` refs while capturing every background Fetch/XHR and WebSocket call. Inspect exact JSON responses, status codes, timings, and redacted security headers—and optionally inject CDP `Fetch` mocks, latency, or error faults via `intercept`:

<p align="center">
  <img src="assets/demo-live-api-debug.gif" alt="Live API Capture and Inspection" width="820" />
</p>

<details>
<summary>Inspect real captured <code>network</code> &amp; <code>network_detail</code> output (+ <code>intercept</code> mock syntax)</summary>

```text
> browser(action="network", type="api", limit=20)

r137 [15:23:16] Fetch GET 200 749ms 1755B https://crates.io/api/v1/crates/tokio/1.54.2/dependencies
r151 [15:23:23] Fetch GET 200 342ms 2381B https://crates.io/api/v1/crates?page=1&per_page=10&sort=relevance&q=rmcp
r156 [15:23:27] Fetch GET 200 751ms 1756B https://crates.io/api/v1/crates/rmcp?include=keywords%2Ccategories%2Cdownloads%2Cdefault_version
```

```text
> browser(action="network_detail", requestId="r151", includeBody=true)

Request r151: GET https://crates.io/api/v1/crates?page=1&per_page=10&sort=relevance&q=rmcp
Type: Fetch | Status: 200 | Duration: 342ms | Size: 2381B
Sensitive headers: REDACTED
Response Body:
{"crates":[{"id":"rmcp","name":"rmcp","default_version":"3.13.0","downloads":64234351,"description":"Rust SDK for Model Context Protocol",...}]}
```

```json
// Live API mock / fault injection via CDP Fetch (requires user approval in "ask" mode):
{
  "action": "intercept",
  "op": "add",
  "urlPattern": "*://crates.io/api/v1/crates/*",
  "mode": "mock",
  "responseStatus": 503,
  "delayMs": 800,
  "body": "{\"error\":\"simulated upstream outage\"}"
}
```

</details>

---

### 3. Semantic A11y Workflow in Your Real Signed-In Browser — *Isolated `"MCP"` Tab Groups*

Run multi-step workflows inside real authenticated sessions (`github.com`, internal admin consoles, SaaS dashboards) using compact Accessibility tree `ref`s (`e1`, `e12`, ...) and cross-origin iframe piercing, safely isolated inside background `"MCP"` tab groups:

<p align="center">
  <img src="assets/demo-github-workflow.gif" alt="Real Signed-In Browser Semantic Workflow" width="820" />
</p>

---

## 🔍 Why Browser MCP?

| Capability | **Browser MCP** | Typical Playwright MCP | Vision / Computer-Use Agents |
| :--- | :--- | :--- | :--- |
| **Uses your real signed-in Chrome/Edge** | ✅ Yes (tab-group isolated `"MCP"`) | ❌ Fresh headless profile | ⚠️ Usually takes over whole screen |
| **Opaque `<canvas>` text & grids (`A1`)** | ✅ **Canvas2D hook + pixel coords** | ❌ Empty `<canvas>` node | ⚠️ Expensive screenshots + OCR guesses |
| **SVG diagrams (`T/B/L/R` ports & audit)** | ✅ **Directed graph + overlap/dangling check** | ❌ Raw DOM clutter | ⚠️ Visual guessing |
| **Live HTTP/WS capture & CDP Fetch mock** | ✅ Built-in (`network`, `intercept`) | ⚠️ Limited / no approval UI | ❌ Not available |
| **Extension-enforced permission guardrails** | ✅ Authoritative policy (`evaluate: deny`, Kill Switch, audit log) | ❌ Agent has full JS eval | ⚠️ OS-level risk |
| **Built-in animated GIF recording** | ✅ Native Rust encoder (`record`) | ❌ Needs external ffmpeg/trace | ❌ Needs screen recorder |

---

## 🏗 Architecture (M Concurrent Sessions ↔ 1 Server ↔ N Extension Nodes)

```mermaid
flowchart LR
  Agent1["AI Session #1<br/>(Antigravity / Claude Code)"] <-->|"MCP stdio"| C1["browser-mcp-client"]
  Agent2["AI Session #M<br/>(Cursor / Codex)"] <-->|"MCP stdio"| C2["browser-mcp-client"]
  C1 <-->|"Windows Named Pipe<br/>\\\\.\\pipe\\browser-mcp"| Server["browser-mcp-server<br/>(1 Hub Server · WS :19225 · GIF Recorder)"]
  C2 <-->|"Windows Named Pipe<br/>\\\\.\\pipe\\browser-mcp"| Server
  Server <-->|"WebSocket :19225/ws/extension"| Ext1["Extension Node #1<br/>(nodeName: office)"]
  Server <-->|"WebSocket :19225/ws/extension"| Ext2["Extension Node #N<br/>(nodeName: sandbox)"]
  Ext1 <-->|"chrome.debugger (CDP)"| B1["Browser Profile #1"]
  Ext2 <-->|"chrome.debugger (CDP)"| B2["Browser Profile #N"]
```

- **Zero Port Conflicts & Multi-Session Concurrency**: Run **only 1** `browser-mcp-server` on `\\.\pipe\browser-mcp` and `ws://127.0.0.1:19225/ws/extension`. Any number of AI sessions (`browser-mcp-client`) can connect **concurrently**, and any number of Chrome/Edge profiles can attach to the **same WebSocket port** with their own **Node Name** set in the extension popup!
- **Per-Call & Session Routing**: Call `nodes` or `browsers` to list every connected extension node (`n1 [name=office]`, `n2 [name=sandbox]`), `use_node` / `use_browser` to switch your session's active target, or pass `node: "sandbox"` on any single action. Each MCP session stays isolated in its own `"MCP"` tab group with automatic `session_closed` cleanup on disconnect.

---

## 🚀 Quick Start / 快速上手

### 1. Download Prebuilt Release or Build from Source

- **Option A — Prebuilt Bundle (Recommended / 推荐)**: Download `browser-mcp-vX.Y.Z-windows-x86_64.zip` from [GitHub Releases](https://github.com/Bahtya/browser-mcp/releases/latest) and extract it (`browser-mcp-server.exe`, `browser-mcp-client.exe`, and `extension/`).
- **Option B — Build from Source** *(Prerequisites: Rust toolchain on Windows `x86_64-pc-windows-gnu` with `gcc` on `PATH`, or `x86_64-pc-windows-msvc`)*:

```powershell
cargo build --release
```

Outputs:
- `target\release\browser-mcp-server.exe` — **Single background Server** (Named Pipe server for M concurrent AI clients + single WebSocket gateway for N extension nodes + native GIF recorder)
- `target\release\browser-mcp-client.exe` — **Lightweight stdio MCP bridge** launched on demand by each AI session / IDE

### 2. Start the Server & Load Extensions (1 or N Browser Profiles)

```powershell
.\target\release\browser-mcp-server.exe
```

1. Open `chrome://extensions` (Chrome) or `edge://extensions` (Microsoft Edge) in each browser profile.
2. Enable **Developer mode / 开发人员模式**.
3. Click **Load unpacked / 加载解压缩的扩展程序** and select [`extension/`](extension/).
4. Open the **Browser MCP** toolbar icon: optionally set a **Node Name** (e.g. `office`, `sandbox`) to identify this browser profile—all profiles connect to the same `ws://127.0.0.1:19225`!

### 3. Configure Your MCP Client (Claude Code, Cursor, Codex, Antigravity)

```json
{
  "mcpServers": {
    "browser": {
      "command": "C:\\path\\to\\browser-mcp\\target\\release\\browser-mcp-client.exe"
    }
  }
}
```

Verify connectivity & exposed tool metadata from CLI:

```powershell
.\target\release\browser-mcp-client.exe --check
.\target\release\browser-mcp-client.exe --list-tools
```

<details>
<summary>CLI flags &amp; environment variables (<code>--pipe</code>, <code>--listen</code>, <code>--token</code>)</summary>

| Variable / Flag | Component | Default | Purpose |
| :--- | :--- | :--- | :--- |
| `BROWSER_MCP_PIPE` / `--pipe` | Both | `\\.\pipe\browser-mcp` | Shared Windows Named Pipe between server and concurrent clients |
| `BROWSER_MCP_LISTEN` / `--listen` | `browser-mcp-server` | `127.0.0.1:19225` | Single WebSocket & `/status` listen address for all extension nodes |
| `BROWSER_MCP_TOKEN` / `--token` | `browser-mcp-server` | *(unset)* | Optional bearer token (required if `--listen` is non-loopback) |

</details>

---

## 🧰 33-Action Tool Reference

All capabilities are exposed through a unified, schema-validated `browser` MCP tool (`action` parameter):

| Category | Actions | Highlights |
| :--- | :--- | :--- |
| **Tabs & Multi-Node** | `tabs`, `tab_new`, `tab_select`, `tab_close`, `browsers`, `use_browser`, `nodes`, `use_node` | Automatic `"MCP"` tab-group isolation; list online nodes (`nodes`) with WS ports & extension names; switch nodes (`use_node`) or route per-call (`node: "..."`) |
| **Navigation & Wait** | `navigate`, `back`, `forward`, `reload`, `wait`, `dialog` | Scheme/domain policy enforcement, navigation settle wait, `alert`/`confirm`/`prompt` handling |
| **Semantic Interaction & Rich Paste** | `snapshot`, `click`, `type`, `paste`, `press`, `hover`, `select`, `scroll`, `drag`, `upload`, `screenshot` | Accessibility tree refs (`e12`), unnamed toolbar `[hint="..."]` & `[active]` states, optional `bounds: true` & `editorState: true`; instant `paste` for Markdown/HTML/GFM tables & direct raster images (`imagePath`) in Word/Docs without touching OS clipboard |
| **Zero-Vision Canvas & SVG** | `text`, `canvas_text`, `evaluate` | Canvas2D text + pixel coordinates, spreadsheet `A1` grid & safe TSV copy capture, SVG diagram `T/B/L/R` ports, directed edges & layout audit (`overlaps`, `clipped`, `dangling`, `unlabeled`, `isolated`); `evaluate` denied by default |
| **HTTP/WS & Fetch Mock** | `console`, `network`, `network_detail`, `intercept` | Filterable HTTP/HTTPS & WebSocket capture (`type: "api"` / `"ws"`), automatic `Cookie`/`Authorization`/`Set-Cookie` redaction, live CDP `Fetch` mocking / header-body mutation / delay / abort |
| **Native GIF Recorder** | `record` | `start`, `stop`, `status`, `frame`, `cancel`; `auto`/`interval`/`actions` modes, click highlight rings, bottom progress bar, static-frame deduplication |

---

## 🛡 Security & Permission Guardrails

Permissions are **authoritative inside the extension (`chrome.storage.local`)** and **cannot be modified by MCP tool calls**.

| Capability | Default Policy | Behavior |
| :--- | :--- | :--- |
| `read` (`tabs`, `snapshot`, `canvas_text`, `record`, etc.) | `allow` | Safe read-only inspection |
| `interact` (`navigate`, `click`, `type`, `drag`, etc.) | `allow` | Restricted by domain rules, `"MCP"` tab-group boundary, and restricted browser schemes (`chrome://`, `edge://`, `file://`, ...) |
| `network` (`network`, `network_detail`, `console`) | `allow` | Automatically redacts `Cookie`, `Authorization`, `Proxy-Authorization`, `Set-Cookie`, `X-API-Key` |
| `networkSensitive` (`includeSensitive: true`) | **`deny`** | Unredacted credential headers blocked until explicitly enabled by the user |
| `evaluate` | **`deny`** | Arbitrary page JavaScript execution disabled by default (`PERMISSION_DENIED`) |
| `intercept`, `upload` | **`ask`** | Triggers a human-in-the-loop **Approval Popup** (`approval.html`) with Allow Once / Allow Session / Deny (also guards `paste` with `imagePath`) |
| **Global Kill Switch** | Instant Toggle | Toolbar popup **Pause** button immediately blocks all MCP calls and clears active Fetch intercepts |

- **Default Protected Domains** (blacklist mode): `*.alipay.com`, `*.paypal.com`, `*.stripe.com`, `*.1password.com`, `*.bitwarden.com` (also supports switching to strict `whitelist` mode).
- **200-Entry Local Audit Log**: Records every capability decision, domain, timestamp, and outcome in extension options (`options.html`).

---

## 🧪 Development & Testing

```powershell
# 1. Verify syntax of all extension scripts
Get-ChildItem -Recurse extension\*.js | ForEach-Object { node --check $_.FullName }

# 2. Run extension unit tests (Canvas2D, SVG topology audit, Network, Intercept, Permissions)
node --test extension/tests/extension_logic.test.mjs

# 3. Run Rust workspace tests (protocol, client, server, Named Pipe <-> WebSocket E2E + GIF recorder)
cargo test
```

---

<div align="center">

## 🇨🇳 中文简介

**Browser MCP** 是一个连接 AI Agent 与真实 Chrome / Edge 浏览器的本地扩展与 Rust 网关系统，通过 **Windows 命名管道 + 本地 WebSocket + Chrome DevTools Protocol (CDP)** 实现低延迟、高隔离、高可控的浏览器自动化：

- **非视觉 Canvas / SVG 理解**：无需截图或 OCR，直接读取网页 `<canvas>` 文本坐标、在线电子表格 `A1` 网格以及 SVG 架构图拓扑与重叠/悬空缺陷审计（且默认严格禁用高风险 `evaluate`）。
- **实时网络抓包与 Fetch 拦截 Mock**：直接捕获真实登录态下的 HTTP/HTTPS 与 WebSocket 通信（默认自动脱敏 Cookie/Token），并通过人类弹窗审批控制 `intercept` 请求改写、故障注入与响应 Mock。
- **独立标签分组与 Kill Switch**：AI 会话自动隔离在专属 `"MCP"` 标签分组内运行，不抢占用户标签页；扩展工具栏支持一键全局暂停并记录最近 200 条安全审计日志。
- **原生 Rust GIF 录屏**：服务端内置 GIF89a 编码器，支持动作关键帧捕获、点击高亮圆环、进度条与静止帧自动去重，一条命令即可生成轻量级演示动图。

---

Licensed under the [Apache License 2.0](LICENSE) · Copyright © 2026 Bahtya

</div>
