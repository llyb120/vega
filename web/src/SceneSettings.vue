<script setup vapor>
import Icon from "./Icon.vue";
import { computed, ref, watch } from "vue";
import {
  DEFAULT_CHAT_CONTEXT_BUDGET,
  MIN_CHAT_CONTEXT_BUDGET,
  formatContextTokens,
  parseContextTokens,
} from "../../shared/context-rules";
import { stripUserPrefix } from "../../shared/user-config";
const props = defineProps({ api: Function, config: Object, models: Array, personal: Boolean });
const emit = defineEmits(["saved", "error", "notice", "open-providers"]);
const executor = ref("model"), inheritCli = ref(true);
const chatBudgetInput = ref(formatContextTokens(DEFAULT_CHAT_CONTEXT_BUDGET)),
  inheritChatBudget = ref(true);
const busy = ref(false),
  reuseAdmin = ref(true),
  sceneModes = ref({ lightweight: "inherit", computer: "inherit", ui_polish: "inherit", scheduler_main: "override", planner: "override", verifier: "override", audit: "override" }),
  choices = ref({ lightweight: [], computer: [], ui_polish: [], scheduler_main: [], planner: [], verifier: [], audit: [] });
const schedulerRoles = {
  scheduler_main: ["主执行模型", "在一个长程会话内完成编码、测试和交付。留空沿用沟通与任务起步模型。", "管理员未单独配置（沿用沟通与任务起步模型）· 可切换为「使用我的模型」"],
  planner: ["规划器", "为编码任务制定实现方案和验收标准。留空沿用主执行模型。", "管理员未单独配置（沿用主执行模型）· 可切换为「使用我的模型」"],
  verifier: ["验证器", "核对代码实现是否符合方案。与规划器同模型时共用会话。留空沿用主执行模型。", "管理员未单独配置（沿用主执行模型）· 可切换为「使用我的模型」"],
  audit: ["交付审计", "独立核对成果、工作回执与覆盖范围，保留所选模型的推理设置。留空沿用沟通与任务起步模型；可添加 1 个备用模型，在主模型超时、请求失败或未返回正文时切换一次（缺证仍需补证）。", "管理员未单独配置（沿用沟通与任务起步模型，仍执行审计）· 可切换为「使用我的模型」"],
};
const modelLabel = (label) => label.endsWith("模型") ? label : label + "模型";
const maxSceneModels = (key) => key === "audit" ? 2 : Infinity;
const scenes = computed(() => [
  ["lightweight", "沟通与任务起步"],
  ["computer", "浏览器操作"],
  ["ui_polish", "UI 视觉精调"],
  ...Object.entries(schedulerRoles).map(([key, [label]]) => [key, label]),
]);
const optionalScene = (key) => key === "ui_polish" || !!schedulerRoles[key];
const emptySceneBadge = (key) => optionalScene(key) ? "自动回退" : "未配置";
const variantName = (v) => (v === "niu-m" ? "Epic" : v);
const adminSceneReady = computed(() => props.config?.adminSceneReady || {});
function isInheriting(key) {
  return !!props.personal && (reuseAdmin.value || sceneModes.value[key] !== "override");
}
function asRow(item) {
  if (!item) return { model: "" };
  if (typeof item === "string") return { model: item };
  return { model: item.model || "" };
}
function rawSceneList(raw) {
  return raw && !Array.isArray(raw) ? (raw.models || []) : Array.isArray(raw) ? raw : [];
}
function buildAuditChoices(scenesCfg) {
  const primary = rawSceneList(scenesCfg?.audit)[0];
  const backup = rawSceneList(scenesCfg?.audit_backup)[0];
  const primaryRow = primary ? asRow(primary) : undefined;
  const backupRow = backup ? asRow(backup) : undefined;
  if (backupRow?.model) return [primaryRow || { model: "" }, backupRow];
  return primaryRow?.model ? [primaryRow] : [];
}
function auditSceneModels() {
  const primary = choices.value.audit[0]?.model || "";
  const backup = choices.value.audit[1]?.model || "";
  return {
    audit: primary ? [primary] : [],
    audit_backup: backup && backup !== primary ? [backup] : [],
  };
}
const entries = computed(
  () =>
    (() => {
      const seenIds = new Set();
      return (
        props.models
          ?.filter((m) => m.id && m.available !== false)
          .flatMap((m) => {
            const displayId = props.personal ? stripUserPrefix(m.id) : m.id;
            const seenLabels = new Set();
            return [
              {
                id: m.id,
                name: (m.name || displayId) + " · " + displayId,
                images: m.supportsImages,
              },
              ...(m.variants || [])
                .map((rawV) => (/^epic$/i.test(String(rawV || "").trim()) ? "niu-m" : String(rawV || "").trim()))
                .filter((v) => {
                  if (!v) return false;
                  const key = variantName(v).toLowerCase();
                  if (seenLabels.has(key)) return false;
                  seenLabels.add(key);
                  return true;
                })
                .map((v) => ({
                  id: m.id + "/variant/" + v,
                  name: (m.name || displayId) + " · " + variantName(v) + " · " + displayId,
                  images: m.supportsImages,
                })),
            ];
          })
          .filter((row) => {
            if (seenIds.has(row.id)) return false;
            seenIds.add(row.id);
            return true;
          }) || []
      );
    })(),
);
function matchingEntries(key, query) {
  const search = (query || "").trim().toLowerCase();
  const needsImages = key === "computer" || key === "ui_polish";
  return entries.value.filter((m) => (!needsImages || m.images) && (!search || m.name.toLowerCase().includes(search) || m.id.toLowerCase().includes(search)));
}
function selectedLabel(key, model) {
  const needsImages = key === "computer" || key === "ui_polish";
  const displayId = props.personal ? stripUserPrefix(model) : model;
  return entries.value.find((m) => m.id === model && (!needsImages || m.images))?.name || displayId + "（暂不可用）";
}
const incomplete = computed(() =>
  scenes.value
    .filter(([key]) => {
      if (props.personal) {
        if (reuseAdmin.value || sceneModes.value[key] !== "override") return false;
        return !optionalScene(key) && !choices.value[key].some((row) => row.model);
      }
      return !optionalScene(key) && !choices.value[key].some((row) => row.model);
    })
    .map(([, label]) => label),
);
const adminChatBudget = computed(() => {
  const raw = props.config?.adminChatContextBudget;
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= MIN_CHAT_CONTEXT_BUDGET
    ? raw
    : DEFAULT_CHAT_CONTEXT_BUDGET;
});
const adminChatBudgetLabel = computed(() => formatContextTokens(adminChatBudget.value));
function parseValidChatBudget(text) {
  const parsed = parseContextTokens(String(text ?? ""));
  return parsed !== null && parsed >= MIN_CHAT_CONTEXT_BUDGET ? parsed : null;
}
function normalizeChatBudgetInput() {
  const parsed = parseValidChatBudget(chatBudgetInput.value);
  if (parsed !== null) chatBudgetInput.value = formatContextTokens(parsed);
}
function toggleInheritChatBudget(checked) {
  inheritChatBudget.value = checked;
  if (checked) chatBudgetInput.value = adminChatBudgetLabel.value;
}
watch(
  () => [props.config, props.personal],
  () => {
    if (props.personal) {
      inheritCli.value = props.config?.inheritCodingExecutor ?? (props.config?.scenes?.coding?.mode !== "override");
      reuseAdmin.value = props.config?.reuseAdmin !== false;
      const ownBudget = props.config?.chatContextBudget;
      const hasOwnBudget = typeof ownBudget === "number" && Number.isSafeInteger(ownBudget) && ownBudget >= MIN_CHAT_CONTEXT_BUDGET;
      inheritChatBudget.value = !hasOwnBudget;
      chatBudgetInput.value = formatContextTokens(hasOwnBudget ? ownBudget : adminChatBudget.value);
      const nextModes = {};
      const nextChoices = {};
      for (const [key] of scenes.value) {
        const raw = props.config?.scenes?.[key];
        nextModes[key] =
          raw && !Array.isArray(raw)
            ? (raw.mode === "override" ? "override" : "inherit")
            : schedulerRoles[key]
              ? "override"
              : "inherit";
        const list = rawSceneList(raw);
        nextChoices[key] = key === "audit" ? buildAuditChoices(props.config?.scenes) : list.map(asRow);
      }
      sceneModes.value = nextModes;
      choices.value = nextChoices;
      return;
    }
    executor.value = props.config?.codingExecutor || "model";
    const sysBudget = props.config?.chatContextBudget;
    chatBudgetInput.value = formatContextTokens(
      typeof sysBudget === "number" && Number.isSafeInteger(sysBudget) && sysBudget >= MIN_CHAT_CONTEXT_BUDGET
        ? sysBudget
        : DEFAULT_CHAT_CONTEXT_BUDGET,
    );
    choices.value = Object.fromEntries(
      scenes.value.map(([key]) => {
        if (key === "audit") return [key, buildAuditChoices(props.config?.scenes)];
        const raw = props.config?.scenes?.[key];
        const list = Array.isArray(raw) ? raw : [];
        return [key, list.map(asRow)];
      }),
    );
  },
  { immediate: true },
);
function setSceneMode(key, mode) {
  if (!props.personal) return;
  if (mode === "override") {
    reuseAdmin.value = false;
    sceneModes.value = { ...sceneModes.value, [key]: "override" };
    if (!schedulerRoles[key] && !choices.value[key].length && entries.value.length) {
      choices.value[key] = [{ model: "" }];
    }
  } else {
    sceneModes.value = { ...sceneModes.value, [key]: "inherit" };
  }
}
function switchToCustom() {
  reuseAdmin.value = false;
}
async function enableReuseAdmin() {
  if (!props.personal || busy.value) return;
  busy.value = true;
  try {
    const saved = await props.api("/me/config", "POST", { reuseAdmin: true });
    reuseAdmin.value = true;
    emit("saved", saved);
    emit("notice", "已一键复用管理员配置（你的个人服务商与自定义场景已保留）");
  } catch (e) {
    emit("error", e.message);
  } finally {
    busy.value = false;
  }
}
function move(key, n, delta) {
  const list = [...choices.value[key]];
  [list[n], list[n + delta]] = [list[n + delta], list[n]];
  choices.value[key] = list;
}
function setModel(key, n, model) {
  const list = [...choices.value[key]];
  list[n] = { ...list[n], model };
  choices.value[key] = list;
}
async function save() {
  busy.value = true;
  try {
    if (!isInheriting("audit")) {
      const backup = choices.value.audit[1]?.model;
      const primary = choices.value.audit[0]?.model || (!isInheriting("lightweight") && choices.value.lightweight.find((row) => row.model)?.model);
      if (backup && backup === primary) {
        emit("error", "交付审计的备用模型与主模型相同，请选择其他模型或留空。");
        return;
      }
    }
    const { audit, audit_backup } = auditSceneModels();
    if (props.personal) {
      if (reuseAdmin.value) {
        const saved = await props.api("/me/config", "POST", { reuseAdmin: true });
        emit("saved", saved);
        emit("notice", "已保存：当前复用管理员配置");
        return;
      }
      if (incomplete.value.length) {
        emit("error", "以下自定义场景尚未选择个人模型，请选择模型或切换为「复用管理员配置」：" + incomplete.value.join("、"));
        return;
      }
      let personalBudget = null;
      if (!inheritChatBudget.value) {
        personalBudget = parseValidChatBudget(chatBudgetInput.value);
        if (personalBudget === null) {
          emit("error", "请输入不小于 16K 的上下文预算，例如 128K 或 128000。");
          return;
        }
      }
      const allInherit = inheritCli.value && inheritChatBudget.value && scenes.value.every(([key]) => sceneModes.value[key] !== "override");
      const auditMode = sceneModes.value.audit === "override" ? "override" : "inherit";
      const scenesPayload = {
        ...Object.fromEntries(
          scenes.value.map(([key]) => [
            key,
            {
              mode: sceneModes.value[key] === "override" ? "override" : "inherit",
              models: key === "audit"
                ? audit
                : [
                    ...new Set(
                      choices.value[key]
                        .map((row) => row.model)
                        .filter(Boolean),
                    ),
                  ],
            },
          ]),
        ),
        audit_backup: { mode: auditMode, models: audit_backup },
      };
      const saved = await props.api("/me/config", "POST", {
        reuseAdmin: allInherit,
        inheritCodingExecutor: inheritCli.value,
        chatContextBudget: personalBudget,
        scenes: scenesPayload,
      });
      emit("saved", saved);
      emit("notice", allInherit ? "已保存：全部场景复用管理员配置" : "个人场景模型已保存");
      return;
    }
    const adminBudget = parseValidChatBudget(chatBudgetInput.value);
    if (adminBudget === null) {
      emit("error", "请输入不小于 16K 的上下文预算，例如 128K 或 128000。");
      return;
    }
    const next = JSON.parse(JSON.stringify(props.config || {}));
    delete next.model;
    next.codingExecutor = executor.value;
    next.chatContextBudget = adminBudget;
    next.scenes = {
      ...Object.fromEntries(
        scenes.value.map(([key]) => [
          key,
          key === "audit" ? audit : [...new Set(choices.value[key].map((row) => row.model).filter(Boolean))],
        ]),
      ),
      audit_backup,
    };
    if (incomplete.value.length) {
      emit("error", "请为全部场景配置至少一个模型后再保存（不再使用默认模型）：" + incomplete.value.join("、"));
      return;
    }
    emit("saved", await props.api("/config", "POST", next));
    emit("notice", "场景模型已保存");
  } catch (e) {
    emit("error", e.message);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <section class="card">
    <div class="card-head row">
      <div>
        <h3>{{ personal ? "我的场景模型" : "场景模型" }}</h3>
        <p class="hint">{{ personal ? "支持按场景使用你的个人模型，或随时一键复用管理员配置。" : "设置沟通、任务主控与各专家使用的模型。编码任务由主控负责，规划器提供方案，验证器核对实现。" }}</p>
      </div>
      <button class="primary sm" :disabled="busy" @click="save">保存场景</button>
    </div>

    <div v-if="personal" class="reuse-banner" :class="reuseAdmin ? 'ok' : 'custom'">
      <div class="reuse-banner-copy">
        <span class="reuse-banner-icon" aria-hidden="true"><Icon :name="reuseAdmin ? 'check' : 'layers'" :size="16" /></span>
        <div>
          <strong>{{ reuseAdmin ? "当前正在复用管理员配置" : "自定义场景配置模式" }}</strong>
          <p class="hint">
            {{
              reuseAdmin
                ? "所有场景均自动复用管理员配置。仅可复用，管理员的具体服务商、模型名称与密钥对你不可见。"
                : "可为任意场景单独选择个人模型或复用管理员配置；随时可一键恢复复用（已保存的个人服务商与场景选择会保留）。"
            }}
          </p>
        </div>
      </div>
      <div class="reuse-banner-actions">
        <button v-if="reuseAdmin" type="button" class="sm" :disabled="busy" @click="switchToCustom">切换为自定义配置</button>
        <button v-else type="button" class="primary sm" :disabled="busy" @click="enableReuseAdmin"><Icon name="refresh" :size="14" />一键复用管理员配置</button>
      </div>
    </div>

    <p v-if="incomplete.length" class="callout warn"><Icon name="alert" :size="14" /><span>{{ personal ? "以下自定义场景尚未选择个人模型：" + incomplete.join("、") + "。请添加模型或切换为复用管理员配置。" : "尚未配置：" + incomplete.join("、") + "。配齐前系统不会启动对应场景。" }}</span></p>
    <p v-if="!personal && !entries.length" class="callout info"><Icon name="alert" :size="14" /><span>先添加服务商并获取模型。</span></p>

    <div class="scene-grid">
      <article v-for="[key, label] in scenes" :key="key" class="scene-item">
        <header>
          <div class="scene-title">
            <h4>{{ label }}</h4>
            <span v-if="!personal" class="hint">{{ choices[key].filter((row) => row.model).length ? choices[key].filter((row) => row.model).length + ' 个模型' : emptySceneBadge(key) }}</span>
            <span v-else class="hint">{{ isInheriting(key) ? '复用管理员' : choices[key].filter((row) => row.model).length ? choices[key].filter((row) => row.model).length + ' 个个人模型' : (optionalScene(key) ? emptySceneBadge(key) : '未选模型') }}</span>
          </div>
          <div v-if="personal" class="mode-switch" role="group" :aria-label="modelLabel(label) + '来源'">
            <button
              type="button"
              class="sm"
              :class="{ active: isInheriting(key) }"
              :aria-pressed="isInheriting(key)"
              :disabled="busy"
              @click="setSceneMode(key, 'inherit')"
            >复用管理员配置</button>
            <button
              type="button"
              class="sm"
              :class="{ active: !isInheriting(key) }"
              :aria-pressed="!isInheriting(key)"
              :disabled="busy"
              @click="setSceneMode(key, 'override')"
            >使用我的模型</button>
          </div>
        </header>
        <p v-if="schedulerRoles[key]" class="hint">{{ schedulerRoles[key][1] }}</p>
        <p v-else-if="key === 'lightweight'" class="hint">新任务与沟通会话从这里起步；留空则无法运行。</p>
        <p v-else-if="key === 'computer'" class="hint">仅显示支持图片的模型；留空则无法启动浏览器执行。</p>
        <p v-else-if="key === 'ui_polish'" class="hint">可选：用于前端界面样式、布局与视觉调优/核验（仅显示支持图片的模型）；留空时依次尝试支持图片的主执行模型、沟通与任务起步模型、浏览器模型。</p>

        <template v-if="isInheriting(key)">
          <p v-if="adminSceneReady[key] === true" class="opaque-status ok">
            <Icon name="check" :size="14" />
            <span>已复用管理员配置（可用）· 管理员具体服务商、模型与密钥不可见</span>
          </p>
          <p v-else-if="adminSceneReady[key] === false" class="opaque-status warn">
            <Icon name="alert" :size="14" />
            <span>{{ schedulerRoles[key]?.[2] || "管理员暂未配置此场景（暂不可用，可切换为「使用我的模型」）" }}</span>
          </p>
          <p v-else class="opaque-status">
            <Icon name="lock" :size="14" />
            <span>已复用管理员配置 · 管理员具体服务商、模型与密钥不可见</span>
          </p>
        </template>

        <template v-else>
          <div v-if="personal && !entries.length" class="personal-empty-models">
            <span class="hint">{{ schedulerRoles[key] ? "你还没有配置个人服务商模型；此角色留空时按默认规则回退，也可添加个人服务商或切回「复用管理员配置」。" : "你还没有配置个人服务商模型。请先添加个人服务商并获取模型，或切回「复用管理员配置」。" }}</span>
            <button type="button" class="sm" @click="emit('open-providers')"><Icon name="server" :size="13" />前往「我的服务商」</button>
          </div>
          <template v-else>
            <ol class="scene-rows">
              <li v-for="(selection, n) in choices[key]" :key="n" class="scene-row">
                <span class="scene-rank">{{ n + 1 }}</span>
                <div class="model-picker">
                  <input v-model="selection.query" type="search" :aria-label="'搜索' + modelLabel(label) + (n + 1)" placeholder="搜索模型名称或 ID" />
                  <select :value="selection.model" :aria-label="modelLabel(label) + (n + 1)" @change="setModel(key, n, $event.target.value)">
                    <option value="">选择模型</option>
                    <option v-if="selection.model && !matchingEntries(key, selection.query).some((m) => m.id === selection.model)" :value="selection.model">{{ selectedLabel(key, selection.model) }}</option>
                    <option v-if="selection.query && !matchingEntries(key, selection.query).length" disabled>没有匹配的模型</option>
                    <option v-for="m in matchingEntries(key, selection.query)" :key="m.id" :value="m.id">{{ m.name }}</option>
                  </select>
                </div>
                <span class="row-actions">
                  <button type="button" class="icon sm" :disabled="n === 0" :aria-label="'上移' + modelLabel(label)" @click="move(key, n, -1)"><Icon name="down" :size="14" class="flip" /></button>
                  <button type="button" class="icon sm" :disabled="n === choices[key].length - 1" :aria-label="'下移' + modelLabel(label)" @click="move(key, n, 1)"><Icon name="down" :size="14" /></button>
                  <button type="button" class="icon sm" :aria-label="'移除' + modelLabel(label)" @click="choices[key].splice(n, 1)"><Icon name="close" :size="14" /></button>
                </span>
              </li>
            </ol>
            <button v-if="choices[key].length < maxSceneModels(key)" type="button" class="sm ghost add-model" @click="choices[key].push({ model: '' })"><Icon name="plus" :size="14" />{{ choices[key].length ? "备用模型" : "选择模型" }}</button>
          </template>
        </template>
        <details v-if="key === 'lightweight'" class="chat-budget-option">
          <summary>沟通会话压缩预算</summary>
          <template v-if="!personal">
            <label class="budget-field">
              <span>上下文预算</span>
              <input
                v-model="chatBudgetInput"
                type="text"
                aria-label="沟通会话上下文预算"
                placeholder="如 128K 或 128000"
                :aria-invalid="parseValidChatBudget(chatBudgetInput) === null"
                @blur="normalizeChatBudgetInput"
              />
            </label>
            <p class="hint">仅用于热心市民私聊和群聊的历史上下文压缩。较小的预算有助于降低长会话响应延迟，但会更早压缩历史内容。默认 128K（最小 16K），不超过模型实际窗口。</p>
          </template>
          <p v-else-if="reuseAdmin" class="hint">当前随管理员配置（{{ adminChatBudgetLabel }}）。切换为自定义配置后可单独调整沟通会话压缩预算。</p>
          <template v-else>
            <label class="budget-inherit"><input type="checkbox" :checked="inheritChatBudget" aria-label="沟通会话压缩预算跟随管理员" @change="toggleInheritChatBudget($event.target.checked)" /> 跟随管理员（当前 {{ adminChatBudgetLabel }}）</label>
            <label class="budget-field">
              <span>上下文预算</span>
              <input
                v-model="chatBudgetInput"
                type="text"
                aria-label="沟通会话上下文预算"
                placeholder="如 128K 或 128000"
                :disabled="inheritChatBudget"
                :aria-invalid="!inheritChatBudget && parseValidChatBudget(chatBudgetInput) === null"
                @blur="normalizeChatBudgetInput"
              />
            </label>
            <p class="hint">仅用于热心市民私聊和群聊的历史上下文压缩，不影响任务主控与子阶段专家窗口（最小 16K）。</p>
          </template>
        </details>
        <details v-if="key === 'scheduler_main'" class="cli-option">
          <summary>外部编码 CLI（可选）</summary>
          <template v-if="!personal">
            <label>编码工具 <select v-model="executor" aria-label="外部编码 CLI"><option value="model">不使用，由主控实现</option><option value="codex">Codex CLI</option><option value="antigravity">Antigravity CLI</option></select></label>
            <p class="hint">选择后可在工作区所在端调用已安装并登录的 CLI。它只负责实现，不替换主执行模型、规划器或验证器。</p>
          </template>
          <p v-else-if="reuseAdmin" class="hint">当前随管理员配置。切换为自定义配置后可单独停用外部 CLI。</p>
          <label v-else><input type="checkbox" v-model="inheritCli" /> 允许使用管理员配置的外部 CLI</label>
        </details>
      </article>
    </div>
  </section>
</template>
<style scoped>
.cli-option, .chat-budget-option { margin-top: 10px; }
.cli-option summary, .chat-budget-option summary { cursor: pointer; }
.cli-option[open] summary, .chat-budget-option[open] summary { margin-bottom: 8px; }
.chat-budget-option .budget-inherit { display: inline-flex; align-items: center; gap: 6px; margin-bottom: 8px; }
.chat-budget-option .budget-field { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
.chat-budget-option .budget-field input { width: 140px; max-width: 100%; min-width: 0; box-sizing: border-box; }
.callout { margin-bottom: 14px; }
.reuse-banner { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin-bottom: 14px; padding: 12px 14px; border: 1px solid var(--border); border-radius: var(--r-lg); background: var(--surface-2); }
.reuse-banner.ok { border-color: color-mix(in srgb, var(--ok) 35%, var(--border)); background: color-mix(in srgb, var(--ok-soft) 55%, var(--surface)); }
.reuse-banner.custom { border-color: color-mix(in srgb, var(--accent) 30%, var(--border)); background: color-mix(in srgb, var(--accent-soft) 40%, var(--surface)); }
.reuse-banner-copy { display: flex; align-items: flex-start; gap: 10px; flex: 1 1 280px; min-width: 0; }
.reuse-banner-icon { display: grid; place-items: center; flex: none; width: 28px; height: 28px; border-radius: 50%; background: var(--surface); color: var(--accent); }
.reuse-banner.ok .reuse-banner-icon { color: var(--ok); }
.reuse-banner-copy strong { display: block; font-size: 13px; margin-bottom: 2px; }
.reuse-banner-actions { display: flex; gap: 6px; flex: none; }
.scene-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; }
.scene-item { display: grid; align-content: start; gap: 8px; min-width: 0; padding: 14px; border: 1px solid var(--border); border-radius: var(--r-lg); background: var(--surface-2); }
.scene-item header { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.scene-title { display: flex; align-items: baseline; gap: 8px; }
.scene-item h4 { font-size: 13px; }
.mode-switch { display: inline-flex; padding: 2px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); gap: 2px; }
.mode-switch button { min-height: 26px; padding: 0 10px; border: 0; background: transparent; color: var(--text-2); font-size: 11.5px; font-weight: 500; }
.mode-switch button.active { background: var(--accent-soft); color: var(--accent-text); font-weight: 600; }
.opaque-status { display: flex; align-items: center; gap: 8px; margin: 2px 0 0; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); color: var(--text-2); font-size: 12px; }
.opaque-status.ok { border-color: color-mix(in srgb, var(--ok) 30%, var(--border)); color: var(--ok); }
.opaque-status.warn { border-color: var(--warn-border); background: var(--warn-soft); color: var(--warn); }
.personal-empty-models { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 10px 12px; border: 1px dashed var(--border); border-radius: var(--r-md); background: var(--surface); }
.scene-rows { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.scene-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.scene-rank { display: grid; place-items: center; flex: none; width: 20px; height: 20px; border-radius: 50%; background: var(--surface-3); color: var(--muted); font-size: 11px; font-weight: 600; }
.model-picker { display: flex; flex: 1 1 250px; gap: 6px; min-width: 0; }
.model-picker input { flex: 1 1 120px; width: 0; min-width: 0; }
.model-picker select { flex: 2 1 200px; min-width: 0; background-color: var(--input-bg, var(--surface)); }
.row-actions { display: flex; flex: none; }
.row-actions .icon { color: var(--muted); }
.flip { transform: rotate(180deg); }
.add-model { justify-self: start; color: var(--accent-text); }
@media (max-width: 767px) {
  .scene-item { padding: 12px; }
  .scene-row { flex-wrap: wrap; }
  .model-picker { flex-basis: calc(100% - 26px); }
}
</style>
