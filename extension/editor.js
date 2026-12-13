// Rich-text paste engine (Markdown/HTML/Plain/Image with WPS/Word tables) +
// toolbar UI hint & read-only active editor state probes.

export const MAX_PASTE_CHARS = 500_000;
export const ALLOWED_PASTE_FORMATS = new Set(["auto", "plain", "markdown", "html", "image"]);
export const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function isSafeUrl(url, { allowImageData = false } = {}) {
  const s = String(url || "").trim();
  if (!s) return false;
  const normalized = s.replace(/[\u0000-\u0020\u007f]/g, "").toLowerCase();
  if (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:")
  ) {
    return false;
  }
  if (normalized.startsWith("data:")) {
    if (!allowImageData) return false;
    return /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(s.trim());
  }
  return /^(https?:\/\/|mailto:|\/|#)/i.test(s);
}

export function wrapClipboardHtmlFragment(innerHtml) {
  const html = String(innerHtml || "").trim();
  if (!html) return "";
  if (/<!--\s*StartFragment\s*-->/i.test(html)) {
    return html;
  }
  return `<html><body><!--StartFragment-->${html}<!--EndFragment--></body></html>`;
}

export function sanitizeHtmlForPaste(rawHtml) {
  let s = String(rawHtml || "");
  if (!s.trim()) return "";

  const pairedTags = ["script", "style", "iframe", "object", "embed", "svg", "math", "noscript", "form"];
  for (const tag of pairedTags) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi");
    s = s.replace(re, "");
    const selfRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, "gi");
    s = s.replace(selfRe, "");
  }
  s = s.replace(/<(meta|link|base)\b[^>]*\/?>/gi, "");

  // Strip inline event handlers like onclick="..." or onload='...' or onerror=foo
  s = s.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");

  // Sanitize href/src/action/formaction values
  s = s.replace(
    /\b(href|src|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (full, attr, dVal, sVal, uVal) => {
      const val = (dVal ?? sVal ?? uVal ?? "").trim();
      const allowImageData = attr.toLowerCase() === "src";
      if (isSafeUrl(val, { allowImageData })) {
        return `${attr}="${escapeHtml(val)}"`;
      }
      return `${attr}="#"`;
    }
  );

  return s.trim();
}

function renderInlineMarkdown(text) {
  const codeSpans = [];
  let s = String(text || "").replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = codeSpans.length;
    codeSpans.push(
      `<code style="background:#f1f5f9;padding:1px 4px;border-radius:3px;font-family:monospace;">${escapeHtml(code)}</code>`
    );
    return `\u0000CODE${idx}\u0000`;
  });

  const mediaSpans = [];
  // Images first: ![alt](url)
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, url) => {
    const idx = mediaSpans.length;
    if (isSafeUrl(url, { allowImageData: true })) {
      mediaSpans.push(
        `<img src="${escapeHtml(url.trim())}" alt="${escapeHtml(alt)}" style="max-width:100%;height:auto;" />`
      );
    } else {
      mediaSpans.push(escapeHtml(alt));
    }
    return `\u0000MEDIA${idx}\u0000`;
  });

  // Links: [label](url)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => {
    const idx = mediaSpans.length;
    if (isSafeUrl(url, { allowImageData: false })) {
      mediaSpans.push(`<a href="${escapeHtml(url.trim())}">${escapeHtml(label)}</a>`);
    } else {
      mediaSpans.push(escapeHtml(label));
    }
    return `\u0000MEDIA${idx}\u0000`;
  });

  s = escapeHtml(s);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/(^|[^_])_([^_\n]+)_(?!_)/g, "$1<em>$2</em>");

  s = s.replace(/\u0000MEDIA(\d+)\u0000/g, (_, i) => mediaSpans[Number(i)] || "");
  s = s.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => codeSpans[Number(i)] || "");
  return s;
}

function splitMarkdownTableRow(line) {
  let trimmed = String(line || "").trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (trimmed[i] === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableSeparatorRow(line) {
  const s = String(line || "").trim();
  if (!s.includes("|") && !/^:?-{2,}:?$/.test(s)) return null;
  const cells = splitMarkdownTableRow(s);
  if (!cells.length) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{2,}:?$/.test(cell)) return null;
    if (cell.startsWith(":") && cell.endsWith(":")) aligns.push("center");
    else if (cell.endsWith(":")) aligns.push("right");
    else aligns.push("left");
  }
  return aligns;
}

export function markdownToHtml(md) {
  const lines = String(md || "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  let i = 0;

  const isBlockStarter = (idx) => {
    if (idx >= lines.length) return true;
    const l = lines[idx];
    const t = l.trim();
    if (!t) return true;
    if (/^```/.test(t)) return true;
    if (/^#{1,6}\s+/.test(t)) return true;
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) return true;
    if (/^>\s?/.test(t)) return true;
    if (/^[-*+]\s+/.test(t)) return true;
    if (/^\d+\.\s+/.test(t)) return true;
    if (t.includes("|") && idx + 1 < lines.length && parseTableSeparatorRow(lines[idx + 1])) {
      return true;
    }
    return false;
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^```([^\s`]*)/.exec(trimmed);
    if (fenceMatch) {
      i++;
      const codeLines = [];
      while (i < lines.length && !/^```/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && /^```/.test(lines[i].trim())) i++;
      out.push(
        `<pre style="background:#f8fafc;border:1px solid #e2e8f0;padding:8px 12px;font-family:monospace;white-space:pre-wrap;"><code>${escapeHtml(
          codeLines.join("\n")
        )}</code></pre>`
      );
      continue;
    }

    // GFM Table
    if (trimmed.includes("|") && i + 1 < lines.length) {
      const aligns = parseTableSeparatorRow(lines[i + 1]);
      if (aligns) {
        const headers = splitMarkdownTableRow(trimmed);
        i += 2;
        const rows = [];
        while (i < lines.length) {
          const rt = lines[i].trim();
          if (!rt || !rt.includes("|")) break;
          if (/^#{1,6}\s+/.test(rt) || /^```/.test(rt)) break;
          rows.push(splitMarkdownTableRow(rt));
          i++;
        }
        const colCount = Math.max(headers.length, aligns.length);
        const ths = Array.from({ length: colCount }, (_, c) => {
          const align = aligns[c] || "left";
          const content = renderInlineMarkdown(headers[c] || "");
          return `<th style="background:#f3f4f6;font-weight:bold;border:1px solid #cbd5e1;padding:6px 10px;text-align:${align};">${content}</th>`;
        }).join("");
        const trs = rows
          .map((row) => {
            const tds = Array.from({ length: colCount }, (_, c) => {
              const align = aligns[c] || "left";
              const content = renderInlineMarkdown(row[c] || "");
              return `<td style="border:1px solid #cbd5e1;padding:6px 10px;text-align:${align};">${content}</td>`;
            }).join("");
            return `<tr>${tds}</tr>`;
          })
          .join("");
        out.push(
          `<table border="1" cellspacing="0" cellpadding="6" style="border-collapse:collapse;width:100%;margin:8px 0;"><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`
        );
        continue;
      }
    }

    // Heading
    const headMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headMatch) {
      const lvl = headMatch[1].length;
      out.push(`<h${lvl}>${renderInlineMarkdown(headMatch[2])}</h${lvl}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push("<hr/>");
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const qLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ""));
        i++;
      }
      out.push(
        `<blockquote style="border-left:3px solid #cbd5e1;padding-left:12px;color:#475569;margin:8px 0;"><p>${renderInlineMarkdown(
          qLines.join(" ")
        )}</p></blockquote>`
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInlineMarkdown(lines[i].trim().replace(/^[-*+]\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(`<li>${renderInlineMarkdown(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // Paragraph
    const pLines = [trimmed];
    i++;
    while (!isBlockStarter(i)) {
      pLines.push(lines[i].trim());
      i++;
    }
    out.push(`<p>${renderInlineMarkdown(pLines.join(" "))}</p>`);
  }

  return wrapClipboardHtmlFragment(out.join("\n"));
}

export function stripMarkdownToPlain(md) {
  const lines = String(md || "").replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("```")) continue;
    if (trimmed.includes("|") && i + 1 < lines.length && parseTableSeparatorRow(lines[i + 1])) {
      out.push(splitMarkdownTableRow(trimmed).join("\t"));
      i++;
      continue;
    }
    if (trimmed.includes("|") && parseTableSeparatorRow(trimmed)) continue;
    if (trimmed.includes("|") && i > 0 && out.length) {
      // Keep table body rows tab-delimited if directly adjacent
      const cells = splitMarkdownTableRow(trimmed);
      if (cells.length >= 2) {
        out.push(
          cells
            .map((c) =>
              c
                .replace(/\*\*([^*\n]+)\*\*/g, "$1")
                .replace(/__([^_\n]+)__/g, "$1")
                .replace(/`([^`\n]+)`/g, "$1")
            )
            .join("\t")
        );
        continue;
      }
    }
    let clean = lines[i]
      .replace(/^#{1,6}\s+/, "")
      .replace(/^>\s?/, "")
      .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/\*\*([^*\n]+)\*\*/g, "$1")
      .replace(/__([^_\n]+)__/g, "$1")
      .replace(/~~([^~\n]+)~~/g, "$1")
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1$2")
      .replace(/`([^`\n]+)`/g, "$1");
    out.push(clean);
  }
  return out.join("\n");
}

export function detectPasteFormat({ text, html, format, imageBase64 } = {}) {
  const f = String(format || "auto").trim().toLowerCase();
  if (!ALLOWED_PASTE_FORMATS.has(f)) {
    throw new Error(
      `BAD_ARGS: format must be one of: ${[...ALLOWED_PASTE_FORMATS].join(", ")}`
    );
  }
  if (f !== "auto") return f;
  if (imageBase64) return "image";
  if (typeof html === "string" && html.trim()) return "html";
  const t = String(text || "").replace(/\r\n?/g, "\n");
  if (!t.trim()) return "plain";
  const lines = t.split("\n");
  if (
    lines.some((l) => /^#{1,6}\s+\S/.test(l.trim())) ||
    lines.some((l) => /^```/.test(l.trim())) ||
    lines.some((l, idx) => l.includes("|") && idx + 1 < lines.length && parseTableSeparatorRow(lines[idx + 1])) ||
    /\*\*[^*\n]+\*\*/.test(t) ||
    lines.filter((l) => /^([-*+]|\d+\.)\s+\S/.test(l.trim())).length >= 2
  ) {
    return "markdown";
  }
  return "plain";
}

export function resolvePastePayload({
  text,
  html,
  format = "auto",
  imageBase64,
  imageMime,
  imageName,
} = {}) {
  const hasText = typeof text === "string" && text.length > 0;
  const hasHtml = typeof html === "string" && html.trim().length > 0;
  const hasImage = typeof imageBase64 === "string" && imageBase64.trim().length > 0;

  if (!hasText && !hasHtml && !hasImage) {
    throw new Error("BAD_ARGS: paste requires text, html, or imagePath");
  }
  if (hasText && text.length > MAX_PASTE_CHARS) {
    throw new Error(`BAD_ARGS: text exceeds ${MAX_PASTE_CHARS} characters`);
  }
  if (hasHtml && html.length > MAX_PASTE_CHARS) {
    throw new Error(`BAD_ARGS: html exceeds ${MAX_PASTE_CHARS} characters`);
  }

  let image = null;
  if (hasImage) {
    const mime = String(imageMime || "image/png").trim().toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(mime)) {
      throw new Error(
        `BAD_ARGS: unsupported image MIME "${mime}"; allowed: ${[...ALLOWED_IMAGE_MIMES].join(", ")}`
      );
    }
    const cleanB64 = imageBase64.replace(/\s+/g, "");
    const name = String(imageName || "image.png").trim() || "image.png";
    image = { base64: cleanB64, mime, name };
  }

  const resolvedFormat = detectPasteFormat({ text, html, format, imageBase64: image?.base64 });

  if (resolvedFormat === "image") {
    if (!image) {
      throw new Error('BAD_ARGS: format "image" requires imagePath or imageBase64');
    }
    const imgHtml = wrapClipboardHtmlFragment(
      `<img src="data:${image.mime};base64,${image.base64}" alt="${escapeHtml(
        image.name
      )}" style="max-width:100%;height:auto;" />`
    );
    return {
      format: "image",
      plain: hasText ? text : "",
      html: hasHtml ? wrapClipboardHtmlFragment(sanitizeHtmlForPaste(html)) : imgHtml,
      image,
    };
  }

  if (resolvedFormat === "html") {
    const safeHtml = sanitizeHtmlForPaste(hasHtml ? html : text || "");
    const plainFallback = hasText
      ? text
      : safeHtml
          .replace(/<\/(p|div|h[1-6]|li|tr|blockquote|pre)>/gi, "\n")
          .replace(/<br\s*\/?>/gi, "\n")
          .replace(/<t[hd][^>]*>/gi, "")
          .replace(/<\/t[hd]>/gi, "\t")
          .replace(/<[^>]+>/g, "")
          .trim();
    return {
      format: "html",
      plain: plainFallback,
      html: wrapClipboardHtmlFragment(safeHtml),
      image,
    };
  }

  if (resolvedFormat === "markdown") {
    const mdText = hasText ? text : "";
    const renderedHtml = sanitizeHtmlForPaste(markdownToHtml(mdText));
    return {
      format: "markdown",
      plain: stripMarkdownToPlain(mdText),
      html: wrapClipboardHtmlFragment(renderedHtml),
      image,
    };
  }

  // plain
  return {
    format: "plain",
    plain: hasText ? text : "",
    html: hasHtml ? wrapClipboardHtmlFragment(sanitizeHtmlForPaste(html)) : "",
    image,
  };
}

export function extractUiHintFromAttrs(attrs = {}) {
  const candidates = [
    attrs.title,
    attrs.dataTooltip,
    attrs.dataTip,
    attrs.dataTitle,
    attrs.dataOriginalTitle,
    attrs.dataLabel,
    attrs.ariaDescription,
    attrs.ariaKeyshortcuts,
    attrs.dataTestid,
    attrs.dataCmd,
    attrs.dataAction,
    attrs.svgTitle,
    attrs.useHref,
  ];
  let hint = "";
  for (const raw of candidates) {
    let s = String(raw || "").trim();
    if (!s) continue;
    if (s.startsWith("#")) s = s.slice(1);
    s = s.replace(/^(icon[-_:]|svg[-_:]|btn[-_:])/i, "").replace(/[-_]+/g, " ").trim();
    if (s && s.length <= 80 && !/^(svg|icon|button|btn)$/i.test(s)) {
      hint = s;
      break;
    }
  }
  if (!hint && attrs.className) {
    const tokens = String(attrs.className)
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean);
    for (const tok of tokens) {
      const m = /^(?:icon|ri|fa|mdi|el-icon|kdocs-icon|wps-icon)-([a-z0-9_-]{2,40})$/i.exec(tok);
      if (m && !/^(small|large|mini|left|right|top|bottom|normal|hover|active)$/i.test(m[1])) {
        hint = m[1].replace(/[-_]+/g, " ");
        break;
      }
    }
  }
  const cls = String(attrs.className || "");
  const active =
    attrs.ariaPressed === "true" ||
    attrs.ariaChecked === "true" ||
    attrs.ariaSelected === "true" ||
    /(?:^|\s)(?:is-active|is-selected|is-checked|active|selected|checked|toggled)(?:\s|$)/i.test(cls);

  return { hint, active };
}

export function formatEditorStateLine(state) {
  if (!state || typeof state !== "object") return "";
  const parts = [];
  const target = state.label || state.role || state.tag || "";
  if (target) parts.push(`focus=${target}`);
  if (state.contentEditable) parts.push("editable=true");
  if (Number(state.selectionLen) > 0) {
    const preview = String(state.selectionText || "").replace(/\s+/g, " ").trim().slice(0, 60);
    parts.push(`selection=${JSON.stringify(preview)} (${state.selectionLen} chars)`);
  }
  if (Array.isArray(state.formats) && state.formats.length) {
    parts.push(`activeFormats=[${state.formats.join(",")}]`);
  }
  return parts.length ? `Editor State: ${parts.join(" | ")}` : "";
}

// ---- Trusted Main-World & Isolated-World Instrumentation Scripts -----------

export function buildSyntheticPasteJs(payload) {
  const dataJson = JSON.stringify({
    plain: payload.plain || "",
    html: payload.html || "",
    image: payload.image || null,
  });
  return `(() => {
    const payload = ${dataJson};
    const target = document.activeElement || document.body || document.documentElement;
    if (!target) return { handled: false, reason: "no-target" };
    let dt;
    try { dt = new DataTransfer(); } catch { return { handled: false, reason: "no-DataTransfer" }; }
    if (payload.image && payload.image.base64) {
      try {
        const bin = atob(payload.image.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const file = new File([bytes], payload.image.name || "image.png", { type: payload.image.mime || "image/png" });
        dt.items.add(file);
      } catch {}
    }
    if (payload.html) {
      try { dt.setData("text/html", payload.html); } catch {}
    }
    if (payload.plain || (!payload.html && !payload.image)) {
      try { dt.setData("text/plain", payload.plain || ""); } catch {}
    }
    let handled = false;
    try {
      const ev = new ClipboardEvent("paste", {
        clipboardData: dt,
        bubbles: true,
        cancelable: true,
        composed: true,
      });
      handled = !target.dispatchEvent(ev);
    } catch {}
    const tag = String(target.tagName || "").toUpperCase();
    return {
      handled,
      activeTag: tag,
      isContentEditable: Boolean(target.isContentEditable),
      isTextInput: tag === "TEXTAREA" || tag === "INPUT",
    };
  })()`;
}

export function buildInstallPasteProviderJs(payload) {
  const dataJson = JSON.stringify({
    plain: payload.plain || "",
    html: payload.html || "",
    image: payload.image || null,
  });
  return `(() => {
    if (globalThis.__bmcpPasteProvider && typeof globalThis.__bmcpPasteProvider.restore === "function") {
      try { globalThis.__bmcpPasteProvider.restore(); } catch {}
    }
    const payload = ${dataJson};
    const state = { consumed: false, channel: "" };

    let imageFile = null;
    let imageBlob = null;
    if (payload.image && payload.image.base64) {
      try {
        const bin = atob(payload.image.base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const mime = payload.image.mime || "image/png";
        imageBlob = new Blob([bytes], { type: mime });
        imageFile = new File([bytes], payload.image.name || "image.png", { type: mime });
      } catch {}
    }

    const typesList = [];
    if (imageFile) typesList.push("Files");
    if (payload.html) typesList.push("text/html");
    if (payload.plain || (!payload.html && !imageFile)) typesList.push("text/plain");
    const frozenTypes = Object.freeze(typesList);

    const origGetData = DataTransfer.prototype.getData;
    const descTypes = Object.getOwnPropertyDescriptor(DataTransfer.prototype, "types");
    const descFiles = Object.getOwnPropertyDescriptor(DataTransfer.prototype, "files");
    const descItems = Object.getOwnPropertyDescriptor(DataTransfer.prototype, "items");
    const clip = navigator.clipboard;
    const origReadText = clip && clip.readText ? clip.readText.bind(clip) : null;
    const origRead = clip && clip.read ? clip.read.bind(clip) : null;

    DataTransfer.prototype.getData = function(type) {
      const t = String(type || "").toLowerCase();
      if (t === "text/html" && payload.html) {
        state.consumed = true;
        state.channel = state.channel || "trusted-paste-DataTransfer";
        return payload.html;
      }
      if ((t === "text/plain" || t === "text") && (payload.plain || payload.html)) {
        state.consumed = true;
        state.channel = state.channel || "trusted-paste-DataTransfer";
        return payload.plain || "";
      }
      return origGetData.call(this, type);
    };

    if (descTypes && descTypes.get) {
      try {
        Object.defineProperty(DataTransfer.prototype, "types", {
          configurable: true,
          get() { return frozenTypes; },
        });
      } catch {}
    }

    if (imageFile) {
      const fakeList = Object.assign([imageFile], {
        item(i) { return i === 0 ? imageFile : null; },
      });
      if (descFiles && descFiles.get) {
        try {
          Object.defineProperty(DataTransfer.prototype, "files", {
            configurable: true,
            get() {
              state.consumed = true;
              state.channel = state.channel || "trusted-paste-Files";
              return fakeList;
            },
          });
        } catch {}
      }
      if (descItems && descItems.get) {
        const fakeItem = {
          kind: "file",
          type: imageFile.type,
          getAsFile() {
            state.consumed = true;
            state.channel = state.channel || "trusted-paste-DataTransferItem";
            return imageFile;
          },
          getAsString(cb) {
            if (typeof cb === "function") cb(payload.plain || "");
          },
        };
        const fakeItems = Object.assign([fakeItem], {
          item(i) { return i === 0 ? fakeItem : null; },
        });
        try {
          Object.defineProperty(DataTransfer.prototype, "items", {
            configurable: true,
            get() {
              state.consumed = true;
              state.channel = state.channel || "trusted-paste-DataTransferItem";
              return fakeItems;
            },
          });
        } catch {}
      }
    }

    if (clip && origReadText) {
      try {
        clip.readText = async () => {
          state.consumed = true;
          state.channel = "trusted-paste-clipboard.readText";
          return payload.plain || "";
        };
      } catch {}
    }

    if (clip && origRead && typeof ClipboardItem === "function") {
      try {
        clip.read = async () => {
          state.consumed = true;
          state.channel = "trusted-paste-clipboard.read";
          const entry = {};
          if (imageBlob) entry[imageBlob.type] = imageBlob;
          if (payload.html) entry["text/html"] = new Blob([payload.html], { type: "text/html" });
          if (payload.plain || (!payload.html && !imageBlob)) {
            entry["text/plain"] = new Blob([payload.plain || ""], { type: "text/plain" });
          }
          return [new ClipboardItem(entry)];
        };
      } catch {}
    }

    globalThis.__bmcpPasteProvider = {
      restore() {
        DataTransfer.prototype.getData = origGetData;
        if (descTypes) { try { Object.defineProperty(DataTransfer.prototype, "types", descTypes); } catch {} }
        if (descFiles) { try { Object.defineProperty(DataTransfer.prototype, "files", descFiles); } catch {} }
        if (descItems) { try { Object.defineProperty(DataTransfer.prototype, "items", descItems); } catch {} }
        if (clip && origReadText) { try { clip.readText = origReadText; } catch {} }
        if (clip && origRead) { try { clip.read = origRead; } catch {} }
        delete globalThis.__bmcpPasteProvider;
        return { consumed: state.consumed, channel: state.channel };
      },
    };
    return true;
  })()`;
}

export const CLEANUP_PASTE_PROVIDER_JS = `(() => {
  if (!globalThis.__bmcpPasteProvider) return { consumed: false, channel: "" };
  return globalThis.__bmcpPasteProvider.restore();
})()`;

export function buildExecInsertHtmlJs(html, plain) {
  return `(() => {
    const html = ${JSON.stringify(String(html || ""))};
    const plain = ${JSON.stringify(String(plain || ""))};
    const a = document.activeElement;
    if (!a) return { ok: false };
    if (/^(INPUT|TEXTAREA)$/.test(a.tagName)) {
      try {
        const s = a.selectionStart ?? a.value.length;
        const e = a.selectionEnd ?? a.value.length;
        a.setRangeText(plain, s, e, "end");
        a.dispatchEvent(new Event("input", { bubbles: true }));
        a.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, channel: "setRangeText" };
      } catch { return { ok: false }; }
    }
    if (a.isContentEditable && html) {
      try {
        const ok = document.execCommand("insertHTML", false, html);
        return { ok: Boolean(ok), channel: ok ? "execCommand-insertHTML" : "" };
      } catch {}
    }
    return { ok: false };
  })()`;
}

export const SCAN_UI_HINTS_JS = `(() => {
  const MAX_HINTS = 120;
  const pickHint = (el) => {
    const direct = [
      el.getAttribute("title"),
      el.getAttribute("data-tooltip"),
      el.getAttribute("data-tip"),
      el.getAttribute("data-title"),
      el.getAttribute("data-original-title"),
      el.getAttribute("data-label"),
      el.getAttribute("aria-description"),
      el.getAttribute("aria-keyshortcuts"),
      el.getAttribute("data-testid"),
      el.getAttribute("data-cmd"),
      el.getAttribute("data-action"),
    ];
    for (const raw of direct) {
      let s = String(raw || "").trim();
      if (!s) continue;
      s = s.replace(/^(icon[-_:]|svg[-_:]|btn[-_:])/i, "").replace(/[-_]+/g, " ").trim();
      if (s && s.length <= 80 && !/^(svg|icon|button|btn)$/i.test(s)) return s;
    }
    const svgTitle = el.querySelector && el.querySelector("svg title");
    if (svgTitle && svgTitle.textContent && svgTitle.textContent.trim()) {
      return svgTitle.textContent.trim().slice(0, 80);
    }
    const useEl = el.querySelector && el.querySelector("svg use");
    if (useEl) {
      let href = useEl.getAttribute("xlink:href") || useEl.getAttribute("href") || "";
      href = href.replace(/^#/, "").replace(/^(icon[-_:]|svg[-_:])/i, "").replace(/[-_]+/g, " ").trim();
      if (href && href.length <= 60) return href;
    }
    const cls = String(el.className || "");
    for (const tok of cls.split(/\\s+/)) {
      const m = /^(?:icon|ri|fa|mdi|el-icon|kdocs-icon|wps-icon)-([a-z0-9_-]{2,40})$/i.exec(tok);
      if (m && !/^(small|large|mini|left|right|top|bottom|normal|hover|active)$/i.test(m[1])) {
        return m[1].replace(/[-_]+/g, " ");
      }
    }
    return "";
  };

  const els = [];
  const out = [];
  const nodes = document.querySelectorAll(
    'button,[role="button"],[role="combobox"],[role="menuitem"],[role="tab"],a[title],div[title],span[title]'
  );
  for (let i = 0; i < nodes.length && out.length < MAX_HINTS; i++) {
    const el = nodes[i];
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.width > 420 || r.height > 120) continue;
    if (r.bottom < 0 || r.top > window.innerHeight + 20) continue;
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") continue;

    const aria = (el.getAttribute("aria-label") || "").trim();
    const visibleText = (el.innerText || "").replace(/\\s+/g, " ").trim();
    const hint = !aria && !visibleText ? pickHint(el) : "";
    const cls = String(el.className || "");
    const active =
      el.getAttribute("aria-pressed") === "true" ||
      el.getAttribute("aria-checked") === "true" ||
      el.getAttribute("aria-selected") === "true" ||
      /(?:^|\\s)(?:is-active|is-selected|is-checked|active|selected|checked|toggled)(?:\\s|$)/i.test(cls);

    if (!hint && !active) continue;
    els.push(el);
    out.push({ index: els.length - 1, hint, active });
  }
  globalThis.__bmcpUiHintEls = els;
  return out;
})()`;

export const READ_EDITOR_STATE_JS = `(() => {
  const a = document.activeElement;
  if (!a) return null;
  const tag = String(a.tagName || "").toLowerCase();
  const role = a.getAttribute("role") || "";
  const contentEditable = Boolean(a.isContentEditable);
  const label = (
    a.getAttribute("aria-label") ||
    a.getAttribute("placeholder") ||
    a.getAttribute("title") ||
    ""
  ).trim().slice(0, 60);

  let selectionText = "";
  let selectionLen = 0;
  if (/^(input|textarea)$/.test(tag)) {
    try {
      const s = a.selectionStart ?? 0;
      const e = a.selectionEnd ?? 0;
      if (e > s) {
        selectionText = String(a.value || "").slice(s, e);
        selectionLen = e - s;
      }
    } catch {}
  } else {
    try {
      const sel = globalThis.getSelection ? globalThis.getSelection() : null;
      if (sel && sel.rangeCount > 0) {
        const raw = sel.toString();
        selectionLen = raw.length;
        selectionText = raw.slice(0, 80);
      }
    } catch {}
  }

  const formats = [];
  if (contentEditable || role === "textbox" || role === "application") {
    const checks = [
      ["bold", "bold"],
      ["italic", "italic"],
      ["underline", "underline"],
      ["insertUnorderedList", "ul"],
      ["insertOrderedList", "ol"],
      ["justifyCenter", "center"],
      ["justifyFull", "justify"],
      ["justifyRight", "right"],
    ];
    for (const [cmd, name] of checks) {
      try {
        if (document.queryCommandState && document.queryCommandState(cmd)) {
          formats.push(name);
        }
      } catch {}
    }
  }

  return { tag, role, contentEditable, label, selectionText, selectionLen, formats };
})()`;
