<script setup vapor>
import { isReportStatementSurface, reportCitationSourceAllowed, reportCitationScopeAllowed } from "../../shared/host-delivery-proof";
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from "vue";
import { deliveryVersionPath } from "./export-meta.js";
import Icon from "./Icon.vue";
import HostCausalIndex from "./HostCausalIndex.vue";
import ProofExcerpt from "./ProofExcerpt.vue";
import ProofResults from "./ProofResults.vue";
import ProofCoverage from "./ProofCoverage.vue";
import ReportSourceGaps from "./ReportSourceGaps.vue";
import { hostProofDisplay } from "./host-proof-display.js";
import { hostCoverageDisplay, hostDeliveryIssues } from "./host-coverage-display.js";

const props = defineProps({ acceptance: Object, versionId: String, employeeId: String, taskId: String, groupId: String, api: Function, compact: Boolean, hideSemantic: Boolean, versionDetail: Boolean, causalIndex: Object, coverageIssues: Object, requirementSources: Array, requirementClaims: Array, requirementAssertions:Object, reportCitations:Array, reportCitationGaps:Array, openCausal: Boolean, loadDetail: Function });
const status = computed(() => props.acceptance?.semantic === "not_performed" && props.acceptance?.factsVersion === 1 ? props.acceptance : null);
const display = computed(() => hostCoverageDisplay(status.value));
const issues = computed(() => hostDeliveryIssues(status.value, props.versionDetail ? props.coverageIssues : undefined));
const issueLimit = ref(8), overviewEl=ref(null), technical=ref(null);
const proofView=computed(()=>hostProofDisplay(display.value,issues.value,props.versionDetail?props.causalIndex:undefined,
  props.versionDetail?props.requirementSources:undefined,props.versionDetail?props.requirementClaims:undefined,props.versionDetail?props.requirementAssertions:undefined));
const citations=computed(()=>{
  const s=status.value;
  if(!props.versionDetail||!s||!Array.isArray(props.reportCitations))return [];
  return props.reportCitations.slice(0,48).filter(c=>c&&typeof c.text==="string"&&c.text.trim()&&c.text.length<=320&&
    /^r-[a-f0-9]{64}$/.test(c.claimId)&&/^pr-[a-f0-9]{64}$/.test(c.proofRef)&&reportCitationSourceAllowed(s,c.proofRef,c.supplementary===true)&&
    isReportStatementSurface(c.surface)&&["native_observation","tool_output"].includes(c.citationState));
});
// These are publication links, not requirement facts, verified conclusions or causal premises.
const publishedResults=computed(()=>{
  const groups=citations.value.map(c=>{
    const output=c.citationState==="tool_output", label=c.surface==="table_row"?"表格整行（含表头）":c.surface==="table_cell"?"报告表格":"报告原句";
    return {id:c.claimId,label,items:[{key:c.claimId,label,claim:c.text,title:c.text,quote:c.evidenceText,
      same:c.text===c.evidenceText,surface:c.surface,ref:{...c,reportCitation:true},path:false,premises:[],
      badge:output?"工具返回":"来源记录",tone:output?"warn":"normal",basis:output?"工具返回原文":"引用原文",
      limit:output?"只确认工具返回过这段内容，不代表结论已获独立验证。":"已定位引用出处，未判断其能否支持整句结论。"}]};
  });
  return groups.length?{...proofView.value.results,groups:status.value?.scope==="unknown"?[...groups,...proofView.value.results.groups]:[...proofView.value.results.groups,...groups]}:proofView.value.results;
});
const kind = computed(() => status.value?.kind === "host_gaps" ? "交付条件有缺口" : status.value?.kind === "host_partial" ? "部分成果" : "已检查交付条件");
const claimPairing = computed(() => {
  const paired = proofView.value.cards.filter(fact => fact.claimLinked).length;
  const unpaired = proofView.value.unresolved.filter(issue => issue.claimText && !issue.fact?.claimLinked);
  const grouped = proofView.value.cards.filter(fact => fact.assertions.length);
  if (!paired && !unpaired.length && !grouped.length) return;
  const unlinked = new Set((props.requirementClaims || []).filter(claim => claim?.citationState === "unlinked").map(claim => claim.factId));
  if (unpaired.some(issue => !unlinked.has(issue.fact?.id))) return;
  const groupedPaired=grouped.filter(fact=>fact.assertions.every(a=>a.proofRef&&a.citationState!=="unlinked")).length;
  return {total:paired+unpaired.length+grouped.length,paired:paired+groupedPaired,
    multi:!!grouped.length||!!(props.versionDetail&&props.requirementAssertions?.omitted)};

});
const pendingPreview=computed(()=>proofView.value.pending.slice(0,2).map(x=>x.label).join("、"));
const prefix = useId();
const tabs = [
  { key: "evidence", title: "结论依据", icon: "file-text" },
  { key: "graph", title: "证据推导图", icon: "graph" },
];
const activeTab = ref("evidence"), filterKey = shallowRef(null);
function selectTab(key, resultKey = null) {
  clear();
  filterKey.value = resultKey;
  if (technical.value) technical.value.open = false;
  activeTab.value = key;
  if (resultKey) nextTick(() => {
    const tab = document.getElementById(prefix + "-tab-graph");
    tab?.focus({preventScroll:true});
    tab?.scrollIntoView({block:"start"});
  });
}
function navigateTabs(event) {
  const keys = ["ArrowLeft", "ArrowRight", "Home", "End"];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  const key = event.key === "Home" ? "evidence" : event.key === "End" ? "graph"
    : activeTab.value === "evidence" ? "graph" : "evidence";
  selectTab(key);
  document.getElementById(prefix + "-tab-" + key)?.focus();
}
const sourceRef = ref(""), sourceText = ref(""), sourceExcerpt=ref(""), sourceError = ref(""), sourceBusy = ref(false), nextOffset = ref(null), sourceCoverage = ref(""), sourceOrigin = ref(""), causalEvent = ref(null);
let sourceRequest;
function clear() {
  sourceRequest?.abort(); sourceRequest = undefined;
  sourceRef.value = ""; sourceText.value = ""; sourceExcerpt.value=""; sourceError.value = ""; sourceBusy.value = false; nextOffset.value = null; sourceCoverage.value = ""; sourceOrigin.value = ""; causalEvent.value = null;
}
watch(() => [props.employeeId, props.taskId, props.groupId, props.versionId, props.api, props.versionDetail, status.value?.digest, props.openCausal], () => {
  selectTab(props.openCausal && props.versionDetail ? "graph" : "evidence");
  issueLimit.value = 8;

}, { immediate: true, flush: "sync" });
watch(() => props.versionDetail, expanded => {
  if (expanded && overviewEl.value) {
    overviewEl.value.open = true;
    document.getElementById(prefix + "-tab-" + activeTab.value)?.focus({preventScroll:true});
  }
}, { flush: "post" });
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
      sourceText.value = ""; sourceExcerpt.value="";
      sourceError.value = "该条原始记录未保存、已省略或当前无权查看。";
      nextOffset.value = null;
      return;
    }
    if(!more){
      const excerpts = fact.reportCitation ? page.reportCitationExcerpts : fact.claimId ? page.assertionExcerpts : page.requirementExcerpts;
      const matches = Array.isArray(excerpts) ? excerpts.filter(x => fact.reportCitation ? x?.claimId === fact.claimId : fact.claimId
        ? x?.factId === fact.factId && x.claimId === fact.claimId
        : fact.id && x?.factId === fact.id) : [];
      const excerpt = matches.length === 1 ? matches[0] : undefined;
      sourceExcerpt.value=typeof excerpt?.text==="string"&&Array.from(excerpt.text).length<=320?excerpt.text:"";
    }
    sourceText.value = more ? sourceText.value + page.result : page.result;
    sourceCoverage.value = page.sourceCoverage || "";
    nextOffset.value = Number.isSafeInteger(page.next) && page.next > offset ? page.next : null;
  } catch {
    if (!controller.signal.aborted && sourceRequest === controller) {
      sourceError.value = "该条原始记录未保存、已省略或当前无权查看。";
      // Revoked access must not leave a previously fetched fragment visible.
      sourceText.value = ""; sourceExcerpt.value=""; nextOffset.value = null;
    }
  } finally {
    if (sourceRequest === controller) sourceBusy.value = false;
  }
}
const reader = computed(() => ({
  available: !!(props.api && props.versionId && props.employeeId && props.taskId),
  key: sourceOrigin.value === "result" ? causalEvent.value : null,
  ref: sourceRef.value, busy: sourceBusy.value, error: sourceError.value, text: sourceText.value,
  coverage: sourceCoverage.value, excerpt: sourceExcerpt.value, more: nextOffset.value !== null, read: readSource,
}));
const availabilityLabel = value => ({ captured: "已留存原始回执", captured_partial: "仅部分留存", inline: "有限内联片段", preview_only: "仅留存预览", sensitive_omitted: "敏感内容已省略", archive_unavailable: "原回执不可用" }[value] || "");
const provenance = computed(() => proofView.value.facts.filter(f => f.proofRef || f.sourceLabel || f.evidenceLabel || availabilityLabel(f.availability)));
</script>
<template>
  <details v-if="status || versionDetail" ref="overviewEl" class="host-facts" :class="{compact}" :open="openCausal || !compact">
    <summary><Icon name="layers" :size="15" /><strong>结论与依据</strong>
      <span v-if="!status" class="host-facts-note">本版未留存证据摘要</span>
      <span v-else-if="!display.denominator" class="host-facts-note">覆盖率未知</span>
    </summary>
    <div class="host-facts-content">
      <ProofCoverage v-if="display && !versionDetail" :display="display" :hide-semantic="hideSemantic" />
      <div v-if="versionDetail" class="proof-tabs" role="tablist" aria-label="结论依据与证据推导图" @keydown="navigateTabs">
        <button v-for="tab in tabs" :key="tab.key" type="button" role="tab"
          :id="prefix + '-tab-' + tab.key" :aria-controls="prefix + '-' + tab.key"
          :aria-selected="activeTab === tab.key" :tabindex="activeTab === tab.key ? 0 : -1"
          @click="selectTab(tab.key)">
          <Icon :name="tab.icon" :size="15" />{{ tab.title }}
          <span v-if="tab.key === 'graph' && proofView.results.paths.length">{{ proofView.results.paths.length }}</span>
        </button>
      </div>
      <div v-else-if="loadDetail" class="proof-actions">
        <button v-for="tab in tabs" :key="tab.key" type="button" @click="loadDetail(tab.key)">
          <Icon :name="tab.icon" :size="15" />查看{{ tab.title }}
        </button>
      </div>
      <div :id="prefix + '-evidence'" :hidden="activeTab !== 'evidence'"
        :role="versionDetail ? 'tabpanel' : undefined" :aria-labelledby="versionDetail ? prefix + '-tab-evidence' : undefined">
      <section class="host-fact-section host-requirements" aria-label="需求与结论依据">
        <p v-if="!publishedResults.groups.length && !loadDetail" class="facts-empty">本版没有可逐项对照的结论与引文。报告中仍可能有相关回答。</p>
        <p v-if="citations.length" class="facts-empty">{{ status?.scope==="unknown"?"以下是报告结论及其出处；需求覆盖范围未知，未进行语义复核。":"补充报告结论的出处不计入已登记的需求覆盖率；未进行语义复核。" }}</p>
        <ProofResults :results="publishedResults" :reader="reader" :version-detail="versionDetail" @trace="selectTab('graph',$event)" />
        <ReportSourceGaps v-if="versionDetail && status && reportCitationScopeAllowed(status,true)" :gaps="reportCitationGaps" />
        <details v-if="proofView.unresolved.length || issues?.unnamedCount > 0 || issues?.omitted > 0" class="requirement-issues proof-unresolved">
          <summary>
            <span>依据待核对或有限制<span v-if="proofView.unresolved.length && !issues?.omitted"> · {{ proofView.unresolved.length }} 项</span></span>
            <small v-if="pendingPreview" class="proof-pending-preview">{{ pendingPreview }}<template v-if="proofView.pending.length>2 || issues?.omitted>0"> 等</template></small>
          </summary>
          <p>这里列出缺少依据、条件未满足或来源未公开的要求。</p>
          <ul v-if="proofView.unresolved.length">
            <li v-for="issue in proofView.unresolved.slice(0,issueLimit)" :key="issue.id">
              <div class="unresolved-heading"><strong>{{ issue.label }}</strong><small>{{ issue.stateLabel }}<template v-if="issue.reasonLabel && issue.reasonLabel !== issue.stateLabel"> · {{ issue.reasonLabel }}</template></small></div>
              <ProofExcerpt v-if="issue.fact && !issue.fact.meaningful" :item="{key:issue.fact.id,ref:issue.fact}" :reader="reader" scope="issue" />
            </li>
          </ul>
          <button v-if="proofView.unresolved.length > issueLimit" type="button" class="sm ghost" @click="issueLimit += 32">继续显示（还有 {{ proofView.unresolved.length - issueLimit }} 项）</button>
          <p v-if="issues?.omitted > 0">{{ issues.omitted }} 项{{ issues.exact ? '未保留明细。' : versionDetail ? '未在本版摘要展开，完整明细未提供。' : '未在此摘要展开；对应版本详情可查看已留存明细。' }}</p>
          <p v-if="issues?.unnamedCount > 0">另有 {{ issues.unnamedCount }} 项未登记具体名称。</p>
        </details>
      </section>
      </div>
      <div v-if="versionDetail" :id="prefix + '-graph'" :hidden="activeTab !== 'graph'" role="tabpanel" :aria-labelledby="prefix + '-tab-graph'">
        <ProofResults graph :results="proofView.results" :reader="reader" :filter-key="filterKey" @reset="selectTab('graph')" />
      </div>
      <p v-if="versionDetail && requirementAssertions?.omitted>0" class="proof-limit">另有 {{ requirementAssertions.omitted }} 条报告原文片段因展示上限未列出，不影响需求项计数。</p>
      <details v-if="status && display" class="coverage-stats">
        <summary v-if="versionDetail">证据链覆盖率<template v-if="display.denominator"> · {{ display.coverage.fraction }} 项有可核对结果</template></summary>
        <summary v-else>统计范围与来源</summary>
        <ProofCoverage v-if="versionDetail" :display="display" :hide-semantic="hideSemantic" />
        <div v-if="claimPairing" class="proof-pairing">
          <p>{{ kind }}</p>
          <p v-if="claimPairing.multi">{{ claimPairing.total }} 项要求列有报告原句，其中 {{ claimPairing.paired }} 项的每句都有引文。</p>
          <p v-else>有报告陈述的 {{ claimPairing.total }} 项要求中，{{ claimPairing.paired }} 项已配对引文。</p>
        </div>
        <p class="fact-scope">{{ display.scope === "registered" ? "只统计已登记的要求，可能还有未登记项。" : display.scope === "closed" ? "统计范围已明确。" : "完整要求范围未知。" }}</p>
        <p class="coverage-explainer">{{ display.associationMetrics ? "只有程序能将原始依据与具体对象或字段对应起来，才计入第一项。" : "有结果依据的要求包括有记录的失败和来源明确未公开的结果。" }} 两项比例都按要求数计算，工具运行次数不计入。</p>
          <p v-if="display.required > 0 && display.investigationCount !== null" class="coverage-investigated">已调查 {{ display.investigationCount }} / {{ display.required }} 项（调查过不等于获得有效结果）。</p>
          <div v-if="display.stateCounts.length" class="fact-counts" aria-label="已登记需求状态">
            <span v-for="entry in display.stateCounts" :key="entry.state" :data-state="entry.state"><strong>{{ entry.count }}</strong>{{ entry.label }}</span>
          </div>
          <p v-if="display.notDisclosedCount > 0" class="coverage-disclosed">来源明确未公开的信息不计为满足条件。</p>
        <details v-if="provenance.length" class="proof-provenance">
          <summary>各项依据来源</summary>
          <ul class="fact-list">
            <li v-for="fact in provenance" :key="fact.id">
              <strong class="fact-label">{{ fact.label }}</strong>
              <ProofExcerpt :item="{key:fact.id,ref:fact}" :reader="reader" scope="requirement" />
              <div class="fact-provenance"><small v-if="fact.sourceLabel">{{ fact.sourceLabel }}</small><small v-if="fact.evidenceLabel">{{ fact.evidenceLabel }}</small><small v-if="availabilityLabel(fact.availability)">{{ availabilityLabel(fact.availability) }}</small></div>
            </li>
          </ul>
        </details>
        <p v-if="display.omitted > 0" class="facts-omitted">另有 {{ display.omitted }} 条记录未列出，其中可能包含工具操作。</p>
      </details>
      <details v-if="status && display || versionDetail" ref="technical" class="proof-technical">
        <summary>技术记录</summary>
        <HostCausalIndex v-if="versionDetail" :display="proofView.graph" :relations="proofView.relations" :missing="proofView.missingRelations"
          :fragment-refs="proofView.fragmentRefs" :facts="status?.facts"
          :can-read="!!api && !!versionId && !!employeeId && !!taskId"
          :selected-event="sourceOrigin === 'causal' ? causalEvent : null" :busy="sourceBusy"
          @read-proof="({key,fact}) => readSource(fact,false,'causal',key)">
          <template #source>
            <div v-if="sourceOrigin === 'causal' && sourceRef" class="proof-slice" aria-label="因果链原始回执">
              <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy && !sourceText" role="status">正在读取原始记录…</p>
              <p v-if="sourceText && sourceCoverage === 'host_received_partial'">仅收到部分原始内容，无法确认完整结果。</p>
              <div v-if="sourceExcerpt" class="proof-original-excerpt"><small>本项原始依据</small><blockquote>{{ sourceExcerpt }}</blockquote></div>
              <details v-if="sourceText && sourceExcerpt" class="raw-source">
                <summary>展开原始记录</summary><pre>{{ sourceText }}</pre>
                <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource({proofRef:sourceRef},true,'causal',causalEvent)">读取下一段</button>
              </details>
              <template v-else>
                <pre v-if="sourceText">{{ sourceText }}</pre>
                <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource({proofRef:sourceRef},true,'causal',causalEvent)">读取下一段</button>
              </template>
            </div>
          </template>
        </HostCausalIndex>
        <section v-if="status && display" class="host-fact-section host-execution" aria-label="执行记录">
          <h4>执行回执<span>本栏留存 {{ display.execution.length }} 条</span></h4>
          <p class="execution-explainer">这里只列出本版保存的操作。单次操作失败不代表整项要求未满足。</p>
          <p v-if="!display.execution.length" class="facts-empty">本版没有可展示的执行记录。</p>
          <ul v-else class="fact-list">
            <li v-for="fact in display.execution" :key="fact.id">
              <div class="fact-row"><span class="fact-state" :data-state="fact.state">{{ fact.stateLabel }}</span><span class="fact-label">{{ fact.label }}</span></div>
              <div class="source-info">
                <small v-if="availabilityLabel(fact.availability)">{{ availabilityLabel(fact.availability) }}</small>
              </div>
              <ProofExcerpt :item="{key:fact.id,ref:fact}" :reader="reader" scope="execution" />
            </li>
          </ul>
        </section>
      </details>
    </div>
  </details>
</template>
<style scoped>
.host-facts{min-width:0;border:1px solid var(--border);border-radius:9px;padding:10px 12px;margin:10px 0;color:var(--text);background:var(--surface)}
.host-facts>summary{display:flex;align-items:center;gap:7px;flex-wrap:wrap;cursor:pointer;font-size:13px;list-style:none;min-width:0}
.host-facts>summary:before{content:"›";color:var(--muted);font-size:16px}.host-facts[open]>summary:before{transform:rotate(90deg)}
.host-facts-note{font-size:12px;color:var(--text-2)}
.host-facts-content{container:proof / inline-size;margin-top:12px;font-size:12px;line-height:1.55;color:var(--text-2);min-width:0}.fact-scope{overflow-wrap:anywhere}
.host-fact-section{min-width:0;margin:12px 0}.host-fact-section+.host-fact-section{border-top:1px solid var(--border);padding-top:12px}
.host-fact-section h4{display:flex;gap:7px;align-items:baseline;flex-wrap:wrap;margin:0 0 6px;font-size:13px;color:var(--text)}
.host-fact-section h4 span{font-size:11px;font-weight:400;color:var(--muted)}
.fact-scope,.coverage-explainer,.execution-explainer,.facts-empty,.facts-omitted{color:var(--muted);overflow-wrap:anywhere;line-height:1.55}
.coverage-investigated,.coverage-disclosed{font-size:11px;color:var(--text-2);overflow-wrap:anywhere}
.requirement-issues{min-width:0;margin:8px 0;padding:6px 8px;border:1px solid var(--border);border-radius:6px}.requirement-issues summary{cursor:pointer;color:var(--text-2);font-size:12px;overflow-wrap:anywhere}.requirement-issues ul{list-style:none;margin:6px 0;padding:0}.requirement-issues li{display:flex;align-items:baseline;gap:4px 8px;flex-wrap:wrap;margin:5px 0}.requirement-issues li span{flex:1;min-width:0;overflow-wrap:anywhere}.requirement-issues small{color:var(--muted);font-size:11px}.requirement-issues p{font-size:11px;color:var(--muted);overflow-wrap:anywhere}
.fact-counts{display:flex;flex-wrap:wrap;gap:5px;margin:8px 0}
.fact-counts>span{min-width:0;padding:6px;border-radius:5px;background:var(--surface-2);display:flex;gap:5px;align-items:baseline;flex-wrap:wrap}
.fact-counts strong{font-size:14px;color:var(--text)}.fact-state{max-width:44%;overflow-wrap:anywhere;color:var(--muted);font-size:11px}[data-state="failed"],[data-state="pending"],[data-state="unknown"],[data-state="not_disclosed"]{color:var(--warn)}
.fact-list{list-style:none;padding:0;margin:0;min-width:0}.fact-list li{border-top:1px solid var(--border);padding:8px 0}
.fact-row{display:flex;gap:8px;align-items:flex-start;min-width:0}.fact-label{flex:1;min-width:0;overflow-wrap:anywhere}
.fact-provenance{display:flex;gap:4px 7px;flex-wrap:wrap;margin-top:4px;color:var(--muted)}.fact-provenance small{font-size:11px;overflow-wrap:anywhere}
.source-info{display:flex;flex-wrap:wrap;align-items:center;gap:7px;margin-top:4px}.source-info small{color:var(--muted)}
.proof-slice{margin-top:6px;min-width:0;overflow-wrap:anywhere}.proof-slice pre{white-space:pre-wrap;word-break:break-word;max-height:340px;overflow:auto;background:var(--surface-2);padding:8px;border-radius:6px;font-size:12px}
.proof-pairing{display:flex;align-items:baseline;gap:5px 12px;flex-wrap:wrap;margin:10px 0;overflow-wrap:anywhere}
.proof-pairing p:first-child{color:var(--text);font-weight:600}
.proof-tabs,.proof-actions{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}
.proof-tabs{border-bottom:1px solid var(--border)}
.proof-tabs button{background:none;border:0;border-bottom:2px solid transparent;border-radius:0;min-height:38px;padding:0 10px;color:var(--text-2)}
.proof-tabs button[aria-selected=true]{color:var(--accent-text);border-color:var(--accent);font-weight:600}
.proof-tabs button span{padding:2px 5px;border-radius:5px;background:var(--surface-2);font-size:11px}
.proof-actions button{flex:1;min-width:fit-content;color:var(--accent-text)}
.coverage-stats>summary{padding:4px 0}
.proof-unresolved{background:var(--warn-soft);border-color:var(--warn-border);padding:10px 12px}
.proof-unresolved summary{font-size:13px;font-weight:500;color:var(--warn)}
.proof-pending-preview{display:block;overflow-wrap:anywhere;margin-top:3px;font-size:12px;font-weight:400}
.proof-unresolved li{display:block;padding:6px 0;min-width:0;border-top:1px solid var(--warn-border)}
.proof-unresolved p,.proof-unresolved small{font-size:12px;color:var(--text-2)}
.unresolved-heading{display:flex;flex-wrap:wrap;align-items:baseline;gap:3px 8px;overflow-wrap:anywhere}
.unresolved-heading strong{font-size:13px;color:var(--text);font-weight:500;min-width:0}
.proof-provenance{margin:7px 0;color:var(--text-2)}
@container proof (max-width:400px){
  .proof-tabs button{flex:1;padding:0 3px}
}
.coverage-stats,.proof-technical{min-width:0;margin-top:10px;padding:7px 9px;border:1px solid var(--border);border-radius:6px}
.coverage-stats>summary,.proof-technical>summary,.raw-source>summary{cursor:pointer;color:var(--text-2);font-size:12px;overflow-wrap:anywhere}
.proof-original-excerpt small{color:var(--muted)}.raw-source{min-width:0;margin-top:7px}
.compact{padding:7px 9px}
</style>
