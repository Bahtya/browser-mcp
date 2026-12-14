use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use base64::Engine;
use browser_mcp_protocol::{negotiate_protocol_version, JsonRpcRequest, JsonRpcResponse};
use serde_json::{json, Value};

use crate::image_util::{shrink_screenshot_to_jpeg, DEFAULT_THUMB_WIDTH};
use crate::relay::BrowserRelay;
use crate::tools::{
    browser_one_tool, is_direct_browser_tool, rewrite_result_for_one_tool, unfold_browser_call,
    BROWSER_INSTRUCTIONS,
};

pub const DEFAULT_CALL_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_PASTE_IMAGE_BYTES: usize = 10 * 1024 * 1024;

pub fn prepare_paste_image_arg(args: &mut Value) -> Result<(), String> {
    let Some(obj) = args.as_object_mut() else {
        return Ok(());
    };
    let Some(raw_path) = obj.get("imagePath").and_then(Value::as_str).map(str::trim) else {
        return Ok(());
    };
    if raw_path.is_empty() {
        obj.remove("imagePath");
        return Ok(());
    }
    let path_owned = raw_path.to_string();
    let path = Path::new(&path_owned);
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "gif" => "image/gif",
        _ => {
            return Err(format!(
                "BAD_ARGS: unsupported imagePath extension '.{ext}' (allowed: .png, .jpg, .jpeg, .webp, .gif)"
            ));
        }
    };
    let meta = std::fs::metadata(path).map_err(|err| {
        format!("BAD_ARGS: cannot read imagePath '{}': {err}", path.display())
    })?;
    if !meta.is_file() {
        return Err(format!("BAD_ARGS: imagePath '{}' is not a file", path.display()));
    }
    if meta.len() > MAX_PASTE_IMAGE_BYTES as u64 {
        return Err(format!(
            "BAD_ARGS: imagePath '{}' exceeds max size of {} bytes",
            path.display(),
            MAX_PASTE_IMAGE_BYTES
        ));
    }
    let bytes = std::fs::read(path).map_err(|err| {
        format!("BAD_ARGS: failed reading imagePath '{}': {err}", path.display())
    })?;
    if bytes.len() > MAX_PASTE_IMAGE_BYTES {
        return Err(format!(
            "BAD_ARGS: imagePath '{}' exceeds max size of {} bytes",
            path.display(),
            MAX_PASTE_IMAGE_BYTES
        ));
    }
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("image")
        .to_string();
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    obj.remove("imagePath");
    obj.insert("imageBase64".to_string(), Value::String(b64));
    obj.insert("imageMime".to_string(), Value::String(mime.to_string()));
    obj.insert("imageName".to_string(), Value::String(name));
    Ok(())
}

fn tool_result(text: impl Into<String>, is_error: bool) -> Value {
    json!({
        "content": [{ "type": "text", "text": text.into() }],
        "isError": is_error,
    })
}

pub async fn handle_mcp_message(
    relay: &Arc<BrowserRelay>,
    session_id: &str,
    raw_line: &str,
) -> Option<String> {
    let req: JsonRpcRequest = match serde_json::from_str(raw_line) {
        Ok(r) => r,
        Err(e) => {
            return Some(
                JsonRpcResponse::err(Value::Null, -32700, format!("Parse error: {e}"))
                    .to_json_line(),
            );
        }
    };

    // JSON-RPC notifications (no `id`) must never receive a response.
    let id = req.id?;

    let response = match req.method.as_str() {
        "initialize" => {
            let client_ver = req
                .params
                .as_ref()
                .and_then(|p| p.get("protocolVersion"))
                .and_then(Value::as_str);
            JsonRpcResponse::ok(
                id,
                json!({
                    "protocolVersion": negotiate_protocol_version(client_ver),
                    "capabilities": {
                        "tools": {}
                    },
                    "serverInfo": {
                        "name": "browser-mcp",
                        "title": "Browser MCP",
                        "version": env!("CARGO_PKG_VERSION"),
                    },
                    "instructions": BROWSER_INSTRUCTIONS,
                }),
            )
        }
        "ping" => JsonRpcResponse::ok(id, json!({})),
        "tools/list" => JsonRpcResponse::ok(
            id,
            json!({
                "tools": [browser_one_tool()],
            }),
        ),
        "tools/call" => {
            let params = req.params.unwrap_or(Value::Null);
            let name = params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("");
            let arguments = params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| json!({}));

            if name == "browser" {
                match unfold_browser_call(arguments) {
                    Ok(unfolded) => {
                        let mut result = execute_browser_tool(
                            relay,
                            session_id,
                            &unfolded.tool,
                            unfolded.args,
                            unfolded.wants_screenshot,
                        )
                        .await;
                        rewrite_result_for_one_tool(&mut result);
                        JsonRpcResponse::ok(id, result)
                    }
                    Err(msg) => JsonRpcResponse::ok(id, tool_result(msg, true)),
                }
            } else if is_direct_browser_tool(name) {
                let result =
                    execute_browser_tool(relay, session_id, name, arguments, false).await;
                JsonRpcResponse::ok(id, result)
            } else {
                JsonRpcResponse::err(id, -32602, format!("unknown tool {name}"))
            }
        }
        other => JsonRpcResponse::err(id, -32601, format!("method not found: {other}")),
    };

    Some(response.to_json_line())
}

async fn execute_browser_tool(
    relay: &Arc<BrowserRelay>,
    session_id: &str,
    tool: &str,
    mut args: Value,
    wants_screenshot: bool,
) -> Value {
    let tab_arg = args.get("tab").cloned();
    let node_override = args
        .as_object_mut()
        .and_then(|obj| obj.remove("node"))
        .and_then(|v| v.as_str().map(str::trim).map(str::to_string))
        .filter(|s| !s.is_empty());

    if tool == "browser_tabs" {
        let action = args.get("action").and_then(Value::as_str).unwrap_or("list");
        if action == "browsers" {
            return tool_result(relay.list_browsers(session_id), false);
        }
        if action == "nodes" {
            return tool_result(relay.list_nodes(session_id), false);
        }
        if action == "use" || action == "use_node" {
            let browser_arg = args
                .get("browser")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            let which = if action == "use_node" {
                node_override.clone().or(browser_arg)
            } else {
                browser_arg.or_else(|| node_override.clone())
            }
            .unwrap_or_default();
            return match relay.choose_browser(session_id, &which) {
                Ok(info) => tool_result(
                    format!(
                        "Calls now go to {} [node={}] ({}). Use tabs to list its tabs.",
                        info.target_id, info.node_name, info.browser_name
                    ),
                    false,
                ),
                Err(err) => tool_result(err, true),
            };
        }
    }

    if tool == "browser_record" {
        let mut result = match relay.recorder().handle_command(relay, session_id, &args).await {
            Ok(msg) => tool_result(msg, false),
            Err(err) => tool_result(err, true),
        };
        let is_error = result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if wants_screenshot && !is_error {
            attach_thumbnail_screenshot(relay, session_id, node_override.as_deref(), tab_arg, &mut result).await;
        }
        return result;
    }

    if tool == "browser_paste" {
        if let Err(err) = prepare_paste_image_arg(&mut args) {
            return tool_result(err, true);
        }
    }

    let mut result = match relay
        .call_with_node(
            session_id,
            node_override.as_deref(),
            tool,
            args.clone(),
            DEFAULT_CALL_TIMEOUT,
        )
        .await
    {
        Ok(val) => {
            if val.get("content").and_then(Value::as_array).is_none() {
                tool_result(
                    "Browser extension answered with an invalid tool result",
                    true,
                )
            } else {
                val
            }
        }
        Err(err) => return tool_result(err, true),
    };

    let is_error = result
        .get("isError")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    if tool == "browser_tabs" && !is_error {
        let action = args.get("action").and_then(Value::as_str).unwrap_or("list");
        if action == "list" && relay.browser_count() > 1 {
            let shown = match node_override.as_deref() {
                Some(sel) => relay.match_target(sel).ok(),
                None => relay.for_session(session_id),
            };
            if let Some(target) = shown {
                if let Some(content) = result.get_mut("content").and_then(Value::as_array_mut) {
                    content.insert(
                        0,
                        json!({
                            "type": "text",
                            "text": format!(
                                "These are {} [node={}]'s tabs ({}); {} browsers are connected: use browsers to list them.",
                                target.target_id,
                                target.node_name,
                                target.browser_name,
                                relay.browser_count()
                            )
                        }),
                    );
                }
            }
        }
    }

    if !is_error {
        relay
            .recorder()
            .on_action_completed(relay, session_id, tool, &args)
            .await;
    }

    if wants_screenshot && !is_error {
        attach_thumbnail_screenshot(relay, session_id, node_override.as_deref(), tab_arg, &mut result).await;
    }

    result
}

async fn attach_thumbnail_screenshot(
    relay: &Arc<BrowserRelay>,
    session_id: &str,
    node_override: Option<&str>,
    tab_arg: Option<Value>,
    result: &mut Value,
) {
    let mut shot_args = serde_json::Map::new();
    if let Some(tab) = tab_arg {
        shot_args.insert("tab".to_string(), tab);
    }
    let Ok(shot_res) = relay
        .call_with_node(
            session_id,
            node_override,
            "browser_screenshot",
            Value::Object(shot_args),
            Duration::from_secs(25),
        )
        .await
    else {
        return;
    };

    if shot_res.get("isError").and_then(Value::as_bool) == Some(true) {
        return;
    }

    let b64 = shot_res
        .get("content")
        .and_then(Value::as_array)
        .and_then(|items| {
            items.iter().find_map(|item| {
                if item.get("type").and_then(Value::as_str) == Some("image") {
                    item.get("data").and_then(Value::as_str)
                } else {
                    None
                }
            })
        });

    let Some(raw_b64) = b64 else {
        return;
    };

    if let Some(shrunk) = shrink_screenshot_to_jpeg(raw_b64, DEFAULT_THUMB_WIDTH) {
        if let Some(content) = result.get_mut("content").and_then(Value::as_array_mut) {
            content.push(json!({
                "type": "image",
                "data": shrunk,
                "mimeType": "image/jpeg"
            }));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn handles_protocol_edge_cases_and_errors() {
        let relay = BrowserRelay::new();

        let bad_json = handle_mcp_message(&relay, "s1", "{not json").await.unwrap();
        let bad_v: Value = serde_json::from_str(&bad_json).unwrap();
        assert_eq!(bad_v["error"]["code"], -32700);

        let notif = handle_mcp_message(
            &relay,
            "s1",
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        )
        .await;
        assert!(notif.is_none());

        let ping = handle_mcp_message(&relay, "s1", r#"{"jsonrpc":"2.0","id":1,"method":"ping"}"#)
            .await
            .unwrap();
        let ping_v: Value = serde_json::from_str(&ping).unwrap();
        assert_eq!(ping_v["result"], json!({}));

        let unknown_method = handle_mcp_message(
            &relay,
            "s1",
            r#"{"jsonrpc":"2.0","id":2,"method":"resources/list"}"#,
        )
        .await
        .unwrap();
        let um_v: Value = serde_json::from_str(&unknown_method).unwrap();
        assert_eq!(um_v["error"]["code"], -32601);

        let unknown_tool = handle_mcp_message(
            &relay,
            "s1",
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"other","arguments":{}}}"#,
        )
        .await
        .unwrap();
        let ut_v: Value = serde_json::from_str(&unknown_tool).unwrap();
        assert_eq!(ut_v["error"]["code"], -32602);

        let bad_action = handle_mcp_message(
            &relay,
            "s1",
            r#"{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"browser","arguments":{"action":"bogus"}}}"#,
        )
        .await
        .unwrap();
        let ba_v: Value = serde_json::from_str(&bad_action).unwrap();
        assert_eq!(ba_v["result"]["isError"], true);
        assert!(ba_v["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("BAD_ARGS"));

        let no_browser = handle_mcp_message(
            &relay,
            "s1",
            r#"{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"browser","arguments":{"action":"snapshot"}}}"#,
        )
        .await
        .unwrap();
        let nb_v: Value = serde_json::from_str(&no_browser).unwrap();
        assert_eq!(nb_v["result"]["isError"], true);
        assert!(nb_v["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("not connected"));

        let direct_browsers = handle_mcp_message(
            &relay,
            "s1",
            r#"{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"browser_tabs","arguments":{"action":"browsers"}}}"#,
        )
        .await
        .unwrap();
        let db_v: Value = serde_json::from_str(&direct_browsers).unwrap();
        assert_eq!(db_v["result"]["isError"], false);
        assert!(db_v["result"]["content"][0]["text"]
            .as_str()
            .unwrap()
            .contains("not connected"));
    }

    #[test]
    fn prepares_paste_image_from_disk_and_rejects_bad_inputs() {
        let tmp_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target/tmp");
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let png_path = tmp_dir.join("test_paste_img.png");
        let tiny_png: &[u8] = &[0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n'];
        std::fs::write(&png_path, tiny_png).unwrap();

        let mut args = json!({ "imagePath": png_path.to_string_lossy() });
        prepare_paste_image_arg(&mut args).unwrap();
        assert!(args.get("imagePath").is_none());
        assert_eq!(args["imageMime"], "image/png");
        assert_eq!(args["imageName"], "test_paste_img.png");
        assert_eq!(
            args["imageBase64"],
            base64::engine::general_purpose::STANDARD.encode(tiny_png)
        );
        let _ = std::fs::remove_file(&png_path);

        let mut bad_ext = json!({ "imagePath": "C:\\fake\\doc.svg" });
        let err = prepare_paste_image_arg(&mut bad_ext).unwrap_err();
        assert!(err.contains("BAD_ARGS"));

        let mut missing = json!({ "imagePath": tmp_dir.join("does_not_exist.png").to_string_lossy() });
        let err2 = prepare_paste_image_arg(&mut missing).unwrap_err();
        assert!(err2.contains("BAD_ARGS"));
    }
}
