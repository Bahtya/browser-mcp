export const DEFAULT_GATEWAY = "ws://127.0.0.1:19225";
export const DEFAULT_TOKEN = "";
export const DEFAULT_NODE_NAME = "";

export function normalizeGatewayUrl(raw) {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) return DEFAULT_GATEWAY;
  return trimmed.replace(/^http/i, "ws").replace(/\/+$/, "");
}

export function normalizeNodeName(raw) {
  if (typeof raw !== "string") return "";
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 64);
}
