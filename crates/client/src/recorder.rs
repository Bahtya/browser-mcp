use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::Value;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::image_util::{
    decode_and_resize_rgba, draw_click_ring, draw_progress_bar, encode_animated_gif,
    frames_visually_equal, GifFrameInput,
};
use crate::relay::BrowserRelay;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecordingMode {
    Auto,
    Interval,
    Actions,
}

impl RecordingMode {
    fn parse(s: &str) -> Result<Self, String> {
        match s.trim().to_ascii_lowercase().as_str() {
            "" | "auto" => Ok(Self::Auto),
            "interval" => Ok(Self::Interval),
            "actions" => Ok(Self::Actions),
            other => Err(format!(
                "BAD_ARGS: unknown record mode {other:?}; use auto, interval, or actions"
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Auto => "auto",
            Self::Interval => "interval",
            Self::Actions => "actions",
        }
    }
}

#[derive(Debug, Clone)]
pub struct RecordStartOptions {
    pub mode: RecordingMode,
    pub fps: u32,
    pub max_width: u32,
    pub max_duration_secs: u64,
    pub max_frames: usize,
    pub frame_delay_ms: u32,
    pub speed: f64,
    pub loop_count: u16,
    pub show_clicks: bool,
    pub show_progress: bool,
    pub front: bool,
    pub output_path: PathBuf,
    pub tab: Option<Value>,
}

impl RecordStartOptions {
    pub fn from_args(args: &Value) -> Result<Self, String> {
        let mode_str = args.get("mode").and_then(Value::as_str).unwrap_or("auto");
        let mode = RecordingMode::parse(mode_str)?;

        let fps = args
            .get("fps")
            .and_then(Value::as_u64)
            .unwrap_or(3)
            .clamp(1, 10) as u32;
        let max_width = args
            .get("maxWidth")
            .and_then(Value::as_u64)
            .unwrap_or(800)
            .clamp(320, 1280) as u32;
        let max_duration_secs = args
            .get("maxDuration")
            .and_then(Value::as_u64)
            .unwrap_or(90)
            .clamp(5, 300);
        let max_frames = args
            .get("maxFrames")
            .and_then(Value::as_u64)
            .unwrap_or(180)
            .clamp(10, 300) as usize;
        let frame_delay_ms = args
            .get("frameDelayMs")
            .and_then(Value::as_u64)
            .unwrap_or(900)
            .clamp(100, 5000) as u32;
        let speed = args
            .get("speed")
            .and_then(Value::as_f64)
            .unwrap_or(1.0)
            .clamp(0.25, 4.0);
        let loop_count = args
            .get("loopCount")
            .and_then(Value::as_u64)
            .unwrap_or(0)
            .min(u16::MAX as u64) as u16;
        let show_clicks = args
            .get("showClicks")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let show_progress = args
            .get("showProgress")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        let front = args
            .get("front")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let output_path = if let Some(p) = args.get("outputPath").and_then(Value::as_str) {
            let trimmed = p.trim();
            if trimmed.is_empty() {
                default_output_path()
            } else {
                ensure_gif_extension(PathBuf::from(trimmed))
            }
        } else {
            default_output_path()
        };

        let tab = args.get("tab").cloned();

        Ok(Self {
            mode,
            fps,
            max_width,
            max_duration_secs,
            max_frames,
            frame_delay_ms,
            speed,
            loop_count,
            show_clicks,
            show_progress,
            front,
            output_path,
            tab,
        })
    }
}

fn ensure_gif_extension(mut path: PathBuf) -> PathBuf {
    if path.extension().is_none() {
        path.set_extension("gif");
    }
    path
}

fn default_output_path() -> PathBuf {
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let base_dir = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(|home| PathBuf::from(home).join("Videos").join("browser-mcp"))
        .unwrap_or_else(|| std::env::temp_dir().join("browser-mcp"));
    base_dir.join(format!("rec-{ts}.gif"))
}

struct BufferedFrame {
    rgba: image::RgbaImage,
    captured_at: Instant,
    explicit_delay_ms: Option<u32>,
}

struct RecordingInner {
    options: RecordStartOptions,
    started_at: Instant,
    dims: Option<(u32, u32)>,
    frames: Vec<BufferedFrame>,
    skipped_duplicates: usize,
    last_error: Option<String>,
    auto_stopped_reason: Option<String>,
}

struct ActiveSession {
    inner: Arc<Mutex<RecordingInner>>,
    capture_in_flight: Arc<AtomicBool>,
    stop_token: CancellationToken,
    bg_task: Option<JoinHandle<()>>,
}

#[derive(Default)]
pub struct RecordingManager {
    sessions: Mutex<HashMap<String, ActiveSession>>,
}

impl RecordingManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn handle_command(
        &self,
        relay: &Arc<BrowserRelay>,
        session_id: &str,
        args: &Value,
    ) -> Result<String, String> {
        let op = args
            .get("op")
            .and_then(Value::as_str)
            .unwrap_or("status")
            .trim()
            .to_ascii_lowercase();

        match op.as_str() {
            "start" => self.start(relay, session_id, args).await,
            "stop" => {
                let out_override = args
                    .get("outputPath")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| ensure_gif_extension(PathBuf::from(s)));
                self.stop(relay, session_id, out_override).await
            }
            "status" => Ok(self.status_text(session_id)),
            "frame" => self.manual_frame(relay, session_id, args).await,
            "cancel" => Ok(self.cancel_with_message(session_id)),
            other => Err(format!(
                "BAD_ARGS: unknown record op {other:?}; use start, stop, status, frame, or cancel"
            )),
        }
    }

    pub async fn start(
        &self,
        relay: &Arc<BrowserRelay>,
        session_id: &str,
        args: &Value,
    ) -> Result<String, String> {
        {
            let guard = self.sessions.lock().unwrap();
            if guard.contains_key(session_id) {
                return Err(
                    "UNACTIONABLE: a recording is already active in this session; call record(op=\"stop\") or record(op=\"cancel\") first."
                        .to_string(),
                );
            }
        }

        let options = RecordStartOptions::from_args(args)?;
        let inner = Arc::new(Mutex::new(RecordingInner {
            options: options.clone(),
            started_at: Instant::now(),
            dims: None,
            frames: Vec::new(),
            skipped_duplicates: 0,
            last_error: None,
            auto_stopped_reason: None,
        }));
        let capture_in_flight = Arc::new(AtomicBool::new(false));
        let stop_token = CancellationToken::new();

        // Capture initial frame synchronously so domain/permission/tab errors surface immediately.
        capture_one_frame(
            relay,
            session_id,
            &inner,
            &capture_in_flight,
            None,
            None,
            options.front,
        )
        .await?;

        let bg_task = if options.mode != RecordingMode::Actions {
            let relay_bg = relay.clone();
            let sid = session_id.to_string();
            let inner_bg = inner.clone();
            let inflight_bg = capture_in_flight.clone();
            let token_bg = stop_token.clone();
            let interval_ms = (1000 / options.fps.max(1)).max(100) as u64;
            let max_duration = Duration::from_secs(options.max_duration_secs);
            let max_frames = options.max_frames;

            Some(tokio::spawn(async move {
                let mut ticker = tokio::time::interval(Duration::from_millis(interval_ms));
                ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                // Consume first immediate tick since initial frame was captured above.
                ticker.tick().await;

                loop {
                    tokio::select! {
                        _ = token_bg.cancelled() => break,
                        _ = ticker.tick() => {}
                    }

                    let (elapsed, frame_count) = {
                        let st = inner_bg.lock().unwrap();
                        (st.started_at.elapsed(), st.frames.len())
                    };
                    if elapsed >= max_duration {
                        let mut st = inner_bg.lock().unwrap();
                        st.auto_stopped_reason =
                            Some(format!("reached maxDuration ({}s)", max_duration.as_secs()));
                        break;
                    }
                    if frame_count >= max_frames {
                        let mut st = inner_bg.lock().unwrap();
                        st.auto_stopped_reason = Some(format!("reached maxFrames ({max_frames})"));
                        break;
                    }

                    if let Err(err) =
                        capture_one_frame(&relay_bg, &sid, &inner_bg, &inflight_bg, None, None, false).await
                    {
                        let mut st = inner_bg.lock().unwrap();
                        st.last_error = Some(err.clone());
                        if err.contains("PERMISSION_DENIED") || err.contains("disconnected") {
                            st.auto_stopped_reason = Some(err);
                            break;
                        }
                    }
                }
            }))
        } else {
            None
        };

        let dims_text = {
            let st = inner.lock().unwrap();
            st.dims
                .map(|(w, h)| format!("{w}x{h}"))
                .unwrap_or_else(|| "auto".to_string())
        };

        {
            let mut guard = self.sessions.lock().unwrap();
            if guard.contains_key(session_id) {
                stop_token.cancel();
                if let Some(h) = bg_task {
                    h.abort();
                }
                return Err(
                    "UNACTIONABLE: a concurrent recording was started in this session".to_string(),
                );
            }
            guard.insert(
                session_id.to_string(),
                ActiveSession {
                    inner,
                    capture_in_flight,
                    stop_token,
                    bg_task,
                },
            );
        }

        Ok(format!(
            "Recording started (mode={}, fps={}, size={}, maxDuration={}s, maxFrames={}).\nOutput target: {}",
            options.mode.as_str(),
            options.fps,
            dims_text,
            options.max_duration_secs,
            options.max_frames,
            options.output_path.display()
        ))
    }

    pub async fn manual_frame(
        &self,
        relay: &Arc<BrowserRelay>,
        session_id: &str,
        args: &Value,
    ) -> Result<String, String> {
        let (inner, inflight) = {
            let guard = self.sessions.lock().unwrap();
            let active = guard.get(session_id).ok_or_else(|| {
                "BAD_ARGS: no active recording in this session; call record(op=\"start\") first."
                    .to_string()
            })?;
            (active.inner.clone(), active.capture_in_flight.clone())
        };

        let explicit_delay = args
            .get("delayMs")
            .and_then(Value::as_u64)
            .map(|d| d.clamp(50, 5000) as u32);
        let xy = extract_xy_from_args(args);

        let added = capture_one_frame(
            relay,
            session_id,
            &inner,
            &inflight,
            xy,
            explicit_delay.or(Some(900)),
            false,
        )
        .await?;

        let (count, skipped) = {
            let st = inner.lock().unwrap();
            (st.frames.len(), st.skipped_duplicates)
        };
        Ok(format!(
            "{} (buffered frames: {count}, deduplicated static ticks: {skipped})",
            if added {
                "Captured keyframe"
            } else {
                "Frame unchanged; extended hold"
            }
        ))
    }

    pub async fn on_action_completed(
        &self,
        relay: &Arc<BrowserRelay>,
        session_id: &str,
        tool: &str,
        args: &Value,
    ) {
        if !is_recordable_action(tool) {
            return;
        }
        let (inner, inflight, mode, frame_count, max_frames) = {
            let guard = self.sessions.lock().unwrap();
            let Some(active) = guard.get(session_id) else {
                return;
            };
            let st = active.inner.lock().unwrap();
            (
                active.inner.clone(),
                active.capture_in_flight.clone(),
                st.options.mode,
                st.frames.len(),
                st.options.max_frames,
            )
        };

        if mode == RecordingMode::Interval || frame_count >= max_frames {
            return;
        }

        let xy = extract_action_highlight(tool, args);
        let _ = capture_one_frame(relay, session_id, &inner, &inflight, xy, None, false).await;
    }

    pub async fn stop(
        &self,
        relay: &Arc<BrowserRelay>,
        session_id: &str,
        output_path_override: Option<PathBuf>,
    ) -> Result<String, String> {
        let mut active = {
            let mut guard = self.sessions.lock().unwrap();
            guard.remove(session_id).ok_or_else(|| {
                "BAD_ARGS: no active recording in this session.".to_string()
            })?
        };

        active.stop_token.cancel();
        if let Some(handle) = active.bg_task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(2), handle).await;
        }

        // Capture a final closing frame if space remains.
        let can_capture_final = {
            let st = active.inner.lock().unwrap();
            st.frames.len() < st.options.max_frames
        };
        if can_capture_final {
            let _ = capture_one_frame(
                relay,
                session_id,
                &active.inner,
                &active.capture_in_flight,
                None,
                None,
                false,
            )
            .await;
        }

        let stop_time = Instant::now();
        let (options, dims, skipped_duplicates, auto_reason, last_err, raw_frames) = {
            let mut st = active.inner.lock().unwrap();
            let frames = std::mem::take(&mut st.frames);
            (
                st.options.clone(),
                st.dims,
                st.skipped_duplicates,
                st.auto_stopped_reason.clone(),
                st.last_error.clone(),
                frames,
            )
        };

        if raw_frames.is_empty() {
            return Err(format!(
                "RECORDING_EMPTY: no frames captured{}",
                last_err
                    .map(|e| format!(" ({e})"))
                    .unwrap_or_default()
            ));
        }

        let final_path = output_path_override.unwrap_or_else(|| options.output_path.clone());
        let gif_frames = build_gif_frames(&options, raw_frames, stop_time);
        let encoded_count = gif_frames.len();
        let total_gif_ms: u64 = gif_frames.iter().map(|f| f.delay_ms as u64).sum();
        let loop_count = options.loop_count;

        let path_for_write = final_path.clone();
        let bytes_written = tokio::task::spawn_blocking(move || -> Result<usize, String> {
            let gif_bytes = encode_animated_gif(&gif_frames, loop_count)?;
            if let Some(parent) = path_for_write.parent() {
                if !parent.as_os_str().is_empty() {
                    std::fs::create_dir_all(parent).map_err(|e| {
                        format!(
                            "failed to create output directory {}: {e}",
                            parent.display()
                        )
                    })?;
                }
            }
            std::fs::write(&path_for_write, &gif_bytes).map_err(|e| {
                format!(
                    "failed to write GIF to {}: {e}",
                    path_for_write.display()
                )
            })?;
            Ok(gif_bytes.len())
        })
        .await
        .map_err(|e| format!("GIF encoding task failed: {e}"))??;

        let dims_str = dims
            .map(|(w, h)| format!("{w}x{h}"))
            .unwrap_or_else(|| "unknown".to_string());
        let kb = bytes_written as f64 / 1024.0;
        let secs = total_gif_ms as f64 / 1000.0;
        let mut msg = format!(
            "GIF recording saved: {}\nFrames: {encoded_count} kept ({skipped_duplicates} static ticks deduplicated) | Size: {dims_str} | Playback: {secs:.2}s ({:.1} KB, speed={}x)",
            final_path.display(),
            kb,
            options.speed
        );
        if let Some(reason) = auto_reason {
            msg.push_str(&format!("\nNote: background capture stopped early ({reason})."));
        }
        Ok(msg)
    }

    pub fn status_text(&self, session_id: &str) -> String {
        let guard = self.sessions.lock().unwrap();
        let Some(active) = guard.get(session_id) else {
            return "No active recording in this session.".to_string();
        };
        let st = active.inner.lock().unwrap();
        let elapsed = st.started_at.elapsed().as_secs_f64();
        let dims = st
            .dims
            .map(|(w, h)| format!("{w}x{h}"))
            .unwrap_or_else(|| "pending".to_string());
        let mut out = format!(
            "Recording ACTIVE: mode={}, elapsed={elapsed:.1}s/{}s, frames={}/{}, skippedDuplicates={}, size={dims}, output={}",
            st.options.mode.as_str(),
            st.options.max_duration_secs,
            st.frames.len(),
            st.options.max_frames,
            st.skipped_duplicates,
            st.options.output_path.display()
        );
        if let Some(reason) = &st.auto_stopped_reason {
            out.push_str(&format!("\nBackground loop halted: {reason}"));
        }
        out
    }

    pub fn cancel(&self, session_id: &str) -> bool {
        let active = {
            let mut guard = self.sessions.lock().unwrap();
            guard.remove(session_id)
        };
        if let Some(mut act) = active {
            act.stop_token.cancel();
            if let Some(h) = act.bg_task.take() {
                h.abort();
            }
            true
        } else {
            false
        }
    }

    pub fn cancel_with_message(&self, session_id: &str) -> String {
        if self.cancel(session_id) {
            "Recording cancelled and buffered frames discarded.".to_string()
        } else {
            "No active recording in this session.".to_string()
        }
    }
}

fn build_gif_frames(
    options: &RecordStartOptions,
    raw_frames: Vec<BufferedFrame>,
    stop_time: Instant,
) -> Vec<GifFrameInput> {
    let total = raw_frames.len();
    let mut out = Vec::with_capacity(total);

    for (i, mut bf) in raw_frames.into_iter().enumerate() {
        let base_delay_ms = if let Some(explicit) = bf.explicit_delay_ms {
            explicit
        } else if options.mode == RecordingMode::Actions {
            options.frame_delay_ms
        } else if i + 1 < total {
            // Delay for Auto / Interval uses actual elapsed wall time to next distinct frame.
            // (We compute from next frame below via a second pass or lookahead; handled cleanly via peekable/slice).
            options.frame_delay_ms
        } else {
            let tail = stop_time
                .saturating_duration_since(bf.captured_at)
                .as_millis() as u32;
            tail.max(options.frame_delay_ms).min(2000)
        };

        if options.show_progress && total > 1 {
            let progress = (i + 1) as f32 / total as f32;
            draw_progress_bar(&mut bf.rgba, progress);
        }

        out.push((bf.captured_at, bf.explicit_delay_ms, base_delay_ms, bf.rgba));
    }

    if options.mode != RecordingMode::Actions && out.len() > 1 {
        for i in 0..(out.len() - 1) {
            if out[i].1.is_none() {
                let dt = out[i + 1]
                    .0
                    .saturating_duration_since(out[i].0)
                    .as_millis() as u32;
                out[i].2 = dt.clamp(80, 3000);
            }
        }
    }

    out.into_iter()
        .map(|(_, _, raw_delay, rgba)| {
            let scaled = ((raw_delay as f64) / options.speed).round() as u32;
            GifFrameInput {
                rgba,
                delay_ms: scaled.clamp(50, 3000),
            }
        })
        .collect()
}

async fn capture_one_frame(
    relay: &Arc<BrowserRelay>,
    session_id: &str,
    inner: &Arc<Mutex<RecordingInner>>,
    inflight: &Arc<AtomicBool>,
    highlight_xy: Option<(f64, f64)>,
    explicit_delay_ms: Option<u32>,
    bring_front: bool,
) -> Result<bool, String> {
    if inflight
        .compare_exchange(false, true, Ordering::Acquire, Ordering::Relaxed)
        .is_err()
    {
        return Ok(false);
    }

    let _reset = InFlightGuard(inflight.clone());

    let (tab_arg, max_width, fixed_dims, show_clicks, max_frames) = {
        let st = inner.lock().unwrap();
        (
            st.options.tab.clone(),
            st.options.max_width,
            st.dims,
            st.options.show_clicks,
            st.options.max_frames,
        )
    };

    let mut shot_args = serde_json::Map::new();
    if let Some(tab) = tab_arg {
        shot_args.insert("tab".to_string(), tab);
    }
    if bring_front {
        shot_args.insert("front".to_string(), Value::Bool(true));
    }
    let shot_res = relay
        .call(
            session_id,
            "browser_screenshot",
            Value::Object(shot_args),
            Duration::from_secs(25),
        )
        .await?;

    if shot_res.get("isError").and_then(Value::as_bool) == Some(true) {
        let err_msg = shot_res
            .get("content")
            .and_then(Value::as_array)
            .and_then(|arr| arr.first())
            .and_then(|item| item.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("screenshot failed")
            .to_string();
        return Err(err_msg);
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
        })
        .ok_or_else(|| "screenshot returned no image payload".to_string())?;

    let (mut rgba, raw_w, raw_h) = decode_and_resize_rgba(b64, max_width, fixed_dims)
        .ok_or_else(|| "failed to decode screenshot image".to_string())?;

    if show_clicks {
        if let Some((vx, vy)) = highlight_xy {
            let (tw, th) = rgba.dimensions();
            let sx = ((vx / raw_w as f64) * tw as f64)
                .round()
                .clamp(0.0, (tw.saturating_sub(1)) as f64) as u32;
            let sy = ((vy / raw_h as f64) * th as f64)
                .round()
                .clamp(0.0, (th.saturating_sub(1)) as f64) as u32;
            draw_click_ring(&mut rgba, sx, sy);
        }
    }

    let mut st = inner.lock().unwrap();
    if st.frames.len() >= max_frames {
        return Ok(false);
    }
    if st.dims.is_none() {
        st.dims = Some(rgba.dimensions());
    }

    let is_forced = highlight_xy.is_some() || explicit_delay_ms.is_some();
    if !is_forced {
        if let Some(prev) = st.frames.last() {
            if frames_visually_equal(&prev.rgba, &rgba) {
                st.skipped_duplicates += 1;
                return Ok(false);
            }
        }
    }

    st.frames.push(BufferedFrame {
        rgba,
        captured_at: Instant::now(),
        explicit_delay_ms,
    });
    Ok(true)
}

struct InFlightGuard(Arc<AtomicBool>);

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::Release);
    }
}

fn is_recordable_action(tool: &str) -> bool {
    matches!(
        tool,
        "browser_click"
            | "browser_type"
            | "browser_paste"
            | "browser_press"
            | "browser_drag"
            | "browser_navigate"
            | "browser_select"
            | "browser_scroll"
            | "browser_hover"
            | "browser_upload"
            | "browser_dialog"
    )
}

fn extract_xy_from_args(args: &Value) -> Option<(f64, f64)> {
    let x = args.get("x").and_then(Value::as_f64)?;
    let y = args.get("y").and_then(Value::as_f64)?;
    if x.is_finite() && y.is_finite() {
        Some((x, y))
    } else {
        None
    }
}

fn extract_action_highlight(tool: &str, args: &Value) -> Option<(f64, f64)> {
    match tool {
        "browser_click" | "browser_hover" => extract_xy_from_args(args),
        "browser_drag" => {
            let x = args.get("toX").and_then(Value::as_f64)?;
            let y = args.get("toY").and_then(Value::as_f64)?;
            if x.is_finite() && y.is_finite() {
                Some((x, y))
            } else {
                None
            }
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
    use base64::Engine;
    use image::codecs::gif::GifDecoder;
    use image::{AnimationDecoder, ImageFormat, RgbImage};
    use serde_json::json;
    use std::io::Cursor;
    use tokio::sync::mpsc;

    fn solid_png_b64(r: u8, g: u8, b: u8) -> String {
        let img = RgbImage::from_fn(640, 360, |_, _| image::Rgb([r, g, b]));
        let mut bytes = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut bytes, ImageFormat::Png)
            .unwrap();
        BASE64_STANDARD.encode(bytes.into_inner())
    }

    fn workspace_tmp_dir(name: &str) -> PathBuf {
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("target")
            .join("tmp")
            .join(name);
        let _ = std::fs::create_dir_all(&dir);
        dir
    }

    #[test]
    fn parses_and_clamps_record_start_options() {
        let def = RecordStartOptions::from_args(&json!({})).unwrap();
        assert_eq!(def.mode, RecordingMode::Auto);
        assert_eq!(def.fps, 3);
        assert_eq!(def.max_width, 800);
        assert_eq!(def.max_duration_secs, 90);
        assert_eq!(def.max_frames, 180);
        assert_eq!(def.frame_delay_ms, 900);
        assert_eq!(def.speed, 1.0);
        assert_eq!(def.loop_count, 0);
        assert!(def.show_clicks);
        assert!(def.show_progress);
        assert!(!def.front);
        assert_eq!(
            def.output_path.extension().and_then(|s| s.to_str()),
            Some("gif")
        );

        let clamped = RecordStartOptions::from_args(&json!({
            "mode": "INTERVAL",
            "fps": 99,
            "maxWidth": 100,
            "maxDuration": 999,
            "maxFrames": 1,
            "frameDelayMs": 99999,
            "speed": 10.0,
            "loopCount": 2,
            "showClicks": false,
            "showProgress": false,
            "front": true,
            "outputPath": "demo_capture"
        }))
        .unwrap();
        assert_eq!(clamped.mode, RecordingMode::Interval);
        assert_eq!(clamped.fps, 10);
        assert_eq!(clamped.max_width, 320);
        assert_eq!(clamped.max_duration_secs, 300);
        assert_eq!(clamped.max_frames, 10);
        assert_eq!(clamped.frame_delay_ms, 5000);
        assert_eq!(clamped.speed, 4.0);
        assert_eq!(clamped.loop_count, 2);
        assert!(!clamped.show_clicks);
        assert!(!clamped.show_progress);
        assert!(clamped.front);
        assert_eq!(
            clamped.output_path.extension().and_then(|s| s.to_str()),
            Some("gif")
        );

        assert!(RecordStartOptions::from_args(&json!({ "mode": "bogus" })).is_err());
    }

    #[tokio::test]
    async fn recorder_handles_inactive_double_start_cancel_and_dedup() {
        let relay = BrowserRelay::new();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let _node = relay.add_node(
            "unit".into(),
            "127.0.0.1:19225".into(),
            "0.2.0".into(),
            vec![browser_mcp_protocol::NodeBrowserInfo {
                browser_id: "b1".into(),
                name: "Edge 131".into(),
                version: "0.2.0".into(),
                agent: "Edg/131".into(),
                ext_node_name: None,
                connected_at_ms: 1,
            }],
            tx,
        );

        let png_same = solid_png_b64(40, 80, 120);
        let relay_bg = relay.clone();
        let mock_ext = tokio::spawn(async move {
            while let Some(raw) = rx.recv().await {
                if let Ok(browser_mcp_protocol::HubToNodeMessage::ToolCall { id, .. }) =
                    serde_json::from_str(&raw)
                {
                    relay_bg.resolve_answer(
                        &id,
                        json!({
                            "content": [
                                { "type": "image", "data": png_same, "mimeType": "image/png" }
                            ]
                        }),
                    );
                }
            }
        });

        let mgr = relay.recorder();
        assert_eq!(mgr.status_text("s1"), "No active recording in this session.");
        assert_eq!(
            mgr.cancel_with_message("s1"),
            "No active recording in this session."
        );
        assert!(mgr.stop(&relay, "s1", None).await.unwrap_err().contains("BAD_ARGS"));
        assert!(mgr
            .manual_frame(&relay, "s1", &json!({}))
            .await
            .unwrap_err()
            .contains("BAD_ARGS"));

        let out_dir = workspace_tmp_dir("recorder-unit-test");
        let nested_gif = out_dir.join("nested").join("interval-dedup.gif");
        let _ = std::fs::remove_dir_all(&out_dir);

        let started = mgr
            .start(
                &relay,
                "s1",
                &json!({ "mode": "interval", "fps": 10, "maxWidth": 400 }),
            )
            .await
            .unwrap();
        assert!(started.contains("mode=interval"));

        let dup_err = mgr.start(&relay, "s1", &json!({})).await.unwrap_err();
        assert!(dup_err.contains("UNACTIONABLE"));

        // Non-mutating actions should not force frames, while click captures highlighted frame.
        mgr.on_action_completed(&relay, "s1", "browser_snapshot", &json!({}))
            .await;

        assert!(mgr
            .cancel_with_message("s1")
            .contains("cancelled"));
        assert_eq!(mgr.status_text("s1"), "No active recording in this session.");

        // Re-start in interval mode so background ticks deduplicate identical screenshots
        mgr.start(
            &relay,
            "s1",
            &json!({ "mode": "interval", "fps": 10, "maxWidth": 400 }),
        )
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(260)).await;
        // Inject a click frame via on_action_completed in auto mode test separately; check status here
        let st = mgr.status_text("s1");
        assert!(st.contains("skippedDuplicates="), "status={st}");
        assert!(!st.contains("skippedDuplicates=0"), "expected dedup in {st}");

        let stopped = mgr.stop(&relay, "s1", Some(nested_gif.clone())).await.unwrap();
        assert!(stopped.contains("GIF recording saved"));
        let bytes = std::fs::read(&nested_gif).unwrap();
        assert!(bytes.starts_with(b"GIF89a"));
        let frames = GifDecoder::new(Cursor::new(bytes))
            .unwrap()
            .into_frames()
            .collect_frames()
            .unwrap();
        assert!(!frames.is_empty());

        // Auto mode records click highlight rings while ignoring snapshot
        let auto_gif = out_dir.join("auto-clicks.gif");
        mgr.start(
            &relay,
            "s1",
            &json!({ "mode": "auto", "fps": 2, "maxWidth": 400, "outputPath": auto_gif }),
        )
        .await
        .unwrap();
        mgr.on_action_completed(&relay, "s1", "browser_snapshot", &json!({}))
            .await;
        mgr.on_action_completed(&relay, "s1", "browser_click", &json!({ "x": 160, "y": 120 }))
            .await;
        let auto_stop = mgr.stop(&relay, "s1", None).await.unwrap();
        assert!(auto_stop.contains("Frames: 2 kept"));

        let _ = std::fs::remove_dir_all(&out_dir);
        mock_ext.abort();
    }

    #[tokio::test]
    async fn recorder_stops_on_permission_denied_and_session_cleanup() {
        let relay = BrowserRelay::new();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let _node = relay.add_node(
            "unit".into(),
            "127.0.0.1:19225".into(),
            "0.2.0".into(),
            vec![browser_mcp_protocol::NodeBrowserInfo {
                browser_id: "b1".into(),
                name: "Chrome 132".into(),
                version: "0.2.0".into(),
                agent: "Chrome/132".into(),
                ext_node_name: None,
                connected_at_ms: 1,
            }],
            tx,
        );

        let png = solid_png_b64(10, 20, 30);
        let relay_bg = relay.clone();
        let mock_ext = tokio::spawn(async move {
            let mut n = 0usize;
            while let Some(raw) = rx.recv().await {
                let Ok(browser_mcp_protocol::HubToNodeMessage::ToolCall { id, .. }) =
                    serde_json::from_str(&raw)
                else {
                    continue;
                };
                n += 1;
                let res = if n == 1 {
                    json!({
                        "content": [{ "type": "image", "data": png, "mimeType": "image/png" }]
                    })
                } else {
                    json!({
                        "isError": true,
                        "content": [{ "type": "text", "text": "PERMISSION_DENIED: paused" }]
                    })
                };
                relay_bg.resolve_answer(&id, res);
            }
        });

        let mgr = relay.recorder();
        mgr.start(
            &relay,
            "s-perm",
            &json!({ "mode": "interval", "fps": 10, "maxWidth": 360 }),
        )
        .await
        .unwrap();
        tokio::time::sleep(Duration::from_millis(220)).await;
        let st = mgr.status_text("s-perm");
        assert!(st.contains("Background loop halted: PERMISSION_DENIED"), "status={st}");

        relay.cleanup_session("s-perm");
        assert_eq!(mgr.status_text("s-perm"), "No active recording in this session.");
        mock_ext.abort();
    }
}
