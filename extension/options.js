import {
  CAPABILITY_KEYS,
  clearAuditLogs,
  cloneDefaultPermissions,
  getAuditLogs,
  loadPermissions,
  savePermissions,
} from "./permissions.js";

const zh = /^zh/i.test(navigator.language);

const CAP_LABELS = zh
  ? {
      read: ["只读观测", "tabs 列表、snapshot、screenshot、text、console、wait"],
      interact: ["页面交互", "navigate、click、type、press、hover、select、scroll、drag、dialog"],
      network: ["网络抓包（脱敏）", "network 与 network_detail（自动隐藏 Cookie / Authorization）"],
      networkSensitive: ["读取敏感请求头", "允许 network_detail(includeSensitive: true) 返回 Cookie / Authorization 明文"],
      evaluate: ["执行页面脚本", "evaluate（在目标网页执行自定义 JavaScript）"],
      intercept: ["请求拦截与改包", "intercept（通过 CDP Fetch Mock、修改请求/响应或阻断请求）"],
      upload: ["本地文件上传", "upload（向页面文件选择框注入本地文件路径）"],
    }
  : {
      read: ["Read-only observation", "tabs list, snapshot, screenshot, text, console, wait"],
      interact: ["Page interaction", "navigate, click, type, press, hover, select, scroll, drag, dialog"],
      network: ["Network capture (redacted)", "network & network_detail with Cookie/Authorization redacted"],
      networkSensitive: ["Sensitive network headers", "Allow network_detail(includeSensitive: true) to read raw Cookie/Authorization"],
      evaluate: ["Execute JavaScript", "evaluate arbitrary JS in page context"],
      intercept: ["Fetch interception / Mock", "intercept rules (mock, modify_request, modify_response, block)"],
      upload: ["Local file upload", "upload local file paths into file inputs"],
    };

const T = zh
  ? {
      title: "Browser MCP — 权限管理与审计日志",
      subtitle: "所有权限规则仅在此扩展页面由用户管理，AI Agent 无法通过 MCP 修改。",
      pauseTitle: "全局暂停 AI 控制（急停开关）",
      pauseDesc: "开启后立即拒绝所有 MCP 工具调用并清空所有 Fetch 拦截规则。",
      userTabTitle: "用户自有标签页保护策略",
      userTabDesc: "当 AI 尝试引用非 MCP 分组内的用户标签页时的处理方式。",
      optCopy: "在 MCP 分组打开副本（不碰用户原页）",
      optDeny: "完全禁止访问用户标签页",
      capHeading: "分能力权限矩阵",
      allow: "允许",
      ask: "每次询问",
      deny: "禁止",
      domainHeading: "域名访问控制",
      domainModeLabel: "过滤模式",
      modeBlacklist: "黑名单模式（默认，禁止下方域名）",
      modeWhitelist: "白名单模式（仅允许下方域名）",
      blacklistLabel: "黑名单（每行一个，支持 *.example.com）",
      whitelistLabel: "白名单（每行一个，如 localhost / *.test）",
      save: "保存权限设置",
      revoke: "清空本会话临时授权",
      reset: "恢复默认",
      saved: "已保存",
      revoked: "已撤销所有临时授权",
      auditHeading: "MCP 调用审计日志（最近 200 条）",
      auditFilter: "按工具/域名/结果过滤...",
      refresh: "刷新",
      clear: "清空日志",
      thTime: "时间",
      thTool: "动作 / 能力",
      thHost: "目标域名",
      thOutcome: "结果",
      thReason: "说明",
    }
  : {
      title: "Browser MCP — Permissions & Audit",
      subtitle: "Policies are stored exclusively inside the extension and cannot be modified by AI agents.",
      pauseTitle: "Global Pause (Emergency Stop)",
      pauseDesc: "Immediately blocks all MCP tool calls and clears active Fetch intercept rules.",
      userTabTitle: "User Tab Protection Policy",
      userTabDesc: "How to handle when an AI agent targets a tab outside an MCP group.",
      optCopy: "Open isolated copy in MCP group (leave user tab untouched)",
      optDeny: "Strictly deny accessing user tabs",
      capHeading: "Capability Permission Matrix",
      allow: "Allow",
      ask: "Ask every time",
      deny: "Deny",
      domainHeading: "Domain Access Control",
      domainModeLabel: "Filter mode",
      modeBlacklist: "Blacklist (allow all except listed)",
      modeWhitelist: "Whitelist (allow ONLY listed)",
      blacklistLabel: "Blacklist patterns (one per line, e.g. *.bank.com)",
      whitelistLabel: "Whitelist patterns (one per line, e.g. localhost)",
      save: "Save Permissions",
      revoke: "Revoke Session Grants",
      reset: "Reset Defaults",
      saved: "Saved",
      revoked: "Session grants cleared",
      auditHeading: "MCP Audit Log (latest 200)",
      auditFilter: "Filter by tool, host, outcome...",
      refresh: "Refresh",
      clear: "Clear Logs",
      thTime: "Time",
      thTool: "Tool / Capability",
      thHost: "Target Host",
      thOutcome: "Outcome",
      thReason: "Details",
    };

document.getElementById("pageTitle").textContent = T.title;
document.getElementById("pageSubtitle").textContent = T.subtitle;
document.getElementById("pauseTitle").textContent = T.pauseTitle;
document.getElementById("pauseDesc").textContent = T.pauseDesc;
document.getElementById("userTabTitle").textContent = T.userTabTitle;
document.getElementById("userTabDesc").textContent = T.userTabDesc;
document.getElementById("optCopy").textContent = T.optCopy;
document.getElementById("optDeny").textContent = T.optDeny;
document.getElementById("capHeading").textContent = T.capHeading;
document.getElementById("domainHeading").textContent = T.domainHeading;
document.getElementById("domainModeLabel").textContent = T.domainModeLabel;
document.getElementById("modeBlacklist").textContent = T.modeBlacklist;
document.getElementById("modeWhitelist").textContent = T.modeWhitelist;
document.getElementById("blacklistLabel").textContent = T.blacklistLabel;
document.getElementById("whitelistLabel").textContent = T.whitelistLabel;
document.getElementById("saveBtn").textContent = T.save;
document.getElementById("revokeBtn").textContent = T.revoke;
document.getElementById("resetBtn").textContent = T.reset;
document.getElementById("auditHeading").textContent = T.auditHeading;
document.getElementById("auditFilter").placeholder = T.auditFilter;
document.getElementById("refreshAuditBtn").textContent = T.refresh;
document.getElementById("clearAuditBtn").textContent = T.clear;
document.getElementById("thTime").textContent = T.thTime;
document.getElementById("thTool").textContent = T.thTool;
document.getElementById("thHost").textContent = T.thHost;
document.getElementById("thOutcome").textContent = T.thOutcome;
document.getElementById("thReason").textContent = T.thReason;

const pausedToggle = document.getElementById("pausedToggle");
const userTabPolicy = document.getElementById("userTabPolicy");
const capList = document.getElementById("capList");
const domainMode = document.getElementById("domainMode");
const blacklistBox = document.getElementById("blacklistBox");
const whitelistBox = document.getElementById("whitelistBox");
const savedToast = document.getElementById("savedToast");
const auditFilter = document.getElementById("auditFilter");
const auditBody = document.getElementById("auditBody");

const capSelects = new Map();
for (const key of CAPABILITY_KEYS) {
  const [name, desc] = CAP_LABELS[key] || [key, ""];
  const row = document.createElement("div");
  row.className = "row";

  const info = document.createElement("div");
  const title = document.createElement("strong");
  title.textContent = name;
  const sub = document.createElement("div");
  sub.className = "cap-desc";
  sub.textContent = desc;
  info.append(title, sub);

  const sel = document.createElement("select");
  for (const [val, label] of [
    ["allow", T.allow],
    ["ask", T.ask],
    ["deny", T.deny],
  ]) {
    const opt = document.createElement("option");
    opt.value = val;
    opt.textContent = label;
    sel.appendChild(opt);
  }
  capSelects.set(key, sel);
  row.append(info, sel);
  capList.appendChild(row);
}

function showToast(msg) {
  savedToast.textContent = msg;
  setTimeout(() => {
    if (savedToast.textContent === msg) savedToast.textContent = "";
  }, 2500);
}

async function renderPermissions() {
  const perms = await loadPermissions();
  pausedToggle.checked = perms.paused;
  userTabPolicy.value = perms.userTabPolicy;
  domainMode.value = perms.domainMode;
  blacklistBox.value = perms.blacklist.join("\n");
  whitelistBox.value = perms.whitelist.join("\n");
  for (const key of CAPABILITY_KEYS) {
    const sel = capSelects.get(key);
    if (sel) sel.value = perms.capabilities[key];
  }
}

async function renderAudit() {
  const logs = await getAuditLogs();
  const q = auditFilter.value.trim().toLowerCase();
  const filtered = q
    ? logs.filter((l) =>
        [l.tool, l.capability, l.host, l.outcome, l.reason]
          .join(" ")
          .toLowerCase()
          .includes(q)
      )
    : logs;

  auditBody.textContent = "";
  for (const l of filtered.slice(0, 100)) {
    const tr = document.createElement("tr");

    const tdTime = document.createElement("td");
    tdTime.textContent = new Date(l.at).toLocaleTimeString();

    const tdTool = document.createElement("td");
    tdTool.textContent = `${l.tool} (${l.capability})`;

    const tdHost = document.createElement("td");
    tdHost.textContent = l.host || "-";

    const tdOutcome = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `badge ${l.outcome}`;
    badge.textContent = l.outcome;
    tdOutcome.appendChild(badge);

    const tdReason = document.createElement("td");
    tdReason.textContent = l.reason || "";

    tr.append(tdTime, tdTool, tdHost, tdOutcome, tdReason);
    auditBody.appendChild(tr);
  }
}

document.getElementById("saveBtn").addEventListener("click", async () => {
  const capabilities = {};
  for (const [k, sel] of capSelects) capabilities[k] = sel.value;
  await savePermissions({
    paused: pausedToggle.checked,
    userTabPolicy: userTabPolicy.value,
    capabilities,
    domainMode: domainMode.value,
    blacklist: blacklistBox.value.split(/\r?\n/),
    whitelist: whitelistBox.value.split(/\r?\n/),
  });
  showToast(T.saved);
});

document.getElementById("revokeBtn").addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "revoke_session_grants" }).catch(() => {});
  showToast(T.revoked);
});

document.getElementById("resetBtn").addEventListener("click", async () => {
  await savePermissions(cloneDefaultPermissions());
  await renderPermissions();
  showToast(T.saved);
});

document.getElementById("refreshAuditBtn").addEventListener("click", renderAudit);
document.getElementById("clearAuditBtn").addEventListener("click", async () => {
  await clearAuditLogs();
  renderAudit();
});
auditFilter.addEventListener("input", renderAudit);
chrome.storage.onChanged.addListener(() => {
  renderPermissions();
  renderAudit();
});

renderPermissions();
renderAudit();
