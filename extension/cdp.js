// Chrome DevTools Protocol wrapper over chrome.debugger (one attachment per tab).

import {
  createNetworkState,
  onLoadingFailed,
  onLoadingFinished,
  onRequestWillBeSent,
  onRequestWillBeSentExtraInfo,
  onResponseReceived,
  onResponseReceivedExtraInfo,
  onWebSocketClosed,
  onWebSocketCreated,
  onWebSocketFrameReceived,
  onWebSocketFrameSent,
  onWebSocketHandshakeRequest,
  onWebSocketHandshakeResponse,
} from "./network.js";
import {
  buildFetchPatterns,
  createInterceptState,
  handleRequestPaused,
} from "./intercept.js";
import { INSTALL_CANVAS_TEXT_HOOK_JS } from "./canvas.js";

const IDLE_MS = 20 * 1000;
const BUSY_MS = 5 * 60 * 1000;
const LOG_KEPT = 300;
const DEV_HOST_RE = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\]|.+\.localhost|.+\.test)$/i;

const tabs = new Map();

export function getTabsMap() {
  return tabs;
}

export function state(tabId) {
  let t = tabs.get(tabId);
  if (!t) {
    t = {
      tabId,
      attached: false,
      attaching: null,
      idle: 0,
      busy: false,
      refs: new Map(),
      keys: new Map(),
      next: 1,
      doc: "",
      logs: [],
      dialog: null,
      answer: null,
      chooser: null,
      inflight: new Map(),
      lastNet: 0,
      loading: false,
      reqs: 0,
      stoppedByUser: false,
      children: new Map(),
      frameOf: new Map(),
      worlds: new Map(),
      sentInput: false,
      console: false,
      mouse: null,
      lastInput: 0,
      lastWheel: 0,
      mainFrame: null,
      docStatus: 0,
      typing: null,
      typingFailed: null,
      typingEnds: 0,
      networkWatch: false,
      recording: false,
      net: createNetworkState(),
      intercept: createInterceptState(),
    };
    tabs.set(tabId, t);
  }
  return t;
}

export function forget(tabId) {
  const t = tabs.get(tabId);
  if (t) clearTimeout(t.idle);
  tabs.delete(tabId);
}

async function devHost(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  try {
    return DEV_HOST_RE.test(new URL(tab && (tab.pendingUrl || tab.url)).hostname);
  } catch {
    return false;
  }
}

function why(m) {
  if (/chrome:\/\/|edge:\/\/|chrome-extension:\/\/|Cannot access|Cannot attach/i.test(m)) {
    return "Browser does not allow attaching to this internal/restricted page. Open a regular web page first.";
  }
  if (/Another debugger is already attached/i.test(m)) {
    return "DevTools or another debugger is already attached to this tab. Close DevTools or use another tab.";
  }
  return m;
}

export async function attach(tabId) {
  const t = state(tabId);
  clearTimeout(t.idle);
  t.idle = setTimeout(() => detach(tabId), BUSY_MS);
  t.busy = true;
  if (t.attached) return t;
  if (!t.attaching) {
    t.attaching = (async () => {
      try {
        await chrome.debugger.attach({ tabId }, "1.3");
      } catch (e) {
        const m = String((e && e.message) || e);
        if (!/already attached/i.test(m)) throw fault("PAGE_BLOCKED", why(m));
      }
      t.attached = true;
      t.stoppedByUser = false;
      t.children.clear();
      t.frameOf.clear();
      t.worlds.clear();
      t.mainFrame = null;
      if (!t.console) t.console = await devHost(tabId);

      await Promise.all([
        send(tabId, "Page.enable"),
        ...(t.console ? [send(tabId, "Runtime.enable")] : []),
        send(tabId, "Network.enable"),
        send(tabId, "Page.addScriptToEvaluateOnNewDocument", {
          source: INSTALL_CANVAS_TEXT_HOOK_JS,
        }).catch(() => {}),
        ...(t.intercept.rules.length
          ? [send(tabId, "Fetch.enable", { patterns: buildFetchPatterns(t.intercept.rules) })]
          : []),
      ]);
      await send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
      await send(tabId, "Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
      await autoAttach(tabId);
    })().finally(() => {
      t.attaching = null;
    });
  }
  await t.attaching;
  return t;
}

export async function watchConsole(t) {
  if (t.console) return false;
  t.console = true;
  await send(t.tabId, "Runtime.enable").catch(() => {});
  for (const sid of t.frameOf.keys()) {
    send(t.tabId, "Runtime.enable", {}, sid).catch(() => {});
  }
  return true;
}

export function hold(tabId) {
  const t = tabs.get(tabId);
  if (!t || !t.attached || t.stoppedByUser || t.attaching) return false;
  clearTimeout(t.idle);
  t.idle = setTimeout(() => detach(tabId), BUSY_MS);
  t.busy = true;
  return true;
}

export function shouldKeepAttached(t) {
  return Boolean(
    t.typing || t.networkWatch || t.recording || (t.intercept && t.intercept.rules.length > 0)
  );
}

export function release(tabId) {
  const t = tabs.get(tabId);
  if (!t || !t.attached || !t.busy) return;
  t.busy = false;
  clearTimeout(t.idle);
  if (shouldKeepAttached(t)) return;
  t.idle = setTimeout(() => detach(tabId), IDLE_MS);
}

export function releaseAll() {
  for (const id of tabs.keys()) release(id);
}

export async function detach(tabId) {
  const t = tabs.get(tabId);
  if (!t || !t.attached) return;
  clearTimeout(t.idle);
  await send(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => {});
  t.attached = false;
  t.busy = false;
  try {
    await chrome.debugger.detach({ tabId });
  } catch {}
}

export async function detachAll() {
  await Promise.all([...tabs.keys()].map((id) => detach(id)));
}

function autoAttach(tabId, sid) {
  return send(
    tabId,
    "Target.setAutoAttach",
    {
      autoAttach: true,
      waitForDebuggerOnStart: false,
      flatten: true,
      filter: [{ type: "iframe", exclude: false }, { exclude: true }],
    },
    sid
  ).catch(() => {});
}

async function child(t, sid) {
  await Promise.all([
    ...(t.console ? [send(t.tabId, "Runtime.enable", {}, sid)] : []),
    send(t.tabId, "Network.enable", {}, sid),
    send(t.tabId, "Page.addScriptToEvaluateOnNewDocument", {
      source: INSTALL_CANVAS_TEXT_HOOK_JS,
    }, sid).catch(() => {}),
    ...(t.intercept.rules.length
      ? [send(t.tabId, "Fetch.enable", { patterns: buildFetchPatterns(t.intercept.rules) }, sid)]
      : []),
  ]).catch(() => {});
  await autoAttach(t.tabId, sid);
}

export function fault(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

export function send(tabId, method, params = {}, sid) {
  return chrome.debugger.sendCommand(
    sid ? { tabId, sessionId: sid } : { tabId },
    method,
    params
  );
}

function log(t, level, text) {
  t.logs.push({ level, text, at: Date.now() });
  if (t.logs.length > LOG_KEPT) t.logs.splice(0, t.logs.length - LOG_KEPT);
}

function arg(a) {
  if (!a) return "";
  if ("value" in a) return typeof a.value === "string" ? a.value : JSON.stringify(a.value);
  return a.description || a.type || "";
}

function exc(d) {
  return (d.exception && d.exception.description) || d.text || "Error";
}

function sameDoc(t, p) {
  return p.frameId && (!t.mainFrame || p.frameId === t.mainFrame);
}

if (typeof chrome !== "undefined" && chrome.debugger) {
  chrome.debugger.onEvent.addListener((src, method, p) => {
  const t = tabs.get(src.tabId);
  if (!t) return;
  const sid = src.sessionId;
  switch (method) {
    case "Target.attachedToTarget":
      if (p.targetInfo && p.targetInfo.type === "iframe") {
        t.children.set(p.targetInfo.targetId, p.sessionId);
        t.frameOf.set(p.sessionId, { frame: p.targetInfo.targetId, parent: sid });
        child(t, p.sessionId);
      }
      break;
    case "Target.detachedFromTarget": {
      const f = t.frameOf.get(p.sessionId);
      if (f) {
        t.children.delete(f.frame);
        t.frameOf.delete(p.sessionId);
        for (const k of [...t.worlds.keys()]) {
          if (k.startsWith(p.sessionId + "|")) t.worlds.delete(k);
        }
      }
      break;
    }
    case "Page.frameStartedLoading":
      if (sameDoc(t, p)) {
        t.loading = true;
        t.docStatus = 0;
        t.mainFrame = p.frameId;
      }
      break;
    case "Page.frameStoppedLoading":
      if (sameDoc(t, p)) t.loading = false;
      break;
    case "Page.frameNavigated":
      if (p.frame && !p.frame.parentId) {
        t.mainFrame = p.frame.id;
        if (!sid) t.worlds.clear();
        t.doc = "";
      }
      break;
    case "Page.javascriptDialogOpening":
      if (t.answer) {
        const a = t.answer;
        t.answer = null;
        send(t.tabId, "Page.handleJavaScriptDialog", {
          accept: a.accept,
          ...(a.promptText !== undefined ? { promptText: a.promptText } : {}),
        }).catch(() => {});
      } else {
        t.dialog = { type: p.type, message: p.message, defaultPrompt: p.defaultPrompt };
      }
      break;
    case "Page.javascriptDialogClosed":
      t.dialog = null;
      break;
    case "Page.fileChooserOpened":
      if (t.chooser) {
        const resolve = t.chooser;
        t.chooser = null;
        resolve(p);
      }
      break;
    case "Network.requestWillBeSent":
      if (p.type === "XHR" || p.type === "Fetch" || p.type === "Document") {
        t.inflight.set(p.requestId, Date.now());
        t.lastNet = Date.now();
        t.reqs++;
      }
      onRequestWillBeSent(t.net, p, sid);
      break;
    case "Network.requestWillBeSentExtraInfo":
      onRequestWillBeSentExtraInfo(t.net, p);
      break;
    case "Network.responseReceived":
      if (p.type === "Document" && !sid) t.docStatus = p.response.status;
      if (p.response.status >= 400) {
        log(t, "network", `${p.response.status} ${p.response.url}`);
      }
      onResponseReceived(t.net, p, sid);
      break;
    case "Network.responseReceivedExtraInfo":
      onResponseReceivedExtraInfo(t.net, p);
      break;
    case "Network.loadingFinished":
      t.inflight.delete(p.requestId);
      t.lastNet = Date.now();
      onLoadingFinished(t.net, p, sid, (reqId, targetSid) =>
        send(t.tabId, "Network.getResponseBody", { requestId: reqId }, targetSid)
      );
      break;
    case "Network.loadingFailed":
      t.inflight.delete(p.requestId);
      t.lastNet = Date.now();
      if (!p.canceled && p.type === "Document") {
        log(t, "network", `failed: ${p.errorText}`);
      }
      onLoadingFailed(t.net, p);
      break;
    case "Network.webSocketCreated":
      onWebSocketCreated(t.net, p);
      break;
    case "Network.webSocketWillSendHandshakeRequest":
      onWebSocketHandshakeRequest(t.net, p);
      break;
    case "Network.webSocketHandshakeResponseReceived":
      onWebSocketHandshakeResponse(t.net, p);
      break;
    case "Network.webSocketFrameSent":
      onWebSocketFrameSent(t.net, p);
      break;
    case "Network.webSocketFrameReceived":
      onWebSocketFrameReceived(t.net, p);
      break;
    case "Network.webSocketClosed":
      onWebSocketClosed(t.net, p);
      break;
    case "Fetch.requestPaused":
      handleRequestPaused(t, p, sid, send, sleep);
      break;
    case "Runtime.consoleAPICalled":
      log(t, p.type, (p.args || []).map(arg).join(" ").slice(0, 1000));
      break;
    case "Runtime.exceptionThrown":
      log(t, "error", exc(p.exceptionDetails).slice(0, 1000));
      break;
  }
});

chrome.debugger.onDetach.addListener((src, reason) => {
  const t = tabs.get(src.tabId);
  if (!t) return;
  clearTimeout(t.idle);
  t.attached = false;
  t.busy = false;
  t.children.clear();
  t.frameOf.clear();
  t.worlds.clear();
  t.inflight.clear();
  if (reason === "canceled_by_user") {
    t.stoppedByUser = true;
    t.networkWatch = false;
    t.recording = false;
    t.intercept.rules = [];
  }
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const WATCH = `(() => {
  if (!window.__bmcpWatch) {
    const w = window.__bmcpWatch = { n: 0, at: 0 };
    new MutationObserver((r) => { w.n += r.length; w.at = Date.now(); })
      .observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  }
  const w = window.__bmcpWatch;
  return [w.n, w.at ? Date.now() - w.at : 1e9];
})()`;

async function mainFrame(t) {
  if (t.mainFrame) return t.mainFrame;
  try {
    t.mainFrame = (await send(t.tabId, "Page.getFrameTree")).frameTree.frame.id;
  } catch {}
  return t.mainFrame;
}

const STALE_WORLD = /Cannot find context|context with specified id|Execution context was destroyed|Inspected target navigated/i;

export async function world(t, frame, sid) {
  if (!frame) frame = sid ? t.frameOf.get(sid)?.frame : await mainFrame(t);
  if (!frame) throw new Error("the page has no frame to read");
  const k = (sid || "") + "|" + frame;
  let ctx = t.worlds.get(k);
  if (!ctx) {
    ctx = (
      await send(
        t.tabId,
        "Page.createIsolatedWorld",
        { frameId: frame, worldName: "browser-mcp" },
        sid
      )
    ).executionContextId;
    t.worlds.set(k, ctx);
  }
  return ctx;
}

async function inWorld(t, where, fn) {
  for (let i = 0; ; i++) {
    let ctx;
    try {
      ctx = await world(t, where.frame, where.sid);
      return await fn(ctx);
    } catch (e) {
      if (i > 0 || !STALE_WORLD.test(String((e && e.message) || e))) throw e;
      if (where.frame) t.worlds.delete((where.sid || "") + "|" + where.frame);
      else for (const [k, v] of t.worlds) if (v === ctx) t.worlds.delete(k);
      if (!where.frame && !where.sid) t.mainFrame = null;
    }
  }
}

export async function read(t, expression, where = {}) {
  return inWorld(t, where, async (contextId) => {
    const r = await send(
      t.tabId,
      "Runtime.evaluate",
      { expression, contextId, returnByValue: true, awaitPromise: true },
      where.sid
    );
    if (r.exceptionDetails) {
      throw new Error(
        (r.exceptionDetails.exception && r.exceptionDetails.exception.description) ||
          r.exceptionDetails.text
      );
  }
    return r.result.value;
  });
}

export async function evaluate(t, expression, objectGroup, where = {}) {
  return inWorld(t, where, async (contextId) =>
    (await send(t.tabId, "Runtime.evaluate", { expression, contextId, objectGroup }, where.sid)).result
  );
}

export async function readMain(t, expression, where = {}) {
  const r = await send(
    t.tabId,
    "Runtime.evaluate",
    { expression, returnByValue: true, awaitPromise: true },
    where.sid
  );
  if (r.exceptionDetails) {
    throw new Error(
      (r.exceptionDetails.exception && r.exceptionDetails.exception.description) ||
        r.exceptionDetails.text
    );
  }
  return r.result ? r.result.value : undefined;
}

export async function ensureCanvasTextHook(t) {
  await readMain(t, INSTALL_CANVAS_TEXT_HOOK_JS).catch(() => {});
  for (const sid of t.frameOf.keys()) {
    await readMain(t, INSTALL_CANVAS_TEXT_HOOK_JS, { sid }).catch(() => {});
  }
}

export async function resolve(t, backendNodeId, where = {}, objectGroup = "bmcp-act") {
  return inWorld(t, where, async (executionContextId) =>
    (await send(t.tabId, "DOM.resolveNode", { backendNodeId, objectGroup, executionContextId }, where.sid)).object
  );
}

export async function watch(t, frame, sid) {
  try {
    const v = await read(t, WATCH, { frame, sid });
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

export async function settle(t, bound = 2500, quiet = 400, frames = []) {
  const end = Date.now() + bound;
  await sleep(60);
  const watched = [{}, ...frames.filter((f) => f && (f.frame || f.sid))];
  while (Date.now() < end) {
    const now = Date.now();
    for (const [id, at] of t.inflight) if (now - at > 10000) t.inflight.delete(id);
    if (!t.loading && t.inflight.size === 0 && now - t.lastNet >= quiet) {
      const reads = await Promise.all(watched.map((f) => watch(t, f.frame, f.sid)));
      if (reads.every((r) => !r || r[1] >= quiet)) return;
    }
    await sleep(80);
  }
}

export function isNavigationReady(readyState, currentHref, targetUrl = "") {
  if (readyState !== "complete" && readyState !== "interactive") {
    return false;
  }
  const target = String(targetUrl || "").trim();
  if (target && target !== "about:blank") {
    const href = String(currentHref || "").trim();
    if (!href || href === "about:blank") {
      return false;
    }
  }
  return true;
}

export async function waitLoad(t, bound = 30000, targetUrl = "") {
  const end = Date.now() + bound;
  await sleep(100);
  while (Date.now() < end) {
    if (!t.loading) {
      try {
        const res = await read(t, "[document.readyState, location.href]");
        if (Array.isArray(res) && isNavigationReady(res[0], res[1], targetUrl)) {
          return true;
        }
      } catch {}
    }
    await sleep(150);
  }
  return false;
}
