<script setup vapor>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { annotationDocument, artifactLabel, DELIVERY, MAX_COMMENT, MAX_COMMENTS, MAX_QUOTE } from "../../shared/artifact-annotations";
import Icon from "./Icon.vue";
import ImageRegionEditor from "./ImageRegionEditor.vue";

const props = defineProps({ task: Object, targets: Array, initialImage: Object, employeeId: String, readonly: Boolean, act: Function, saveOnly:Boolean, allowSave:Boolean, sourceLabel:String });
const emit = defineEmits(["close", "submitted"]);
const modal = ref(null), body = ref(null), input = ref(null), paper = ref(null);
const target = ref(props.targets.at(-1));
const imageIndex = ref(-1);
const doc = computed(() => annotationDocument(props.task, target.value, props.employeeId));
const image = computed(() => doc.value.images[imageIndex.value]);
const saved = computed(() => props.task.artifactReviews?.find(item => item.target === target.value));
const notes = ref([]), version = ref(0), draft = ref(null), comment = ref(""), nextTask = ref("");
const busy = ref(false), error = ref(""), selected = ref(-1);
const report = computed(() => target.value === DELIVERY);
const done = computed(() => props.task.status === "done");
const dirty = computed(() => !!comment.value.trim() || !!nextTask.value.trim() ||
  JSON.stringify(notes.value) !== JSON.stringify(saved.value?.notes || []));
const ready = computed(() => !busy.value && notes.value.length && !comment.value.trim());
const clearing = computed(() => (report.value||props.allowSave||props.saveOnly) && !!saved.value?.notes.length && !notes.value.length);
const canSave = computed(() => !busy.value && !comment.value.trim() && !nextTask.value.trim() && (ready.value || clearing.value));
const highlights = globalThis.CSS?.highlights;

function load() {
  imageIndex.value = -1;
  version.value = saved.value?.version || 0;
  notes.value = (saved.value?.notes || []).map(note => ({ ...note }));
  selected.value = -1;
  cancelDraft();
  if (paper.value) paper.value.scrollTop = 0;
}
function cancelDraft() {
  draft.value = null;
  comment.value = "";
  error.value = "";
}
function showImage(index) {
  if (busy.value || !doc.value.images[index]) return;
  if (comment.value.trim()) { error.value = "请先添加或取消正在编辑的批注。"; return; }
  window.getSelection()?.removeAllRanges();
  cancelDraft();
  imageIndex.value = index;
}
function openInitialImage(request) {
  // One card may combine several versions. Resolve against the original, unmerged documents.
  for (const item of [...props.targets].reverse()) {
    const source = item === target.value ? doc.value : annotationDocument(props.task, item, props.employeeId);
    const index = source.images.findIndex(img => img.url === request.url &&
      (img.asset !== undefined) === !!request.file && (!request.label || img.label.trim().slice(0, 160) === request.label.trim().slice(0, 160)));
    if (index !== -1) {
      target.value = item;
      showImage(index);
      return;
    }
  }
  error.value = "当前产物中未找到这张图片，请从原文重新选择。";
}
function openInline(event) {
  const index = event.target.closest?.("img[data-review-image]")?.dataset.reviewImage;
  if (index === undefined) return;
  event.preventDefault();
  showImage(Number(index));
}
function backToText() {
  if (busy.value || comment.value.trim()) return;
  cancelDraft();
  imageIndex.value = -1;
}
function chooseRegion(region) {
  if (props.readonly || busy.value || comment.value.trim()) return;
  draft.value = { start: 0, quote: image.value.label, region };
  error.value = "";
  nextTick(() => input.value?.focus({ preventScroll: true }));
}
function jumpToNote(index) {
  locate(index);
  nextTick(() => modal.value?.querySelectorAll(".note")[index]?.scrollIntoView({ block: "center", inline: "nearest" }));
}
function close() {
  if (busy.value || (dirty.value && !confirm("放弃尚未提交的批注和任务说明？"))) return;
  emit("close");
}
function capture() {
  if (image.value || props.readonly || busy.value || !body.value || comment.value.trim()) return;
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  if (!body.value.contains(range.commonAncestorContainer)) return;
  const text = range.toString(), quote = text.trim();
  if (!quote) return;
  if (quote.length > MAX_QUOTE) {
    draft.value = null;
    error.value = `每次最多选择 ${MAX_QUOTE} 个字符，请缩小选区。`;
    return;
  }
  const before = document.createRange();
  before.selectNodeContents(body.value);
  before.setEnd(range.startContainer, range.startOffset);
  draft.value = { start: before.toString().length + text.indexOf(quote), quote };
  error.value = "";
}
function pickAsset(asset) {
  draft.value = { start: 0, quote: doc.value.assets[asset].label, asset };
  error.value = "";
  nextTick(() => input.value?.focus());
}
function add() {
  if (!draft.value || !comment.value.trim() || notes.value.length >= MAX_COMMENTS) return;
  notes.value.push({ ...draft.value, comment: comment.value.trim() });
  selected.value = notes.value.length - 1;
  window.getSelection()?.removeAllRanges();
  cancelDraft();
}
function anchor(note) {
  if (note.region || note.asset !== undefined || !body.value) return;
  const walker = document.createTreeWalker(body.value, NodeFilter.SHOW_TEXT);
  const range = document.createRange(), end = note.start + note.quote.length;
  let offset = 0, node;
  while ((node = walker.nextNode())) {
    const next = offset + node.length;
    if (offset <= note.start && note.start < next) range.setStart(node, note.start - offset);
    if (end <= next) {
      range.setEnd(node, end - offset);
      return range.toString() === note.quote ? range : undefined;
    }
    offset = next;
  }
}
function paint() {
  if (!highlights) return;
  const ranges = notes.value.map(anchor);
  const active = draft.value ? anchor(draft.value) : ranges[selected.value];
  highlights.set("vega-notes", new Highlight(...ranges.filter(Boolean)));
  highlights.set("vega-focus", new Highlight(...(active ? [active] : [])));
}
function locate(index) {
  if (comment.value.trim() || busy.value) return;
  selected.value = index;
  const note = notes.value[index];
  if (note.region) {
    if (doc.value.images[note.region.image]?.key !== note.region.key) {
      error.value = "原图已变化，无法定位旧选区。";
      return;
    }
    showImage(note.region.image);
    return;
  }
  backToText();
  nextTick(() => locateText(note));
}
function locateText(note) {
  const range = anchor(note);
  if (range) {
    paper.value.scrollTop += range.getBoundingClientRect().top - paper.value.getBoundingClientRect().top - paper.value.clientHeight / 3;
    if (!highlights) {
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
    }
  } else if (note.asset !== undefined) paper.value.scrollTop = 0;
}
async function submit(mode) {
  if (props.readonly || !(mode === "save" ? canSave.value : ready.value)) return;
  if (notes.value.some(note => !note.comment.trim())) { error.value = "请填写批注内容或删除空白批注。"; return; }
  busy.value = true;
  error.value = "";
  try {
    const result = await props.act("annotate", {
      target: target.value, version: version.value, notes: notes.value,
      mode, next: done.value ? nextTask.value.trim() : "",
    });
    if (!result) throw new Error("未能提交批注，请检查任务状态后重试。");
    emit("submitted", result);
  } catch (e) { error.value = e.message || String(e); }
  finally { busy.value = false; }
}
watch(target, load, { immediate: true, flush: "sync" });
watch([notes, draft, selected, doc], paint, { deep: true, flush: "post" });
onMounted(() => {
  modal.value.showModal();
  if (props.initialImage) openInitialImage(props.initialImage);
  paint();
  document.addEventListener("selectionchange", capture);
});
onBeforeUnmount(() => {
  document.removeEventListener("selectionchange", capture);
  highlights?.delete("vega-notes");
  highlights?.delete("vega-focus");
  modal.value?.close();
});
</script>
<template>
  <dialog ref="modal" class="annotation-dialog" aria-label="产物批注" @cancel.prevent="image && !comment.trim() ? backToText() : close()" @keydown.esc.stop>
    <header>
      <Icon name="edit" :size="18" /><strong>产物批注</strong>
      <select v-if="targets.length > 1" v-model="target" aria-label="选择步骤产物" :disabled="dirty || busy">
        <option v-for="item in targets" :key="item" :value="item">{{ artifactLabel(task, item) }}</option>
      </select>
      <span v-else class="source">{{ sourceLabel || artifactLabel(task, target) }}</span>
      <button type="button" class="icon sm" aria-label="关闭批注" :disabled="busy" @click="close"><Icon name="close" :size="16" /></button>
    </header>
    <div class="review-grid">
      <ImageRegionEditor v-if="image" :key="imageIndex" :image="image" :index="imageIndex"
        :notes="notes" :selected="selected" :draft="draft" :readonly="readonly" :busy="busy" :locked="!!comment.trim()"
        @select="chooseRegion" @locate="jumpToNote" @back="backToText" />
      <div v-show="!image" ref="paper" class="paper">
        <div v-for="(asset, i) in doc.assets" :key="i" class="asset" :class="{ marked: draft?.asset === i || notes[selected]?.asset === i }">
          <button v-if="doc.images.some(img => img.asset === i)" type="button" class="sm region-link" :disabled="busy || !!comment.trim()"
            @click="showImage(doc.images.findIndex(img => img.asset === i))">
            <img :src="asset.url" alt="" loading="lazy" referrerpolicy="no-referrer">{{ readonly ? "查看区域" : "框选批注" }}
          </button>
          <a :href="asset.url" target="_blank" rel="noopener noreferrer">{{ asset.label }}</a>
          <button v-if="!readonly" type="button" class="sm" :disabled="busy || !!comment.trim()" @click="pickAsset(i)">批注此项</button>
        </div>
        <div ref="body" class="markdown markdown-body review-body" v-html="doc.html"
          @click="openInline" @keydown.enter="openInline" @keydown.space="openInline"></div>
      </div>
      <aside>
        <div class="note-head">批注 · {{ notes.length }}</div>
        <div v-if="!readonly" class="new-note">
          <div v-if="draft" class="selection">
            <blockquote>{{ draft.region ? "图片选区 · " : "" }}{{ draft.quote }}</blockquote>
            <button type="button" class="icon sm" aria-label="取消选区" :disabled="busy" @click="cancelDraft"><Icon name="close" :size="14" /></button>
          </div>
          <p v-else>{{ image ? "在图片上拖动框选，再写下修改意见。" : doc.images.length ? "选中文字、点击图片框选或选择附件添加批注。" : "选中正文中的文字或选择附件，即可添加批注。" }}</p>
          <textarea v-if="draft" ref="input" v-model="comment" rows="3" :maxlength="MAX_COMMENT" aria-label="批注内容" placeholder="写下修改意见…" :disabled="busy" @keydown.ctrl.enter.prevent="add" @keydown.meta.enter.prevent="add"></textarea>
          <button v-if="draft" type="button" class="sm primary" :disabled="busy || !comment.trim() || notes.length >= MAX_COMMENTS" @click="add">添加批注</button>
          <p v-if="notes.length >= MAX_COMMENTS">每份产物最多 {{ MAX_COMMENTS }} 条批注。</p>
        </div>
        <div class="note-list">
          <div v-for="(note, i) in notes" :key="i" class="note" :class="{ marked: selected === i }">
            <div class="selection">
              <button type="button" class="ghost sm excerpt" :title="note.region ? '定位图片选区' : '定位原文'" @click="locate(i)">{{ i + 1 }} · {{ note.region ? "图片选区 · " : "" }}{{ note.quote }}</button>
              <button v-if="!readonly" type="button" class="icon sm" aria-label="删除批注" :disabled="busy" @click="notes.splice(i, 1); selected = -1"><Icon name="trash" :size="14" /></button>
            </div>
            <p v-if="readonly">{{ note.comment }}</p>
            <textarea v-else v-model="note.comment" rows="2" :aria-label="'编辑批注 ' + (i + 1)" :maxlength="MAX_COMMENT" :disabled="busy" @focus="locate(i)"></textarea>
          </div>
        </div>
      </aside>
    </div>
    <p v-if="readonly && error" class="err" role="alert">{{ error }}</p>
    <footer v-if="!readonly">
      <p v-if="error" class="err" role="alert">{{ error }}</p>
      <input v-if="done && !saveOnly" v-model="nextTask" aria-label="补充要求或下一项任务" maxlength="4000"
        :placeholder="report ? '新任务补充要求（选填，留空则直接按批注执行）' : '补充要求或下一项任务（选填）'" :disabled="busy">
      <div class="review-actions">
        <p v-if="comment.trim()">请先添加或取消正在编辑的批注。</p>
        <p v-else-if="saveOnly">仅保存到这版原件，不会启动任务，也不会继承给其他版本。</p>
        <p v-else-if="clearing && !nextTask.trim()">保存后将清空此产物的批注，后续任务不再引用。</p>
        <p v-else-if="report">{{ nextTask.trim() ? "将在原任务链中开新任务。如需仅保存批注，请清空补充要求。" : "仅保存不会启动任务。下次在这条任务链开任务时，会自动引用最新批注。" }}</p>
        <p v-else>{{ done ? "原版保留。继续时若未填写任务，将在对话中引用此任务。" : "将在当前任务中执行。继续时保留原产物，后续使用前重读批注。" }}</p>
        <template v-if="saveOnly">
          <button type="button" class="primary" :disabled="!canSave" @click="submit('save')">仅保存批注</button>
        </template>
        <template v-else-if="report">
          <button type="button" :disabled="!canSave" @click="submit('save')">仅保存批注</button>
          <button type="button" class="primary" :disabled="!ready" @click="submit('follow_up')">{{ busy ? "提交中…" : "基于批注开新任务" }}</button>
        </template>
        <template v-else>
          <button v-if="allowSave" type="button" :disabled="!canSave" @click="submit('save')">仅保存批注</button>
          <button type="button" :disabled="!ready" @click="submit('regenerate')">交还重新生成</button>
          <button type="button" class="primary" :disabled="!ready" @click="submit('continue')">{{ busy ? "提交中…" : "带批注继续" }}</button>
        </template>
      </div>
    </footer>
  </dialog>
</template>
<style scoped>
.annotation-dialog { padding: 0; width: min(1080px, 94vw); height: min(820px, 90dvh); max-width: none; max-height: none; color: var(--text); border: 1px solid var(--border); border-radius: var(--r-lg); background: var(--surface); box-shadow: 0 24px 90px #0003; overflow: hidden; font-size: 14px; }
.annotation-dialog[open] { display: flex; flex-direction: column; }
.annotation-dialog::backdrop { background: #101a2a70; }
header, .review-actions, .asset, .selection { display: flex; gap: 8px; align-items: center; }
header { padding: 13px 18px; border-bottom: 1px solid var(--border); }
header strong, .asset button { flex: none; }
header .source, header select { flex: 1; min-width: 0; color: var(--text-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.review-grid { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(0,1fr) minmax(280px, 32%); }
.paper, aside { min-height: 0; min-width: 0; overflow: auto; overscroll-behavior: contain; padding: 20px; overflow-wrap: anywhere; }
.paper { padding: 22px 28px; user-select: text; -webkit-user-select: text; }
.review-body { line-height: 1.8; font-size: 15px; cursor: text; }
.review-body :deep(*) { user-select: text; -webkit-user-select: text; }
.asset { padding: 8px; border: 1px solid var(--border); border-radius: var(--r-sm); margin-bottom: 8px; justify-content: space-between; }
.review-body :deep(img[data-review-image]) { cursor: zoom-in; }
.review-body :deep(img[data-review-image]:hover) { outline: 2px solid var(--accent); }
.region-link img { width: 34px; height: 28px; object-fit: contain; }
.asset a { min-width: 0; flex: 1; }
aside { background: var(--surface-2); border-left: 1px solid var(--border); padding: 14px; }
.note-head { font-size: 13px; font-weight: 600; }
.note, .new-note { padding: 10px; background: var(--surface); border-radius: var(--r-md); border: 1px solid var(--border); margin-top: 10px; }
.new-note { position: sticky; top: 0; z-index: 1; }
.marked { border-color: var(--accent); }
.selection { align-items: flex-start; justify-content: space-between; margin-bottom: 6px; }
blockquote, button.excerpt { margin: 0; padding: 2px 8px; border-left: 3px solid #edba4a; text-align: left; font-size: 12px; color: var(--text-2); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-wrap; overflow-wrap: anywhere; }
aside textarea, footer input { width: 100%; font-size: 13px; }
.new-note textarea { margin-bottom: 6px; }
footer { padding: 12px 18px; display: grid; gap: 10px; border-top: 1px solid var(--border); }
p { margin: 0; color: var(--muted); font-size: 12px; line-height: 1.6; }
.review-actions p { flex: 1; }
.err { color: var(--danger); }
@media (max-width: 700px) {
  .annotation-dialog { width: 100vw; height: 100dvh; border-radius: 0; }
  .review-grid { grid-template-columns: 1fr; grid-template-rows: 52% 48%; }
  .paper, aside { padding: 12px; }
  aside { border: 0; border-top: 1px solid var(--border); }
  footer { padding: 8px 12px max(10px, env(safe-area-inset-bottom)); }
  .review-actions { flex-wrap: wrap; }
  .review-actions p { flex-basis: 100%; }
  .review-actions button { flex: 1; padding: 0 5px; }
}
</style>
<style>
::highlight(vega-notes) { background: #ffcc5355; }
::highlight(vega-focus) { background: #ffba36a6; }
</style>
