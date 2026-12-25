<script setup vapor>
import { computed, nextTick, ref, watch } from "vue";
import { formatBeijing } from "../../shared/time";
import { shortTime } from "./task-status.js";
import { diffDeliveryText } from "./delivery-diff.js";
import Icon from "./Icon.vue";
import MessageText from "./MessageText.vue";

const props = defineProps({ task: Object, readonly: Boolean, act: Function, standalone: Boolean, archiveBase: String });
const orderedAsc = computed(() => [...(props.task.requirementHistory || [])].sort((a, b) => (a.version || 0) - (b.version || 0)));
const latest = computed(() => orderedAsc.value.at(-1));
const rows = computed(() => orderedAsc.value.map((version, i, list) => ({
  version,
  previous: i > 0 ? list[i - 1] : null,
  isLatest: version.version === list.at(-1)?.version,
})).reverse());
const totalVersionCount = computed(() => Math.max(orderedAsc.value.length, latest.value?.version || 0));
const chosen = ref(0);
const snapshot = computed(() => orderedAsc.value.find(v => v.version === chosen.value) || latest.value);
const current = computed(() => snapshot.value?.version === latest.value?.version);
const updating = computed(() => latest.value?.revision !== (props.task.revision || 0) || props.task.supplementPending);
const editable = computed(() => props.act && !props.readonly && props.task.canControl !== false &&
  ["running", "queued", "recovering", "deferred"].includes(props.task.status));
const editing = ref(false), sending = ref(false), draft = ref(""), feedback = ref(""), input = ref(null);
const fields = [
  ["change", "本次调整"], ["goal", "目标"], ["finding", "现场与判断"],
  ["acceptance", "预期效果"], ["counterexample", "容易漏掉"], ["constraints", "明确限制"], ["assumptions", "暂定假设"],
  ["preview", "计划先展示"], ["question", "需要决定"],
];

// Standalone timeline mode (like DeliveryVersions): newest version is on top and expanded by default.
const panelModes = ref({});
watch(() => latest.value?.version, (ver, prev) => {
  if (!ver) return;
  if (!prev || !(ver in panelModes.value)) {
    const next = { ...panelModes.value, [ver]: "body" };
    if (prev && prev !== ver && panelModes.value[prev] === "body") delete next[prev];
    panelModes.value = next;
  }
}, { immediate: true });

function activeMode(ver) {
  return panelModes.value[ver] || "";
}
function toggleMode(ver, mode) {
  const cur = activeMode(ver);
  const next = { ...panelModes.value };
  if (cur === mode) delete next[ver];
  else next[ver] = mode;
  panelModes.value = next;
}
function versionPlainText(ver) {
  if (!ver) return "";
  return fields
    .filter(([key]) => ver[key])
    .map(([key, label]) => `【${label}】\n${String(ver[key]).trim()}`)
    .join("\n\n");
}
function rowDiff(row) {
  if (!row?.previous) return null;
  return diffDeliveryText(versionPlainText(row.previous), versionPlainText(row.version));
}

async function edit() {
  chosen.value = 0;
  editing.value = true;
  feedback.value = "";
  await nextTick();
  // The standalone latest-version editor lives in a v-for; Vue may
  // expose its template ref as an array rather than as a single element.
  const target = Array.isArray(input.value) ? input.value.find(el => el?.isConnected) : input.value;
  target?.focus();
}
async function send() {
  if (sending.value || !editable.value || !draft.value.trim()) return;
  sending.value = true;
  try {
    const ok = await props.act("resume", draft.value.trim());
    if (ok === false) {
      feedback.value = "未送达，请重试。";
      return;
    }
    editing.value = false;
    draft.value = "";
    feedback.value = "已补充到原任务";
  } catch {
    feedback.value = "未送达，请重试。";
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <section v-if="latest && standalone" class="requirements standalone" aria-label="需求理解版本列表">
    <header class="versions-heading">
      <Icon name="layers" :size="16" />
      <h3>需求理解</h3>
      <span>共 {{ totalVersionCount }} 版</span>
    </header>
    <ol class="version-list">
      <li v-for="row in rows" :key="row.version.version" class="version-entry version-card" :class="{ current: row.isLatest }" :data-version="row.version.version">
        <div class="entry-header">
          <div class="version-identity">
            <span class="version-number">V{{ row.version.version }}</span>
            <strong>{{ row.isLatest ? (row.version.version === 1 ? '初版理解' : '最新理解') : (row.version.version === 1 ? '初版理解' : '修订理解') }}</strong>
            <span v-if="row.isLatest && updating" class="version-status reviewing">正在更新</span>
            <span v-else-if="row.isLatest && row.version.question && task.status === 'waiting'" class="version-status waiting">等待选择</span>
            <span v-else-if="row.isLatest" class="version-status latest">当前生效</span>
          </div>
          <div class="version-meta">
            <time v-if="row.version.at" :title="formatBeijing(row.version.at)">{{ shortTime(row.version.at) }}</time>
          </div>
        </div>
        <div class="version-actions">
          <button type="button" class="sm" :aria-expanded="activeMode(row.version.version) === 'body'" @click="toggleMode(row.version.version, 'body')">
            {{ activeMode(row.version.version) === 'body' ? '收起内容' : '查看内容' }}
          </button>
          <button type="button" class="sm ghost" :disabled="!row.previous" :aria-expanded="activeMode(row.version.version) === 'diff'" @click="toggleMode(row.version.version, 'diff')">
            {{ !row.previous ? (row.version.version === 1 ? '首版无上一版' : '上一版不可用') : activeMode(row.version.version) === 'diff' ? '收起对比' : '与上一版对比' }}
          </button>
          <button v-if="row.isLatest && editable && !editing" type="button" class="sm ghost correct" @click="edit">纠正理解</button>
        </div>
        <div v-if="row.isLatest && ((editing && (editable || sending)) || feedback)" class="standalone-editor">
          <form v-if="editing && (editable || sending)" class="standalone-form" @submit.prevent="send">
            <textarea ref="input" v-model="draft" rows="3" maxlength="8000" aria-label="纠正需求理解" :disabled="sending"
              placeholder="哪里理解错了？补充后将继续当前任务并生成新版本。" />
            <div><button type="button" class="sm ghost" :disabled="sending" @click="editing = false">取消</button>
              <button class="sm primary" :disabled="sending || !draft.trim()">补充到原任务</button></div>
          </form>
          <span v-if="feedback" role="status">{{ feedback }}</span>
        </div>
        <div v-if="activeMode(row.version.version) === 'body'" class="version-panel">
          <dl class="version-fields">
            <template v-for="field in fields" :key="field[0]">
              <div v-if="row.version[field[0]]"><dt>{{ field[1] }}</dt><dd><MessageText :text="row.version[field[0]]" :archive-base="archiveBase" /></dd></div>
            </template>
          </dl>
        </div>
        <div v-else-if="activeMode(row.version.version) === 'diff' && row.previous" class="version-panel">
          <template v-if="rowDiff(row)">
            <div class="diff-summary">
              <strong>V{{ row.previous.version }} → V{{ row.version.version }}</strong>
              <template v-if="rowDiff(row).changed"><span class="add-count">新增 {{ rowDiff(row).added }} 行</span><span class="remove-count">删去 {{ rowDiff(row).removed }} 行</span></template>
              <span v-else>内容无变化</span>
            </div>
            <div v-if="rowDiff(row).changed" class="diff-body">
              <template v-for="(line, i) in rowDiff(row).rows" :key="i">
                <div v-if="line.type === 'skip'" class="diff-skip">省略 {{ line.count }} 行相同内容</div>
                <div v-else :class="['diff-line', line.type]">
                  <span class="line-number" aria-hidden="true">{{ line.oldLine }}</span><span class="line-number" aria-hidden="true">{{ line.newLine }}</span>
                  <span class="line-sign">{{ line.type === 'add' ? '+' : line.type === 'remove' ? '−' : '' }}</span>
                  <span class="line-text"><span v-for="(part, j) in line.parts" :key="j" :class="{ changed: part.changed }">{{ part.text }}</span></span>
                </div>
              </template>
            </div>
          </template>
        </div>
      </li>
    </ol>
  </section>
  <details v-else-if="latest" class="requirements">
    <summary>需求理解 <span class="version">V{{ latest.version }}</span>
      <small v-if="updating">正在更新</small>
      <small v-else-if="latest.question && task.status === 'waiting'">等待选择</small>
    </summary>
    <div v-if="snapshot" class="understanding">
      <nav v-if="task.requirementHistory.length > 1" aria-label="需求版本">
        <button v-for="v in task.requirementHistory" :key="v.version" type="button"
          class="sm ghost" :aria-pressed="snapshot.version === v.version" @click="chosen = v.version; feedback = ''">
          V{{ v.version }}{{ v.version === latest.version ? ' · 最新' : '' }}
        </button>
      </nav>
      <small>{{ formatBeijing(snapshot.at) }} · {{ current ? 'AI 对任务的理解' : '历史版本' }}</small>
      <dl>
        <template v-for="field in fields" :key="field[0]">
          <div v-if="snapshot[field[0]]"><dt>{{ field[1] }}</dt><dd><MessageText :text="snapshot[field[0]]" :archive-base="archiveBase" /></dd></div>
        </template>
      </dl>
      <button v-if="editable && current && !editing" type="button" class="sm ghost correct" @click="edit">纠正理解</button>
      <form v-if="current && editing && (editable || sending)" @submit.prevent="send">
        <textarea ref="input" v-model="draft" rows="3" maxlength="8000" aria-label="纠正需求理解" :disabled="sending"
          placeholder="哪里理解错了？补充后将继续当前任务。" />
        <div><button type="button" class="sm ghost" :disabled="sending" @click="editing = false">取消</button>
          <button class="sm primary" :disabled="sending || !draft.trim()">补充到原任务</button></div>
      </form>
      <span v-if="feedback" role="status">{{ feedback }}</span>
    </div>
  </details>
</template>

<style scoped>
.requirements { margin-top: 10px; border: 1px solid var(--line, var(--border)); border-radius: 10px; font-size: 13px; font-weight: 400; background: var(--surface); min-width: 0; }
.requirements.standalone { min-width: 0; margin-top: 4px; border: 0; border-radius: 0; background: transparent; color: var(--text); }
.versions-heading, .entry-header, .version-identity, .version-meta, .version-actions, .diff-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; }
.versions-heading { gap: 6px; margin-bottom: 10px; }
.versions-heading > :deep(svg) { color: var(--accent-text); }
.versions-heading h3 { margin: 0; font-size: 14px; }
.versions-heading > span { margin-left: auto; color: var(--text-2); font-size: 12px; }
.version-list { margin: 0; padding: 0; list-style: none; }
.version-entry { position: relative; margin-left: 4px; padding: 0 0 13px 15px; border-left: 1px solid var(--border-strong); min-width: 0; }
.version-entry:last-child { border-left-color: transparent; padding-bottom: 0; }
.version-entry::before { content: ''; position: absolute; top: 7px; left: -4px; width: 7px; height: 7px; border: 1px solid var(--border-strong); border-radius: 50%; background: var(--surface); }
.version-entry:first-child::before { border-color: var(--accent); background: var(--accent); }
.entry-header { justify-content: space-between; }
.version-identity { gap: 5px 8px; font-size: 13px; }
.version-number { color: var(--accent-text); font: 600 12px var(--mono); }
.version-status { padding: 1px 6px; border-radius: var(--r-sm); background: var(--surface-2); color: var(--text-2); font-size: 11px; }
.version-status.latest, .version-status.reviewing { background: var(--accent-soft); color: var(--accent-text); }
.version-status.waiting { background: var(--warn-soft); color: var(--warn); }
.version-meta { gap: 3px 8px; color: var(--text-2); font-size: 11px; font-variant-numeric: tabular-nums; }
.version-actions { margin-top: 6px; gap: 4px; }
.version-actions button[aria-expanded='true'] { color: var(--accent-text); border-color: var(--accent); background: var(--accent-softer); }
.standalone-editor { margin-top: 8px; padding: 10px 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); }
.standalone-form { margin: 0; }
.standalone-editor [role=status] { margin-top: 6px; }
.version-panel { margin-top: 8px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); overflow: hidden; }
.version-fields { margin: 0; padding: 12px 14px; }
.diff-summary { padding: 8px 10px; color: var(--text-2); font-size: 12px; }
.add-count { color: var(--ok); }
.remove-count { color: var(--danger); }
.diff-body { max-height: min(55vh, 36rem); overflow: auto; border-top: 1px solid var(--border); font: 12px/1.65 var(--mono); scrollbar-width: thin; }
.diff-line { display: grid; grid-template-columns: 3ch 3ch 1ch minmax(0, 1fr); gap: 6px; padding: 1px 8px; }
.diff-line.add { background: var(--ok-soft); }
.diff-line.remove { background: var(--danger-soft); }
.line-number, .line-sign { color: var(--text-2); text-align: right; user-select: none; }
.add .line-sign { color: var(--ok); }
.remove .line-sign { color: var(--danger); }
.line-text { white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; }
.add .changed { background: color-mix(in srgb, var(--ok) 22%, transparent); }
.remove .changed { background: color-mix(in srgb, var(--danger) 20%, transparent); }
.diff-skip { padding: 2px 8px; color: var(--text-2); background: var(--surface-2); font: 11px/1.6 var(--font); }
summary { padding: 10px 12px; cursor: pointer; font-weight: 600; }
small, [role=status] { font-weight: 400; color: var(--muted); font-size: 12px; }
.version { color: var(--accent); margin-inline: 4px; font-variant-numeric: tabular-nums; }
.understanding { padding: 0 12px 12px; }
nav, form div { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
nav button[aria-pressed=true] { color: var(--accent); border-color: currentColor; }
dl { display: grid; gap: 9px; margin: 10px 0; }
dl div { display: grid; gap: 2px; }
dt { color: var(--muted); font-size: 12px; }
dd { margin: 0; overflow-wrap: anywhere; }
dd :deep(.markdown) { font-size: inherit; }
form textarea { display: block; width: 100%; resize: vertical; margin-bottom: 8px; box-sizing: border-box; }
form div { justify-content: flex-end; margin: 0; }
[role=status] { display: block; margin-top: 8px; }
@media (max-width: 540px) {
  .entry-header { align-items: flex-start; gap: 2px 8px; }
  .version-actions button { min-height: 32px; }
  .diff-line { gap: 3px; padding-inline: 4px; }
}
</style>
