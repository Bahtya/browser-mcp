// Accessibility-tree snapshot with stable element refs (e1, e2, ...) and cross-origin iframe stitching.

import { ensureCanvasTextHook, evaluate, fault, read, readMain, resolve, send, sleep } from "./cdp.js";
import {
  READ_EDITOR_STATE_JS,
  SCAN_UI_HINTS_JS,
  formatEditorStateLine,
} from "./editor.js";
import {
  SCAN_CONTAINERS_JS,
  analyzeDiagramTopology,
  associateLabelsToShapes,
  auditDiagramLayout,
  dedupeEdges,
  dedupeShapes,
  formatBounds,
  formatCanvasTextLines,
  formatContainerLines,
} from "./canvas.js";

const INTERACTIVE = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "combobox",
  "listbox", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "tab",
  "switch", "slider", "spinbutton", "treeitem", "textarea", "ComboBox",
  "PopUpButton", "MenuListPopup", "DisclosureTriangle", "columnheader",
]);

const TRANSPARENT = new Set([
  "generic", "none", "presentation", "GenericContainer", "Section", "LayoutTable",
  "LayoutTableRow", "LayoutTableCell", "Div", "Span", "Pre", "Abbr", "Ruby",
  "LabelText", "group", "Canvas", "superscript", "subscript", "emphasis", "strong",
  "paragraph", "Paragraph", "time", "mark", "code",
]);

const SKIP = new Set(["InlineTextBox", "LineBreak", "ListMarker"]);
const NAMED_MAX = 200;
const TEXT_MAX = 500;
const STATES = ["checked", "selected", "expanded", "pressed", "disabled", "required", "invalid", "focused", "readonly"];

const CLICKABLE_JS = `(() => {
  const inter = 'a,button,input,select,textarea,summary,label,[role],[contenteditable=""],[contenteditable="true"]';
  const out = [];
  const all = document.querySelectorAll('body *');
  for (let i = 0; i < all.length && out.length < 300; i++) {
    const el = all[i];
    if (el.closest(inter)) continue;
    const cs = getComputedStyle(el);
    if (cs.cursor !== 'pointer' && !el.hasAttribute('onclick')) continue;
    const p = el.parentElement;
    if (p && p !== document.body && getComputedStyle(p).cursor === 'pointer') continue;
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || cs.visibility === 'hidden') continue;
    out.push(el);
  }
  return out;
})()`;

async function clickables(t) {
  const tabId = t.tabId;
  const ids = new Set();
  try {
    const r = await evaluate(t, CLICKABLE_JS, "bmcp-snap");
    if (!r || !r.objectId) return ids;
    const props = await send(tabId, "Runtime.getProperties", { objectId: r.objectId, ownProperties: true });
    await Promise.all(
      props.result
        .filter((p) => /^\d+$/.test(p.name) && p.value && p.value.objectId)
        .map(async (p) => {
          try {
            const d = await send(tabId, "DOM.describeNode", { objectId: p.value.objectId });
            ids.add(d.node.backendNodeId);
          } catch {}
        })
    );
  } catch {} finally {
    send(tabId, "Runtime.releaseObjectGroup", { objectGroup: "bmcp-snap" }).catch(() => {});
  }
  return ids;
}

async function scanUiHints(t) {
  const tabId = t.tabId;
  const hints = new Map();
  try {
    const meta = await read(t, SCAN_UI_HINTS_JS).catch(() => []);
    if (!Array.isArray(meta) || !meta.length) return hints;
    const arrObj = await evaluate(t, "globalThis.__bmcpUiHintEls", "bmcp-hints");
    if (!arrObj || !arrObj.objectId) return hints;
    const props = await send(tabId, "Runtime.getProperties", {
      objectId: arrObj.objectId,
      ownProperties: true,
    });
    const byIdx = new Map();
    await Promise.all(
      props.result
        .filter((p) => /^\d+$/.test(p.name) && p.value && p.value.objectId)
        .map(async (p) => {
          try {
            const d = await send(tabId, "DOM.describeNode", { objectId: p.value.objectId });
            byIdx.set(Number(p.name), d.node.backendNodeId);
          } catch {}
        })
    );
    for (const item of meta) {
      const backend = byIdx.get(item.index);
      if (backend && (item.hint || item.active)) {
        hints.set(backend, { hint: item.hint || "", active: Boolean(item.active) });
      }
    }
  } catch {} finally {
    await read(t, "delete globalThis.__bmcpUiHintEls").catch(() => {});
    send(tabId, "Runtime.releaseObjectGroup", { objectGroup: "bmcp-hints" }).catch(() => {});
  }
  return hints;
}

async function frames(t) {
  const out = new Map();
  const done = new Set();
  let left = 30;
  const readFrame = async (sid, depth) => {
    if (depth > 4) return;
    let tree;
    try {
      tree = (await send(t.tabId, "Page.getFrameTree", {}, sid)).frameTree;
    } catch {
      return;
    }
    const kids = [];
    (function walk(f) {
      for (const c of f.childFrames || []) {
        kids.push(c.frame);
        walk(c);
      }
    })(tree);
    for (const [, v] of t.frameOf) {
      if ((v.parent || undefined) === sid && !kids.some((k) => k.id === v.frame)) {
        kids.push({ id: v.frame });
      }
    }
    await Promise.all(
      kids.map(async (f) => {
        if (done.has(f.id)) return;
        let owner;
        try {
          owner = (await send(t.tabId, "DOM.getFrameOwner", { frameId: f.id }, sid)).backendNodeId;
        } catch {
          return;
        }
        if (done.has(f.id) || left <= 0) return;
        done.add(f.id);
        left--;
        const key = (sid || "") + ":" + owner;
        const own = t.children.get(f.id);
        try {
          if (own) {
            const { nodes } = await send(t.tabId, "Accessibility.getFullAXTree", {}, own);
            out.set(key, { nodes, sid: own, frame: f.id });
            await readFrame(own, depth + 1);
          } else {
            const { nodes } = await send(t.tabId, "Accessibility.getFullAXTree", { frameId: f.id }, sid);
            out.set(key, { nodes, sid, frame: f.id });
            await readFrame(sid, depth + 1);
          }
        } catch {
          out.set(key, null);
        }
      })
    );
  };
  await readFrame(undefined, 0);
  return out;
}

function prop(n, name) {
  const p = (n.properties || []).find((x) => x.name === name);
  return p && p.value ? p.value.value : undefined;
}

function clean(s, max) {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

function refFor(t, sid, backend, docKey) {
  if (t.doc !== docKey) {
    t.refs.clear();
    t.keys.clear();
    t.next = 1;
    t.doc = docKey;
  }
  const key = (sid || "") + ":" + backend;
  let ref = t.keys.get(key);
  if (!ref) {
    ref = "e" + t.next++;
    t.keys.set(key, ref);
  }
  return ref;
}

async function scanCanvasContainers(t, opts = {}) {
  const tabId = t.tabId;
  const results = [];
  try {
    if (opts.canvasText) {
      await ensureCanvasTextHook(t);
    }
    const meta = await read(t, SCAN_CONTAINERS_JS);
    if (!Array.isArray(meta) || !meta.length) return results;

    let canvasTextList = await readMain(
      t,
      "globalThis.__bmcpReadCanvasText ? globalThis.__bmcpReadCanvasText() : []"
    ).catch(() => []);

    if (
      opts.canvasText &&
      meta.some((c) => c.role === "canvas") &&
      Array.isArray(canvasTextList) &&
      canvasTextList.every((c) => !c.items || !c.items.length)
    ) {
      await readMain(t, "window.dispatchEvent(new Event('resize')); true").catch(() => {});
      await sleep(250);
      canvasTextList = await readMain(
        t,
        "globalThis.__bmcpReadCanvasText ? globalThis.__bmcpReadCanvasText() : []"
      ).catch(() => []);
    }

    const arrObj = await evaluate(t, "globalThis.__bmcpCanvasScanEls", "bmcp-canvas");
    const backendIds = new Map();
    if (arrObj && arrObj.objectId) {
      const props = await send(tabId, "Runtime.getProperties", {
        objectId: arrObj.objectId,
        ownProperties: true,
      });
      await Promise.all(
        props.result
          .filter((p) => /^\d+$/.test(p.name) && p.value && p.value.objectId)
          .map(async (p) => {
            try {
              const d = await send(tabId, "DOM.describeNode", { objectId: p.value.objectId });
              backendIds.set(Number(p.name), d.node.backendNodeId);
            } catch {}
          })
      );
    }

    const canvasMatch = (c) => {
      if (!Array.isArray(canvasTextList) || !canvasTextList.length) return null;
      return canvasTextList.find(
        (ct) =>
          Math.abs((ct.rect?.x ?? -999) - c.rect.x) <= 6 &&
          Math.abs((ct.rect?.y ?? -999) - c.rect.y) <= 6
      );
    };

    for (const c of meta) {
      const nonEdgeShapes = (c.shapes || []).filter((s) => s.role !== "svg-edge");
      const labeled = associateLabelsToShapes(nonEdgeShapes, c.labels || []);
      const deduped = dedupeShapes(labeled, c.rect);
      const dedupedEdges = dedupeEdges(c.edges || []);
      let textLines = [];
      if (c.role === "canvas") {
        const matched = canvasMatch(c);
        if (matched && Array.isArray(matched.items) && matched.items.length) {
          textLines = formatCanvasTextLines(matched, { maxLines: 25, includeCoords: true });
        }
      }
      results.push({
        role: c.role,
        label: c.label || "",
        backend: backendIds.get(c.elIdx) || null,
        rect: c.rect,
        textLines,
        edges: dedupedEdges.map((e) => ({
          ...e,
          backend: backendIds.get(e.elIdx) || null,
        })),
        shapes: deduped.map((s) => ({
          ...s,
          role: s.role || "svg-shape",
          backend: backendIds.get(s.elIdx) || null,
        })),
      });
    }
  } catch {} finally {
    await read(t, "delete globalThis.__bmcpCanvasScanEls").catch(() => {});
    send(tabId, "Runtime.releaseObjectGroup", { objectGroup: "bmcp-canvas" }).catch(() => {});
  }
  return results;
}

export async function take(t, opts = {}) {
  const [{ nodes }, subframes, pointerIds, uiHints, containers, editorState] = await Promise.all([
    send(t.tabId, "Accessibility.getFullAXTree"),
    frames(t),
    clickables(t),
    opts.ref ? Promise.resolve(new Map()) : scanUiHints(t),
    opts.ref ? Promise.resolve([]) : scanCanvasContainers(t, { canvasText: opts.canvasText }),
    opts.editorState ? read(t, READ_EDITOR_STATE_JS).catch(() => null) : Promise.resolve(null),
  ]);
  const doc = nodes.find((n) => !n.parentId) || nodes[0];
  const docKey = doc ? `${doc.backendDOMNodeId || ""}:${(doc.name && doc.name.value) || ""}` : "";
  const seen = new Map();
  let rootOnly = null;
  if (opts.ref) {
    const target = t.refs.get(opts.ref);
    if (!target) {
      throw fault("STALE_REF", `${opts.ref} is not on this page anymore (call snapshot again).`);
    }
    rootOnly = target;
  }

  let count = 0;
  let interactive = 0;
  let totalChars = 0;
  const maxChars = opts.maxChars || 60000;
  let truncated = false;
  const lines = [];

  const renderTree = (treeNodes, sid, frameId, startNode, depth) => {
    const byId = new Map(treeNodes.map((n) => [n.nodeId, n]));
    const root = startNode || treeNodes.find((n) => !n.parentId) || treeNodes[0];
    if (!root) return;

    const visit = (node, d) => {
      if (truncated || !node) return;
      const role = node.role ? node.role.value : "";
      if (node.ignored || SKIP.has(role)) {
        for (const cid of node.childIds || []) visit(byId.get(cid), d);
        return;
      }

      if (role === "Iframe" && node.backendDOMNodeId) {
        const key = (sid || "") + ":" + node.backendDOMNodeId;
        const sub = subframes.get(key);
        const name = clean(node.name && node.name.value, NAMED_MAX);
        const pad = "  ".repeat(d);
        if (sub === null) {
          lines.push(`${pad}- iframe${name ? ` ${JSON.stringify(name)}` : ""} [unreadable]`);
          return;
        }
        if (sub && sub.nodes && sub.nodes.length) {
          lines.push(`${pad}- iframe${name ? ` ${JSON.stringify(name)}` : ""}:`);
          renderTree(sub.nodes, sub.sid, sub.frame, null, d + 1);
          return;
        }
      }

      const rawName = node.name ? node.name.value : "";
      const name = clean(rawName, role === "StaticText" ? TEXT_MAX : NAMED_MAX);
      const isClickable = !sid && node.backendDOMNodeId && pointerIds.has(node.backendDOMNodeId);
      const effectiveRole = isClickable && TRANSPARENT.has(role) ? "clickable" : role;
      const actionable = INTERACTIVE.has(effectiveRole) || Boolean(isClickable);

      const show =
        !TRANSPARENT.has(effectiveRole) ||
        effectiveRole === "clickable" ||
        (effectiveRole === "StaticText" && name && !opts.interactive);

      const isHeading = effectiveRole === "heading";
      const keepInInteractive = actionable || isHeading;

      let line = "";
      if (show && (!opts.interactive || keepInInteractive)) {
        const parts = [`${"  ".repeat(d)}- ${effectiveRole}`];
        const uiHint = node.backendDOMNodeId ? uiHints.get(node.backendDOMNodeId) : null;
        if (name) parts.push(JSON.stringify(name));
        else if (uiHint && uiHint.hint && actionable) parts.push(`[hint=${JSON.stringify(uiHint.hint)}]`);
        if (effectiveRole === "heading") {
          const lvl = prop(node, "level");
          if (lvl) parts.push(`[level=${lvl}]`);
        }
        const val = node.value && node.value.value !== undefined ? clean(node.value.value, 120) : "";
        if (val && val !== name) parts.push(`value=${JSON.stringify(val)}`);
        let emittedActiveState = false;
        for (const st of STATES) {
          const sv = prop(node, st);
          if (sv === true || sv === "mixed") {
            parts.push(sv === "mixed" ? `[${st}=mixed]` : `[${st}]`);
            if (st === "pressed" || st === "checked" || st === "selected") emittedActiveState = true;
          }
        }
        if (uiHint && uiHint.active && !emittedActiveState) {
          parts.push("[active]");
        }
        if (actionable && node.backendDOMNodeId) {
          const ref = refFor(t, sid, node.backendDOMNodeId, docKey);
          seen.set(ref, {
            ref,
            backend: node.backendDOMNodeId,
            role: effectiveRole,
            name,
            sid,
            frame: frameId,
          });
          parts.push(`[ref=${ref}]`);
          count++;
          interactive++;
        } else if (node.backendDOMNodeId && effectiveRole === "RootWebArea") {
          count++;
        }
        line = parts.join(" ");
        totalChars += line.length + 1;
        if (totalChars > maxChars) {
          truncated = true;
          return;
        }
        lines.push(line);
      }

      const nextDepth = line ? d + 1 : d;
      for (const cid of node.childIds || []) {
        visit(byId.get(cid), nextDepth);
      }
    };

    visit(root, depth);
  };

  if (rootOnly) {
    const subTreeNodes = rootOnly.sid
      ? [...subframes.values()].find((s) => s && s.sid === rootOnly.sid)?.nodes || nodes
      : nodes;
    const start = subTreeNodes.find((n) => n.backendDOMNodeId === rootOnly.backend) || null;
    if (!start) {
      throw fault("STALE_REF", `${opts.ref} is not on this page anymore.`);
    }
    renderTree(subTreeNodes, rootOnly.sid, rootOnly.frame, start, 0);
  } else {
    renderTree(nodes, undefined, t.mainFrame, null, 0);
  }

  for (const [k, v] of seen) t.refs.set(k, v);

  if (opts.bounds && seen.size > 0 && !truncated) {
    const entries = [...seen.values()].slice(0, 60);
    const boundsMap = new Map();
    await Promise.all(
      entries.map(async (el) => {
        try {
          const box = await send(
            t.tabId,
            "DOM.getBoxModel",
            { backendNodeId: el.backend },
            el.sid
          );
          const b = box?.model?.border;
          if (b && b.length >= 8) {
            const xs = [b[0], b[2], b[4], b[6]];
            const ys = [b[1], b[3], b[5], b[7]];
            const x = Math.min(...xs);
            const y = Math.min(...ys);
            boundsMap.set(el.ref, {
              x,
              y,
              w: Math.max(0, Math.max(...xs) - x),
              h: Math.max(0, Math.max(...ys) - y),
            });
          }
        } catch {}
      })
    );
    for (let i = 0; i < lines.length; i++) {
      const m = /\[ref=(e\d+)\]/.exec(lines[i]);
      if (m && boundsMap.has(m[1])) {
        lines[i] += ` ${formatBounds(boundsMap.get(m[1]))}`;
      }
    }
  }

  if (containers.length && !truncated) {
    const resolvedContainers = containers.map((c) => {
      let cRef = null;
      if (c.backend) {
        cRef = refFor(t, undefined, c.backend, docKey);
        const entry = {
          ref: cRef,
          backend: c.backend,
          role: c.role,
          name: c.label,
          sid: undefined,
          frame: t.mainFrame,
          rect: c.rect,
        };
        seen.set(cRef, entry);
        t.refs.set(cRef, entry);
      }
      const shapes = (c.shapes || []).map((s) => {
        let sRef = null;
        if (s.backend) {
          sRef = refFor(t, undefined, s.backend, docKey);
          const entry = {
            ref: sRef,
            backend: s.backend,
            role: s.role || "svg-shape",
            name: s.label || "",
            sid: undefined,
            frame: t.mainFrame,
            rect: { x: s.x, y: s.y, w: s.w, h: s.h },
          };
          seen.set(sRef, entry);
          t.refs.set(sRef, entry);
          interactive++;
        }
        return { ...s, ref: sRef };
      });
      const edgesWithRefs = (c.edges || []).map((e) => {
        let eRef = null;
        if (e.backend) {
          eRef = refFor(t, undefined, e.backend, docKey);
          const entry = {
            ref: eRef,
            backend: e.backend,
            role: "svg-edge",
            name: e.label || "",
            sid: undefined,
            frame: t.mainFrame,
            rect: { x: e.x, y: e.y, w: e.w, h: e.h },
          };
          seen.set(eRef, entry);
          t.refs.set(eRef, entry);
        }
        return { ...e, ref: eRef };
      });
      if (c.role !== "canvas") {
        const topology = analyzeDiagramTopology(shapes, edgesWithRefs);
        const audit = auditDiagramLayout(shapes, topology.edges, c.rect);
        return { ...c, ref: cRef, shapes, edges: topology.edges, audit };
      }
      return { ...c, ref: cRef, shapes, edges: edgesWithRefs };
    });

    const containerLines = formatContainerLines(resolvedContainers);
    if (containerLines.length) {
      lines.push("", "Canvas / Diagram Containers:", ...containerLines);
    }
  }

  if (editorState && !truncated) {
    const editorLine = formatEditorStateLine(editorState);
    if (editorLine) {
      lines.push("", editorLine);
    }
  }

  if (truncated) {
    lines.push(`\n... (truncated at ${maxChars} characters; pass interactive: true or ref for a smaller slice)`);
  }
  return {
    text: lines.join("\n"),
    count: seen.size,
    interactive,
  };
}

export async function find(t, ref) {
  const el = t.refs.get(ref);
  if (!el) {
    throw fault(
      "STALE_REF",
      `Unknown ref "${ref}" on this page. Take a snapshot and use a ref from it.`
    );
  }
  try {
    const obj = await resolve(t, el.backend, { frame: el.frame, sid: el.sid }, "bmcp-check");
    if (!obj || !obj.objectId) {
      throw fault("STALE_REF", `${ref} is no longer in the DOM.`);
    }
    await send(t.tabId, "Runtime.releaseObjectGroup", { objectGroup: "bmcp-check" }).catch(() => {});
  } catch (e) {
    if (e.code === "STALE_REF") throw e;
    throw fault("STALE_REF", `${ref} is no longer attached to the page.`);
  }
  return el;
}
