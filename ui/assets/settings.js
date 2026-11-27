// ui/assets/settings.js — 生图桥接入口设置页：宿主握手、主题跟随与多入口管理
import { hana } from "./sdk.js";
import { apiFetch } from "./app-api.js";

const VARS = [
  "--bg",
  "--bg-card",
  "--text",
  "--text-light",
  "--text-muted",
  "--accent",
  "--accent-hover",
  "--accent-rgb",
  "--border",
  "--font-ui",
  "--font-mono",
  "--corner-radius-scale",
  "--green",
  "--danger",
];

let themeLink = null;

function fromHostWindow() {
  try {
    const hostWindow = window.parent;
    if (!hostWindow || hostWindow === window) return false;
    const root = hostWindow.document && hostWindow.document.documentElement;
    if (!root) return false;
    const computed = hostWindow.getComputedStyle(root);
    let painted = 0;
    for (const name of VARS) {
      const value = computed.getPropertyValue(name).trim();
      if (!value) continue;
      document.documentElement.style.setProperty(name, value);
      painted += 1;
    }
    const theme = String(root.dataset.theme || "").trim();
    if (theme) {
      document.documentElement.dataset.theme = theme;
      document.body.dataset.hanaTheme = theme;
    }
    return painted > 0;
  } catch {
    return false;
  }
}

function fromUrl() {
  const advertised = new URLSearchParams(window.location.search).get("hana-css");
  if (!advertised) return;
  try {
    const stylesheetUrl = new URL(advertised, window.location.href);
    if (
      stylesheetUrl.origin !== window.location.origin ||
      (stylesheetUrl.protocol !== "http:" && stylesheetUrl.protocol !== "https:") ||
      stylesheetUrl.pathname !== "/api/apps/theme.css" ||
      !stylesheetUrl.searchParams.get("theme") ||
      stylesheetUrl.username ||
      stylesheetUrl.password ||
      stylesheetUrl.hash
    ) {
      return;
    }
    if (!themeLink) {
      themeLink = document.createElement("link");
      themeLink.rel = "stylesheet";
      document.head.appendChild(themeLink);
    }
    if (themeLink.getAttribute("href") !== stylesheetUrl.href) {
      themeLink.setAttribute("href", stylesheetUrl.href);
    }
  } catch (error) {
    console.warn("[image-bridge] 无法加载 Hana 主题样式", error);
  }
}

if (!fromHostWindow()) fromUrl();

try {
  const hostWindow = window.parent;
  if (hostWindow && hostWindow !== window && hostWindow.document && hostWindow.document.documentElement) {
    new MutationObserver(() => {
      if (!fromHostWindow()) fromUrl();
    }).observe(hostWindow.document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class", "style"],
    });
  }
} catch {
  /* 非宿主环境忽略 */
}

// ── 状态管理 ──

const state = {
  endpoints: [],
  version: "",
  dirty: false,
  saving: false,
  testingIds: new Set(),
  feedbackById: new Map(),
  revealedIds: new Set(),
};

const listEl = document.getElementById("endpointList");
const statusEl = document.getElementById("stStatus");
const versionEl = document.getElementById("stVersion");
const addBtn = document.getElementById("btnAddEndpoint");
const saveBtn = document.getElementById("btnSaveAll");

function makeEndpointId() {
  return `ep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

function normalizeEndpoint(raw) {
  return {
    id: typeof raw?.id === "string" && raw.id.trim() ? raw.id.trim() : makeEndpointId(),
    name: typeof raw?.name === "string" ? raw.name : "",
    baseUrl: typeof raw?.baseUrl === "string" ? raw.baseUrl : "",
    apiKey: typeof raw?.apiKey === "string" ? raw.apiKey : "",
    enabled: raw?.enabled !== false,
  };
}

function setStatus(text, tone = "normal") {
  if (!statusEl) return;
  statusEl.textContent = text;
  statusEl.className = "st-status";
  if (tone === "ok") statusEl.classList.add("is-ok");
  else if (tone === "err") statusEl.classList.add("is-err");
  else if (tone === "dirty") statusEl.classList.add("is-dirty");
}

function markDirty() {
  state.dirty = true;
  setStatus("有未保存的修改", "dirty");
}

function isValidLocalLoopbackUrl(rawUrl) {
  const text = String(rawUrl || "").trim();
  if (!text) return false;
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function createEyeIcon(revealed) {
  const svgNs = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.8");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");

  const path = document.createElementNS(svgNs, "path");
  if (revealed) {
    path.setAttribute("d", "M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-10-7-10-7a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A10.94 10.94 0 0 1 12 4c7 0 10 7 10 7a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24");
    const line = document.createElementNS(svgNs, "line");
    line.setAttribute("x1", "1");
    line.setAttribute("y1", "1");
    line.setAttribute("x2", "23");
    line.setAttribute("y2", "23");
    svg.append(path, line);
  } else {
    path.setAttribute("d", "M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7Z");
    const circle = document.createElementNS(svgNs, "circle");
    circle.setAttribute("cx", "12");
    circle.setAttribute("cy", "12");
    circle.setAttribute("r", "3");
    svg.append(path, circle);
  }
  return svg;
}

function formatTestSuccess(data) {
  const count = Number.isFinite(data?.modelCount)
    ? data.modelCount
    : Array.isArray(data?.models)
      ? data.models.length
      : 0;
  const models = Array.isArray(data?.models) ? data.models : [];
  const previewNames = models
    .slice(0, 4)
    .map((m) => String(m?.name || m?.id || "").trim())
    .filter(Boolean);
  if (previewNames.length > 0) {
    const suffix = models.length > previewNames.length ? " 等" : "";
    return `连接成功，发现 ${count} 个生图模型（${previewNames.join("、")}${suffix}）`;
  }
  return `连接成功，发现 ${count} 个生图模型`;
}

function createActionButton(label, className, onClick, { disabled = false, title = "" } = {}) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = className;
  btn.textContent = label;
  btn.disabled = disabled;
  if (title) btn.title = title;
  btn.addEventListener("click", onClick);
  return btn;
}

function renderList(focusId = "") {
  if (!listEl) return;
  listEl.replaceChildren();

  if (state.endpoints.length === 0) {
    const empty = document.createElement("div");
    empty.className = "ep-empty";
    empty.textContent = "暂无入口，请点击右上角「新增入口」。";
    listEl.appendChild(empty);
    return;
  }

  let focusTarget = null;

  state.endpoints.forEach((ep, index) => {
    const card = document.createElement("section");
    card.className = "ep-card" + (ep.enabled ? "" : " is-disabled");
    card.dataset.endpointId = ep.id;

    // 1. 顶部行
    const topRow = document.createElement("div");
    topRow.className = "ep-top";

    const switchLabel = document.createElement("label");
    switchLabel.className = "ep-switch";
    switchLabel.title = ep.enabled ? "已启用（点击停用）" : "已停用（点击启用）";

    const switchInput = document.createElement("input");
    switchInput.type = "checkbox";
    switchInput.checked = ep.enabled;
    switchInput.setAttribute("aria-label", "启用此入口");
    switchInput.addEventListener("change", () => {
      ep.enabled = switchInput.checked;
      card.classList.toggle("is-disabled", !ep.enabled);
      switchLabel.title = ep.enabled ? "已启用（点击停用）" : "已停用（点击启用）";
      markDirty();
    });

    const switchTrack = document.createElement("span");
    switchTrack.className = "ep-switch-track";
    switchLabel.append(switchInput, switchTrack);

    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "ep-input ep-name-input";
    nameInput.value = ep.name;
    nameInput.placeholder = "如：本地 2048 / 主力网关";
    nameInput.setAttribute("aria-label", "入口名称");
    nameInput.addEventListener("input", () => {
      ep.name = nameInput.value;
      markDirty();
    });
    if (focusId && ep.id === focusId) {
      focusTarget = nameInput;
    }

    const actions = document.createElement("div");
    actions.className = "ep-actions";

    const isTesting = state.testingIds.has(ep.id);
    const testBtn = createActionButton(
      isTesting ? "测试中…" : "测试连接",
      "st-btn st-btn-sm",
      () => testEndpoint(ep),
      { disabled: isTesting }
    );

    const upBtn = createActionButton(
      "上移",
      "st-btn st-btn-sm",
      () => moveEndpoint(index, -1),
      { disabled: index === 0 }
    );

    const downBtn = createActionButton(
      "下移",
      "st-btn st-btn-sm",
      () => moveEndpoint(index, 1),
      { disabled: index === state.endpoints.length - 1 }
    );

    const onlyOne = state.endpoints.length <= 1;
    const delBtn = createActionButton(
      "删除",
      "st-btn st-btn-sm st-btn-danger",
      () => removeEndpoint(index),
      {
        disabled: onlyOne,
        title: onlyOne ? "至少保留 1 条入口" : "删除此入口",
      }
    );

    actions.append(testBtn, upBtn, downBtn, delBtn);
    topRow.append(switchLabel, nameInput, actions);

    // 2. 表单行
    const fieldsRow = document.createElement("div");
    fieldsRow.className = "ep-fields";

    // 接口地址
    const urlField = document.createElement("div");
    urlField.className = "ep-field";
    const urlLabel = document.createElement("label");
    urlLabel.className = "ep-label";
    urlLabel.textContent = "接口地址";
    const urlInput = document.createElement("input");
    urlInput.type = "url";
    urlInput.className = "ep-input ep-input-mono";
    urlInput.value = ep.baseUrl;
    urlInput.placeholder = "http://127.0.0.1:2048/v1beta";
    urlInput.spellcheck = false;
    urlInput.autocomplete = "off";
    urlInput.addEventListener("input", () => {
      ep.baseUrl = urlInput.value;
      markDirty();
    });
    urlField.append(urlLabel, urlInput);

    // API Key
    const keyField = document.createElement("div");
    keyField.className = "ep-field";
    const keyLabel = document.createElement("label");
    keyLabel.className = "ep-label";
    keyLabel.textContent = "API Key";
    const keyWrap = document.createElement("div");
    keyWrap.className = "ep-input-wrap";
    const revealed = state.revealedIds.has(ep.id);
    const keyInput = document.createElement("input");
    keyInput.type = revealed ? "text" : "password";
    keyInput.className = "ep-input ep-input-mono ep-input-has-toggle";
    keyInput.value = ep.apiKey;
    keyInput.placeholder = "留空时尝试使用宿主默认凭据";
    keyInput.spellcheck = false;
    keyInput.autocomplete = "off";
    keyInput.addEventListener("input", () => {
      ep.apiKey = keyInput.value;
      markDirty();
    });

    const eyeBtn = document.createElement("button");
    eyeBtn.type = "button";
    eyeBtn.className = "ep-eye-btn";
    eyeBtn.title = revealed ? "隐藏 API Key" : "显示 API Key";
    eyeBtn.setAttribute("aria-label", eyeBtn.title);
    eyeBtn.appendChild(createEyeIcon(revealed));
    eyeBtn.addEventListener("click", () => {
      if (state.revealedIds.has(ep.id)) state.revealedIds.delete(ep.id);
      else state.revealedIds.add(ep.id);
      const nextRevealed = state.revealedIds.has(ep.id);
      keyInput.type = nextRevealed ? "text" : "password";
      eyeBtn.title = nextRevealed ? "隐藏 API Key" : "显示 API Key";
      eyeBtn.setAttribute("aria-label", eyeBtn.title);
      eyeBtn.replaceChildren(createEyeIcon(nextRevealed));
    });

    keyWrap.append(keyInput, eyeBtn);
    keyField.append(keyLabel, keyWrap);
    fieldsRow.append(urlField, keyField);

    // 3. 单卡反馈区
    const feedback = document.createElement("div");
    feedback.className = "ep-feedback";
    const fb = state.feedbackById.get(ep.id);
    if (fb && fb.text) {
      feedback.textContent = fb.text;
      if (fb.type === "ok") feedback.classList.add("is-ok");
      else if (fb.type === "err") feedback.classList.add("is-err");
      else feedback.classList.add("is-info");
    }

    card.append(topRow, fieldsRow, feedback);
    listEl.appendChild(card);
  });

  if (focusTarget) {
    requestAnimationFrame(() => {
      focusTarget.scrollIntoView({ behavior: "smooth", block: "nearest" });
      focusTarget.focus();
    });
  }
}

function addEndpoint() {
  const newEp = {
    id: makeEndpointId(),
    name: "",
    baseUrl: "",
    apiKey: "",
    enabled: true,
  };
  state.endpoints.push(newEp);
  markDirty();
  renderList(newEp.id);
}

function moveEndpoint(index, delta) {
  const target = index + delta;
  if (target < 0 || target >= state.endpoints.length) return;
  const list = state.endpoints;
  [list[index], list[target]] = [list[target], list[index]];
  markDirty();
  renderList();
}

function removeEndpoint(index) {
  if (state.endpoints.length <= 1) {
    setStatus("至少保留 1 条入口。", "err");
    return;
  }
  const [removed] = state.endpoints.splice(index, 1);
  if (removed) {
    state.feedbackById.delete(removed.id);
    state.revealedIds.delete(removed.id);
    state.testingIds.delete(removed.id);
  }
  markDirty();
  renderList();
}

async function testEndpoint(ep) {
  const name = ep.name.trim() || "未命名入口";
  const baseUrl = ep.baseUrl.trim();
  if (!isValidLocalLoopbackUrl(baseUrl)) {
    state.feedbackById.set(ep.id, {
      type: "err",
      text: "请填写有效的本机回环地址（如 http://127.0.0.1:2048/v1beta 或 http://localhost:2048/v1beta）。",
    });
    renderList();
    return;
  }

  state.testingIds.add(ep.id);
  state.feedbackById.set(ep.id, { type: "info", text: "正在测试连接…" });
  renderList();

  try {
    const data = await apiFetch(
      "test-endpoint",
      {
        method: "POST",
        body: JSON.stringify({
          name,
          baseUrl,
          apiKey: ep.apiKey,
        }),
      },
      15000
    );
    state.feedbackById.set(ep.id, {
      type: "ok",
      text: formatTestSuccess(data),
    });
  } catch (error) {
    state.feedbackById.set(ep.id, {
      type: "err",
      text: `连接失败：${String(error?.message || error)}`,
    });
  } finally {
    state.testingIds.delete(ep.id);
    renderList();
  }
}

function validateEndpoints() {
  if (state.endpoints.length === 0) {
    return "至少保留 1 条入口配置。";
  }
  for (let i = 0; i < state.endpoints.length; i += 1) {
    const ep = state.endpoints[i];
    const label = `第 ${i + 1} 条入口`;
    if (!ep.name.trim()) {
      return `${label}名称不能为空。`;
    }
    if (!isValidLocalLoopbackUrl(ep.baseUrl)) {
      return `${label}（${ep.name.trim()}）接口地址必须是本机 127.0.0.1 或 localhost 的 http(s) 地址。`;
    }
  }
  return "";
}

async function saveAll() {
  if (state.saving) return;
  const validationError = validateEndpoints();
  if (validationError) {
    setStatus(validationError, "err");
    return;
  }

  state.saving = true;
  if (saveBtn) saveBtn.disabled = true;
  setStatus("正在保存…");

  try {
    const payload = state.endpoints.map((ep) => ({
      id: ep.id,
      name: ep.name.trim(),
      baseUrl: ep.baseUrl.trim(),
      apiKey: ep.apiKey,
      enabled: Boolean(ep.enabled),
    }));
    const data = await apiFetch("endpoints", {
      method: "POST",
      body: JSON.stringify({ endpoints: payload }),
    });
    if (Array.isArray(data?.endpoints) && data.endpoints.length > 0) {
      state.endpoints = data.endpoints.map(normalizeEndpoint);
    } else {
      state.endpoints = payload;
    }
    state.dirty = false;
    renderList();
    setStatus("已保存，在生图界面刷新模型列表即可生效", "ok");
  } catch (error) {
    setStatus(`保存失败：${String(error?.message || error)}`, "err");
  } finally {
    state.saving = false;
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function loadEndpoints() {
  try {
    const data = await apiFetch("endpoints", { method: "GET" });
    if (data?.version && versionEl) {
      state.version = String(data.version);
      versionEl.textContent = state.version.startsWith("v") ? state.version : `v${state.version}`;
    }
    const items = Array.isArray(data?.endpoints) ? data.endpoints.map(normalizeEndpoint) : [];
    state.endpoints = items.length > 0 ? items : [
      {
        id: makeEndpointId(),
        name: "",
        baseUrl: "",
        apiKey: "",
        enabled: true,
      },
    ];
    state.dirty = false;
    renderList();
    setStatus(items.length > 0 ? "已加载当前配置" : "请填写入口信息后保存");
  } catch (error) {
    setStatus(`加载失败：${String(error?.message || error)}`, "err");
  }
}

addBtn?.addEventListener("click", addEndpoint);
saveBtn?.addEventListener("click", saveAll);

loadEndpoints();

try {
  hana.ready();
} catch (error) {
  console.warn("[image-bridge] ready 握手失败", error);
}
