import { DEFAULT_NODE_NAME, DEFAULT_TOKEN } from "./config.js";
import { loadPermissions } from "./permissions.js";

const zh = /^zh/i.test(navigator.language);
const t = zh
  ? {
      connected: "已连接 Node",
      disconnected: "未连接 Node Server",
      paused: "AI 控制已暂停",
      onHintHubOn: "已接入 MCP Hub，AI Agent 可在独立 “MCP” 标签组中操作页面或抓包。",
      onHintHubOff: "已连上本地 Node，等待 MCP Client Hub（AI 调用方）上线。",
      offHint: "请确认至少一个 browser-mcp-server 节点正在运行，扩展会自动扫描端口重连。",
      pausedHint: "急停生效中：所有 MCP 调用、脚本执行与网络拦截均已阻止。",
      pause: "暂停 AI 控制",
      resume: "恢复控制",
      detach: "断开所有调试 Tab",
      options: "权限与审计设置",
      nodeName: "Node 名称 (可选，多环境标识)",
      nodePlaceholder: "留空使用服务端 --node-name，例如 office / test-a",
      gw: "Node WebSocket 地址 (留空自动发现 19225-19244)",
      gwPlaceholder: "留空自动发现端口，或填写 ws://127.0.0.1:19225",
      token: "网关密钥 (可选)",
      save: "保存并重连",
      pending: "有待确认的高危操作请求",
      review: "立即审批",
    }
  : {
      connected: "Connected to Node",
      disconnected: "Disconnected from Node",
      paused: "AI Control Paused",
      onHintHubOn: "MCP Hub online: AI agents can act in isolated \"MCP\" tab groups and inspect traffic.",
      onHintHubOff: "Connected to local Node server; waiting for MCP Client Hub to come online.",
      offHint: "Make sure a browser-mcp-server node is running. Auto-scanning ports to reconnect.",
      pausedHint: "Emergency stop active: all MCP actions and Fetch intercepts are blocked.",
      pause: "Pause AI",
      resume: "Resume AI",
      detach: "Detach All Tabs",
      options: "Permissions & Audit",
      nodeName: "Node Name (optional, identifies this browser)",
      nodePlaceholder: "Blank uses server --node-name, e.g. office",
      gw: "Node WebSocket Address (blank = auto 19225-19244)",
      gwPlaceholder: "Auto-discover (19225-19244) or ws://127.0.0.1:19225",
      token: "Gateway Token (optional)",
      save: "Save & Reconnect",
      pending: "Pending approval request",
      review: "Review",
    };

const dot = document.getElementById("dot");
const stateEl = document.getElementById("state");
const hintEl = document.getElementById("hint");
const pauseBtn = document.getElementById("pauseBtn");
const detachBtn = document.getElementById("detachBtn");
const optionsBtn = document.getElementById("optionsBtn");
const nodeNameInput = document.getElementById("nodeName");
const gwInput = document.getElementById("gw");
const tokenInput = document.getElementById("token");
const saveBtn = document.getElementById("saveBtn");
const approvalBanner = document.getElementById("approvalBanner");
const approvalText = document.getElementById("approvalText");
const openApprovalBtn = document.getElementById("openApproval");

document.getElementById("nodeNameLabel").textContent = t.nodeName;
nodeNameInput.placeholder = t.nodePlaceholder;
document.getElementById("gwLabel").textContent = t.gw;
gwInput.placeholder = t.gwPlaceholder;
document.getElementById("tokenLabel").textContent = t.token;
detachBtn.textContent = t.detach;
optionsBtn.textContent = t.options;
saveBtn.textContent = t.save;
approvalText.textContent = t.pending;
openApprovalBtn.textContent = t.review;

let pendingId = null;

async function refresh() {
  const [{ status }, perms, pending] = await Promise.all([
    chrome.storage.session.get("status"),
    loadPermissions(),
    chrome.runtime.sendMessage({ type: "get_pending_approval" }).catch(() => ({ id: null })),
  ]);

  const connected = Boolean(status && status.connected);
  dot.classList.toggle("on", connected && !perms.paused);
  dot.classList.toggle("paused", perms.paused);

  if (perms.paused) {
    stateEl.textContent = t.paused;
    hintEl.textContent = t.pausedHint;
    pauseBtn.textContent = t.resume;
    pauseBtn.className = "primary";
  } else if (connected) {
    const labelParts = [];
    if (status.nodeName) labelParts.push(status.nodeName);
    if (status.port) labelParts.push(`:${status.port}`);
    const suffix = labelParts.length > 0 ? `: ${labelParts.join(" ")}` : "";
    stateEl.textContent = `${t.connected}${suffix}`;
    hintEl.textContent = status.hubConnected ? t.onHintHubOn : t.onHintHubOff;
    pauseBtn.textContent = t.pause;
    pauseBtn.className = "danger";
  } else {
    stateEl.textContent = t.disconnected;
    hintEl.textContent = t.offHint;
    pauseBtn.textContent = t.pause;
    pauseBtn.className = "danger";
  }

  pendingId = pending && pending.id ? pending.id : null;
  approvalBanner.classList.toggle("hidden", !pendingId);
}

chrome.storage.local.get(["nodeName", "gateway", "token"]).then(({ nodeName, gateway, token }) => {
  nodeNameInput.value = nodeName !== undefined ? nodeName : DEFAULT_NODE_NAME;
  gwInput.value = gateway || "";
  tokenInput.value = token !== undefined ? token : DEFAULT_TOKEN;
});

pauseBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "toggle_pause" }).catch(() => {});
  refresh();
});

detachBtn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "detach_all" }).catch(() => {});
  refresh();
});

optionsBtn.addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});

openApprovalBtn.addEventListener("click", () => {
  if (!pendingId) return;
  chrome.windows.create({
    url: chrome.runtime.getURL(`approval.html?id=${encodeURIComponent(pendingId)}`),
    type: "popup",
    width: 460,
    height: 450,
    focused: true,
  });
});

saveBtn.addEventListener("click", async () => {
  const name = nodeNameInput.value.trim();
  if (!name) await chrome.storage.local.remove("nodeName");
  else await chrome.storage.local.set({ nodeName: name });

  const gw = gwInput.value.trim();
  if (!gw || /^auto$/i.test(gw)) await chrome.storage.local.remove("gateway");
  else await chrome.storage.local.set({ gateway: gw.replace(/^http/i, "ws").replace(/\/+$/, "") });

  const tok = tokenInput.value.trim();
  if (tok === DEFAULT_TOKEN) await chrome.storage.local.remove("token");
  else await chrome.storage.local.set({ token: tok });

  await chrome.runtime.sendMessage({ type: "reconnect" }).catch(() => {});
  refresh();
});

chrome.storage.onChanged.addListener(() => refresh());
refresh();
