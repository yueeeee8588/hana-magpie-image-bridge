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
async function adapter(settings, dataDir, options = {}) {
  let result, source;
  const store = options.store ?? new Map();
  const routeHandlers = new Map();
  const resourceCalls = [];
  const mockResources = options.disableResources
    ? undefined
    : (options.resources ?? {
        read: async ref => {
          resourceCalls.push(structuredClone(ref));
          if (ref?.kind === "local-file") {
            return { bytes: await readFile(ref.path) };
          }
          throw new Error(`Unexpected resource ref: ${JSON.stringify(ref)}`);
        }
      });
  const mockRoutes = options.enableRoutes
    ? {
        register: registrar => {
          const mockApp = {
            get: (routePath, handler) => routeHandlers.set(`GET ${routePath}`, handler),
            post: (routePath, handler) => routeHandlers.set(`POST ${routePath}`, handler)
          };
          registrar(mockApp);
          const dispose = () => routeHandlers.clear();
          dispose.ready = Promise.resolve();
          return dispose;
        }
      }
    : undefined;
  await app.apply({
    dataDir, bus: { request: async () => { throw new Error("Unexpected bus request"); } },
    config: { getAll: async () => settings }, models: {}, tools: {}, hooks: {}, providers: {},
    ...(mockRoutes ? { routes: mockRoutes } : {}),
    ...(mockResources ? { resources: mockResources } : {}),
    storage: {
      global: {
        get: async key => store.get(key),
        set: async (key, value) => { store.set(key, structuredClone(value)); }
      },
      agent: () => ({})
    },
    network: { fetch: mockNetworkFetch },
    media: {
      registerAdapter: async value => { assert.equal(value.id, "magpie-image-bridge"); assert.equal(value.name, "生图桥接"); result = value; return { adapterId: value.id }; },
      registerCapabilitySource: async (id, value) => { assert.ok(result, "adapter must be registered first"); assert.equal(id, "magpie-image-bridge"); assert.equal(id, result.id); source = value; }
    }
  });
  async function invokeRoute(method, routePath, jsonBody) {
    const handler = routeHandlers.get(`${method} ${routePath}`);
    assert.ok(handler, `Route ${method} ${routePath} must be registered`);
    let responseData = null;
    let responseStatus = 200;
    const c = {
      req: {
        json: async () => {
          if (jsonBody instanceof Error) throw jsonBody;
          return jsonBody;
        }
      },
      json: (data, status = 200) => {
        responseData = data;
        responseStatus = status;
        return { status, data };
      }
    };
    await handler(c);
    return { status: responseStatus, data: responseData };
  }
  return { ...result, source, store, invokeRoute, resourceCalls };
}

test("published defaults and settings labels are sanitized", async () => {
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  const settings = manifest.contributes.settings;
  assert.equal(manifest.name, "生图桥接");
  assert.equal(manifest.version, "0.2.0");
  assert.equal(settings.title, "生图桥接");
  assert.deepEqual(settings.ui, { route: "/settings.html" });
  assert.equal(settings.schema.properties.baseUrl.default, "http://127.0.0.1:2048/v1beta");
  assert.equal(settings.schema.properties.apiKey.default, "");
  const source = await readFile(path.join(root, "index.js"), "utf8");
  assert.match(source, /const DEFAULT_URL = "http:\/\/127\.0\.0\.1:2048\/v1beta";/);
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
      if (entry.name === ".git") continue;
      const filename = path.join(directory, entry.name);
      const relative = path.relative(root, filename);
      assert.ok(!entry.isSymbolicLink(), `Unexpected symlink: ${relative}`);
      assert.ok(!["node_modules"].includes(entry.name), `Excluded directory: ${relative}`);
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
  assert.doesNotMatch(source, /\breadFile\b/, "index.js must not import or call node:fs readFile");
  const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
  assert.ok(manifest.capabilities.includes("app/resources.read"), "manifest must declare app/resources.read");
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
  assert.equal(manifest.name, "生图桥接");
  assert.equal(manifest.version, "0.2.0");
  assert.equal(manifest.contributes.settings.title, "生图桥接");
  assert.deepEqual(manifest.contributes.settings.ui, { route: "/settings.html" });
  assert.equal(providers[0].id, manifest.id, "provider ID must match app ID for uncached runtime source authorization");
  assert.equal(providers[0].displayName, "生图桥接");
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
      assert.deepEqual(models.map(model => model.id), ids.map(id => `ep_default::${id}`));
      assert.deepEqual(models.map(model => model.name), [
        "[本地 2048] Codex label",
        "[本地 2048] API label",
        ...ids.slice(2).map(id => `[本地 2048] ${id}`)
      ]);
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
    assert.ok(a.resourceCalls.some(call => call.kind === "local-file" && call.path === reference));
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
    assert.equal(defaults.baseUrl, "http://127.0.0.1:2048/v1beta");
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

test("2048 /v1/models without kind discovers Gemini image models and filters chat models", async () => {
  const dataDir = await mkdtemp(path.join(root, ".test-2048-"));
  const imageIds = [
    "gemini-3.1-flash-lite-image",
    "gemini-3.1-flash-image",
    "gemini-3.1-flash-image-search",
    "gemini-3-pro-image",
    "gemini-3-pro-image-search",
    "gemini-2.5-flash-image"
  ];
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/models") {
      res.end(JSON.stringify({
        object: "list",
        data: [
          ...imageIds.map(id => ({ id, object: "model", owned_by: "google" })),
          { id: "gemini-4-neon", object: "model", owned_by: "google" },
          null
        ]
      }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1beta`;
  try {
    const a = await adapter({ baseUrl, apiKey: "mock-key" }, dataDir);
    const { media: { imageGeneration: { models } } } = await a.source.refresh();
    assert.deepEqual(models.map(model => model.id), imageIds.map(id => `ep_default::${id}`));
    for (const model of models) {
      assert.equal(model.protocolId, "magpie-3425-image");
      assert.deepEqual(model.inputs, ["text", "image"]);
      assert.deepEqual(model.outputs, ["image"]);
      assert.equal(model.supportsEdit, true);
      assert.deepEqual(model.modes.map(mode => mode.id), ["text2image", "image2image"]);
      const image2imageMode = model.modes.find(mode => mode.id === "image2image");
      assert.equal(
        image2imageMode.inputLimits.referenceImages.max,
        model.id === "ep_default::gemini-2.5-flash-image" ? 3 : 14
      );
    }
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("default config migration and GET/POST /endpoints validation", async () => {
  const dataDir = await mkdtemp(path.join(root, ".test-routes-"));
  try {
    const store = new Map();
    const a = await adapter({ baseUrl: "http://127.0.0.1:2048/v1beta/", apiKey: "legacy-key" }, dataDir, { enableRoutes: true, store });

    // Migration from config.getAll() when storage is empty
    const initial = await a.invokeRoute("GET", "/endpoints");
    assert.equal(initial.status, 200);
    assert.equal(initial.data.ok, true);
    assert.equal(initial.data.version, "0.2.0");
    assert.deepEqual(initial.data.endpoints, [
      { id: "ep_default", name: "本地 2048", baseUrl: "http://127.0.0.1:2048/v1beta", apiKey: "legacy-key", enabled: true }
    ]);

    // Validation rejections (400)
    for (const badBody of [
      new Error("invalid json"),
      { endpoints: [] },
      { endpoints: "not-array" },
      { endpoints: [{ id: "", name: "A", baseUrl: "http://127.0.0.1:2048/v1beta", apiKey: "k" }] },
      { endpoints: [{ id: "dup", name: "A", baseUrl: "http://127.0.0.1:2048/v1beta", apiKey: "k" }, { id: "dup", name: "B", baseUrl: "http://localhost:3425/v1beta", apiKey: "k" }] },
      { endpoints: [{ id: "e1", name: "   ", baseUrl: "http://127.0.0.1:2048/v1beta", apiKey: "k" }] },
      { endpoints: [{ id: "e1", name: "x".repeat(41), baseUrl: "http://127.0.0.1:2048/v1beta", apiKey: "k" }] },
      { endpoints: [{ id: "e1", name: "Remote", baseUrl: "https://example.com/v1beta", apiKey: "k" }] },
      { endpoints: [{ id: "e1", name: "Creds", baseUrl: "http://user:pass@127.0.0.1:2048/v1beta", apiKey: "k" }] },
      { endpoints: [{ id: "e1", name: "Query", baseUrl: "http://127.0.0.1:2048/v1beta?foo=1", apiKey: "k" }] },
      { endpoints: [{ id: "e1", name: "NonStrKey", baseUrl: "http://127.0.0.1:2048/v1beta", apiKey: 123 }] },
      { endpoints: [{ id: "e1", name: "NonBoolEnabled", baseUrl: "http://127.0.0.1:2048/v1beta", apiKey: "k", enabled: "yes" }] }
    ]) {
      const res = await a.invokeRoute("POST", "/endpoints", badBody);
      assert.equal(res.status, 400);
      assert.equal(res.data.ok, false);
      assert.ok(typeof res.data.message === "string" && res.data.message.length > 0);
    }

    // Valid save & normalization
    const saved = await a.invokeRoute("POST", "/endpoints", {
      endpoints: [
        { id: "ep_1", name: "  入口一  ", baseUrl: "http://127.0.0.1:2048/v1beta///", apiKey: " key-1 " },
        { id: "ep_2", name: "入口二", baseUrl: "http://localhost:3425/v1beta", apiKey: "", enabled: false }
      ]
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.ok, true);
    assert.deepEqual(saved.data.endpoints, [
      { id: "ep_1", name: "入口一", baseUrl: "http://127.0.0.1:2048/v1beta", apiKey: "key-1", enabled: true },
      { id: "ep_2", name: "入口二", baseUrl: "http://localhost:3425/v1beta", apiKey: "", enabled: false }
    ]);

    const afterGet = await a.invokeRoute("GET", "/endpoints");
    assert.deepEqual(afterGet.data.endpoints, saved.data.endpoints);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("POST /test-endpoint validates loopback URL, tests upstream and redacts key", async () => {
  const dataDir = await mkdtemp(path.join(root, ".test-ep-"));
  let mode = "ok";
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/models") {
      if (mode === "fail") {
        res.writeHead(401);
        res.end(JSON.stringify({ error: "bad key secret-test-key" }));
        return;
      }
      res.end(JSON.stringify({
        data: [
          { id: "gemini-3.1-flash-image", magpie_label: "Flash Image" },
          { id: "gemini-4-chat" }
        ]
      }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1beta`;
  try {
    const a = await adapter({ baseUrl, apiKey: "unused" }, dataDir, { enableRoutes: true });

    // Reject non-loopback or missing key
    const badUrl = await a.invokeRoute("POST", "/test-endpoint", { name: "外部", baseUrl: "https://api.example.com/v1beta", apiKey: "secret-test-key" });
    assert.equal(badUrl.status, 400);
    assert.equal(badUrl.data.ok, false);

    const noKey = await a.invokeRoute("POST", "/test-endpoint", { name: "无密钥", baseUrl, apiKey: "   " });
    assert.equal(noKey.status, 400);
    assert.equal(noKey.data.ok, false);

    // Success
    const okRes = await a.invokeRoute("POST", "/test-endpoint", { name: "测试网关", baseUrl, apiKey: "secret-test-key" });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.ok, true);
    assert.equal(okRes.data.modelCount, 1);
    assert.deepEqual(okRes.data.models, [{ id: "gemini-3.1-flash-image", name: "Flash Image" }]);

    // Upstream failure with key redaction
    mode = "fail";
    const failRes = await a.invokeRoute("POST", "/test-endpoint", { name: "测试网关", baseUrl, apiKey: "secret-test-key" });
    assert.equal(failRes.status, 502);
    assert.equal(failRes.data.ok, false);
    assert.match(failRes.data.message, /\[REDACTED\]/);
    assert.doesNotMatch(failRes.data.message, /secret-test-key/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("multi-endpoint concurrent model aggregation, partial failure tolerance, all-fail error and :: routing", async () => {
  const dataDir = await mkdtemp(path.join(root, ".test-multi-"));
  let s1Fail = false;
  let s2Fail = false;
  const calls1 = [];
  const calls2 = [];

  const server1 = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/models") {
      if (s1Fail) { res.writeHead(500); res.end('{"error":"s1 down"}'); return; }
      res.end(JSON.stringify({ data: [{ id: "gemini-3.1-flash-image", display_name: "Flash 3.1" }] }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    calls1.push({ url: req.url, key: req.headers.authorization?.replace(/^Bearer /, ""), body: JSON.parse(Buffer.concat(chunks)) });
    res.end(JSON.stringify({ data: [{ b64_json: png }] }));
  });

  const server2 = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/models") {
      if (s2Fail) { res.writeHead(503); res.end('{"error":"s2 down"}'); return; }
      res.end(JSON.stringify({ data: [{ id: "imported/gemini-3-pro-image", magpie_label: "Pro 3" }] }));
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    calls2.push({ url: req.url, key: req.headers.authorization?.replace(/^Bearer /, ""), body: JSON.parse(Buffer.concat(chunks)) });
    res.end(JSON.stringify({ data: [{ b64_json: png }] }));
  });

  await new Promise(resolve => server1.listen(0, "127.0.0.1", resolve));
  await new Promise(resolve => server2.listen(0, "127.0.0.1", resolve));
  const url1 = `http://127.0.0.1:${server1.address().port}/v1beta`;
  const url2 = `http://127.0.0.1:${server2.address().port}/v1beta`;

  try {
    const store = new Map();
    const a = await adapter({ baseUrl: url1, apiKey: "k1" }, dataDir, { enableRoutes: true, store });
    await a.invokeRoute("POST", "/endpoints", {
      endpoints: [
        { id: "ep_one", name: "网关一", baseUrl: url1, apiKey: "key-one", enabled: true },
        { id: "ep_two", name: "网关二", baseUrl: url2, apiKey: "key-two", enabled: true },
        { id: "ep_off", name: "已禁用", baseUrl: "http://127.0.0.1:9999/v1beta", apiKey: "key-off", enabled: false }
      ]
    });

    // Concurrent aggregation + [入口名] prefix + disabled skipped
    const agg = await a.source.refresh();
    assert.deepEqual(
      agg.media.imageGeneration.models.map(m => ({ id: m.id, name: m.name })),
      [
        { id: "ep_one::gemini-3.1-flash-image", name: "[网关一] Flash 3.1" },
        { id: "ep_two::imported/gemini-3-pro-image", name: "[网关二] Pro 3" }
      ]
    );

    // Partial failure tolerance: server1 fails, server2 succeeds
    s1Fail = true;
    const partial = await a.source.refresh();
    assert.deepEqual(
      partial.media.imageGeneration.models.map(m => m.id),
      ["ep_two::imported/gemini-3-pro-image"]
    );

    // All enabled endpoints fail -> explicit error summarizing each [入口名]
    s2Fail = true;
    await assert.rejects(a.source.refresh(), /\[网关一\].*\[网关二\]/);
    s1Fail = false;
    s2Fail = false;

    // Precise :: routing to port & key
    const generatedDir = path.join(dataDir, "out");
    await a.submit({ prompt: "draw one", model: "ep_one::gemini-3.1-flash-image" }, { generatedDir });
    assert.equal(calls1.length, 1);
    assert.equal(calls1[0].key, "key-one");
    assert.equal(calls1[0].body.model, "gemini-3.1-flash-image");

    await a.submit({ prompt: "draw two", model: "ep_two::imported/gemini-3-pro-image" }, { generatedDir });
    assert.equal(calls2.length, 1);
    assert.equal(calls2[0].key, "key-two");
    assert.equal(calls2[0].body.model, "imported/gemini-3-pro-image");

    // Unknown or disabled endpoint rejects
    await assert.rejects(a.submit({ prompt: "x", model: "ep_missing::gemini-3.1-flash-image" }, { generatedDir }), /未找到入口/);
    await assert.rejects(a.submit({ prompt: "x", model: "ep_off::gemini-3.1-flash-image" }, { generatedDir }), /已禁用/);

    // No enabled endpoints
    await a.invokeRoute("POST", "/endpoints", {
      endpoints: [{ id: "ep_off", name: "已禁用", baseUrl: url1, apiKey: "k", enabled: false }]
    });
    assert.equal((await a.checkAuth()).ok, false);
    await assert.rejects(a.source.refresh(), /没有已启用的入口/);
    await assert.rejects(a.submit({ prompt: "x", model: "gemini-3.1-flash-image" }, { generatedDir }), /没有已启用的入口/);
  } finally {
    await new Promise(resolve => server1.close(resolve));
    await new Promise(resolve => server2.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("referenceImages compatibility, sdk.resources.read (local-file & session-file), magic-byte MIME and fail-fast", async () => {
  const dataDir = await mkdtemp(path.join(root, ".test-refs-"));
  let received;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received = { url: req.url, body: JSON.parse(Buffer.concat(chunks)) };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: png } }] } }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1beta`;

  const pngBytes = Buffer.from(png, "base64");
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
  const webpBytes = Buffer.from("RIFF\x00\x00\x00\x00WEBP", "ascii");
  const gifBytes = Buffer.from("GIF89a\x01\x00", "ascii");
  const avifBytes = Buffer.from("\x00\x00\x00\x18ftypavif\x00\x00\x00\x00", "ascii");

  const resourceCalls = [];
  const resources = {
    read: async ref => {
      resourceCalls.push(structuredClone(ref));
      if (ref.kind === "local-file") {
        return { content: (await readFile(ref.path)).toString("base64") };
      }
      if (ref.kind === "session-file") {
        const map = {
          "sf-png": { type: "Buffer", data: [...pngBytes] },
          "sf-jpeg": { data: new Uint8Array(jpegBytes) },
          "sf-webp": { bytes: webpBytes },
          "sf-gif": gifBytes,
          "sf-avif": { content: avifBytes.toString("base64") }
        };
        return map[ref.fileId];
      }
      throw new Error(`Unexpected kind: ${ref.kind}`);
    }
  };

  try {
    const generatedDir = path.join(dataDir, "generated");
    const localNoExt = path.join(dataDir, "upload_blob");
    await writeFile(localNoExt, pngBytes);

    const a = await adapter({ baseUrl, apiKey: "mock-key" }, dataDir, { resources });

    await a.submit({
      prompt: "combine",
      model: "gemini-3.1-flash-image",
      image: { kind: "local-file", path: localNoExt },
      referenceImages: [
        { kind: "local-file", path: localNoExt },
        { kind: "session-file", fileId: "sf-png" },
        { kind: "session-file", fileId: "sf-jpeg" },
        { kind: "session-file", fileId: "sf-webp" },
        { kind: "session-file", fileId: "sf-gif" },
        { kind: "session-file", fileId: "sf-avif" },
        { bytes: pngBytes, mimeType: "image/png" },
        jpegBytes
      ]
    }, { generatedDir, sessionId: "sess-42" });

    const parts = received.body.contents[0].parts;
    assert.equal(parts.length, 9, "1 prompt + 8 deduplicated reference images");
    assert.deepEqual(
      parts.slice(1).map(p => p.inlineData.mimeType),
      ["image/png", "image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "image/png", "image/jpeg"]
    );
    assert.deepEqual(resourceCalls, [
      { kind: "local-file", path: localNoExt },
      { kind: "session-file", fileId: "sf-png", sessionId: "sess-42" },
      { kind: "session-file", fileId: "sf-jpeg", sessionId: "sess-42" },
      { kind: "session-file", fileId: "sf-webp", sessionId: "sess-42" },
      { kind: "session-file", fileId: "sf-gif", sessionId: "sess-42" },
      { kind: "session-file", fileId: "sf-avif", sessionId: "sess-42" }
    ]);

    const noRes = await adapter({ baseUrl, apiKey: "mock-key" }, dataDir, { disableResources: true });
    await assert.rejects(
      noRes.submit({ prompt: "x", referenceImages: [localNoExt] }, { generatedDir }),
      /sdk\.resources\.read is unavailable/
    );
    await assert.rejects(
      noRes.submit({ prompt: "x", referenceImages: [{ kind: "session-file", fileId: "sf-png" }] }, { generatedDir }),
      /sdk\.resources\.read is unavailable/
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("auto size/resolution/ratio omitted, lowercase resolution normalized, invalid rejected", async () => {
  const dataDir = await mkdtemp(path.join(root, ".test-auto-norm-"));
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks)) });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: png } }] } }] }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1beta`;
  const pngBytes = Buffer.from(png, "base64");

  try {
    const generatedDir = path.join(dataDir, "generated");
    const a = await adapter({ baseUrl, apiKey: "mock-key" }, dataDir);
    const baseParams = { prompt: "draw", model: "gemini-3.1-flash-image", image: pngBytes };

    await a.submit({ ...baseParams, size: "auto", resolution: "auto", ratio: "auto" }, { generatedDir });
    assert.equal(requests.at(-1).body.generationConfig.imageConfig, undefined);

    await a.submit({ ...baseParams, resolution: "2k" }, { generatedDir });
    assert.deepEqual(requests.at(-1).body.generationConfig.imageConfig, { imageSize: "2K" });

    await a.submit({ ...baseParams, size: "auto", resolution: "1k", ratio: "16:9" }, { generatedDir });
    assert.deepEqual(requests.at(-1).body.generationConfig.imageConfig, { aspectRatio: "16:9", imageSize: "1K" });

    await a.submit({ ...baseParams, size: "1k", resolution: "1K" }, { generatedDir });
    assert.deepEqual(requests.at(-1).body.generationConfig.imageConfig, { imageSize: "1K" });

    await assert.rejects(a.submit({ ...baseParams, size: "invalid" }, { generatedDir }), /Unsupported image size: invalid/);
    await assert.rejects(a.submit({ ...baseParams, size: "999x999" }, { generatedDir }), /Unsupported image size: 999x999/);
    await assert.rejects(a.submit({ ...baseParams, ratio: "5:4" }, { generatedDir }), /Unsupported aspect ratio: 5:4/);
    await assert.rejects(a.submit({ ...baseParams, size: "1k", resolution: "2k" }, { generatedDir }), /Conflicting image size and resolution/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dataDir, { recursive: true, force: true });
  }
});
