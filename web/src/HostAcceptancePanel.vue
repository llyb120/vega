<script setup vapor>
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from "vue";
import { deliveryVersionPath } from "./export-meta.js";
import Icon from "./Icon.vue";
import HostCausalIndex from "./HostCausalIndex.vue";
import ProofCoverage from "./ProofCoverage.vue";
import { hostProofDisplay } from "./host-proof-display.js";
import { hostCoverageDisplay, hostDeliveryIssues } from "./host-coverage-display.js";

const props = defineProps({ acceptance: Object, versionId: String, employeeId: String, taskId: String, groupId: String, api: Function, compact: Boolean, hideSemantic: Boolean, versionDetail: Boolean, causalIndex: Object, coverageIssues: Object, requirementSources: Array, requirementClaims: Array, requirementAssertions:Object, openCausal: Boolean, loadDetail: Function });
const status = computed(() => props.acceptance?.semantic === "not_performed" && props.acceptance?.factsVersion === 1 ? props.acceptance : null);
const display = computed(() => hostCoverageDisplay(status.value));
const issues = computed(() => hostDeliveryIssues(status.value, props.versionDetail ? props.coverageIssues : undefined));
const issueLimit = ref(8), cardLimit=ref(3), overviewEl=ref(null);
const proofView=computed(()=>hostProofDisplay(display.value,issues.value,props.versionDetail?props.causalIndex:undefined,
  props.versionDetail?props.requirementSources:undefined,props.versionDetail?props.requirementClaims:undefined,props.versionDetail?props.requirementAssertions:undefined));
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
const issuesEl = ref(null);
const pendingPreview=computed(()=>proofView.value.pending.slice(0,2).map(x=>x.label).join("、"));
function showIssues() {
  if (!issuesEl.value) return;
  issuesEl.value.open = true;
  issuesEl.value.querySelector("summary")?.focus();
  issuesEl.value.scrollIntoView({ block: "start" });
}
const prefix = useId();
const tabs = [
  { key: "evidence", title: "结论依据", icon: "file-text" },
  { key: "graph", title: "关联图", icon: "graph" },
];
const activeTab = ref("evidence"), filterFact = shallowRef(null);
function selectTab(key, fact = null) {
  clear();
  filterFact.value = fact;
  activeTab.value = key;
  if (fact) nextTick(() => {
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
const requirementSection={key:"requirements"},executionSection={key:"execution"},issueSection={key:"unresolved"};
const sourceRef = ref(""), sourceText = ref(""), sourceExcerpt=ref(""), sourceError = ref(""), sourceBusy = ref(false), nextOffset = ref(null), sourceCoverage = ref(""), sourceOrigin = ref(""), causalEvent = ref(null);
let sourceRequest;
function clear() {
  sourceRequest?.abort(); sourceRequest = undefined;
  sourceRef.value = ""; sourceText.value = ""; sourceExcerpt.value=""; sourceError.value = ""; sourceBusy.value = false; nextOffset.value = null; sourceCoverage.value = ""; sourceOrigin.value = ""; causalEvent.value = null;
}
watch(() => [props.employeeId, props.taskId, props.groupId, props.versionId, props.api, props.versionDetail, status.value?.digest, props.openCausal], () => {
  selectTab(props.openCausal && props.versionDetail ? "graph" : "evidence");
  issueLimit.value = 8;
  cardLimit.value = 3;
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
      const excerpt=origin!=="assertion" && fact.id && (Array.isArray(page.requirementExcerpts)?page.requirementExcerpts:[]).find(x=>x?.factId===fact.id);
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
const assertionSelected = a => sourceOrigin.value === "assertion" && causalEvent.value === a.claimId && sourceRef.value === a.proofRef;
const factKey = (section, fact) => section.key + ":" + fact.id;
const factSourceSelected = (section, fact) => sourceOrigin.value === "facts" && sourceRef.value === fact.proofRef && causalEvent.value === factKey(section,fact);
const availabilityLabel = value => ({ captured: "已留存原始回执", captured_partial: "仅部分留存", inline: "有限内联片段", preview_only: "仅留存预览", sensitive_omitted: "敏感内容已省略", archive_unavailable: "原回执不可用" }[value] || "");
</script>
<template>
  <details v-if="status || versionDetail" ref="overviewEl" class="host-facts" :class="{compact}" :open="openCausal || !compact">
    <summary><Icon name="layers" :size="15" /><strong>结论与依据</strong>
      <span v-if="!status" class="host-facts-note">本版未留存证据摘要</span>
      <span v-else-if="!display.denominator" class="host-facts-note">覆盖率未知</span>
    </summary>
    <div class="host-facts-content">
      <ProofCoverage v-if="display" :display="display" :hide-semantic="hideSemantic" />
      <div v-if="claimPairing" class="proof-pairing">
        <p>{{ kind }}</p>
        <p v-if="claimPairing.multi">本面板列出 {{ claimPairing.total }} 项报告陈述；{{ claimPairing.paired }} 项的已列原文片段均有对应引文。</p>
        <p v-else>有报告陈述的 {{ claimPairing.total }} 项中，{{ claimPairing.paired }} 项已配对引文。</p>
      </div>
      <div v-if="versionDetail" class="proof-tabs" role="tablist" aria-label="核对依据与关联" @keydown="navigateTabs">
        <button v-for="tab in tabs" :key="tab.key" type="button" role="tab"
          :id="prefix + '-tab-' + tab.key" :aria-controls="prefix + '-' + tab.key"
          :aria-selected="activeTab === tab.key" :tabindex="activeTab === tab.key ? 0 : -1"
          @click="selectTab(tab.key)">
          <Icon :name="tab.icon" :size="15" />{{ tab.title }}
          <span v-if="tab.key === 'graph' && proofView.graph">{{ proofView.relationCount }}</span>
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
        <button v-if="proofView.unresolved.length && proofView.cards.length" class="issue-jump" type="button" @click="showIssues">
          <Icon name="alert" :size="14" />查看待核对项与限制<span v-if="!issues?.omitted">（{{ proofView.unresolved.length }}）</span><Icon name="down" :size="14" />
        </button>
        <p v-if="!proofView.cards.length" class="facts-empty">{{ loadDetail ? "展开结论依据可查看本版保留的引用和待核对项。" : "本版没有可逐项对照的依据。报告中仍可能有相关回答。" }}</p>
        <ul v-if="proofView.cards.length" class="fact-list proof-conclusion-list">
          <li v-for="fact in proofView.cards.slice(0,cardLimit)" :key="fact.id" class="proof-conclusion">
            <div class="proof-card-heading">
              <strong class="fact-label">{{ fact.label }}</strong>
              <span class="fact-state" :data-state="fact.tone">{{ fact.assertions.length ? fact.meaningful ? "所选记录："+fact.badge : "依据待核对" : fact.badge }}</span>
            </div>
            <ul v-if="fact.assertions.length" class="assertion-list" aria-label="本项报告原文及依据">
              <li v-for="a in fact.assertions" :key="a.claimId" class="assertion">
                <div class="proof-comparison" :class="{paired: !!a.evidenceText && a.evidenceText!==a.text}">
                  <p class="proof-report-claim"><small>{{ a.surface==='table_cell' ? '报告表格原文片段（须结合原行列阅读）' : '报告原文片段（须结合上下文阅读）' }}{{ a.evidenceText===a.text ? ' · 亦见原始记录' : '' }}</small>{{ a.text }}</p>
                  <blockquote v-if="a.evidenceText && a.evidenceText!==a.text" class="proof-evidence"><small>{{ a.citationState==='tool_output' ? '报告引用工具返回（待核实）' : '原始依据' }}</small>{{ a.evidenceText }}</blockquote>
                </div>
                <p class="proof-source-caption">{{ a.citationState==='unlinked' ? '此句未关联可核对来源' : a.citationState==='tool_output' ? '对应工具返回，未判断陈述真伪' : a.freshness==='current_state_unconfirmed' ? '对应当时的原始观察，当前状态未确认' : '对应当时的原始观察，未判断陈述真伪' }}</p>
                <button v-if="a.proofRef && api && versionId" type="button" class="sm ghost proof-source" :aria-expanded="assertionSelected(a)" :disabled="assertionSelected(a)&&sourceBusy" @click="readSource(a,false,'assertion',a.claimId)">{{ assertionSelected(a)?'收起':'查看这句话的依据' }}</button>
                <div v-if="assertionSelected(a)" class="proof-slice">
                  <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy&&!sourceText" role="status">正在读取原始记录…</p>
                  <p v-if="sourceText && sourceCoverage==='host_received_partial'">仅收到部分原始内容，无法确认完整结果。</p>
                  <pre v-if="sourceText">{{ sourceText }}</pre>
                  <button v-if="nextOffset!==null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(a,true,'assertion',a.claimId)">读取下一段</button>
                </div>
              </li>
            </ul>
            <template v-else>
            <div class="proof-comparison" :class="{ paired: fact.claimLinked && !fact.quoteIsClaim && fact.evidenceQuote }">
              <p v-if="fact.claimLinked" class="proof-report-claim"><small>{{ fact.quoteIsClaim ? '报告原句（亦见原始记录）' : '报告原句' }}</small>{{ fact.claimText }}</p>
              <blockquote v-if="fact.evidenceQuote && !fact.quoteIsClaim" class="proof-evidence"><small>{{ fact.evidenceQuoteLabel }}</small>{{ fact.evidence }}</blockquote>
            </div>
            <p v-if="fact.sourceText && fact.evidenceQuote" class="proof-source-caption">来源：{{ fact.sourceText }}</p>
            <p v-else-if="!fact.evidenceQuote && (fact.sourceText || versionDetail)" class="proof-source-caption">{{ fact.evidence === fact.sourceText ? "来源：" : "" }}{{ fact.evidence }}</p>
            </template>
            <div class="proof-card-bottom">
              <p v-if="fact.summary && (!fact.assertions.length || fact.meaningful)" class="proof-summary">{{ fact.assertions.length ? '本项所选记录：' : '' }}{{ fact.summary }}</p>
              <div class="proof-tools">
                <button v-if="fact.relationCount" class="sm ghost proof-graph-link" type="button" @click="selectTab('graph', fact)"><Icon name="graph" :size="14" />查看关联</button>
                <button v-if="fact.proofRef && api && versionId && !fact.assertions.some(a=>a.proofRef===fact.proofRef)" type="button" class="sm ghost proof-source" :disabled="factSourceSelected(requirementSection,fact) && sourceBusy" :aria-expanded="factSourceSelected(requirementSection,fact)" :aria-label="factSourceSelected(requirementSection,fact) ? '收起原始回执' : '查看原始回执'" @click="readSource(fact,false,'facts',factKey(requirementSection,fact))">{{ factSourceSelected(requirementSection,fact) ? "收起原始记录" : fact.assertions.length ? "查看本项其他原始记录" : "查看原始记录" }}</button>
              </div>
            </div>
<div v-if="factSourceSelected(requirementSection,fact)" class="proof-slice">
  <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy && !sourceText" role="status">正在读取原始记录…</p>
  <p v-if="sourceText && sourceCoverage === 'host_received_partial'">仅收到部分原始内容，无法确认完整结果。</p>
  <div v-if="sourceExcerpt" class="proof-original-excerpt"><small>本项原始依据</small><blockquote>{{ sourceExcerpt }}</blockquote></div>
  <details v-if="sourceText && sourceExcerpt" class="raw-source">
    <summary>展开原始记录</summary><pre>{{ sourceText }}</pre>
    <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(fact,true,'facts',factKey(requirementSection,fact))">读取下一段</button>
  </details>
  <template v-else>
    <pre v-if="sourceText">{{ sourceText }}</pre>
    <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(fact,true,'facts',factKey(requirementSection,fact))">读取下一段</button>
  </template>
</div>
          </li>
        </ul>
        <p v-if="versionDetail && requirementAssertions?.omitted>0" class="proof-limit">另有 {{ requirementAssertions.omitted }} 条报告原文片段因展示上限未列出，不影响需求项计数。</p>
        <button v-if="proofView.cards.length > cardLimit" type="button" class="sm ghost proof-more" @click="cardLimit += 12">继续查看（其余 {{ proofView.cards.length - cardLimit }} 项）</button>
        <details v-if="proofView.unresolved.length || issues?.unnamedCount > 0 || issues?.omitted > 0" ref="issuesEl" class="requirement-issues proof-unresolved">
          <summary>
            <span>依据待核对或有限制<span v-if="proofView.unresolved.length && !issues?.omitted"> · {{ proofView.unresolved.length }} 项</span></span>
            <small v-if="pendingPreview" class="proof-pending-preview">{{ pendingPreview }}<template v-if="proofView.pending.length>2 || issues?.omitted>0"> 等</template></small>
          </summary>
          <p>这里列出缺少依据、条件未满足或来源未公开的要求。</p>
          <ul v-if="proofView.unresolved.length">
            <li v-for="issue in proofView.unresolved.slice(0,issueLimit)" :key="issue.id">
              <div class="unresolved-heading"><strong>{{ issue.label }}</strong><small>{{ issue.stateLabel }}<template v-if="issue.reasonLabel && issue.reasonLabel !== issue.stateLabel"> · {{ issue.reasonLabel }}</template></small></div>
              <p v-if="issue.claimText && !issue.fact?.claimLinked" class="unresolved-claim">报告称：{{ issue.claimText }}</p>
              <button v-if="!issue.fact?.meaningful && issue.fact?.proofRef && api && versionId" type="button" class="sm ghost proof-source" :disabled="factSourceSelected(issueSection,issue.fact) && sourceBusy" :aria-expanded="factSourceSelected(issueSection,issue.fact)" :aria-label="factSourceSelected(issueSection,issue.fact) ? '收起原始回执' : '查看原始回执'" @click="readSource(issue.fact,false,'facts',factKey(issueSection,issue.fact))">{{ factSourceSelected(issueSection,issue.fact) ? '收起' : '原记录' }}</button>
              <div v-if="issue.fact && factSourceSelected(issueSection,issue.fact)" class="proof-slice">
                <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy && !sourceText" role="status">正在读取原始记录…</p>
                <p v-if="sourceText && sourceCoverage === 'host_received_partial'">仅收到部分原始内容，无法确认完整结果。</p>
                <div v-if="sourceExcerpt" class="proof-original-excerpt"><small>本项原始依据</small><blockquote>{{ sourceExcerpt }}</blockquote></div>
                <details v-if="sourceText && sourceExcerpt" class="raw-source"><summary>展开原始记录</summary><pre>{{ sourceText }}</pre>
                  <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(issue.fact,true,'facts',factKey(issueSection,issue.fact))">读取下一段</button>
                </details>
                <template v-else><pre v-if="sourceText">{{ sourceText }}</pre><button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(issue.fact,true,'facts',factKey(issueSection,issue.fact))">读取下一段</button></template>
              </div>
            </li>
          </ul>
          <button v-if="proofView.unresolved.length > issueLimit" type="button" class="sm ghost" @click="issueLimit += 32">继续显示（还有 {{ proofView.unresolved.length - issueLimit }} 项）</button>
          <p v-if="issues?.omitted > 0">{{ issues.omitted }} 项{{ issues.exact ? '未保留明细。' : versionDetail ? '未在本版摘要展开，完整明细未提供。' : '未在此摘要展开；对应版本详情可查看已留存明细。' }}</p>
          <p v-if="issues?.unnamedCount > 0">另有 {{ issues.unnamedCount }} 项未登记具体名称。</p>
        </details>
      </section>
      <details v-if="status && display" class="coverage-stats">
        <summary>统计范围与来源</summary>
        <p class="fact-scope">{{ display.scope === "registered" ? "只统计已登记的要求，可能还有未登记项。" : display.scope === "closed" ? "统计范围已明确。" : "完整要求范围未知。" }}</p>
        <p class="coverage-explainer">{{ display.associationMetrics ? "只有程序能将原始依据与具体对象或字段对应起来，才计入第一项。" : "有结果依据的要求包括有记录的失败和来源明确未公开的结果。" }} 两项比例都按要求数计算，工具运行次数不计入。</p>
          <p v-if="display.required > 0 && display.investigationCount !== null" class="coverage-investigated">已调查 {{ display.investigationCount }} / {{ display.required }} 项（调查过不等于获得有效结果）。</p>
          <div v-if="display.stateCounts.length" class="fact-counts" aria-label="已登记需求状态">
            <span v-for="entry in display.stateCounts" :key="entry.state" :data-state="entry.state"><strong>{{ entry.count }}</strong>{{ entry.label }}</span>
          </div>
          <p v-if="display.notDisclosedCount > 0" class="coverage-disclosed">来源明确未公开的信息不计为满足条件。</p>
        <details v-if="proofView.facts.some(f=>f.sourceLabel || f.evidenceLabel || availabilityLabel(f.availability))" class="proof-provenance">
          <summary>各项依据来源</summary>
          <ul class="fact-list">
            <li v-for="fact in proofView.facts.filter(f=>f.sourceLabel || f.evidenceLabel || availabilityLabel(f.availability))" :key="fact.id">
              <strong class="fact-label">{{ fact.label }}</strong>
              <div class="fact-provenance"><small v-if="fact.sourceLabel">{{ fact.sourceLabel }}</small><small v-if="fact.evidenceLabel">{{ fact.evidenceLabel }}</small><small v-if="availabilityLabel(fact.availability)">{{ availabilityLabel(fact.availability) }}</small></div>
            </li>
          </ul>
        </details>
        <p v-if="display.omitted > 0" class="facts-omitted">另有 {{ display.omitted }} 条记录未列出，其中可能包含工具操作。</p>
      </details>
      <details v-if="status && display" class="proof-technical">
        <summary>执行记录</summary>
        <section v-if="status && display" class="host-fact-section host-execution" aria-label="执行记录">
          <h4>执行回执<span>本栏留存 {{ display.execution.length }} 条</span></h4>
          <p class="execution-explainer">这里只列出本版保存的操作。单次操作失败不代表整项要求未满足。</p>
          <p v-if="!display.execution.length" class="facts-empty">本版没有可展示的执行记录。</p>
          <ul v-else class="fact-list">
            <li v-for="fact in display.execution" :key="fact.id">
              <div class="fact-row"><span class="fact-state" :data-state="fact.state">{{ fact.stateLabel }}</span><span class="fact-label">{{ fact.label }}</span></div>
              <div class="source-info">
  <small v-if="availabilityLabel(fact.availability)">{{ availabilityLabel(fact.availability) }}</small>
  <button v-if="fact.proofRef && api && versionId" type="button" class="sm ghost" :disabled="factSourceSelected(executionSection,fact) && sourceBusy" :aria-expanded="factSourceSelected(executionSection,fact)" @click="readSource(fact,false,'facts',factKey(executionSection,fact))">{{ factSourceSelected(executionSection,fact) ? "收起原始回执" : "查看原始回执" }}</button>
</div>
<div v-if="factSourceSelected(executionSection,fact)" class="proof-slice">
  <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy && !sourceText" role="status">正在读取原始记录…</p>
  <p v-if="sourceText && sourceCoverage === 'host_received_partial'">仅收到部分原始内容，无法确认完整结果。</p>
  <div v-if="sourceExcerpt" class="proof-original-excerpt"><small>本项原始依据</small><blockquote>{{ sourceExcerpt }}</blockquote></div>
  <details v-if="sourceText && sourceExcerpt" class="raw-source">
    <summary>展开原始记录</summary><pre>{{ sourceText }}</pre>
    <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(fact,true,'facts',factKey(executionSection,fact))">读取下一段</button>
  </details>
  <template v-else>
    <pre v-if="sourceText">{{ sourceText }}</pre>
    <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(fact,true,'facts',factKey(executionSection,fact))">读取下一段</button>
  </template>
</div>
            </li>
          </ul>
        </section>
      </details>
      </div>
      <div v-if="versionDetail" :id="prefix + '-graph'" :hidden="activeTab !== 'graph'" role="tabpanel" :aria-labelledby="prefix + '-tab-graph'">
        <HostCausalIndex :display="proofView.graph" :relations="proofView.relations" :missing="proofView.missingRelations"
          :filter-fact="filterFact" :fragment-refs="proofView.fragmentRefs" @clear-filter="selectTab('graph')" :facts="status?.facts"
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
      </div>
    </div>
  </details>
</template>
<style scoped>
.assertion-list{list-style:none;margin:0;padding:0;min-width:0}
.proof-conclusion-list .assertion-list>.assertion{padding:5px 0;min-width:0}
.assertion+.assertion{border-top:1px solid var(--border)}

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
.issue-jump{margin:0 0 10px;padding:5px 9px;color:var(--warn);background:var(--warn-soft);border-color:transparent;white-space:normal;font-size:12px}
.proof-conclusion-list{display:grid;grid-template-columns:minmax(0,1fr)}
.proof-conclusion-list li{padding:15px 0}
.proof-conclusion-list li:first-child{padding-top:2px;border:0}
.proof-card-heading,.proof-card-bottom,.proof-tools{display:flex;align-items:center;flex-wrap:wrap;gap:5px 8px;min-width:0}
.proof-card-heading{color:var(--text);font-size:14px}
.proof-card-heading strong{flex:1 1 12em}
.proof-card-heading .fact-state{font-size:12px;max-width:100%;font-weight:500;border-radius:5px;background:var(--accent-soft);color:var(--accent-text);padding:2px 7px}
.proof-card-heading [data-state=failed]{background:var(--danger-soft);color:var(--danger)}
.proof-card-heading [data-state=condition_met]{background:var(--ok-soft);color:var(--ok)}
.proof-card-heading :is([data-state=unknown],[data-state=pending],[data-state=not_disclosed]){background:var(--warn-soft);color:var(--warn)}
.proof-comparison{display:grid;grid-template-columns:minmax(0,1fr);gap:7px}
.proof-comparison>*{padding:9px 11px;border-radius:7px;margin:8px 0 0;background:var(--accent-softer);color:var(--text);font-size:13px;line-height:1.65;white-space:pre-wrap;overflow-wrap:anywhere}
.proof-comparison small{display:block;color:var(--accent-text);font-size:12px;font-weight:500;margin-bottom:2px}
.proof-comparison .proof-evidence,.proof-original-excerpt blockquote{background:var(--surface-2)}
.proof-evidence small{color:var(--text-2)}
.proof-original-excerpt blockquote{padding:7px 9px;margin:5px 0;white-space:pre-wrap;overflow-wrap:anywhere}
.proof-source-caption{margin:6px 0 0;overflow-wrap:anywhere}
.proof-card-bottom{margin-top:6px}
.proof-summary{flex:1 1 15em;overflow-wrap:anywhere}
.proof-tools{gap:3px;margin-left:auto}
.proof-tools button,.proof-unresolved .proof-source{color:var(--accent-text);min-height:32px}
.proof-unresolved{background:var(--warn-soft);border-color:var(--warn-border);padding:10px 12px}
.proof-unresolved summary{font-size:13px;font-weight:500;color:var(--warn)}
.proof-pending-preview{display:block;overflow-wrap:anywhere;margin-top:3px;font-size:12px;font-weight:400}
.proof-unresolved li{display:block;padding:6px 0;min-width:0;border-top:1px solid var(--warn-border)}
.proof-unresolved p,.proof-unresolved small{font-size:12px;color:var(--text-2)}
.unresolved-heading{display:flex;flex-wrap:wrap;align-items:baseline;gap:3px 8px;overflow-wrap:anywhere}
.unresolved-heading strong{font-size:13px;color:var(--text);font-weight:500;min-width:0}
.unresolved-claim{margin:3px 0;white-space:pre-wrap;overflow-wrap:anywhere}
.proof-provenance{margin:7px 0;color:var(--text-2)}
@container proof (min-width:510px){.proof-comparison.paired{grid-template-columns:repeat(2,minmax(0,1fr))}}
@container proof (max-width:400px){
  .proof-tabs button{flex:1;padding:0 3px}
  .proof-comparison>*+*{margin-top:0}
  .proof-card-heading strong{flex-basis:10em}
  .proof-tools button{min-height:36px}
}
.coverage-stats,.proof-technical{min-width:0;margin-top:10px;padding:7px 9px;border:1px solid var(--border);border-radius:6px}
.coverage-stats>summary,.proof-technical>summary,.raw-source>summary{cursor:pointer;color:var(--text-2);font-size:12px;overflow-wrap:anywhere}
.proof-original-excerpt small{color:var(--muted)}.raw-source{min-width:0;margin-top:7px}
.compact{padding:7px 9px}
</style>
