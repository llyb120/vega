<script setup vapor>
import { computed, nextTick, ref } from "vue";
import { formatBeijing } from "../../shared/time";
import MessageText from "./MessageText.vue";

const props = defineProps({ task: Object, readonly: Boolean, act: Function, standalone: Boolean, archiveBase: String });
const latest = computed(() => props.task.requirementHistory?.at(-1));
const allVersions = computed(() => [...(props.task.requirementHistory || [])].reverse());
const totalVersionCount = computed(() => Math.max(props.task.requirementHistory?.length || 0, latest.value?.version || 0));
const chosen = ref(0);
const snapshot = computed(() => props.task.requirementHistory?.find(v => v.version === chosen.value) || latest.value);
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
async function edit() {
  chosen.value = 0;
  editing.value = true;
  feedback.value = "";
  await nextTick();
  input.value?.focus();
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
    <header class="requirements-head">
      <strong>需求理解</strong>
      <small>共 {{ totalVersionCount }} 版</small>
      <small v-if="updating" class="status-pill">正在更新</small>
      <small v-else-if="latest.question && task.status === 'waiting'" class="waiting-note">等待选择</small>
      <button v-if="editable && !editing" type="button" class="sm ghost correct head-correct" @click="edit">纠正理解</button>
    </header>
    <div v-if="(editing && (editable || sending)) || feedback" class="standalone-editor">
      <form v-if="editing && (editable || sending)" class="standalone-form" @submit.prevent="send">
        <textarea ref="input" v-model="draft" rows="3" maxlength="8000" aria-label="纠正需求理解" :disabled="sending"
          placeholder="哪里理解错了？补充后将继续当前任务并生成新版本。" />
        <div><button type="button" class="sm ghost" :disabled="sending" @click="editing = false">取消</button>
          <button class="sm primary" :disabled="sending || !draft.trim()">补充到原任务</button></div>
      </form>
      <span v-if="feedback" role="status">{{ feedback }}</span>
    </div>
    <ol class="version-list">
      <li v-for="ver in allVersions" :key="ver.version" class="version-card" :class="{ current: ver.version === latest.version }" :data-version="ver.version">
        <div class="version-card-head">
          <span class="version-pill">V{{ ver.version }}</span>
          <strong>需求理解 · V{{ ver.version }}</strong>
          <span v-if="ver.version === latest.version" class="latest-tag">最新</span>
          <time class="version-time">{{ formatBeijing(ver.at) }}</time>
        </div>
        <dl class="version-fields">
          <template v-for="field in fields" :key="field[0]">
            <div v-if="ver[field[0]]"><dt>{{ field[1] }}</dt><dd><MessageText :text="ver[field[0]]" :archive-base="archiveBase" /></dd></div>
          </template>
        </dl>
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
.requirements.standalone { display: grid; gap: 12px; margin-top: 0; border: 0; border-radius: 0; background: transparent; }
.requirements-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.requirements-head strong { font-size: 13px; font-weight: 600; }
.head-correct { margin-left: auto; }
.status-pill { padding: 1px 7px; border-radius: 999px; background: var(--accent-soft); color: var(--accent-text); }
.waiting-note { padding: 1px 7px; border-radius: 999px; background: var(--warn-soft); color: var(--warn); }
.standalone-editor { padding: 12px; border: 1px solid var(--line, var(--border)); border-radius: 10px; background: var(--surface); }
.standalone-form { margin: 0; }
.standalone-editor [role=status] { margin-top: 6px; }
.standalone-form + [role=status] { margin-top: 8px; }
.version-list { display: grid; gap: 12px; margin: 0; padding: 0; list-style: none; }
.version-card { padding: 12px 14px; border: 1px solid var(--line, var(--border)); border-radius: 10px; background: var(--surface); min-width: 0; }
.version-card.current { border-color: color-mix(in srgb, var(--accent) 38%, var(--line, var(--border))); }
.version-card-head { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; padding-bottom: 9px; margin-bottom: 10px; border-bottom: 1px solid var(--line, var(--border)); }
.version-card-head strong { font-size: 13px; font-weight: 600; }
.version-pill { display: inline-flex; align-items: center; justify-content: center; min-width: 24px; height: 19px; padding: 0 6px; border-radius: 999px; background: var(--surface-2); color: var(--accent-text, var(--accent)); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
.latest-tag { padding: 1px 6px; border-radius: 999px; background: var(--accent-soft); color: var(--accent-text, var(--accent)); font-size: 11px; font-weight: 600; }
.version-time { margin-left: auto; color: var(--muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.version-fields { margin: 0; }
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
</style>
