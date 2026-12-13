// HTTP/HTTPS & WebSocket CDP capture buffer and query formatter.

export const MAX_NETWORK_ENTRIES = 300;
export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_WS_FRAMES = 100;
export const MAX_WS_FRAME_CHARS = 16 * 1024;

export const SENSITIVE_HEADER_RE =
  /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token)$/i;

const TEXTUAL_TYPE_RE = /^(XHR|Fetch|Document|Script|Stylesheet|Manifest|Other)$/i;
const TEXTUAL_MIME_RE =
  /(json|text\/|javascript|xml|x-www-form-urlencoded|graphql|svg\+xml)/i;

export function createNetworkState() {
  return {
    seq: 1,
    entries: [], // oldest -> newest, capped at MAX_NETWORK_ENTRIES
    byCdpId: new Map(),
    byPublicId: new Map(),
  };
}

export function clearNetworkState(net) {
  net.entries = [];
  net.byCdpId.clear();
  net.byPublicId.clear();
}

function pushEntry(net, entry) {
  net.entries.push(entry);
  net.byCdpId.set(entry.cdpId, entry);
  net.byPublicId.set(entry.id, entry);
  while (net.entries.length > MAX_NETWORK_ENTRIES) {
    const evicted = net.entries.shift();
    if (evicted) {
      net.byCdpId.delete(evicted.cdpId);
      net.byPublicId.delete(evicted.id);
    }
  }
}

export function mergeHeaders(target, incoming) {
  if (!incoming || typeof incoming !== "object") return target;
  const keyIndex = new Map();
  for (const existingKey of Object.keys(target)) {
    keyIndex.set(existingKey.toLowerCase(), existingKey);
  }
  for (const [rawKey, rawVal] of Object.entries(incoming)) {
    const k = String(rawKey);
    if (!k || k.startsWith(":")) continue;
    const lower = k.toLowerCase();
    const prevKey = keyIndex.get(lower);
    if (prevKey && prevKey !== k) {
      delete target[prevKey];
    }
    target[k] = String(rawVal);
    keyIndex.set(lower, k);
  }
  return target;
}

export function redactHeaders(headers, includeSensitive = false) {
  if (!headers || typeof headers !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!includeSensitive && SENSITIVE_HEADER_RE.test(k)) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = String(v);
    }
  }
  return out;
}

export function onRequestWillBeSent(net, p, sid) {
  if (!p || !p.requestId || !p.request) return;
  // Redirects reuse the same requestId: finalize previous entry if present, create a new id
  let entry = net.byCdpId.get(p.requestId);
  if (entry && p.redirectResponse) {
    entry.status = p.redirectResponse.status;
    entry.statusText = p.redirectResponse.statusText || "";
    mergeHeaders(entry.responseHeaders, p.redirectResponse.headers);
    entry.done = true;
    entry.endAt = Date.now();
    entry = null;
  }
  if (!entry) {
    const id = `r${net.seq++}`;
    entry = {
      kind: "http",
      id,
      cdpId: p.requestId,
      sid: sid || undefined,
      at: Date.now(),
      startWall: p.wallTime ? p.wallTime * 1000 : Date.now(),
      startMono: p.timestamp || 0,
      endMono: 0,
      endAt: 0,
      method: p.request.method || "GET",
      url: p.request.url || "",
      resourceType: p.type || "Other",
      requestHeaders: mergeHeaders({}, p.request.headers),
      requestBody: p.request.postData || "",
      hasPostData: Boolean(p.request.hasPostData),
      status: null,
      statusText: "",
      mimeType: "",
      responseHeaders: {},
      responseBody: null,
      responseBase64: false,
      bodyNote: "",
      encodedBytes: 0,
      failed: false,
      errorText: "",
      done: false,
    };
    pushEntry(net, entry);
  }
}

export function onRequestWillBeSentExtraInfo(net, p) {
  if (!p || !p.requestId) return;
  const entry = net.byCdpId.get(p.requestId);
  if (entry) {
    mergeHeaders(entry.requestHeaders, p.headers);
  }
}

export function onResponseReceived(net, p, sid) {
  if (!p || !p.requestId || !p.response) return;
  const entry = net.byCdpId.get(p.requestId);
  if (!entry) return;
  if (sid && !entry.sid) entry.sid = sid;
  entry.status = p.response.status;
  entry.statusText = p.response.statusText || "";
  entry.mimeType = p.response.mimeType || "";
  if (p.type) entry.resourceType = p.type;
  mergeHeaders(entry.responseHeaders, p.response.headers);
}

export function onResponseReceivedExtraInfo(net, p) {
  if (!p || !p.requestId) return;
  const entry = net.byCdpId.get(p.requestId);
  if (entry) {
    mergeHeaders(entry.responseHeaders, p.headers);
  }
}

export async function onLoadingFinished(net, p, sid, fetchBodyFn) {
  if (!p || !p.requestId) return;
  const entry = net.byCdpId.get(p.requestId);
  if (!entry) return;
  entry.done = true;
  entry.endAt = Date.now();
  entry.endMono = p.timestamp || 0;
  if (typeof p.encodedDataLength === "number") {
    entry.encodedBytes = p.encodedDataLength;
  }

  const shouldCaptureBody =
    fetchBodyFn &&
    (TEXTUAL_TYPE_RE.test(entry.resourceType) ||
      TEXTUAL_MIME_RE.test(entry.mimeType)) &&
    entry.encodedBytes <= MAX_BODY_BYTES * 2;

  if (shouldCaptureBody) {
    try {
      const res = await fetchBodyFn(p.requestId, sid || entry.sid);
      if (res && typeof res.body === "string") {
        if (res.base64Encoded) {
          entry.responseBase64 = true;
          entry.bodyNote = `binary/base64 response (${res.body.length} b64 chars, omitted)`;
        } else {
          entry.responseBody =
            res.body.length > MAX_BODY_BYTES
              ? res.body.slice(0, MAX_BODY_BYTES) + "\n... [truncated at 256 KiB]"
              : res.body;
        }
      }
    } catch {}
  }
}

export function onLoadingFailed(net, p) {
  if (!p || !p.requestId) return;
  const entry = net.byCdpId.get(p.requestId);
  if (!entry) return;
  entry.done = true;
  entry.failed = true;
  entry.endAt = Date.now();
  entry.endMono = p.timestamp || 0;
  entry.errorText = p.errorText || (p.canceled ? "Canceled" : "Failed");
}

// ---- WebSocket capture ---------------------------------------------------

export function onWebSocketCreated(net, p) {
  if (!p || !p.requestId) return;
  const id = `ws${net.seq++}`;
  const entry = {
    kind: "ws",
    id,
    cdpId: p.requestId,
    at: Date.now(),
    endAt: 0,
    method: "WS",
    url: p.url || "",
    resourceType: "WebSocket",
    requestHeaders: {},
    responseHeaders: {},
    status: 101,
    statusText: "Open",
    closed: false,
    frames: [],
    totalFrames: 0,
    done: false,
  };
  pushEntry(net, entry);
}

export function onWebSocketHandshakeRequest(net, p) {
  const entry = p && net.byCdpId.get(p.requestId);
  if (entry && p.request?.headers) {
    mergeHeaders(entry.requestHeaders, p.request.headers);
  }
}

export function onWebSocketHandshakeResponse(net, p) {
  const entry = p && net.byCdpId.get(p.requestId);
  if (entry && p.response) {
    entry.status = p.response.status || 101;
    entry.statusText = p.response.statusText || "Switching Protocols";
    mergeHeaders(entry.responseHeaders, p.response.headers);
  }
}

function appendWsFrame(net, p, direction) {
  const entry = p && net.byCdpId.get(p.requestId);
  if (!entry || entry.kind !== "ws") return;
  const payload = String(p.response?.payloadData ?? "");
  entry.totalFrames += 1;
  entry.frames.push({
    at: Date.now(),
    direction,
    opcode: p.response?.opcode ?? 1,
    payload:
      payload.length > MAX_WS_FRAME_CHARS
        ? payload.slice(0, MAX_WS_FRAME_CHARS) + "... [truncated]"
        : payload,
  });
  while (entry.frames.length > MAX_WS_FRAMES) {
    entry.frames.shift();
  }
}

export function onWebSocketFrameSent(net, p) {
  appendWsFrame(net, p, "sent");
}

export function onWebSocketFrameReceived(net, p) {
  appendWsFrame(net, p, "received");
}

export function onWebSocketClosed(net, p) {
  const entry = p && net.byCdpId.get(p.requestId);
  if (!entry || entry.kind !== "ws") return;
  entry.closed = true;
  entry.done = true;
  entry.endAt = Date.now();
  entry.statusText = "Closed";
}

// ---- Filtering & Formatting ----------------------------------------------

function buildFilterMatcher(filter) {
  if (!filter) return null;
  const s = String(filter).trim();
  if (!s) return null;
  const regexMatch = /^\/(.+)\/([gimsuy]*)$/.exec(s);
  if (regexMatch) {
    try {
      const re = new RegExp(regexMatch[1], regexMatch[2].replace(/[gy]/g, ""));
      return (val) => re.test(val);
    } catch {}
  }
  const lower = s.toLowerCase();
  return (val) => String(val || "").toLowerCase().includes(lower);
}

function statusMatches(entry, statusFilter) {
  if (!statusFilter) return true;
  const f = String(statusFilter).trim().toLowerCase();
  if (!f) return true;
  if (f === "failed" || f === "error") {
    return Boolean(entry.failed || (typeof entry.status === "number" && entry.status >= 400));
  }
  if (/^\dxx$/.test(f)) {
    const prefix = Number(f[0]) * 100;
    return typeof entry.status === "number" && entry.status >= prefix && entry.status < prefix + 100;
  }
  const exact = Number(f);
  if (!Number.isNaN(exact)) return entry.status === exact;
  return true;
}

function typeMatches(entry, typeFilter) {
  if (!typeFilter || typeFilter === "all") return true;
  const t = String(typeFilter).toLowerCase();
  if (t === "api") {
    return entry.kind === "http" && /^(xhr|fetch)$/i.test(entry.resourceType);
  }
  if (t === "ws" || t === "websocket") {
    return entry.kind === "ws";
  }
  return String(entry.resourceType || "").toLowerCase() === t;
}

export function filterNetworkEntries(entries, opts = {}) {
  const matchUrl = buildFilterMatcher(opts.filter);
  const method = opts.method ? String(opts.method).trim().toUpperCase() : "";
  return entries.filter((e) => {
    if (matchUrl && !matchUrl(e.url)) return false;
    if (method && String(e.method || "").toUpperCase() !== method) return false;
    if (!statusMatches(e, opts.status)) return false;
    if (!typeMatches(e, opts.type)) return false;
    return true;
  });
}

function durationText(e) {
  if (e.kind === "ws") {
    return `${e.totalFrames} frames`;
  }
  if (!e.done) return "pending";
  const ms =
    e.endMono && e.startMono && e.endMono >= e.startMono
      ? Math.round((e.endMono - e.startMono) * 1000)
      : Math.max(0, (e.endAt || e.at) - e.at);
  return `${ms}ms`;
}

export function formatNetworkList(entries, limit = 50) {
  const max = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const slice = entries.slice(-max);
  if (!slice.length) return "No matching network requests captured.";
  const lines = slice.map((e) => {
    const time = new Date(e.at).toISOString().slice(11, 19);
    const status = e.failed
      ? `ERR(${e.errorText || "failed"})`
      : e.status !== null && e.status !== undefined
      ? e.kind === "ws"
        ? e.closed
          ? "WS:closed"
          : "WS:open"
        : String(e.status)
      : "pending";
    const size = e.encodedBytes ? ` ${e.encodedBytes}B` : "";
    return `${e.id} [${time}] ${e.resourceType} ${e.method} ${status} ${durationText(e)}${size} ${e.url}`;
  });
  return `${slice.length} request(s) (showing latest of ${entries.length} matched; pass requestId to network_detail for headers/body):\n` + lines.join("\n");
}

export function formatNetworkDetail(entry, opts = {}) {
  if (!entry) return "";
  const includeSensitive = opts.includeSensitive === true;
  const maxBodyChars = Math.min(Math.max(Number(opts.maxBodyChars) || 16000, 200), 100000);

  const reqHeaders = redactHeaders(entry.requestHeaders, includeSensitive);
  const respHeaders = redactHeaders(entry.responseHeaders, includeSensitive);

  if (entry.kind === "ws") {
    const frameMatcher = buildFilterMatcher(opts.filter);
    const frameLimit = Math.min(Math.max(Number(opts.limit) || 50, 1), MAX_WS_FRAMES);
    const filtered = entry.frames
      .filter((f) => !frameMatcher || frameMatcher(f.payload))
      .slice(-frameLimit);

    const frameLines = filtered.map((f) => {
      const ts = new Date(f.at).toISOString().slice(11, 23);
      return `[${ts}] ${f.direction} (op=${f.opcode}): ${f.payload}`;
    });

    return [
      `WebSocket ${entry.id}: ${entry.url}`,
      `Status: ${entry.closed ? "Closed" : "Open"} (${entry.status} ${entry.statusText}), total frames: ${entry.totalFrames}`,
      `Sensitive headers: ${includeSensitive ? "INCLUDED" : "REDACTED"}`,
      "",
      "Request Headers:",
      JSON.stringify(reqHeaders, null, 2),
      "",
      "Handshake Response Headers:",
      JSON.stringify(respHeaders, null, 2),
      "",
      `Frames (${filtered.length} shown):`,
      frameLines.length ? frameLines.join("\n") : "(no matching frames)",
    ].join("\n");
  }

  let reqBody = entry.requestBody || "";
  if (reqBody.length > maxBodyChars) {
    reqBody = reqBody.slice(0, maxBodyChars) + `\n... [truncated at ${maxBodyChars} chars]`;
  }

  let respBody = entry.responseBody;
  if (typeof respBody === "string" && respBody.length > maxBodyChars) {
    respBody = respBody.slice(0, maxBodyChars) + `\n... [truncated at ${maxBodyChars} chars]`;
  }

  return [
    `Request ${entry.id}: ${entry.method} ${entry.url}`,
    `Type: ${entry.resourceType} | Status: ${entry.failed ? `FAILED (${entry.errorText})` : `${entry.status ?? "pending"} ${entry.statusText}`} | Duration: ${durationText(entry)} | Size: ${entry.encodedBytes}B`,
    `Sensitive headers: ${includeSensitive ? "INCLUDED" : "REDACTED"}`,
    "",
    "Request Headers:",
    JSON.stringify(reqHeaders, null, 2),
    "",
    "Request Body:",
    reqBody || (entry.hasPostData ? "(binary or unavailable post data)" : "(empty)"),
    "",
    "Response Headers:",
    JSON.stringify(respHeaders, null, 2),
    "",
    "Response Body:",
    respBody ?? (entry.bodyNote || "(not captured or empty)"),
  ].join("\n");
}
