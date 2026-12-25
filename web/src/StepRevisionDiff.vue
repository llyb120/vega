<script setup vapor>
import {computed,ref,watch} from "vue";
import {diffDeliveryText} from "./delivery-diff.js";
const props=defineProps({previous:Object,number:Number,text:String});
const pageSize=120,visibleLines=ref(pageSize);
const diffResult=computed(()=>props.previous?.output?.text&&props.text?diffDeliveryText(props.previous.output.text,props.text):null);
watch(()=>[props.previous,props.text],()=>{visibleLines.value=pageSize});
</script>
<template>
    <div v-if="diffResult" class="version-panel step-output-diff-panel">
      <div class="diff-summary">
        <strong>产物 {{ previous.number }} → 产物 {{ number }}</strong>
        <template v-if="diffResult.changed">
          <span class="add-count">新增 {{ diffResult.added }} 行</span>
          <span class="remove-count">删去 {{ diffResult.removed }} 行</span>
        </template>
        <span v-else>内容无变化</span>
      </div>
      <div v-if="diffResult.changed" class="diff-body">
        <template v-for="(line, i) in diffResult.rows.slice(0, visibleLines)" :key="i">
          <div v-if="line.type === 'skip'" class="diff-skip">省略 {{ line.count }} 行相同内容</div>
          <div v-else :class="['diff-line', line.type]">
            <span class="line-number" aria-hidden="true">{{ line.oldLine }}</span>
            <span class="line-number" aria-hidden="true">{{ line.newLine }}</span>
            <span class="line-sign">{{ line.type === "add" ? "+" : line.type === "remove" ? "−" : "" }}</span>
            <span class="line-text">
              <span v-for="(part, j) in line.parts" :key="j" :class="{ changed: part.changed }">{{ part.text }}</span>
            </span>
          </div>
        </template>
      </div>
      <button v-if="diffResult.rows.length > visibleLines" type="button" class="sm ghost show-more" @click="visibleLines += pageSize">
        显示更多变动（还剩 {{ diffResult.rows.length - visibleLines }} 行）
      </button>
    </div>
</template>
<style scoped>
.version-panel { margin-top: 2px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); overflow: hidden; min-width: 0; }
.draft-body, .diff-body { max-height: min(55vh, 36rem); overflow: auto; overscroll-behavior: contain; scrollbar-width: thin; }
.draft-preview { padding: 12px 14px; overflow-wrap: anywhere; }
.draft-preview :deep(.markdown) { font-size: 13px; line-height: 1.65; overflow-x: auto; }
.draft-preview :deep(.markdown-table) { max-width: 100%; }
.draft-preview :deep(.code-block pre) { font-size: 12px; }
.diff-summary { padding: 8px 10px; color: var(--text-2); font-size: 12px; }
.add-count { color: var(--ok); }
.remove-count { color: var(--danger); }
.diff-body { border-top: 1px solid var(--border); font: 12px/1.65 var(--mono); }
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
.show-more { width: 100%; }

.diff-summary {display:flex;flex-wrap:wrap;gap:6px 10px;}
@media(max-width:540px){.diff-line{gap:3px;padding-inline:4px;}}
</style>
