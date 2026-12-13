// Pure canvas & SVG diagram container geometry, label matching, deduplication,
// and non-visual canvas text / spreadsheet extraction.

export function rectArea(r) {
  return Math.max(0, Number(r?.w) || 0) * Math.max(0, Number(r?.h) || 0);
}

export function rectCenter(r) {
  const x = Number(r?.x) || 0;
  const y = Number(r?.y) || 0;
  const w = Number(r?.w) || 0;
  const h = Number(r?.h) || 0;
  return { x: Math.round(x + w / 2), y: Math.round(y + h / 2) };
}

export function rectContainsPoint(r, px, py, pad = 6) {
  return (
    px >= r.x - pad &&
    px <= r.x + r.w + pad &&
    py >= r.y - pad &&
    py <= r.y + r.h + pad
  );
}

export function isNearlySameRect(a, b, tol = 6) {
  return (
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.w - b.w) <= tol &&
    Math.abs(a.h - b.h) <= tol
  );
}

export function dedupeShapes(shapes, containerRect = null) {
  const cw = Number(containerRect?.w) || 0;
  const ch = Number(containerRect?.h) || 0;

  const filtered = (shapes || []).filter((s) => {
    if (!s || s.w < 20 || s.h < 16) return false;
    if (cw > 0 && ch > 0 && s.w >= cw * 0.94 && s.h >= ch * 0.94) return false;
    return true;
  });

  const kept = [];
  for (const s of filtered) {
    const idx = kept.findIndex((k) => isNearlySameRect(k, s, 6));
    if (idx === -1) {
      kept.push({ ...s });
      continue;
    }
    const existing = kept[idx];
    const score = (item) =>
      (item.role !== "svg-edge" ? 8 : 0) +
      (item.label ? 4 : 0) +
      (item.cellId ? 2 : 0) +
      (item.kind === "rect" ? 1 : 0);
    if (score(s) > score(existing)) {
      kept[idx] = { ...s };
    } else if (!existing.label && s.label) {
      existing.label = s.label;
    }
  }

  kept.sort((a, b) => {
    const rowA = Math.round(a.y / 16);
    const rowB = Math.round(b.y / 16);
    if (rowA !== rowB) return rowA - rowB;
    return a.x - b.x;
  });

  return kept;
}

export function associateLabelsToShapes(shapes, labels) {
  const out = (shapes || []).map((s) => ({ ...s }));
  for (const lbl of labels || []) {
    const text = String(lbl?.text || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const center = rectCenter(lbl);
    let bestNonEdge = null;
    let bestNonEdgeArea = Infinity;
    let bestEdge = null;
    let bestEdgeArea = Infinity;
    for (const s of out) {
      if (!rectContainsPoint(s, center.x, center.y, 6)) continue;
      const area = rectArea(s);
      if (s.role === "svg-edge") {
        if (area < bestEdgeArea) {
          bestEdgeArea = area;
          bestEdge = s;
        }
      } else if (area < bestNonEdgeArea) {
        bestNonEdgeArea = area;
        bestNonEdge = s;
      }
    }
    const best = bestNonEdge || bestEdge;
    if (best) {
      best.label = best.label ? `${best.label} ${text}` : text;
    }
  }
  return out;
}

export function formatBounds(r) {
  const x = Math.round(r.x);
  const y = Math.round(r.y);
  const w = Math.round(r.w);
  const h = Math.round(r.h);
  const c = rectCenter(r);
  return `@(${x},${y},${w}x${h}) center=(${c.x},${c.y})`;
}

// ---- Non-Visual SVG Diagram Ports, Topology & Layout Auditor --------------

export function dedupeEdges(edges, tol = 8) {
  const filtered = [];
  for (const e of edges || []) {
    if (!e || !e.start || !e.end) continue;
    const span = Math.hypot(e.end.x - e.start.x, e.end.y - e.start.y);
    if (span < 8) continue;
    filtered.push({
      ...e,
      start: { x: Math.round(e.start.x), y: Math.round(e.start.y) },
      end: { x: Math.round(e.end.x), y: Math.round(e.end.y) },
    });
  }

  const kept = [];
  const score = (item) => (item.label ? 4 : 0) + (item.cellId ? 2 : 0) + 1;
  for (const e of filtered) {
    const idx = kept.findIndex(
      (k) =>
        Math.abs(k.start.x - e.start.x) <= tol &&
        Math.abs(k.start.y - e.start.y) <= tol &&
        Math.abs(k.end.x - e.end.x) <= tol &&
        Math.abs(k.end.y - e.end.y) <= tol
    );
    if (idx === -1) {
      kept.push(e);
      continue;
    }
    if (score(e) > score(kept[idx])) {
      kept[idx] = e;
    } else if (!kept[idx].label && e.label) {
      kept[idx].label = e.label;
    }
  }

  kept.sort((a, b) => {
    const ay = Math.min(a.start.y, a.end.y);
    const by = Math.min(b.start.y, b.end.y);
    if (Math.abs(ay - by) > 8) return ay - by;
    return Math.min(a.start.x, a.end.x) - Math.min(b.start.x, b.end.x);
  });
  return kept;
}

export function computeShapePorts(s) {
  const x = Number(s?.x) || 0;
  const y = Number(s?.y) || 0;
  const w = Number(s?.w) || 0;
  const h = Number(s?.h) || 0;
  return {
    T: { x: Math.round(x + w / 2), y: Math.round(y) },
    B: { x: Math.round(x + w / 2), y: Math.round(y + h) },
    L: { x: Math.round(x), y: Math.round(y + h / 2) },
    R: { x: Math.round(x + w), y: Math.round(y + h / 2) },
  };
}

export function distancePointToRect(pt, r) {
  const px = Number(pt?.x) || 0;
  const py = Number(pt?.y) || 0;
  const rx = Number(r?.x) || 0;
  const ry = Number(r?.y) || 0;
  const rw = Number(r?.w) || 0;
  const rh = Number(r?.h) || 0;
  const dx = px < rx ? rx - px : px > rx + rw ? px - (rx + rw) : 0;
  const dy = py < ry ? ry - py : py > ry + rh ? py - (ry + rh) : 0;
  return Math.hypot(dx, dy);
}

export function nearestPortName(pt, r) {
  const ports = computeShapePorts(r);
  let bestName = "T";
  let bestDist = Infinity;
  for (const name of ["T", "B", "L", "R"]) {
    const p = ports[name];
    const d = Math.hypot((pt?.x || 0) - p.x, (pt?.y || 0) - p.y);
    if (d < bestDist) {
      bestDist = d;
      bestName = name;
    }
  }
  return bestName;
}

function shapeDisplayName(s, idx) {
  const lbl = String(s?.label || "").trim();
  if (lbl) return lbl;
  if (s?.ref) return s.ref;
  return `#${idx + 1}`;
}

export function analyzeDiagramTopology(shapes, edges, { snapTol = 18 } = {}) {
  const shapeList = shapes || [];
  const inDegree = new Map();
  const outDegree = new Map();
  for (let i = 0; i < shapeList.length; i++) {
    inDegree.set(i, 0);
    outDegree.set(i, 0);
  }

  const rankCandidates = (pt) => {
    const cands = [];
    for (let i = 0; i < shapeList.length; i++) {
      const s = shapeList[i];
      const dist = distancePointToRect(pt, s);
      if (dist <= snapTol) {
        cands.push({ idx: i, shape: s, dist, area: rectArea(s) });
      }
    }
    cands.sort((a, b) => (Math.abs(a.dist - b.dist) > 1 ? a.dist - b.dist : a.area - b.area));
    return cands;
  };

  const resolvedEdges = [];
  for (const e of edges || []) {
    const startCands = rankCandidates(e.start);
    const endCands = rankCandidates(e.end);

    let startMatch = startCands[0] || null;
    let endMatch = endCands[0] || null;

    if (startMatch && endMatch && startMatch.idx === endMatch.idx) {
      if (endCands.length > 1) {
        endMatch = endCands[1];
      } else if (startCands.length > 1) {
        startMatch = startCands[1];
      } else {
        const isInternalDecor =
          rectContainsPoint(startMatch.shape, e.start.x, e.start.y, 4) &&
          rectContainsPoint(startMatch.shape, e.end.x, e.end.y, 4);
        if (isInternalDecor) {
          continue;
        }
      }
    }

    const danglingStart = !startMatch;
    const danglingEnd = !endMatch;
    const from = startMatch ? shapeDisplayName(startMatch.shape, startMatch.idx) : "(dangling)";
    const to = endMatch ? shapeDisplayName(endMatch.shape, endMatch.idx) : "(dangling)";
    const fromPort = startMatch ? nearestPortName(e.start, startMatch.shape) : "?";
    const toPort = endMatch ? nearestPortName(e.end, endMatch.shape) : "?";

    if (startMatch) {
      outDegree.set(startMatch.idx, (outDegree.get(startMatch.idx) || 0) + 1);
    }
    if (endMatch) {
      inDegree.set(endMatch.idx, (inDegree.get(endMatch.idx) || 0) + 1);
    }

    resolvedEdges.push({
      ref: e.ref || null,
      label: e.label || "",
      from,
      to,
      fromRef: startMatch?.shape?.ref || null,
      toRef: endMatch?.shape?.ref || null,
      fromIdx: startMatch ? startMatch.idx : -1,
      toIdx: endMatch ? endMatch.idx : -1,
      fromPort,
      toPort,
      start: e.start,
      end: e.end,
      danglingStart,
      danglingEnd,
    });
  }

  return { edges: resolvedEdges, inDegree, outDegree };
}

export function auditDiagramLayout(shapes, topologyEdges, containerRect = null) {
  const shapeList = shapes || [];
  const edgeList = topologyEdges || [];
  const overlaps = [];
  const clipped = [];
  const unlabeledShapes = [];
  const isolatedShapes = [];

  for (let i = 0; i < shapeList.length; i++) {
    const a = shapeList[i];
    const nameA = shapeDisplayName(a, i);
    if (!String(a.label || "").trim()) {
      unlabeledShapes.push(nameA);
    }
    if (containerRect) {
      const outLeft = a.x < containerRect.x - 2;
      const outTop = a.y < containerRect.y - 2;
      const outRight = a.x + a.w > containerRect.x + containerRect.w + 2;
      const outBottom = a.y + a.h > containerRect.y + containerRect.h + 2;
      if (outLeft || outTop || outRight || outBottom) {
        clipped.push({ name: nameA, rect: { x: a.x, y: a.y, w: a.w, h: a.h } });
      }
    }
    for (let j = i + 1; j < shapeList.length; j++) {
      const b = shapeList[j];
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox > 2 && oy > 2) {
        overlaps.push({
          a: nameA,
          b: shapeDisplayName(b, j),
          overlapW: Math.round(ox),
          overlapH: Math.round(oy),
        });
      }
    }
  }

  if (edgeList.length > 0) {
    for (let i = 0; i < shapeList.length; i++) {
      const s = shapeList[i];
      const name = shapeDisplayName(s, i);
      const connected = edgeList.some(
        (e) =>
          e.fromIdx === i ||
          e.toIdx === i ||
          (e.fromIdx === undefined && (e.from === name || e.to === name))
      );
      if (!connected) {
        isolatedShapes.push(name);
      }
    }
  }

  const danglingEdges = edgeList.filter((e) => e.danglingStart || e.danglingEnd);

  return {
    overlaps,
    clipped,
    danglingEdges,
    unlabeledShapes,
    isolatedShapes,
  };
}

function collectAuditWarnings(audit, limit = 10) {
  const warnings = [];
  for (const ov of audit.overlaps || []) {
    warnings.push(`OVERLAP: ${JSON.stringify(ov.a)} <-> ${JSON.stringify(ov.b)} (${ov.overlapW}x${ov.overlapH}px)`);
  }
  for (const cl of audit.clipped || []) {
    warnings.push(`CLIPPED: ${JSON.stringify(cl.name)} @(${Math.round(cl.rect.x)},${Math.round(cl.rect.y)},${Math.round(cl.rect.w)}x${Math.round(cl.rect.h)})`);
  }
  for (const de of audit.danglingEdges || []) {
    warnings.push(`DANGLING: ${JSON.stringify(de.from)} [${de.fromPort}] -> ${JSON.stringify(de.to)} [${de.toPort}] (${de.start.x},${de.start.y})->(${de.end.x},${de.end.y})`);
  }
  for (const ul of audit.unlabeledShapes || []) {
    warnings.push(`UNLABELED: ${JSON.stringify(ul)}`);
  }
  for (const iso of audit.isolatedShapes || []) {
    warnings.push(`ISOLATED: ${JSON.stringify(iso)}`);
  }
  if (warnings.length > limit) {
    return [...warnings.slice(0, limit), `... (+${warnings.length - limit} more layout warnings)`];
  }
  return warnings;
}

export function formatEdgeSummary(e) {
  const lbl = e.label ? ` "${e.label}"` : "";
  const ref = e.ref ? ` [ref=${e.ref}]` : "";
  const status = e.danglingStart || e.danglingEnd ? " [dangling]" : "";
  return `${JSON.stringify(e.from)} [${e.fromPort}] -> ${JSON.stringify(e.to)} [${e.toPort}]${lbl}${ref} (${e.start.x},${e.start.y})->(${e.end.x},${e.end.y})${status}`;
}

export function formatDiagramReport(
  container,
  { maxShapes = 80, maxEdges = 60, includePorts = true } = {}
) {
  const shapes = container?.shapes || [];
  const rawEdges = container?.edges || [];
  const topology =
    rawEdges.length && rawEdges[0].from !== undefined
      ? { edges: rawEdges }
      : analyzeDiagramTopology(shapes, rawEdges);
  const edges = topology.edges;
  const audit = container?.audit || auditDiagramLayout(shapes, edges, container?.rect || null);

  const lines = [];
  const title = container?.label || container?.role || "svg-diagram";
  const bounds = container?.rect ? formatBounds(container.rect) : "";
  lines.push(`Diagram ${JSON.stringify(title)} ${bounds} | shapes=${shapes.length}, edges=${edges.length}`.trim());
  lines.push(
    `Layout Audit: overlaps=${audit.overlaps.length}, clipped=${audit.clipped.length}, dangling=${audit.danglingEdges.length}, unlabeled=${audit.unlabeledShapes.length}, isolated=${audit.isolatedShapes.length}`
  );
  for (const w of collectAuditWarnings(audit, 15)) {
    lines.push(`  - ${w}`);
  }

  lines.push(`Shapes (${shapes.length}):`);
  for (let i = 0; i < Math.min(shapes.length, maxShapes); i++) {
    const s = shapes[i];
    const kind = s.shapeKind || s.kind || "shape";
    const refPart = s.ref ? ` [ref=${s.ref}]` : "";
    const lblPart = s.label ? ` ${JSON.stringify(s.label)}` : " (unlabeled)";
    let line = `  - ${kind}${lblPart}${refPart} ${formatBounds(s)}`;
    if (includePorts) {
      const p = computeShapePorts(s);
      line += ` ports: T(${p.T.x},${p.T.y}) B(${p.B.x},${p.B.y}) L(${p.L.x},${p.L.y}) R(${p.R.x},${p.R.y})`;
    }
    lines.push(line);
  }
  if (shapes.length > maxShapes) {
    lines.push(`  ... (+${shapes.length - maxShapes} more shapes)`);
  }

  lines.push(`Edges (${edges.length}):`);
  for (let i = 0; i < Math.min(edges.length, maxEdges); i++) {
    lines.push(`  - ${formatEdgeSummary(edges[i])}`);
  }
  if (edges.length > maxEdges) {
    lines.push(`  ... (+${edges.length - maxEdges} more edges)`);
  }

  return lines.join("\n");
}

export function formatContainerLines(containers) {
  const lines = [];
  for (const c of containers || []) {
    const labelPart = c.label ? ` ${JSON.stringify(c.label)}` : "";
    const refPart = c.ref ? ` [ref=${c.ref}]` : "";
    lines.push(`- ${c.role}${labelPart}${refPart} ${formatBounds(c.rect)}`);
    if (c.audit) {
      const a = c.audit;
      lines.push(
        `  Audit: ${(c.shapes || []).length} shapes, ${(c.edges || []).length} edges | overlaps=${a.overlaps.length}, clipped=${a.clipped.length}, dangling=${a.danglingEdges.length}, unlabeled=${a.unlabeledShapes.length}, isolated=${a.isolatedShapes.length}`
      );
      for (const w of collectAuditWarnings(a, 5)) {
        lines.push(`    - ${w}`);
      }
    }
    for (const s of c.shapes || []) {
      const sLabel = s.label ? ` ${JSON.stringify(s.label)}` : "";
      const sRef = s.ref ? ` [ref=${s.ref}]` : "";
      lines.push(`  - ${s.role || "svg-shape"}${sLabel}${sRef} ${formatBounds(s)}`);
    }
    if (Array.isArray(c.edges) && c.edges.length) {
      lines.push(`  Edges (${c.edges.length}):`);
      for (const e of c.edges.slice(0, 30)) {
        lines.push(`    - ${formatEdgeSummary(e)}`);
      }
      if (c.edges.length > 30) {
        lines.push(`    ... (+${c.edges.length - 30} more edges)`);
      }
    }
    for (const tLine of c.textLines || []) {
      lines.push(`  ${tLine}`);
    }
  }
  return lines;
}

// ---- Canvas Text & Spreadsheet Grid Parsing (Pure) -----------------------

export function indexToColLetters(idx) {
  let n = Math.max(0, Number(idx) || 0);
  let out = "";
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

export function colLettersToIndex(col) {
  const s = String(col || "").trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(s)) return -1;
  let val = 0;
  for (let i = 0; i < s.length; i++) {
    val = val * 26 + (s.charCodeAt(i) - 64);
  }
  return val - 1;
}

export function clusterCanvasTextToRows(items, { rowTol = 8, dedupeTol = 4, maxItems = 300 } = {}) {
  const clean = [];
  for (const raw of items || []) {
    const text = String(raw?.text || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const x = Math.round(Number(raw.x) || 0);
    const y = Math.round(Number(raw.y) || 0);
    const at = Number(raw.at) || 0;
    const existingIdx = clean.findIndex(
      (k) => Math.abs(k.x - x) <= dedupeTol && Math.abs(k.y - y) <= dedupeTol
    );
    if (existingIdx >= 0) {
      if (at >= clean[existingIdx].at) {
        clean[existingIdx] = { text, x, y, at };
      }
    } else {
      clean.push({ text, x, y, at });
    }
  }

  clean.sort((a, b) => (a.y !== b.y ? a.y - b.y : a.x - b.x));
  const capped = clean.slice(0, maxItems);

  const rows = [];
  for (const item of capped) {
    const row = rows.find((r) => Math.abs(r.y - item.y) <= rowTol);
    if (row) {
      row.items.push({ text: item.text, x: item.x, y: item.y });
    } else {
      rows.push({ y: item.y, items: [{ text: item.text, x: item.x, y: item.y }] });
    }
  }
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    const estWidth = (s) => {
      let w = 0;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        w += s.charCodeAt(i) > 127 ? 14 : /[MW@mw]/.test(ch) ? 10 : 8;
      }
      return w;
    };
    const merged = [];
    for (const item of row.items) {
      const prev = merged[merged.length - 1];
      if (prev && (prev._glyphRun || prev.text.length <= 2) && item.text.length <= 2) {
        const prevEnd = prev.x + estWidth(prev.text);
        const gap = item.x - prevEnd;
        if (gap >= -4 && gap <= 12) {
          prev.text += item.text;
          prev._glyphRun = true;
          continue;
        }
      }
      merged.push({ text: item.text, x: item.x, y: item.y, _glyphRun: item.text.length <= 2 });
    }
    row.items = merged.map(({ text, x, y }) => ({ text, x, y }));
  }
  return rows;
}

export function detectSpreadsheetGrid(rows) {
  if (!Array.isArray(rows) || rows.length < 3) {
    return { isGrid: false };
  }

  // Locate column header row (sequential/strictly increasing A, B, C...) among early rows
  let colHeaderRowIdx = -1;
  let colHeaders = [];
  for (let i = 0; i < Math.min(rows.length, 6); i++) {
    const cols = [];
    for (const it of rows[i].items || []) {
      const idx = colLettersToIndex(it.text);
      if (idx >= 0 && /^[A-Z]{1,2}$/.test(it.text)) {
        cols.push({ label: it.text, colIdx: idx, x: it.x, y: it.y });
      }
    }
    if (cols.length >= 2) {
      // Keep strictly increasing column sequence
      const seq = [cols[0]];
      for (let j = 1; j < cols.length; j++) {
        const prev = seq[seq.length - 1];
        if (cols[j].colIdx > prev.colIdx && cols[j].x > prev.x + 12) {
          seq.push(cols[j]);
        }
      }
      if (seq.length >= 2 && seq[0].colIdx <= 5) {
        colHeaderRowIdx = i;
        colHeaders = seq;
        break;
      }
    }
  }

  if (colHeaderRowIdx < 0 || colHeaders.length < 2) {
    return { isGrid: false };
  }

  const headerY = rows[colHeaderRowIdx].y;
  const colSpan =
    colHeaders.length >= 2 ? Math.max(20, colHeaders[1].x - colHeaders[0].x) : 80;
  const maxHeaderRowX = colHeaders[0].x - Math.min(20, Math.round(colSpan * 0.2));

  // Locate sequential integer row headers along the left margin below headerY
  const rowHeaders = [];
  for (let i = colHeaderRowIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.y <= headerY + 6) continue;
    const candidates = r.items.filter(
      (it) => /^\d{1,5}$/.test(it.text) && it.x <= maxHeaderRowX
    );
    if (candidates.length) {
      const rh = candidates[0];
      const num = Number(rh.text);
      const prev = rowHeaders[rowHeaders.length - 1];
      if (!prev || (num > prev.rowNum && num - prev.rowNum <= 50)) {
        rowHeaders.push({ rowNum: num, x: rh.x, y: r.y });
      }
    }
  }

  if (rowHeaders.length < 2) {
    return { isGrid: false };
  }

  const minInteriorX = Math.max(...rowHeaders.map((r) => r.x)) + 6;
  const maxColTol = Math.max(40, Math.round(colSpan * 0.75));
  const rowGap =
    rowHeaders.length >= 2 ? Math.max(14, rowHeaders[1].y - rowHeaders[0].y) : 22;
  const maxRowTol = Math.max(14, Math.round(rowGap * 0.75));

  const rowMap = new Map();
  for (const rh of rowHeaders) {
    rowMap.set(rh.rowNum, new Map());
  }

  for (let i = colHeaderRowIdx + 1; i < rows.length; i++) {
    const r = rows[i];
    if (r.y <= headerY + 6) continue;

    // Nearest row header
    let bestRow = null;
    let bestRowDist = Infinity;
    for (const rh of rowHeaders) {
      const d = Math.abs(r.y - rh.y);
      if (d < bestRowDist) {
        bestRowDist = d;
        bestRow = rh;
      }
    }
    if (!bestRow || bestRowDist > maxRowTol) continue;

    for (const it of r.items) {
      if (it.x <= minInteriorX) continue;
      let bestCol = null;
      let bestColDist = Infinity;
      for (const ch of colHeaders) {
        const d = Math.abs(it.x - ch.x);
        if (d < bestColDist) {
          bestColDist = d;
          bestCol = ch;
        }
      }
      if (!bestCol || bestColDist > maxColTol) continue;

      const cellRef = `${bestCol.label}${bestRow.rowNum}`;
      const cells = rowMap.get(bestRow.rowNum);
      const prevCell = cells.get(bestCol.colIdx);
      if (prevCell) {
        prevCell.text = `${prevCell.text} ${it.text}`;
      } else {
        cells.set(bestCol.colIdx, {
          cell: cellRef,
          text: it.text,
          x: it.x,
          y: it.y,
        });
      }
    }
  }

  const mappedRows = [];
  for (const rh of rowHeaders) {
    const cellEntries = [...rowMap.get(rh.rowNum).entries()]
      .sort((a, b) => a[0] - b[0])
      .map((e) => e[1]);
    if (cellEntries.length > 0) {
      mappedRows.push({ rowNum: rh.rowNum, y: rh.y, cells: cellEntries });
    }
  }

  return {
    isGrid: true,
    cols: colHeaders.map((c) => c.label),
    rows: mappedRows,
  };
}

export function formatCanvasTextLines(
  canvasEntry,
  { maxLines = 50, includeCoords = true } = {}
) {
  const rows = clusterCanvasTextToRows(canvasEntry?.items || []);
  if (!rows.length) return [];

  const grid = detectSpreadsheetGrid(rows);
  const lines = [];
  if (grid.isGrid) {
    if (!grid.rows.length) {
      lines.push(`Spreadsheet headers detected (${grid.cols.join(", ")}); no visible cell text yet.`);
    } else {
      for (const r of grid.rows) {
        const parts = r.cells.map((c) =>
          includeCoords
            ? `${c.cell}=${JSON.stringify(c.text)} @(${c.x},${c.y})`
            : `${c.cell}=${JSON.stringify(c.text)}`
        );
        lines.push(`Row ${r.rowNum}: ${parts.join(" | ")}`);
      }
    }
  } else {
    for (const r of rows) {
      const parts = r.items.map((it) =>
        includeCoords
          ? `${JSON.stringify(it.text)} @(${it.x},${it.y})`
          : JSON.stringify(it.text)
      );
      lines.push(`y=${r.y}: ${parts.join(" | ")}`);
    }
  }

  if (lines.length > maxLines) {
    const extra = lines.length - maxLines;
    return [...lines.slice(0, maxLines), `... (+${extra} more lines)`];
  }
  return lines;
}

export function parseTsvToGrid(tsv, { maxRows = 120, maxCols = 40 } = {}) {
  const src = String(tsv || "");
  if (!src.trim()) {
    return { rowCount: 0, colCount: 0, rows: [], formattedLines: [] };
  }

  const table = [];
  let row = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
    } else if (ch === "\t") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (src[i + 1] === "\n") i++;
      row.push(cell);
      table.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      table.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    table.push(row);
  }

  const parsedRows = [];
  let maxUsedCols = 0;
  for (let rIdx = 0; rIdx < table.length && rIdx < maxRows; rIdx++) {
    const cols = table[rIdx];
    const cells = [];
    for (let cIdx = 0; cIdx < cols.length && cIdx < maxCols; cIdx++) {
      const val = cols[cIdx].replace(/\s+/g, " ").trim();
      if (val) {
        cells.push({ cell: `${indexToColLetters(cIdx)}${rIdx + 1}`, text: val });
        if (cIdx + 1 > maxUsedCols) maxUsedCols = cIdx + 1;
      }
    }
    if (cells.length) {
      parsedRows.push({ rowNum: rIdx + 1, cells });
    }
  }

  const formattedLines = parsedRows.map(
    (r) => `Row ${r.rowNum}: ${r.cells.map((c) => `${c.cell}=${JSON.stringify(c.text)}`).join(" | ")}`
  );
  if (table.length > maxRows) {
    formattedLines.push(`... (+${table.length - maxRows} more rows)`);
  }

  return {
    rowCount: table.length,
    colCount: maxUsedCols,
    rows: parsedRows,
    formattedLines,
  };
}

// ---- Main-World Instrumentation Scripts (Trusted Extension Internals) ----

export const INSTALL_CANVAS_TEXT_HOOK_JS = `(() => {
  if (globalThis.__bmcpCanvasTextHooked) return true;
  globalThis.__bmcpCanvasTextHooked = true;

  const MAX_ITEMS_PER_CANVAS = 600;
  const store = globalThis.__bmcpCanvasTextStore || new WeakMap();
  globalThis.__bmcpCanvasTextStore = store;

  const getMap = (canvas) => {
    if (!canvas) return null;
    let m = store.get(canvas);
    if (!m) {
      m = new Map();
      store.set(canvas, m);
    }
    return m;
  };

  const transformPt = (m, x, y) => ({
    px: m.a * x + m.c * y + m.e,
    py: m.b * x + m.d * y + m.f,
  });

  const recordText = (ctx, text, x, y) => {
    try {
      const str = String(text ?? "").replace(/\\s+/g, " ").trim();
      if (!str || !ctx || !ctx.canvas) return;
      const m = typeof ctx.getTransform === "function"
        ? ctx.getTransform()
        : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
      const { px, py } = transformPt(m, Number(x) || 0, Number(y) || 0);
      if (!Number.isFinite(px) || !Number.isFinite(py)) return;
      const map = getMap(ctx.canvas);
      const key = Math.round(px / 4) + ":" + Math.round(py / 4);
      if (map.has(key)) map.delete(key);
      map.set(key, { text: str.slice(0, 200), px, py, at: Date.now() });
      while (map.size > MAX_ITEMS_PER_CANVAS) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
      }
    } catch {}
  };

  const clearRegion = (ctx, x, y, w, h, fullThreshold) => {
    try {
      const canvas = ctx && ctx.canvas;
      if (!canvas) return;
      const map = store.get(canvas);
      if (!map || !map.size) return;
      const m = typeof ctx.getTransform === "function"
        ? ctx.getTransform()
        : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
      const p1 = transformPt(m, Number(x) || 0, Number(y) || 0);
      const p2 = transformPt(m, (Number(x) || 0) + (Number(w) || 0), (Number(y) || 0) + (Number(h) || 0));
      const minX = Math.min(p1.px, p2.px);
      const maxX = Math.max(p1.px, p2.px);
      const minY = Math.min(p1.py, p2.py);
      const maxY = Math.max(p1.py, p2.py);
      const rw = maxX - minX;
      const rh = maxY - minY;
      const cw = canvas.width || 1;
      const ch = canvas.height || 1;
      if (rw * rh >= cw * ch * fullThreshold) {
        map.clear();
        return;
      }
      for (const [k, v] of map) {
        if (v.px >= minX - 2 && v.px <= maxX + 2 && v.py >= minY - 4 && v.py <= maxY + 4) {
          map.delete(k);
        }
      }
    } catch {}
  };

  const proto = globalThis.CanvasRenderingContext2D && CanvasRenderingContext2D.prototype;
  if (proto) {
    const origFillText = proto.fillText;
    proto.fillText = function(text, x, y, maxWidth) {
      recordText(this, text, x, y);
      return arguments.length >= 4
        ? origFillText.call(this, text, x, y, maxWidth)
        : origFillText.call(this, text, x, y);
    };

    const origStrokeText = proto.strokeText;
    proto.strokeText = function(text, x, y, maxWidth) {
      recordText(this, text, x, y);
      return arguments.length >= 4
        ? origStrokeText.call(this, text, x, y, maxWidth)
        : origStrokeText.call(this, text, x, y);
    };

    const origClearRect = proto.clearRect;
    proto.clearRect = function(x, y, w, h) {
      clearRegion(this, x, y, w, h, 0.5);
      return origClearRect.call(this, x, y, w, h);
    };

    const origFillRect = proto.fillRect;
    proto.fillRect = function(x, y, w, h) {
      try {
        const fs = String(this.fillStyle || "").toLowerCase();
        const isTranslucent = (this.globalAlpha !== undefined && this.globalAlpha < 0.85) ||
          (fs.startsWith("rgba(") && /,\\s*0?\\.\\d+\\)$/.test(fs));
        if (!isTranslucent) {
          clearRegion(this, x, y, w, h, 0.8);
        }
      } catch {}
      return origFillRect.call(this, x, y, w, h);
    };

    const origDrawImage = proto.drawImage;
    proto.drawImage = function(img) {
      try {
        if (img && img.tagName === "CANVAS") {
          const srcMap = store.get(img);
          if (srcMap && srcMap.size && this.canvas) {
            let sx = 0, sy = 0, sw = img.width || 1, sh = img.height || 1;
            let dx = 0, dy = 0, dw = sw, dh = sh;
            if (arguments.length === 3) {
              dx = Number(arguments[1]) || 0;
              dy = Number(arguments[2]) || 0;
            } else if (arguments.length === 5) {
              dx = Number(arguments[1]) || 0;
              dy = Number(arguments[2]) || 0;
              dw = Number(arguments[3]) || sw;
              dh = Number(arguments[4]) || sh;
            } else if (arguments.length >= 9) {
              sx = Number(arguments[1]) || 0;
              sy = Number(arguments[2]) || 0;
              sw = Number(arguments[3]) || 1;
              sh = Number(arguments[4]) || 1;
              dx = Number(arguments[5]) || 0;
              dy = Number(arguments[6]) || 0;
              dw = Number(arguments[7]) || sw;
              dh = Number(arguments[8]) || sh;
            }
            const m = typeof this.getTransform === "function"
              ? this.getTransform()
              : { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
            const dstMap = getMap(this.canvas);
            for (const entry of srcMap.values()) {
              if (entry.px < sx || entry.px > sx + sw || entry.py < sy || entry.py > sy + sh) continue;
              const ux = dx + ((entry.px - sx) / (sw || 1)) * dw;
              const uy = dy + ((entry.py - sy) / (sh || 1)) * dh;
              const { px, py } = transformPt(m, ux, uy);
              const key = Math.round(px / 4) + ":" + Math.round(py / 4);
              dstMap.set(key, { text: entry.text, px, py, at: entry.at });
            }
            while (dstMap.size > MAX_ITEMS_PER_CANVAS) {
              const oldestKey = dstMap.keys().next().value;
              dstMap.delete(oldestKey);
            }
          }
        }
      } catch {}
      return origDrawImage.apply(this, arguments);
    };
  }

  globalThis.__bmcpReadCanvasText = () => {
    const out = [];
    const canvases = document.querySelectorAll("canvas");
    for (let i = 0; i < canvases.length; i++) {
      const c = canvases[i];
      const cs = getComputedStyle(c);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
      const r = c.getBoundingClientRect();
      if (r.width < 80 || r.height < 80) continue;
      if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
      const map = store.get(c);
      const sx = c.width > 0 ? r.width / c.width : 1;
      const sy = c.height > 0 ? r.height / c.height : 1;
      const items = [];
      if (map) {
        for (const v of map.values()) {
          const vx = Math.round(r.left + v.px * sx);
          const vy = Math.round(r.top + v.py * sy);
          if (vx >= r.left - 10 && vx <= r.right + 10 && vy >= r.top - 10 && vy <= r.bottom + 10) {
            items.push({ text: v.text, x: vx, y: vy, at: v.at });
          }
        }
      }
      out.push({
        index: i,
        id: c.id || "",
        ariaLabel: (c.getAttribute("aria-label") || c.id || "").trim(),
        rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        items,
      });
    }
    return out;
  };
  return true;
})()`;

export const START_COPY_CAPTURE_JS = `(() => {
  if (globalThis.__bmcpCopyCap) return true;
  const cap = { plain: "", html: "", source: "", active: true };
  const origSetData = DataTransfer.prototype.setData;
  const clip = navigator.clipboard;
  const origWriteText = clip && clip.writeText ? clip.writeText.bind(clip) : null;
  const origWrite = clip && clip.write ? clip.write.bind(clip) : null;

  DataTransfer.prototype.setData = function(type, data) {
    try {
      const t = String(type || "").toLowerCase();
      if (t === "text/plain" || t === "text") { cap.plain = String(data ?? ""); cap.source = "DataTransfer"; }
      else if (t === "text/html") { cap.html = String(data ?? ""); }
    } catch {}
    return origSetData.call(this, type, data);
  };

  if (clip && origWriteText) {
    try {
      clip.writeText = async (txt) => {
        cap.plain = String(txt ?? "");
        cap.source = "clipboard.writeText";
        return origWriteText(txt);
      };
    } catch {}
  }

  if (clip && origWrite) {
    try {
      clip.write = async (items) => {
        try {
          for (const item of items || []) {
            if (item && typeof item.getType === "function" && item.types && item.types.includes("text/plain")) {
              const blob = await item.getType("text/plain");
              cap.plain = await blob.text();
              cap.source = "clipboard.write";
            }
          }
        } catch {}
        return origWrite(items);
      };
    } catch {}
  }

  const onCopy = () => {
    if (cap.plain) return;
    try {
      const sel = globalThis.getSelection ? String(globalThis.getSelection()) : "";
      if (sel) {
        cap.plain = sel;
        cap.source = "selection";
        return;
      }
      const a = document.activeElement;
      if (a && typeof a.value === "string" && a.value.trim()) {
        cap.plain = a.value;
        cap.source = "activeElement";
      }
    } catch {}
  };
  document.addEventListener("copy", onCopy, false);

  globalThis.__bmcpCopyCap = {
    cap,
    restore() {
      DataTransfer.prototype.setData = origSetData;
      if (clip && origWriteText) { try { clip.writeText = origWriteText; } catch {} }
      if (clip && origWrite) { try { clip.write = origWrite; } catch {} }
      document.removeEventListener("copy", onCopy, false);
      delete globalThis.__bmcpCopyCap;
      return { plain: cap.plain, html: cap.html, source: cap.source };
    },
  };
  return true;
})()`;

export const FINISH_COPY_CAPTURE_JS = `(() => {
  if (!globalThis.__bmcpCopyCap) return { plain: "", html: "", source: "" };
  return globalThis.__bmcpCopyCap.restore();
})()`;

// Isolated-world DOM scanner: discovers visible <canvas>, [role="application"],
// and diagram <svg> containers plus inner SVG shapes, edges/endpoints & labels without touching page globals.
export const SCAN_CONTAINERS_JS = `(() => {
  const MAX_CONTAINERS = 10;
  const MAX_SHAPES_TOTAL = 120;
  const MAX_EDGES_TOTAL = 160;
  const els = [];
  const pushEl = (el) => {
    const idx = els.length;
    els.push(el);
    return idx;
  };
  const isVisible = (el, allowThin = false) => {
    if (!el || !el.getBoundingClientRect) return null;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return null;
    const r = el.getBoundingClientRect();
    if (allowThin ? Math.max(r.width, r.height) < 1 : (r.width < 0.5 || r.height < 0.5)) return null;
    if (r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) return null;
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  };
  const mapSvgPt = (ctm, px, py) => {
    if (!ctm) return { x: Math.round(px), y: Math.round(py) };
    return {
      x: Math.round(ctm.a * px + ctm.c * py + ctm.e),
      y: Math.round(ctm.b * px + ctm.d * py + ctm.f),
    };
  };

  const containers = [];
  const seenRoots = new Set();
  let totalShapes = 0;
  let totalEdges = 0;

  // 1. Visible large <canvas> elements
  for (const canvas of document.querySelectorAll("canvas")) {
    if (containers.length >= MAX_CONTAINERS) break;
    const rect = isVisible(canvas);
    if (!rect || rect.w < 80 || rect.h < 80) continue;
    seenRoots.add(canvas);
    const label = (canvas.getAttribute("aria-label") || canvas.id || "").trim();
    containers.push({
      role: "canvas",
      label,
      elIdx: pushEl(canvas),
      rect,
      shapes: [],
      edges: [],
      labels: [],
    });
  }

  // 2. [role="application"] and large diagram <svg> elements
  const rootCandidates = [
    ...document.querySelectorAll('[role="application"]'),
    ...document.querySelectorAll("svg"),
  ];

  for (const node of rootCandidates) {
    if (containers.length >= MAX_CONTAINERS) break;
    if (seenRoots.has(node)) continue;
    if (node.tagName.toLowerCase() === "svg" && node.closest('[role="application"]')) continue;
    const rect = isVisible(node);
    if (!rect || rect.w < 150 || rect.h < 120) continue;
    seenRoots.add(node);

    const isApp = node.getAttribute("role") === "application";
    const svg = isApp ? node.querySelector("svg") : node;
    const shapes = [];
    const edges = [];
    const labels = [];

    if (svg) {
      const shapeNodes = svg.querySelectorAll("rect, ellipse, circle, polygon, path, line, polyline");
      for (const sn of shapeNodes) {
        const tag = sn.tagName.toLowerCase();
        const cs = getComputedStyle(sn);
        const isEdge = tag === "line" || tag === "polyline" ||
          (tag === "path" && (cs.fill === "none" || cs.fill === "rgba(0, 0, 0, 0)"));

        if (isEdge) {
          if (totalEdges >= MAX_EDGES_TOTAL) continue;
          if (
            sn.closest("defs, marker") ||
            cs.stroke === "none" ||
            cs.stroke === "rgba(0, 0, 0, 0)" ||
            Number(cs.strokeOpacity) === 0 ||
            sn.getAttribute("stroke") === "none" ||
            sn.getAttribute("visibility") === "hidden"
          ) {
            continue;
          }
          const sr = isVisible(sn, true);
          if (!sr || Math.max(sr.w, sr.h) < 8) continue;
          if (sr.w >= rect.w * 0.94 && sr.h >= rect.h * 0.94) continue;

          let start = { x: Math.round(sr.x), y: Math.round(sr.y) };
          let end = { x: Math.round(sr.x + sr.w), y: Math.round(sr.y + sr.h) };
          try {
            const ctm = typeof sn.getScreenCTM === "function" ? sn.getScreenCTM() : null;
            if (typeof sn.getTotalLength === "function" && typeof sn.getPointAtLength === "function") {
              const total = sn.getTotalLength();
              if (!Number.isFinite(total) || total < 8) continue;
              const p0 = sn.getPointAtLength(0);
              const p1 = sn.getPointAtLength(total);
              start = mapSvgPt(ctm, p0.x, p0.y);
              end = mapSvgPt(ctm, p1.x, p1.y);
            } else if (tag === "line") {
              start = mapSvgPt(ctm, parseFloat(sn.getAttribute("x1") || "0"), parseFloat(sn.getAttribute("y1") || "0"));
              end = mapSvgPt(ctm, parseFloat(sn.getAttribute("x2") || "0"), parseFloat(sn.getAttribute("y2") || "0"));
            }
          } catch {}

          const cellGroup = sn.closest("g[data-cell-id]");
          const targetEl = cellGroup || sn;
          const cellId = cellGroup ? cellGroup.getAttribute("data-cell-id") || "" : "";
          let inlineLabel = "";
          if (cellGroup) {
            inlineLabel = (cellGroup.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
          }
          edges.push({
            role: "svg-edge",
            kind: tag,
            cellId,
            x: sr.x,
            y: sr.y,
            w: sr.w,
            h: sr.h,
            start,
            end,
            label: inlineLabel,
            elIdx: pushEl(targetEl),
          });
          totalEdges++;
          continue;
        }

        if (totalShapes >= MAX_SHAPES_TOTAL) continue;
        const sr = isVisible(sn);
        if (!sr || sr.w < 20 || sr.h < 16) continue;
        if (sr.w >= rect.w * 0.94 && sr.h >= rect.h * 0.94) continue;
        if (cs.fill === "none" && cs.stroke === "none" && !sn.closest("g[data-cell-id]")) continue;
        const rx = parseFloat(sn.getAttribute("rx") || "0");
        const shapeKind = tag === "rect" && rx > 0 ? "rounded-rect" : tag;
        const cellGroup = sn.closest("g[data-cell-id]");
        const targetEl = cellGroup || sn;
        const cellId = cellGroup ? cellGroup.getAttribute("data-cell-id") || "" : "";
        let inlineLabel = "";
        if (cellGroup) {
          inlineLabel = (cellGroup.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
        }
        shapes.push({
          role: "svg-shape",
          kind: tag,
          shapeKind,
          fill: cs.fill || "",
          stroke: cs.stroke || "",
          cellId,
          x: sr.x,
          y: sr.y,
          w: sr.w,
          h: sr.h,
          label: inlineLabel,
          elIdx: pushEl(targetEl),
        });
        totalShapes++;
      }

      for (const ln of svg.querySelectorAll("foreignObject, text")) {
        if (ln.tagName.toLowerCase() === "text" && ln.closest("foreignObject")) continue;
        const lr = isVisible(ln);
        if (!lr) continue;
        const txt = (ln.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
        if (!txt) continue;
        labels.push({ x: lr.x, y: lr.y, w: lr.w, h: lr.h, text: txt });
      }
    }

    const label = (node.getAttribute("aria-label") || node.getAttribute("title") || node.id || "").trim();
    containers.push({
      role: isApp ? "app-canvas" : "svg-canvas",
      label,
      elIdx: pushEl(node),
      rect,
      shapes,
      edges,
      labels,
    });
  }

  globalThis.__bmcpCanvasScanEls = els;
  return containers;
})()`;
