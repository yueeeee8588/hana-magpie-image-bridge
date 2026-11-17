import { defineApp } from "./sdk/app-contract/server-client.js";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const DEFAULT_URL = "http://127.0.0.1:3425";
const LIMIT = 33554432;
const RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"];
const RESOLUTIONS = ["512", "1K", "2K", "4K"];
const EXTENSIONS = { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif", "image/avif": ".avif" };

async function configuration(sdk, submitCtx) {
  const settings = await sdk.config.getAll();
  const baseUrl = (settings?.baseUrl || DEFAULT_URL).trim().replace(/\/+$/, "");
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "localhost"].includes(url.hostname) || url.username || url.password || url.search || url.hash) {
    throw new Error("Magpie baseUrl must be an HTTP(S) loopback URL without credentials, query or fragment");
  }
  const configuredKey = typeof settings?.apiKey === "string" ? settings.apiKey.trim() : "";
  const contextKey = typeof submitCtx?.credentials?.apiKey === "string" ? submitCtx.credentials.apiKey.trim() : "";
  const apiKey = configuredKey || contextKey;
  if (!apiKey) throw new Error("Magpie API key missing: 请在 App 设置中填写 apiKey");
  const gatewayOrigin = baseUrl.replace(/\/(?:v1beta|v1)$/i, "");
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

async function referencePart(reference, sdk) {
  const inline = reference?.inlineData || reference?.inline_data;
  if (inline) {
    const mimeType = inline.mimeType || inline.mime_type;
    return { inlineData: { mimeType, data: decodeImage(inline.data, mimeType).toString("base64") } };
  }
  const source = typeof reference === "string" ? reference : reference?.path || reference?.url;
  if (typeof source !== "string") throw new Error("Reference image must be a path, data URL, loopback URL or inlineData");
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
    mimeType = response.headers.get("content-type")?.split(";")[0].trim();
  } else {
    if (!path.isAbsolute(source)) throw new Error("Reference image path must be absolute");
    bytes = await readFile(source);
    mimeType = Object.keys(EXTENSIONS).find(key => EXTENSIONS[key] === path.extname(source).toLowerCase());
    if (path.extname(source).toLowerCase() === ".jpeg") mimeType = "image/jpeg";
  }
  return { inlineData: { mimeType, data: decodeImage(bytes.toString("base64"), mimeType).toString("base64") } };
}

export default defineApp(async sdk => {
  async function checkAuth(submitCtx) {
    try {
      await configuration(sdk, submitCtx);
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }

  async function submit(params, submitCtx) {
    const { gatewayOrigin, apiKey } = await configuration(sdk, submitCtx);
    const model = params.modelId || params.model || "gemini-3.1-flash-image";
    if (typeof params.prompt !== "string" || !params.prompt.trim()) throw new Error("Magpie prompt must be a non-empty string");
    const directory = submitCtx?.generatedDir || (submitCtx?.dataDir ? path.join(submitCtx.dataDir, "generated") : null);
    if (typeof directory !== "string" || !path.isAbsolute(directory)) throw new Error("Magpie submitCtx.generatedDir or absolute submitCtx.dataDir is required");
    const references = params.image == null ? [] : Array.isArray(params.image) ? params.image : [params.image];
    const modelId = model.replace(/^(?:imported|ai-studio)\//, "");
    const useGemini = references.length > 0 && (!model.includes("/") || /^(?:gemini|nano-banana)/i.test(modelId));
    const maxReferences = modelId === "gemini-2.5-flash-image" ? 3 : 14;
    if (references.length > maxReferences) throw new Error(`Model ${model} supports at most ${maxReferences} reference images`);
    const parts = [{ text: params.prompt }];
    for (const reference of references) parts.push(await referencePart(reference, sdk));
    const imageConfig = {};
    const ratio = params.aspect_ratio || params.aspectRatio || params.ratio;
    if (ratio) {
      if (!RATIOS.includes(ratio)) throw new Error(`Unsupported aspect ratio: ${ratio}`);
      imageConfig.aspectRatio = ratio;
    }
    if (params.size && params.resolution && params.size !== params.resolution) throw new Error("Conflicting image size and resolution");
    const size = params.size || params.resolution;
    if (size) {
      if (!RESOLUTIONS.includes(size)) throw new Error(`Unsupported image size: ${size}`);
      imageConfig.imageSize = size;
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
      throw new Error(`Magpie request failed: ${error.message}`, { cause: error });
    }
    const text = (await responseBytes(response)).toString("utf8");
    // Upstream diagnostics are retained, but never echo the configured credential.
    const detail = text.split(apiKey).join("[REDACTED]").slice(0, 4000);
    if (!response.ok) throw new Error(`Magpie HTTP ${response.status} ${response.statusText}: ${detail || "empty upstream response"}`);
    let payload;
    try { payload = JSON.parse(text); } catch { throw new Error(`Magpie HTTP ${response.status}: invalid upstream JSON: ${detail}`); }
    const output = payload?.candidates?.[0]?.content?.parts;
    const images = useGemini
      ? (Array.isArray(output) ? output.map(part => part.inlineData || part.inline_data).filter(Boolean) : [])
      : (Array.isArray(payload?.data) ? payload.data.filter(item => item?.b64_json).map(item => ({ mimeType: "image/png", data: item.b64_json })) : []);
    if (!images.length) throw new Error(`Magpie HTTP ${response.status}: no ${useGemini ? "inlineData" : "b64_json"} image returned; upstream: ${detail}`);
    const decoded = images.map(image => {
      const mimeType = image.mimeType || image.mime_type;
      try { return { bytes: decodeImage(image.data, mimeType), extension: EXTENSIONS[mimeType] }; }
      catch (error) { throw new Error(`Magpie HTTP ${response.status}: invalid ${useGemini ? "inlineData" : "b64_json"}: ${error.message}`); }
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
    name: "Magpie 3425 Image",
    types: ["image"],
    capabilities: { ratios: RATIOS, resolutions: RESOLUTIONS },
    checkAuth,
    submit
  });
  await sdk.media.registerCapabilitySource("magpie-image-bridge", {
    async refresh() {
      const { gatewayOrigin, apiKey } = await configuration(sdk);
      const response = await sdk.network.fetch(`${gatewayOrigin}/v1/models`, {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}`, "X-Magpie-Drawers": "1" },
        redirect: "error", timeoutMs: 15000, maxResponseBytes: LIMIT
      });
      const text = (await responseBytes(response)).toString("utf8");
      const detail = text.split(apiKey).join("[REDACTED]").slice(0, 4000);
      if (!response.ok) throw new Error(`Magpie models HTTP ${response.status}: ${detail || "empty upstream response"}`);
      let payload;
      try { payload = JSON.parse(text); } catch { throw new Error(`Magpie models HTTP ${response.status}: invalid upstream JSON: ${detail}`); }
      if (!Array.isArray(payload?.data)) throw new Error("Magpie models response must contain a data array");
      const models = payload.data.filter(item => item?.kind === "image").map(item => {
        const supportsEdit = Boolean(item.modalities?.input?.includes?.("image"));
        const modes = [{ id: "text2image", label: "文生图", parameterSchema: { type: "object", properties: {} }, inputLimits: { referenceImages: { min: 0, max: 0 } } }];
        if (supportsEdit) modes.push({ id: "image2image", label: "参考图生图", parameterSchema: { type: "object", properties: {} }, inputLimits: { referenceImages: { min: 1, max: item.id.replace(/^(?:imported|ai-studio)\//, "") === "gemini-2.5-flash-image" ? 3 : 14 } } });
        return {
          id: item.id, name: item.magpie_label || item.display_name || item.id,
          protocolId: "magpie-3425-image",
          inputs: Array.isArray(item.modalities?.input) ? item.modalities.input : ["text"],
          outputs: ["image"], supportsEdit, modes
        };
      });
      return { media: { imageGeneration: { models } } };
    }
  });
});
