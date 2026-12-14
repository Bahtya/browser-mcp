import assert from "node:assert/strict";
import test from "node:test";

import {
  ApprovalCoordinator,
  cloneDefaultPermissions,
  evaluateDomainAccess,
  evaluatePermissionPolicy,
  matchDomainPattern,
  sessionGrantKey,
} from "../permissions.js";
import {
  MAX_NETWORK_ENTRIES,
  MAX_WS_FRAMES,
  clearNetworkState,
  createNetworkState,
  filterNetworkEntries,
  formatNetworkDetail,
  formatNetworkList,
  mergeHeaders,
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
  redactHeaders,
} from "../network.js";
import {
  createInterceptState,
  handleRequestPaused,
  matchInterceptRule,
  normalizeInterceptRule,
} from "../intercept.js";
import { isNavigationReady } from "../cdp.js";
import {
  FINISH_COPY_CAPTURE_JS,
  INSTALL_CANVAS_TEXT_HOOK_JS,
  SCAN_CONTAINERS_JS,
  START_COPY_CAPTURE_JS,
  analyzeDiagramTopology,
  associateLabelsToShapes,
  auditDiagramLayout,
  clusterCanvasTextToRows,
  colLettersToIndex,
  computeShapePorts,
  dedupeEdges,
  dedupeShapes,
  detectSpreadsheetGrid,
  formatCanvasTextLines,
  formatContainerLines,
  formatDiagramReport,
  indexToColLetters,
  parseTsvToGrid,
} from "../canvas.js";
import {
  CLEANUP_PASTE_PROVIDER_JS,
  READ_EDITOR_STATE_JS,
  SCAN_UI_HINTS_JS,
  buildExecInsertHtmlJs,
  buildInstallPasteProviderJs,
  buildSyntheticPasteJs,
  detectPasteFormat,
  extractUiHintFromAttrs,
  formatEditorStateLine,
  markdownToHtml,
  resolvePastePayload,
  sanitizeHtmlForPaste,
  stripMarkdownToPlain,
} from "../editor.js";
import {
  findReusableMcpTab,
  isMcpGroupTitle,
  normalizeUrlForReuse,
  pickGroupForSession,
  pruneRemovedGroup,
  pruneRemovedTab,
  pruneSessionMaps,
  removeSessionFromMaps,
} from "../sessions.js";
import {
  candidateStatusEndpoints,
  chooseDiscoveredNode,
  parseGatewaySetting,
} from "../discovery.js";

test("permissions: master pause blocks everything", () => {
  const perms = cloneDefaultPermissions();
  perms.paused = true;
  const res = evaluatePermissionPolicy(perms, {
    tool: "browser_snapshot",
    args: {},
    url: "https://example.com",
  });
  assert.equal(res.decision, "deny");
  assert.equal(res.capability, "global");
});

test("permissions: capability matrix and networkSensitive defaults", () => {
  const perms = cloneDefaultPermissions();
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_network",
      args: {},
      url: "https://example.com",
    }).decision,
    "allow"
  );
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_network_detail",
      args: { requestId: "r1", includeSensitive: false },
      url: "https://example.com",
    }).decision,
    "allow"
  );
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_network_detail",
      args: { requestId: "r1", includeSensitive: true },
      url: "https://example.com",
    }).decision,
    "deny"
  );
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_evaluate",
      args: { script: "1+1" },
      url: "https://example.com",
    }).decision,
    "deny"
  );
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_intercept",
      args: { op: "add", urlPattern: "*://example.com/*" },
      url: "https://example.com",
    }).decision,
    "ask"
  );
});

test("permissions: session grants allow ask-mode action on same host", () => {
  const perms = cloneDefaultPermissions();
  perms.capabilities.evaluate = "ask";
  const grants = new Set([sessionGrantKey("evaluate", "example.com")]);
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_evaluate",
      args: { script: "1+1" },
      url: "https://example.com/app",
      sessionGrants: grants,
    }).decision,
    "allow"
  );
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_evaluate",
      args: { script: "1+1" },
      url: "https://other.com",
      sessionGrants: grants,
    }).decision,
    "ask"
  );
});

test("permissions: domain blacklist, whitelist, and restricted schemes", () => {
  const perms = cloneDefaultPermissions();
  assert.equal(matchDomainPattern("pay.alipay.com", "*.alipay.com"), true);
  assert.equal(evaluateDomainAccess("https://pay.alipay.com/checkout", perms).allowed, false);
  assert.equal(evaluateDomainAccess("chrome://settings", perms).allowed, false);
  assert.equal(evaluateDomainAccess("file:///C:/secret.txt", perms).allowed, false);
  assert.equal(evaluateDomainAccess("about:blank", perms).allowed, true);
  assert.equal(evaluateDomainAccess("https://example.com", perms).allowed, true);

  perms.domainMode = "whitelist";
  assert.equal(evaluateDomainAccess("http://localhost:3000/api", perms).allowed, true);
  assert.equal(evaluateDomainAccess("https://api.example.com", perms).allowed, false);
});

test("network: captures HTTP requests, redacts sensitive headers, filters, and captures WS frames", async () => {
  const net = createNetworkState();

  onRequestWillBeSent(net, {
    requestId: "cdp-1",
    timestamp: 10.0,
    type: "Fetch",
    request: {
      method: "POST",
      url: "https://api.example.com/v1/orders",
      headers: { "Content-Type": "application/json" },
      postData: '{"item":"mcp"}',
      hasPostData: true,
    },
  });
  onRequestWillBeSentExtraInfo(net, {
    requestId: "cdp-1",
    headers: { Authorization: "Bearer secret-jwt", Cookie: "sid=abc" },
  });
  onResponseReceived(net, {
    requestId: "cdp-1",
    type: "Fetch",
    response: {
      status: 201,
      statusText: "Created",
      mimeType: "application/json",
      headers: { "Content-Type": "application/json" },
    },
  });
  onResponseReceivedExtraInfo(net, {
    requestId: "cdp-1",
    headers: { "Set-Cookie": "sid=xyz; HttpOnly" },
  });
  await onLoadingFinished(
    net,
    { requestId: "cdp-1", timestamp: 10.125, encodedDataLength: 42 },
    undefined,
    async () => ({ body: '{"ok":true}', base64Encoded: false })
  );

  onRequestWillBeSent(net, {
    requestId: "cdp-2",
    timestamp: 11.0,
    type: "Document",
    request: { method: "GET", url: "https://example.com/fail", headers: {} },
  });
  onLoadingFailed(net, {
    requestId: "cdp-2",
    timestamp: 11.2,
    errorText: "net::ERR_CONNECTION_REFUSED",
  });

  onWebSocketCreated(net, { requestId: "cdp-ws-1", url: "wss://stream.example.com/ws" });
  onWebSocketFrameSent(net, { requestId: "cdp-ws-1", response: { opcode: 1, payloadData: '{"sub":"trades"}' } });
  onWebSocketFrameReceived(net, { requestId: "cdp-ws-1", response: { opcode: 1, payloadData: '{"price":42}' } });
  onWebSocketClosed(net, { requestId: "cdp-ws-1" });

  const apiList = filterNetworkEntries(net.entries, { type: "api" });
  assert.equal(apiList.length, 1);
  assert.equal(apiList[0].id, "r1");

  const failedList = filterNetworkEntries(net.entries, { status: "failed" });
  assert.equal(failedList.length, 1);
  assert.equal(failedList[0].id, "r2");

  const listText = formatNetworkList(net.entries);
  assert.match(listText, /r1 .* Fetch POST 201 125ms 42B/);
  assert.match(listText, /ws3 .* WebSocket WS WS:closed 2 frames/);

  const redacted = formatNetworkDetail(net.byPublicId.get("r1"), { includeSensitive: false });
  assert.match(redacted, /"Authorization": "\[REDACTED\]"/);
  assert.match(redacted, /"Set-Cookie": "\[REDACTED\]"/);
  assert.doesNotMatch(redacted, /secret-jwt/);
  assert.match(redacted, /\{"ok":true\}/);

  const raw = formatNetworkDetail(net.byPublicId.get("r1"), { includeSensitive: true });
  assert.match(raw, /secret-jwt/);

  const wsDetail = formatNetworkDetail(net.byPublicId.get("ws3"), { filter: "price" });
  assert.match(wsDetail, /received \(op=1\): \{"price":42\}/);
  assert.doesNotMatch(wsDetail, /trades/);

  assert.equal(redactHeaders({ "X-Api-Key": "k" }, false)["X-Api-Key"], "[REDACTED]");
  clearNetworkState(net);
  assert.equal(net.entries.length, 0);
});

test("intercept: matches rules, handles mock/block/modify, and fails open on error", async () => {
  const st = createInterceptState();
  const mockRule = normalizeInterceptRule(
    {
      urlPattern: "*://api.example.com/v1/*",
      method: "GET",
      mode: "mock",
      responseStatus: 202,
      headers: { "X-Mock": "yes" },
      body: '{"mocked":true}',
    },
    st.seq++
  );
  const blockRule = normalizeInterceptRule(
    {
      urlPattern: "*://ads.example.com/*",
      mode: "block",
      errorReason: "AccessDenied",
    },
    st.seq++
  );
  st.rules.push(mockRule, blockRule);

  assert.equal(
    matchInterceptRule(mockRule, {
      url: "https://api.example.com/v1/users",
      method: "GET",
      resourceType: "Fetch",
      stage: "request",
    }),
    true
  );

  const calls = [];
  const fakeSend = async (_tabId, method, params) => {
    calls.push({ method, params });
    return {};
  };

  await handleRequestPaused(
    { tabId: 7, intercept: st },
    { requestId: "req-1", request: { url: "https://api.example.com/v1/users", method: "GET" } },
    undefined,
    fakeSend
  );
  assert.equal(calls[0].method, "Fetch.fulfillRequest");
  assert.equal(calls[0].params.responseCode, 202);
  assert.equal(
    Buffer.from(calls[0].params.body, "base64").toString("utf8"),
    '{"mocked":true}'
  );

  calls.length = 0;
  await handleRequestPaused(
    { tabId: 7, intercept: st },
    { requestId: "req-2", request: { url: "https://ads.example.com/pixel.js", method: "GET" } },
    undefined,
    fakeSend
  );
  assert.equal(calls[0].method, "Fetch.failRequest");
  assert.equal(calls[0].params.errorReason, "AccessDenied");

  // Fail-open when handler throws mid-flight
  const throwOnFulfill = async (_tabId, method, params) => {
    calls.push({ method, params });
    if (method === "Fetch.fulfillRequest") throw new Error("boom");
    return {};
  };
  calls.length = 0;
  await handleRequestPaused(
    { tabId: 7, intercept: st },
    { requestId: "req-3", request: { url: "https://api.example.com/v1/users", method: "GET" } },
    undefined,
    throwOnFulfill
  );
  assert.equal(calls.at(-1).method, "Fetch.continueRequest");
  assert.equal(calls.at(-1).params.requestId, "req-3");
});

test("permissions: browser_intercept default op=list allows without prompt while op=add asks", () => {
  const perms = cloneDefaultPermissions();
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_intercept",
      args: {},
      url: "https://example.com",
    }).decision,
    "allow"
  );
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_intercept",
      args: { op: "add", urlPattern: "*://example.com/*" },
      url: "https://example.com",
    }).decision,
    "ask"
  );
  perms.capabilities.intercept = "deny";
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_intercept",
      args: {},
      url: "https://example.com",
    }).decision,
    "deny"
  );
});

test("permissions: domain access edge cases (IPv6, bare host, edge://, about:srcdoc, javascript:)", () => {
  const perms = cloneDefaultPermissions();
  perms.domainMode = "whitelist";
  assert.equal(evaluateDomainAccess("http://[::1]:8080/health", perms).allowed, true);
  assert.equal(evaluateDomainAccess("example.com", perms).allowed, false);
  assert.equal(evaluateDomainAccess("edge://extensions", perms).allowed, false);
  assert.equal(evaluateDomainAccess("about:srcdoc", perms).allowed, false);
  assert.equal(evaluateDomainAccess("javascript:alert(1)", perms).allowed, false);
});

test("permissions: ApprovalCoordinator once, session grant, window close deny, and timeout", async () => {
  const coord = new ApprovalCoordinator();

  // once does not persist
  const pOnce = coord.requestApproval({
    session: "s1",
    tool: "browser_evaluate",
    capability: "evaluate",
    host: "example.com",
    url: "https://example.com",
    summary: "{}",
    timeoutMs: 2000,
  });
  const idOnce = coord.firstPendingId();
  assert.ok(idOnce);
  coord.resolveApproval(idOnce, "once");
  assert.equal(await pOnce, "once");
  assert.equal(coord.grantsForSession("s1").size, 0);

  // session grant persists
  const pSess = coord.requestApproval({
    session: "s1",
    tool: "browser_evaluate",
    capability: "evaluate",
    host: "example.com",
    url: "https://example.com",
    summary: "{}",
    timeoutMs: 2000,
  });
  const idSess = coord.firstPendingId();
  coord.resolveApproval(idSess, "session");
  assert.equal(await pSess, "session");
  assert.equal(
    coord.grantsForSession("s1").has(sessionGrantKey("evaluate", "example.com")),
    true
  );

  // window removal auto-denies
  const pWin = coord.requestApproval({
    session: "s2",
    tool: "browser_upload",
    capability: "upload",
    host: "example.com",
    url: "https://example.com",
    summary: "{}",
    timeoutMs: 2000,
  });
  const winId = coord.firstPendingId();
  coord.pending.get(winId).windowId = 999;
  coord.onWindowRemoved(999);
  assert.equal(await pWin, "deny");

  // short timeout resolves "timeout"
  const pTimeout = coord.requestApproval({
    session: "s3",
    tool: "browser_evaluate",
    capability: "evaluate",
    host: "example.com",
    url: "https://example.com",
    summary: "{}",
    timeoutMs: 40,
  });
  assert.equal(await pTimeout, "timeout");
});

test("network: deduplicates headers case-insensitively, skips pseudo-headers, handles redirects and ring caps", () => {
  const merged = mergeHeaders(
    { Accept: "text/html", "X-Custom": "1" },
    { ":method": "GET", ":path": "/", accept: "application/json", "x-custom": "2" }
  );
  assert.deepEqual(merged, { accept: "application/json", "x-custom": "2" });

  const net = createNetworkState();
  // Redirect chain
  onRequestWillBeSent(net, {
    requestId: "redir-1",
    timestamp: 1.0,
    type: "Document",
    request: { method: "GET", url: "https://short.test/go", headers: {} },
  });
  onRequestWillBeSent(net, {
    requestId: "redir-1",
    timestamp: 1.1,
    type: "Document",
    redirectResponse: { status: 302, statusText: "Found", headers: { Location: "https://target.test/" } },
    request: { method: "GET", url: "https://target.test/", headers: {} },
  });
  onResponseReceived(net, {
    requestId: "redir-1",
    type: "Document",
    response: { status: 200, statusText: "OK", mimeType: "text/html", headers: {} },
  });
  assert.equal(net.entries.length, 2);
  assert.equal(net.entries[0].status, 302);
  assert.equal(net.entries[1].status, 200);

  // Status class & regex URL filtering
  onRequestWillBeSent(net, {
    requestId: "api-404",
    timestamp: 2.0,
    type: "Fetch",
    request: { method: "GET", url: "https://api.test/v2/items", headers: {} },
  });
  onResponseReceived(net, {
    requestId: "api-404",
    type: "Fetch",
    response: { status: 404, statusText: "Not Found", mimeType: "application/json", headers: {} },
  });
  assert.equal(
    filterNetworkEntries(net.entries, { status: "4xx", filter: "/\\/v\\d+\\//i" }).length,
    1
  );

  // WS frame ring cap + long payload truncation
  onWebSocketCreated(net, { requestId: "ws-cap", url: "wss://ws.test/live" });
  for (let i = 0; i < MAX_WS_FRAMES + 10; i++) {
    onWebSocketFrameReceived(net, {
      requestId: "ws-cap",
      response: { opcode: 1, payloadData: i === MAX_WS_FRAMES + 9 ? "x".repeat(20_000) : `msg-${i}` },
    });
  }
  const wsEntry = net.byCdpId.get("ws-cap");
  assert.equal(wsEntry.totalFrames, MAX_WS_FRAMES + 10);
  assert.equal(wsEntry.frames.length, MAX_WS_FRAMES);
  assert.match(wsEntry.frames.at(-1).payload, /\[truncated\]$/);

  // Entry ring cap (MAX_NETWORK_ENTRIES)
  for (let i = 0; i < MAX_NETWORK_ENTRIES + 15; i++) {
    onRequestWillBeSent(net, {
      requestId: `bulk-${i}`,
      timestamp: 3.0 + i,
      type: "XHR",
      request: { method: "GET", url: `https://bulk.test/${i}`, headers: {} },
    });
  }
  assert.equal(net.entries.length, MAX_NETWORK_ENTRIES);
});

test("intercept: modify_request, modify_response preserves status, delayMs, and stage mismatch", async () => {
  const st = createInterceptState();
  const reqRule = normalizeInterceptRule(
    {
      urlPattern: "*://api.example.com/proxy*",
      mode: "modify_request",
      redirectUrl: "https://api.example.com/v2/proxy",
      headers: { "X-Injected": "yes" },
      body: '{"replayed":1}',
      delayMs: 25,
    },
    st.seq++
  );
  const respRule = normalizeInterceptRule(
    {
      urlPattern: "*://api.example.com/items*",
      mode: "modify_response",
      headers: { "X-Patched": "1" },
    },
    st.seq++
  );
  st.rules.push(reqRule, respRule);

  const slept = [];
  const calls = [];
  const sendFn = async (_tabId, method, params) => {
    calls.push({ method, params });
    if (method === "Fetch.getResponseBody") {
      return { body: '{"orig":true}', base64Encoded: false };
    }
    return {};
  };

  // modify_request at request stage
  await handleRequestPaused(
    { tabId: 9, intercept: st },
    {
      requestId: "p1",
      request: { url: "https://api.example.com/proxy?a=1", method: "POST", headers: { Accept: "*/*" } },
    },
    undefined,
    sendFn,
    async (ms) => slept.push(ms)
  );
  assert.deepEqual(slept, [25]);
  assert.equal(calls[0].method, "Fetch.continueRequest");
  assert.equal(calls[0].params.url, "https://api.example.com/v2/proxy");
  assert.equal(
    Buffer.from(calls[0].params.postData, "base64").toString("utf8"),
    '{"replayed":1}'
  );

  // stage mismatch: respRule is response stage, so request stage passes through
  calls.length = 0;
  await handleRequestPaused(
    { tabId: 9, intercept: st },
    {
      requestId: "p2",
      request: { url: "https://api.example.com/items", method: "GET" },
    },
    undefined,
    sendFn
  );
  assert.equal(calls[0].method, "Fetch.continueRequest");
  assert.equal(calls[0].params.url, undefined);

  // modify_response preserves original 404 status and fetches original body when body omitted
  calls.length = 0;
  await handleRequestPaused(
    { tabId: 9, intercept: st },
    {
      requestId: "p3",
      request: { url: "https://api.example.com/items", method: "GET" },
      responseStatusCode: 404,
      responseHeaders: [{ name: "Content-Type", value: "application/json" }],
    },
    undefined,
    sendFn
  );
  assert.equal(calls[0].method, "Fetch.getResponseBody");
  assert.equal(calls[1].method, "Fetch.fulfillRequest");
  assert.equal(calls[1].params.responseCode, 404);
  assert.equal(
    Buffer.from(calls[1].params.body, "base64").toString("utf8"),
    '{"orig":true}'
  );
});

test("cdp: isNavigationReady blocks premature exit on about:blank when targetUrl is set", () => {
  assert.equal(isNavigationReady("loading", "https://github.com", "https://github.com"), false);
  assert.equal(isNavigationReady("complete", "about:blank", "https://github.com"), false);
  assert.equal(isNavigationReady("complete", "", "https://github.com"), false);
  assert.equal(isNavigationReady("interactive", "https://github.com/", "https://github.com"), true);
  assert.equal(isNavigationReady("complete", "about:blank", "about:blank"), true);
  assert.equal(isNavigationReady("complete", "about:blank", ""), true);
});

test("canvas: associates separate-layer labels to smallest enclosing shape", () => {
  const shapes = [
    { kind: "rect", cellId: "layer", x: 100, y: 100, w: 600, h: 200, label: "" },
    { kind: "rect", cellId: "gw", x: 300, y: 130, w: 140, h: 60, label: "" },
  ];
  const labels = [
    { x: 310, y: 145, w: 120, h: 30, text: "分布式 API 网关" },
  ];
  const matched = associateLabelsToShapes(shapes, labels);
  assert.equal(matched[0].label, "");
  assert.equal(matched[1].label, "分布式 API 网关");
});

test("canvas: dedupeShapes drops tiny icons, backdrops, duplicates, and sorts row-major", () => {
  const containerRect = { x: 0, y: 0, w: 1000, h: 700 };
  const raw = [
    { kind: "rect", x: 0, y: 0, w: 990, h: 690, label: "backdrop" },
    { kind: "rect", x: 10, y: 10, w: 12, h: 12, label: "tiny" },
    { kind: "rect", x: 500, y: 200, w: 120, h: 60, label: "" },
    { kind: "rect", x: 502, y: 202, w: 120, h: 60, cellId: "c2", label: "支付服务" },
    { kind: "rect", x: 200, y: 204, w: 120, h: 60, cellId: "c1", label: "路由引擎" },
    { kind: "rect", x: 200, y: 80, w: 120, h: 60, cellId: "c0", label: "渠道接入" },
  ];
  const deduped = dedupeShapes(raw, containerRect);
  assert.equal(deduped.length, 3);
  assert.deepEqual(
    deduped.map((s) => s.label),
    ["渠道接入", "路由引擎", "支付服务"]
  );
});

test("canvas: formatContainerLines formats containers and shapes with refs and bounds", () => {
  const lines = formatContainerLines([
    {
      role: "app-canvas",
      label: "未命名绘图",
      ref: "e10",
      rect: { x: 50, y: 60, w: 1100, h: 600 },
      shapes: [
        {
          role: "svg-shape",
          label: "API 网关",
          ref: "e11",
          x: 300,
          y: 180,
          w: 120,
          h: 60,
        },
      ],
    },
  ]);
  assert.equal(
    lines[0],
    '- app-canvas "未命名绘图" [ref=e10] @(50,60,1100x600) center=(600,360)'
  );
  assert.equal(
    lines[1],
    '  - svg-shape "API 网关" [ref=e11] @(300,180,120x60) center=(360,210)'
  );
});

test("canvas: prefers non-edge shapes over svg-edge connectors when matching labels", () => {
  const shapes = [
    { role: "svg-shape", kind: "rect", x: 541, y: 111, w: 120, h: 60, label: "" },
    { role: "svg-edge", kind: "path", x: 580, y: 125, w: 80, h: 25, label: "" },
  ];
  const labels = [{ x: 585, y: 128, w: 70, h: 20, text: "柜面 / STM / ATM" }];
  const matched = associateLabelsToShapes(shapes, labels);
  assert.equal(matched[0].label, "柜面 / STM / ATM");
  assert.equal(matched[1].label, "");
});

test("canvas: clusterCanvasTextToRows deduplicates same spot by latest timestamp", () => {
  const rows = clusterCanvasTextToRows([
    { text: "OldValue", x: 100, y: 200, at: 100 },
    { text: "NewValue", x: 102, y: 201, at: 200 },
    { text: "RightCol", x: 240, y: 203, at: 150 },
    { text: "NextRow", x: 100, y: 230, at: 180 },
  ]);
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows[0].items.map((i) => i.text),
    ["NewValue", "RightCol"]
  );
  assert.deepEqual(
    rows[1].items.map((i) => i.text),
    ["NextRow"]
  );
});

test("canvas: detectSpreadsheetGrid maps headers and cell values to A1 coordinates", () => {
  const items = [
    { text: "A", x: 90, y: 140, at: 1 },
    { text: "B", x: 190, y: 140, at: 1 },
    { text: "C", x: 290, y: 140, at: 1 },
    { text: "1", x: 25, y: 168, at: 1 },
    { text: "MCP-Grid-Test", x: 72, y: 168, at: 2 },
    { text: "100", x: 185, y: 169, at: 2 },
    { text: "200", x: 285, y: 168, at: 2 },
    { text: "2", x: 25, y: 194, at: 1 },
    { text: "实测输入", x: 74, y: 195, at: 3 },
    { text: "42", x: 186, y: 194, at: 3 },
  ];
  const rows = clusterCanvasTextToRows(items);
  const grid = detectSpreadsheetGrid(rows);
  assert.equal(grid.isGrid, true);
  assert.deepEqual(grid.cols, ["A", "B", "C"]);
  assert.equal(grid.rows.length, 2);
  assert.equal(grid.rows[0].rowNum, 1);
  assert.deepEqual(
    grid.rows[0].cells.map((c) => `${c.cell}=${c.text}`),
    ["A1=MCP-Grid-Test", "B1=100", "C1=200"]
  );
  assert.deepEqual(
    grid.rows[1].cells.map((c) => `${c.cell}=${c.text}`),
    ["A2=实测输入", "B2=42"]
  );
  const formatted = formatCanvasTextLines({ items }, { includeCoords: false });
  assert.equal(formatted[0], 'Row 1: A1="MCP-Grid-Test" | B1="100" | C1="200"');
});

test("canvas: parseTsvToGrid parses Chinese and quoted TSV cells into A1 rows", () => {
  const tsv = '项目\t"金额\n合计"\t备注\nMCP 测试\t100\t"a ""quoted"" note"\n\t\t\n';
  const grid = parseTsvToGrid(tsv);
  assert.equal(grid.rowCount, 3);
  assert.equal(grid.colCount, 3);
  assert.equal(grid.formattedLines[0], 'Row 1: A1="项目" | B1="金额 合计" | C1="备注"');
  assert.equal(grid.formattedLines[1], 'Row 2: A2="MCP 测试" | B2="100" | C2="a \\"quoted\\" note"');
});

test("permissions: browser_canvas_text and browser_record map to read capability", () => {
  const perms = cloneDefaultPermissions();
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_canvas_text",
      args: { mode: "auto" },
      url: "https://www.kdocs.cn/l/test",
    }).decision,
    "allow"
  );
  perms.paused = true;
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_canvas_text",
      args: {},
      url: "https://www.kdocs.cn/l/test",
    }).decision,
    "deny"
  );
  const pausedOff = cloneDefaultPermissions();
  assert.equal(
    evaluatePermissionPolicy(pausedOff, {
      tool: "browser_canvas_text",
      args: {},
      url: "https://pay.alipay.com/checkout",
    }).decision,
    "deny"
  );
});

test("canvas: dedupeEdges keeps straight vertical/horizontal & elbow edges and drops tiny/duplicate paths", () => {
  const rawEdges = [
    // Tiny arrowhead triangle path (< 16 span & < 18 maxDim) -> dropped
    { w: 8, h: 8, start: { x: 401, y: 200 }, end: { x: 405, y: 206 }, label: "" },
    // Straight vertical edge (w=2, h=35) + duplicate hit-target path
    { w: 2, h: 35, start: { x: 401, y: 171 }, end: { x: 401, y: 206 }, label: "" },
    { w: 2, h: 35, start: { x: 401, y: 172 }, end: { x: 401, y: 205 }, cellId: "e1", label: "HTTPS" },
    // Straight horizontal edge (w=180, h=2)
    { w: 180, h: 2, start: { x: 461, y: 236 }, end: { x: 641, y: 236 }, label: "" },
    // Elbow edge
    { w: 100, h: 35, start: { x: 601, y: 171 }, end: { x: 701, y: 206 }, label: "" },
  ];
  const deduped = dedupeEdges(rawEdges);
  assert.equal(deduped.length, 3);
  assert.equal(deduped[0].label, "HTTPS");
  assert.deepEqual(deduped[0].start, { x: 401, y: 172 });
  assert.deepEqual(deduped[2].end, { x: 641, y: 236 });
});

test("canvas: computeShapePorts and analyzeDiagramTopology reconstruct directed A->B edges and dangling edges", () => {
  const shapes = [
    { ref: "e1", label: "手机银行", x: 341, y: 111, w: 120, h: 60 },
    { ref: "e2", label: "WAF", x: 341, y: 206, w: 120, h: 60 },
    { ref: "e3", label: "API 网关", x: 641, y: 206, w: 120, h: 60 },
  ];
  const ports = computeShapePorts(shapes[0]);
  assert.deepEqual(ports, {
    T: { x: 401, y: 111 },
    B: { x: 401, y: 171 },
    L: { x: 341, y: 141 },
    R: { x: 461, y: 141 },
  });

  const edges = [
    { start: { x: 401, y: 171 }, end: { x: 401, y: 206 } }, // 手机银行[B] -> WAF[T]
    { start: { x: 461, y: 236 }, end: { x: 641, y: 236 } }, // WAF[R] -> API 网关[L]
    { start: { x: 701, y: 266 }, end: { x: 900, y: 400 } }, // API 网关[B] -> dangling
  ];
  const topo = analyzeDiagramTopology(shapes, edges);
  assert.equal(topo.edges.length, 3);
  assert.equal(topo.edges[0].from, "手机银行");
  assert.equal(topo.edges[0].fromPort, "B");
  assert.equal(topo.edges[0].to, "WAF");
  assert.equal(topo.edges[0].toPort, "T");
  assert.equal(topo.edges[0].danglingEnd, false);

  assert.equal(topo.edges[1].from, "WAF");
  assert.equal(topo.edges[1].fromPort, "R");
  assert.equal(topo.edges[1].to, "API 网关");
  assert.equal(topo.edges[1].toPort, "L");

  assert.equal(topo.edges[2].from, "API 网关");
  assert.equal(topo.edges[2].danglingStart, false);
  assert.equal(topo.edges[2].danglingEnd, true);
  assert.equal(topo.outDegree.get(0), 1);
  assert.equal(topo.inDegree.get(1), 1);
  assert.equal(topo.outDegree.get(1), 1);
});

test("canvas: auditDiagramLayout flags overlaps, clipped, dangling, unlabeled, isolated and reports clean layouts", () => {
  const containerRect = { x: 0, y: 56, w: 1200, h: 600 };
  const dirtyShapes = [
    { ref: "e1", label: "Node A", x: 100, y: 100, w: 120, h: 60 },
    { ref: "e2", label: "Node B", x: 190, y: 130, w: 120, h: 60 }, // overlaps Node A by 30x30
    { ref: "e3", label: "", x: 1150, y: 100, w: 120, h: 60 }, // unlabeled + clipped + isolated
  ];
  const topoDirty = analyzeDiagramTopology(dirtyShapes, [
    { start: { x: 160, y: 160 }, end: { x: 190, y: 160 } },
    { start: { x: 50, y: 50 }, end: { x: 80, y: 80 } }, // dangling on both ends
  ]);
  const dirtyAudit = auditDiagramLayout(dirtyShapes, topoDirty.edges, containerRect);
  assert.equal(dirtyAudit.overlaps.length, 1);
  assert.equal(dirtyAudit.overlaps[0].overlapW, 30);
  assert.equal(dirtyAudit.overlaps[0].overlapH, 30);
  assert.equal(dirtyAudit.clipped.length, 1);
  assert.equal(dirtyAudit.unlabeledShapes.length, 1);
  assert.equal(dirtyAudit.isolatedShapes.length, 1);
  assert.equal(dirtyAudit.danglingEdges.length, 1);

  const cleanShapes = [
    { ref: "e1", shapeKind: "rounded-rect", label: "渠道层", x: 100, y: 100, w: 120, h: 60 },
    { ref: "e2", shapeKind: "rect", label: "网关层", x: 100, y: 220, w: 120, h: 60 },
  ];
  const topoClean = analyzeDiagramTopology(cleanShapes, [
    { start: { x: 160, y: 160 }, end: { x: 160, y: 220 } },
  ]);
  const cleanAudit = auditDiagramLayout(cleanShapes, topoClean.edges, containerRect);
  assert.equal(cleanAudit.overlaps.length, 0);
  assert.equal(cleanAudit.clipped.length, 0);
  assert.equal(cleanAudit.danglingEdges.length, 0);
  assert.equal(cleanAudit.unlabeledShapes.length, 0);
  assert.equal(cleanAudit.isolatedShapes.length, 0);

  const report = formatDiagramReport({
    role: "app-canvas",
    label: "架构图",
    rect: containerRect,
    shapes: cleanShapes,
    edges: topoClean.edges,
    audit: cleanAudit,
  });
  assert.match(report, /Layout Audit: overlaps=0, clipped=0, dangling=0, unlabeled=0, isolated=0/);
  assert.match(report, /ports: T\(160,100\) B\(160,160\) L\(100,130\) R\(220,130\)/);
  assert.match(report, /"渠道层" \[B\] -> "网关层" \[T\]/);

  const containerLines = formatContainerLines([
    {
      role: "app-canvas",
      label: "架构图",
      ref: "e10",
      rect: containerRect,
      shapes: cleanShapes,
      edges: topoClean.edges,
      audit: cleanAudit,
    },
  ]).join("\n");
  assert.match(containerLines, /Audit: 2 shapes, 1 edges \| overlaps=0/);
  assert.match(containerLines, /Edges \(1\):/);
});

test("canvas: clusterCanvasTextToRows merges WPS per-character ASCII glyphs without merging separate columns", () => {
  const glyphs = [
    { text: "1", x: 29, y: 163, at: 1 },
    { text: "A", x: 57, y: 168, at: 2 },
    { text: "P", x: 66, y: 168, at: 2 },
    { text: "I", x: 74, y: 168, at: 2 },
    { text: "-", x: 81, y: 168, at: 2 },
    { text: "M", x: 91, y: 168, at: 2 },
    { text: "C", x: 102, y: 168, at: 2 },
    { text: "P", x: 110, y: 168, at: 2 },
    { text: "-", x: 117, y: 168, at: 2 },
    { text: "T", x: 124, y: 168, at: 2 },
    { text: "e", x: 131, y: 168, at: 2 },
    { text: "s", x: 137, y: 168, at: 2 },
    { text: "t", x: 143, y: 168, at: 2 },
    { text: "1", x: 229, y: 168, at: 3 },
    { text: "0", x: 237, y: 168, at: 3 },
    { text: "0", x: 245, y: 168, at: 3 },
    { text: "2", x: 331, y: 168, at: 4 },
    { text: "0", x: 339, y: 168, at: 4 },
    { text: "0", x: 347, y: 168, at: 4 },
  ];
  const rows = clusterCanvasTextToRows(glyphs);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    rows[0].items.map((it) => it.text),
    ["1", "API-MCP-Test", "100", "200"]
  );
});

test("canvas: analyzeDiagramTopology skips internal cylinder lid decorative paths", () => {
  const shapes = [
    { ref: "e1", label: "分布式数据库 TiDB", x: 771, y: 391, w: 60, h: 80 },
  ];
  const edges = [
    { start: { x: 831, y: 406 }, end: { x: 771, y: 406 }, label: "" },
  ];
  const topo = analyzeDiagramTopology(shapes, edges);
  assert.equal(topo.edges.length, 0);
});

test("canvas: injected main-world and isolated-world scripts parse without SyntaxError", () => {
  for (const src of [
    INSTALL_CANVAS_TEXT_HOOK_JS,
    START_COPY_CAPTURE_JS,
    FINISH_COPY_CAPTURE_JS,
    SCAN_CONTAINERS_JS,
  ]) {
    assert.doesNotThrow(() => new Function(`return (${src});`));
  }
});

test("canvas: indexToColLetters and colLettersToIndex handle single and multi-letter columns", () => {
  assert.equal(indexToColLetters(0), "A");
  assert.equal(indexToColLetters(25), "Z");
  assert.equal(indexToColLetters(26), "AA");
  assert.equal(indexToColLetters(701), "ZZ");

  assert.equal(colLettersToIndex("A"), 0);
  assert.equal(colLettersToIndex("z"), 25);
  assert.equal(colLettersToIndex("AA"), 26);
  assert.equal(colLettersToIndex("ZZ"), 701);
  assert.equal(colLettersToIndex(""), -1);
  assert.equal(colLettersToIndex("12"), -1);
  assert.equal(colLettersToIndex("ABCD"), -1);
});

test("canvas: clusterCanvasTextToRows handles CJK+ASCII mix, tight kerning, and maxItems cap", () => {
  const mixed = [
    { text: "中", x: 50, y: 100, at: 1 },
    { text: "文", x: 64, y: 100, at: 1 },
    { text: "A", x: 78, y: 101, at: 1 },
    { text: "1", x: 84, y: 100, at: 1 }, // negative kerning gap ~-2px from "A" (50..94? wait: x=84 - (78+8) = -2)
    { text: "右列", x: 210, y: 100, at: 1 }, // separated column
  ];
  const rows = clusterCanvasTextToRows(mixed);
  assert.equal(rows.length, 1);
  assert.deepEqual(
    rows[0].items.map((it) => it.text),
    ["中文A1", "右列"]
  );

  const many = Array.from({ length: 12 }, (_, i) => ({
    text: `item${i}`,
    x: 40,
    y: 50 + i * 20,
    at: i + 1,
  }));
  const capped = clusterCanvasTextToRows(many, { maxItems: 5 });
  assert.equal(capped.length, 5);
});

test("canvas: detectSpreadsheetGrid handles AA/AB headers, non-grid charts, and header-only grids", () => {
  const chartRows = clusterCanvasTextToRows([
    { text: "Q1 Revenue", x: 100, y: 100, at: 1 },
    { text: "Q2 Revenue", x: 240, y: 100, at: 1 },
    { text: "120M", x: 100, y: 200, at: 1 },
    { text: "150M", x: 240, y: 200, at: 1 },
  ]);
  assert.equal(detectSpreadsheetGrid(chartRows).isGrid, false);
  const genericLines = formatCanvasTextLines({
    items: [
      { text: "Q1 Revenue", x: 100, y: 100, at: 1 },
      { text: "120M", x: 100, y: 200, at: 1 },
    ],
  });
  assert.match(genericLines[0], /^y=100:/);

  const multiColItems = [
    { text: "A", x: 100, y: 120, at: 1 },
    { text: "AA", x: 200, y: 120, at: 1 },
    { text: "AB", x: 300, y: 120, at: 1 },
    { text: "1", x: 30, y: 150, at: 1 },
    { text: "2", x: 30, y: 180, at: 1 },
    { text: "valAA", x: 200, y: 150, at: 2 },
  ];
  const multiGrid = detectSpreadsheetGrid(clusterCanvasTextToRows(multiColItems));
  assert.equal(multiGrid.isGrid, true);
  assert.deepEqual(multiGrid.cols, ["A", "AA", "AB"]);
  assert.equal(multiGrid.rows[0].cells[0].cell, "AA1");
  assert.equal(multiGrid.rows[0].cells[0].text, "valAA");

  const headerOnlyItems = [
    { text: "A", x: 100, y: 120, at: 1 },
    { text: "B", x: 200, y: 120, at: 1 },
    { text: "1", x: 30, y: 150, at: 1 },
    { text: "2", x: 30, y: 180, at: 1 },
  ];
  const emptyLines = formatCanvasTextLines({ items: headerOnlyItems });
  assert.match(emptyLines[0], /Spreadsheet headers detected \(A, B\); no visible cell text yet\./);
});

test("canvas: parseTsvToGrid handles CRLF, sparse columns, blank input, and maxRows/maxCols caps", () => {
  assert.deepEqual(parseTsvToGrid("   \r\n  "), {
    rowCount: 0,
    colCount: 0,
    rows: [],
    formattedLines: [],
  });

  const sparse = parseTsvToGrid("First\t\tThird\r\nRow2A\tRow2B\t\r\nRow3A\tRow3B\tRow3C", {
    maxRows: 2,
    maxCols: 2,
  });
  assert.equal(sparse.rowCount, 3);
  assert.equal(sparse.colCount, 2);
  assert.equal(sparse.formattedLines[0], 'Row 1: A1="First"');
  assert.equal(sparse.formattedLines[1], 'Row 2: A2="Row2A" | B2="Row2B"');
  assert.equal(sparse.formattedLines[2], "... (+1 more rows)");
});

test("canvas: diagram topology & audit cover snapTol, touching borders, all 4 clipped edges, and truncation", () => {
  const touching = [
    { ref: "e1", shapeKind: "rect", label: "Left", x: 100, y: 100, w: 100, h: 60 },
    // Touching Right box shares x=200 (0px overlap) -> must NOT count as overlap
    { ref: "e2", shapeKind: "rect", label: "Right", x: 200, y: 100, w: 100, h: 60 },
  ];
  const auditTouch = auditDiagramLayout(touching, [], { x: 0, y: 0, w: 500, h: 500 });
  assert.equal(auditTouch.overlaps.length, 0);
  assert.equal(auditTouch.isolatedShapes.length, 0);

  const gapped = [
    { ref: "e1", shapeKind: "rect", label: "Left", x: 100, y: 100, w: 80, h: 60 },
    { ref: "e2", shapeKind: "rect", label: "Right", x: 240, y: 100, w: 80, h: 60 },
  ];
  const edges = [
    // Exact 18px distance -> snaps to Right L(240,130)
    { start: { x: 180, y: 130 }, end: { x: 222, y: 130 } },
    // 19px from Right and 41px from Left -> danglingEnd=true
    { start: { x: 180, y: 130 }, end: { x: 221, y: 130 } },
  ];
  const topo = analyzeDiagramTopology(gapped, edges, { snapTol: 18 });
  assert.equal(topo.edges[0].danglingEnd, false);
  assert.equal(topo.edges[0].to, "Right");
  assert.equal(topo.edges[1].danglingEnd, true);

  // Check clipped on all 4 edges + formatDiagramReport warnings + truncation
  const rectBounds = { x: 100, y: 100, w: 400, h: 300 };
  const clipShapes = [
    { ref: "e1", label: "OutLeft", x: 90, y: 150, w: 50, h: 40 },
    { ref: "e2", label: "OutTop", x: 200, y: 90, w: 50, h: 40 },
    { ref: "e3", label: "OutRight", x: 460, y: 150, w: 50, h: 40 },
    { ref: "e4", label: "", x: 200, y: 370, w: 50, h: 40 }, // OutBottom + unlabeled
  ];
  const fullyDangling = {
    from: "(dangling)",
    to: "(dangling)",
    fromIdx: -1,
    toIdx: -1,
    fromPort: "?",
    toPort: "?",
    start: { x: 0, y: 0 },
    end: { x: 20, y: 20 },
    danglingStart: true,
    danglingEnd: true,
  };
  const clipAudit = auditDiagramLayout(clipShapes, [fullyDangling], rectBounds);
  assert.equal(clipAudit.clipped.length, 4);
  assert.equal(clipAudit.unlabeledShapes.length, 1);
  assert.equal(clipAudit.isolatedShapes.length, 4);

  const report = formatDiagramReport(
    {
      role: "svg-canvas",
      label: "ClipCheck",
      rect: rectBounds,
      shapes: clipShapes,
      edges: [topo.edges[0], topo.edges[1]],
      audit: clipAudit,
    },
    { maxShapes: 2, maxEdges: 1, includePorts: false }
  );
  assert.match(report, /CLIPPED: "OutLeft"/);
  assert.match(report, /DANGLING:/);
  assert.match(report, /UNLABELED:/);
  assert.match(report, /ISOLATED: "OutTop"/);
  assert.match(report, /\.\.\. \(\+2 more shapes\)/);
  assert.match(report, /\.\.\. \(\+1 more edges\)/);
});

test("permissions: browser_record respects pause, domain blacklist, and whitelist policies", () => {
  const perms = cloneDefaultPermissions();
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_record",
      args: { op: "start" },
      url: "https://app.diagrams.net/",
    }).decision,
    "allow"
  );

  perms.paused = true;
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_record",
      args: { op: "start" },
      url: "https://app.diagrams.net/",
    }).decision,
    "deny"
  );

  const bl = cloneDefaultPermissions();
  assert.equal(
    evaluatePermissionPolicy(bl, {
      tool: "browser_record",
      args: { op: "start" },
      url: "https://checkout.stripe.com/pay",
    }).decision,
    "deny"
  );

  const wl = cloneDefaultPermissions();
  wl.domainMode = "whitelist";
  assert.equal(
    evaluatePermissionPolicy(wl, {
      tool: "browser_record",
      args: { op: "start" },
      url: "https://app.diagrams.net/",
    }).decision,
    "deny"
  );
  assert.equal(
    evaluatePermissionPolicy(wl, {
      tool: "browser_record",
      args: { op: "start" },
      url: "http://127.0.0.1:8080/demo",
    }).decision,
    "allow"
  );
});

test("canvas: preserves short 9px connector between tight vertical shapes and detects zero isolated", () => {
  const shapes = [
    { ref: "e1", label: "分布式数据库 TiDB", x: 771, y: 391, w: 60, h: 80 },
    { ref: "e2", label: "银联 / 网联通道", x: 741, y: 491, w: 120, h: 60 },
  ];
  const rawEdges = [
    { w: 2, h: 9, start: { x: 801, y: 471 }, end: { x: 801, y: 480 }, label: "" },
  ];
  const edges = dedupeEdges(rawEdges);
  assert.equal(edges.length, 1);

  const topo = analyzeDiagramTopology(shapes, edges);
  assert.equal(topo.edges.length, 1);
  assert.equal(topo.edges[0].from, "分布式数据库 TiDB");
  assert.equal(topo.edges[0].fromPort, "B");
  assert.equal(topo.edges[0].to, "银联 / 网联通道");
  assert.equal(topo.edges[0].toPort, "T");
  assert.equal(topo.edges[0].danglingEnd, false);

  const audit = auditDiagramLayout(shapes, topo.edges);
  assert.equal(audit.isolatedShapes.length, 0);
});

test("editor: markdownToHtml renders headings, lists, code, safe images, and WPS-friendly GFM tables", () => {
  const md = [
    "# XX缴费系统 PRD",
    "",
    "## 核心指标",
    "",
    "| 指标 | 目标值 | 备注 |",
    "| :--- | :---: | ---: |",
    "| 成功率 | **99.95%** | `T+1` |",
    "",
    "- 支持微信支付",
    "- 支持支付宝",
    "",
    "![架构](https://example.com/arch.png)",
    "![bad](data:image/svg+xml;base64,PHN2Zz4=)",
    "[恶意](javascript:alert(1))",
  ].join("\n");

  const html = markdownToHtml(md);
  assert.match(html, /<!--StartFragment-->/);
  assert.match(html, /<h1>XX缴费系统 PRD<\/h1>/);
  assert.match(html, /<h2>核心指标<\/h2>/);
  assert.match(html, /<table border="1" cellspacing="0" cellpadding="6"/);
  assert.match(html, /<th style="background:#f3f4f6;font-weight:bold;border:1px solid #cbd5e1;padding:6px 10px;text-align:center;">目标值<\/th>/);
  assert.match(html, /<strong>99\.95%<\/strong>/);
  assert.match(html, /<ul><li>支持微信支付<\/li><li>支持支付宝<\/li><\/ul>/);
  assert.match(html, /<img src="https:\/\/example\.com\/arch\.png" alt="架构"/);
  assert.ok(!html.includes("data:image/svg+xml"));
  assert.ok(!html.includes("javascript:"));

  const plain = stripMarkdownToPlain(md);
  assert.ok(plain.includes("XX缴费系统 PRD"));
  assert.ok(plain.includes("成功率\t99.95%\tT+1"));
});

test("editor: sanitizeHtmlForPaste strips dangerous tags/handlers while keeping rich tables and raster data images", () => {
  const dirty =
    '<h1>Title</h1><script>evil()</script><svg onload="x()"></svg>' +
    '<table onclick="bad()"><tr><td>Cell</td></tr></table>' +
    '<img src="data:image/png;base64,AAAA" onerror="alert(1)">' +
    '<img src="data:image/svg+xml;base64,PHN2Zz4=">' +
    '<a href="javascript:steal()">link</a>';
  const clean = sanitizeHtmlForPaste(dirty);
  assert.ok(clean.includes("<h1>Title</h1>"));
  assert.ok(clean.includes("<table><tr><td>Cell</td></tr></table>"));
  assert.ok(clean.includes('<img src="data:image/png;base64,AAAA">'));
  assert.ok(!clean.includes("<script"));
  assert.ok(!clean.includes("<svg"));
  assert.ok(!clean.includes("onclick"));
  assert.ok(!clean.includes("onerror"));
  assert.ok(!clean.includes("javascript:"));
  assert.ok(!clean.includes("image/svg+xml"));
});

test("editor: detectPasteFormat and resolvePastePayload support auto, markdown, html, plain, and binary image paste", () => {
  assert.equal(detectPasteFormat({ text: "hello world" }), "plain");
  assert.equal(detectPasteFormat({ text: "# Heading\n\nBody" }), "markdown");
  assert.equal(detectPasteFormat({ text: "| A | B |\n|---|---|\n| 1 | 2 |" }), "markdown");
  assert.equal(detectPasteFormat({ html: "<p>Hi</p>" }), "html");
  assert.equal(detectPasteFormat({ imageBase64: "iVBORw0KGgo=" }), "image");

  const imgRes = resolvePastePayload({
    imageBase64: "iVBORw0KGgo=",
    imageMime: "image/png",
    imageName: "diagram.png",
  });
  assert.equal(imgRes.format, "image");
  assert.equal(imgRes.image.name, "diagram.png");
  assert.match(imgRes.html, /<img src="data:image\/png;base64,iVBORw0KGgo="/);

  assert.throws(() => resolvePastePayload({}), /BAD_ARGS/);
  assert.throws(
    () => resolvePastePayload({ imageBase64: "AAA=", imageMime: "image/svg+xml" }),
    /BAD_ARGS/
  );
});

test("editor: extractUiHintFromAttrs, formatEditorStateLine, and injected editor scripts are valid", () => {
  const hint1 = extractUiHintFromAttrs({
    dataTooltip: "左对齐(Ctrl+L)",
    className: "wps-btn active",
  });
  assert.equal(hint1.hint, "左对齐(Ctrl+L)");
  assert.equal(hint1.active, true);

  const hint2 = extractUiHintFromAttrs({ className: "toolbar-btn kdocs-icon-align-center" });
  assert.equal(hint2.hint, "align center");
  assert.equal(hint2.active, false);

  assert.equal(
    formatEditorStateLine({
      tag: "div",
      contentEditable: true,
      selectionText: "XX缴费系统",
      selectionLen: 6,
      formats: ["bold", "justify"],
    }),
    'Editor State: focus=div | editable=true | selection="XX缴费系统" (6 chars) | activeFormats=[bold,justify]'
  );
  assert.equal(formatEditorStateLine(null), "");

  const samplePayload = {
    plain: "hello",
    html: "<p>hello</p>",
    image: { base64: "AAAA", mime: "image/png", name: "a.png" },
  };
  for (const src of [
    buildSyntheticPasteJs(samplePayload),
    buildInstallPasteProviderJs(samplePayload),
    CLEANUP_PASTE_PROVIDER_JS,
    buildExecInsertHtmlJs("<p>hi</p>", "hi"),
    SCAN_UI_HINTS_JS,
    READ_EDITOR_STATE_JS,
  ]) {
    assert.doesNotThrow(() => new Function(src));
  }
});

test("permissions: browser_paste enforces interact for text/markdown and upload approval for binary images", () => {
  const perms = cloneDefaultPermissions();
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_paste",
      args: { text: "# PRD", format: "markdown" },
      url: "https://www.kdocs.cn/l/doc",
    }).decision,
    "allow"
  );
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_paste",
      args: { imageBase64: "AAAA", imageMime: "image/png" },
      url: "https://www.kdocs.cn/l/doc",
    }).decision,
    "ask"
  );
  assert.equal(
    evaluatePermissionPolicy(perms, {
      tool: "browser_paste",
      args: { imagePath: "C:\\pic.png" },
      url: "https://www.kdocs.cn/l/doc",
    }).decision,
    "ask"
  );
});

test("sessions: pickGroupForSession reuses MCP after prior session closes, splits only on concurrent sessions", () => {
  assert.equal(isMcpGroupTitle("MCP"), true);
  assert.equal(isMcpGroupTitle("MCP 2"), true);
  assert.equal(isMcpGroupTitle("Work"), false);

  const groupsMap = new Map();
  const inWindow = [];

  // First session creates "MCP"
  const c1 = pickGroupForSession({
    session: "pipe-1",
    currentGroupId: undefined,
    groupsMap,
    inWindowGroups: inWindow,
  });
  assert.deepEqual(c1, { action: "create", title: "MCP" });
  groupsMap.set("pipe-1", 101);
  inWindow.push({ id: 101, title: "MCP" });

  // Concurrent second session must create "MCP 2"
  const c2 = pickGroupForSession({
    session: "pipe-2",
    currentGroupId: undefined,
    groupsMap,
    inWindowGroups: inWindow,
  });
  assert.deepEqual(c2, { action: "create", title: "MCP 2" });
  groupsMap.set("pipe-2", 102);
  inWindow.push({ id: 102, title: "MCP 2" });

  // Once pipe-1 disconnects, pipe-3 reuses existing "MCP" (id 101)
  groupsMap.delete("pipe-1");
  const c3 = pickGroupForSession({
    session: "pipe-3",
    currentGroupId: undefined,
    groupsMap,
    inWindowGroups: inWindow,
  });
  assert.deepEqual(c3, { action: "reuse", groupId: 101, title: "MCP" });
});

test("sessions: removeSessionFromMaps and pruneSessionMaps evict dead sessions across all maps", () => {
  const sessionsMap = new Map([
    ["pipe-1", 10],
    ["pipe-2", 20],
    ["pipe-3", 30],
  ]);
  const groupsMap = new Map([
    ["pipe-1", 101],
    ["pipe-2", 102],
    ["pipe-3", 103],
  ]);
  const copiesMap = new Map([
    ["pipe-1|999", 10],
    ["pipe-2|999", 20],
    ["pipe-3|888", 30],
  ]);
  const saidMap = new Map([
    ["pipe-1", "note 1"],
    ["pipe-2", "note 2"],
  ]);

  assert.equal(
    removeSessionFromMaps({
      session: "pipe-1",
      sessionsMap,
      groupsMap,
      copiesMap,
      saidMap,
    }),
    true
  );
  assert.equal(sessionsMap.has("pipe-1"), false);
  assert.equal(groupsMap.has("pipe-1"), false);
  assert.equal(copiesMap.has("pipe-1|999"), false);
  assert.equal(saidMap.has("pipe-1"), false);

  assert.equal(
    removeSessionFromMaps({
      session: "pipe-1",
      sessionsMap,
      groupsMap,
      copiesMap,
      saidMap,
    }),
    false
  );

  // Sync keeping only pipe-3 removes pipe-2
  assert.equal(
    pruneSessionMaps({
      activeSessions: new Set(["pipe-3"]),
      sessionsMap,
      groupsMap,
      copiesMap,
      saidMap,
    }),
    true
  );
  assert.deepEqual([...sessionsMap.keys()], ["pipe-3"]);
  assert.deepEqual([...groupsMap.keys()], ["pipe-3"]);
  assert.deepEqual([...copiesMap.keys()], ["pipe-3|888"]);
  assert.equal(saidMap.size, 0);
});

test("sessions: pruneRemovedGroup and pruneRemovedTab clean orphaned entries", () => {
  const groupsMap = new Map([
    ["pipe-1", 50],
    ["pipe-2", 51],
  ]);
  assert.equal(pruneRemovedGroup({ groupId: 50, groupsMap }), true);
  assert.equal(groupsMap.has("pipe-1"), false);
  assert.equal(groupsMap.has("pipe-2"), true);
  assert.equal(pruneRemovedGroup({ groupId: 50, groupsMap }), false);

  const sessionsMap = new Map([
    ["pipe-1", 700],
    ["pipe-2", 701],
  ]);
  const copiesMap = new Map([
    ["pipe-1|1", 700],
    ["pipe-2|1", 701],
  ]);
  assert.equal(pruneRemovedTab({ tabId: 700, sessionsMap, copiesMap }), true);
  assert.equal(sessionsMap.has("pipe-1"), false);
  assert.equal(copiesMap.has("pipe-1|1"), false);
  assert.equal(sessionsMap.get("pipe-2"), 701);
});

test("sessions: findReusableMcpTab deduplicates same-URL MCP copy tabs while respecting concurrency and internal URLs", () => {
  assert.equal(normalizeUrlForReuse("about:blank"), "");
  assert.equal(normalizeUrlForReuse("chrome://extensions"), "");
  assert.equal(normalizeUrlForReuse("https://www.kdocs.cn/l/abc"), "https://www.kdocs.cn/l/abc");

  const tabsInWindow = [
    { id: 11, groupId: -1, url: "https://www.kdocs.cn/l/abc" }, // user's own ungrouped tab
    { id: 12, groupId: 201, url: "https://www.kdocs.cn/l/abc" }, // in MCP group 201
    { id: 13, groupId: 202, url: "https://www.kdocs.cn/l/abc" }, // in MCP 2 group 202
    { id: 14, groupId: 201, url: "about:blank" },
  ];
  const mcpGroupIds = new Set([201, 202]);

  // No other session holds t12 -> reuse t12
  const reused = findReusableMcpTab({
    targetUrl: "https://www.kdocs.cn/l/abc",
    tabsInWindow,
    mcpGroupIds,
    session: "pipe-2",
    sessionsMap: new Map(),
    preferredGroupId: 201,
  });
  assert.equal(reused?.id, 12);

  // If pipe-1 is actively holding t12, pipe-2 skips t12 and reuses free t13
  const reusedOther = findReusableMcpTab({
    targetUrl: "https://www.kdocs.cn/l/abc",
    tabsInWindow,
    mcpGroupIds,
    session: "pipe-2",
    sessionsMap: new Map([["pipe-1", 12]]),
    preferredGroupId: 201,
  });
  assert.equal(reusedOther?.id, 13);

  // about:blank is never deduplicated
  assert.equal(
    findReusableMcpTab({
      targetUrl: "about:blank",
      tabsInWindow,
      mcpGroupIds,
      session: "pipe-2",
      sessionsMap: new Map(),
      preferredGroupId: 201,
    }),
    null
  );
});

test("discovery: parseGatewaySetting, candidateStatusEndpoints, and chooseDiscoveredNode handle multi-node auto-discovery", () => {
  assert.deepEqual(parseGatewaySetting(""), { mode: "auto", gateway: "" });
  assert.deepEqual(parseGatewaySetting("AUTO"), { mode: "auto", gateway: "" });
  assert.deepEqual(parseGatewaySetting("http://127.0.0.1:19226/"), {
    mode: "manual",
    gateway: "ws://127.0.0.1:19226",
  });

  const endpoints = candidateStatusEndpoints(19225, 3);
  assert.equal(endpoints.length, 3);
  assert.equal(endpoints[0].statusUrl, "http://127.0.0.1:19225/status");
  assert.equal(endpoints[2].gateway, "ws://127.0.0.1:19227");

  const nodes = [
    { port: 19225, gateway: "ws://127.0.0.1:19225", nodeName: "office", count: 1 },
    { port: 19226, gateway: "ws://127.0.0.1:19226", nodeName: "sandbox", count: 0 },
    { port: 19227, gateway: "ws://127.0.0.1:19227", nodeName: "staging", count: 0 },
  ];

  // Exact nodeName match wins even when on higher port
  assert.equal(chooseDiscoveredNode(nodes, "staging")?.port, 19227);
  assert.equal(chooseDiscoveredNode(nodes, "OFFICE")?.port, 19225);

  // Without desiredNodeName, claim first unclaimed (count=0) node rather than stealing 19225
  assert.equal(chooseDiscoveredNode(nodes, "")?.port, 19226);

  // Fallback to lowest port when all nodes already have browsers
  assert.equal(
    chooseDiscoveredNode(
      [
        { port: 19226, gateway: "ws://127.0.0.1:19226", nodeName: "b", count: 1 },
        { port: 19225, gateway: "ws://127.0.0.1:19225", nodeName: "a", count: 1 },
      ],
      ""
    )?.port,
    19225
  );

  assert.equal(chooseDiscoveredNode([], "office"), null);
});
