// Pure multi-port Node discovery and selection helpers for Browser MCP extension.

export function parseGatewaySetting(raw) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed || /^auto$/i.test(trimmed)) {
    return { mode: "auto", gateway: "" };
  }
  const normalized = trimmed.replace(/^http/i, "ws").replace(/\/+$/, "");
  return { mode: "manual", gateway: normalized };
}

export function candidateStatusEndpoints(portStart = 19225, count = 20) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const port = portStart + i;
    out.push({
      port,
      statusUrl: `http://127.0.0.1:${port}/status`,
      gateway: `ws://127.0.0.1:${port}`,
    });
  }
  return out;
}

export function chooseDiscoveredNode(candidates, desiredNodeName) {
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  if (list.length === 0) return null;

  const sorted = [...list].sort((a, b) => (a.port || 0) - (b.port || 0));
  const desired = typeof desiredNodeName === "string" ? desiredNodeName.trim().toLowerCase() : "";

  if (desired) {
    const exactMatches = sorted.filter(
      (c) => typeof c.nodeName === "string" && c.nodeName.trim().toLowerCase() === desired
    );
    if (exactMatches.length > 0) {
      const unclaimed = exactMatches.find((c) => (c.count || 0) === 0);
      return unclaimed || exactMatches[0];
    }
  }

  const unclaimed = sorted.find((c) => (c.count || 0) === 0);
  return unclaimed || sorted[0];
}
