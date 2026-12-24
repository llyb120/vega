<script setup vapor>
import { computed, nextTick, onMounted, onBeforeUnmount, ref } from "vue";
import { buildMcpConfig, extractMcpEntries } from "../../shared/mcp-config";
import Icon from "./Icon.vue";
const props = defineProps({ api: Function, employeeId: String, groupId: String });
const emit = defineEmits(["error", "notice"]);
const MCP_PLACEHOLDER = '{\n  "url": "https://example.com/mcp"\n}';
const MCP_TEMPLATES = {
  remote: '{\n  "url": "https://example.com/mcp",\n  "headers": {}\n}',
  oauth: '{\n  "url": "https://mcp.figma.com/mcp",\n  "oauth": true\n}',
  local: '{\n  "command": "npx",\n  "args": ["-y", "package-name"],\n  "env": {},\n  "startupTimeoutMs": 60000\n}',
};
let mcpSeq = 0;
const blankMcp = (name = "", json = "", savedName = "", oauth = null) => ({ id: ++mcpSeq, name, json, savedName, savedJson: savedName ? json : "", oauth });
const canEdit = ref(false), canEditSkills = ref(false), canEditMcp = ref(false), skills = ref([]), servers = ref([]), mcpItems = ref([blankMcp()]), busy = ref(false), testingAll = ref(false), upload = ref(null), replace = ref(false), detail = ref(null);
const instruction = ref(""), savedInstruction = ref(""), savingInstruction = ref(false);
const instructionDirty = computed(() => instruction.value.trim() !== savedInstruction.value.trim());
const mcpStates = ref({});
const OAUTH_POLL_INTERVAL_MS = 1500;
const OAUTH_POLL_TIMEOUT_MS = 10 * 60 * 1000;
const oauthPending = ref({});
const oauthTimers = new Map(); // name -> { timer, state, deadline, inFlight }
const base = props.groupId
  ? `/groups/${encodeURIComponent(props.groupId)}/employees/${encodeURIComponent(props.employeeId)}`
  : `/employees/${encodeURIComponent(props.employeeId)}`;
let disposed = false;
const confirm = window.confirm.bind(window);
function loadMcp(entries) {
  mcpItems.value = entries.length
    ? entries.map((entry) => blankMcp(entry.name, JSON.stringify(entry.config, null, 2), entry.name, entry.oauth || null))
    : [blankMcp()];
}
async function run(fn) {
  if (busy.value) return;
  busy.value = true;
  try { await fn(); }
  catch (e) { if (!disposed) emit("error", e.message); }
  finally { busy.value = false; }
}
async function refreshSkills(syncPrinciples = false) {
  const value = await props.api(base + "/capabilities");
  if (disposed) return;
  canEdit.value = Boolean(value.canEdit);
  canEditSkills.value = typeof value.canEditSkills === "boolean" ? value.canEditSkills : Boolean(value.canEdit);
  canEditMcp.value = typeof value.canEditMcp === "boolean" ? value.canEditMcp : Boolean(value.canEdit);
  skills.value = value.skills;
  servers.value = value.mcp;
  if (props.groupId && typeof value.instruction === "string" && (syncPrinciples || !instructionDirty.value)) {
    instruction.value = value.instruction;
    savedInstruction.value = value.instruction;
  }
  if (!canEditSkills.value) detail.value = null;
  if (!canEditMcp.value) mcpItems.value = [];
  if (!value.canEdit) { instruction.value = ""; savedInstruction.value = ""; }
  return value;
}
async function saveInstruction() {
  if (!props.groupId || !canEdit.value || savingInstruction.value) return;
  savingInstruction.value = true;
  try {
    const res = await props.api(base + "/principles", "POST", { instruction: instruction.value });
    if (disposed) return;
    const next = typeof res?.instruction === "string" ? res.instruction : instruction.value.trim();
    instruction.value = next;
    savedInstruction.value = next;
    emit("notice", "这位热心市民的工作原则已保存");
  } catch (e) {
    if (!disposed) emit("error", e.message);
  } finally {
    savingInstruction.value = false;
  }
}
function resetInstruction() {
  instruction.value = savedInstruction.value;
}
async function importSkill() {
  const file = upload.value?.files?.[0];
  if (!canEditSkills.value || !file) return;
  await run(async () => {
    if (file.size > 32 * 1024 * 1024) throw Error("技能包不能超过32MiB");
    const content = await new Promise((yes, no) => {
      const reader = new FileReader();
      reader.onload = () => yes(String(reader.result).split(",")[1]);
      reader.onerror = no;
      reader.readAsDataURL(file);
    });
    if (disposed) return;
    await props.api(base + "/skills/upload", "POST", { filename: file.name, content, replace: replace.value });
    if (disposed) return;
    upload.value.value = "";
    detail.value = null;
    await refreshSkills();
    emit("notice", "已为这位热心市民保存技能");
  });
}
async function showSkill(skill) {
  if (!canEditSkills.value) return;
  await run(async () => {
    const value = await props.api(base + "/skills/" + encodeURIComponent(skill.id));
    if (!disposed) detail.value = value;
  });
}
async function removeSkill(skill) {
  if (!canEditSkills.value || !confirm("移除这位热心市民的这项技能？")) return;
  await run(async () => {
    await props.api(base + "/skills/" + encodeURIComponent(skill.id) + "/delete", "POST", {});
    detail.value = null;
    await refreshSkills();
  });
}
async function saveMcp() {
  if (!canEditMcp.value) return;
  await run(async () => {
    const next = buildMcpConfig(mcpItems.value);
    await props.api(base + "/mcp", "POST", { mcp: next });
    const value = await refreshSkills();
    if (!value || disposed) return;
    loadMcp(value.mcp);
    emit("notice", "这位热心市民的 MCP 配置已保存");
  });
}
async function saveMcpAndTest() {
  await saveMcp();
  if (disposed) return;
  const savedNames = new Set(mcpItems.value.map((item) => item.savedName).filter(Boolean));
  const nextStates = {};
  for (const name of savedNames) {
    if (mcpStates.value[name]) nextStates[name] = mcpStates.value[name];
  }
  mcpStates.value = nextStates;
  if (savedNames.size) void testAllMcp({ silent: true });
}
function addMcp(name = "", json = "") {
  if (!canEditMcp.value) return;
  const row = blankMcp(name, json);
  mcpItems.value = [...mcpItems.value, row];
  if (typeof document !== "undefined") void nextTick(() => document.getElementById("mcp-name-" + row.id)?.focus());
}
function removeMcp(id) {
  if (!canEditMcp.value) return;
  const remaining = mcpItems.value.filter((item) => item.id !== id);
  mcpItems.value = remaining.length ? remaining : [blankMcp()];
}
function applyMcpTemplate(item, kind) {
  if (!canEditMcp.value) return;
  item.json = MCP_TEMPLATES[kind] || MCP_PLACEHOLDER;
}
function applyExtractedEntries(target, entries) {
  const index = mcpItems.value.findIndex((row) => row.id === target.id);
  if (index < 0) return;
  const rows = entries.map(([name, config], offset) => {
    const json = JSON.stringify(config, null, 2);
    if (offset === 0) return { ...target, name, json, savedName: target.savedName === name ? target.savedName : "" };
    return blankMcp(name, json);
  });
  mcpItems.value = [...mcpItems.value.slice(0, index), ...rows, ...mcpItems.value.slice(index + 1)];
}
function formatMcpItem(item) {
  const text = item.json.trim();
  if (!text) return;
  try {
    if (!item.name.trim()) {
      const extracted = extractMcpEntries(text);
      if (extracted?.kind === "entries") {
        applyExtractedEntries(item, extracted.entries);
        emit("notice", `已自动识别并填入 ${extracted.entries.length} 项 MCP 配置`);
        return;
      }
    }
    item.json = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    emit("error", `MCP「${item.name.trim() || "未命名"}」的 JSON 格式无效`);
  }
}
function onMcpPaste(item, field, event) {
  const text = event.clipboardData?.getData("text")?.trim();
  if (!text || !text.startsWith("{")) return;
  const extracted = extractMcpEntries(text);
  if (!extracted) return;
  if (field === "name") {
    event.preventDefault();
    if (extracted.kind === "entries") {
      applyExtractedEntries(item, extracted.entries);
      emit("notice", `已自动识别并填入 ${extracted.entries.length} 项 MCP 配置`);
    } else if (!item.json.trim()) {
      item.json = JSON.stringify(extracted.config, null, 2);
      emit("notice", "已将 JSON 填入下方配置框，请补充服务名称");
    } else {
      emit("error", "这里填写 MCP 名称，JSON 配置请粘贴在下方配置框里");
    }
    return;
  }
  const target = event.target;
  const replacingAll = !item.json.trim() || (target && target.selectionStart === 0 && target.selectionEnd === target.value.length);
  if (replacingAll && extracted.kind === "entries") {
    event.preventDefault();
    applyExtractedEntries(item, extracted.entries);
    emit("notice", `已自动识别并填入 ${extracted.entries.length} 项 MCP 配置`);
  }
}
function parsedConfig(item) {
  const text = String(item?.json || "").trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
function isItemDirty(item) {
  if (!item.savedName) return true;
  return item.name.trim() !== item.savedName || item.json !== item.savedJson;
}
function isRemoteItem(item) {
  const cfg = parsedConfig(item);
  return Boolean(cfg && typeof cfg.url === "string" && cfg.url.trim());
}
function isOAuthConfigured(item) {
  const cfg = parsedConfig(item);
  return Boolean(cfg && (cfg.oauth === true || (cfg.oauth && typeof cfg.oauth === "object" && cfg.oauth.enabled !== false)));
}
function hasSavedMcp() {
  return mcpItems.value.some((item) => Boolean(item.savedName));
}
function itemState(item) {
  if (!item.savedName || isItemDirty(item)) return null;
  return mcpStates.value[item.savedName] || null;
}
function itemOAuthPending(item) {
  if (!item.savedName || isItemDirty(item)) return null;
  return oauthPending.value[item.savedName] || null;
}
function itemBadge(item) {
  if (!item.savedName && !item.name.trim() && !item.json.trim()) return null;
  if (isItemDirty(item)) return { tone: "muted", label: "未保存" };
  if (itemOAuthPending(item)) return { tone: "info", label: "等待 OAuth 授权…" };
  const state = itemState(item);
  if (state?.status === "testing") return { tone: "info", label: "检测中…" };
  if (state?.status === "connected") {
    const suffix = typeof state.toolCount === "number" ? ` · ${state.toolCount} 个工具` : "";
    return { tone: "ok", label: `已连接${suffix}` };
  }
  if (state?.status === "auth_required") return { tone: "warn", label: "需 OAuth 授权" };
  if (state?.status === "disabled") return { tone: "muted", label: "已禁用" };
  if (state?.status === "failed") return { tone: "danger", label: "连接失败" };
  if (item.oauth?.authorized) return { tone: "ok", label: "已授权" };
  if (isOAuthConfigured(item)) return { tone: "warn", label: "需 OAuth 授权" };
  return { tone: "muted", label: "未检测" };
}
function itemDetailText(item) {
  const pending = itemOAuthPending(item);
  if (pending?.starting) return "正在初始化 OAuth 授权…";
  if (pending?.returned) return "已收到授权结果；若两个窗口属于不同浏览器，请输入授权页显示的确认码。";
  if (pending) return "已打开授权窗口，请在新窗口中完成登录授权…";
  const state = itemState(item);
  if (!state || state.status === "testing") return "";
  if (state.status === "connected") {
    const toolsText = state.tools?.length ? `：${state.tools.join("、")}${state.toolCount > state.tools.length ? "…" : ""}` : "";
    return `连接成功（${state.elapsedMs}ms），共 ${state.toolCount ?? 0} 个工具${toolsText}`;
  }
  return state.message || "";
}
function showOAuthControls(item) {
  if (!item.savedName || isItemDirty(item) || !isRemoteItem(item)) return false;
  return Boolean(item.oauth?.authorized || isOAuthConfigured(item) || itemState(item)?.status === "auth_required" || itemOAuthPending(item));
}
async function testSingleMcp(name, { silent = false } = {}) {
  if (!canEditMcp.value || !name) return;
  mcpStates.value = { ...mcpStates.value, [name]: { status: "testing", message: "正在检测连接…" } };
  try {
    const res = await props.api(base + "/mcp/test", "POST", { name });
    if (disposed) return;
    const result = res?.results?.[name];
    if (result) {
      mcpStates.value = { ...mcpStates.value, [name]: result };
    }
  } catch (e) {
    if (disposed) return;
    mcpStates.value = { ...mcpStates.value, [name]: { status: "failed", message: e.message || "检测失败" } };
    if (!silent) emit("error", e.message);
  }
}
async function testAllMcp({ silent = false } = {}) {
  if (!canEditMcp.value || testingAll.value) return;
  const names = mcpItems.value.filter((item) => item.savedName && !isItemDirty(item)).map((item) => item.savedName);
  if (!names.length) return;
  testingAll.value = true;
  const next = { ...mcpStates.value };
  for (const name of names) next[name] = { status: "testing", message: "正在检测连接…" };
  mcpStates.value = next;
  try {
    const res = await props.api(base + "/mcp/test", "POST", {});
    if (disposed) return;
    mcpStates.value = { ...mcpStates.value, ...(res?.results || {}) };
  } catch (e) {
    if (disposed) return;
    const failed = { ...mcpStates.value };
    for (const name of names) {
      if (failed[name]?.status === "testing") failed[name] = { status: "failed", message: e.message || "检测失败" };
    }
    mcpStates.value = failed;
    if (!silent) emit("error", e.message);
  } finally {
    testingAll.value = false;
  }
}
function stopOAuthPoll(name) {
  const entry = oauthTimers.get(name);
  if (entry) {
    entry.channel?.close();
    clearTimeout(entry.timer);
    oauthTimers.delete(name);
  }
  if (oauthPending.value[name]) {
    const next = { ...oauthPending.value };
    delete next[name];
    oauthPending.value = next;
  }
}
async function syncOAuthEntry(name) {
  const value = await refreshSkills();
  if (!value || disposed) return;
  const fresh = value.mcp.find((entry) => entry.name === name);
  if (!fresh) return;
  mcpItems.value = mcpItems.value.map((row) => row.savedName === name ? { ...row, oauth: fresh.oauth || null } : row);
}
async function pollOAuthOnce(name, state) {
  try {
    const res = await props.api(base + "/mcp/oauth/status/" + encodeURIComponent(state));
    if (disposed || oauthTimers.get(name)?.state !== state || oauthPending.value[name]?.state !== state) return "stopped";
    if (res.status === "completed") {
      stopOAuthPoll(name);
      await syncOAuthEntry(name);
      emit("notice", `MCP「${name}」已完成 OAuth 授权`);
      void testSingleMcp(name, { silent: true });
      return "done";
    } else if (res.status === "awaiting_confirmation" && oauthPending.value[name]?.state === state) {
      oauthPending.value[name].returned = true;
    } else if (res.status === "failed" || res.status === "expired") {
      stopOAuthPoll(name);
      const reason = res.error || (res.status === "expired" ? "授权链接已过期，请重新发起" : "OAuth 授权失败");
      mcpStates.value = { ...mcpStates.value, [name]: { status: "failed", message: reason } };
      emit("error", `MCP「${name}」OAuth 授权未完成：${reason}`);
      return "done";
    }
    return "pending";
  } catch {
    /* 轮询短暂网络抖动忽略，下一次继续 */
    return "pending";
  }
}
function scheduleOAuthPoll(name, delay = OAUTH_POLL_INTERVAL_MS) {
  const entry = oauthTimers.get(name);
  if (!entry || disposed) return;
  clearTimeout(entry.timer);
  entry.timer = 0;
  if (Date.now() >= entry.deadline) {
    stopOAuthPoll(name);
    const reason = "OAuth 授权等待已超过 10 分钟，请重新发起";
    mcpStates.value = { ...mcpStates.value, [name]: { status: "failed", message: reason } };
    emit("error", `MCP「${name}」${reason}`);
    return;
  }
  if (typeof document !== "undefined" && document.hidden) return;
  entry.timer = setTimeout(() => {
    entry.timer = 0;
    void runOAuthPoll(name);
  }, delay);
}
async function runOAuthPoll(name) {
  const entry = oauthTimers.get(name);
  if (!entry || disposed || entry.inFlight) return;
  if (Date.now() >= entry.deadline) {
    scheduleOAuthPoll(name, 0);
    return;
  }
  entry.inFlight = true;
  try {
    const outcome = await pollOAuthOnce(name, entry.state);
    if (outcome === "pending" && !disposed && oauthTimers.get(name) === entry) {
      scheduleOAuthPoll(name, OAUTH_POLL_INTERVAL_MS);
    }
  } finally {
    entry.inFlight = false;
  }
}
async function finishOAuth(name, proof) {
  const entry = oauthTimers.get(name);
  const pending = oauthPending.value[name];
  if (!entry || !pending || entry.finishing) return;
  proof = String(proof || "").trim().toUpperCase();
  if (!/^[A-F0-9]{12}$/.test(proof)) return;
  entry.finishing = true;
  try {
    await props.api(base + "/mcp/oauth/finish", "POST", { name, state: entry.state, proof });
    if (oauthTimers.get(name) !== entry) return;
    entry.channel?.postMessage({ completed: true });
    if (!disposed) await pollOAuthOnce(name, entry.state);
  } catch {
    if (oauthPending.value[name] === pending && !disposed) emit("error", "授权未确认，请检查确认码或重新发起授权");
  } finally { entry.finishing = false; }
}
async function startOAuth(item, force = false) {
  const name = item.savedName;
  if (!canEditMcp.value || !name || isItemDirty(item)) return;
  if (oauthPending.value[name]) return;
  oauthPending.value[name] = { starting: true };
  mcpStates.value = { ...mcpStates.value, [name]: { status: "testing", message: "正在初始化 OAuth 授权…" } };
  try {
    const res = await props.api(base + "/mcp/oauth/start", "POST", { name, force });
    if (disposed) return;
    if (res.status === "authorized") {
      stopOAuthPoll(name);
      await syncOAuthEntry(name);
      emit("notice", `MCP「${name}」已通过认证`);
      void testSingleMcp(name, { silent: true });
      return;
    }
    if (res.status === "redirect" && res.authorizationUrl && res.state) {
      oauthPending.value = { ...oauthPending.value, [name]: { state: res.state, authorizationUrl: res.authorizationUrl } };
      oauthTimers.set(name, {
        timer: 0,
        state: res.state,
        deadline: Date.now() + OAUTH_POLL_TIMEOUT_MS,
        inFlight: false,
      });
      // Do not depend on window.opener or on Vega cookies in the OAuth browser.
      const entry = oauthTimers.get(name);
      try {
        entry.channel = new BroadcastChannel("vega-mcp-oauth:" + entry.state);
        entry.channel.onmessage = ({ data }) => { if (data?.proof) void finishOAuth(name, data.proof); };
      } catch { /* isolated WebView or unsupported browser: manual proof below */ }
      window.open(res.authorizationUrl, "_blank", "noopener,noreferrer");
      scheduleOAuthPoll(name, OAUTH_POLL_INTERVAL_MS);
    }
  } catch (e) {
    if (disposed) return;
    stopOAuthPoll(name);
    mcpStates.value = { ...mcpStates.value, [name]: { status: "failed", message: e.message || "无法发起 OAuth 授权" } };
    emit("error", e.message);
  }
}
async function revokeOAuth(item) {
  const name = item.savedName;
  if (!canEditMcp.value || !name || !confirm(`清除 MCP「${name}」已保存的 OAuth 授权令牌？`)) return;
  stopOAuthPoll(name);
  await run(async () => {
    await props.api(base + "/mcp/oauth/revoke", "POST", { name });
    if (disposed) return;
    await syncOAuthEntry(name);
    const next = { ...mcpStates.value };
    delete next[name];
    mcpStates.value = next;
    emit("notice", `已清除 MCP「${name}」的 OAuth 授权`);
  });
}
function resumePendingOAuth() {
  if (disposed || (typeof document !== "undefined" && document.hidden)) return;
  for (const [name, entry] of [...oauthTimers.entries()]) {
    clearTimeout(entry.timer);
    entry.timer = 0;
    void runOAuthPoll(name);
  }
}
function onWindowFocus() {
  resumePendingOAuth();
}
function onVisibilityChange() {
  if (!document.hidden) resumePendingOAuth();
  else {
    for (const entry of oauthTimers.values()) {
      clearTimeout(entry.timer);
      entry.timer = 0;
    }
  }
}
function onWindowKeydown(event) {
  if (event.key === "Escape" && detail.value && !event.defaultPrevented) {
    event.preventDefault();
    detail.value = null;
  }
}
onMounted(() => {
  window.addEventListener("focus", onWindowFocus);
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("keydown", onWindowKeydown);
  void run(async () => {
    const value = await refreshSkills(true);
    if (value && (typeof value.canEditMcp === "boolean" ? value.canEditMcp : value.canEdit)) loadMcp(value.mcp);
  });
});
onBeforeUnmount(() => {
  disposed = true;
  window.removeEventListener("focus", onWindowFocus);
  document.removeEventListener("visibilitychange", onVisibilityChange);
  window.removeEventListener("keydown", onWindowKeydown);
  for (const entry of oauthTimers.values()) { clearTimeout(entry.timer); entry.channel?.close(); }
  oauthTimers.clear();
});
</script>
<template>
  <div class="page-scroll capabilities">
    <section v-if="groupId && canEdit" class="card principles-card">
      <div class="card-head row">
        <div>
          <h3>工作原则 <span v-if="instructionDirty" class="dirty-badge">未保存</span></h3>
          <p class="hint">专属工作原则仅适用于这位热心市民，会补充在其归属用户的公共工作原则之后。保存后，续做、重新派发、新任务及群旁白分工均使用最新原则。</p>
        </div>
        <div class="card-head-actions">
          <button v-if="instructionDirty" type="button" class="sm ghost" :disabled="savingInstruction" @click="resetInstruction">还原</button>
          <button type="button" class="primary sm" :disabled="busy || savingInstruction || !instructionDirty" @click="saveInstruction">{{ savingInstruction ? "保存中…" : "保存原则" }}</button>
        </div>
      </div>
      <textarea
        v-model="instruction"
        rows="7"
        maxlength="8000"
        aria-label="热心市民私有工作原则"
        :disabled="busy || savingInstruction"
        placeholder="例如：负责项目开发，先检查现有实现，完成后验证并汇报结果。"
      ></textarea>
      <div class="principles-foot"><span class="hint">{{ instruction.length }} / 8000</span></div>
    </section>
    <section class="card">
      <div class="card-head"><h3>技能</h3><p v-if="canEditSkills" class="hint">上传 ZIP 技能包；勾选覆盖可更新这位热心市民的同名技能。</p></div>
      <div v-if="canEditSkills" class="upload-row">
        <input ref="upload" type="file" accept=".zip" aria-label="选择技能ZIP文件" :disabled="busy" />
        <label class="check"><input v-model="replace" type="checkbox" />覆盖同名技能</label>
        <button class="primary sm" :disabled="busy" @click="importSkill"><Icon name="plus" :size="14" />上传技能</button>
      </div>
      <p v-if="!skills.length" class="empty-state">尚未配置技能</p>
      <ul v-else class="item-list">
        <li v-for="skill in skills" :key="skill.name"><span class="item-text"><strong>{{ skill.name }}</strong><small v-if="canEditSkills">{{ skill.description }}</small></span><template v-if="canEditSkills"><button type="button" class="sm" :disabled="busy" @click="showSkill(skill)">详情</button><button type="button" class="sm danger-text" :disabled="busy" @click="removeSkill(skill)">移除</button></template></li>
      </ul>
      <section v-if="canEditSkills && detail" class="skill-detail"><div class="card-head row"><h4>{{ detail.name }}</h4><button type="button" class="icon sm" aria-label="关闭技能详情" @click="detail = null"><Icon name="close" :size="14" /></button></div><p class="hint">文件：{{ detail.files.join('、') }}</p><pre>{{ detail.content }}</pre></section>
    </section>
    <section class="card">
      <div class="card-head row">
        <div><h3>MCP 客户端</h3><p class="hint">这位热心市民可以调用的外部 MCP 服务。要让外部客户端与热心市民或群聊对话，请使用设置里的「对外 MCP」。</p></div>
        <div v-if="canEditMcp" class="card-head-actions">
          <button v-if="hasSavedMcp()" type="button" class="sm" :disabled="busy || testingAll" @click="testAllMcp()"><Icon name="refresh" :size="14" />{{ testingAll ? "检测中…" : "检测全部" }}</button>
          <button class="primary sm" :disabled="busy" @click="saveMcpAndTest">保存 MCP</button>
        </div>
      </div>
      <template v-if="canEditMcp">
        <p class="hint">保存后会自动检测连通性，热心市民的新任务会读取最新配置。远程服务使用 url / headers（支持 OAuth 2.1，可配置 "oauth": true 或检测返回 401 后一键授权），服务端进程使用 command / args / env，也支持直接粘贴包含 mcpServers 的完整 JSON。保留 __stored_secret__ 可保留已有密钥。</p>
        <div class="mcp-list">
          <div v-for="(item, index) in mcpItems" :key="item.id" class="mcp-item">
            <div class="mcp-item-head">
              <input :id="'mcp-name-' + item.id" v-model="item.name" class="mcp-name" placeholder="服务名称，如 github" :aria-label="'第 ' + (index + 1) + ' 项 MCP 名称'" :disabled="busy" @paste="onMcpPaste(item, 'name', $event)" />
              <span v-if="itemBadge(item)" class="mcp-status-pill" :class="'tone-' + itemBadge(item).tone">
                <span class="mcp-status-dot"></span>
                {{ itemBadge(item).label }}
              </span>
              <div class="mcp-item-actions">
                <template v-if="!item.json.trim()">
                  <button type="button" class="sm ghost" :disabled="busy" @click="applyMcpTemplate(item, 'remote')">远程模板</button>
                  <button type="button" class="sm ghost" :disabled="busy" @click="applyMcpTemplate(item, 'oauth')">OAuth 模板</button>
                  <button type="button" class="sm ghost" :disabled="busy" @click="applyMcpTemplate(item, 'local')">进程模板</button>
                </template>
                <template v-else>
                  <button v-if="item.savedName" type="button" class="sm" :disabled="busy || isItemDirty(item) || itemState(item)?.status === 'testing'" :title="isItemDirty(item) ? '请先保存修改后再测试连接' : '测试连接'" @click="testSingleMcp(item.savedName)">测试连接</button>
                  <button v-if="showOAuthControls(item)" type="button" class="sm" :disabled="busy || Boolean(itemOAuthPending(item))" @click="startOAuth(item, Boolean(item.oauth?.authorized))"><Icon name="key" :size="13" />{{ item.oauth?.authorized ? "重新授权" : "OAuth 授权" }}</button>
                  <button v-if="item.savedName && !isItemDirty(item) && item.oauth?.authorized" type="button" class="sm ghost danger-text" :disabled="busy" @click="revokeOAuth(item)">清除授权</button>
                  <button type="button" class="sm ghost" :disabled="busy" @click="formatMcpItem(item)">格式化</button>
                </template>
                <button type="button" class="icon sm" :disabled="busy || (mcpItems.length === 1 && !item.name.trim() && !item.json.trim())" :aria-label="'移除 ' + (item.name.trim() || '第 ' + (index + 1) + ' 项 MCP')" @click="removeMcp(item.id)"><Icon name="trash" :size="15" /></button>
              </div>
            </div>
            <textarea v-model="item.json" rows="7" spellcheck="false" :placeholder="MCP_PLACEHOLDER" :aria-label="(item.name.trim() || '第 ' + (index + 1) + ' 项 MCP') + ' JSON配置'" :disabled="busy" @paste="onMcpPaste(item, 'json', $event)"></textarea>
            <div v-if="itemDetailText(item)" class="mcp-status-detail" :class="'tone-' + (itemBadge(item)?.tone || 'muted')">
              <span>{{ itemDetailText(item) }}</span>
              <form v-if="itemOAuthPending(item)?.returned" @submit.prevent="finishOAuth(item.savedName, $event.currentTarget.elements.proof.value)">
                <input name="proof" aria-label="OAuth 确认码" placeholder="12 位确认码" maxlength="12" pattern="[0-9A-Fa-f]{12}" required autocomplete="off" autocapitalize="characters" />
                <button type="submit" class="sm">确认连接</button>
              </form>
              <a v-else-if="itemOAuthPending(item)?.authorizationUrl" :href="itemOAuthPending(item).authorizationUrl" target="_blank" rel="noopener noreferrer" class="mcp-oauth-link">打开授权页 <Icon name="external" :size="12" /></a>
            </div>
          </div>
        </div>
        <div class="mcp-footer">
          <button type="button" class="sm" :disabled="busy" @click="addMcp()"><Icon name="plus" :size="14" />添加一项</button>
          <button v-if="mcpItems.length > 1" class="primary sm" :disabled="busy" @click="saveMcpAndTest">保存 MCP</button>
        </div>
      </template>
      <template v-else><p v-if="!servers.length" class="empty-state">尚未配置 MCP</p><ul v-else class="item-list"><li v-for="server in servers" :key="server.name">{{ server.name }}</li></ul></template>
    </section>
  </div>
</template>
<style scoped>
.capabilities { display: grid; align-content: start; gap: 16px; }
.capabilities > * { width: 100%; max-width: 1000px; }
.principles-card textarea { width: 100%; min-width: 0; }
.principles-foot { display: flex; justify-content: flex-end; margin-top: 6px; }
.dirty-badge { display: inline-flex; align-items: center; margin-left: 6px; padding: 1px 6px; border-radius: 999px; background: var(--warn-soft); color: var(--warn); font-size: 11px; font-weight: 500; vertical-align: middle; }
.card-head { display: grid; gap: 4px; margin-bottom: 12px; }
.card-head.row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.card-head.row > button, .card-head-actions { flex: none; display: flex; align-items: center; gap: 8px; }
.upload-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin: 12px 0; }
.upload-row input[type="file"] { flex: 1; min-width: 160px; }
.item-list { list-style: none; margin: 0; padding: 0; }
.item-list li { display: flex; align-items: center; gap: 8px; padding: 10px 0; border-top: 1px solid var(--border); }
.item-text { display: grid; gap: 2px; flex: 1; min-width: 0; overflow-wrap: anywhere; }
.item-text small { color: var(--muted); }
.skill-detail { margin-top: 12px; }
.skill-detail pre { max-height: 420px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font: 12px/1.6 var(--mono); }
.mcp-list { display: grid; gap: 12px; margin-top: 12px; }
.mcp-item { display: grid; gap: 8px; padding: 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); }
.mcp-item-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mcp-name { flex: 1; min-width: 160px; font-weight: 500; }
.mcp-item-actions { display: flex; align-items: center; gap: 4px; margin-left: auto; flex-wrap: wrap; }
.mcp-item textarea { width: 100%; min-width: 0; font-family: var(--mono); }
.mcp-footer { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 12px; }
.mcp-status-pill {
  display: inline-flex; align-items: center; gap: 6px;
  padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 500; line-height: 1.5; white-space: nowrap;
  border: 1px solid transparent;
}
.mcp-status-dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex: none; }
.mcp-status-pill.tone-ok { color: var(--ok); background: var(--ok-soft); border-color: color-mix(in srgb, var(--ok) 25%, transparent); }
.mcp-status-pill.tone-warn { color: var(--warn); background: var(--warn-soft); border-color: var(--warn-border); }
.mcp-status-pill.tone-danger { color: var(--danger); background: var(--danger-soft); border-color: var(--danger-border); }
.mcp-status-pill.tone-info { color: var(--info); background: var(--info-soft); border-color: color-mix(in srgb, var(--info) 25%, transparent); }
.mcp-status-pill.tone-muted { color: var(--muted); background: var(--surface-3); border-color: var(--border); }
.mcp-status-detail {
  display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  padding: 6px 10px; border-radius: var(--r-sm); font-size: 12px; line-height: 1.5;
  overflow-wrap: anywhere;
}
.mcp-status-detail.tone-ok { color: var(--ok); background: var(--ok-soft); }
.mcp-status-detail.tone-warn { color: var(--warn); background: var(--warn-soft); }
.mcp-status-detail.tone-danger { color: var(--danger); background: var(--danger-soft); }
.mcp-status-detail.tone-info { color: var(--info); background: var(--info-soft); }
.mcp-status-detail.tone-muted { color: var(--text-2); background: var(--surface-3); }
.mcp-oauth-link { display: inline-flex; align-items: center; gap: 4px; font-weight: 500; white-space: nowrap; }
</style>
