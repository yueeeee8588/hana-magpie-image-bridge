// ui/assets/app-api.js — 应用内路由统一入口
export const APP_ID = "magpie-image-bridge";

export function apiUrl(path) {
  const normalized = String(path || "").replace(/^\/+/, "");
  return `${location.origin}/api/apps/${APP_ID}/routes/${normalized}`;
}

export function appHeaders(extra = {}) {
  const headers = new Headers(extra || {});
  const ss = new URLSearchParams(location.search).get("appSurfaceSession") || "";
  if (ss) headers.set("X-Hana-App-Surface-Session", ss);
  return headers;
}

export async function apiFetch(path, init = {}, timeoutMs = 10000) {
  const headers = appHeaders(init.headers);
  if (init.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(apiUrl(path), {
    ...init,
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const isJson = (res.headers.get("content-type") || "").includes("json");
  const body = isJson ? await res.json().catch(() => null) : null;
  if (!res.ok || (body && body.ok === false)) {
    const error = new Error(body?.message || `请求失败（HTTP ${res.status}）`);
    error.status = res.status;
    error.body = body;
    throw error;
  }
  return body;
}
