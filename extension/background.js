// Browser MCP Service Worker: WebSocket bridge, session tab groups,
// authoritative permission enforcement, CDP actions, network capture, and Fetch interception.

import {
  DEFAULT_GATEWAY,
  DEFAULT_NODE_NAME,
  DEFAULT_PORT_SCAN_COUNT,
  DEFAULT_PORT_START,
  DEFAULT_TOKEN,
} from "./config.js";
import {
  candidateStatusEndpoints,
  chooseDiscoveredNode,
  parseGatewaySetting,
} from "./discovery.js";
import {
  attach,
  detachAll,
  ensureCanvasTextHook,
  fault,
  forget,
  getTabsMap,
  hold,
  read,
  readMain,
  release,
  releaseAll,
  send,
  settle,
  sleep,
  state,
  waitLoad,
  watchConsole,
} from "./cdp.js";
import { find, take } from "./snapshot.js";
import {
  CLEANUP_PASTE_PROVIDER_JS,
  buildExecInsertHtmlJs,
  buildInstallPasteProviderJs,
  buildSyntheticPasteJs,
  resolvePastePayload,
} from "./editor.js";
import {
  FINISH_COPY_CAPTURE_JS,
  SCAN_CONTAINERS_JS,
  START_COPY_CAPTURE_JS,
  analyzeDiagramTopology,
  associateLabelsToShapes,
  auditDiagramLayout,
  clusterCanvasTextToRows,
  dedupeEdges,
  dedupeShapes,
  detectSpreadsheetGrid,
  formatCanvasTextLines,
  formatDiagramReport,
  parseTsvToGrid,
} from "./canvas.js";
import { press as keyPress } from "./keys.js";
import * as human from "./human.js";
import {
  clearNetworkState,
  filterNetworkEntries,
  formatNetworkDetail,
  formatNetworkList,
} from "./network.js";
import {
  MAX_INTERCEPT_RULES,
  clearAllIntercepts,
  normalizeInterceptRule,
  syncFetchDomain,
} from "./intercept.js";
import {
  ApprovalCoordinator,
  appendAuditLog,
  evaluateDomainAccess,
  evaluatePermissionPolicy,
  loadPermissions,
  savePermissions,
} from "./permissions.js";
import {
  findReusableMcpTab,
  isMcpGroupTitle,
  pickGroupForSession,
  pruneRemovedGroup,
  pruneRemovedTab,
  pruneSessionMaps,
  removeSessionFromMaps,
} from "./sessions.js";

const VERSION = chrome.runtime.getManifest().version;
const ACT_SNAPSHOT_MAX = 30000;
const TYPE_WAIT_MS = 40000;
const TYPING_WAIT_MS = 60000;

const approvals = new ApprovalCoordinator();
let ws = null;
let retry = 1000;
let connecting = false;
let timer = 0;
let lastStatus = { connected: false, gateway: DEFAULT_GATEWAY, nodeName: "", hubConnected: false };

async function gatewaySetting() {
  try {
    const { gateway } = await chrome.storage.local.get("gateway");
    return gateway;
  } catch {}
  return "";
}

async function configuredNodeName() {
  try {
    const { nodeName } = await chrome.storage.local.get("nodeName");
    if (typeof nodeName === "string") return nodeName.trim();
  } catch {}
  return DEFAULT_NODE_NAME;
}

async function gatewayToken() {
  try {
    const { token } = await chrome.storage.local.get("token");
    if (token !== undefined) return token;
  } catch {}
  return DEFAULT_TOKEN || "";
}

async function probeNodeStatus(endpoint, token) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), 450);
  try {
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
    const res = await fetch(endpoint.statusUrl, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data.nodeName !== "string") return null;
    return {
      port: endpoint.port,
      gateway: endpoint.gateway,
      nodeName: data.nodeName,
      count: typeof data.count === "number" ? data.count : 0,
      hubConnected: Boolean(data.hubConnected),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(tid);
  }
}

async function resolveGateway(token, desiredNodeName) {
  const parsed = parseGatewaySetting(await gatewaySetting());
  if (parsed.mode === "manual") {
    return { gateway: parsed.gateway, discoveredNodeName: "" };
  }
  const endpoints = candidateStatusEndpoints(DEFAULT_PORT_START, DEFAULT_PORT_SCAN_COUNT);
  const probes = await Promise.all(endpoints.map((ep) => probeNodeStatus(ep, token)));
  const picked = chooseDiscoveredNode(probes.filter(Boolean), desiredNodeName);
  if (picked) {
    return {
      gateway: picked.gateway,
      discoveredNodeName: picked.nodeName,
      discoveredHubConnected: picked.hubConnected,
    };
  }
  return { gateway: DEFAULT_GATEWAY, discoveredNodeName: "" };
}

async function updateBadge() {
  const perms = await loadPermissions();
  if (approvals.hasPending()) {
    chrome.action.setBadgeText({ text: "?" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: "#d97706" }).catch(() => {});
    return;
  }
  if (perms.paused) {
    chrome.action.setBadgeText({ text: "PAUSE" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: "#dc2626" }).catch(() => {});
    return;
  }
  if (!lastStatus.connected) {
    chrome.action.setBadgeText({ text: "off" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: "#64748b" }).catch(() => {});
    return;
  }
  chrome.action.setBadgeText({ text: "" }).catch(() => {});
}

function setStatus(s) {
  lastStatus = { ...s, at: Date.now() };
  chrome.storage.session.set({ status: lastStatus }).catch(() => {});
  updateBadge();
}

async function connect() {
  if (connecting || (ws && ws.readyState <= 1)) return;
  connecting = true;
  let base = DEFAULT_GATEWAY;
  const token = await gatewayToken();
  const nodeName = await configuredNodeName();
  const resolved = await resolveGateway(token, nodeName);
  base = resolved.gateway;
  let s;
  try {
    const url =
      base.replace(/\/$/, "") +
      "/ws/extension" +
      (token ? "?token=" + encodeURIComponent(token) : "");
    s = new WebSocket(url);
  } catch (e) {
    connecting = false;
    setStatus({
      connected: false,
      gateway: base,
      nodeName: nodeName || resolved.discoveredNodeName || "",
      hubConnected: false,
      error: String((e && e.message) || e),
    });
    return later();
  }
  ws = s;
  s.onopen = () => {
    connecting = false;
    retry = 1000;
    const hello = { type: "hello", version: VERSION, agent: navigator.userAgent };
    if (nodeName) hello.nodeName = nodeName;
    s.send(JSON.stringify(hello));
    setStatus({
      connected: true,
      gateway: base,
      nodeName: nodeName || resolved.discoveredNodeName || "",
      hubConnected: Boolean(resolved.discoveredHubConnected),
    });
  };
  s.onmessage = (ev) => {
    let m;
    try {
      m = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (m.type === "ping") {
      if (s.readyState === 1) s.send(JSON.stringify({ type: "pong" }));
      return;
    }
    if (m.type === "welcome") {
      setStatus({
        ...lastStatus,
        connected: true,
        gateway: base,
        nodeName: m.effectiveNodeName || m.nodeName || lastStatus.nodeName || "",
        serverNodeName: m.nodeName || "",
        port: m.port,
        wsAddr: m.wsAddr || "",
        hubConnected: Boolean(m.hubConnected),
      });
      return;
    }
    if (m.type === "hub_status") {
      setStatus({
        ...lastStatus,
        hubConnected: Boolean(m.hubConnected),
      });
      return;
    }
    if (m.type === "session_closed" && typeof m.session === "string") {
      (async () => {
        await loadSessions();
        if (
          removeSessionFromMaps({
            session: m.session,
            sessionsMap: sessions,
            groupsMap: groups,
            copiesMap: copies,
            saidMap: said,
          })
        ) {
          saveSessions();
        }
      })();
      return;
    }
    if (m.type === "sessions_sync" && Array.isArray(m.active)) {
      (async () => {
        await loadSessions();
        const activeSessions = new Set([
          ...m.active.filter((x) => typeof x === "string"),
          ...inFlightSessions.keys(),
        ]);
        if (
          pruneSessionMaps({
            activeSessions,
            sessionsMap: sessions,
            groupsMap: groups,
            copiesMap: copies,
            saidMap: said,
          })
        ) {
          saveSessions();
        }
      })();
      return;
    }
    if (!m.id || !m.tool) return;
    run(m).then((result) => {
      if (s.readyState === 1) s.send(JSON.stringify({ id: m.id, result }));
    });
  };
  s.onclose = () => {
    connecting = false;
    if (ws === s) ws = null;
    setStatus({ connected: false, gateway: base, nodeName: nodeName || "", hubConnected: false });
    later();
  };
  s.onerror = () => {};
}

function later() {
  clearTimeout(timer);
  timer = setTimeout(connect, retry);
  retry = Math.min(retry * 2, 15000);
}

setInterval(() => {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: "ping" }));
}, 20000);

chrome.alarms.create("browser-mcp-reconnect", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => connect());
chrome.runtime.onStartup.addListener(() => connect());
chrome.runtime.onInstalled.addListener(() => {
  updateBadge();
  connect();
});
chrome.windows.onRemoved.addListener((winId) => approvals.onWindowRemoved(winId));

chrome.storage.onChanged.addListener((c, area) => {
  if (area === "local" && (c.gateway || c.token || c.nodeName)) {
    retry = 1000;
    if (ws) ws.close();
    else connect();
  }
  if (area === "local" && c.bmcp_permissions_v1) {
    updateBadge();
    loadPermissions().then((perms) => {
      if (perms.paused || perms.capabilities.intercept === "deny") {
        clearAllIntercepts(getTabsMap(), send).catch(() => {});
      }
      if (perms.paused) {
        approvals.clearAllSessionGrants();
      }
    });
  }
});

chrome.runtime.onMessage.addListener((m, _sender, reply) => {
  if (!m || !m.type) return;
  if (m.type === "reconnect") {
    retry = 1000;
    if (ws) ws.close();
    connect();
    reply({ ok: true });
    return;
  }
  if (m.type === "toggle_pause") {
    (async () => {
      const perms = await loadPermissions();
      perms.paused = m.paused !== undefined ? Boolean(m.paused) : !perms.paused;
      await savePermissions(perms);
      if (perms.paused) {
        await clearAllIntercepts(getTabsMap(), send);
        approvals.clearAllSessionGrants();
      }
      await updateBadge();
      reply({ ok: true, paused: perms.paused });
    })();
    return true;
  }
  if (m.type === "detach_all") {
    (async () => {
      await clearAllIntercepts(getTabsMap(), send);
      for (const t of getTabsMap().values()) t.networkWatch = false;
      await detachAll();
      reply({ ok: true });
    })();
    return true;
  }
  if (m.type === "approval_decision") {
    const ok = approvals.resolveApproval(m.id, m.decision);
    reply({ ok });
    return;
  }
  if (m.type === "revoke_session_grants") {
    approvals.clearAllSessionGrants();
    reply({ ok: true });
    return;
  }
  if (m.type === "get_pending_approval") {
    reply({ id: approvals.firstPendingId() });
    return;
  }
});

connect();

// ---- Sessions & MCP tab groups -------------------------------------------

const sessions = new Map(); // session -> tabId
const groups = new Map(); // session -> tabGroupId
let loadPromise = null;

async function loadSessions() {
  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        const { sessions: s, groups: g } = await chrome.storage.session.get(["sessions", "groups"]);
        for (const [k, v] of Object.entries(s || {})) sessions.set(k, v);
        for (const [k, v] of Object.entries(g || {})) groups.set(k, v);
      } catch {}
    })();
  }
  return loadPromise;
}

function saveSessions() {
  chrome.storage.session
    .set({ sessions: Object.fromEntries(sessions), groups: Object.fromEntries(groups) })
    .catch(() => {});
}

function heldByOther(session, tabId) {
  for (const [k, v] of sessions) if (k !== session && v === tabId) return true;
  return false;
}

chrome.tabs.onRemoved.addListener((tabId) => {
  forget(tabId);
  loadSessions().then(() => {
    if (pruneRemovedTab({ tabId, sessionsMap: sessions, copiesMap: copies })) {
      saveSessions();
    }
  });
});

chrome.tabGroups?.onRemoved?.addListener((removedGroup) => {
  const groupId = typeof removedGroup === "number" ? removedGroup : removedGroup?.id;
  if (groupId === undefined || groupId === null) return;
  loadSessions().then(() => {
    if (pruneRemovedGroup({ groupId, groupsMap: groups })) {
      saveSessions();
    }
  });
});

function tabArg(v) {
  if (v === undefined || v === null || v === "") return null;
  const m = /^t?(\d+)$/i.exec(String(v).trim());
  if (!m) throw fault("BAD_ARGS", `"${v}" isn't a tab: tabs look like t123, from tabs`);
  return Number(m[1]);
}

async function ours(tab) {
  for (const v of sessions.values()) if (v === tab.id) return true;
  if (tab.groupId === undefined || tab.groupId < 0) return false;
  const g = await chrome.tabGroups.get(tab.groupId).catch(() => null);
  return Boolean(g && isMcpGroupTitle(g.title));
}

const said = new Map();
const copies = new Map();

async function tabFor(session, args, perms) {
  await loadSessions();
  const named = tabArg(args.tab);
  if (named !== null) {
    const tab = await chrome.tabs.get(named).catch(() => {
      throw fault("BAD_ARGS", `There is no tab t${named} open right now: call tabs to list open tabs`);
    });
    if (!(await ours(tab))) {
      if (perms && perms.userTabPolicy === "deny") {
        throw fault(
          "PERMISSION_DENIED",
          `t${named} belongs to the user and userTabPolicy is set to "deny"`
        );
      }
      const key = session + "|" + named;
      const was = copies.get(key);
      if (was !== undefined && (await chrome.tabs.get(was).then(() => true, () => false))) {
        sessions.set(session, was);
        saveSessions();
        return was;
      }
      const url = tab.url || tab.pendingUrl || "about:blank";
      const domainCheck = evaluateDomainAccess(url, perms);
      if (!domainCheck.allowed) {
        throw fault("PERMISSION_DENIED", domainCheck.reason);
      }
      const inWindowGroups = await chrome.tabGroups
        .query({ windowId: tab.windowId })
        .catch(() => []);
      const mcpGroupIds = new Set(
        inWindowGroups.filter((g) => isMcpGroupTitle(g.title)).map((g) => g.id)
      );
      if (mcpGroupIds.size > 0) {
        const tabsInWindow = await chrome.tabs
          .query({ windowId: tab.windowId })
          .catch(() => []);
        const reused = findReusableMcpTab({
          targetUrl: url,
          tabsInWindow,
          mcpGroupIds,
          session,
          sessionsMap: sessions,
          preferredGroupId: groups.get(session),
        });
        if (reused) {
          sessions.set(session, reused.id);
          copies.set(key, reused.id);
          if (!groups.has(session) && reused.groupId !== undefined && reused.groupId >= 0) {
            groups.set(session, reused.groupId);
          }
          saveSessions();
          said.set(
            session,
            `t${named} is the user's own tab; reusing existing isolated copy t${reused.id} in your MCP tab group.`
          );
          return reused.id;
        }
      }
      const copy = await openAndNavigate(session, url, false, perms);
      copies.set(key, copy.id);
      said.set(
        session,
        `t${named} is the user's own tab; opened an isolated copy in t${copy.id} inside your MCP tab group.`
      );
      return copy.id;
    }
    sessions.set(session, named);
    saveSessions();
    return named;
  }
  const had = sessions.get(session);
  if (had !== undefined) {
    const ok = await chrome.tabs.get(had).then(() => true, () => false);
    if (ok) return had;
  }
  return (await open(session, "about:blank", false)).id;
}

async function openAndNavigate(session, url, front, perms) {
  const targetUrl = url && url !== "about:blank" ? url : "about:blank";
  const tab = await open(session, "about:blank", front);
  const t = state(tab.id);
  await attach(tab.id);
  if (targetUrl !== "about:blank") {
    t.loading = true;
    t.docStatus = 0;
    const r = await send(tab.id, "Page.navigate", { url: targetUrl });
    if (r.errorText) {
      t.loading = false;
      throw fault("LOAD_FAILED", `${targetUrl} failed to load: ${r.errorText}`);
    }
    await waitLoad(t, 30000, targetUrl);
    await settle(t);
    const liveTab = await chrome.tabs.get(tab.id).catch(() => null);
    if (liveTab && perms) {
      const finalCheck = evaluateDomainAccess(liveTab.url || "", perms);
      if (!finalCheck.allowed) throw fault("PERMISSION_DENIED", finalCheck.reason);
    }
  }
  return tab;
}

async function open(session, url, front) {
  let w = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
  let tab;
  if (w) {
    tab = await chrome.tabs.create({ url, active: Boolean(front), windowId: w.id });
  } else {
    w = await chrome.windows.create({ url, focused: Boolean(front) });
    tab = w.tabs[0];
  }
  await group(session, tab.id, tab.windowId);
  sessions.set(session, tab.id);
  saveSessions();
  return tab;
}

async function group(session, tabId, windowId) {
  try {
    const inWindow = await chrome.tabGroups.query({ windowId });
    const choice = pickGroupForSession({
      session,
      currentGroupId: groups.get(session),
      groupsMap: groups,
      inWindowGroups: inWindow,
    });
    let id;
    if (choice.action === "reuse") {
      id = await chrome.tabs.group({ tabIds: [tabId], groupId: choice.groupId });
    } else {
      id = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
      await chrome.tabGroups.update(id, { title: choice.title, color: "blue" });
    }
    groups.set(session, id);
    saveSessions();
  } catch {}
}

// ---- Tool Runner & Permission Gate ---------------------------------------

const text = (s) => ({ type: "text", text: s });
const fail = (s) => ({ content: [text(s)], isError: true });

const AFTER = {
  STALE_REF: "Take a snapshot and use a ref from it.",
  AMBIGUOUS: "Take a snapshot and pick one.",
  UNACTIONABLE: "The same call fails the same way until the page changes.",
  BAD_ARGS: "Fix the arguments; the call did nothing.",
  WAIT_TIMEOUT: "The page may still be working: wait again, or take a snapshot.",
  SITE_REFUSED: "The site refused the request. Inform the user.",
  LOAD_FAILED: "The address failed to load: check the URL or network.",
  PAGE_BLOCKED: "This tab cannot be automated (restricted page or DevTools attached).",
  SCREENSHOT_FAILED: "Go on without the picture or take a snapshot.",
  OUTCOME_UNKNOWN: "The page changed mid-action: take a snapshot before retrying.",
  PERMISSION_DENIED: "Do not retry this blocked action; inform the user of the policy.",
};

const GONE =
  /Execution context was destroyed|Cannot find context|Inspected target navigated or closed|Target closed|No node with given id|Could not find node|Node with given id does not belong/i;

function failure(e) {
  const m = String((e && e.message) || e);
  const code = (e && e.code) || (GONE.test(m) ? "STALE_REF" : "");
  if (!code) return fail(m);
  const after = AFTER[code] || "";
  return fail(`${code}: ${m}${after && !m.includes(after) ? "\n" + after : ""}`);
}

async function resolveTargetUrlForCheck(session, tool, args) {
  if ((tool === "browser_navigate" || tool === "browser_tabs") && args.url) {
    const u = String(args.url).trim();
    if (!["back", "forward", "reload"].includes(u)) {
      return withScheme(u);
    }
  }
  await loadSessions();
  const named = tabArg(args.tab);
  const tid = named ?? sessions.get(session);
  if (tid !== undefined && tid !== null) {
    const tab = await chrome.tabs.get(tid).catch(() => null);
    if (tab) return tab.pendingUrl || tab.url || "";
  }
  return "";
}

function summarizeArgsForApproval(tool, args) {
  const clone = { ...args };
  if (typeof clone.script === "string" && clone.script.length > 240) {
    clone.script = clone.script.slice(0, 240) + "...";
  }
  if (typeof clone.body === "string" && clone.body.length > 240) {
    clone.body = clone.body.slice(0, 240) + "...";
  }
  return JSON.stringify(clone);
}

async function enforcePermission(m) {
  const perms = await loadPermissions();
  const session = m.session || "default";
  const args = m.args || {};
  const targetUrl = await resolveTargetUrlForCheck(session, m.tool, args);

  const policy = evaluatePermissionPolicy(perms, {
    tool: m.tool,
    args,
    url: targetUrl,
    sessionGrants: approvals.grantsForSession(session),
  });

  if (policy.decision === "deny") {
    await appendAuditLog({
      session,
      tool: m.tool,
      capability: policy.capability,
      host: policy.host || "(none)",
      outcome: "denied",
      reason: policy.reason,
    });
    throw fault("PERMISSION_DENIED", policy.reason);
  }

  if (policy.decision === "ask") {
    const decision = await approvals.requestApproval({
      session,
      tool: m.tool,
      capability: policy.capability,
      host: policy.host || "current tab",
      url: targetUrl,
      summary: summarizeArgsForApproval(m.tool, args),
      onBadgeChange: () => updateBadge(),
    });
    if (decision !== "once" && decision !== "session") {
      const reason =
        decision === "timeout"
          ? `Approval timed out after 60s for ${m.tool} on ${policy.host || "tab"}`
          : `User denied ${m.tool} on ${policy.host || "tab"}`;
      await appendAuditLog({
        session,
        tool: m.tool,
        capability: policy.capability,
        host: policy.host || "(none)",
        outcome: decision === "timeout" ? "timeout" : "denied",
        reason,
      });
      throw fault("PERMISSION_DENIED", reason);
    }
    await appendAuditLog({
      session,
      tool: m.tool,
      capability: policy.capability,
      host: policy.host || "(none)",
      outcome: decision === "session" ? "approved_session" : "approved_once",
      reason: "",
    });
    return perms;
  }

  await appendAuditLog({
    session,
    tool: m.tool,
    capability: policy.capability,
    host: policy.host || "(none)",
    outcome: "allowed",
    reason: "",
  });
  return perms;
}

let running = 0;
const inFlightSessions = new Map();

async function run(m) {
  running++;
  const inflightKey = typeof m.session === "string" && m.session ? m.session : null;
  if (inflightKey) {
    inFlightSessions.set(inflightKey, (inFlightSessions.get(inflightKey) || 0) + 1);
  }
  try {
    const fn = TOOLS[m.tool];
    if (!fn) return fail(`BAD_ARGS: unknown tool ${m.tool}`);
    const perms = await enforcePermission(m);
    const out = await fn(m.session || "default", m.args || {}, perms);
    const note = said.get(m.session);
    if (note && out && Array.isArray(out.content)) {
      said.delete(m.session);
      out.content.unshift(text(note));
    }
    return out;
  } catch (e) {
    return failure(e);
  } finally {
    if (inflightKey) {
      const left = (inFlightSessions.get(inflightKey) || 0) - 1;
      if (left <= 0) inFlightSessions.delete(inflightKey);
      else inFlightSessions.set(inflightKey, left);
    }
    running--;
    if (!running) releaseAll();
  }
}

// ---- Helpers -------------------------------------------------------------

function stopped(t) {
  if (t.stoppedByUser) {
    throw fault(
      "USER_STOPPED",
      "The user clicked Cancel on Chrome's debugger banner in this tab."
    );
  }
}

async function ready(session, args, perms) {
  const tabId = await tabFor(session, args, perms);
  const t = state(tabId);
  stopped(t);
  await attach(tabId);
  // Re-verify live tab URL after attaching in case a redirect occurred.
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && perms) {
    const domainCheck = evaluateDomainAccess(tab.url || tab.pendingUrl || "", perms);
    if (!domainCheck.allowed) {
      throw fault("PERMISSION_DENIED", domainCheck.reason);
    }
  }
  if (t.typing) {
    const left = Math.max(0, (t.typingEnds || 0) - Date.now()) + 5000;
    await Promise.race([t.typing, sleep(Math.min(left, TYPING_WAIT_MS))]);
    if (t.typing) throw fault("UNACTIONABLE", "Previous typing is still in progress");
    if (t.typingFailed) {
      const m = t.typingFailed;
      t.typingFailed = null;
      throw fault("USER_STOPPED", m);
    }
  }
  return t;
}

async function head(t) {
  const tab = await chrome.tabs.get(t.tabId).catch(() => null);
  const title = (tab && tab.title) || "";
  const url = (tab && tab.url) || "";
  return `t${t.tabId}: ${title ? title + " " : ""}(${url})`;
}

async function page(t, max = ACT_SNAPSHOT_MAX) {
  if (t.dialog) return `DIALOG_OPEN: ${notices(t).join("\n")}`;
  const s = await take(t, { maxChars: max });
  return `${await head(t)}\n${s.count} refs, ${s.interactive} actionable\n\n${s.text || "(empty page)"}`;
}

function notices(t) {
  const out = [];
  if (t.dialog) {
    out.push(
      `A ${t.dialog.type} dialog is open (${JSON.stringify(t.dialog.message)}). Call dialog to accept or dismiss it.`
    );
  }
  return out;
}

const dialogOpen = (t) => fail("DIALOG_OPEN: " + notices(t).join("\n"));
const PRESSES = new Set([
  "button", "link", "clickable", "menuitem", "tab", "treeitem", "PopUpButton", "DisclosureTriangle",
]);

async function look(t, el) {
  try {
    const r = await call(
      t,
      el,
      `function() {
        const v = (x) => {
          if (!x) return "";
          if ("value" in x && typeof x.value === "string" && /^(INPUT|TEXTAREA|SELECT)$/.test(x.tagName)) return x.value;
          return (x.innerText || x.textContent || "").trim().slice(0, 200);
        };
        return {
          url: location.href,
          title: document.title,
          el: v(this),
          checked: Boolean(this.checked || this.getAttribute?.("aria-checked") === "true"),
          expanded: this.getAttribute?.("aria-expanded"),
          disabled: Boolean(this.disabled || this.getAttribute?.("aria-disabled") === "true"),
          reqs: ${t.reqs},
        };
      }`
    );
    return r;
  } catch {
    return null;
  }
}

async function act(t, what, fn, el = null, press = false) {
  if (t.dialog) return dialogOpen(t);
  await human.pace(t);
  const before = el ? await look(t, el) : null;
  let extra = "";
  try {
    extra = (await fn()) || "";
  } finally {
    human.done(t);
  }
  const frames = el && (el.sid || el.frame) ? [{ sid: el.sid, frame: el.frame }] : [];
  await settle(t, 2500, 400, frames);
  if (t.dialog) {
    return { content: [text([extra || what, ...notices(t)].join("\n"))] };
  }
  if (press && before && !extra) {
    const after = await look(t, el);
    if (
      after &&
      after.url === before.url &&
      after.title === before.title &&
      after.el === before.el &&
      after.checked === before.checked &&
      after.expanded === before.expanded &&
      after.reqs === t.reqs
    ) {
      return {
        content: [
          text(
            `NO_EFFECT: ${what} Page state did not visibly change; check snapshot before clicking again.\n\n` +
              (await page(t))
          ),
        ],
      };
    }
  }
  return { content: [text([extra || what, ...notices(t), "", await page(t)].join("\n"))] };
}

async function offset(t, sid) {
  let x = 0;
  let y = 0;
  let cur = sid;
  while (cur) {
    const f = t.frameOf.get(cur);
    if (!f) break;
    const parent = f.parent;
    const owner = await send(t.tabId, "DOM.getFrameOwner", { frameId: f.frame }, parent).catch(() => null);
    if (!owner || !owner.backendNodeId) break;
    const box = await send(t.tabId, "DOM.getBoxModel", { backendNodeId: owner.backendNodeId }, parent).catch(() => null);
    if (box && box.model && box.model.content) {
      x += box.model.content[0];
      y += box.model.content[1];
    }
    cur = parent;
  }
  return { x, y };
}

async function reveal(t, sid) {
  const chain = [];
  let cur = sid;
  while (cur) {
    const f = t.frameOf.get(cur);
    if (!f) break;
    chain.unshift({ parent: f.parent, frame: f.frame });
    cur = f.parent;
  }
  for (const step of chain) {
    const owner = await send(t.tabId, "DOM.getFrameOwner", { frameId: step.frame }, step.parent).catch(() => null);
    if (owner && owner.backendNodeId) {
      await send(t.tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: owner.backendNodeId }, step.parent).catch(() => {});
    }
  }
}

async function point(t, el) {
  if (el.sid) await reveal(t, el.sid);
  await send(t.tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: el.backend }, el.sid).catch(() => {});
  const off = await offset(t, el.sid);
  const q = (await send(t.tabId, "DOM.getContentQuads", { backendNodeId: el.backend }, el.sid).catch(() => ({ quads: [] }))).quads[0];
  if (q) {
    const xs = [q[0], q[2], q[4], q[6]].map((v) => v + off.x);
    const ys = [q[1], q[3], q[5], q[7]].map((v) => v + off.y);
    return human.aim(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
  }
  // Fallback for SVG <g> or custom diagram nodes that return empty content quads in CDP
  const rect = await call(
    t,
    el,
    `function() {
      const r = this.getBoundingClientRect ? this.getBoundingClientRect() : null;
      return r && r.width > 0 && r.height > 0 ? { x: r.left, y: r.top, w: r.width, h: r.height } : null;
    }`
  ).catch(() => null);
  const r = rect || el.rect;
  if (r && r.w > 0 && r.h > 0) {
    return human.aim(r.x + off.x, r.y + off.y, r.x + off.x + r.w, r.y + off.y + r.h);
  }
  throw fault("UNACTIONABLE", `${el.ref} has no visible bounding box on screen`);
}

async function resolvePoint(t, { ref, x, y }, label) {
  if (ref !== undefined && ref !== null && ref !== "") {
    const el = await find(t, ref);
    return { el, pt: await point(t, el), desc: el.ref };
  }
  if (typeof x === "number" && Number.isFinite(x) && typeof y === "number" && Number.isFinite(y)) {
    return { el: null, pt: { x, y }, desc: `(${Math.round(x)}, ${Math.round(y)})` };
  }
  throw fault("BAD_ARGS", `${label} requires ref or finite x/y coordinates`);
}

async function runTypingJob(t, textToType, { newline = "Shift+Enter", fast = true, submit = false, targetDesc = "focused element" } = {}) {
  const progress = {};
  const job = (async () => {
    const keep = setInterval(() => hold(t.tabId), 10000);
    try {
      if (textToType) {
        await human.type(t, textToType, {
          progress,
          fast,
          newline,
          press: (k) => keyPress(t, k),
        });
      }
      if (submit) {
        await sleep(200 + Math.random() * 350);
        await keyPress(t, "Enter");
      }
    } finally {
      clearInterval(keep);
    }
  })();
  const finished = await Promise.race([
    job.then(() => true),
    sleep(TYPE_WAIT_MS).then(() => false),
  ]);
  if (finished) return "";
  t.typing = job
    .then(
      () => {
        t.typingFailed = null;
      },
      (e) => {
        t.typingFailed = String((e && e.message) || e).slice(0, 200);
      }
    )
    .finally(() => {
      t.typing = null;
      human.done(t);
      if (!running) release(t.tabId);
    });
  t.typingEnds = Date.now() + human.typingTime([...textToType].slice(progress.done).join(""));
  return `Typing into ${targetDesc}: ${progress.done}/${progress.of} characters; continuing in background.`;
}

const MODS = { Alt: 1, Control: 2, Ctrl: 2, Meta: 4, Command: 4, Cmd: 4, Shift: 8 };

async function mouse(t, x, y, opts = {}) {
  const modifiers = (opts.modifiers || []).reduce((a, m) => a | (MODS[m] || 0), 0);
  await human.click(t, x, y, { button: opts.button, double: opts.double, modifiers });
}

async function opensATab(t, el) {
  return call(t, el, `function(){ return this.tagName === "A" && this.target === "_blank"; }`).catch(() => false);
}

async function call(t, el, fn, args = []) {
  const o = await send(t.tabId, "DOM.resolveNode", { backendNodeId: el.backend, objectGroup: "bmcp-act" }, el.sid);
  if (!o || !o.object || !o.object.objectId) {
    throw fault("STALE_REF", `${el.ref} is no longer in the DOM`);
  }
  const r = await send(
    t.tabId,
    "Runtime.callFunctionOn",
    {
      objectId: o.object.objectId,
      functionDeclaration: fn,
      arguments: args.map((v) => ({ value: v })),
      returnByValue: true,
      awaitPromise: true,
    },
    el.sid
  );
  if (r.exceptionDetails) {
    throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  }
  return r.result ? r.result.value : undefined;
}

function need(args, ...names) {
  for (const n of names) {
    if (args[n] === undefined || args[n] === null || args[n] === "") {
      throw fault("BAD_ARGS", `${n} is required`);
    }
  }
}

function withScheme(u) {
  const s = String(u || "").trim();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return s;
  return "https://" + s;
}

// ---- Tool Implementations ------------------------------------------------

const TOOLS = {
  async browser_tabs(session, args, perms) {
    const action = args.action || "list";
    if (action === "new") {
      const targetUrl = args.url ? withScheme(args.url) : "about:blank";
      const domainCheck = evaluateDomainAccess(targetUrl, perms);
      if (!domainCheck.allowed) throw fault("PERMISSION_DENIED", domainCheck.reason);
      const tab = await openAndNavigate(session, targetUrl, args.front === true, perms);
      const t = state(tab.id);
      return {
        content: [
          text(`Opened t${tab.id}; calls now go to it.\n\n` + (args.url ? await page(t) : await head(t))),
        ],
      };
    }
    if (action === "select") {
      need(args, "tab");
      const t = await ready(session, { tab: args.tab }, perms);
      if (args.front === true) {
        await chrome.tabs.update(t.tabId, { active: true }).catch(() => {});
      }
      return { content: [text(`Calls now go to t${t.tabId}.\n\n` + (await page(t)))] };
    }
    if (action === "close") {
      const id = args.tab ? tabArg(args.tab) : sessions.get(session);
      if (id === undefined || id === null) throw fault("BAD_ARGS", "tab is required");
      const tab = await chrome.tabs.get(id).catch(() => {
        throw fault("BAD_ARGS", `There is no tab t${id} open right now`);
      });
      if (!(await ours(tab))) {
        throw fault(
          "UNACTIONABLE",
          `t${id} belongs to the user: agents may only close tabs in their MCP tab group`
        );
      }
      await chrome.tabs.remove(id);
      return { content: [text(`Closed t${id}.`)] };
    }
    const all = await chrome.tabs.query({});
    const mine = sessions.get(session);
    const titles = new Map(
      (await chrome.tabGroups.query({}).catch(() => [])).map((g) => [g.id, g.title])
    );
    const lines = all.map(
      (x) =>
        `${x.id === mine ? "*" : heldByOther(session, x.id) ? "~" : x.active ? "+" : " "} t${x.id}${
          titles.get(x.groupId) ? ` [${titles.get(x.groupId)}]` : ""
        } ${x.title ? JSON.stringify(x.title.slice(0, 100)) : ""} ${x.url ? x.url.slice(0, 200) : ""}`
    );
    return {
      content: [
        text(
          `${all.length} tabs (* active session tab, ~ another session's tab, + window foreground tab):\n` +
            lines.join("\n")
        ),
      ],
    };
  },

  async browser_navigate(session, args, perms) {
    const t = await ready(session, args, perms);
    const go = args.go || (["back", "forward", "reload"].includes(args.url) ? args.url : "");
    let saidMsg;
    if (go === "reload") {
      await send(t.tabId, "Page.reload", {});
      saidMsg = "Reloaded.";
    } else if (go === "back" || go === "forward") {
      const h = await send(t.tabId, "Page.getNavigationHistory");
      const e = h.entries[h.currentIndex + (go === "back" ? -1 : 1)];
      if (!e) throw fault("BAD_ARGS", `No navigation history entry to go ${go}`);
      const domainCheck = evaluateDomainAccess(e.url, perms);
      if (!domainCheck.allowed) throw fault("PERMISSION_DENIED", domainCheck.reason);
      await send(t.tabId, "Page.navigateToHistoryEntry", { entryId: e.id });
      saidMsg = `Went ${go} to ${e.url}.`;
    } else {
      need(args, "url");
      const url = withScheme(args.url);
      const domainCheck = evaluateDomainAccess(url, perms);
      if (!domainCheck.allowed) throw fault("PERMISSION_DENIED", domainCheck.reason);
      t.loading = true;
      t.docStatus = 0;
      const r = await send(t.tabId, "Page.navigate", { url });
      if (r.errorText) {
        t.loading = false;
        throw fault("LOAD_FAILED", `${url} failed to load: ${r.errorText}`);
      }
      saidMsg = `Opened ${url}.`;
    }
    const loaded = await waitLoad(t);
    await settle(t);
    if (!loaded) saidMsg += " (Still loading after 30s.)";
    const tab = await chrome.tabs.get(t.tabId).catch(() => null);
    if (tab) {
      const finalCheck = evaluateDomainAccess(tab.url || "", perms);
      if (!finalCheck.allowed) throw fault("PERMISSION_DENIED", finalCheck.reason);
    }
    const out = [saidMsg, ...notices(t), "", await page(t)].join("\n");
    if (go !== "back" && go !== "forward" && [401, 403, 429, 999].includes(t.docStatus)) {
      return fail(`SITE_REFUSED: HTTP ${t.docStatus}.\n${AFTER.SITE_REFUSED}\n\n${out}`);
    }
    return { content: [text(out)] };
  },

  async browser_snapshot(session, args, perms) {
    const t = await ready(session, args, perms);
    if (t.dialog) return dialogOpen(t);
    const s = await take(t, {
      interactive: Boolean(args.interactive),
      bounds: Boolean(args.bounds),
      canvasText: Boolean(args.canvasText),
      editorState: Boolean(args.editorState),
      ref: args.ref,
      maxChars: Math.min(Number(args.maxChars) || 60000, 200000),
    });
    return {
      content: [
        text(`${await head(t)}\n${s.count} refs, ${s.interactive} actionable\n\n${s.text || "(empty page)"}`),
      ],
    };
  },

  async browser_click(session, args, perms) {
    const t = await ready(session, args, perms);
    if (!args.ref) {
      const target = await resolvePoint(t, { ref: null, x: args.x, y: args.y }, "click");
      return act(
        t,
        `Clicked ${target.desc}.`,
        async () => {
          await mouse(t, target.pt.x, target.pt.y, args);
        }
      );
    }
    const el = await find(t, args.ref);
    let how = args;
    if (
      !args.button &&
      !args.double &&
      !(args.modifiers || []).length &&
      (await opensATab(t, el)) &&
      !(await chrome.tabs.get(t.tabId)).active
    ) {
      how = { ...args, modifiers: [/Mac/.test(navigator.userAgent) ? "Meta" : "Control"] };
    }
    return act(
      t,
      `Clicked ${el.ref} (${el.role} "${el.name}").`,
      async () => {
        const p = await point(t, el);
        await mouse(t, p.x, p.y, how);
      },
      el,
      PRESSES.has(el.role) && !args.button && !args.double
    );
  },

  async browser_hover(session, args, perms) {
    const t = await ready(session, args, perms);
    const target = await resolvePoint(t, { ref: args.ref, x: args.x, y: args.y }, "hover");
    return act(
      t,
      `Hovered over ${target.desc}.`,
      async () => {
        await human.move(t, target.pt.x, target.pt.y);
      },
      target.el
    );
  },

  async browser_type(session, args, perms) {
    if (typeof args.text !== "string") throw fault("BAD_ARGS", "text is required");
    const t = await ready(session, args, perms);
    if (!args.ref) {
      return act(
        t,
        `Typed into focused element${args.submit ? " and pressed Enter" : ""}.`,
        async () => {
          let newline = "Shift+Enter";
          if (args.clear === true) {
            const activeKind = await read(
              t,
              `(() => {
                const a = document.activeElement;
                if (!a) return "";
                if (/^(INPUT|TEXTAREA)$/.test(a.tagName)) {
                  const empty = !a.value;
                  a.select();
                  return (a.tagName === "INPUT" ? "line" : "lines") + (empty ? " empty" : "");
                }
                if (a.isContentEditable) {
                  const empty = !a.textContent.replace(/[\\u200b\\ufeff\\s]/g, "");
                  const s = getSelection(), r = document.createRange();
                  r.selectNodeContents(a);
                  s.removeAllRanges();
                  s.addRange(r);
                  return "lines" + (empty ? " empty" : "");
                }
                return "";
              })()`
            ).catch(() => "");
            if (activeKind) {
              newline = activeKind.startsWith("line ") || activeKind === "line" ? "" : "Shift+Enter";
              if (!activeKind.endsWith("empty")) {
                await sleep(100 + Math.random() * 140);
                await keyPress(t, "Backspace");
                await sleep(100 + Math.random() * 140);
              }
            }
          }
          return runTypingJob(t, args.text, {
            newline,
            fast: !args.slowly,
            submit: Boolean(args.submit),
            targetDesc: "focused element",
          });
        }
      );
    }
    const el = await find(t, args.ref);
    return act(
      t,
      `Typed into ${el.ref}${args.submit ? " and pressed Enter" : ""}.`,
      async () => {
        const p = await point(t, el).catch(() => null);
        if (p) await mouse(t, p.x, p.y);
        const kind = await call(
          t,
          el,
          `function(clear) {
            const e = this;
            const edit = (x) => x && (x.isContentEditable || /^(INPUT|TEXTAREA)$/.test(x.tagName));
            const to = edit(e) ? e : (e.querySelector && e.querySelector('input,textarea,[contenteditable=""],[contenteditable="true"]')) || e;
            if (document.activeElement !== to && !(to.contains && to.contains(document.activeElement))) to.focus();
            const a = document.activeElement;
            if (!edit(a) && !(a && a.isContentEditable)) return "";
            let empty;
            if (/^(INPUT|TEXTAREA)$/.test(a.tagName)) {
              empty = !a.value;
              if (clear) a.select(); else { try { const n = a.value.length; a.setSelectionRange(n, n); } catch {} }
            } else {
              empty = !a.textContent.replace(/[\\u200b\\ufeff\\s]/g, "");
              const s = getSelection(), r = document.createRange();
              r.selectNodeContents(a);
              if (!clear) r.collapse(false);
              s.removeAllRanges(); s.addRange(r);
            }
            return (a.tagName === "INPUT" ? "line" : "lines") + (empty ? " empty" : "");
          }`,
          [args.clear !== false]
        );
        if (!kind) {
          throw fault("UNACTIONABLE", `${el.ref} (${el.role} "${el.name}") is not an editable field`);
        }
        if (args.clear !== false && !kind.endsWith("empty")) {
          await sleep(100 + Math.random() * 160);
          await keyPress(t, "Backspace");
          await sleep(120 + Math.random() * 180);
        }
        return runTypingJob(t, args.text, {
          newline: kind.startsWith("line ") || kind === "line" ? "" : "Shift+Enter",
          fast: !args.slowly,
          submit: Boolean(args.submit),
          targetDesc: el.ref,
        });
      },
      el
    );
  },

  async browser_paste(session, args, perms) {
    let payload;
    try {
      payload = resolvePastePayload({
        text: args.text,
        html: args.html,
        format: args.format || "auto",
        imageBase64: args.imageBase64,
        imageMime: args.imageMime,
        imageName: args.imageName,
      });
    } catch (e) {
      throw fault("BAD_ARGS", String(e.message || e).replace(/^BAD_ARGS:\s*/, ""));
    }
    const t = await ready(session, args, perms);
    if (t.dialog) return dialogOpen(t);

    let el = null;
    let targetPoint = null;
    if (args.ref) {
      el = await find(t, args.ref);
    } else if (args.x !== undefined || args.y !== undefined) {
      targetPoint = await resolvePoint(t, { ref: null, x: args.x, y: args.y }, "paste");
    }

    let channel = "";
    const isMac = /Mac/.test(navigator.userAgent);
    const sizeParts = [];
    if (payload.plain) sizeParts.push(`${payload.plain.length} chars`);
    if (payload.html) sizeParts.push(`${payload.html.length}B html`);
    if (payload.image) sizeParts.push(`${payload.image.mime} (${payload.image.name})`);

    return act(
      t,
      `Pasted ${payload.format} (${sizeParts.join(", ")}).`,
      async () => {
        if (el) {
          const p = await point(t, el);
          await mouse(t, p.x, p.y);
          await sleep(80);
        } else if (targetPoint) {
          await mouse(t, targetPoint.pt.x, targetPoint.pt.y);
          await sleep(80);
        }

        if (args.clear === true) {
          await keyPress(t, isMac ? "Meta+a" : "Control+a");
          await sleep(80);
          await keyPress(t, "Delete");
          await sleep(60);
          await keyPress(t, "Backspace");
          await sleep(60);
        }

        const synth = await readMain(t, buildSyntheticPasteJs(payload)).catch(() => null);
        if (synth && synth.handled) {
          channel = "synthetic-paste";
          await sleep(payload.image ? 220 : 120);
          return `Pasted ${payload.format} (${sizeParts.join(", ")}) via ${channel}.`;
        }

        await readMain(t, buildInstallPasteProviderJs(payload)).catch(() => {});
        let providerRes = null;
        try {
          await keyPress(t, isMac ? "Meta+v" : "Control+v");
          await sleep(payload.image ? 240 : 150);
        } finally {
          providerRes = await readMain(t, CLEANUP_PASTE_PROVIDER_JS).catch(() => null);
        }

        if (providerRes && providerRes.consumed) {
          channel = providerRes.channel || "trusted-paste";
          return `Pasted ${payload.format} (${sizeParts.join(", ")}) via ${channel}.`;
        }

        if (payload.html && synth && synth.isContentEditable) {
          const execRes = await readMain(
            t,
            buildExecInsertHtmlJs(payload.html, payload.plain)
          ).catch(() => null);
          if (execRes && execRes.ok) {
            channel = execRes.channel || "execCommand-insertHTML";
            return `Pasted ${payload.format} (${sizeParts.join(", ")}) via ${channel}.`;
          }
        }

        if (payload.plain) {
          await send(t.tabId, "Input.insertText", { text: payload.plain });
          channel = "cdp-insertText";
          return `Pasted ${payload.format} (${sizeParts.join(", ")}) via ${channel}.`;
        }

        throw fault(
          "UNACTIONABLE",
          "Active element did not accept pasted image (focus the document body first or use upload)."
        );
      },
      el
    );
  },

  async browser_press(session, args, perms) {
    need(args, "key");
    const t = await ready(session, args, perms);
    const el = args.ref ? await find(t, args.ref) : null;
    return act(
      t,
      `Pressed ${args.key}.`,
      async () => {
        if (el) {
          await call(
            t,
            el,
            "function(){ if (document.activeElement !== this && !this.contains(document.activeElement)) this.focus(); }"
          );
        }
        await keyPress(t, args.key);
      },
      el
    );
  },

  async browser_select(session, args, perms) {
    need(args, "ref");
    const values = Array.isArray(args.values)
      ? args.values.map(String)
      : args.value !== undefined
      ? [String(args.value)]
      : [];
    if (!values.length) throw fault("BAD_ARGS", "values is required");
    const t = await ready(session, args, perms);
    const el = await find(t, args.ref);
    return act(
      t,
      `Selected ${values.map((v) => JSON.stringify(v)).join(", ")} in ${el.ref}.`,
      async () => {
        const why = await call(
          t,
          el,
          `function(values) {
            const s = this.tagName === "SELECT" ? this : this.querySelector && this.querySelector("select");
            if (!s) return "is not a native select element";
            const opts = [...s.options], picked = [];
            for (const v of values) {
              const l = v.trim().toLowerCase();
              const o = opts.find((o) => o.value === v) || opts.find((o) => o.label.trim().toLowerCase() === l) || opts.find((o) => o.label.toLowerCase().includes(l));
              if (!o) return "has no option " + JSON.stringify(v);
              picked.push(o);
            }
            if (!s.multiple && picked.length > 1) return "takes one value";
            for (const o of opts) o.selected = picked.includes(o);
            s.dispatchEvent(new Event("input", { bubbles: true }));
            s.dispatchEvent(new Event("change", { bubbles: true }));
            return "";
          }`,
          [values]
        );
        if (why) throw fault(/^takes one/.test(why) ? "BAD_ARGS" : "UNACTIONABLE", `${el.ref} ${why}`);
      },
      el
    );
  },

  async browser_scroll(session, args, perms) {
    const t = await ready(session, args, perms);
    const m = await send(t.tabId, "Page.getLayoutMetrics");
    const vw = m.cssVisualViewport || m.layoutViewport;
    let x = vw.clientWidth / 2;
    let y = vw.clientHeight / 2;
    if (args.ref) {
      const el = await find(t, args.ref);
      if (!args.direction) {
        return act(
          t,
          `Scrolled ${el.ref} into view.`,
          async () => {
            if (el.sid) await reveal(t, el.sid);
            await send(t.tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: el.backend }, el.sid);
          },
          el
        );
      }
      const off = await offset(t, el.sid);
      const q = (await send(t.tabId, "DOM.getContentQuads", { backendNodeId: el.backend }, el.sid).catch(() => ({ quads: [] }))).quads[0];
      if (q) {
        x = (q[0] + q[4]) / 2 + off.x;
        y = (q[1] + q[5]) / 2 + off.y;
      }
    }
    const dir = args.direction || "down";
    const amount =
      Number(args.amount) ||
      Math.round((dir === "left" || dir === "right" ? vw.clientWidth : vw.clientHeight) * 0.8);
    const dx = dir === "left" ? -amount : dir === "right" ? amount : 0;
    const dy = dir === "up" ? -amount : dir === "down" ? amount : 0;
    return act(t, `Scrolled ${dir} ${amount}px.`, async () => {
      await human.wheel(t, x + (Math.random() - 0.5) * 40, y + (Math.random() - 0.5) * 40, dx, dy);
      await sleep(200);
      const [sx, sy, h, ih] = await read(
        t,
        "[scrollX, scrollY, document.documentElement.scrollHeight, innerHeight]"
      );
      return `Scrolled ${dir} ${amount}px; scroll position ${Math.round(sy)}/${Math.max(0, h - ih)}px${sx ? `, ${Math.round(sx)}px x` : ""}.`;
    });
  },

  async browser_drag(session, args, perms) {
    const t = await ready(session, args, perms);
    const start = await resolvePoint(
      t,
      { ref: args.from, x: args.fromX, y: args.fromY },
      "drag start"
    );
    let end;
    if (
      (args.to !== undefined && args.to !== null && args.to !== "") ||
      (typeof args.toX === "number" && typeof args.toY === "number")
    ) {
      end = await resolvePoint(
        t,
        { ref: args.to, x: args.toX, y: args.toY },
        "drag end"
      );
    } else if (
      (typeof args.dx === "number" && Number.isFinite(args.dx)) ||
      (typeof args.dy === "number" && Number.isFinite(args.dy))
    ) {
      const q = {
        x: start.pt.x + (typeof args.dx === "number" && Number.isFinite(args.dx) ? args.dx : 0),
        y: start.pt.y + (typeof args.dy === "number" && Number.isFinite(args.dy) ? args.dy : 0),
      };
      end = { el: null, pt: q, desc: `(${Math.round(q.x)}, ${Math.round(q.y)})` };
    } else {
      throw fault("BAD_ARGS", "drag requires to ref, toX/toY, or dx/dy");
    }
    return act(
      t,
      `Dragged ${start.desc} to ${end.desc}.`,
      async () => {
        await human.drag(t, start.pt, end.pt);
      },
      start.el
    );
  },

  async browser_upload(session, args, perms) {
    need(args, "ref");
    const files = Array.isArray(args.paths) ? args.paths.map(String) : [];
    if (!files.length) throw fault("BAD_ARGS", "paths is required");
    const t = await ready(session, args, perms);
    const el = await find(t, args.ref);
    return act(
      t,
      `Uploaded ${files.length} file(s) to ${el.ref}.`,
      async () => {
        const isInput = await call(
          t,
          el,
          'function(){ return this.tagName === "INPUT" && this.type === "file"; }'
        );
        const set = (backendNodeId, sid) =>
          send(t.tabId, "DOM.setFileInputFiles", { files, backendNodeId }, sid).catch((e) => {
            const msg = String(e.message || e);
            if (/not allowed|permission|denied/i.test(msg)) {
              throw fault(
                "UNACTIONABLE",
                "Browser refused local file access; enable \"Allow access to file URLs\" in chrome://extensions if needed."
              );
            }
            throw e;
          });
        if (isInput) {
          await set(el.backend, el.sid);
          return;
        }
        await send(t.tabId, "Page.setInterceptFileChooserDialog", { enabled: true });
        try {
          const opened = new Promise((resolve, reject) => {
            t.chooser = resolve;
            setTimeout(
              () => reject(fault("UNACTIONABLE", `Clicking ${el.ref} did not open a file chooser`)),
              5000
            );
          });
          const p = await point(t, el);
          await mouse(t, p.x, p.y);
          const c = await opened;
          await set(c.backendNodeId);
        } finally {
          t.chooser = null;
          await send(t.tabId, "Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
        }
      },
      el
    );
  },

  async browser_wait(session, args, perms) {
    const t = await ready(session, args, perms);
    const bound = Math.min(Number(args.timeout) || 10, 60) * 1000;
    if (args.seconds) {
      await sleep(Math.min(Number(args.seconds), 60) * 1000);
      return { content: [text([`Waited ${args.seconds}s.`, ...notices(t), "", await page(t)].join("\n"))] };
    }
    if (!args.text && !args.textGone && !args.url) {
      throw fault("BAD_ARGS", "text, textGone, url, or seconds is required");
    }
    const end = Date.now() + bound;
    for (;;) {
      if (t.dialog) return dialogOpen(t);
      const v = await read(t, "[location.href, document.body ? document.body.innerText : '']").catch(
        () => null
      );
      if (v) {
        const [href, body] = v;
        const ok =
          (!args.text || body.includes(args.text)) &&
          (!args.textGone || !body.includes(args.textGone)) &&
          (!args.url || href.includes(args.url));
        if (ok) break;
      }
      if (Date.now() > end) {
        throw fault("WAIT_TIMEOUT", `Timed out waiting after ${bound / 1000}s`);
      }
      await sleep(250);
    }
    await settle(t);
    return { content: [text(["Done waiting.", "", await page(t)].join("\n"))] };
  },

  async browser_screenshot(session, args, perms) {
    const t = await ready(session, args, perms);
    if (t.dialog) return dialogOpen(t);
    if (args.front === true) {
      await chrome.tabs.update(t.tabId, { active: true }).catch(() => {});
    }
    const params = {
      format: args.png ? "png" : "jpeg",
      ...(args.png ? {} : { quality: 80 }),
    };
    if (args.ref) {
      const el = await find(t, args.ref);
      if (el.sid) await reveal(t, el.sid);
      await send(t.tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId: el.backend }, el.sid).catch(() => {});
      const off = await offset(t, el.sid);
      const { model } = await send(t.tabId, "DOM.getBoxModel", { backendNodeId: el.backend }, el.sid);
      const b = model.border;
      const xs = [b[0], b[2], b[4], b[6]].map((v) => v + off.x);
      const ys = [b[1], b[3], b[5], b[7]].map((v) => v + off.y);
      const lm = await send(t.tabId, "Page.getLayoutMetrics");
      const vv = lm.cssVisualViewport;
      params.clip = {
        x: Math.min(...xs) + vv.pageX,
        y: Math.min(...ys) + vv.pageY,
        width: Math.max(1, Math.max(...xs) - Math.min(...xs)),
        height: Math.max(1, Math.max(...ys) - Math.min(...ys)),
        scale: 1,
      };
      params.captureBeyondViewport = true;
    } else if (args.fullPage) {
      const lm = await send(t.tabId, "Page.getLayoutMetrics");
      const c = lm.cssContentSize || lm.contentSize;
      params.clip = { x: 0, y: 0, width: c.width, height: Math.min(c.height, 12000), scale: 1 };
      params.captureBeyondViewport = true;
    }
    const r = await Promise.race([
      send(t.tabId, "Page.captureScreenshot", params),
      sleep(20000).then(() => null),
    ]);
    if (!r) {
      throw fault("SCREENSHOT_FAILED", "Background tab screenshot timed out after 20s");
    }
    return {
      content: [
        { type: "image", data: r.data, mimeType: args.png ? "image/png" : "image/jpeg" },
        text(await head(t)),
      ],
    };
  },

  async browser_evaluate(session, args, perms) {
    need(args, "script");
    const t = await ready(session, args, perms);
    if (t.dialog) return dialogOpen(t);
    const src = String(args.script).trim();
    const fn = /^(async\b\s*)?(function\b|\([^()]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(src);
    let r;
    if (args.ref) {
      const el = await find(t, args.ref);
      const o = await send(
        t.tabId,
        "DOM.resolveNode",
        { backendNodeId: el.backend, objectGroup: "bmcp-eval" },
        el.sid
      );
      r = await send(
        t.tabId,
        "Runtime.callFunctionOn",
        {
          objectId: o.object.objectId,
          returnByValue: true,
          awaitPromise: true,
          functionDeclaration: fn
            ? `function() { return (${src})(this); }`
            : `function() { return (${src}); }`,
        },
        el.sid
      );
    } else {
      r = await send(t.tabId, "Runtime.evaluate", {
        expression: fn ? `(${src})()` : src,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      });
    }
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw fault(
        "SCRIPT_ERROR",
        "Script threw: " + ((d.exception && d.exception.description) || d.text)
      );
    }
    let out =
      r.result.value === undefined
        ? r.result.description || r.result.type
        : JSON.stringify(r.result.value, null, 1);
    if (out && out.length > 20000) {
      out = out.slice(0, 20000) + "\n... (cut at 20000 characters)";
    }
    return { content: [text([out === undefined ? "undefined" : out, ...notices(t)].join("\n"))] };
  },

  async browser_text(session, args, perms) {
    const t = await ready(session, args, perms);
    if (t.dialog) return dialogOpen(t);
    const max = Math.min(Number(args.maxChars) || 40000, 200000);
    let s = String((await read(t, "document.body ? document.body.innerText : ''")) || "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    const canvasData = await readMain(
      t,
      "globalThis.__bmcpReadCanvasText ? globalThis.__bmcpReadCanvasText() : []"
    ).catch(() => []);
    if (Array.isArray(canvasData) && canvasData.length) {
      const blocks = [];
      for (const c of canvasData) {
        if (!c.items || !c.items.length) continue;
        const lines = formatCanvasTextLines(c, { maxLines: 60, includeCoords: false });
        if (lines.length) {
          const title = c.ariaLabel || `canvas#${c.index}`;
          blocks.push(`[Canvas: ${title}]\n${lines.join("\n")}`);
        }
      }
      if (blocks.length) {
        s = (s ? s + "\n\n" : "") + "[Canvas Text]\n" + blocks.join("\n\n");
      }
    }

    if (s.length > max) s = s.slice(0, max) + `\n... (cut at ${max} characters of ${s.length})`;
    return { content: [text(`${await head(t)}\n\n${s || "(empty page)"}`)] };
  },

  async browser_canvas_text(session, args, perms) {
    const t = await ready(session, args, perms);
    if (t.dialog) return dialogOpen(t);
    const mode = String(args.mode || "auto").toLowerCase();
    if (!["auto", "canvas", "diagram", "selection", "all"].includes(mode)) {
      throw fault(
        "BAD_ARGS",
        `Unknown canvas_text mode "${mode}": use auto, canvas, diagram, selection, or all`
      );
    }
    const maxChars = Math.min(Number(args.maxChars) || 20000, 200000);
    const allowRepaint = args.repaint !== false;
    const selectAll = args.selectAll === true;

    const sections = [];
    let canvasData = [];
    let totalCanvasItems = 0;
    let diagramCount = 0;

    if (mode === "auto" || mode === "canvas" || mode === "all") {
      await ensureCanvasTextHook(t);
      const readCanvas = async () => {
        const res = await readMain(
          t,
          "globalThis.__bmcpReadCanvasText ? globalThis.__bmcpReadCanvasText() : []"
        ).catch(() => []);
        return Array.isArray(res) ? res : [];
      };

      canvasData = await readCanvas();
      totalCanvasItems = canvasData.reduce((n, c) => n + (c.items?.length || 0), 0);

      if (canvasData.length > 0 && (args.repaint === true || (totalCanvasItems === 0 && allowRepaint))) {
        await readMain(t, "window.dispatchEvent(new Event('resize')); true").catch(() => {});
        await sleep(250);
        canvasData = await readCanvas();
        totalCanvasItems = canvasData.reduce((n, c) => n + (c.items?.length || 0), 0);

        if (totalCanvasItems === 0) {
          const biggest = [...canvasData].sort(
            (a, b) => (b.rect.w * b.rect.h) - (a.rect.w * a.rect.h)
          )[0];
          if (biggest && biggest.rect) {
            const cx = Math.round(biggest.rect.x + biggest.rect.w / 2);
            const cy = Math.round(biggest.rect.y + biggest.rect.h / 2);
            await send(t.tabId, "Input.dispatchMouseEvent", {
              type: "mouseWheel",
              x: cx,
              y: cy,
              deltaX: 0,
              deltaY: 2,
            }).catch(() => {});
            await send(t.tabId, "Input.dispatchMouseEvent", {
              type: "mouseWheel",
              x: cx,
              y: cy,
              deltaX: 0,
              deltaY: -2,
            }).catch(() => {});
            await sleep(250);
            canvasData = await readCanvas();
            totalCanvasItems = canvasData.reduce((n, c) => n + (c.items?.length || 0), 0);
          }
        }
      }

      if (!canvasData.length) {
        if (mode === "canvas") {
          sections.push("Canvas Hook: No visible <canvas> (>=80x80) found in viewport.");
        }
      } else if (totalCanvasItems === 0) {
        sections.push(
          `Canvas Hook: Found ${canvasData.length} visible <canvas>, but 0 text items captured after repaint (page may render via WebGL/bitmap or need interaction).`
        );
      } else {
        for (const c of canvasData) {
          if (!c.items || !c.items.length) continue;
          const rows = clusterCanvasTextToRows(c.items);
          const grid = detectSpreadsheetGrid(rows);
          const lines = formatCanvasTextLines(c, { maxLines: 80, includeCoords: true });
          const label = c.ariaLabel || `canvas#${c.index}`;
          const kind = grid.isGrid ? `spreadsheet grid (${grid.cols.join(",")})` : "canvas text";
          sections.push(
            `Canvas "${label}" @(${c.rect.x},${c.rect.y},${c.rect.w}x${c.rect.h}) [${kind}, ${c.items.length} text draws]:\n` +
              lines.join("\n")
          );
        }
      }
    }

    if (mode === "diagram" || mode === "auto" || mode === "all") {
      let containers = [];
      try {
        const res = await read(t, SCAN_CONTAINERS_JS).catch(() => []);
        if (Array.isArray(res)) containers = res;
      } finally {
        await read(t, "delete globalThis.__bmcpCanvasScanEls").catch(() => {});
      }

      const diagrams = containers.filter(
        (c) => c.role === "app-canvas" || c.role === "svg-canvas"
      );
      diagramCount = diagrams.length;
      if (diagrams.length) {
        for (const d of diagrams) {
          const nonEdge = (d.shapes || []).filter((s) => s.role !== "svg-edge");
          const labeled = associateLabelsToShapes(nonEdge, d.labels || []);
          const shapes = dedupeShapes(labeled, d.rect);
          const edges = dedupeEdges(d.edges || []);
          const topology = analyzeDiagramTopology(shapes, edges);
          const audit = auditDiagramLayout(shapes, topology.edges, d.rect);
          sections.push(
            formatDiagramReport(
              { ...d, shapes, edges: topology.edges, audit },
              { maxShapes: 80, maxEdges: 60, includePorts: true }
            )
          );
        }
      } else if (mode === "diagram") {
        sections.push("Diagram Audit: No visible SVG diagram / app-canvas container found.");
      }
    }

    if (
      mode === "selection" ||
      mode === "all" ||
      (mode === "auto" && totalCanvasItems === 0 && diagramCount === 0)
    ) {
      await readMain(t, START_COPY_CAPTURE_JS).catch(() => {});
      let captured = { plain: "", html: "", source: "" };
      try {
        if (args.ref) {
          const el = await find(t, args.ref);
          const p = await point(t, el);
          await mouse(t, p.x, p.y, {});
          await sleep(120);
        } else if (selectAll && canvasData.length && canvasData[0].rect) {
          const r = canvasData[0].rect;
          await mouse(t, Math.round(r.x + Math.min(120, r.w / 2)), Math.round(r.y + Math.min(80, r.h / 2)), {});
          await sleep(120);
        }
        if (selectAll) {
          await keyPress(t, "Control+a");
          await sleep(120);
        }
        await keyPress(t, "Control+c");
        await sleep(300);
      } finally {
        const res = await readMain(t, FINISH_COPY_CAPTURE_JS).catch(() => null);
        if (res && typeof res === "object") captured = res;
      }

      if (captured.plain && captured.plain.trim()) {
        const tsvGrid = parseTsvToGrid(captured.plain);
        if (tsvGrid.formattedLines.length) {
          sections.push(
            `Selection Copy (${captured.source || "copy"}, ${tsvGrid.rowCount}x${tsvGrid.colCount}):\n` +
              tsvGrid.formattedLines.join("\n")
          );
        } else {
          sections.push(
            `Selection Copy (${captured.source || "copy"}):\n${captured.plain.trim()}`
          );
        }
      } else if (mode === "selection" || mode === "all") {
        sections.push("Selection Copy: No text captured from copy command.");
      }
    }

    let body = sections.join("\n\n").trim() || "(no canvas text captured)";
    if (body.length > maxChars) {
      body = body.slice(0, maxChars) + `\n... (cut at ${maxChars} characters of ${body.length})`;
    }
    return { content: [text(`${await head(t)}\n\n${body}`)] };
  },

  async browser_console(session, args, perms) {
    const t = await ready(session, args, perms);
    if (await watchConsole(t)) {
      await sleep(250);
      if (!t.logs.some((l) => l.level !== "network")) {
        return {
          content: [
            text(
              "Console capture enabled for this tab. Trigger the action and call console again." +
                (t.logs.length
                  ? "\n\n" +
                    t.logs
                      .map((l) => `[${new Date(l.at).toISOString().slice(11, 19)}] ${l.level}: ${l.text}`)
                      .join("\n")
                  : "")
            ),
          ],
        };
      }
    }
    const levels =
      args.level === "errors"
        ? ["error", "assert"]
        : args.level === "network"
        ? ["network"]
        : null;
    let logs = t.logs.filter((l) => !levels || levels.includes(l.level));
    const n = Math.min(Number(args.limit) || 50, 300);
    logs = logs.slice(-n);
    if (!logs.length) return { content: [text("No console messages recorded yet.")] };
    return {
      content: [
        text(
          logs
            .map((l) => `[${new Date(l.at).toISOString().slice(11, 19)}] ${l.level}: ${l.text}`)
            .join("\n")
        ),
      ],
    };
  },

  async browser_dialog(session, args, perms) {
    const tabId = await tabFor(session, args, perms);
    const t = state(tabId);
    stopped(t);
    await attach(tabId);
    const accept = args.accept !== false;
    if (t.dialog) {
      const d = t.dialog;
      await send(tabId, "Page.handleJavaScriptDialog", {
        accept,
        ...(args.promptText !== undefined ? { promptText: String(args.promptText) } : {}),
      });
      t.dialog = null;
      await settle(t);
      return {
        content: [
          text(`${accept ? "Accepted" : "Dismissed"} ${d.type} dialog ("${d.message}").\n\n` + (await page(t))),
        ],
      };
    }
    t.answer = {
      accept,
      promptText: args.promptText !== undefined ? String(args.promptText) : undefined,
    };
    return {
      content: [
        text(`No dialog is currently open. Next dialog in t${tabId} will be ${accept ? "accepted" : "dismissed"}.`),
      ],
    };
  },

  async browser_network(session, args, perms) {
    const t = await ready(session, args, perms);
    if (typeof args.watch === "boolean") {
      t.networkWatch = args.watch;
    }
    if (args.clear === true) {
      clearNetworkState(t.net);
      return {
        content: [
          text(
            `Cleared captured network buffer for t${t.tabId}. (watch=${t.networkWatch ? "on" : "off"})`
          ),
        ],
      };
    }
    const filtered = filterNetworkEntries(t.net.entries, args);
    const listText = formatNetworkList(filtered, args.limit);
    return {
      content: [text(`${await head(t)} | watch=${t.networkWatch ? "on" : "off"}\n${listText}`)],
    };
  },

  async browser_network_detail(session, args, perms) {
    need(args, "requestId");
    const t = await ready(session, args, perms);
    const entry = t.net.byPublicId.get(String(args.requestId).trim());
    if (!entry) {
      throw fault(
        "BAD_ARGS",
        `Unknown requestId "${args.requestId}" in t${t.tabId}. Call network first to get valid IDs.`
      );
    }
    const detail = formatNetworkDetail(entry, {
      maxBodyChars: args.maxBodyChars,
      includeSensitive: args.includeSensitive === true,
      limit: args.limit,
      filter: args.filter,
    });
    return { content: [text(detail)] };
  },

  async browser_intercept(session, args, perms) {
    const t = await ready(session, args, perms);
    const op = args.op || "list";
    if (op === "list") {
      if (!t.intercept.rules.length) {
        return { content: [text(`No active intercept rules in t${t.tabId}.`)] };
      }
      const lines = t.intercept.rules.map(
        (r) =>
          `${r.id} [${r.stage}/${r.mode}] ${r.method || "*"} ${r.urlPattern}` +
          (r.resourceType ? ` (${r.resourceType})` : "") +
          (r.delayMs ? ` +${r.delayMs}ms` : "")
      );
      return {
        content: [text(`${t.intercept.rules.length} active intercept rule(s) in t${t.tabId}:\n` + lines.join("\n"))],
      };
    }
    if (op === "clear") {
      t.intercept.rules = [];
      await syncFetchDomain(t, send);
      return { content: [text(`Cleared all intercept rules in t${t.tabId}.`)] };
    }
    if (op === "remove") {
      need(args, "ruleId");
      const before = t.intercept.rules.length;
      t.intercept.rules = t.intercept.rules.filter((r) => r.id !== args.ruleId);
      if (t.intercept.rules.length === before) {
        throw fault("BAD_ARGS", `No intercept rule with id "${args.ruleId}" in t${t.tabId}`);
      }
      await syncFetchDomain(t, send);
      return { content: [text(`Removed intercept rule ${args.ruleId} in t${t.tabId}.`)] };
    }
    if (op === "add") {
      if (t.intercept.rules.length >= MAX_INTERCEPT_RULES) {
        throw fault("UNACTIONABLE", `Limit of ${MAX_INTERCEPT_RULES} intercept rules per tab reached`);
      }
      let rule;
      try {
        rule = normalizeInterceptRule(args, t.intercept.seq++);
      } catch (e) {
        throw fault("BAD_ARGS", e.message);
      }
      t.intercept.rules.push(rule);
      await syncFetchDomain(t, send);
      return {
        content: [
          text(
            `Added ${rule.id} [${rule.stage}/${rule.mode}] for ${rule.method || "*"} ${rule.urlPattern} in t${t.tabId}.`
          ),
        ],
      };
    }
    throw fault("BAD_ARGS", `Unknown intercept op "${op}": use add, list, remove, or clear`);
  },
};
