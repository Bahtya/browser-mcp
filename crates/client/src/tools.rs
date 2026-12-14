use std::collections::HashMap;
use std::sync::LazyLock;

use serde_json::{json, Value};

pub const BROWSER_INSTRUCTIONS: &str = "\
The browser tool drives the user's real Chromium browser (Chrome or Edge with the Browser MCP extension connected): its real tabs and signed-in sessions.
How to work:
- Start with nodes or browsers (if running multiple environment nodes) and tab_new (with url) or snapshot. Pass node: \"<name>\" on any action or call use_node / use_browser to target a specific node/extension. Each MCP session runs in its own background tab group (\"MCP\", \"MCP 2\", ...) so the user's browsing stays undisturbed. Naming a user tab opens a copy in your own group unless the user's permission policy forbids accessing user tabs.
- snapshot returns an accessibility tree with element refs (e12). Pass refs to click, type, paste, hover, select, scroll, drag, upload, or evaluate. Actions settle and return an updated snapshot automatically.
- For long text, Markdown/HTML documents, tables, or direct image pasting in rich editors (WPS Word, Google Docs, Notion, Feishu, etc.), prefer paste (format=\"auto\" converts Markdown headings/bold/lists/tables cleanly; imagePath requires upload approval) instead of character-by-character type.
- snapshot automatically detects <canvas>, [role=\"application\"], and SVG diagram containers (e.g. draw.io / Mermaid), listing shapes with refs/bounds plus non-visual edge topology (A -> B) and layout audit (overlaps, clipped, dangling, isolated). Unnamed toolbar icon buttons include [hint=\"...\"] tooltips; pass bounds: true for bounding boxes or editorState: true for active editor focus/selection/formatting state.
- Use canvas_text (without screenshot/OCR or evaluate) to inspect HTML5 <canvas> / spreadsheets (e.g. WPS KDocs Excel, Google Sheets) OR SVG diagrams (mode=\"diagram\": shape ports T/B/L/R, directed edges, and full layout audit). Also pass canvasText: true to snapshot to trigger canvas repaint and embed text directly.
- Cross-origin iframes are included in snapshots and can be acted on with refs just like the main frame.
- evaluate is disabled (deny) by default for security and must be explicitly enabled by the user in extension settings if needed.
- Use record (op: start/stop/status/frame/cancel) to capture an animated GIF tutorial or demo with automatic action keyframes, click highlight rings, and static-frame deduplication.
- Use network (with filter/method/status/type/watch/clear) and network_detail (with requestId) to inspect HTTP/HTTPS requests, response bodies, and WebSocket frames. Sensitive headers (Cookie, Authorization, Set-Cookie) are redacted unless includeSensitive: true is allowed by the user.
- Use intercept (op: add/list/remove/clear) to mock responses, modify headers/bodies, inject latency, or block URLs via CDP Fetch.
- Add screenshot: true to any action to attach a JPEG thumbnail of the window.
- Errors start with a code: STALE_REF, AMBIGUOUS, UNACTIONABLE, BAD_ARGS, WAIT_TIMEOUT, SITE_REFUSED, LOAD_FAILED, PAGE_BLOCKED, USER_STOPPED, DIALOG_OPEN, SCRIPT_ERROR, OUTCOME_UNKNOWN, or PERMISSION_DENIED.
- If an action returns PERMISSION_DENIED (user paused AI control, blocked domain, denied capability, or rejected approval), do NOT retry the blocked call repeatedly; inform the user clearly.";

pub const ACTION_ORDER: &[&str] = &[
    "tabs",
    "tab_new",
    "tab_select",
    "tab_close",
    "browsers",
    "use_browser",
    "nodes",
    "use_node",
    "navigate",
    "back",
    "forward",
    "reload",
    "snapshot",
    "click",
    "type",
    "paste",
    "press",
    "hover",
    "select",
    "scroll",
    "drag",
    "upload",
    "wait",
    "screenshot",
    "evaluate",
    "text",
    "canvas_text",
    "console",
    "dialog",
    "network",
    "network_detail",
    "intercept",
    "record",
];

const DIRECT_BROWSER_TOOLS: &[&str] = &[
    "browser_tabs",
    "browser_navigate",
    "browser_snapshot",
    "browser_click",
    "browser_type",
    "browser_paste",
    "browser_press",
    "browser_hover",
    "browser_select",
    "browser_scroll",
    "browser_drag",
    "browser_upload",
    "browser_wait",
    "browser_screenshot",
    "browser_evaluate",
    "browser_text",
    "browser_canvas_text",
    "browser_console",
    "browser_dialog",
    "browser_network",
    "browser_network_detail",
    "browser_intercept",
    "browser_record",
];

struct ActionMapping {
    tool: &'static str,
    preset: &'static [(&'static str, &'static str)],
}

static ACTION_MAP: LazyLock<HashMap<&'static str, ActionMapping>> = LazyLock::new(|| {
    let mut m = HashMap::new();
    m.insert("tabs", ActionMapping { tool: "browser_tabs", preset: &[] });
    m.insert("tab_new", ActionMapping { tool: "browser_tabs", preset: &[("action", "new")] });
    m.insert("tab_select", ActionMapping { tool: "browser_tabs", preset: &[("action", "select")] });
    m.insert("tab_close", ActionMapping { tool: "browser_tabs", preset: &[("action", "close")] });
    m.insert("browsers", ActionMapping { tool: "browser_tabs", preset: &[("action", "browsers")] });
    m.insert("use_browser", ActionMapping { tool: "browser_tabs", preset: &[("action", "use")] });
    m.insert("nodes", ActionMapping { tool: "browser_tabs", preset: &[("action", "nodes")] });
    m.insert("use_node", ActionMapping { tool: "browser_tabs", preset: &[("action", "use_node")] });
    m.insert("navigate", ActionMapping { tool: "browser_navigate", preset: &[] });
    m.insert("back", ActionMapping { tool: "browser_navigate", preset: &[("go", "back")] });
    m.insert("forward", ActionMapping { tool: "browser_navigate", preset: &[("go", "forward")] });
    m.insert("reload", ActionMapping { tool: "browser_navigate", preset: &[("go", "reload")] });
    m.insert("snapshot", ActionMapping { tool: "browser_snapshot", preset: &[] });
    m.insert("click", ActionMapping { tool: "browser_click", preset: &[] });
    m.insert("type", ActionMapping { tool: "browser_type", preset: &[] });
    m.insert("paste", ActionMapping { tool: "browser_paste", preset: &[] });
    m.insert("press", ActionMapping { tool: "browser_press", preset: &[] });
    m.insert("hover", ActionMapping { tool: "browser_hover", preset: &[] });
    m.insert("select", ActionMapping { tool: "browser_select", preset: &[] });
    m.insert("scroll", ActionMapping { tool: "browser_scroll", preset: &[] });
    m.insert("drag", ActionMapping { tool: "browser_drag", preset: &[] });
    m.insert("upload", ActionMapping { tool: "browser_upload", preset: &[] });
    m.insert("wait", ActionMapping { tool: "browser_wait", preset: &[] });
    m.insert("screenshot", ActionMapping { tool: "browser_screenshot", preset: &[] });
    m.insert("evaluate", ActionMapping { tool: "browser_evaluate", preset: &[] });
    m.insert("text", ActionMapping { tool: "browser_text", preset: &[] });
    m.insert("canvas_text", ActionMapping { tool: "browser_canvas_text", preset: &[] });
    m.insert("console", ActionMapping { tool: "browser_console", preset: &[] });
    m.insert("dialog", ActionMapping { tool: "browser_dialog", preset: &[] });
    m.insert("network", ActionMapping { tool: "browser_network", preset: &[] });
    m.insert("network_detail", ActionMapping { tool: "browser_network_detail", preset: &[] });
    m.insert("intercept", ActionMapping { tool: "browser_intercept", preset: &[] });
    m.insert("record", ActionMapping { tool: "browser_record", preset: &[] });
    m
});

#[derive(Debug, Clone)]
pub struct UnfoldedCall {
    pub tool: String,
    pub args: Value,
    pub wants_screenshot: bool,
}

pub fn is_direct_browser_tool(name: &str) -> bool {
    DIRECT_BROWSER_TOOLS.contains(&name)
}

pub fn unfold_browser_call(raw: Value) -> Result<UnfoldedCall, String> {
    let mut map = match raw {
        Value::Object(obj) => obj,
        Value::Null => serde_json::Map::new(),
        _ => return Err("BAD_ARGS: arguments must be a JSON object".to_string()),
    };

    let action = map
        .get("action")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    let mapping = ACTION_MAP.get(action.as_str()).ok_or_else(|| {
        format!(
            "BAD_ARGS: action must be one of {}",
            ACTION_ORDER.join(", ")
        )
    })?;

    let wants_screenshot = map
        .get("screenshot")
        .and_then(Value::as_bool)
        .unwrap_or(false)
        && mapping.tool != "browser_screenshot";

    map.remove("action");
    map.remove("screenshot");

    for (k, v) in mapping.preset {
        map.insert((*k).to_string(), Value::String((*v).to_string()));
    }

    Ok(UnfoldedCall {
        tool: mapping.tool.to_string(),
        args: Value::Object(map),
        wants_screenshot,
    })
}

pub fn rewrite_result_for_one_tool(result: &mut Value) {
    let Some(content) = result.get_mut("content").and_then(Value::as_array_mut) else {
        return;
    };
    for item in content {
        let Some(obj) = item.as_object_mut() else {
            continue;
        };
        if obj.get("type").and_then(Value::as_str) != Some("text") {
            continue;
        }
        let Some(text) = obj.get("text").and_then(Value::as_str) else {
            continue;
        };
        obj.insert("text".to_string(), Value::String(rewrite_tool_names(text)));
    }
}

fn rewrite_tool_names(input: &str) -> String {
    let mut s = input
        .replace("browser_tabs with action new", "the tab_new action")
        .replace("browser_tabs with action browsers", "the browsers action")
        .replace("browser_tabs with action nodes", "the nodes action")
        .replace("browser_tabs with action use_node", "the use_node action")
        .replace("browser_tabs with action use and browser", "the use_browser action with browser")
        .replace("browser_tabs with action use", "the use_browser action")
        .replace("browser_tabs select", "the tab_select action")
        .replace("browser_navigate", "the navigate action");

    for action in [
        "network_detail",
        "canvas_text",
        "screenshot",
        "evaluate",
        "intercept",
        "snapshot",
        "console",
        "network",
        "record",
        "dialog",
        "select",
        "scroll",
        "upload",
        "hover",
        "press",
        "click",
        "paste",
        "type",
        "drag",
        "wait",
        "text",
        "tabs",
    ] {
        let needle = format!("browser_{action}");
        if s.contains(&needle) {
            s = s.replace(&needle, &format!("the {action} action"));
        }
    }
    s
}

pub fn browser_one_tool() -> Value {
    let s = |desc: &str| json!({ "type": "string", "description": desc });
    let b = |desc: &str| json!({ "type": "boolean", "description": desc });
    let n = |desc: &str| json!({ "type": "number", "description": desc });
    let strs = |desc: &str| json!({ "type": "array", "items": { "type": "string" }, "description": desc });

    let mut props = serde_json::Map::new();
    props.insert("action".into(), json!({ "type": "string", "enum": ACTION_ORDER }));
    props.insert("tab".into(), s("Tab ID like t123 (from tabs). Omit to use this session's active tab or open a new one."));
    props.insert("ref".into(), s("Element ref from latest snapshot (e.g. e12)."));
    props.insert("url".into(), s("navigate / tab_new: URL to open; wait: substring to wait for in URL."));
    props.insert("text".into(), s("type / paste: text or Markdown to enter; wait: text to wait for on page."));
    props.insert("html".into(), s("paste: rich HTML fragment to paste (sanitized automatically; optional when text/markdown or imagePath is provided)."));
    props.insert("format".into(), json!({ "type": "string", "enum": ["auto", "plain", "markdown", "html", "image"], "description": "paste: input format (default auto; converts Markdown headings/bold/lists/GFM tables to rich HTML)." }));
    props.insert("imagePath".into(), s("paste: local raster image path (.png, .jpg, .jpeg, .webp, .gif; <=10MB) to paste directly as a clipboard image into rich editors (requires upload permission)."));
    props.insert("front".into(), b("tab_new / tab_select / screenshot / record(op=start): bring tab to front (default false, keeps user's tab undisturbed)."));
    props.insert("browser".into(), s("use_browser: node name (e.g. office), extension node name, node id (n1), target id (n1:b1), or browser name (Edge, Chrome)."));
    props.insert("node".into(), s("use_node: target node/extension to activate; or pass on any action as a one-shot target override (node name, extension node name, node id n1, or target id n1:b1)."));
    props.insert("interactive".into(), b("snapshot: include only actionable elements and headings."));
    props.insert("bounds".into(), b("snapshot: also attach viewport bounding boxes @(x,y,wxh) center=(cx,cy) to regular interactive refs."));
    props.insert("canvasText".into(), b("snapshot: trigger canvas repaint if needed and include non-visual canvas text lines inside Canvas / Diagram Containers."));
    props.insert("editorState".into(), b("snapshot: include read-only active editor focus, selection, and formatting state."));
    props.insert("maxChars".into(), n("snapshot / text / canvas_text: max characters to return."));
    props.insert("double".into(), b("click: double-click."));
    props.insert("button".into(), json!({ "type": "string", "enum": ["left", "right", "middle"] }));
    props.insert("modifiers".into(), json!({ "type": "array", "items": { "type": "string", "enum": ["Alt", "Control", "Meta", "Shift"] } }));
    props.insert("clear".into(), b("type / paste: replace existing text (default true for type, false for paste). network: clear buffered requests before returning."));
    props.insert("submit".into(), b("type: press Enter after typing."));
    props.insert("slowly".into(), b("type: type one key at a time for autocomplete fields."));
    props.insert("key".into(), s("press: key name or chord (e.g. Enter, Control+a)."));
    props.insert("values".into(), strs("select: option values or labels to select."));
    props.insert("direction".into(), json!({ "type": "string", "enum": ["down", "up", "left", "right"], "description": "scroll direction; omit with ref to scroll ref into view." }));
    props.insert("amount".into(), n("scroll: pixels to scroll."));
    props.insert("from".into(), s("drag: source element ref (or omit and pass fromX/fromY)."));
    props.insert("to".into(), s("drag: target element ref (or omit and pass toX/toY or dx/dy)."));
    props.insert("x".into(), n("click / hover / paste: viewport X coordinate when ref is omitted."));
    props.insert("y".into(), n("click / hover / paste: viewport Y coordinate when ref is omitted."));
    props.insert("fromX".into(), n("drag: start viewport X coordinate when from ref is omitted."));
    props.insert("fromY".into(), n("drag: start viewport Y coordinate when from ref is omitted."));
    props.insert("toX".into(), n("drag: end viewport X coordinate when to ref is omitted."));
    props.insert("toY".into(), n("drag: end viewport Y coordinate when to ref is omitted."));
    props.insert("dx".into(), n("drag: horizontal offset in pixels from start point."));
    props.insert("dy".into(), n("drag: vertical offset in pixels from start point."));
    props.insert("paths".into(), strs("upload: full local file paths."));
    props.insert("textGone".into(), s("wait: wait until this text disappears."));
    props.insert("seconds".into(), n("wait: sleep this many seconds (max 60)."));
    props.insert("timeout".into(), n("wait: timeout seconds (default 10, max 60)."));
    props.insert("fullPage".into(), b("screenshot: capture full scrollable page."));
    props.insert("png".into(), b("screenshot: PNG format instead of JPEG."));
    props.insert("script".into(), s("evaluate: JS expression or function (receives element if ref is passed)."));
    props.insert("level".into(), json!({ "type": "string", "enum": ["all", "errors", "network"] }));
    props.insert("limit".into(), n("console / network / network_detail: max entries or WS frames to return."));
    props.insert("accept".into(), b("dialog: accept (default true) or dismiss."));
    props.insert("promptText".into(), s("dialog: text for prompt dialog."));
    props.insert("screenshot".into(), b("Attach a JPEG thumbnail of the tab after the action succeeds."));
    props.insert("filter".into(), s("network / network_detail: URL or WS frame payload filter (substring or /regex/flags)."));
    props.insert("method".into(), s("network / intercept: HTTP method filter (GET, POST, etc.)."));
    props.insert("status".into(), s("network: status filter such as 200, 4xx, 5xx, or failed."));
    props.insert("type".into(), json!({ "type": "string", "enum": ["api", "ws", "document", "script", "stylesheet", "image", "all"], "description": "network: resource type filter (api = XHR + Fetch)." }));
    props.insert("watch".into(), b("network: keep CDP attached without 20s idle detach so background requests are captured."));
    props.insert("requestId".into(), s("network_detail: request or WebSocket ID from network (e.g. r12 or ws1)."));
    props.insert("maxBodyChars".into(), n("network_detail: max body characters to return (default 16000)."));
    props.insert("includeSensitive".into(), b("network_detail: request unredacted Cookie / Authorization headers (subject to extension permission)."));
    props.insert("op".into(), s("intercept: add | list | remove | clear; record: start | stop | status | frame | cancel."));
    props.insert("ruleId".into(), s("intercept: rule ID for remove (e.g. rule-1)."));
    props.insert("urlPattern".into(), s("intercept: wildcard URL pattern (e.g. *://api.example.com/*)."));
    props.insert("resourceType".into(), s("intercept: optional CDP resourceType (XHR, Fetch, Document, Script, etc.)."));
    props.insert("stage".into(), json!({ "type": "string", "enum": ["request", "response"], "description": "intercept: CDP Fetch stage (default request, or response for modify_response)." }));
    props.insert("mode".into(), s("intercept: mock | modify_request | modify_response | block; canvas_text: auto | canvas | diagram | selection | all; record: auto | interval | actions."));
    props.insert("repaint".into(), b("canvas_text: trigger harmless repaint/resize to capture already-rendered canvas text (default true when buffer empty)."));
    props.insert("selectAll".into(), b("canvas_text: press Ctrl+A before copy capture in selection/all mode."));
    props.insert("outputPath".into(), s("record: output .gif file path (default ~/Videos/browser-mcp/rec-<ts>.gif)."));
    props.insert("fps".into(), n("record: periodic capture rate 1-10 FPS for auto/interval mode (default 3)."));
    props.insert("maxWidth".into(), n("record: max GIF width in pixels 320-1280 (default 800)."));
    props.insert("maxDuration".into(), n("record: auto-stop timeout in seconds 5-300 (default 90)."));
    props.insert("maxFrames".into(), n("record: max buffered frames 10-300 (default 180)."));
    props.insert("frameDelayMs".into(), n("record: frame duration in ms for actions mode 100-5000 (default 900)."));
    props.insert("speed".into(), n("record: GIF playback speed multiplier 0.25-4.0 (default 1.0)."));
    props.insert("loopCount".into(), n("record: GIF repeat count (0 = infinite loop, default 0)."));
    props.insert("showClicks".into(), b("record: draw click highlight rings on click/hover/drag frames (default true)."));
    props.insert("showProgress".into(), b("record: draw subtle bottom playback progress bar (default true)."));
    props.insert("responseStatus".into(), n("intercept: HTTP status code for mock / modify_response (default 200)."));
    props.insert("headers".into(), json!({ "type": "object", "additionalProperties": { "type": "string" }, "description": "intercept: header map to set/override." }));
    props.insert("body".into(), s("intercept: response or request body text."));
    props.insert("redirectUrl".into(), s("intercept: redirect URL for modify_request."));
    props.insert("errorReason".into(), s("intercept: CDP error reason for block (Failed, TimedOut, ConnectionRefused, AccessDenied, Aborted)."));
    props.insert("delayMs".into(), n("intercept: artificial delay in ms (0-30000); record(op=frame): explicit frame duration in ms."));

    json!({
        "name": "browser",
        "title": "Browser",
        "description": "Control the user's real Chromium browser in isolated background tab groups, inspect HTTP/WebSocket traffic, read canvas/spreadsheet text non-visually, record GIF tutorials, and intercept/mock requests. Actions:\n\
            tabs | tab_new [url, front] | tab_select [tab] | tab_close [tab] | browsers | use_browser [browser] | nodes | use_node [node]\n\
            navigate [url] | back | forward | reload\n\
            snapshot [interactive, bounds, canvasText, editorState, ref, maxChars] | screenshot [ref, fullPage, png] | text [maxChars] | canvas_text [mode, ref, repaint, selectAll, maxChars] | console [level, limit] | wait [text, textGone, url, seconds, timeout]\n\
            click [ref|x,y, double, button, modifiers] | type [ref?, text, clear, submit, slowly] | paste [ref?|x,y, text?, html?, format, imagePath?, clear] | press [key, ref] | hover [ref|x,y] | select [ref, values] | scroll [direction, amount, ref] | drag [from|fromX,fromY, to|toX,toY|dx,dy] | upload [ref, paths] | dialog [accept, promptText] | evaluate [script, ref]\n\
            network [filter, method, status, type, limit, clear, watch] | network_detail [requestId, maxBodyChars, includeSensitive, limit, filter]\n\
            intercept [op, ruleId, urlPattern, method, resourceType, stage, mode, responseStatus, headers, body, redirectUrl, errorReason, delayMs]\n\
            record [op, mode, outputPath, fps, maxWidth, maxDuration, maxFrames, frameDelayMs, speed, loopCount, showClicks, showProgress, x, y, delayMs]\n\
            Every action accepts optional tab, node, and screenshot: true.",
        "inputSchema": {
            "type": "object",
            "properties": Value::Object(props),
            "required": ["action"]
        },
        "annotations": {
            "readOnlyHint": false,
            "openWorldHint": true
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_lists_all_33_actions() {
        let tool = browser_one_tool();
        let actions = tool["inputSchema"]["properties"]["action"]["enum"]
            .as_array()
            .unwrap();
        assert_eq!(actions.len(), 33);
        for required in ["network", "network_detail", "intercept", "tabs", "nodes", "use_node", "snapshot", "canvas_text", "paste", "record"] {
            assert!(actions.iter().any(|v| v == required), "missing {required}");
        }
        let props = tool["inputSchema"]["properties"].as_object().unwrap();
        for prop in [
            "x",
            "y",
            "fromX",
            "fromY",
            "toX",
            "toY",
            "dx",
            "dy",
            "bounds",
            "canvasText",
            "editorState",
            "node",
            "html",
            "format",
            "imagePath",
            "outputPath",
            "fps",
            "showClicks",
        ] {
            assert!(props.contains_key(prop), "missing prop {prop}");
        }
    }

    #[test]
    fn unfolds_actions_and_presets() {
        let drag = unfold_browser_call(json!({
            "action": "drag",
            "from": "e32",
            "toX": 420,
            "toY": 180
        }))
        .unwrap();
        assert_eq!(drag.tool, "browser_drag");
        assert_eq!(drag.args["from"], "e32");
        assert_eq!(drag.args["toX"], 420);
        assert_eq!(drag.args["toY"], 180);
        let call = unfold_browser_call(json!({
            "action": "tab_new",
            "url": "https://example.com",
            "screenshot": true
        }))
        .unwrap();
        assert_eq!(call.tool, "browser_tabs");
        assert_eq!(call.args["action"], "new");
        assert_eq!(call.args["url"], "https://example.com");
        assert!(call.args.get("screenshot").is_none());
        assert!(call.wants_screenshot);

        let net = unfold_browser_call(json!({
            "action": "network",
            "type": "api",
            "watch": true
        }))
        .unwrap();
        assert_eq!(net.tool, "browser_network");
        assert_eq!(net.args["type"], "api");
        assert_eq!(net.args["watch"], true);
        assert!(!net.wants_screenshot);

        let canvas_txt = unfold_browser_call(json!({
            "action": "canvas_text",
            "mode": "diagram",
            "repaint": false,
            "selectAll": true
        }))
        .unwrap();
        assert_eq!(canvas_txt.tool, "browser_canvas_text");
        assert_eq!(canvas_txt.args["mode"], "diagram");
        assert_eq!(canvas_txt.args["repaint"], false);
        assert_eq!(canvas_txt.args["selectAll"], true);

        let rec = unfold_browser_call(json!({
            "action": "record",
            "op": "start",
            "mode": "auto",
            "front": true,
            "fps": 4,
            "showClicks": true,
            "showProgress": false,
            "delayMs": 700,
            "outputPath": "demo.gif"
        }))
        .unwrap();
        assert_eq!(rec.tool, "browser_record");
        assert_eq!(rec.args["op"], "start");
        assert_eq!(rec.args["mode"], "auto");
        assert_eq!(rec.args["front"], true);
        assert_eq!(rec.args["fps"], 4);
        assert_eq!(rec.args["outputPath"], "demo.gif");

        let paste_call = unfold_browser_call(json!({
            "action": "paste",
            "text": "# Title\n\n| A | B |\n|---|---|\n| 1 | 2 |",
            "format": "auto",
            "imagePath": "chart.png",
            "clear": true
        }))
        .unwrap();
        assert_eq!(paste_call.tool, "browser_paste");
        assert_eq!(paste_call.args["format"], "auto");
        assert_eq!(paste_call.args["imagePath"], "chart.png");
        assert_eq!(paste_call.args["clear"], true);

        let nodes_call = unfold_browser_call(json!({ "action": "nodes" })).unwrap();
        assert_eq!(nodes_call.tool, "browser_tabs");
        assert_eq!(nodes_call.args["action"], "nodes");

        let use_node_call = unfold_browser_call(json!({
            "action": "use_node",
            "node": "office"
        }))
        .unwrap();
        assert_eq!(use_node_call.tool, "browser_tabs");
        assert_eq!(use_node_call.args["action"], "use_node");
        assert_eq!(use_node_call.args["node"], "office");
    }

    #[test]
    fn rewrites_tool_names_for_one_tool_mode() {
        let mut res = json!({
            "content": [
                { "type": "text", "text": "Use browser_network_detail, browser_canvas_text, browser_paste, browser_record, or browser_tabs with action browsers." }
            ]
        });
        rewrite_result_for_one_tool(&mut res);
        assert_eq!(
            res["content"][0]["text"],
            "Use the network_detail action, the canvas_text action, the paste action, the record action, or the browsers action."
        );
    }
}
