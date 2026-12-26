<script setup vapor>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { deliveryVersionPath } from "./export-meta.js";
import Icon from "./Icon.vue";
import HostCausalIndex from "./HostCausalIndex.vue";

const props = defineProps({ acceptance: Object, versionId: String, employeeId: String, taskId: String, groupId: String, api: Function, compact: Boolean, hideSemantic: Boolean, versionDetail: Boolean, causalIndex: Object });
const factStates = {
  condition_met: "条件已满足", observed: "已观察", pending: "待检查",
  failed: "检查失败", unknown: "无法确定", waived: "明确免除",
};
const status = computed(() => props.acceptance?.semantic === "not_performed" && props.acceptance?.factsVersion === 1 ? props.acceptance : null);
const kind = computed(() => status.value?.kind === "host_gaps" ? "存在证据缺口" : status.value?.kind === "host_partial" ? "部分成果" : "宿主检查已完成");
const scope = computed(() => status.value?.scope === "closed" ? "已明确闭合的要求范围" : status.value?.scope === "registered" ? "已登记的要求范围（不是全部潜在要求）" : "完整要求范围未知");
const factCount = computed(() => status.value?.facts?.length || 0);
const sourceRef = ref(""), sourceText = ref(""), sourceError = ref(""), sourceBusy = ref(false), nextOffset = ref(null), sourceCoverage = ref(""), sourceOrigin = ref(""), causalEvent = ref(null);
let sourceRequest;
function clear() {
  sourceRequest?.abort(); sourceRequest = undefined;
  sourceRef.value = ""; sourceText.value = ""; sourceError.value = ""; sourceBusy.value = false; nextOffset.value = null; sourceCoverage.value = ""; sourceOrigin.value = ""; causalEvent.value = null;
}
watch(() => [props.employeeId, props.taskId, props.groupId, props.versionId, status.value?.digest], clear, { flush: "sync" });
onBeforeUnmount(clear);
async function readSource(fact, more = false, origin = "facts", eventKey = null) {
  if (!fact?.proofRef || !props.api || !props.versionId || !props.employeeId || !props.taskId) return;
  if (!more && sourceRef.value === fact.proofRef && sourceOrigin.value === origin && causalEvent.value === eventKey) { clear(); return; }
  const offset = more ? nextOffset.value : 0;
  if (!Number.isSafeInteger(offset) || offset < 0) return;
  if (!more) clear();
  const controller = new AbortController();
  sourceRequest?.abort(); sourceRequest = controller;
  sourceRef.value = fact.proofRef; sourceOrigin.value = origin; causalEvent.value = eventKey;
  sourceBusy.value = true;
  sourceError.value = "";
  try {
    const path = deliveryVersionPath(props, props.versionId) + "/proof?" + new URLSearchParams({ref: fact.proofRef, offset: String(offset)});
    const page = await props.api(path, "GET", undefined, {signal: controller.signal});
    if (controller.signal.aborted || sourceRequest !== controller) return;
    if (!page || typeof page.result !== "string") {
      sourceText.value = "";
      sourceError.value = "该条原始回执未留存、已省略或当前无权查看。";
      nextOffset.value = null;
      return;
    }
    sourceText.value = more ? sourceText.value + page.result : page.result;
    sourceCoverage.value = page.sourceCoverage || "";
    nextOffset.value = Number.isSafeInteger(page.next) && page.next > offset ? page.next : null;
  } catch {
    if (!controller.signal.aborted && sourceRequest === controller) {
      sourceError.value = "该条原始回执未留存、已省略或当前无权查看。";
      // Revoked access must not leave a previously fetched fragment visible.
      sourceText.value = ""; nextOffset.value = null;
    }
  } finally {
    if (sourceRequest === controller) sourceBusy.value = false;
  }
}
const availabilityLabel = value => ({ captured: "已留存原始回执", captured_partial: "仅部分留存", inline: "有限内联片段", preview_only: "仅留存预览", sensitive_omitted: "敏感内容已省略", archive_unavailable: "原回执不可用" }[value] || "");
</script>
<template>
  <details v-if="status" class="host-facts" :class="{compact, gaps: status.kind === 'host_gaps'}" :open="status.kind === 'host_gaps' && !compact">
    <summary><Icon :name="status.kind === 'host_gaps' ? 'alert' : 'check'" :size="15" /><strong>{{ kind }}</strong><span v-if="!hideSemantic" class="host-facts-note">未进行语义复核</span></summary>
    <div class="host-facts-content">
      <p class="fact-scope">{{ scope }} · {{ status.requiredCount }} 项已登记要求。材料、引用或确定性检查结果不代表正文事实正确。</p>
      <div v-if="status.counts" class="fact-counts">
        <span v-for="(label, key) in factStates" :key="key" :data-state="key"><strong>{{ Number.isSafeInteger(status.counts[key]) ? status.counts[key] : '—' }}</strong>{{ label }}</span>
      </div>
      <p v-if="!factCount">本版没有可展示的具体宿主事实记录。不能据此推断成果已获独立验证。</p>
      <ul v-else class="fact-list">
        <li v-for="fact in status.facts" :key="fact.id">
          <div class="fact-row"><span class="fact-state" :data-state="fact.state">{{ factStates[fact.state] || "未知" }}</span><span class="fact-label">{{ fact.label }}</span></div>
          <div class="source-info">
            <small v-if="availabilityLabel(fact.availability)">{{ availabilityLabel(fact.availability) }}</small>
            <button v-if="fact.proofRef && api && versionId" type="button" class="sm ghost" :disabled="sourceOrigin === 'facts' && sourceBusy && sourceRef === fact.proofRef"  :aria-expanded="sourceOrigin === 'facts' && sourceRef === fact.proofRef" @click="readSource(fact)">{{ sourceOrigin === 'facts' && sourceRef === fact.proofRef ? "收起原始回执" : "查看原始回执" }}</button>
          </div>
          <div v-if="sourceOrigin === 'facts' && sourceRef === fact.proofRef" class="proof-slice">
            <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy && !sourceText" role="status">正在读取授权回执…</p>
            <p v-if="sourceText && sourceCoverage === 'host_received_partial'">宿主只收到部分原始内容，不能据此判断完整结果。</p>
            <pre v-if="sourceText">{{ sourceText }}</pre>
            <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(fact,true)">读取下一段</button>
          </div>
        </li>
      </ul>
      <p v-if="status.omittedCount > 0">{{ status.omittedCount }} 条额外事实未在本栏展开；此处不是完整原始记录。</p>
    </div>
  </details>
  <!-- Only exact, selected version details opt in. Current task and chat
       metadata never carry or synthesize an independent causal graph. -->
  <HostCausalIndex v-if="versionDetail" :index="causalIndex" :facts="status?.facts"
    :can-read="!!api && !!versionId && !!employeeId && !!taskId"
    :selected-event="sourceOrigin === 'causal' ? causalEvent : null" :busy="sourceBusy"
    @read-proof="({key,fact}) => readSource(fact,false,'causal',key)">
    <template #source>
      <div v-if="sourceOrigin === 'causal' && sourceRef" class="proof-slice" aria-label="因果链原始回执">
        <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy && !sourceText" role="status">正在读取授权回执…</p>
        <p v-if="sourceText && sourceCoverage === 'host_received_partial'">宿主只收到部分原始内容，不能据此判断完整结果。</p>
        <pre v-if="sourceText">{{ sourceText }}</pre>
        <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource({proofRef:sourceRef},true,'causal',causalEvent)">读取下一段</button>
      </div>
    </template>
  </HostCausalIndex>
</template>
<style scoped>
.host-facts{min-width:0;border:1px solid var(--border);border-radius:9px;padding:10px 12px;margin:10px 0;color:var(--text);background:var(--surface)}
.host-facts summary{display:flex;align-items:center;gap:7px;flex-wrap:wrap;cursor:pointer;font-size:13px;list-style:none;min-width:0}
.host-facts summary:before{content:"›";color:var(--muted);font-size:16px}.host-facts[open] summary:before{transform:rotate(90deg)}
.host-facts.gaps summary{color:var(--warn)}.host-facts-note{font-size:11px;color:var(--muted);font-weight:400}
.host-facts-content{font-size:12px;line-height:1.55;color:var(--text-2);min-width:0}.fact-scope{overflow-wrap:anywhere}
.fact-counts{display:grid;grid-template-columns:repeat(auto-fit,minmax(82px,1fr));gap:5px;margin:8px 0}
.fact-counts>span{min-width:0;padding:6px;border-radius:5px;background:var(--surface-2);display:flex;gap:5px;align-items:baseline;flex-wrap:wrap}
.fact-counts strong{font-size:14px;color:var(--text)}.fact-state{white-space:nowrap;color:var(--muted)}[data-state="failed"],[data-state="pending"],[data-state="unknown"]{color:var(--warn)}
.fact-list{list-style:none;padding:0;margin:0;min-width:0}.fact-list li{border-top:1px solid var(--border);padding:8px 0}
.fact-row{display:flex;gap:8px;align-items:flex-start;min-width:0}.fact-label{flex:1;min-width:0;overflow-wrap:anywhere}
.source-info{display:flex;flex-wrap:wrap;align-items:center;gap:7px;margin-top:4px}.source-info small{color:var(--muted)}
.proof-slice{margin-top:6px;min-width:0;overflow-wrap:anywhere}.proof-slice pre{white-space:pre-wrap;word-break:break-word;max-height:340px;overflow:auto;background:var(--surface-2);padding:8px;border-radius:6px;font-size:12px}
.compact{padding:7px 9px}
</style>
