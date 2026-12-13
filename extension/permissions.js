// Authoritative permission manager for Browser MCP.
// All policies live in extension storage and cannot be altered via MCP calls.

export const PERMISSIONS_STORAGE_KEY = "bmcp_permissions_v1";
export const AUDIT_STORAGE_KEY = "bmcp_audit_logs_v1";
export const AUDIT_MAX_ENTRIES = 200;
export const APPROVAL_TIMEOUT_MS = 60_000;

export const CAPABILITY_KEYS = [
  "read",
  "interact",
  "network",
  "networkSensitive",
  "evaluate",
  "intercept",
  "upload",
];

export const DEFAULT_PERMISSIONS = Object.freeze({
  paused: false,
  capabilities: {
    read: "allow",
    interact: "allow",
    network: "allow",
    networkSensitive: "deny",
    evaluate: "deny",
    intercept: "ask",
    upload: "ask",
  },
  domainMode: "blacklist", // "blacklist" | "whitelist"
  blacklist: [
    "*.alipay.com",
    "*.paypal.com",
    "*.stripe.com",
    "*.1password.com",
    "*.bitwarden.com",
  ],
  whitelist: [
    "localhost",
    "127.0.0.1",
    "[::1]",
    "*.localhost",
    "*.local",
  ],
  userTabPolicy: "copy", // "copy" | "deny"
});

const RESTRICTED_SCHEMES = new Set([
  "chrome:",
  "edge:",
  "chrome-extension:",
  "extension:",
  "devtools:",
  "view-source:",
  "file:",
  "javascript:",
  "data:",
]);

export function cloneDefaultPermissions() {
  return {
    paused: DEFAULT_PERMISSIONS.paused,
    capabilities: { ...DEFAULT_PERMISSIONS.capabilities },
    domainMode: DEFAULT_PERMISSIONS.domainMode,
    blacklist: [...DEFAULT_PERMISSIONS.blacklist],
    whitelist: [...DEFAULT_PERMISSIONS.whitelist],
    userTabPolicy: DEFAULT_PERMISSIONS.userTabPolicy,
  };
}

export function normalizePermissions(raw) {
  const base = cloneDefaultPermissions();
  if (!raw || typeof raw !== "object") return base;
  base.paused = Boolean(raw.paused);
  if (raw.capabilities && typeof raw.capabilities === "object") {
    for (const key of CAPABILITY_KEYS) {
      const val = raw.capabilities[key];
      if (val === "allow" || val === "ask" || val === "deny") {
        base.capabilities[key] = val;
      }
    }
  }
  if (raw.domainMode === "blacklist" || raw.domainMode === "whitelist") {
    base.domainMode = raw.domainMode;
  }
  if (Array.isArray(raw.blacklist)) {
    base.blacklist = raw.blacklist
      .map((s) => String(s).trim().toLowerCase())
      .filter(Boolean);
  }
  if (Array.isArray(raw.whitelist)) {
    base.whitelist = raw.whitelist
      .map((s) => String(s).trim().toLowerCase())
      .filter(Boolean);
  }
  if (raw.userTabPolicy === "copy" || raw.userTabPolicy === "deny") {
    base.userTabPolicy = raw.userTabPolicy;
  }
  return base;
}

export function classifyToolCapability(tool, args = {}) {
  switch (tool) {
    case "browser_tabs": {
      const act = args.action || "list";
      if (act === "list" || act === "browsers" || act === "use") return "read";
      return "interact";
    }
    case "browser_snapshot":
    case "browser_screenshot":
    case "browser_text":
    case "browser_canvas_text":
    case "browser_console":
    case "browser_wait":
    case "browser_record":
      return "read";
    case "browser_navigate":
    case "browser_click":
    case "browser_hover":
    case "browser_type":
    case "browser_press":
    case "browser_select":
    case "browser_scroll":
    case "browser_drag":
    case "browser_dialog":
      return "interact";
    case "browser_paste":
      return args.imageBase64 || args.imagePath ? "upload" : "interact";
    case "browser_network":
      return "network";
    case "browser_network_detail":
      return args.includeSensitive === true ? "networkSensitive" : "network";
    case "browser_evaluate":
      return "evaluate";
    case "browser_intercept":
      return "intercept";
    case "browser_upload":
      return "upload";
    default:
      return "interact";
  }
}

export function extractHost(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return { scheme: "", host: "" };
  const trimmed = urlStr.trim();
  if (!trimmed || trimmed === "about:blank") {
    return { scheme: "about:", host: "" };
  }
  try {
    const u = new URL(trimmed);
    return {
      scheme: u.protocol.toLowerCase(),
      host: (u.hostname || "").toLowerCase(),
    };
  } catch {
    // Allow bare host like "example.com" when checking user-supplied navigate URL
    try {
      const u = new URL("https://" + trimmed);
      return {
        scheme: "https:",
        host: (u.hostname || "").toLowerCase(),
      };
    } catch {
      return { scheme: "", host: "" };
    }
  }
}

export function matchDomainPattern(hostname, pattern) {
  const host = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const pat = String(pattern || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || !pat) return false;
  if (pat === "*") return true;
  if (pat.startsWith("*.")) {
    const suffix = pat.slice(2);
    if (!suffix) return false;
    return host === suffix || host.endsWith("." + suffix);
  }
  return host === pat;
}

export function evaluateDomainAccess(urlStr, settings) {
  if (!urlStr || urlStr === "about:blank") {
    return { allowed: true, host: "about:blank" };
  }
  const { scheme, host } = extractHost(urlStr);
  if (RESTRICTED_SCHEMES.has(scheme)) {
    return {
      allowed: false,
      host: scheme,
      reason: `Scheme ${scheme} is blocked by browser security policy`,
    };
  }
  if (urlStr.startsWith("about:") && urlStr !== "about:blank") {
    return {
      allowed: false,
      host: urlStr,
      reason: `Internal URL ${urlStr} is blocked`,
    };
  }
  if (!host) {
    return { allowed: true, host: "" };
  }

  const normalized = normalizePermissions(settings);
  if (normalized.domainMode === "whitelist") {
    const ok = normalized.whitelist.some((p) => matchDomainPattern(host, p));
    if (!ok) {
      return {
        allowed: false,
        host,
        reason: `Domain "${host}" is not in the extension whitelist`,
      };
    }
    return { allowed: true, host };
  }

  const matched = normalized.blacklist.find((p) => matchDomainPattern(host, p));
  if (matched) {
    return {
      allowed: false,
      host,
      reason: `Domain "${host}" matches blocked rule "${matched}"`,
    };
  }
  return { allowed: true, host };
}

export function sessionGrantKey(capability, host) {
  return `${capability}@${host || "*"}`;
}

export function evaluatePermissionPolicy(settings, { tool, args = {}, url = "", sessionGrants = null }) {
  const perms = normalizePermissions(settings);
  if (perms.paused) {
    return {
      decision: "deny",
      capability: "global",
      host: "",
      reason: "AI control is currently paused by the user in the extension popup",
    };
  }

  // Non-targetted tab list/browsers/use do not operate on a single domain.
  const isMetaTabs =
    tool === "browser_tabs" &&
    ["list", "browsers", "use"].includes(args.action || "list");

  const capability = classifyToolCapability(tool, args);

  let host = "";
  if (!isMetaTabs && url) {
    const domainCheck = evaluateDomainAccess(url, perms);
    host = domainCheck.host || "";
    if (!domainCheck.allowed) {
      return {
        decision: "deny",
        capability,
        host,
        reason: domainCheck.reason,
      };
    }
  }

  // Read-only intercept list/clear/remove should not prompt for approval; adding rules does.
  const interceptOp = args.op || "list";
  if (tool === "browser_intercept" && ["list", "clear", "remove"].includes(interceptOp)) {
    const mode = perms.capabilities.intercept;
    return {
      decision: mode === "deny" ? "deny" : "allow",
      capability,
      host,
      reason: mode === "deny" ? "Capability \"intercept\" is denied by extension settings" : "",
    };
  }

  const mode = perms.capabilities[capability] || "deny";
  if (mode === "allow") {
    return { decision: "allow", capability, host, reason: "" };
  }
  if (mode === "deny") {
    return {
      decision: "deny",
      capability,
      host,
      reason: `Capability "${capability}" is disabled in Browser MCP permission settings`,
    };
  }

  // mode === "ask": check per-session grant first
  if (sessionGrants instanceof Set) {
    if (
      sessionGrants.has(sessionGrantKey(capability, host)) ||
      sessionGrants.has(sessionGrantKey(capability, "*"))
    ) {
      return { decision: "allow", capability, host, reason: "granted for session" };
    }
  }

  return {
    decision: "ask",
    capability,
    host,
    reason: `Action requires user approval (${capability} on ${host || "current tab"})`,
  };
}

// ---- Storage & Interactive Approval (Chrome Extension runtime) -----------

export async function loadPermissions() {
  if (typeof chrome === "undefined" || !chrome.storage?.local) {
    return cloneDefaultPermissions();
  }
  try {
    const res = await chrome.storage.local.get(PERMISSIONS_STORAGE_KEY);
    return normalizePermissions(res[PERMISSIONS_STORAGE_KEY]);
  } catch {
    return cloneDefaultPermissions();
  }
}

export async function savePermissions(next) {
  const normalized = normalizePermissions(next);
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    await chrome.storage.local.set({ [PERMISSIONS_STORAGE_KEY]: normalized });
  }
  return normalized;
}

export async function getAuditLogs() {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return [];
  try {
    const res = await chrome.storage.local.get(AUDIT_STORAGE_KEY);
    return Array.isArray(res[AUDIT_STORAGE_KEY]) ? res[AUDIT_STORAGE_KEY] : [];
  } catch {
    return [];
  }
}

export async function clearAuditLogs() {
  if (typeof chrome !== "undefined" && chrome.storage?.local) {
    await chrome.storage.local.set({ [AUDIT_STORAGE_KEY]: [] });
  }
}

export async function appendAuditLog(entry) {
  if (typeof chrome === "undefined" || !chrome.storage?.local) return;
  try {
    const existing = await getAuditLogs();
    const next = [
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        at: Date.now(),
        ...entry,
      },
      ...existing,
    ].slice(0, AUDIT_MAX_ENTRIES);
    await chrome.storage.local.set({ [AUDIT_STORAGE_KEY]: next });
  } catch {}
}

export class ApprovalCoordinator {
  constructor() {
    this.pending = new Map(); // id -> { resolve, timer, windowId, payload }
    this.sessionGrants = new Map(); // session -> Set<string>
  }

  grantsForSession(session) {
    let set = this.sessionGrants.get(session);
    if (!set) {
      set = new Set();
      this.sessionGrants.set(session, set);
    }
    return set;
  }

  clearAllSessionGrants() {
    this.sessionGrants.clear();
  }

  clearSession(session) {
    this.sessionGrants.delete(session);
  }

  hasPending() {
    return this.pending.size > 0;
  }

  firstPendingId() {
    return this.pending.keys().next().value || null;
  }

  async syncSessionStorage() {
    if (typeof chrome === "undefined" || !chrome.storage?.session) return;
    const list = [];
    for (const [id, item] of this.pending) {
      list.push({ id, ...item.payload });
    }
    await chrome.storage.session.set({ pendingApprovals: list }).catch(() => {});
  }

  async requestApproval({ session, tool, capability, host, url, summary, timeoutMs = APPROVAL_TIMEOUT_MS, onBadgeChange }) {
    const id = `apr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const expiresAt = Date.now() + timeoutMs;
    const payload = { session, tool, capability, host, url, summary, expiresAt };

    return new Promise(async (resolve) => {
      const finish = async (decision) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        if (entry.windowId && typeof chrome !== "undefined" && chrome.windows?.remove) {
          chrome.windows.remove(entry.windowId).catch(() => {});
        }
        await this.syncSessionStorage();
        if (onBadgeChange) onBadgeChange(this.pending.size > 0);
        if (decision === "session") {
          this.grantsForSession(session).add(sessionGrantKey(capability, host));
        }
        resolve(decision);
      };

      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      this.pending.set(id, { resolve: finish, timer, windowId: null, payload });
      await this.syncSessionStorage();
      if (onBadgeChange) onBadgeChange(true);

      if (typeof chrome !== "undefined" && chrome.windows?.create) {
        try {
          const win = await chrome.windows.create({
            url: chrome.runtime.getURL(`approval.html?id=${encodeURIComponent(id)}`),
            type: "popup",
            width: 460,
            height: 450,
            focused: true,
          });
          const item = this.pending.get(id);
          if (item && win) {
            item.windowId = win.id;
          }
        } catch {}
      }
    });
  }

  resolveApproval(id, decision) {
    const entry = this.pending.get(id);
    if (!entry) return false;
    entry.resolve(decision === "once" || decision === "session" ? decision : "deny");
    return true;
  }

  onWindowRemoved(windowId) {
    for (const [id, entry] of this.pending) {
      if (entry.windowId === windowId) {
        entry.resolve("deny");
      }
    }
  }
}
