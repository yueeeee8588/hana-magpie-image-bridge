import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir, mkdtemp, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { createServer } from "node:http";
import app from "../index.js";

const root = path.resolve(import.meta.dirname, "..");
const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5N8AAAAASUVORK5CYII=";
const hostFetch = globalThis.fetch;
const networkCalls = [];
async function mockNetworkFetch(url, init = {}) {
  assert.equal(typeof url, "string", "RPC URL must be serializable");
  assert.equal(Object.hasOwn(init, "signal"), false);
  assert.equal(init.maxResponseBytes, 33554432);
  assert.equal(init.timeoutMs, init.method === "GET" ? (url.endsWith("/v1/models") ? 15000 : 30000) : 120000);
  assert.equal(init.redirect, "error");
  networkCalls.push({ url, init: structuredClone(init) });
  const { timeoutMs, maxResponseBytes, ...requestInit } = init;
  return hostFetch(url, requestInit);
}
async function adapter(settings, dataDir) {
  let result, source;
  await app.apply({
    dataDir, bus: { request: async () => { throw new Error("Unexpected bus request"); } },
    config: { getAll: async () => settings }, models: {}, tools: {}, hooks: {}, providers: {},
    storage: { global: {}, agent: () => ({}) },
    network: { fetch: mockNetworkFetch },
    media: {
      registerAdapter: async value => { assert.equal(value.id, "magpie-image-bridge"); result = value; return { adapterId: value.id }; },
      registerCapabilitySource: async (id, value) => { assert.ok(result, "adapter must be registered first"); assert.equal(id, "magpie-image-bridge"); assert.equal(id, result.id); source = value; }
    }
  });
  return { ...result, source };
}

test("published defaults and settings labels are sanitized", async () => {
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  const settings = manifest.contributes.settings;
  assert.equal(settings.title, "Magpie 3425 生图桥接");
  assert.equal(settings.schema.properties.baseUrl.default, "http://127.0.0.1:3425");
  assert.equal(settings.schema.properties.baseUrl.title, "Magpie 本地网关地址");
  assert.equal(settings.schema.properties.apiKey.default, "");
  assert.equal(settings.schema.properties.apiKey.title, "Magpie API Key");
  const source = await readFile(path.join(root, "index.js"), "utf8");
  assert.match(source, /const DEFAULT_URL = "http:\/\/127\.0\.0\.1:3425";/);
  const a = await adapter({ apiKey: "mock-key" }, root);
  assert.equal((await a.checkAuth()).ok, true, "runtime default must be valid without an explicit baseUrl");
});

test("release tree contains no private identifiers, keys or temporary files", async () => {
  // Construct sentinels in pieces so the scanner also covers its own source.
  const forbidden = [
    "as_" + "6b00", "C:" + "\\".repeat(1) + "Users" + "\\",
    "D:" + "\\" + "粉哥", "D:" + "\\" + "OH-WorkSpace",
    "C:/" + "Users/", "D:/" + "粉哥", "D:/" + "OH-WorkSpace"
  ];
  const keyPatterns = [/\bas_[a-f0-9]{16,}\b/i, /\bsk-[A-Za-z0-9_-]{20,}\b/, /\bAIza[A-Za-z0-9_-]{30,}\b/, /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/];
  let scanned = 0;
  async function scan(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const filename = path.join(directory, entry.name);
      const relative = path.relative(root, filename);
      assert.ok(!entry.isSymbolicLink(), `Unexpected symlink: ${relative}`);
      assert.ok(!["node_modules", ".git"].includes(entry.name), `Excluded directory: ${relative}`);
      assert.doesNotMatch(entry.name, /(?:\.tmp|\.temp|\.bak|\.log|~)$/i, relative);
      if (entry.isDirectory()) { await scan(filename); continue; }
      const text = await readFile(filename, "utf8");
      // Match both plain Windows paths and escaped JavaScript/JSON paths.
      const normalized = text.replace(/\\{2,}/g, "\\").toLowerCase();
      for (const value of forbidden) assert.ok(!normalized.includes(value.toLowerCase()), `Private identifier detected in ${relative}`);
      for (const pattern of keyPatterns) assert.doesNotMatch(text, pattern, `Credential pattern in ${relative}`);
      // Embedded font base64 can coincidentally contain short username substrings.
      const readable = text.replace(/data:[^\s"')]*;base64,[A-Za-z0-9+/=]+/g, "[embedded-asset]");
      assert.doesNotMatch(readable, new RegExp("\\b" + "as" + "us" + "\\b", "i"), `Private username in ${relative}`);
      // Vendored license author contacts are legal attributions, not publisher data.
      if (relative.replaceAll(path.sep, "/") !== "sdk/THIRD_PARTY_NOTICES.txt") {
        assert.doesNotMatch(text, /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i, `Email in ${relative}`);
      }
      scanned++;
    }
  }
  await scan(root);
  assert.ok(scanned > 0);
  console.log(`Privacy scan: ${scanned} files checked; 0 private identifiers or credential patterns; third-party license contacts preserved.`);
});

test("runtime has no global credential filesystem fallback", async () => {
  const source = await readFile(path.join(root, "index.js"), "utf8");
  assert.doesNotMatch(source, /provider-catalog|HANAKO_HOME|findKey/);
  assert.equal((source.match(/await readFile\(/g) || []).length, 1, "only local reference-image reading remains");
});

test("network uses only SDK fetch with serializable bounds and localhost permission", async () => {
  const source = await readFile(path.join(root, "index.js"), "utf8");
  assert.doesNotMatch(source, /AbortSignal|\bsignal\b|(?<!sdk\.network\.)\bfetch\s*\(/);
  assert.equal((source.match(/sdk\.network\.fetch\(/g) || []).length, 3);
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  assert.equal(manifest.network.allowLocalhost, true);
});

test("manifest icon is a package-relative SVG asset", async () => {
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  assert.equal(manifest.icon, "assets/icon.svg");
  assert.equal(path.isAbsolute(manifest.icon), false);
  assert.ok(!manifest.icon.split(/[\\/]/).includes(".."));
  const svg = await readFile(path.join(root, manifest.icon), "utf8");
  assert.match(svg, /<svg\b[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  assert.match(svg, /viewBox="0 0 64 64"/);
  assert.match(svg, /<\/svg>\s*$/);
});

test("manifest JSON and portable static-provider structure", async () => {
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  // Portable regression assertions; no installed host bundle or private paths required.
  // This checks the published manifest structure, not the host's internal validator.
  const providers = manifest.contributes.providers;
  assert.ok(Array.isArray(providers));
  for (const provider of providers) {
    assert.deepEqual(Object.keys(provider).sort(), ["authType", "capabilities", "displayName", "id"]);
    assert.equal(provider.authType, "none");
    assert.equal(typeof provider.displayName, "string");
  }
  assert.equal(providers.length, 1);
  assert.equal(manifest.id, "magpie-image-bridge");
  assert.equal(providers[0].id, manifest.id, "provider ID must match app ID for uncached runtime source authorization");
  assert.equal(providers[0].displayName, "Magpie (3425 生图)");
  assert.equal(providers[0].capabilities.media.imageGeneration.models.length, 3);
  for (const model of providers[0].capabilities.media.imageGeneration.models) {
    assert.equal(model.protocolId, "magpie-3425-image");
    assert.deepEqual(model.modes.map(mode => mode.id), ["text2image", "image2image"]);
  }
});

test("dynamic drawers discovery and unified Images API", async () => {
  const dataDir = await mkdtemp(path.join(root, ".test-unified-"));
  const ids = ["codex/gpt-image-2", "api/gpt-image-2.5", "imported/gemini-3.1-flash-image", "ai-studio/gemini-3.1-flash-image", "workbuddy/hunyuan-image-alpha"];
  const catalog = ids.map((id, index) => ({ id, kind: "image", ...(index === 0 ? { magpie_label: "Codex label", display_name: "ignored" } : index === 1 ? { display_name: "API label" } : {}), ...(index < 4 ? { modalities: { input: index === 0 ? ["text"] : ["text", "image"] } } : {}) }));
  let mode = "ok", received;
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/models") {
      assert.equal(req.method, "GET");
      assert.equal(req.headers.authorization, "Bearer mock-key");
      assert.equal(req.headers["x-magpie-drawers"], "1");
      if (mode === "models-error") { res.writeHead(403); res.end('{"error":"mock-key denied"}'); }
      else if (mode === "models-json") res.end("not JSON");
      else if (mode === "models-shape") res.end("{}");
      else res.end(JSON.stringify({ data: [...catalog, { id: "chat", kind: "chat" }, null] }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks)) };
    if (mode === "error") { res.writeHead(503); res.end('{"error":"mock-key unavailable"}'); }
    else if (mode === "json") res.end("not JSON");
    else if (mode === "empty") res.end('{"data":[]}');
    else if (mode === "url-only") res.end('{"data":[{"url":"https://example.com/image.png"}]}');
    else if (mode === "invalid") res.end('{"data":[{"b64_json":"%%%"}]}');
    else if (req.url.startsWith("/v1beta/")) res.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: png } }] } }] }));
    else res.end(JSON.stringify({ data: [{ b64_json: png }, { b64_json: png }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const suffix of ["/v1beta/", "/v1", ""]) {
      const a = await adapter({ baseUrl: origin + suffix, apiKey: "mock-key" }, dataDir);
      const { media: { imageGeneration: { models } } } = await a.source.refresh();
      assert.deepEqual(models.map(model => model.id), ids);
      assert.deepEqual(models.map(model => model.name), ["Codex label", "API label", ...ids.slice(2)]);
      assert.deepEqual(models[4].inputs, ["text"]);
      for (const [index, model] of models.entries()) {
        assert.equal(model.protocolId, "magpie-3425-image");
        assert.deepEqual(model.outputs, ["image"]);
        assert.equal(model.supportsEdit, index > 0 && index < 4);
        assert.deepEqual(model.modes.map(item => item.id), model.supportsEdit ? ["text2image", "image2image"] : ["text2image"]);
      }
      for (const model of ids) {
        const output = await a.submit({ prompt: "draw", model, n: 2, aspectRatio: "16:9" }, { dataDir });
        assert.equal(received.url, "/v1/images/generations");
        assert.equal(received.headers.authorization, "Bearer mock-key");
        assert.equal(received.headers["content-type"], "application/json");
        assert.deepEqual(received.body, { model, prompt: "draw", n: 2, size: "1536x864" });
        assert.equal(output.files.length, 2);
        for (const file of output.files) assert.deepEqual(await readFile(path.join(dataDir, "generated", file)), Buffer.from(png, "base64"));
      }
    }
    const a = await adapter({ baseUrl: origin + "/v1", apiKey: "mock-key" }, dataDir);
    const generatedDir = path.join(dataDir, "preferred");
    await a.submit({ prompt: "draw", model: ids[0] }, { generatedDir });
    assert.deepEqual(received.body, { model: ids[0], prompt: "draw", n: 1 });
    for (const model of [ids[2], ids[3], "nano-banana-pro", "gemini-3-pro-image"]) {
      await a.submit({ prompt: "edit", model, image: `data:image/png;base64,${png}` }, { generatedDir });
      assert.equal(received.url, `/v1beta/models/${encodeURIComponent(model.replace(/^(?:imported|ai-studio)\//, ""))}:generateContent`);
      assert.equal(received.body.contents[0].parts[1].inlineData.data, png);
    }
    await a.submit({ prompt: "edit", model: ids[0], image: `data:image/png;base64,${png}` }, { generatedDir });
    assert.equal(received.url, "/v1/images/generations");
    assert.equal(received.body.model, ids[0]);
    assert.deepEqual(received.body.image, [`data:image/png;base64,${png}`]);
    for (const [value, pattern] of [["error", /HTTP 503.*\[REDACTED\] unavailable/], ["json", /invalid upstream JSON/], ["empty", /no b64_json image/], ["url-only", /no b64_json image/], ["invalid", /invalid b64_json/]]) {
      mode = value;
      await assert.rejects(a.submit({ prompt: "draw", model: ids[0] }, { generatedDir }), pattern);
    }
    for (const [value, pattern] of [["models-error", /models HTTP 403.*\[REDACTED\] denied/], ["models-json", /invalid upstream JSON/], ["models-shape", /data array/]]) {
      mode = value;
      await assert.rejects(a.source.refresh(), pattern);
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("mock upstream: references, generatedDir, failures and settings/context credentials", async () => {
  const dataDir = await mkdtemp(path.join(root, ".test-"));
  let mode = "ok", received;
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.setHeader("Content-Type", "image/png");
      res.end(Buffer.from(png, "base64"));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { url: req.url, key: req.headers["x-goog-api-key"] || req.headers.authorization?.replace(/^Bearer /, ""), body: JSON.parse(Buffer.concat(chunks)) };
    res.setHeader("Content-Type", "application/json");
    if (mode === "error") { res.writeHead(429); res.end(JSON.stringify({ error: { message: "quota exceeded" } })); }
    else if (mode === "empty") res.end(JSON.stringify({ candidates: [{ finishReason: "SAFETY", content: { parts: [{ text: "blocked" }] } }] }));
    else if (mode === "bad-json") res.end("not JSON");
    else if (mode === "bad-image") res.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "%%%" } }] } }] }));
    else res.end(JSON.stringify(req.url === "/v1/images/generations" ? { data: [{ b64_json: png }] } : { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: png } }] } }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1beta`;
  const previousFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error("Sandbox global fetch is disabled"); };
  networkCalls.length = 0;
  try {
    const a = await adapter({ baseUrl, apiKey: "mock-key" }, dataDir);
    assert.equal((await a.checkAuth()).ok, true);
    assert.equal(a.protocolId, "magpie-3425-image");
    const output = await a.submit({ prompt: "draw", model: "gemini-3-pro-image", ratio: "16:9", resolution: "2K", image: `data:image/png;base64,${png}` }, { dataDir });
    assert.equal(received.url, "/v1beta/models/gemini-3-pro-image:generateContent");
    assert.equal(received.key, "mock-key");
    assert.deepEqual(received.body.generationConfig.imageConfig, { aspectRatio: "16:9", imageSize: "2K" });
    assert.equal(received.body.contents[0].parts[1].inlineData.data, png);
    assert.deepEqual(await readFile(path.join(dataDir, "generated", output.files[0])), Buffer.from(png, "base64"));
    assert.equal(path.basename(output.files[0]), output.files[0]);
    const reference = path.join(dataDir, "reference.png");
    await writeFile(reference, Buffer.from(png, "base64"));
    await a.submit({ prompt: "edit", image: reference }, { dataDir });
    assert.equal(received.body.contents[0].parts.length, 2);
    await a.submit({ prompt: "edit URL", image: `${baseUrl}/reference.png` }, { dataDir });
    assert.equal(received.body.contents[0].parts[1].inlineData.data, png);
    assert.ok(networkCalls.some(call => call.init.method === "GET"));
    assert.ok(networkCalls.some(call => call.init.method === "POST"));
    for (const [value, expression] of [["error", /HTTP 429.*quota exceeded/], ["empty", /HTTP 200.*no inlineData.*SAFETY/], ["bad-json", /HTTP 200.*invalid upstream JSON/], ["bad-image", /HTTP 200.*invalid inlineData/]]) {
      mode = value;
      await assert.rejects(a.submit({ prompt: "draw", image: `data:image/png;base64,${png}` }, { dataDir }), expression);
    }
    await assert.rejects(a.submit({ prompt: "draw", image: "https://example.com/image.png" }, { dataDir }), /host is not allowed/);
    await assert.rejects(a.submit({ prompt: "draw", size: "1K", resolution: "2K" }, { dataDir }), /Conflicting/);
    mode = "ok";
    const generatedDir = path.join(dataDir, "app-data", "magpie-image-bridge", "generated");
    const preferred = await a.submit({ prompt: "draw" }, { dataDir: path.join(dataDir, "must-not-use"), generatedDir, credentials: { apiKey: "lower-priority-key" } });
    assert.equal(received.key, "mock-key");
    assert.deepEqual(await readFile(path.join(generatedDir, preferred.files[0])), Buffer.from(png, "base64"));
    await assert.rejects(readFile(path.join(dataDir, "must-not-use", "generated", preferred.files[0])), { code: "ENOENT" });
    const fallback = await adapter({ baseUrl, apiKey: "" }, dataDir);
    const context = { generatedDir, credentials: { apiKey: "context-test-key" } };
    assert.equal((await fallback.checkAuth(context)).ok, true);
    const contextOutput = await fallback.submit({ prompt: "draw" }, context);
    assert.equal(received.key, "context-test-key");
    assert.deepEqual(await readFile(path.join(generatedDir, contextOutput.files[0])), Buffer.from(png, "base64"));
    assert.equal((await fallback.checkAuth()).ok, false);
    await assert.rejects(fallback.submit({ prompt: "draw" }, { dataDir }), /App 设置中填写 apiKey/);
    await assert.rejects(a.submit({ prompt: "draw" }, {}), /generatedDir.*dataDir/);
    const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
    const defaults = Object.fromEntries(Object.entries(manifest.contributes.settings.schema.properties).map(([key, property]) => [key, property.default]));
    assert.equal(defaults.baseUrl, "http://127.0.0.1:3425");
    assert.equal(defaults.apiKey, "", "published manifest must not supply a gateway key");
    const withDefaults = await adapter({ ...defaults, baseUrl }, dataDir);
    assert.equal((await withDefaults.checkAuth()).ok, false);
    await assert.rejects(withDefaults.submit({ prompt: "draw" }, { generatedDir }), /App 设置中填写 apiKey/);
    await withDefaults.submit({ prompt: "draw" }, { generatedDir, credentials: { apiKey: "context-test-key" } });
    assert.equal(received.key, "context-test-key");
    const invalidHost = await adapter({ baseUrl: "https://example.com", apiKey: "mock-key" }, dataDir);
    assert.equal((await invalidHost.checkAuth()).ok, false);
  } finally {
    globalThis.fetch = previousFetch;
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});
