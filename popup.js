"use strict";

const ui = {
  version: document.getElementById("version"),
  allStart: document.getElementById("all-start"),
  allStop: document.getElementById("all-stop"),
  executionPause: document.getElementById("execution-pause"),
  executionResume: document.getElementById("execution-resume"),
  refreshAll: document.getElementById("refresh-all"),
  refreshErrors: document.getElementById("refresh-errors"),
  current: document.getElementById("current-enabled"),
  gemini: document.getElementById("gemini-enabled"),
  geminiState: document.getElementById("gemini-state"),
  autoCloseTabs: document.getElementById("auto-close-tabs-enabled"),
  autoCloseTabsState: document.getElementById("auto-close-tabs-state"),
  agentTimer: document.getElementById("agent-timer-enabled"),
  agentTimerState: document.getElementById("agent-timer-state"),
  agentTimerSeconds: document.getElementById("agent-timer-seconds"),
  agentTimerText: document.getElementById("agent-timer-text"),
  agentTimerSave: document.getElementById("agent-timer-save"),
  agentTimerSaveStatus: document.getElementById("agent-timer-save-status"),
  windowState: document.getElementById("window-state"),
  windowHeartbeat: document.getElementById("window-heartbeat"),
  windowHeartbeatHint: document.getElementById("window-heartbeat-hint"),
  windowHeartbeatReset: document.getElementById("window-heartbeat-reset"),
  heartbeat: document.getElementById("heartbeat"),
  features: document.getElementById("features"),
  prompt: document.getElementById("goal-prompt"),
  completionRule: document.getElementById("completion-rule"),
  save: document.getElementById("save-status"),
  status: document.getElementById("status"),
  now: document.getElementById("check-now"),
  error: document.getElementById("error")
};

const popupTab = chrome.tabs.query({active:true,currentWindow:true}).then(tabs => tabs[0]);
const globalInput = document.getElementById("global-prompt");
const globalSave = document.getElementById("save-global");
let globalDirty = false;
let agentTimerDirty = false;
let agentTimerSaveTimer = null;
globalInput.oninput = () => { globalDirty = true; globalSave.textContent = "保存全局提示词"; };
globalSave.onclick = async () => {
  const prompt = globalInput.value;
  try {
    await enqueue({ type: "AIH_GLOBAL_PROMPT", prompt });
    if (globalInput.value === prompt) { globalDirty = false; globalSave.textContent = "已保存"; }
    setError();
  } catch (error) { setError(error.message); }
};
let state = null;
let busy = false;
let pendingPrompt = null;
let promptTimer = null;
let requestQueue = Promise.resolve();
let refreshRunning = false;
let bulkSummary = "";
let pausing = false;
let actionSequence = 0;
let navigationRevision = 0;

function setError(message = "") {
  ui.error.textContent = message;
  ui.error.title = message;
  ui.error.hidden = !message;
}

function render(next = state) {
  if (next?.settings) state = next;
  const settings = state?.settings;
  const ready = Boolean(settings);
  const supported = state?.supported === true;
  const gemini = AIHelperCore.isGeminiUrl(state?.pageKey);
  const windowReady = ready && supported && !gemini && Number.isInteger(state.windowId);
  ui.completionRule.textContent = `固定规则：${AIHelperCore.FIXED_COMPLETION_RULE}`;
  ui.version.textContent = state?.version || chrome.runtime.getManifest().version;
  ui.allStart.disabled = busy || !ready;
  ui.allStop.disabled = busy || !ready;
  ui.executionPause.disabled = pausing || !ready;
  ui.executionResume.disabled = pausing || busy || !ready;
  ui.refreshAll.disabled = pausing || busy || !ready;
  ui.refreshErrors.disabled = pausing || busy || !ready;
  ui.gemini.disabled = busy || !ready;
  if (!busy) ui.gemini.checked = settings?.geminiEnabled === true;
  ui.geminiState.textContent = !ready ? "读取中…" : settings.geminiEnabled ? "全局已开启" : "全局已关闭";
  ui.autoCloseTabs.disabled = busy || !ready;
  if (!busy) ui.autoCloseTabs.checked = settings?.autoCloseTabsEnabled === true;
  ui.autoCloseTabsState.textContent = !ready ? "读取中…" : settings.autoCloseTabsEnabled ? "全局已开启" : "全局已禁止";
  ui.agentTimer.disabled = ui.agentTimerSeconds.disabled = ui.agentTimerText.disabled = ui.agentTimerSave.disabled = !ready || busy;
  if (!busy) {
    ui.agentTimer.checked = settings?.geminiAgentTimerEnabled === true;
    if (document.activeElement !== ui.agentTimerSeconds) ui.agentTimerSeconds.value = String(settings?.geminiAgentTimerSeconds ?? 30);
    if (document.activeElement !== ui.agentTimerText && !agentTimerDirty) ui.agentTimerText.value = settings?.geminiAgentTimerText ?? "";
  }
  ui.agentTimerState.textContent = !ready ? "读取中…" : settings.geminiAgentTimerEnabled ? "已开启" : "独立关闭";
  ui.current.disabled = busy || !windowReady;
  if (!busy) ui.current.checked = windowReady && state?.enabled === true;
  const independent = settings && Object.prototype.hasOwnProperty.call(settings.windows || {}, String(state.windowId));
  ui.windowState.textContent = !supported || gemini ? "仅 ChatGPT 有效" : !ready ? "读取中…" : `${state.enabled ? "已开启" : "已停止"} · ${independent ? "独立设置" : "跟随全部"}`;
  const hasWindowHeartbeat = Number.isInteger(settings?.windowHeartbeatSeconds);
  const globalHeartbeat = settings?.globalHeartbeatSeconds ?? settings?.heartbeatSeconds ?? 30;
  ui.windowHeartbeat.disabled = !windowReady || busy;
  ui.windowHeartbeatReset.hidden = !hasWindowHeartbeat;
  ui.windowHeartbeatReset.disabled = !windowReady || busy;
  ui.windowHeartbeatHint.hidden = hasWindowHeartbeat;
  ui.heartbeat.disabled = !ready || busy;
  ui.features.disabled = !windowReady || busy;
  ui.prompt.disabled = !windowReady;
  ui.now.disabled = busy || !ready || !supported || !state.enabled;
  globalInput.disabled = globalSave.disabled = !ready;
  if (ready && !globalDirty) globalInput.value = settings.globalPrompt ?? "";
  if (ready) {
    if (!busy && document.activeElement !== ui.heartbeat) ui.heartbeat.value = String(globalHeartbeat);
    if (!busy && document.activeElement !== ui.windowHeartbeat) ui.windowHeartbeat.value = hasWindowHeartbeat ? String(settings.windowHeartbeatSeconds) : "";
    ui.windowHeartbeat.placeholder = String(globalHeartbeat);
    for (const field of document.querySelectorAll("[data-feature]")) {
      if (!busy) field.checked = settings.features?.[field.dataset.feature] !== false;
    }
    if (!busy && document.activeElement !== ui.prompt && pendingPrompt === null) ui.prompt.value = settings.windowPrompt || "";
    ui.prompt.placeholder = "留空使用全局提示词：" + (settings.globalPrompt || "");
  }
  const currentPageMessage = state?.status?.code === "load-error" ? state.status.message : state?.loading ? "正在读取当前页面…" : "";
  const message = bulkSummary || currentPageMessage || (!ready ? "正在读取状态…" : gemini ? (settings.geminiEnabled ? state.status?.message || "Gemini 自动允许与续发已全局开启" : "Gemini 自动允许与续发已全局关闭") : settings.executionPaused ? "全部对话已暂停，等待一键继续" : !supported ? "当前页不支持，仅在 ChatGPT 或 Gemini 网页中运行" : !state.enabled ? (state.status?.code === "completed" ? "已完成，当前窗口已停止" : state.status?.message?.includes("已收到回复") ? "当前窗口已停止 · 已收到回复" : "当前窗口已停止") : state.status?.message || (settings.heartbeatSeconds === 0 ? "持续监测中" : `等待检查 · 每 ${settings.heartbeatSeconds ?? 30} 秒${hasWindowHeartbeat ? "（独立）" : ""}`));
  ui.status.textContent = message;
  ui.status.title = message;
}

function enqueue(message, sequence = actionSequence) {
  const operation = requestQueue.catch(() => {}).then(async () => {
    const revision = navigationRevision;
    const tab = await popupTab;
    const response = await chrome.runtime.sendMessage({...message, tabId:tab?.id, windowId:tab?.windowId});
    if (!response?.ok) throw new Error(response?.error || "操作失败，请重新打开插件");
    if (response.bulk?.message && sequence === actionSequence) bulkSummary = response.bulk.message;
    if (response.settings) render(revision === navigationRevision ? response : state);
    return response;
  });
  requestQueue = operation;
  return operation;
}

async function savePrompt() {
  clearTimeout(promptTimer);
  promptTimer = null;
  if (pendingPrompt === null) return true;
  const value = pendingPrompt;
  ui.save.textContent = "保存中…";
  try {
    await enqueue({ type: "AIH_PATCH", patch: { prompt: value } });
    if (pendingPrompt === value) {
      pendingPrompt = null;
      ui.save.textContent = "已保存";
    }
    setError();
    return true;
  } catch (error) {
    ui.save.textContent = "保存失败";
    setError(error.message);
    return false;
  }
}

async function act(message) {
  if (busy) return;
  const sequence = ++actionSequence;
  bulkSummary = "";
  busy = true;
  render();
  if (message.type === "AIH_NOW") { ui.status.textContent = "正在立即检查…"; ui.status.title = "正在立即检查…"; }
  try {
    const stopping = ((message.type === "AIH_ALL" || message.type === "AIH_WINDOW") && message.enabled === false) || (message.type === "AIH_EXECUTION_ALL" && message.action === "pause");
    if (message.type !== "AIH_GEMINI" && message.type !== "AIH_AUTO_CLOSE_TABS" && !stopping && !(await savePrompt())) throw new Error("提示词尚未保存，请保存成功后再开始");
    await enqueue(message, sequence);
    setError();
  } catch (error) {
    setError(error.message);
  } finally {
    busy = false;
    render();
  }
}

async function pauseAll() {
  if (pausing) return;
  const sequence = ++actionSequence;
  const revision = navigationRevision;
  pausing = true;
  bulkSummary = "正在暂停…";
  render();
  try {
    const response = await chrome.runtime.sendMessage({ type: "AIH_EXECUTION_ALL", action: "pause" });
    if (!response?.ok) throw new Error(response?.error || "暂停失败");
    if (sequence === actionSequence) bulkSummary = response.bulk?.message || "全部对话已暂停";
    render(revision === navigationRevision ? response : state);
    setError();
  } catch (error) {
    if (sequence === actionSequence) bulkSummary = "";
    setError(error.message);
  } finally {
    pausing = false;
    render();
  }
}

ui.allStart.addEventListener("click", () => act({ type: "AIH_ALL", enabled: true }));
ui.allStop.addEventListener("click", () => act({ type: "AIH_ALL", enabled: false }));
ui.executionPause.addEventListener("click", pauseAll);
ui.executionResume.addEventListener("click", () => act({ type: "AIH_EXECUTION_ALL", action: "resume" }));
ui.refreshAll.addEventListener("click", () => act({ type: "AIH_REFRESH_ALL", mode: "all" }));
ui.refreshErrors.addEventListener("click", () => act({ type: "AIH_REFRESH_ALL", mode: "errors" }));
ui.current.addEventListener("change", () => act({ type: "AIH_WINDOW", windowId: state?.windowId, enabled: ui.current.checked }));
ui.gemini.addEventListener("change", () => act({ type: "AIH_GEMINI", enabled: ui.gemini.checked }));
ui.autoCloseTabs.addEventListener("change", () => act({ type: "AIH_AUTO_CLOSE_TABS", enabled: ui.autoCloseTabs.checked }));
async function saveAgentTimer() {
  clearTimeout(agentTimerSaveTimer);
  agentTimerSaveTimer = null;
  const seconds = Number(ui.agentTimerSeconds.value);
  const message = ui.agentTimerText.value;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 86400) {
    ui.agentTimerSaveStatus.textContent = "间隔须为 1–86400 秒";
    setError("Gemini Agent 定时发送间隔请输入 1–86400 的整数秒");
    return;
  }
  if (ui.agentTimer.checked && !message.trim()) {
    ui.agentTimerSaveStatus.textContent = "请先填写发送文字";
    setError("开启定时发送前，请填写自定义文字");
    return;
  }
  ui.agentTimerSave.disabled = true;
  ui.agentTimerSaveStatus.textContent = "保存中…";
  try {
    await enqueue({ type: "AIH_AGENT_TIMER", enabled: ui.agentTimer.checked, seconds, text: message });
    agentTimerDirty = false;
    ui.agentTimerSaveStatus.textContent = "已保存";
    setError();
  } catch (error) {
    ui.agentTimerSaveStatus.textContent = "保存失败";
    setError(error.message);
  } finally { ui.agentTimerSave.disabled = !state?.settings; }
}
ui.agentTimer.addEventListener("change", () => { void saveAgentTimer(); });
ui.agentTimerSeconds.addEventListener("change", () => { agentTimerDirty = true; void saveAgentTimer(); });
ui.agentTimerText.addEventListener("input", () => {
  agentTimerDirty = true;
  ui.agentTimerSaveStatus.textContent = "未保存";
  clearTimeout(agentTimerSaveTimer);
  agentTimerSaveTimer = setTimeout(saveAgentTimer, 600);
});
ui.agentTimerSave.addEventListener("click", () => { void saveAgentTimer(); });
ui.now.addEventListener("click", () => act({ type: "AIH_NOW" }));
function commitWindowHeartbeat() {
  const raw = ui.windowHeartbeat.value.trim();
  if (raw === "") {
    if (Number.isInteger(state?.settings?.windowHeartbeatSeconds)) {
      void act({ type: "AIH_PATCH", patch: { heartbeatSeconds: null } });
    } else {
      setError();
    }
    return;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 86400) {
    setError("当前窗口心跳请输入 0–86400 的整数秒，留空则跟随全局");
    return;
  }
  void act({ type: "AIH_PATCH", patch: { heartbeatSeconds: value } });
}
ui.windowHeartbeat.addEventListener("change", commitWindowHeartbeat);
ui.windowHeartbeat.addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); ui.windowHeartbeat.blur(); }
});
ui.windowHeartbeatReset.addEventListener("click", () => act({ type: "AIH_PATCH", patch: { heartbeatSeconds: null } }));
ui.heartbeat.addEventListener("change", () => {
  const value = Number(ui.heartbeat.value);
  if (ui.heartbeat.value === "" || !Number.isInteger(value) || value < 0 || value > 86400) {
    setError("心跳请输入 0–86400 的整数秒");
    return;
  }
  void act({ type: "AIH_GLOBAL_HEARTBEAT", heartbeatSeconds: value });
});
ui.heartbeat.addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); ui.heartbeat.blur(); }
});
for (const field of document.querySelectorAll("[data-feature]")) {
  field.addEventListener("change", () => act({ type: "AIH_PATCH", patch: { features: { [field.dataset.feature]: field.checked } } }));
}
ui.prompt.addEventListener("input", () => {
  pendingPrompt = ui.prompt.value;
  ui.save.textContent = "未保存";
  clearTimeout(promptTimer);
  promptTimer = setTimeout(savePrompt, 180);
});
ui.prompt.addEventListener("blur", () => { void savePrompt(); });
addEventListener("pagehide", () => { void savePrompt(); });

async function refresh() {
  if (refreshRunning || busy) return;
  refreshRunning = true;
  try {
    await enqueue({ type: "AIH_STATE" });
  } catch (error) {
    setError(error.message);
  } finally {
    refreshRunning = false;
  }
}

chrome.tabs.onUpdated.addListener((tabId, change) => {
  if (tabId !== state?.tabId || (!change.url && !change.status)) return;
  if (change.url || change.status === "loading") {
    navigationRevision++;
    bulkSummary = "";
    render({ ...state, loading: true, status: null });
  }
  void refresh();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && Object.keys(changes).some((key) => key.startsWith("ai-helper:v2:"))) void refresh();
});
setInterval(refresh, 1500);
render();
void refresh();

document.getElementById("reset-state").onclick = () => act({ type: "AIH_RESET_STATE" });
