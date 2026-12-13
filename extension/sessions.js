// Pure session, MCP tab-group, and URL-deduplication helpers.

export const MCP_GROUP_TITLE_RE = /^MCP( \d+)?$/;

export function isMcpGroupTitle(title) {
  return Boolean(title && MCP_GROUP_TITLE_RE.test(String(title)));
}

export function normalizeUrlForReuse(rawUrl) {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return "";
    }
    return u.href;
  } catch {
    return "";
  }
}

export function pickGroupForSession({ session, currentGroupId, groupsMap, inWindowGroups }) {
  const groups = Array.isArray(inWindowGroups) ? inWindowGroups : [];
  const inWindowById = new Map(groups.map((g) => [g.id, g]));

  if (currentGroupId !== undefined && currentGroupId !== null) {
    const existing = inWindowById.get(currentGroupId);
    if (existing && isMcpGroupTitle(existing.title)) {
      return { action: "reuse", groupId: existing.id, title: existing.title };
    }
  }

  const heldByOthers = new Set();
  if (groupsMap) {
    for (const [k, gid] of groupsMap) {
      if (k !== session && inWindowById.has(gid)) {
        heldByOthers.add(gid);
      }
    }
  }

  for (let n = 1; ; n++) {
    const title = n === 1 ? "MCP" : `MCP ${n}`;
    const g = groups.find((x) => x.title === title);
    if (g && heldByOthers.has(g.id)) continue;
    if (g) {
      return { action: "reuse", groupId: g.id, title };
    }
    return { action: "create", title };
  }
}

export function findReusableMcpTab({
  targetUrl,
  tabsInWindow,
  mcpGroupIds,
  session,
  sessionsMap,
  preferredGroupId,
}) {
  const norm = normalizeUrlForReuse(targetUrl);
  if (!norm || !mcpGroupIds || mcpGroupIds.size === 0) return null;

  const heldByOther = (tabId) => {
    if (!sessionsMap) return false;
    for (const [k, v] of sessionsMap) {
      if (k !== session && v === tabId) return true;
    }
    return false;
  };

  const candidates = [];
  for (const tab of tabsInWindow || []) {
    if (!tab || tab.groupId === undefined || !mcpGroupIds.has(tab.groupId)) continue;
    if (normalizeUrlForReuse(tab.url || tab.pendingUrl || "") !== norm) continue;
    if (heldByOther(tab.id)) continue;
    candidates.push(tab);
  }
  if (candidates.length === 0) return null;

  if (preferredGroupId !== undefined && preferredGroupId !== null) {
    const preferred = candidates.find((t) => t.groupId === preferredGroupId);
    if (preferred) return preferred;
  }
  return candidates[0];
}

export function removeSessionFromMaps({ session, sessionsMap, groupsMap, copiesMap, saidMap }) {
  let changed = false;
  if (sessionsMap && sessionsMap.delete(session)) changed = true;
  if (groupsMap && groupsMap.delete(session)) changed = true;
  if (saidMap && saidMap.delete(session)) changed = true;
  if (copiesMap) {
    const prefix = `${session}|`;
    for (const key of [...copiesMap.keys()]) {
      if (key.startsWith(prefix)) {
        copiesMap.delete(key);
        changed = true;
      }
    }
  }
  return changed;
}

export function pruneSessionMaps({ activeSessions, sessionsMap, groupsMap, copiesMap, saidMap }) {
  const active = activeSessions instanceof Set ? activeSessions : new Set(activeSessions || []);
  let changed = false;
  for (const map of [sessionsMap, groupsMap, saidMap]) {
    if (!map) continue;
    for (const key of [...map.keys()]) {
      if (!active.has(key)) {
        map.delete(key);
        changed = true;
      }
    }
  }
  if (copiesMap) {
    for (const key of [...copiesMap.keys()]) {
      const sep = key.lastIndexOf("|");
      const owner = sep >= 0 ? key.slice(0, sep) : key;
      if (!active.has(owner)) {
        copiesMap.delete(key);
        changed = true;
      }
    }
  }
  return changed;
}

export function pruneRemovedGroup({ groupId, groupsMap }) {
  if (groupId === undefined || groupId === null || !groupsMap) return false;
  let changed = false;
  for (const [k, v] of [...groupsMap.entries()]) {
    if (v === groupId) {
      groupsMap.delete(k);
      changed = true;
    }
  }
  return changed;
}

export function pruneRemovedTab({ tabId, sessionsMap, copiesMap }) {
  if (tabId === undefined || tabId === null) return false;
  let changed = false;
  if (sessionsMap) {
    for (const [k, v] of [...sessionsMap.entries()]) {
      if (v === tabId) {
        sessionsMap.delete(k);
        changed = true;
      }
    }
  }
  if (copiesMap) {
    for (const [k, v] of [...copiesMap.entries()]) {
      if (v === tabId) {
        copiesMap.delete(k);
        changed = true;
      }
    }
  }
  return changed;
}
