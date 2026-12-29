<script setup vapor>
import Icon from "./Icon.vue";
import { computed, onMounted, onBeforeUnmount, ref, watch } from "vue";
import { catalogContextModels, modelContext, parseContextTokens, serializeContextRules, validateContextRules } from "../../shared/context-rules";
import {
  REASONING_EFFORT_PRESETS,
  effortLabel,
  forgetEffortCapability,
  mergeCatalogModels,
  listEffectiveVariantKeys,
  normalizeEffortToken,
  normalizeReasoningEfforts,
  orderReasoningEfforts,
  resolveEffectiveModelVariants,
} from "../../shared/reasoning-efforts";
import { applyObservedLimits, directoryLimitSource } from "../../shared/directory-limits";
import { modelOutput } from "../../shared/output-limit";
import { editModelName, syncCatalogName, useCatalogName } from "../../shared/model-names";
import { isPersonalBlockedPreset, resolveEffectiveProtocol } from "../../shared/user-config";
const confirm = window.confirm.bind(window);
const props = defineProps({ api: Function, config: Object, userId: String, personal: Boolean });
const emit = defineEmits(["saved", "error", "notice"]);
const presets = ref([]),
  selected = ref(""),
  creating = ref(false),
  id = ref(""),
  name = ref(""),
  preset = ref("openai-compatible"),
  apiType = ref("openai-completions"),
  lastApiType = ref("openai-completions"),
  baseURL = ref(""),
  apiKey = ref(""),
  autoRoute = ref(false),
  modelMap = ref({}),
  draft = ref({}),
  busy = ref(false),
  query = ref(""),
  modelID = ref(""),
  editingModel = ref(""),
  customEffortDraft = ref({}),
  site = ref("global"),
  login = ref(null),
  loginError = ref(""),
  headers = ref("{}"),
  options = ref("{}"),
  contextRules = ref([]);
let pollTimer,
  disposed = false,
  polling = false;
const copy = (value) => JSON.parse(JSON.stringify(value));
const protocols = [
  ["auto", "自适应"],
  ["manual", "手动"],
  ["openai-completions", "OpenAI Chat"],
  ["openai-responses", "OpenAI Responses"],
  ["anthropic-messages", "Anthropic"],
];
const modelProtocols = [
  ["openai-completions", "OpenAI Chat"],
  ["openai-responses", "OpenAI Responses"],
  ["anthropic-messages", "Anthropic (v1/messages)"],
];
const localSources = {
  "local-codex": "codex",
  "local-claude-code": "claude-code",
  codebuddy: "codebuddy",
  workbuddy: "workbuddy",
};
const availablePresets = computed(() =>
    props.personal
      ? presets.value.filter((p) => !isPersonalBlockedPreset(p.id))
      : presets.value,
  ),
  buddy = computed(() => !props.personal && preset.value === "codebuddy"),
  source = computed(() =>
    props.personal
      ? undefined
      : buddy.value
        ? site.value === "workbuddy"
          ? "workbuddy"
          : "codebuddy"
        : localSources[preset.value],
  ),
  webLogin = computed(() =>
    !props.personal && ["codebuddy", "workbuddy"].includes(source.value),
  ),
  discoverEndpoint = computed(() =>
    props.personal ? "/me/providers/discover" : "/providers/discover",
  ),
  providers = computed(() => Object.entries(props.config?.provider || {})),
  visibleModels = computed(() =>
    Object.entries(modelMap.value).filter(([key, m]) =>
      (key + " " + (m.name || ""))
        .toLowerCase()
        .includes(query.value.toLowerCase()),
    ),
  );
function savePending(attempt = login.value) {
  if (props.personal) return;
  // Only the short-lived attempt is cached; codes, PKCE verifier and tokens stay off the browser.
  try {
    const key = "vega:provider-login:" + props.userId;
    if (attempt) sessionStorage.setItem(key, JSON.stringify(attempt));
    else sessionStorage.removeItem(key);
  } catch {}
}
function restorePending() {
  if (props.personal) return;
  try {
    const attempt = JSON.parse(
      sessionStorage.getItem("vega:provider-login:" + props.userId) || "null",
    );
    if (!attempt) return;
    const url = new URL(attempt.url),
      family = {
        codebuddy: ["codebuddy.cn", "codebuddy.ai"],
        workbuddy: ["workbuddy.cn"],
      }[attempt.source];
    if (
      !family ||
      typeof attempt.state !== "string" ||
      !/^[\w.-]{1,80}$/.test(attempt.id) ||
      !(
        attempt.expires > Date.now() && attempt.expires <= Date.now() + 600000
      ) ||
      url.protocol !== "https:" ||
      !family.some(
        (domain) =>
          url.hostname === domain || url.hostname.endsWith("." + domain),
      )
    )
      return savePending(null);
    edit(
      props.config.provider?.[attempt.id] ? attempt.id : "",
      props.config.provider?.[attempt.id] || {
        preset: attempt.source,
        name: attempt.name,
      },
    );
    id.value = attempt.id;
    site.value = attempt.source === "workbuddy" ? "workbuddy" : attempt.site || "global";
    login.value = attempt;
    void poll();
  } catch {
    savePending(null);
  }
}
function resumeLogin() {
  if (!document.hidden && login.value && !busy.value) {
    stopPolling();
    void poll();
  }
}
function stopPolling() {
  clearTimeout(pollTimer);
}
// This signature stays in component memory. Never serialize or log connection credentials.
let observedFormKey = "", savedFormKey = "", editEpoch = 0;
function directoryFormKey() {
  return JSON.stringify([props.personal, props.userId, selected.value, id.value, preset.value,site.value,apiType.value,baseURL.value,apiKey.value,autoRoute.value,headers.value,options.value]);
}
// A→B→A and an edited-then-restored endpoint are still distinct edit epochs.
watch(directoryFormKey, () => { editEpoch++; }, { flush: "sync" });
function edit(key, raw) {
  editEpoch++;
  const rules = validateContextRules(raw?.contextRules);
  stopPolling();
  login.value = null;
  loginError.value = "";
  creating.value = !key;
  selected.value = key;
  id.value = key || "provider-" + (providers.value.length + 1);
  draft.value = copy(raw || {});
  name.value = raw?.name || key || "";
  const rawPreset = raw?.preset === "workbuddy" ? "codebuddy" : raw?.preset || "openai-compatible";
  preset.value = props.personal && isPersonalBlockedPreset(rawPreset) ? "openai-compatible" : rawPreset;
  site.value = !props.personal && (raw?.preset === "workbuddy" || raw?.options?.codebuddySource === "workbuddy") ? "workbuddy" : "global";
  apiType.value = raw?.api || "openai-completions";
  lastApiType.value = apiType.value;
  baseURL.value =
    raw?.options?.baseURL ||
    raw?.baseURL ||
    availablePresets.value.find((p) => p.id === preset.value)?.baseURL ||
    "";
  apiKey.value = raw?.options?.apiKey || raw?.apiKey || "";
  autoRoute.value = preset.value === "opendesign" && raw?.options?.autoRoute === true;
  modelMap.value = flatten(raw?.models || {});
  contextRules.value = rules.map((rule) => ({ keyword: rule.keyword, context: String(rule.context) }));
  headers.value = JSON.stringify(
    raw?.options?.headers || raw?.headers || {},
    null,
    2,
  );
  const o = { ...raw?.options };
  delete o.baseURL;
  delete o.apiKey;
  delete o.autoRoute;
  delete o.headers;
  if (buddy.value) delete o.codebuddySource;
  options.value = JSON.stringify(o, null, 2);
  query.value = "";
  editingModel.value = "";
  customEffortDraft.value = {};
  observedFormKey = directoryFormKey();
  savedFormKey = key ? observedFormKey : "";
}
function flatten(models, prefix = "") {
  const out = {};
  const mergeRow = (prev, next) => {
    if (!prev) return copy(next);
    const merged = { ...prev, ...copy(next) };
    if (prev.limit || next?.limit) merged.limit = { ...(prev.limit || {}), ...(copy(next?.limit) || {}) };
    if (prev.options || next?.options) merged.options = { ...(prev.options || {}), ...(copy(next?.options) || {}) };
    if (prev.variants || next?.variants) merged.variants = { ...(prev.variants || {}), ...(copy(next?.variants) || {}) };
    return merged;
  };
  for (const [key, v] of Object.entries(models || {})) {
    if (
      !Object.keys(v || {}).length ||
      [
        "name",
        "api",
        "options",
        "limit",
        "variants",
        "effortCapability",
        "reasoningEfforts",
        "reasoningEffortOverride",
        "modalities",
        "reasoning",
        "supportsImages",
        "supportsVideo",
        "contextWindow",
        "contextSource",
        "maxOutputTokens",
        "outputSource",
        "directoryLimits",
        "channelLimits",
        "providerContextCap",
        "providerOutputCap",
        "nameSource",
        "catalogName",
        "cost",
        "localModel",
      ].some((k) => k in v)
    )
      out[prefix + key] = mergeRow(out[prefix + key], v);
    else {
      for (const [ck, cv] of Object.entries(flatten(v, prefix + key + "/"))) {
        out[ck] = mergeRow(out[ck], cv);
      }
    }
  }
  return out;
}
function choosePreset() {
  site.value = "global";
  autoRoute.value = false;
  const p = availablePresets.value.find((p) => p.id === preset.value);
  baseURL.value = p?.baseURL || "";
  apiType.value = /minimax|kimi-code/.test(preset.value)
    ? "anthropic-messages"
    : "openai-completions";
  lastApiType.value = apiType.value;
  if (creating.value) {
    id.value =
      preset.value === "openai-compatible"
        ? "provider-" + (providers.value.length + 1)
        : preset.value;
    name.value = p?.name || "";
  }
  modelMap.value = {};
}
function onProtocolChange() {
  const prev = lastApiType.value;
  const next = apiType.value;
  if (prev !== next) {
    const updated = {};
    for (const [k, v] of Object.entries(modelMap.value || {})) {
      const item = { ...v };
      if (next === "manual") {
        if (!item.api || item.api === "auto" || item.api === "manual") {
          item.api = resolveEffectiveProtocol(prev, item.localModel || k, item.name);
        }
      } else if (
        item.api === prev ||
        item.api === "auto" ||
        item.api === "manual" ||
        (next === "auto" && item.api === resolveEffectiveProtocol("auto", item.localModel || k, item.name)) ||
        (next !== "auto" && item.api === next)
      ) {
        delete item.api;
      }
      updated[k] = item;
    }
    modelMap.value = updated;
    lastApiType.value = next;
  }
}
function protocolShortLabel(proto) {
  if (proto === "anthropic-messages") return "v1/messages";
  if (proto === "openai-responses") return "Responses";
  return "OpenAI Chat";
}
function inheritedProtocolLabel(key, m) {
  return protocolShortLabel(resolveEffectiveProtocol(apiType.value, m?.localModel || key, m?.name));
}
function modelApiValue(key, m) {
  if (m?.api && ["openai-completions", "openai-responses", "anthropic-messages"].includes(m.api)) {
    return m.api;
  }
  return apiType.value === "manual" ? "openai-completions" : "";
}
function setModelApi(key, value) {
  const m = modelMap.value[key];
  if (!m) return;
  if (!value && apiType.value !== "manual") delete m.api;
  else m.api = value || "openai-completions";
}
function modelProtocolBadge(key, m) {
  const effective = resolveEffectiveProtocol(m?.api || apiType.value, m?.localModel || key, m?.name);
  if (apiType.value !== "auto" && apiType.value !== "manual" && (!m?.api || effective === apiType.value)) return "";
  if (effective === "anthropic-messages") return "v1/messages";
  if (effective === "openai-responses") return "Responses";
  return "OpenAI";
}
function provider() {
  const row = {
    ...draft.value,
    name: name.value.trim() || id.value,
    preset: preset.value,
    models: copy(modelMap.value),
    options: {
      ...JSON.parse(options.value || "{}"),
      headers: JSON.parse(headers.value || "{}"),
    },
  };
  const rules = serializeContextRules(contextRules.value);
  if (rules.length) row.contextRules = rules;
  else delete row.contextRules;
  if (!source.value) {
    const prevApi = draft.value.api || "openai-completions";
    if (apiType.value === "manual") {
      for (const m of Object.values(row.models || {})) {
        if (m && typeof m === "object" && (!m.api || m.api === "auto" || m.api === "manual")) {
          m.api = "openai-completions";
        }
      }
    } else if (apiType.value !== prevApi) {
      for (const m of Object.values(row.models || {})) {
        if (
          m &&
          typeof m === "object" &&
          (m.api === prevApi || m.api === "auto" || m.api === "manual" || (apiType.value === "auto" && m.api === "openai-completions"))
        ) {
          delete m.api;
        }
      }
    }
    row.api = apiType.value;
    row.options.baseURL = baseURL.value.trim();
    // Keep masked keys at their saved path so mergeSecrets can restore them.
    if (draft.value.apiKey && !draft.value.options?.apiKey) {
      row.apiKey = apiKey.value;
      delete row.options.apiKey;
    } else {
      row.options.apiKey = apiKey.value;
      delete row.apiKey;
    }
    delete row.baseURL;
    delete row.headers;
    delete row.options.autoRoute;
    if (
      row.preset === "opendesign" &&
      (autoRoute.value || Object.hasOwn(draft.value?.options || {}, "autoRoute"))
    ) {
      row.options.autoRoute = autoRoute.value;
    }
  } else {
    delete row.api;
    delete row.options.baseURL;
    delete row.options.apiKey;
    delete row.options.autoRoute;
    delete row.options.headers;
  }
  if (buddy.value) row.options.codebuddySource = source.value;
  if (!row.trustReportedCost) delete row.trustReportedCost;
  for (const m of Object.values(row.models || {})) {
    if (!m || typeof m !== "object") continue;
    delete m.outputBudget;
    // Do not carry observations from one connection to another. A normal settings
    // save on this connection keeps the last actual ceiling visible after reopening.
    if (observedFormKey !== directoryFormKey()) {
      forgetEffortCapability(m);
      delete m.providerOutputCap; delete m.providerContextCap; delete m.channelLimits;
      if (m.directoryLimits) {
        delete m.directoryLimits;
        for (const field of ["context","output"]) if (m[field+"Source"] === "catalog" && m.limit) delete m.limit[field];
      }
    }
    if (!m.reasoningEffortOverride) delete m.reasoningEffortOverride;
    if (Array.isArray(m.reasoningEfforts)) {
      if (!m.reasoningEfforts.length && !m.reasoningEffortOverride) delete m.reasoningEfforts;
    } else if ("reasoningEfforts" in m) {
      delete m.reasoningEfforts;
    }
  }
  return row;
}
async function run(fn) {
  if (busy.value) return;
  busy.value = true;
  try {
    await fn();
  } catch (e) {
    emit("error", e.message);
  } finally {
    busy.value = false;
  }
}
async function discover() {
  await run(async () => {
    if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(id.value)) throw Error("请填写服务商ID");
    const requestedConnection = directoryFormKey(), requestedEpoch = editEpoch;
    const requestedId = id.value;
    const submitted = provider();
    const result = await props.api(discoverEndpoint.value, "POST", {
      id: requestedId,
      provider: submitted,
    });
    if (disposed) return;
    if (requestedEpoch !== editEpoch || requestedConnection !== directoryFormKey()) {
      // The server has already committed any authenticated refresh. Its normal
      // config-change notification will reload storage; do not publish this stale
      // whole-config response into the newly selected account or provider.
      emit("notice", "获取期间连接已更改，未将旧连接的结果填入编辑器");
      return;
    }
    const connectionChanged = observedFormKey !== requestedConnection;
    observedFormKey = requestedConnection;
    const incoming = catalogContextModels(result.models);
    const saved = modelMap.value || {};
    if (connectionChanged) {
      // Rows omitted by the new endpoint must not display observations from the previous one.
      for (const row of Object.values(saved)) {
        forgetEffortCapability(row);
        delete row.providerOutputCap; delete row.providerContextCap; delete row.channelLimits;
        if (row.directoryLimits) {
          delete row.directoryLimits;
          for (const f of ["context","output"]) if (row[f+"Source"] === "catalog" && row.limit) delete row.limit[f];
        }
      }
    }
    const next = mergeCatalogModels(incoming, saved, "discovery", result.observedNames);
    for (const [key, label] of Object.entries(result.hiddenCatalogNames || {})) {
      if (Object.hasOwn(saved, key) && !Object.hasOwn(incoming, key))
        next[key] = syncCatalogName(next[key], saved[key], label);
    }
    for (const [key, observation] of Object.entries(result.observedLimits || {})) {
      if (Object.hasOwn(saved, key) && !Object.hasOwn(incoming, key)) {
        next[key] = { ...next[key] };
        applyObservedLimits(next[key], saved[key], observation);
      }
    }
    modelMap.value = next;
    if (result.config) emit("saved", result.config);
    emit("notice", `已获取 ${Object.keys(result.models).length} 个模型` +
      (result.nameRefresh === "draft" ? " · 服务商连接未保存或已变化，请保存当前配置后生效" :
        result.updatedNames || result.updatedLimits ? " · 已自动更新已保存模型的目录信息" : ""));
  });
}
async function save() {
  await run(async () => {
    if (!/^[a-zA-Z0-9_.-]{1,80}$/.test(id.value))
      throw Error("服务商ID仅支持字母、数字、点、下划线和横线");
    if (creating.value && props.config?.provider?.[id.value])
      throw Error("服务商ID已存在");
    if (props.personal) {
      const nextProvider = copy(props.config?.provider || {});
      nextProvider[id.value] = provider();
      const saved = await props.api("/me/config", "POST", { provider: nextProvider });
      creating.value = false;
      selected.value = id.value;
      emit("saved", saved);
      edit(id.value, saved.provider?.[id.value] || {});
      emit("notice", "个人服务商已保存");
      return;
    }
    const next = copy(props.config || {});
    next.provider ||= {};
    next.provider[id.value] = provider();
    const first = Object.keys(modelMap.value)[0];
    if (!next.model && first) next.model = id.value + "/" + first;
    const saved = await props.api("/config", "POST", next);
    creating.value = false;
    selected.value = id.value;
    emit("saved", saved);
    edit(id.value, saved.provider[id.value]);
    emit("notice", "服务商已保存");
  });
}
async function remove(key) {
  const msg = props.personal
    ? "删除此个人服务商？引用它的个人场景模型会自动移除（若该场景无其他个人模型将回退为复用管理员配置）。"
    : "删除此服务商？使用它的场景模型也会移除。";
  if (!confirm(msg)) return;
  await run(async () => {
    if (props.personal) {
      const nextProvider = copy(props.config?.provider || {});
      delete nextProvider[key];
      const saved = await props.api("/me/config", "POST", { provider: nextProvider });
      emit("saved", saved);
      edit("", {});
      emit("notice", "已删除个人服务商");
      return;
    }
    const next = copy(props.config || {});
    delete next.provider[key];
    for (const s in next.scenes || {}) {
      if (Array.isArray(next.scenes[s])) {
        next.scenes[s] = next.scenes[s].filter((row) => {
          const m = typeof row === "string" ? row : row?.model || "";
          return !m.startsWith(key + "/");
        });
      }
    }
    if (next.model?.startsWith(key + "/")) next.model = "";
    emit("saved", await props.api("/config", "POST", next));
    edit("", {});
    emit("notice", "已删除服务商");
  });
}
function addModel() {
  const key = modelID.value.trim();
  if (!key) return;
  modelMap.value = {
    ...modelMap.value,
    [key]: modelMap.value[key] || {
      nameSource: "catalog",
      ...(apiType.value === "manual" ? { api: "openai-completions" } : {}),
      outputSource: "catalog",
      modalities: { input: ["text"] },
    },
  };
  editingModel.value = key;
  modelID.value = "";
}
function limitValue(key, field, value) {
  const m = modelMap.value[key];
  const keySource = field + "Source", legacy = field === "output" ? "maxOutputTokens" : "contextWindow";
  const tokens = Number(value);
  if (value !== "" && (!Number.isSafeInteger(tokens) || tokens < (field === "context" ? 1024 : 1))) return;
  const directory = m.directoryLimits?.[field];
  delete m[legacy];
  m.limit = { ...m.limit };
  m[keySource] = value === "" ? "catalog" : "manual";
  if (value !== "") m.limit[field] = tokens;
  else if (directory) m.limit[field] = directory;
  else delete m.limit[field];
}
function limitHint(m, field) {
  const value = m.directoryLimits?.[field], cap = field === "output" ? m.providerOutputCap : m.providerContextCap;
  const origin = directoryLimitSource(m.directoryLimits, field);
  const retained = m.directoryLimits?.retained?.includes(field);
  const parts = [value ? `models.dev ${retained ? "上次已知" : ""}${origin?.kind === "model" ? "模型规格" : "渠道目录"}：${value.toLocaleString()}` :
    m.directoryLimits?.partial ? "models.dev 该项暂不可确认" : "无 models.dev 目录值"];
  if (m[field + "Source"] === "manual") parts.push("手动设置");
  else if (m[field + "Source"] !== "catalog" && (m.limit?.[field] || m[field === "output" ? "maxOutputTokens" : "contextWindow"])) parts.push("旧配置（来源未知）");
  if (cap) parts.push(`${m.channelLimits?.retained?.includes(field) ? "上次已知接口上限" : "接口上限"}：${cap.toLocaleString()}`);
  if (field === "output") parts.push(`生效：${modelOutput(m).toLocaleString()}`);
  return parts.join(" · ");
}
function hasCustomCost(model) {
  const c = model?.cost;
  if (!c || typeof c !== "object") return false;
  return ["input", "output", "cache_read", "cache_write", "reasoning"].some((k) => typeof c[k] === "number" && Number.isFinite(c[k]) && c[k] >= 0);
}
function hasManualEfforts(model) {
  return Boolean(model?.reasoningEffortOverride || normalizeReasoningEfforts(model?.reasoningEfforts).length);
}
function catalogEfforts(model) {
  return resolveEffectiveModelVariants(model).catalogEfforts;
}
function manualEffortList(model) {
  return normalizeReasoningEfforts(model?.reasoningEfforts);
}
function customEffortList(model) {
  return manualEffortList(model).filter((item) => !REASONING_EFFORT_PRESETS.includes(item));
}
function isEffortChecked(model, effort) {
  return manualEffortList(model).includes(effort);
}
function setModelEfforts(key, efforts) {
  const m = modelMap.value[key];
  if (!m) return;
  const ordered = orderReasoningEfforts(efforts);
  if (ordered.length || m.reasoningEffortOverride) {
    m.reasoningEfforts = ordered;
    if (ordered.length && !m.reasoning) m.reasoning = true;
  } else {
    delete m.reasoningEfforts;
  }
}
function togglePresetEffort(key, effort, enabled) {
  const m = modelMap.value[key];
  if (!m) return;
  const current = manualEffortList(m);
  setModelEfforts(key, enabled ? [...current, effort] : current.filter((item) => item !== effort));
}
function setCustomEffortInput(key, value) {
  customEffortDraft.value = { ...customEffortDraft.value, [key]: value };
}
function addCustomEffort(key) {
  const m = modelMap.value[key];
  if (!m) return;
  const raw = String(customEffortDraft.value[key] ?? "").trim();
  if (!raw) return;
  const token = normalizeEffortToken(raw);
  if (!token) {
    emit("error", "思考强度仅支持 1-64 位字母、数字、点、下划线、冒号和横线");
    return;
  }
  setModelEfforts(key, [...manualEffortList(m), token]);
  customEffortDraft.value = { ...customEffortDraft.value, [key]: "" };
}
function removeManualEffort(key, effort) {
  const m = modelMap.value[key];
  if (!m) return;
  setModelEfforts(key, manualEffortList(m).filter((item) => item !== effort));
}
function clearManualEfforts(key) {
  const m = modelMap.value[key];
  if (!m) return;
  delete m.reasoningEfforts;
  delete m.reasoningEffortOverride;
}
function toggleEffortOverride(key, enabled) {
  const m = modelMap.value[key];
  if (!m) return;
  if (enabled) {
    const existing = manualEffortList(m);
    const seed = existing.length
      ? existing
      : listEffectiveVariantKeys({ ...m, reasoningEffortOverride: false }, m.localModel || key);
    m.reasoningEffortOverride = true;
    m.reasoningEfforts = orderReasoningEfforts(seed);
  } else {
    delete m.reasoningEffortOverride;
    if (!manualEffortList(m).length) delete m.reasoningEfforts;
  }
}
function effortsPreview(key, model) {
  const resolved = resolveEffectiveModelVariants(model);
  const effective = listEffectiveVariantKeys(model, model?.localModel || key).map(effortLabel);
  const text = effective.length ? effective.join(" / ") : "无强度变体（仅默认模型）";
  if (resolved.source === "manual_override") {
    const apiPart = resolved.catalogEfforts.length ? `，已覆盖接口：${resolved.catalogEfforts.map(effortLabel).join(" / ")}` : "";
    return `${text}（手动覆盖${apiPart}）`;
  }
  if (resolved.source === "catalog") {
    const backup = resolved.manualEfforts.length ? `；手动备用：${resolved.manualEfforts.map(effortLabel).join(" / ")}` : "";
    return `${text}（接口返回，默认优先${backup}）`;
  }
  if (resolved.source === "manual_fallback") {
    return `${text}（接口未返回，使用手动配置）`;
  }
  return effective.length ? `${text}（内置默认，接口未返回其他强度）` : "接口未返回强度，可手动勾选或添加";
}
function costValue(key, field, value) {
  const m = modelMap.value[key];
  const raw = String(value ?? "").trim();
  const next = { ...(m.cost && typeof m.cost === "object" ? m.cost : {}) };
  if (!raw) {
    delete next[field];
  } else {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) return;
    next[field] = n;
  }
  if (Object.keys(next).length) m.cost = next;
  else delete m.cost;
}
function moveContextRule(index, delta) {
  const rows = contextRules.value, next = index + delta;
  if (next < 0 || next >= rows.length) return;
  [rows[index], rows[next]] = [rows[next], rows[index]];
}
function contextPreview(key, model) {
  try {
    const value = modelContext({ contextRules: serializeContextRules(contextRules.value) }, key, model);
    const source = value.source === "manual" ? (model.contextSource === "manual" ? "手动设置" : "旧配置") : value.source === "rule" ? `规则：${value.keyword}` : value.source === "catalog" ? "模型目录" : value.source === "endpoint" ? "端点上限" : "默认值";
    return `${value.context.toLocaleString()} tokens（${source}）`;
  } catch { return "请先完成上下文规则"; }
}
function syncModalities(key, patch) {
  const m = modelMap.value[key];
  const hasImage = patch.image ?? Boolean(m.supportsImages || m.modalities?.input?.includes("image"));
  const hasVideo = patch.video ?? Boolean(m.supportsVideo || m.modalities?.input?.includes("video"));
  m.supportsImages = hasImage;
  m.supportsVideo = hasVideo;
  const input = ["text"];
  if (hasImage) input.push("image");
  if (hasVideo) input.push("video");
  m.modalities = { ...m.modalities, input };
}
function imageValue(key, enabled) {
  syncModalities(key, { image: enabled });
}
function videoValue(key, enabled) {
  syncModalities(key, { video: enabled });
}
async function finishLogin(attempt) {
  const result = await props.api("/providers/import", "POST", {
    source: attempt.source,
    id: attempt.id,
    name: attempt.name,
  });
  if (disposed) return;
  savePending(null);
  emit("saved", result.config);
  edit(attempt.id, result.config.provider[attempt.id]);
  emit("notice", "登录成功，模型已就绪");
}
async function poll() {
  const attempt = login.value;
  if (!attempt || polling) return;
  polling = true;
  try {
    const result = attempt.complete
      ? { complete: true }
      : await props.api("/providers/login", "POST", {
          action: "poll",
          source: attempt.source,
          state: attempt.state,
        });
    if (disposed || login.value !== attempt) return;
    if (result.complete) {
      attempt.complete = true;
      savePending(attempt);
      stopPolling();
      await finishLogin(attempt);
    } else if (Date.now() < attempt.expires)
      pollTimer = setTimeout(() => void poll(), 2000);
    else {
      loginError.value = "登录已过期，请重新开始";
      savePending(null);
    }
  } catch (e) {
    if (!disposed) {
      loginError.value = e.message;
      stopPolling();
    }
  } finally {
    polling = false;
  }
}
async function begin() {
  if (busy.value) return;
  const requested = {
    source: source.value,
    id: id.value || source.value,
    name: name.value,
    site: site.value,
  };
  const target = window.open("about:blank", "_blank");
  if (target) target.opener = null;
  await run(async () => {
    try {
      stopPolling();
      loginError.value = "";
      const result = await props.api("/providers/login", "POST", {
        action: "start",
        source: requested.source,
        site: requested.site,
      });
      const attempt = {
        ...result,
        source: requested.source,
        id: requested.id,
        name: requested.name,
        site: requested.site,
        expires: Date.now() + 600000,
      };
      login.value = attempt;
      savePending(attempt);
      if (target) target.location.replace(result.url);
      pollTimer = setTimeout(() => void poll(), 1500);
    } catch (e) {
      target?.close();
      throw e;
    }
  });
}
async function localImport() {
  await run(async () => {
    const result = await props.api("/providers/import", "POST", {
      source: source.value,
      name: name.value,
      id: id.value || source.value,
    });
    emit("saved", result.config);
    edit(
      id.value || source.value,
      result.config.provider[id.value || source.value],
    );
    emit("notice", "已读取服务端登录");
  });
}
watch(
  () => props.config?.provider,
  (providers, previous) => {
    const key = selected.value;
    if (creating.value || !key || !providers?.[key] || login.value) return;
    const old = previous?.[key], current = providers[key];
    const names = ["name", "nameSource", "catalogName"];
    const observations = ["directoryLimits","channelLimits","providerContextCap","providerOutputCap","catalogOutput","outputBudget"];
    const capacity = [["context","contextWindow","contextSource"],["output","maxOutputTokens","outputSource"]];
    const withoutDirectory = p => {
      const out = copy(p);
      out.models = flatten(out.models || {});
      for (const row of Object.values(out.models)) {
        for (const field of [...names,...observations]) delete row[field];
        for (const [field,legacy,source] of capacity) {
          delete row[legacy]; delete row[source];
          if (row.limit) delete row.limit[field];
        }
        if (row.limit && !Object.keys(row.limit).length) delete row.limit;
      }
      return JSON.stringify(out);
    };
    if (old && withoutDirectory(old) === withoutDirectory(current)) {
      // Directory updates are for the saved connection only. Do not merge even
      // if the draft endpoint has its own recent (but unsaved) observations.
      if (savedFormKey !== directoryFormKey()) return;
      // A directory-only push must not reset an unsaved connection edit or a single pinned field.
      const before = flatten(old.models || {}), after = flatten(current.models || {});
      const transfer = (target, source, field) => {
        if (Object.hasOwn(source,field)) target[field] = copy(source[field]);
        else delete target[field];
      };
      for (const [id, row] of Object.entries(modelMap.value)) {
        const prev = before[id], next = after[id];
        if (!prev || !next) continue;
        const cleanName = names.every(k => row[k] === prev[k]);
        if (cleanName) for (const field of names) transfer(row,next,field);
        else if (Object.hasOwn(next,"catalogName")) row.catalogName = next.catalogName;
        for (const field of observations) transfer(row,next,field);
        for (const [field, legacy,source] of capacity) {
          if (row[source] !== prev[source] || row[legacy] !== prev[legacy] || row.limit?.[field] !== prev.limit?.[field]) continue;
          transfer(row,next,source); transfer(row,next,legacy);
          row.limit = { ...row.limit };
          transfer(row.limit,next.limit || {},field);
        }
      }
      return;
    }
    edit(key, current);
  },
);
onMounted(
  () =>
    void run(async () => {
      presets.value = await props.api("/providers/presets");
      if (disposed) return;
      const first = providers.value[0];
      if (first) edit(...first);
      else edit("", {});
      if (!props.personal) {
        restorePending();
        document.addEventListener("visibilitychange", resumeLogin);
        window.addEventListener("pageshow", resumeLogin);
        window.addEventListener("online", resumeLogin);
      }
    }),
);
onBeforeUnmount(() => {
  disposed = true;
  stopPolling();
  document.removeEventListener("visibilitychange", resumeLogin);
  window.removeEventListener("pageshow", resumeLogin);
  window.removeEventListener("online", resumeLogin);
});
</script>
<template>
  <section class="card provider-settings">
    <div class="card-head row"><div><h3>{{ personal ? "我的服务商" : "服务商" }}</h3><p class="hint">{{ personal ? "接入你自己的 API Key 模型服务商，获取可用模型后可在「我的场景模型」中分配。" : "接入模型服务商，获取可用模型后在“场景模型”中分配。" }}</p></div><button type="button" class="sm" :disabled="busy" @click="edit('', {})"><Icon name="plus" :size="14" />添加服务商</button></div>
    <p v-if="personal && config?.reuseAdmin !== false" class="callout info reuse-tip"><Icon name="alert" :size="14" /><span>当前正在复用管理员配置；你仍可提前在这里配置个人服务商，随时到「我的场景模型」切换使用。</span></p>
    <div class="provider-layout">
      <aside class="provider-list" aria-label="服务商列表">
        <button v-for="[key, p] in providers" :key="key" type="button" :class="{ selected: selected === key && !creating }" :aria-current="selected === key && !creating ? 'true' : undefined" @click="edit(key, p)">
          <span class="provider-mark" aria-hidden="true">{{ (p.name || key).slice(0, 1).toUpperCase() }}</span><span class="provider-text"><strong class="truncate">{{ p.name || key }}</strong><small class="truncate">{{ key }}</small></span>
        </button>
        <button v-if="creating" type="button" class="selected new-provider"><span class="provider-mark" aria-hidden="true"><Icon name="plus" :size="14" /></span><span class="provider-text"><strong>新服务商</strong><small>未保存</small></span></button>
        <p v-if="!providers.length && !creating" class="hint">还没有服务商</p>
      </aside>
      <form class="provider-form" @submit.prevent="save">
        <fieldset class="form-section">
          <legend>基本信息</legend>
          <div class="form-grid two">
            <label>服务商类型<select v-model="preset" @change="choosePreset"><option v-for="p in availablePresets" :key="p.id" :value="p.id">{{ p.name }}</option></select></label>
            <label>名称<input v-model="name" required :placeholder="personal ? '例如：我的 OpenAI' : '例如：我的 CodeBuddy'" /></label>
            <template v-if="!source">
              <label>接口格式<select v-model="apiType" @change="onProtocolChange"><option v-for="[value, label] in protocols" :key="value" :value="value">{{ label }}</option></select></label>
              <label>API 地址<input v-model="baseURL" required type="url" placeholder="https://api.example.com/v1" /></label>
              <p v-if="apiType === 'auto'" class="hint span-2 auto-protocol-hint">自适应模式：Anthropic / Claude 模型默认使用 <code>v1/messages</code> 协议，其余模型使用 OpenAI Chat 协议；展开模型仍可单独覆盖。</p>
              <p v-else-if="apiType === 'manual'" class="hint span-2 auto-protocol-hint">手动模式：各模型独立设置接口格式，展开下方模型逐个调整（未指定时默认 OpenAI Chat）。</p>
              <label class="span-2">API Key<input v-model="apiKey" type="password" autocomplete="off" :placeholder="apiKey === '__stored_secret__' ? '已保存，留原值保留' : personal ? '输入 API Key（不支持环境变量模板）' : 'API Key 或 {env:NAME}'" /></label>
              <div v-if="preset === 'opendesign'" class="span-2 auto-route-option">
                <label class="check"><input v-model="autoRoute" type="checkbox" />自动选择最优线路</label>
                <p class="hint">绕过服务器系统代理，直连并自动优选就近边缘 IP；仅在服务器可直连 OpenDesign 时开启。</p>
              </div>
            </template>
          </div>
          <div v-if="!personal && source" class="provider-login">
            <div class="login-actions">
              <select v-if="buddy" v-model="site" aria-label="登录通道" :disabled="busy || !!login"><option value="global">CodeBuddy 国际站</option><option value="cn">CodeBuddy 中国站</option><option value="workbuddy">WorkBuddy</option></select>
              <button v-if="webLogin" type="button" class="primary sm" :disabled="busy" @click="begin"><Icon name="key" :size="14" />{{ login ? "重新登录" : "登录 " + (name || source) }}</button>
              <button type="button" class="sm" :disabled="busy" @click="localImport">{{ buddy ? '使用 Vega 已有登录' : '读取服务端已有登录' }}</button>
              <button v-if="webLogin && !creating" type="button" class="sm ghost" @click="run(async () => { if (confirm('退出此服务商的网页登录？')) { stopPolling(); await api('/providers/login', 'POST', { action: 'logout', source }); login = null; savePending(null); emit('notice', '已退出服务商登录'); } })">退出登录</button>
            </div>
            <p v-if="buddy" class="hint">使用 Vega 网页登录，原生直连服务器；不读取本机 CLI 或桌面端配置。</p>
            <div v-if="login" class="login-progress callout info">
              <Icon name="external" :size="14" />
              <div>
                <p>请在新窗口完成登录，完成后这里会自动更新。</p>
                <a :href="login.url" target="_blank" rel="noopener noreferrer">未打开窗口？点击继续登录 ↗</a>
                <p v-if="loginError" class="error" role="alert">{{ loginError }}</p>
                <button type="button" class="sm" @click="poll()">检查登录结果</button>
              </div>
            </div>
          </div>
        </fieldset>
        <fieldset class="form-section">
          <legend>模型 <span class="count">{{ Object.keys(modelMap).length }}</span></legend>
          <div class="model-tools">
            <label class="search"><Icon name="search" :size="14" /><input v-model="query" placeholder="搜索模型" aria-label="搜索模型" /></label>
            <button type="button" class="sm" :disabled="busy" @click="discover"><Icon name="refresh" :size="14" />获取模型</button>
          </div>
          <div class="model-list">
            <p v-if="!visibleModels.length" class="hint model-empty">{{ Object.keys(modelMap).length ? '没有匹配的模型' : '还没有模型，点“获取模型”或手动添加。' }}</p>
            <div v-for="[key, m] in visibleModels" :key="key" class="model-row" :class="{ open: editingModel === key }">
              <button type="button" class="model-name" :aria-expanded="editingModel === key" @click="editingModel = editingModel === key ? '' : key"><Icon name="right" :size="12" class="chev" /><span><strong>{{ m.name || key }}</strong><small>{{ key }}</small></span></button>
              <span v-if="!source && modelProtocolBadge(key, m)" class="badge" :class="{ ok: modelProtocolBadge(key, m) === 'v1/messages', 'proto-responses': modelProtocolBadge(key, m) === 'Responses' }">{{ modelProtocolBadge(key, m) }}</span>
              <span v-if="m.supportsImages || m.modalities?.input?.includes('image')" class="badge info">图片</span>
              <span v-if="m.supportsVideo || m.modalities?.input?.includes('video')" class="badge info">视频</span>
              <span v-if="m.reasoning" class="badge">思考</span>
              <span v-if="hasManualEfforts(m)" class="badge">自定义强度</span>
              <span v-if="hasCustomCost(m)" class="badge">自定义价</span>
              <button type="button" class="icon sm" :aria-label="'移除 ' + key" title="移除" @click="{ const next = { ...modelMap }; delete next[key]; modelMap = next; }"><Icon name="close" :size="14" /></button>
              <div v-if="editingModel === key" class="model-edit" :class="{ 'with-protocol': !source }">
                <div class="model-display-name">
                  <label>显示名称<input :value="m.name || ''" :placeholder="m.catalogName || key" @input="editModelName(m, $event.target.value)" @change="!m.name?.trim() && useCatalogName(m)" /></label>
                  <small class="hint">{{ m.nameSource === 'catalog' ? (m.catalogName ? '自动跟随目录' : '等待目录名称') : m.nameSource === 'manual' ? '保留当前名称' : '历史名称' }}<template v-if="m.catalogName && m.nameSource !== 'catalog'"> · 目录：{{ m.catalogName }}</template></small>
                  <button v-if="m.nameSource !== 'catalog'" type="button" class="sm" @click="useCatalogName(m)">使用目录名称</button>
                </div>
                <label v-if="!source">接口格式<select :key="apiType + ':' + key" :value="modelApiValue(key, m)" :aria-label="'接口格式 ' + key" @change="setModelApi(key, $event.target.value)"><option v-if="apiType !== 'manual'" value="">跟随服务商（{{ inheritedProtocolLabel(key, m) }}）</option><option v-for="[value, label] in modelProtocols" :key="value" :value="value">{{ label }}</option></select></label>
                <label>上下文长度<input :value="m.limit?.context || m.contextWindow || ''" placeholder="目录或默认" type="number" min="1024" @change="limitValue(key, 'context', $event.target.value)" /></label>
                <label>输出上限<input :value="m.limit?.output || m.maxOutputTokens || ''" type="number" min="1" placeholder="自动" @change="limitValue(key, 'output', $event.target.value)" /></label>
                <div class="context-preview">
                  <span class="hint">{{ limitHint(m, 'output') }}</span>
                  <button v-if="m.outputSource !== 'catalog' && (m.limit?.output || m.maxOutputTokens)" type="button" class="sm ghost" @click="limitValue(key, 'output', '')">恢复自动上限</button>
                </div>
                <div class="context-preview"><span class="hint">{{ limitHint(m, 'context') }} · 生效：{{ contextPreview(key, m) }}</span><button v-if="m.contextSource !== 'catalog' && (m.limit?.context || m.contextWindow)" type="button" class="sm ghost" :aria-label="'允许规则覆盖 ' + key" title="仅取消上下文长度的手动设置" @click="limitValue(key, 'context', '')">恢复自动窗口</button></div>
                <div class="model-flags"><label class="check"><input :checked="m.supportsImages || m.modalities?.input?.includes('image')" type="checkbox" @change="imageValue(key, $event.target.checked)" />支持图片</label><label class="check"><input :checked="m.supportsVideo || m.modalities?.input?.includes('video')" type="checkbox" @change="videoValue(key, $event.target.checked)" />支持视频</label><label class="check"><input v-model="m.reasoning" type="checkbox" />支持思考</label></div>
                <div class="model-efforts">
                  <div class="model-efforts-head">
                    <span class="hint">思考强度 · 生效：{{ effortsPreview(key, m) }}</span>
                    <div class="model-efforts-actions">
                      <label v-if="catalogEfforts(m).length || m.reasoningEffortOverride" class="check"><input :checked="!!m.reasoningEffortOverride" type="checkbox" @change="toggleEffortOverride(key, $event.target.checked)" />手动覆盖接口结果</label>
                      <button v-if="hasManualEfforts(m)" type="button" class="sm ghost" @click="clearManualEfforts(key)">清空手动配置</button>
                    </div>
                  </div>
                  <div class="model-effort-chips">
                    <label v-for="effort in REASONING_EFFORT_PRESETS" :key="effort" class="effort-chip" :class="{ active: isEffortChecked(m, effort) }"><input :checked="isEffortChecked(m, effort)" type="checkbox" @change="togglePresetEffort(key, effort, $event.target.checked)" /><span>{{ effortLabel(effort) }}</span></label>
                    <span v-for="custom in customEffortList(m)" :key="'custom:' + custom" class="effort-chip active custom-chip"><span>{{ effortLabel(custom) }}</span><button type="button" class="effort-remove" :aria-label="'移除强度 ' + custom" title="移除" @click="removeManualEffort(key, custom)">×</button></span>
                  </div>
                  <div class="inline-form effort-custom-add">
                    <input :value="customEffortDraft[key] || ''" placeholder="添加自定义强度值（如 auto）" :aria-label="'自定义思考强度 ' + key" @input="setCustomEffortInput(key, $event.target.value)" @keydown.enter.prevent="addCustomEffort(key)" />
                    <button type="button" class="sm" @click="addCustomEffort(key)">添加强度</button>
                  </div>
                </div>
                <div class="model-cost">
                  <span class="hint">手动单价覆盖（USD / 百万 tokens，留空则沿用 models.dev 目录价）</span>
                  <div class="model-cost-grid">
                    <label>输入<input :value="m.cost?.input ?? ''" type="number" min="0" step="any" placeholder="目录价" @change="costValue(key, 'input', $event.target.value)" /></label>
                    <label>输出<input :value="m.cost?.output ?? ''" type="number" min="0" step="any" placeholder="目录价" @change="costValue(key, 'output', $event.target.value)" /></label>
                    <label>缓存命中<input :value="m.cost?.cache_read ?? ''" type="number" min="0" step="any" placeholder="可选" @change="costValue(key, 'cache_read', $event.target.value)" /></label>
                    <label>缓存写入<input :value="m.cost?.cache_write ?? ''" type="number" min="0" step="any" placeholder="可选" @change="costValue(key, 'cache_write', $event.target.value)" /></label>
                    <label>思考输出<input :value="m.cost?.reasoning ?? ''" type="number" min="0" step="any" placeholder="同输出" @change="costValue(key, 'reasoning', $event.target.value)" /></label>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div class="inline-form model-add"><input v-model="modelID" placeholder="手动添加模型 ID" aria-label="手动模型ID" @keydown.enter.prevent="addModel" /><button type="button" class="sm" @click="addModel"><Icon name="plus" :size="14" />添加模型</button></div>
        </fieldset>
        <details class="advanced">
          <summary><Icon name="right" :size="12" class="chev" />高级参数</summary>
          <div class="form-grid two">
            <label class="span-2">服务商标识<input v-model="id" class="mono-input" :disabled="!creating" pattern="[a-zA-Z0-9_.-]{1,80}" required /></label>
            <label v-if="!source" class="check span-2"><input :checked="!!draft.trustReportedCost" type="checkbox" @change="draft.trustReportedCost = $event.target.checked" />信任该服务商/中继回报的 USD 费用（支持 usage.cost 与 LiteLLM x-litellm-response-cost 响应头）</label>
            <label>请求头<textarea v-model="headers" class="mono-input" rows="3" spellcheck="false"></textarea></label>
            <label>模型请求参数<textarea v-model="options" class="mono-input" rows="3" spellcheck="false"></textarea></label>
          </div>
          <section class="context-rules" aria-label="模型上下文规则">
            <h4>模型上下文规则</h4>
            <p class="hint">模型 ID 或显示名称包含关键词时生效，不分大小写，从上到下第一条命中生效。手动上下文优先于规则，规则优先于模型目录／端点上限／默认值。仅影响当前服务商的 Vega 上下文预算，不改变服务端上限。</p>
            <div v-for="(rule, index) in contextRules" :key="index" class="context-rule">
              <label>模型 ID 或名称包含<input v-model="rule.keyword" :aria-label="`上下文规则 ${index + 1} 关键词`" placeholder="如 haiku" /></label>
              <label>上下文窗口<input v-model="rule.context" :aria-label="`上下文规则 ${index + 1} 窗口`" placeholder="如 100k 或 100000" :aria-invalid="!!rule.context && (!parseContextTokens(rule.context) || parseContextTokens(rule.context) < 1024)" /></label>
              <div class="context-rule-footer">
                <span class="hint">{{ parseContextTokens(rule.context) >= 1024 ? parseContextTokens(rule.context).toLocaleString() + ' tokens' : '请输入至少 1024 tokens 的整数或 k 单位' }}</span>
                <div class="context-rule-actions">
                  <button type="button" class="sm" :aria-label="`上移上下文规则 ${index + 1}`" :disabled="index === 0" @click="moveContextRule(index, -1)">上移</button>
                  <button type="button" class="sm" :aria-label="`下移上下文规则 ${index + 1}`" :disabled="index === contextRules.length - 1" @click="moveContextRule(index, 1)">下移</button>
                  <button type="button" class="sm" :aria-label="`删除上下文规则 ${index + 1}`" @click="contextRules.splice(index, 1)">删除</button>
                </div>
              </div>
            </div>
            <button type="button" class="sm" @click="contextRules.push({ keyword: '', context: '' })">添加规则</button>
          </section>
        </details>
        <div class="form-footer">
          <button v-if="!creating" type="button" class="sm danger-text" :disabled="busy" @click="remove(selected)"><Icon name="trash" :size="14" />删除服务商</button>
          <button class="primary" :disabled="busy">{{ busy ? "处理中…" : "保存服务商" }}</button>
        </div>
      </form>
    </div>
  </section>
</template>
<style scoped>
.reuse-tip { margin-bottom: 14px; }
.provider-layout { display: grid; grid-template-columns: 200px minmax(0, 1fr); gap: 20px; }
.provider-list { display: grid; align-content: start; gap: 2px; }
.provider-list button { justify-content: flex-start; gap: 10px; width: 100%; height: auto; min-height: 44px; padding: 6px 8px; border: 1px solid transparent; background: transparent; font-weight: 400; text-align: left; }
.provider-list button:hover:not(:disabled) { background: var(--surface-2); }
.provider-list button.selected { border-color: var(--border); background: var(--surface-2); }
.provider-mark { display: grid; place-items: center; flex: none; width: 28px; height: 28px; border-radius: 8px; background: var(--surface-3); color: var(--text-2); font-size: 12px; font-weight: 700; }
.provider-list button.selected .provider-mark { background: var(--accent-soft); color: var(--accent); }
.provider-text { display: grid; min-width: 0; }
.provider-text strong { font-size: 13px; font-weight: 600; }
.provider-text small { color: var(--muted); font-size: 11px; }
.provider-form { display: grid; gap: 16px; min-width: 0; padding-left: 20px; border-left: 1px solid var(--border); }
.form-section { min-width: 0; margin: 0; padding: 0; border: 0; }
.form-section legend { display: flex; align-items: center; gap: 6px; margin-bottom: 10px; padding: 0; color: var(--text); font-size: 13px; font-weight: 600; }
.provider-login { display: grid; gap: 10px; margin-top: 12px; }
.auto-protocol-hint { margin: -4px 0 0; }
.auto-route-option { display: grid; gap: 4px; justify-items: start; }
.auto-route-option .hint { margin: 0; }
.login-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.login-progress > div { display: grid; gap: 6px; justify-items: start; }
.model-tools { display: flex; gap: 6px; margin-bottom: 8px; }
.search { position: relative; display: flex; align-items: center; flex: 1; min-width: 0; }
.search .icon-svg { position: absolute; left: 9px; color: var(--muted); pointer-events: none; }
.search input { width: 100%; padding-left: 28px; }
.model-list { max-height: 360px; overflow-y: auto; border: 1px solid var(--border); border-radius: var(--r-md); scrollbar-width: thin; }
.model-empty { padding: 16px; text-align: center; }
.model-row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 4px 6px 4px 4px; border-top: 1px solid var(--border); }
.model-row:first-child { border-top: 0; }
.model-row.open { background: var(--surface-2); }
.model-name { flex: 1; justify-content: flex-start; gap: 6px; min-width: 0; height: auto; min-height: 36px; padding: 4px 6px; border: 0; background: transparent; font-weight: 400; text-align: left; }
.model-name > span { display: grid; min-width: 0; }
.model-name strong { overflow: hidden; font-size: 13px; font-weight: 500; text-overflow: ellipsis; white-space: nowrap; }
.model-name small { overflow: hidden; color: var(--muted); font-family: var(--mono); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.chev { flex: none; color: var(--muted); transition: transform .15s ease; }
.model-row.open .chev, .advanced[open] .chev { transform: rotate(90deg); }
.model-edit { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); align-items: start; gap: 8px; flex-basis: 100%; padding: 4px 6px 8px 28px; }
.model-edit.with-protocol { grid-template-columns: repeat(2, minmax(0, 1fr)); }
/* Helper text and reset actions belong below their own control, not to a shared input row. */
.model-display-name { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; min-width: 0; }
.model-display-name label { flex: 0 0 100%; }
.model-display-name small { min-width: 0; overflow-wrap: anywhere; }
.model-edit > label, .model-display-name label { display: grid; align-content: start; gap: 4px; min-width: 0; font-size: 12px; }
.model-edit > label > :is(input, select), .model-display-name input { width: 100%; }
.model-edit > label > :is(input, select):focus, .model-display-name input:focus { outline: none; border-color: var(--accent); box-shadow: none; }
.model-edit > label > :is(input, select):focus-visible, .model-display-name input:focus-visible { box-shadow: 0 0 0 1px var(--accent); }
@media (forced-colors: active) {
  .model-edit > label > :is(input, select):focus-visible, .model-display-name input:focus-visible { outline: 2px solid Highlight !important; outline-offset: 1px; }
}
/* Keep the real select and its native keyboard / touch / older-browser fallback. */
@supports (appearance: base-select) and selector(::picker(select)) {
  @media (hover: hover) and (pointer: fine) and (forced-colors: none) {
    .model-edit select, .model-edit select::picker(select) { appearance: base-select; }
    .model-edit select::picker-icon { display: none; } /* The field already has Vega's chevron. */
    .model-edit select::picker(select) {
      min-inline-size: anchor-size(width); max-inline-size: calc(100vw - 16px);
      max-block-size: min(16rem, 50dvh); overflow: auto; margin-block: 4px; padding: 4px;
      border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); color: var(--text); box-shadow: var(--sh-lg);
    }
    .model-edit select option { display: flex; align-items: center; gap: 8px; min-height: var(--control-h); padding: 5px 8px; border-radius: var(--r-sm); }
    .model-edit select option:checked { background: var(--accent-softer); color: var(--accent); }
    .model-edit select option:is(:hover, :focus-visible) { background: var(--surface-2); outline: 1px solid var(--border-strong); outline-offset: -1px; }
    .model-edit select option::checkmark { order: 1; margin-inline-start: auto; }
  }
}
.badge.proto-responses { background: var(--accent-soft); color: var(--accent); }
.model-flags { display: flex; gap: 16px; grid-column: 1 / -1; }
.model-efforts { grid-column: 1 / -1; display: grid; gap: 6px; padding-top: 6px; border-top: 1px dashed var(--border); }
.model-efforts-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.model-efforts-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.model-effort-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.effort-chip { display: inline-flex; align-items: center; gap: 5px; min-height: 26px; padding: 2px 8px; border: 1px solid var(--border); border-radius: var(--r-sm); background: var(--surface); color: var(--text-2); font-family: var(--mono); font-size: 11.5px; cursor: pointer; user-select: none; }
.effort-chip.active { border-color: var(--accent); background: var(--accent-softer); color: var(--accent); }
.effort-chip input { margin: 0; }
.custom-chip { padding-right: 4px; cursor: default; }
.effort-remove { display: inline-grid; place-items: center; width: 16px; height: 16px; min-height: 0; padding: 0; border: 0; border-radius: 4px; background: transparent; color: inherit; font-size: 13px; line-height: 1; }
.effort-remove:hover { background: var(--accent-soft); }
.effort-custom-add { max-width: 340px; }
.model-cost { grid-column: 1 / -1; display: grid; gap: 6px; padding-top: 6px; border-top: 1px dashed var(--border); }
.model-cost-grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 6px; }
.model-cost-grid > label { display: grid; gap: 4px; font-size: 11.5px; }
.model-add { margin-top: 8px; }
.advanced summary { display: inline-flex; align-items: center; gap: 6px; color: var(--text-2); font-size: 13px; font-weight: 600; cursor: pointer; list-style: none; }
.advanced summary::-webkit-details-marker { display: none; }
.advanced .form-grid { margin-top: 10px; }
.context-rules { display: grid; gap: 12px; min-width: 0; margin-top: 16px; }
.context-rules h4, .context-rules p { margin: 0; }
.context-rule { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px 12px; padding: 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); }
.context-rule > label { display: grid; gap: 6px; min-width: 0; font-size: 12px; }
.context-rule-footer { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.context-rule-actions { display: flex; gap: 6px; margin-left: auto; }
.context-rules > button { justify-self: start; }
.context-preview { grid-column: 1 / -1; display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin: 0; }
.form-footer { position: sticky; bottom: -40px; display: flex; align-items: center; justify-content: flex-end; gap: 8px; margin: 0 -16px -16px; padding: 12px 16px; border-top: 1px solid var(--border); border-radius: 0 0 var(--r-lg) var(--r-lg); background: var(--surface); }
.form-footer .danger-text { margin-right: auto; }
@media (max-width: 1099px) {
  .provider-layout { grid-template-columns: minmax(0, 1fr); gap: 12px; }
  .provider-list { display: flex; gap: 6px; overflow-x: auto; padding-bottom: 2px; scrollbar-width: none; }
  .provider-list::-webkit-scrollbar { display: none; }
  .provider-list button { flex: none; width: auto; max-width: 220px; min-height: 40px; border-color: var(--border); }
  .provider-list button.selected { border-color: var(--accent); background: var(--accent-softer); }
  .provider-form { padding-left: 0; border-left: 0; }
}
@media (max-width: 767px) {
  .context-rule { grid-template-columns: minmax(0, 1fr); }
  .model-edit, .model-edit.with-protocol { grid-template-columns: minmax(0, 1fr); padding-left: 6px; }
  .form-footer { margin: 0 -12px -12px; padding: 10px 12px; }
}
</style>
