// CDP Fetch domain interception (mock, modify_request, modify_response, block).

export const MAX_INTERCEPT_RULES = 50;
const ALLOWED_MODES = new Set(["mock", "modify_request", "modify_response", "block"]);
const ALLOWED_ERROR_REASONS = new Set([
  "Failed",
  "Aborted",
  "TimedOut",
  "AccessDenied",
  "ConnectionClosed",
  "ConnectionReset",
  "ConnectionRefused",
  "ConnectionAborted",
  "ConnectionFailed",
  "NameNotResolved",
  "InternetDisconnected",
  "BlockedByClient",
]);

export function createInterceptState() {
  return {
    seq: 1,
    rules: [],
  };
}

export function wildcardToRegExp(pattern) {
  const escaped = String(pattern || "*")
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

export function normalizeInterceptRule(input, seqId) {
  if (!input || typeof input !== "object") {
    throw new Error("intercept rule must be an object");
  }
  const urlPattern = String(input.urlPattern || "").trim();
  if (!urlPattern) {
    throw new Error("urlPattern is required when adding an intercept rule");
  }
  const mode = String(input.mode || "mock").trim();
  if (!ALLOWED_MODES.has(mode)) {
    throw new Error(`mode must be one of: ${[...ALLOWED_MODES].join(", ")}`);
  }
  const defaultStage = mode === "modify_response" ? "response" : "request";
  const stage = input.stage ? String(input.stage).trim().toLowerCase() : defaultStage;
  if (stage !== "request" && stage !== "response") {
    throw new Error("stage must be \"request\" or \"response\"");
  }
  const delayMs = Math.min(Math.max(Number(input.delayMs) || 0, 0), 30_000);
  const responseStatus =
    input.responseStatus !== undefined && input.responseStatus !== null
      ? Number(input.responseStatus)
      : mode === "mock"
      ? 200
      : null;
  const headers = {};
  if (input.headers && typeof input.headers === "object") {
    for (const [k, v] of Object.entries(input.headers)) {
      headers[String(k)] = String(v);
    }
  }
  const errorReason = ALLOWED_ERROR_REASONS.has(input.errorReason)
    ? input.errorReason
    : "Failed";

  return {
    id: `rule-${seqId}`,
    urlPattern,
    regex: wildcardToRegExp(urlPattern),
    method: input.method ? String(input.method).trim().toUpperCase() : "",
    resourceType: input.resourceType ? String(input.resourceType).trim() : "",
    stage,
    mode,
    responseStatus,
    headers,
    body: input.body !== undefined ? String(input.body) : "",
    redirectUrl: input.redirectUrl ? String(input.redirectUrl) : "",
    errorReason,
    delayMs,
  };
}

export function matchInterceptRule(rule, { url, method, resourceType, stage }) {
  if (rule.stage !== stage) return false;
  if (rule.method && String(method || "").toUpperCase() !== rule.method) return false;
  if (
    rule.resourceType &&
    String(resourceType || "").toLowerCase() !== rule.resourceType.toLowerCase()
  ) {
    return false;
  }
  return rule.regex.test(String(url || ""));
}

export function buildFetchPatterns(rules) {
  return rules.map((r) => ({
    urlPattern: r.urlPattern,
    ...(r.resourceType ? { resourceType: r.resourceType } : {}),
    requestStage: r.stage === "response" ? "Response" : "Request",
  }));
}

function toBase64Utf8(text) {
  const bytes = new TextEncoder().encode(String(text ?? ""));
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

function mergeHeaderArray(existingHeaders, overrides) {
  const map = new Map();
  if (Array.isArray(existingHeaders)) {
    for (const h of existingHeaders) {
      if (h && h.name) map.set(h.name.toLowerCase(), { name: h.name, value: String(h.value ?? "") });
    }
  } else if (existingHeaders && typeof existingHeaders === "object") {
    for (const [k, v] of Object.entries(existingHeaders)) {
      map.set(k.toLowerCase(), { name: k, value: String(v ?? "") });
    }
  }
  if (overrides && typeof overrides === "object") {
    for (const [k, v] of Object.entries(overrides)) {
      map.set(k.toLowerCase(), { name: k, value: String(v ?? "") });
    }
  }
  return [...map.values()];
}

export async function syncFetchDomain(t, sendFn) {
  const rules = t.intercept?.rules || [];
  const targets = [undefined, ...t.frameOf.keys()];
  if (!rules.length) {
    await Promise.all(
      targets.map((sid) => sendFn(t.tabId, "Fetch.disable", {}, sid).catch(() => {}))
    );
    return;
  }
  const patterns = buildFetchPatterns(rules);
  await Promise.all(
    targets.map((sid) => sendFn(t.tabId, "Fetch.enable", { patterns }, sid).catch(() => {}))
  );
}

export async function handleRequestPaused(t, p, sid, sendFn, sleepFn = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const requestId = p.requestId;
  const stage =
    p.responseStatusCode !== undefined || p.responseErrorReason !== undefined
      ? "response"
      : "request";

  const rules = t.intercept?.rules || [];
  const rule = rules.find((r) =>
    matchInterceptRule(r, {
      url: p.request?.url,
      method: p.request?.method,
      resourceType: p.resourceType,
      stage,
    })
  );

  try {
    if (!rule) {
      await sendFn(t.tabId, "Fetch.continueRequest", { requestId }, sid);
      return;
    }

    if (rule.delayMs > 0) {
      await sleepFn(rule.delayMs);
    }

    if (rule.mode === "block") {
      await sendFn(
        t.tabId,
        "Fetch.failRequest",
        { requestId, errorReason: rule.errorReason },
        sid
      );
      return;
    }

    if (rule.mode === "mock") {
      const responseHeaders = mergeHeaderArray(
        [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
        rule.headers
      );
      await sendFn(
        t.tabId,
        "Fetch.fulfillRequest",
        {
          requestId,
          responseCode: rule.responseStatus,
          responseHeaders,
          body: toBase64Utf8(rule.body),
        },
        sid
      );
      return;
    }

    if (rule.mode === "modify_request") {
      const params = { requestId };
      if (rule.redirectUrl) params.url = rule.redirectUrl;
      if (Object.keys(rule.headers).length) {
        params.headers = mergeHeaderArray(p.request?.headers, rule.headers);
      }
      if (rule.body) {
        params.postData = toBase64Utf8(rule.body);
      }
      await sendFn(t.tabId, "Fetch.continueRequest", params, sid);
      return;
    }

    if (rule.mode === "modify_response") {
      let bodyB64 = "";
      if (rule.body) {
        bodyB64 = toBase64Utf8(rule.body);
      } else {
        const fetched = await sendFn(
          t.tabId,
          "Fetch.getResponseBody",
          { requestId },
          sid
        ).catch(() => null);
        if (fetched && typeof fetched.body === "string") {
          bodyB64 = fetched.base64Encoded ? fetched.body : toBase64Utf8(fetched.body);
        }
      }
      const responseHeaders = mergeHeaderArray(p.responseHeaders, rule.headers);
      await sendFn(
        t.tabId,
        "Fetch.fulfillRequest",
        {
          requestId,
          responseCode: rule.responseStatus ?? p.responseStatusCode ?? 200,
          responseHeaders,
          body: bodyB64,
        },
        sid
      );
      return;
    }

    await sendFn(t.tabId, "Fetch.continueRequest", { requestId }, sid);
  } catch {
    // Strict fail-open guarantee so an unexpected error never freezes a browser request.
    await sendFn(t.tabId, "Fetch.continueRequest", { requestId }, sid).catch(() => {});
  }
}

export async function clearAllIntercepts(tabsMap, sendFn) {
  for (const t of tabsMap.values()) {
    if (t.intercept) {
      t.intercept.rules = [];
    }
    if (t.attached) {
      await syncFetchDomain(t, sendFn).catch(() => {});
    }
  }
}
