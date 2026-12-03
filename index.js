import { defineApp } from "./sdk/app-contract/server-client.js";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const APP_VERSION = "0.2.0";
const DEFAULT_URL = "http://127.0.0.1:2048/v1beta";
const LIMIT = 33554432;
const RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"];
const RESOLUTIONS = ["512", "1K", "2K", "4K"];
const EXTENSIONS = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif" };

function normalizeResolution(value) {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return undefined;
  return /^(\d+)k$/i.test(trimmed) ? trimmed.toUpperCase() : trimmed;
}

function validateBaseUrl(rawUrl, label = "入口") {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error(`${label} baseUrl 不能为空`);
  }
  const baseUrl = rawUrl.trim().replace(/\/+$/, "");
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`${label} baseUrl 不是合法 URL`);
  }
  if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "localhost"].includes(url.hostname) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${label} baseUrl must be an HTTP(S) loopback URL without credentials, query or fragment`);
  }
  const gatewayOrigin = baseUrl.replace(/\/(?:v1beta|v1)$/i, "");
  return { baseUrl, gatewayOrigin };
}

function validateEndpoint(ep, index, seenIds) {
  if (!ep || typeof ep !== "object" || Array.isArray(ep)) {
    throw new Error(`第 ${index + 1} 条入口配置必须是对象`);
  }
  const id = typeof ep.id === "string" ? ep.id.trim() : "";
  if (!id) throw new Error(`第 ${index + 1} 条入口的 id 不能为空`);
  if (seenIds.has(id)) throw new Error(`入口 id "${id}" 重复`);
  seenIds.add(id);

  const name = typeof ep.name === "string" ? ep.name.trim() : "";
  if (!name) throw new Error(`入口 "${id}" 的名称不能为空`);
  if (name.length > 40) throw new Error(`入口 "${id}" 的名称不能超过 40 个字符`);

  const { baseUrl } = validateBaseUrl(ep.baseUrl, `[${name}]`);
  if (typeof ep.apiKey !== "string") throw new Error(`[${name}] 的 apiKey 必须是字符串`);
  const apiKey = ep.apiKey.trim();

  if (ep.enabled !== undefined && typeof ep.enabled !== "boolean") {
    throw new Error(`[${name}] 的 enabled 必须是布尔值`);
  }
  const enabled = ep.enabled ?? true;
  return { id, name, baseUrl, apiKey, enabled };
}

function validateEndpoints(list) {
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error("endpoints 必须是非空数组");
  }
  const seenIds = new Set();
  return list.map((ep, index) => validateEndpoint(ep, index, seenIds));
}

async function getEndpoints(sdk) {
  const stored = await sdk.storage?.global?.get?.("endpoints");
  if (Array.isArray(stored) && stored.length > 0) {
    return stored;
  }
  const settings = await sdk.config.getAll();
  const rawUrl = typeof settings?.baseUrl === "string" && settings.baseUrl.trim() ? settings.baseUrl : DEFAULT_URL;
  const baseUrl = rawUrl.trim().replace(/\/+$/, "");
  const apiKey = typeof settings?.apiKey === "string" ? settings.apiKey.trim() : "";
  return [{ id: "ep_default", name: "本地 2048", baseUrl, apiKey, enabled: true }];
}

function resolveEndpointConfig(endpoint, submitCtx) {
  const { baseUrl, gatewayOrigin } = validateBaseUrl(endpoint.baseUrl, `[${endpoint.name}]`);
  const configuredKey = typeof endpoint.apiKey === "string" ? endpoint.apiKey.trim() : "";
  const contextKey = typeof submitCtx?.credentials?.apiKey === "string" ? submitCtx.credentials.apiKey.trim() : "";
  const apiKey = configuredKey || contextKey;
  if (!apiKey) {
    throw new Error(`生图桥接 [${endpoint.name}] API key missing: 请在 App 设置中填写 apiKey`);
  }
  return { baseUrl, gatewayOrigin, apiKey };
}

function decodeImage(data, mimeType) {
  if (!EXTENSIONS[mimeType]) throw new Error(`Unsupported image MIME type: ${mimeType}`);
  const normalized = typeof data === "string" ? data.replace(/\s/g, "") : "";
  if (!normalized || normalized.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) throw new Error("Invalid or empty image base64 data");
  const bytes = Buffer.from(normalized, "base64");
  if (!bytes.length || bytes.length > LIMIT) throw new Error("Image is empty or exceeds 33554432 bytes");
  return bytes;
}

async function responseBytes(response) {
  if (Number(response.headers.get("content-length")) > LIMIT) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}: response exceeds ${LIMIT} bytes`);
  }
  const chunks = [];
  let size = 0;
  if (response.body) {
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > LIMIT) throw new Error(`HTTP ${response.status}: response exceeds ${LIMIT} bytes`);
      chunks.push(Buffer.from(chunk));
    }
  }
  return Buffer.concat(chunks);
}

function detectImageMime(bytes) {
  if (!bytes || bytes.length < 4) return undefined;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  if (bytes.length >= 6) {
    const header6 = bytes.subarray(0, 6).toString("ascii");
    if (header6 === "GIF87a" || header6 === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12 && bytes.subarray(4, 12).toString("ascii") === "ftypavif") return "image/avif";
  return undefined;
}

function mimeFromPath(filePath) {
  if (typeof filePath !== "string" || !filePath) return undefined;
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".jpeg") return "image/jpeg";
  return Object.keys(EXTENSIONS).find(key => EXTENSIONS[key] === ext);
}

function extractResourceBytes(res) {
  if (res == null) throw new Error("Resource response is empty");
  if (Buffer.isBuffer(res)) return res;
  if (res instanceof Uint8Array) return Buffer.from(res.buffer, res.byteOffset, res.byteLength);
  if (res instanceof ArrayBuffer) return Buffer.from(res);
  if (Array.isArray(res)) return Buffer.from(res);
  if (typeof res === "string") {
    const normalized = res.replace(/^data:[^;]+;base64,/, "").replace(/\s/g, "");
    if (!normalized || normalized.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(normalized)) {
      throw new Error("Invalid base64 resource content");
    }
    return Buffer.from(normalized, "base64");
  }
  if (typeof res === "object") {
    if (res.type === "Buffer" && Array.isArray(res.data)) return Buffer.from(res.data);
    if (res.bytes !== undefined) return extractResourceBytes(res.bytes);
    if (res.content !== undefined) return extractResourceBytes(res.content);
    if (res.data !== undefined) return extractResourceBytes(res.data);
  }
  throw new Error("Unsupported resource payload format");
}

function collectReferences(params) {
  const raw = [
    ...(params.image == null ? [] : Array.isArray(params.image) ? params.image : [params.image]),
    ...(params.referenceImages == null ? [] : Array.isArray(params.referenceImages) ? params.referenceImages : [params.referenceImages])
  ].filter(item => item != null);
  const seen = new Set();
  const references = [];
  for (const item of raw) {
    const key = typeof item === "string"
      ? `str:${item}`
      : item && typeof item === "object"
        ? item.kind === "session-file" && item.fileId
          ? `session-file:${item.fileId}:${item.sessionId || ""}`
          : item.path
            ? `path:${item.path}`
            : item.url
              ? `url:${item.url}`
              : item
        : item;
    if (seen.has(key)) continue;
    seen.add(key);
    references.push(item);
  }
  return references;
}

async function referencePart(reference, sdk, submitCtx) {
  const inline = reference?.inlineData || reference?.inline_data;
  if (inline) {
    const mimeType = inline.mimeType || inline.mime_type;
    return { inlineData: { mimeType, data: decodeImage(inline.data, mimeType).toString("base64") } };
  }
  if (Buffer.isBuffer(reference) || reference instanceof Uint8Array) {
    const bytes = extractResourceBytes(reference);
    const mimeType = detectImageMime(bytes);
    return { inlineData: { mimeType, data: decodeImage(bytes.toString("base64"), mimeType).toString("base64") } };
  }
  if (reference && typeof reference === "object" && reference.bytes != null) {
    const bytes = extractResourceBytes(reference.bytes);
    const mimeType = reference.mimeType || reference.mime || detectImageMime(bytes);
    return { inlineData: { mimeType, data: decodeImage(bytes.toString("base64"), mimeType).toString("base64") } };
  }
  if (reference && typeof reference === "object" && reference.kind === "session-file") {
    if (typeof reference.fileId !== "string" || !reference.fileId.trim()) {
      throw new Error("Reference session-file must include a non-empty fileId");
    }
    if (typeof sdk?.resources?.read !== "function") {
      throw new Error("sdk.resources.read is unavailable: 无法读取 session-file 参考图");
    }
    const sessionId = reference.sessionId || submitCtx?.sessionId;
    const ref = {
      kind: "session-file",
      fileId: reference.fileId,
      ...(sessionId ? { sessionId } : {})
    };
    const res = await sdk.resources.read(ref);
    const bytes = extractResourceBytes(res);
    const mimeType = res?.mimeType || res?.mime || reference?.mimeType || reference?.mime || mimeFromPath(res?.path || res?.filename || reference?.path) || detectImageMime(bytes);
    return { inlineData: { mimeType, data: decodeImage(bytes.toString("base64"), mimeType).toString("base64") } };
  }
  const source = typeof reference === "string"
    ? reference
    : reference?.kind === "local-file"
      ? reference.path
      : reference?.path || reference?.url;
  if (typeof source !== "string") throw new Error("Reference image must be a path, data URL, loopback URL, session-file, bytes or inlineData");
  if (source.startsWith("data:")) {
    const match = /^data:([^;,]+);base64,([\s\S]+)$/.exec(source);
    if (!match) throw new Error("Invalid reference image data URL");
    return { inlineData: { mimeType: match[1], data: decodeImage(match[2], match[1]).toString("base64") } };
  }
  let bytes, mimeType;
  if (/^https?:\/\//i.test(source)) {
    const url = new URL(source);
    if (!["127.0.0.1", "localhost"].includes(url.hostname) || url.username || url.password) throw new Error("Reference URL host is not allowed; use a local path or data URL for remote images");
    const response = await sdk.network.fetch(url.href, { method: "GET", redirect: "error", timeoutMs: 30000, maxResponseBytes: LIMIT });
    if (!response.ok) throw new Error(`Reference image HTTP ${response.status}: ${(await responseBytes(response)).toString("utf8").slice(0, 2000)}`);
    bytes = await responseBytes(response);
    mimeType = response.headers.get("content-type")?.split(";")[0].trim() || detectImageMime(bytes);
  } else {
    if (!path.isAbsolute(source)) throw new Error("Reference image path must be absolute");
    if (typeof sdk?.resources?.read !== "function") {
      throw new Error("sdk.resources.read is unavailable: 无法读取本地参考图");
    }
    const res = await sdk.resources.read({ kind: "local-file", path: source });
    bytes = extractResourceBytes(res);
    mimeType = res?.mimeType || res?.mime || reference?.mimeType || reference?.mime || mimeFromPath(source) || detectImageMime(bytes);
  }
  return { inlineData: { mimeType, data: decodeImage(bytes.toString("base64"), mimeType).toString("base64") } };
}

async function fetchEndpointModels(sdk, endpoint) {
  const { gatewayOrigin, apiKey } = resolveEndpointConfig(endpoint);
  let response;
  try {
    response = await sdk.network.fetch(`${gatewayOrigin}/v1/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, "X-Magpie-Drawers": "1" },
      redirect: "error", timeoutMs: 15000, maxResponseBytes: LIMIT
    });
  } catch (error) {
    const msg = error.message.split(apiKey).join("[REDACTED]");
    throw new Error(`生图桥接 [${endpoint.name}] models request failed: ${msg}`, { cause: error });
  }
  const text = (await responseBytes(response)).toString("utf8");
  const detail = text.split(apiKey).join("[REDACTED]").slice(0, 4000);
  if (!response.ok) throw new Error(`生图桥接 [${endpoint.name}] models HTTP ${response.status}: ${detail || "empty upstream response"}`);
  let payload;
  try { payload = JSON.parse(text); } catch { throw new Error(`生图桥接 [${endpoint.name}] models HTTP ${response.status}: invalid upstream JSON: ${detail}`); }
  if (!Array.isArray(payload?.data)) throw new Error(`生图桥接 [${endpoint.name}] models response must contain a data array`);
  return payload.data
    .filter(item => item?.kind
      ? item.kind === "image"
      : typeof item?.id === "string" && /(?:^|\/)(?:gemini-[^/]*-image(?:-[^/]*)?|nano-banana[^/]*|imagen[^/]*)$/i.test(item.id))
    .map(item => {
      const inputs = Array.isArray(item.modalities?.input)
        ? item.modalities.input
        : (item?.kind ? ["text"] : ["text", "image"]);
      const supportsEdit = Array.isArray(item.modalities?.input)
        ? Boolean(item.modalities.input.includes?.("image"))
        : !item?.kind;
      const modes = [{ id: "text2image", label: "文生图", parameterSchema: { type: "object", properties: {} }, inputLimits: { referenceImages: { min: 0, max: 0 } } }];
      if (supportsEdit) modes.push({ id: "image2image", label: "参考图生图", parameterSchema: { type: "object", properties: {} }, inputLimits: { referenceImages: { min: 1, max: item.id.replace(/^(?:imported|ai-studio)\//, "") === "gemini-2.5-flash-image" ? 3 : 14 } } });
      return {
        id: item.id,
        name: item.magpie_label || item.display_name || item.id,
        protocolId: "magpie-3425-image",
        inputs,
        outputs: ["image"],
        supportsEdit,
        modes
      };
    });
}

export default defineApp(async sdk => {
  if (typeof sdk.routes?.register === "function") {
    await sdk.routes.register(app => {
      app.get("/endpoints", async c => {
        try {
          const endpoints = await getEndpoints(sdk);
          return c.json({ ok: true, version: APP_VERSION, endpoints });
        } catch (error) {
          return c.json({ ok: false, message: error.message }, 500);
        }
      });

      app.post("/endpoints", async c => {
        let body;
        try {
          body = await c.req.json();
        } catch {
          return c.json({ ok: false, message: "请求体必须是合法 JSON" }, 400);
        }
        let normalized;
        try {
          normalized = validateEndpoints(body?.endpoints);
        } catch (error) {
          return c.json({ ok: false, message: error.message }, 400);
        }
        await sdk.storage.global.set("endpoints", normalized);
        return c.json({ ok: true, endpoints: normalized });
      });

      app.post("/test-endpoint", async c => {
        let body;
        try {
          body = await c.req.json();
        } catch {
          return c.json({ ok: false, message: "请求体必须是合法 JSON" }, 400);
        }
        const name = typeof body?.name === "string" && body.name.trim() ? body.name.trim() : "测试入口";
        const apiKey = typeof body?.apiKey === "string" ? body.apiKey.trim() : "";
        if (!apiKey) {
          return c.json({ ok: false, message: `[${name}] 缺少 apiKey` }, 400);
        }
        try {
          validateBaseUrl(body?.baseUrl, `[${name}]`);
        } catch (error) {
          return c.json({ ok: false, message: error.message }, 400);
        }
        try {
          const models = await fetchEndpointModels(sdk, { name, baseUrl: body.baseUrl, apiKey });
          return c.json({
            ok: true,
            modelCount: models.length,
            models: models.map(m => ({ id: m.id, name: m.name }))
          });
        } catch (error) {
          const safeMessage = error.message.split(apiKey).join("[REDACTED]");
          return c.json({ ok: false, message: safeMessage }, 502);
        }
      });
    });
  }

  async function checkAuth(submitCtx) {
    let endpoints;
    try {
      endpoints = await getEndpoints(sdk);
    } catch (error) {
      return { ok: false, message: error.message };
    }
    const enabledEndpoints = endpoints.filter(ep => ep.enabled !== false);
    if (!enabledEndpoints.length) {
      return { ok: false, message: "生图桥接没有已启用的入口" };
    }
    const errors = [];
    for (const endpoint of enabledEndpoints) {
      try {
        resolveEndpointConfig(endpoint, submitCtx);
        return { ok: true };
      } catch (error) {
        errors.push(error.message);
      }
    }
    return { ok: false, message: errors.join("；") };
  }

  async function submit(params, submitCtx) {
    const endpoints = await getEndpoints(sdk);
    const fullModel = params.modelId || params.model || "gemini-3.1-flash-image";
    let endpoint;
    let model;
    if (fullModel.includes("::")) {
      const sepIndex = fullModel.indexOf("::");
      const endpointId = fullModel.slice(0, sepIndex);
      model = fullModel.slice(sepIndex + 2);
      endpoint = endpoints.find(ep => ep.id === endpointId);
      if (!endpoint) throw new Error(`生图桥接未找到入口: ${endpointId}`);
      if (endpoint.enabled === false) throw new Error(`生图桥接入口 [${endpoint.name}] 已禁用`);
      if (!model) throw new Error(`生图桥接模型 ID 无效: ${fullModel}`);
    } else {
      endpoint = endpoints.find(ep => ep.enabled !== false);
      if (!endpoint) throw new Error("生图桥接没有已启用的入口");
      model = fullModel;
    }
    const { gatewayOrigin, apiKey } = resolveEndpointConfig(endpoint, submitCtx);
    if (typeof params.prompt !== "string" || !params.prompt.trim()) throw new Error(`生图桥接 [${endpoint.name}] prompt must be a non-empty string`);
    const directory = submitCtx?.generatedDir || (submitCtx?.dataDir ? path.join(submitCtx.dataDir, "generated") : null);
    if (typeof directory !== "string" || !path.isAbsolute(directory)) throw new Error(`生图桥接 [${endpoint.name}] submitCtx.generatedDir or absolute submitCtx.dataDir is required`);
    const references = collectReferences(params);
    const modelId = model.replace(/^(?:imported|ai-studio)\//, "");
    const useGemini = references.length > 0 && (!model.includes("/") || /^(?:gemini|nano-banana)/i.test(modelId));
    const maxReferences = modelId === "gemini-2.5-flash-image" ? 3 : 14;
    if (references.length > maxReferences) throw new Error(`Model ${model} supports at most ${maxReferences} reference images`);
    const parts = [{ text: params.prompt }];
    for (const reference of references) parts.push(await referencePart(reference, sdk, submitCtx));
    const imageConfig = {};
    const rawRatio = params.aspect_ratio || params.aspectRatio || params.ratio;
    const ratio = typeof rawRatio === "string" && rawRatio.trim().toLowerCase() === "auto" ? undefined : rawRatio;
    if (ratio) {
      if (!RATIOS.includes(ratio)) throw new Error(`Unsupported aspect ratio: ${ratio}`);
      imageConfig.aspectRatio = ratio;
    }
    const size = normalizeResolution(params.size);
    const resolution = normalizeResolution(params.resolution);
    if (size && resolution && size !== resolution) throw new Error("Conflicting image size and resolution");
    const finalSize = size || resolution;
    if (finalSize) {
      if (!RESOLUTIONS.includes(finalSize)) throw new Error(`Unsupported image size: ${finalSize}`);
      imageConfig.imageSize = finalSize;
    }
    const ratioToSize = { "1:1": "1024x1024", "16:9": "1536x864", "9:16": "864x1536", "4:3": "1536x1152", "3:4": "1152x1536", "3:2": "1536x1024", "2:3": "1024x1536", "21:9": "1792x768" };
    const body = useGemini
      ? { contents: [{ parts }], generationConfig: { responseModalities: ["TEXT", "IMAGE"], ...(Object.keys(imageConfig).length ? { imageConfig } : {}) } }
      : { model, prompt: params.prompt, n: params.n || 1, ...(ratio ? { size: ratioToSize[ratio] } : {}), ...(references.length ? { image: parts.slice(1).map(part => `data:${part.inlineData.mimeType};base64,${part.inlineData.data}`) } : {}) };
    let response;
    try {
      response = await sdk.network.fetch(useGemini
        ? `${gatewayOrigin}/v1beta/models/${encodeURIComponent(modelId)}:generateContent`
        : `${gatewayOrigin}/v1/images/generations`, {
        method: "POST",
        headers: { ...(useGemini ? { "x-goog-api-key": apiKey } : { Authorization: `Bearer ${apiKey}` }), "Content-Type": "application/json" },
        body: JSON.stringify(body), redirect: "error", timeoutMs: 120000, maxResponseBytes: LIMIT
      });
    } catch (error) {
      throw new Error(`生图桥接 [${endpoint.name}] request failed: ${error.message}`, { cause: error });
    }
    const text = (await responseBytes(response)).toString("utf8");
    // Upstream diagnostics are retained, but never echo the configured credential.
    const detail = text.split(apiKey).join("[REDACTED]").slice(0, 4000);
    if (!response.ok) throw new Error(`生图桥接 [${endpoint.name}] HTTP ${response.status} ${response.statusText}: ${detail || "empty upstream response"}`);
    let payload;
    try { payload = JSON.parse(text); } catch { throw new Error(`生图桥接 [${endpoint.name}] HTTP ${response.status}: invalid upstream JSON: ${detail}`); }
    const output = payload?.candidates?.[0]?.content?.parts;
    const images = useGemini
      ? (Array.isArray(output) ? output.map(part => part.inlineData || part.inline_data).filter(Boolean) : [])
      : (Array.isArray(payload?.data) ? payload.data.filter(item => item?.b64_json).map(item => ({ mimeType: "image/png", data: item.b64_json })) : []);
    if (!images.length) throw new Error(`生图桥接 [${endpoint.name}] HTTP ${response.status}: no ${useGemini ? "inlineData" : "b64_json"} image returned; upstream: ${detail}`);
    const decoded = images.map(image => {
      const mimeType = image.mimeType || image.mime_type;
      try { return { bytes: decodeImage(image.data, mimeType), extension: EXTENSIONS[mimeType] }; }
      catch (error) { throw new Error(`生图桥接 [${endpoint.name}] HTTP ${response.status}: invalid ${useGemini ? "inlineData" : "b64_json"}: ${error.message}`); }
    });
    await mkdir(directory, { recursive: true });
    const taskId = randomUUID();
    const files = [];
    for (const [index, image] of decoded.entries()) {
      const filename = `${taskId}-${index + 1}${image.extension}`;
      await writeFile(path.join(directory, filename), image.bytes, { flag: "wx" });
      files.push(filename);
    }
    return { taskId, files };
  }

  await sdk.media.registerAdapter({
    id: "magpie-image-bridge",
    protocolId: "magpie-3425-image",
    name: "生图桥接",
    types: ["image"],
    capabilities: { ratios: RATIOS, resolutions: RESOLUTIONS },
    checkAuth,
    submit
  });

  await sdk.media.registerCapabilitySource("magpie-image-bridge", {
    async refresh() {
      const endpoints = await getEndpoints(sdk);
      const enabledEndpoints = endpoints.filter(ep => ep.enabled !== false);
      if (!enabledEndpoints.length) {
        throw new Error("生图桥接没有已启用的入口，请先在设置中启用至少一个入口");
      }
      const results = await Promise.allSettled(
        enabledEndpoints.map(async endpoint => {
          const models = await fetchEndpointModels(sdk, endpoint);
          return models.map(model => ({
            ...model,
            id: `${endpoint.id}::${model.id}`,
            name: `[${endpoint.name}] ${model.name}`
          }));
        })
      );
      const allModels = [];
      const errors = [];
      let fulfilledCount = 0;
      for (const [index, result] of results.entries()) {
        if (result.status === "fulfilled") {
          fulfilledCount += 1;
          allModels.push(...result.value);
        } else {
          const ep = enabledEndpoints[index];
          const reason = result.reason?.message || String(result.reason);
          errors.push(reason.includes(`[${ep.name}]`) ? reason : `[${ep.name}] ${reason}`);
        }
      }
      if (fulfilledCount === 0) {
        throw new Error(`生图桥接全部入口拉取模型失败：${errors.join("；")}`);
      }
      return { media: { imageGeneration: { models: allModels } } };
    }
  });
});
