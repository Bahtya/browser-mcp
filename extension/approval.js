const zh = /^zh/i.test(navigator.language);
const T = zh
  ? {
      title: "AI Agent 请求执行受限操作",
      desc: "以下浏览器操作需要您的明确授权后才能继续：",
      action: "操作 / 能力：",
      host: "目标站点：",
      session: "会话 ID：",
      args: "参数摘要：",
      deny: "拒绝",
      once: "仅允许本次",
      sessionAllow: "本会话同类放行",
      left: (s) => `剩余确认时间：${s} 秒（超时自动拒绝）`,
      missing: "未找到待审批的请求（可能已超时或被处理）。",
    }
  : {
      title: "Approval Required for AI Action",
      desc: "An AI agent requested a restricted browser action:",
      action: "Action / Capability:",
      host: "Target Host:",
      session: "Session:",
      args: "Arguments:",
      deny: "Deny",
      once: "Allow Once",
      sessionAllow: "Allow for Session",
      left: (s) => `Auto-denies in ${s}s`,
      missing: "Approval request not found or already resolved.",
    };

document.getElementById("title").textContent = T.title;
document.getElementById("desc").textContent = T.desc;
document.getElementById("lblAction").textContent = T.action;
document.getElementById("lblHost").textContent = T.host;
document.getElementById("lblSession").textContent = T.session;
document.getElementById("lblArgs").textContent = T.args;
document.getElementById("denyBtn").textContent = T.deny;
document.getElementById("onceBtn").textContent = T.once;
document.getElementById("sessionBtn").textContent = T.sessionAllow;

const params = new URLSearchParams(location.search);
const approvalId = params.get("id");
let timer = 0;

async function init() {
  const { pendingApprovals } = await chrome.storage.session.get("pendingApprovals");
  const item = (pendingApprovals || []).find((p) => p.id === approvalId);
  if (!item) {
    document.getElementById("desc").textContent = T.missing;
    return;
  }
  document.getElementById("valAction").textContent = `${item.tool} (${item.capability})`;
  document.getElementById("valHost").textContent = item.host || item.url || "-";
  document.getElementById("valSession").textContent = item.session;
  document.getElementById("valArgs").textContent = item.summary || "{}";

  const tick = () => {
    const secs = Math.max(0, Math.ceil((item.expiresAt - Date.now()) / 1000));
    document.getElementById("countdown").textContent = T.left(secs);
    if (secs <= 0) clearInterval(timer);
  };
  tick();
  timer = setInterval(tick, 500);
}

async function decide(decision) {
  clearInterval(timer);
  await chrome.runtime.sendMessage({
    type: "approval_decision",
    id: approvalId,
    decision,
  }).catch(() => {});
  window.close();
}

document.getElementById("denyBtn").addEventListener("click", () => decide("deny"));
document.getElementById("onceBtn").addEventListener("click", () => decide("once"));
document.getElementById("sessionBtn").addEventListener("click", () => decide("session"));

init();
