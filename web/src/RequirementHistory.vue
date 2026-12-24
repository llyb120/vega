<script setup vapor>
import { computed, nextTick, ref } from "vue";
import { formatBeijing } from "../../shared/time";
import MessageText from "./MessageText.vue";

const props = defineProps({ task: Object, readonly: Boolean, act: Function, standalone: Boolean, archiveBase: String });
const latest = computed(() => props.task.requirementHistory?.at(-1));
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
  <section v-if="latest && standalone" class="requirements standalone" aria-label="需求理解">
    <div class="requirements-head">
      <strong>需求理解 <span class="version">V{{ latest.version }}</span></strong>
      <small v-if="updating">正在更新</small>
      <small v-else-if="latest.question && task.status === 'waiting'" class="waiting-note">等待选择</small>
      <button v-if="editable && current && !editing" type="button" class="sm ghost correct head-correct" @click="edit">纠正理解</button>
    </div>
    <div v-if="snapshot" class="understanding">
      <nav v-if="task.requirementHistory.length > 1" aria-label="需求版本">
        <button v-for="v in task.requirementHistory" :key="v.version" type="button"
          class="sm ghost" :aria-pressed="snapshot.version === v.version" @click="chosen = v.version; feedback = ''">
          V{{ v.version }}{{ v.version === latest.version ? ' · 最新' : '' }}
        </button>
      </nav>
      <small>{{ formatBeijing(snapshot.at) }} · {{ current ? 'AI 对任务的理解' : '历史版本' }}</small>
      <form v-if="current && editing && (editable || sending)" class="standalone-form" @submit.prevent="send">
        <textarea ref="input" v-model="draft" rows="3" maxlength="8000" aria-label="纠正需求理解" :disabled="sending"
          placeholder="哪里理解错了？补充后将继续当前任务。" />
        <div><button type="button" class="sm ghost" :disabled="sending" @click="editing = false">取消</button>
          <button class="sm primary" :disabled="sending || !draft.trim()">补充到原任务</button></div>
      </form>
      <span v-if="feedback" role="status">{{ feedback }}</span>
      <dl>
        <template v-for="field in fields" :key="field[0]">
          <div v-if="snapshot[field[0]]"><dt>{{ field[1] }}</dt><dd><MessageText :text="snapshot[field[0]]" :archive-base="archiveBase" /></dd></div>
        </template>
      </dl>
    </div>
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
.requirements.standalone { margin-top: 0; }
.requirements-head { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding: 10px 12px; border-bottom: 1px solid var(--line, var(--border)); }
.requirements-head strong { font-weight: 600; }
.head-correct { margin-left: auto; }
.waiting-note { color: var(--warn); }
.requirements.standalone .understanding { padding: 12px; }
.standalone-form { margin-top: 10px; }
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
