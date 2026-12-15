<script setup vapor>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import Icon from "./Icon.vue";
import {
  CREDENTIAL_VAULT_TYPES,
  defaultCredentialFields,
  isCredentialFieldSecret,
  resolveCredentialFields,
  serializeCredentialFields,
} from "../../shared/task-assist";

const props = defineProps({
  api: Function,
  task: Object,
  employeeId: String,
  employeeName: String,
  groupId: String,
  credential: Object,
  canSubmit: Boolean,
  compact: Boolean,
  busy: Boolean,
});

const emit = defineEmits(["submitted", "open-settings"]);

const VAULT_TYPE_OPTIONS = [
  { value: "login", label: "账号密码" },
  { value: "token", label: "API 密钥/令牌" },
  { value: "ssh_key", label: "SSH 私钥" },
  { value: "general", label: "万能" },
];
const typeLabel = (value) => VAULT_TYPE_OPTIONS.find((item) => item.value === value)?.label || "万能";

const mode = ref("create"); // "create" | "existing"
const vaultType = ref("login");
const entryName = ref("");
const entryCondition = ref("");
const scope = ref("all"); // "all" (default, owner's personal book) | "current"
const fieldValues = ref({});
const revealed = ref({});
const showMeta = ref(false);
const submitting = ref(false);
const error = ref("");

// Existing entries tab state (metadata only, never secrets)
const existingEntries = ref([]);
const existingLoaded = ref(false);
const existingLoading = ref(false);
const existingError = ref("");
const selectedEntryId = ref("");
const existingCondition = ref("");
let disposed = false;

const assistCred = computed(() => props.credential || props.task?.waitingAssist?.credential || null);

const activeSpec = computed(() => {
  const base = assistCred.value;
  if (base && (!base.vaultType || base.vaultType === vaultType.value)) {
    return { ...base, vaultType: vaultType.value };
  }
  return { vaultType: vaultType.value };
});

const activeFields = computed(() => {
  const base = assistCred.value;
  if (base && (!base.vaultType || base.vaultType === vaultType.value) && base.fields?.length) {
    return resolveCredentialFields({ ...base, vaultType: vaultType.value });
  }
  return defaultCredentialFields(vaultType.value);
});

const selectedExisting = computed(() =>
  existingEntries.value.find((item) => item.id === selectedEntryId.value) || null,
);

const existingNeedsGrant = computed(() => {
  const item = selectedExisting.value;
  if (!item || !props.employeeId) return false;
  return Array.isArray(item.employees) && item.employees.length > 0 && !item.employees.includes(props.employeeId);
});

const isBusy = computed(() => Boolean(props.busy || submitting.value));

function defaultNameFromTask() {
  const raw = String(assistCred.value?.name || "").trim();
  if (raw) return raw;
  const host = (() => {
    const url = props.task?.waitingAssist?.browser?.url;
    if (!url) return "";
    try { return new URL(url).hostname; } catch { return ""; }
  })();
  if (host) return `${host} 凭据`;
  return "";
}

function defaultConditionFromTask() {
  const raw = String(assistCred.value?.condition || "").trim();
  if (raw) return raw;
  const browser = props.task?.waitingAssist?.browser;
  if (browser?.url) {
    return `用于 ${browser.title ? `${browser.title}（${browser.url}）` : browser.url} 登录`;
  }
  return "";
}

function initFieldsFor(type) {
  const base = assistCred.value;
  const fields = base && (!base.vaultType || base.vaultType === type) && base.fields?.length
    ? resolveCredentialFields({ ...base, vaultType: type })
    : defaultCredentialFields(type);
  const next = {};
  for (const field of fields) {
    next[field.key] = typeof field.defaultValue === "string" ? field.defaultValue : "";
  }
  fieldValues.value = next;
  revealed.value = {};
}

function resetAll() {
  const initialType = assistCred.value?.vaultType && CREDENTIAL_VAULT_TYPES.includes(assistCred.value.vaultType)
    ? assistCred.value.vaultType
    : "login";
  mode.value = "create";
  vaultType.value = initialType;
  entryName.value = defaultNameFromTask();
  entryCondition.value = defaultConditionFromTask();
  scope.value = "all";
  initFieldsFor(initialType);
  showMeta.value = !entryName.value.trim() || !entryCondition.value.trim();
  error.value = "";
  existingError.value = "";
  selectedEntryId.value = "";
  existingCondition.value = "";
}

const formFingerprint = computed(() =>
  JSON.stringify([
    props.task?.id || "",
    props.employeeId || "",
    props.groupId || "",
    assistCred.value || null,
  ]),
);

watch(formFingerprint, () => resetAll(), { immediate: true });

function onTypeChange(nextType) {
  if (!CREDENTIAL_VAULT_TYPES.includes(nextType)) return;
  vaultType.value = nextType;
  initFieldsFor(nextType);
  error.value = "";
}

function updateField(key, value) {
  error.value = "";
  fieldValues.value = { ...fieldValues.value, [key]: value };
}

function toggleReveal(key) {
  revealed.value = { ...revealed.value, [key]: !revealed.value[key] };
}

function isMaskedField(field) {
  if (field.type === "textarea" || field.type === "select") return false;
  return field.type === "password" || isCredentialFieldSecret(field);
}

async function loadExistingEntries() {
  if (!props.api || !props.canSubmit || existingLoading.value) return;
  existingLoading.value = true;
  existingError.value = "";
  try {
    const res = await props.api("/me/vault");
    if (disposed) return;
    existingEntries.value = Array.isArray(res?.entries) ? res.entries : [];
    existingLoaded.value = true;
    if (existingEntries.value.length && !existingEntries.value.some((item) => item.id === selectedEntryId.value)) {
      selectExisting(existingEntries.value[0]);
    }
  } catch (e) {
    if (!disposed) existingError.value = e?.message || "读取密码本列表失败";
  } finally {
    if (!disposed) existingLoading.value = false;
  }
}

function switchMode(next) {
  if (mode.value === next || isBusy.value) return;
  mode.value = next;
  error.value = "";
  if (next === "existing" && !existingLoaded.value) {
    void loadExistingEntries();
  }
}

function selectExisting(item) {
  if (!item) return;
  selectedEntryId.value = item.id;
  existingCondition.value = String(item.condition || "");
  error.value = "";
}

function endpointPath() {
  if (props.groupId) {
    return `/groups/${encodeURIComponent(props.groupId)}/tasks/${encodeURIComponent(props.employeeId)}/${encodeURIComponent(props.task.id)}/credential`;
  }
  return `/employees/${encodeURIComponent(props.employeeId)}/tasks/${encodeURIComponent(props.task.id)}/credential`;
}

async function submitCreate() {
  if (!props.canSubmit || !props.api || !props.employeeId || !props.task?.id || isBusy.value) return;
  const trimmedName = entryName.value.trim();
  const trimmedCondition = entryCondition.value.trim();
  if (!trimmedName) {
    showMeta.value = true;
    error.value = "请填写存入密码本的凭据名称（勿包含密钥原文）";
    return;
  }
  if (!trimmedCondition) {
    showMeta.value = true;
    error.value = "请填写允许使用的条件，方便热心市民后续自动核验取用";
    return;
  }
  const checkResult = serializeCredentialFields(activeSpec.value, fieldValues.value, vaultType.value);
  if (!checkResult.ok) {
    error.value = checkResult.error;
    return;
  }
  submitting.value = true;
  error.value = "";
  try {
    const res = await props.api(endpointPath(), "POST", {
      mode: "create",
      vaultType: vaultType.value,
      name: trimmedName,
      condition: trimmedCondition,
      scope: scope.value,
      fields: { ...fieldValues.value },
    });
    if (disposed) return;
    // Clear sensitive values immediately from client memory after saving.
    initFieldsFor(vaultType.value);
    emit("submitted", res);
  } catch (e) {
    if (!disposed) error.value = e?.message || "凭据保存失败，请检查输入后重试";
  } finally {
    if (!disposed) submitting.value = false;
  }
}

async function submitExisting() {
  if (!props.canSubmit || !props.api || !props.employeeId || !props.task?.id || isBusy.value) return;
  if (!selectedEntryId.value) {
    error.value = "请选择一条密码本凭据";
    return;
  }
  const trimmedCondition = existingCondition.value.trim();
  if (!trimmedCondition) {
    error.value = "使用条件不能为空";
    return;
  }
  submitting.value = true;
  error.value = "";
  try {
    const res = await props.api(endpointPath(), "POST", {
      mode: "existing",
      entryId: selectedEntryId.value,
      condition: trimmedCondition,
    });
    if (disposed) return;
    emit("submitted", res);
  } catch (e) {
    if (!disposed) error.value = e?.message || "选用密码本凭据失败，请稍后重试";
  } finally {
    if (!disposed) submitting.value = false;
  }
}

function onTextareaKeydown(event) {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key === "Enter" && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    void submitCreate();
  }
}

onBeforeUnmount(() => {
  disposed = true;
  fieldValues.value = {};
  revealed.value = {};
});
</script>

<template>
  <div class="cred-box" :class="{ compact }">
    <div v-if="!canSubmit" class="cred-readonly" role="note">
      <Icon name="lock" :size="15" />
      <span>{{ groupId ? '群聊中仅该热心市民的归属用户可将凭据加密存入个人密码本；请等待归属用户完成录入。' : '只有这位热心市民的归属用户可将凭据加密存入个人密码本。' }}</span>
    </div>

    <template v-else>
      <div class="cred-top">
        <div class="cred-security">
          <Icon name="shield" :size="14" />
          <span>加密存入你的个人密码本，不写入聊天记录</span>
        </div>
        <div class="cred-tabs" role="tablist" aria-label="凭据录入方式">
          <button type="button" role="tab" class="cred-tab" :class="{ active: mode === 'create' }" :aria-selected="mode === 'create'" :disabled="isBusy" @click="switchMode('create')">录入新凭据</button>
          <button type="button" role="tab" class="cred-tab" :class="{ active: mode === 'existing' }" :aria-selected="mode === 'existing'" :disabled="isBusy" @click="switchMode('existing')">选用已有条目</button>
        </div>
      </div>

      <form v-if="mode === 'create'" class="cred-form" autocomplete="off" @submit.prevent="submitCreate">
        <div class="cred-fields">
          <div v-for="field in activeFields" :key="vaultType + ':' + field.key" class="cred-field">
            <label :for="'cred-' + (task?.id || 'x') + '-' + field.key">
              <span class="cred-label">{{ field.label }}<em v-if="field.required !== false" class="req">*</em></span>
              <select
                v-if="field.type === 'select' && field.options?.length"
                :id="'cred-' + (task?.id || 'x') + '-' + field.key"
                :value="fieldValues[field.key] ?? ''"
                :disabled="isBusy"
                @change="updateField(field.key, $event.target.value)"
              >
                <option value="">{{ field.placeholder || '请选择…' }}</option>
                <option v-for="opt in field.options" :key="opt" :value="opt">{{ opt }}</option>
              </select>
              <textarea
                v-else-if="field.type === 'textarea'"
                :id="'cred-' + (task?.id || 'x') + '-' + field.key"
                :class="{ mono: vaultType === 'ssh_key' }"
                :rows="vaultType === 'ssh_key' ? 6 : 3"
                maxlength="16000"
                autocomplete="off"
                spellcheck="false"
                :disabled="isBusy"
                :placeholder="field.placeholder || ''"
                :value="fieldValues[field.key] ?? ''"
                @input="updateField(field.key, $event.target.value)"
                @keydown="onTextareaKeydown"
              ></textarea>
              <div v-else-if="isMaskedField(field)" class="cred-secret-wrap">
                <input
                  :id="'cred-' + (task?.id || 'x') + '-' + field.key"
                  :type="revealed[field.key] ? 'text' : 'password'"
                  autocomplete="new-password"
                  spellcheck="false"
                  :disabled="isBusy"
                  :placeholder="field.placeholder || ''"
                  :value="fieldValues[field.key] ?? ''"
                  @input="updateField(field.key, $event.target.value)"
                />
                <button
                  type="button"
                  class="icon sm cred-eye"
                  :aria-label="revealed[field.key] ? '隐藏' + field.label : '显示' + field.label"
                  :title="revealed[field.key] ? '隐藏' : '显示'"
                  :disabled="isBusy"
                  @click="toggleReveal(field.key)"
                >
                  <Icon :name="revealed[field.key] ? 'eye-off' : 'eye'" :size="14" />
                </button>
              </div>
              <input
                v-else
                :id="'cred-' + (task?.id || 'x') + '-' + field.key"
                type="text"
                autocomplete="off"
                spellcheck="false"
                :disabled="isBusy"
                :placeholder="field.placeholder || ''"
                :value="fieldValues[field.key] ?? ''"
                @input="updateField(field.key, $event.target.value)"
              />
            </label>
            <small v-if="field.description" class="hint">{{ field.description }}</small>
          </div>
        </div>

        <div class="cred-meta-summary">
          <span class="cred-meta-text">
            <Icon name="key" :size="13" />
            <span>存入个人密码本：<strong>{{ entryName || '未命名凭据' }}</strong> · {{ typeLabel(vaultType) }} · {{ scope === 'current' ? '仅当前热心市民' : '我的所有热心市民' }}</span>
          </span>
          <button type="button" class="link sm" :disabled="isBusy" @click="showMeta = !showMeta">
            {{ showMeta ? '收起保存设置' : '修改保存设置' }}
          </button>
        </div>

        <div v-if="showMeta" class="cred-meta-panel">
          <div class="cred-meta-grid">
            <label>
              <span>类型</span>
              <select :value="vaultType" :disabled="isBusy" @change="onTypeChange($event.target.value)">
                <option v-for="opt in VAULT_TYPE_OPTIONS" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
              </select>
            </label>
            <label>
              <span>凭据名称<em class="req">*</em></span>
              <input v-model="entryName" type="text" maxlength="100" autocomplete="off" :disabled="isBusy" placeholder="例如：GitHub PAT（勿包含密钥原文）" @input="error = ''" />
            </label>
          </div>
          <label class="cred-meta-cond">
            <span>允许使用的条件<em class="req">*</em></span>
            <input v-model="entryCondition" type="text" maxlength="500" autocomplete="off" :disabled="isBusy" placeholder="写明适用系统、网址或用途，例如：用于 xxx 系统账号密码登录" @input="error = ''" />
          </label>
          <div class="cred-scope" role="radiogroup" aria-label="密码本授权范围">
            <span class="cred-scope-label">适用于</span>
            <label class="cred-scope-opt"><input v-model="scope" type="radio" value="all" :disabled="isBusy" />我的所有热心市民（推荐）</label>
            <label class="cred-scope-opt"><input v-model="scope" type="radio" value="current" :disabled="isBusy" />仅当前热心市民{{ employeeName ? `（${employeeName}）` : '' }}</label>
          </div>
        </div>

        <p v-if="error" class="error" role="alert">{{ error }}</p>

        <div class="cred-actions">
          <button type="button" class="link sm" :disabled="isBusy" @click="emit('open-settings', 'vault')">
            <Icon name="settings" :size="13" />管理密码本
          </button>
          <button type="submit" class="primary" :disabled="isBusy">
            <Icon name="lock" :size="14" />{{ submitting ? '加密保存中…' : '加密存入密码本并继续' }}
          </button>
        </div>
      </form>

      <form v-else class="cred-form" @submit.prevent="submitExisting">
        <p v-if="existingLoading" class="hint">正在读取个人密码本条目…</p>
        <p v-else-if="existingError" class="error" role="alert">
          {{ existingError }}
          <button type="button" class="link sm" @click="loadExistingEntries">重试</button>
        </p>
        <p v-else-if="!existingEntries.length" class="hint">
          你的个人密码本里还没有凭据，请切回「录入新凭据」直接填写。
        </p>
        <template v-else>
          <div class="cred-existing-list" role="radiogroup" aria-label="选择已有密码本凭据">
            <button
              v-for="item in existingEntries"
              :key="item.id"
              type="button"
              class="cred-existing-item"
              :class="{ selected: selectedEntryId === item.id }"
              :aria-checked="selectedEntryId === item.id"
              role="radio"
              :disabled="isBusy"
              @click="selectExisting(item)"
            >
              <span class="cred-existing-head">
                <strong>{{ item.name }}</strong>
                <span class="badge">{{ typeLabel(item.type) }}</span>
                <span v-if="Array.isArray(item.employees) && item.employees.length && employeeId && !item.employees.includes(employeeId)" class="badge warn-pill">将自动授权当前市民</span>
              </span>
              <span class="cred-existing-cond">{{ item.condition }}</span>
            </button>
          </div>
          <label v-if="selectedExisting" class="cred-meta-cond">
            <span>使用条件（如有需要可补充当前系统/用途，不影响已加密凭据）</span>
            <input v-model="existingCondition" type="text" maxlength="500" autocomplete="off" :disabled="isBusy" @input="error = ''" />
          </label>
          <p v-if="existingNeedsGrant" class="hint">该条目当前未包含这位热心市民，提交时会自动为当前热心市民补齐授权。</p>
        </template>

        <p v-if="error" class="error" role="alert">{{ error }}</p>

        <div class="cred-actions">
          <button type="button" class="link sm" :disabled="isBusy" @click="emit('open-settings', 'vault')">
            <Icon name="settings" :size="13" />管理密码本
          </button>
          <button type="submit" class="primary" :disabled="isBusy || !selectedEntryId || !existingEntries.length">
            <Icon name="check" :size="14" />{{ submitting ? '正在继续任务…' : '使用此条目并继续' }}
          </button>
        </div>
      </form>
    </template>
  </div>
</template>

<style scoped>
.cred-box { display: grid; gap: 10px; padding: 12px; border: 1px solid color-mix(in srgb, var(--accent) 28%, var(--border)); border-radius: var(--r-md); background: var(--surface); }
.cred-box.compact { padding: 10px; gap: 8px; }
.cred-readonly { display: flex; align-items: flex-start; gap: 8px; color: var(--text-2); font-size: 12.5px; line-height: 1.5; }
.cred-readonly .icon-svg { flex: none; margin-top: 2px; color: var(--muted); }
.cred-top { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.cred-security { display: inline-flex; align-items: center; gap: 5px; color: var(--accent-text, var(--accent)); font-size: 12px; font-weight: 500; }
.cred-tabs { display: inline-flex; gap: 2px; padding: 2px; border: 1px solid var(--border); border-radius: var(--r-sm); background: var(--surface-2); }
.cred-tab { min-height: 24px; padding: 2px 9px; border: 0; border-radius: calc(var(--r-sm) - 2px); background: transparent; color: var(--text-2); font-size: 12px; font-weight: 500; }
.cred-tab.active { background: var(--surface); color: var(--text); box-shadow: var(--sh-sm); }
.cred-form { display: grid; gap: 10px; }
.cred-fields { display: grid; gap: 9px; }
.cred-field { display: grid; gap: 3px; }
.cred-field > label { display: grid; gap: 4px; }
.cred-label { font-size: 12.5px; font-weight: 500; color: var(--text); }
.req { margin-left: 2px; color: var(--danger); font-style: normal; }
.cred-secret-wrap { position: relative; display: flex; align-items: center; }
.cred-secret-wrap input { width: 100%; padding-right: 34px; }
.cred-eye { position: absolute; right: 4px; min-height: 26px; width: 26px; padding: 0; border: 0; background: transparent; color: var(--muted); }
.cred-eye:hover:not(:disabled) { color: var(--text); background: var(--surface-2); }
.cred-field textarea.mono { font-family: var(--mono); font-size: 12px; white-space: pre; }
.cred-meta-summary { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; padding: 7px 10px; border-radius: var(--r-sm); background: var(--surface-2); font-size: 12px; color: var(--text-2); }
.cred-meta-text { display: inline-flex; align-items: center; gap: 5px; min-width: 0; }
.cred-meta-text strong { color: var(--text); font-weight: 600; }
.cred-meta-panel { display: grid; gap: 8px; padding: 10px; border: 1px solid var(--border); border-radius: var(--r-sm); background: var(--surface-2); }
.cred-meta-grid { display: grid; grid-template-columns: minmax(120px, 160px) minmax(0, 1fr); gap: 8px; }
.cred-meta-grid label, .cred-meta-cond { display: grid; gap: 4px; font-size: 12px; color: var(--text-2); }
.cred-scope { display: flex; align-items: center; gap: 6px 14px; flex-wrap: wrap; font-size: 12px; color: var(--text-2); }
.cred-scope-label { font-weight: 600; color: var(--text); }
.cred-scope-opt { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }
.cred-scope-opt input { margin: 0; }
.cred-existing-list { display: grid; gap: 6px; max-height: 220px; overflow-y: auto; }
.cred-existing-item { display: grid; gap: 3px; width: 100%; height: auto; padding: 8px 10px; border: 1px solid var(--border-strong); border-radius: var(--r-sm); background: var(--surface); color: var(--text); text-align: left; white-space: normal; }
.cred-existing-item:hover:not(:disabled) { border-color: var(--accent); background: var(--accent-softer); }
.cred-existing-item.selected { border-color: var(--accent); background: var(--accent-softer); box-shadow: 0 0 0 2px var(--accent-ring); }
.cred-existing-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.cred-existing-head strong { font-size: 12.5px; font-weight: 600; }
.cred-existing-cond { color: var(--text-2); font-size: 11.5px; line-height: 1.4; }
.warn-pill { background: color-mix(in srgb, var(--warn) 14%, transparent); color: var(--warn); }
.cred-actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
@media (max-width: 560px) {
  .cred-meta-grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
