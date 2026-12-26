<script setup vapor>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { deliveryVersionPath } from "./export-meta.js";
import Icon from "./Icon.vue";
import HostCausalIndex from "./HostCausalIndex.vue";
import ProofRelation from "./ProofRelation.vue";
import { hostProofDisplay } from "./host-proof-display.js";
import { hostCoverageDisplay, hostDeliveryIssues } from "./host-coverage-display.js";

const props = defineProps({ acceptance: Object, versionId: String, employeeId: String, taskId: String, groupId: String, api: Function, compact: Boolean, hideSemantic: Boolean, versionDetail: Boolean, causalIndex: Object, coverageIssues: Object, requirementSources: Array, requirementClaims: Array, openCausal: Boolean });
const status = computed(() => props.acceptance?.semantic === "not_performed" && props.acceptance?.factsVersion === 1 ? props.acceptance : null);
const display = computed(() => hostCoverageDisplay(status.value));
const kind = computed(() => status.value?.kind === "host_gaps" ? "交付条件有缺口" : status.value?.kind === "host_partial" ? "部分成果" : "已检查交付条件");
const scope = computed(() => display.value?.scope === "closed" ? "已明确闭合的要求范围" : display.value?.scope === "registered" ? "已登记的要求范围（不是全部潜在要求）" : "完整要求范围未知");
const scopeBadge = computed(() => display.value?.scope === "unknown" || !display.value?.required ? "覆盖范围未确认" : display.value.scope === "registered" ? "仅已登记范围" : "已明确范围");
const issues = computed(() => hostDeliveryIssues(status.value, props.versionDetail ? props.coverageIssues : undefined));
const issueLimit = ref(8), cardLimit=ref(3), relationLimit=ref(3), overviewEl=ref(null);
const proofView=computed(()=>hostProofDisplay(display.value,issues.value,props.versionDetail?props.causalIndex:undefined,
  props.versionDetail?props.requirementSources:undefined,props.versionDetail?props.requirementClaims:undefined));
const claimPairing = computed(() => {
  const paired = proofView.value.cards.filter(fact => fact.claimLinked).length;
  const unpaired = proofView.value.unresolved.filter(issue => issue.claimText && !issue.fact?.claimLinked);
  if (!paired && !unpaired.length) return;
  const unlinked = new Set((props.requirementClaims || []).filter(claim => claim?.citationState === "unlinked").map(claim => claim.factId));
  if (unpaired.some(issue => !unlinked.has(issue.fact?.id))) return;
  return { total: paired + unpaired.length, paired };
});
const pendingPreview=computed(()=>proofView.value.pending.slice(0,2).map(x=>x.label).join("、"));
const meaningfulRelations=computed(()=>proofView.value.relationships.filter(r=>r.process));
const requirementSection={key:"requirements"},executionSection={key:"execution"},issueSection={key:"unresolved"};
const rates = computed(() => [
  {key:"coverage",label:display.value?.associationMetrics ? "程序可对应结果率" : display.value?.scope === "registered" ? "已登记项覆盖率" : "需求覆盖率",value:display.value?.coverage},
  {key:"verified",label:display.value?.scope === "registered" ? "已登记项程序验证率" : "程序验证率",value:display.value?.verified},
]);
const sourceRef = ref(""), sourceText = ref(""), sourceExcerpt=ref(""), sourceError = ref(""), sourceBusy = ref(false), nextOffset = ref(null), sourceCoverage = ref(""), sourceOrigin = ref(""), causalEvent = ref(null);
let sourceRequest;
function clear() {
  sourceRequest?.abort(); sourceRequest = undefined;
  sourceRef.value = ""; sourceText.value = ""; sourceExcerpt.value=""; sourceError.value = ""; sourceBusy.value = false; nextOffset.value = null; sourceCoverage.value = ""; sourceOrigin.value = ""; causalEvent.value = null;
}
watch(() => [props.employeeId, props.taskId, props.groupId, props.versionId, props.api, props.versionDetail, status.value?.digest], () => { clear(); issueLimit.value=8; cardLimit.value=3; relationLimit.value=3; }, { flush: "sync" });
watch(()=>props.openCausal,open=>{if(open&&overviewEl.value)overviewEl.value.open=true;},{flush:"post"});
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
      sourceError.value = "该条原始回执未留存、已省略或当前无权查看。";
      nextOffset.value = null;
      return;
    }
    if(!more){
      const excerpt=(Array.isArray(page.requirementExcerpts)?page.requirementExcerpts:[]).find(x=>x?.factId===fact.id);
      sourceExcerpt.value=typeof excerpt?.text==="string"&&Array.from(excerpt.text).length<=320?excerpt.text:"";
    }
    sourceText.value = more ? sourceText.value + page.result : page.result;
    sourceCoverage.value = page.sourceCoverage || "";
    nextOffset.value = Number.isSafeInteger(page.next) && page.next > offset ? page.next : null;
  } catch {
    if (!controller.signal.aborted && sourceRequest === controller) {
      sourceError.value = "该条原始回执未留存、已省略或当前无权查看。";
      // Revoked access must not leave a previously fetched fragment visible.
      sourceText.value = ""; sourceExcerpt.value=""; nextOffset.value = null;
    }
  } finally {
    if (sourceRequest === controller) sourceBusy.value = false;
  }
}
const factKey = (section, fact) => section.key + ":" + fact.id;
const factSourceSelected = (section, fact) => sourceOrigin.value === "facts" && sourceRef.value === fact.proofRef && causalEvent.value === factKey(section,fact);
const availabilityLabel = value => ({ captured: "已留存原始回执", captured_partial: "仅部分留存", inline: "有限内联片段", preview_only: "仅留存预览", sensitive_omitted: "敏感内容已省略", archive_unavailable: "原回执不可用" }[value] || "");
</script>
<template>
  <details v-if="status || versionDetail" ref="overviewEl" class="host-facts" :class="{compact, gaps: status?.kind === 'host_gaps'}" :open="openCausal || !compact">
    <summary><Icon name="layers" :size="15" /><strong>结论与依据</strong><span v-if="status" class="host-facts-note">{{ scopeBadge }}</span><span v-else class="host-facts-note">本版未留存证据摘要</span></summary>
    <div class="host-facts-content">
      <div v-if="claimPairing" class="proof-pairing">
        <p>本版交付检查 · {{ kind }}</p>
        <p>本版有报告陈述的 {{ claimPairing.total }} 项中，{{ claimPairing.paired }} 项已配对引文。</p>
      </div>
      <p v-if="status && !hideSemantic" class="proof-disclaimer">仅据本版留存记录；未进行语义复核。</p>
      <section class="host-fact-section host-requirements" aria-label="需求与结论依据">
        <p v-if="!proofView.cards.length" class="facts-empty">{{ versionDetail ? '尚无可核对的结论与原始依据对应；这不代表报告未作答。' : '依据对应尚待核对，不代表报告没有给出结果。' }}</p>
        <ul v-if="proofView.cards.length" class="fact-list proof-conclusion-list">
          <li v-for="fact in proofView.cards.slice(0,cardLimit)" :key="fact.id" class="proof-conclusion">
            <div class="proof-card-heading"><strong class="fact-label">{{ fact.label }}</strong><span class="fact-state" :data-state="fact.state">{{ fact.badge }}</span></div>
            <p v-if="fact.claimLinked" class="proof-report-claim"><small>{{ fact.quoteIsClaim ? '报告原句（亦见原始记录）' : '报告称' }}</small>{{ fact.claimText }}</p>
            <div class="proof-evidence" v-if="!fact.quoteIsClaim"><blockquote v-if="fact.evidenceQuote"><small>{{ fact.evidenceQuoteLabel }}</small>{{ fact.evidence }}</blockquote><p v-else>{{ fact.evidence }}</p></div>
            <p v-if="fact.sourceText && (fact.evidenceQuote || fact.quoteIsClaim)" class="proof-source-caption">来源：{{ fact.sourceText }}</p>
            <ProofRelation v-for="relation in fact.related.slice(0,2)" :key="relation.key" :relation="relation" />
            <small v-if="fact.otherRelated || fact.related.length>2" class="proof-limit">其他关联见完整记录。</small>
            <div class="proof-card-bottom">
              <p class="proof-summary">{{ fact.summary }}</p>
              <button v-if="fact.proofRef && api && versionId" type="button" class="sm ghost proof-source" :disabled="factSourceSelected(requirementSection,fact) && sourceBusy" :aria-expanded="factSourceSelected(requirementSection,fact)" :aria-label="factSourceSelected(requirementSection,fact) ? '收起原始回执' : '查看原始回执'" @click="readSource(fact,false,'facts',factKey(requirementSection,fact))">{{ factSourceSelected(requirementSection,fact) ? "收起" : "原证据" }}</button>
            </div>
<div v-if="factSourceSelected(requirementSection,fact)" class="proof-slice">
  <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy && !sourceText" role="status">正在读取授权回执…</p>
  <p v-if="sourceText && sourceCoverage === 'host_received_partial'">宿主只收到部分原始内容，不能据此判断完整结果。</p>
  <div v-if="sourceExcerpt" class="proof-original-excerpt"><small>本项原始依据</small><blockquote>{{ sourceExcerpt }}</blockquote></div>
  <details v-if="sourceText && sourceExcerpt" class="raw-source">
    <summary>展开完整原始回执</summary><pre>{{ sourceText }}</pre>
    <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(fact,true,'facts',factKey(requirementSection,fact))">读取下一段</button>
  </details>
  <template v-else>
    <pre v-if="sourceText">{{ sourceText }}</pre>
    <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(fact,true,'facts',factKey(requirementSection,fact))">读取下一段</button>
  </template>
</div>
          </li>
        </ul>
        <button v-if="proofView.cards.length > cardLimit" type="button" class="sm ghost proof-more" @click="cardLimit += 12">继续查看（其余 {{ proofView.cards.length - cardLimit }} 项）</button>
        <details v-if="proofView.unresolved.length || issues?.unnamedCount > 0 || issues?.omitted > 0" class="requirement-issues proof-unresolved">
          <summary>
            <span>依据待核对或有限制<span v-if="issues?.total > 0"> · {{ issues.total }} 项已登记</span></span>
            <small v-if="pendingPreview" class="proof-pending-preview">{{ pendingPreview }}<template v-if="proofView.pending.length>2 || issues?.omitted>0"> 等</template></small>
          </summary>
          <p>以下仅说明依据的对应与核对情况，不等于报告漏答这些项目。</p>
          <ul v-if="proofView.unresolved.length">
            <li v-for="issue in proofView.unresolved.slice(0,issueLimit)" :key="issue.id">
              <div class="unresolved-heading"><strong>{{ issue.label }}</strong><small>{{ issue.stateLabel }}<template v-if="issue.reasonLabel && issue.reasonLabel !== issue.stateLabel"> · {{ issue.reasonLabel }}</template></small></div>
              <p v-if="issue.claimText && !issue.fact?.claimLinked" class="unresolved-claim">报告称：{{ issue.claimText }}</p>
              <button v-if="!issue.fact?.meaningful && issue.fact?.proofRef && api && versionId" type="button" class="sm ghost proof-source" :disabled="factSourceSelected(issueSection,issue.fact) && sourceBusy" :aria-expanded="factSourceSelected(issueSection,issue.fact)" :aria-label="factSourceSelected(issueSection,issue.fact) ? '收起原始回执' : '查看原始回执'" @click="readSource(issue.fact,false,'facts',factKey(issueSection,issue.fact))">{{ factSourceSelected(issueSection,issue.fact) ? '收起' : '原记录' }}</button>
              <div v-if="issue.fact && factSourceSelected(issueSection,issue.fact)" class="proof-slice">
                <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy && !sourceText" role="status">正在读取授权回执…</p>
                <p v-if="sourceText && sourceCoverage === 'host_received_partial'">宿主只收到部分原始内容，不能据此判断完整结果。</p>
                <div v-if="sourceExcerpt" class="proof-original-excerpt"><small>本项原始依据</small><blockquote>{{ sourceExcerpt }}</blockquote></div>
                <details v-if="sourceText && sourceExcerpt" class="raw-source"><summary>展开完整原始回执</summary><pre>{{ sourceText }}</pre>
                  <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(issue.fact,true,'facts',factKey(issueSection,issue.fact))">读取下一段</button>
                </details>
                <template v-else><pre v-if="sourceText">{{ sourceText }}</pre><button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(issue.fact,true,'facts',factKey(issueSection,issue.fact))">读取下一段</button></template>
              </div>
            </li>
          </ul>
          <button v-if="proofView.unresolved.length > issueLimit" type="button" class="sm ghost" @click="issueLimit += 32">继续显示（还有 {{ proofView.unresolved.length - issueLimit }} 项）</button>
          <p v-if="issues?.omitted > 0">{{ issues.omitted }} 项{{ issues.exact ? '未纳入本版留存明细，不能补造。' : versionDetail ? '未在本版摘要展开，完整明细未提供。' : '未在此摘要展开；对应版本详情可查看已留存明细。' }}</p>
          <p v-if="issues?.unnamedCount > 0">另有 {{ issues.unnamedCount }} 项未登记具体名称，不能凭空列出。</p>
        </details>
      </section>
      <section v-if="versionDetail && (!proofView.causalAvailable || !proofView.relationCount || meaningfulRelations.length)" class="proof-related" aria-label="证据之间可确认的关系">
        <h4 v-if="meaningfulRelations.length">其他可以确认的执行结果</h4>
        <p v-if="!proofView.causalAvailable" class="facts-empty">本版未留存可读取的因果链记录。</p>
        <p v-else-if="!proofView.relationCount" class="facts-empty">仅记录操作与观察，尚无可验证推导。</p>
        <template v-else-if="meaningfulRelations.length">
          <p class="facts-empty">下列记录未绑定到具体报告结论。</p>
          <ProofRelation v-for="relation in meaningfulRelations.slice(0,relationLimit)" :key="relation.key" :relation="relation" />
          <button v-if="meaningfulRelations.length > relationLimit" type="button" class="sm ghost" @click="relationLimit += 12">查看其他 {{ meaningfulRelations.length - relationLimit }} 条关系</button>
        </template>
      </section>
      <details v-if="status && display" class="coverage-stats">
        <summary>覆盖范围与统计</summary>
        <p class="fact-scope">{{ scope }} · {{ display.required === null ? '登记数量未知' : display.required + ' 项已登记要求' }}。{{ display.scope === 'unknown' || display.required === 0 ? '未确定可统计的完整需求，不能计算覆盖率。' : '' }}</p>
          <div class="coverage-rates">
            <div v-for="rate in rates" :key="rate.key" class="coverage-rate" :data-rate="rate.key">
              <span class="coverage-rate-label">{{ rate.label }}</span>
              <strong>{{ rate.value?.percent === null || rate.value?.percent === undefined ? '—' : rate.value.percent + '%' }}</strong>
              <div v-if="rate.value?.fraction" class="coverage-rate-track"><span :style="{width: rate.value.percent + '%'}"></span></div>
              <small v-if="rate.value?.fraction">{{ rate.value.fraction }} · {{ rate.value.suffix }}</small>
              <small v-else>{{ !display.newMetrics ? '本版未独立记录' : display.metricsInvalid ? '记录不一致，比例未确认' : '无可确认比例' }}</small>
            </div>
          </div>
          <template v-if="display.associationMetrics">
            <p v-if="display.sourceAssociationCount!==null && display.toolOutputAssociationCount!==null" class="coverage-investigated">
              原始来源引用：{{ display.sourceAssociationCount }} 项；工具输出引用：{{ display.toolOutputAssociationCount }} 项。
            </p>
            <p v-else class="coverage-explainer">来源与工具引用计数未能确认。</p>
            <p class="coverage-explainer">来源与工具输出可以关联到同一项，不相加。程序可对应率仅统计能机械核对的明确结果，不代表全部调查或业务结论的正确性；0% 不代表报告未作答。</p>
          </template>
          <p v-else class="coverage-explainer">覆盖只计已有有效结果证据的要求，包含有依据的失败或明确未公开结果；程序验证只计确定性条件满足。工具回执数不参与分子。二者均不代表正文事实已经语义复核。</p>
          <p v-if="display.required > 0 && display.investigationCount !== null" class="coverage-investigated">已调查 {{ display.investigationCount }} / {{ display.required }} 项（调查过不等于获得有效结果）。</p>
          <div v-if="display.stateCounts.length" class="fact-counts" aria-label="已登记需求状态">
            <span v-for="entry in display.stateCounts" :key="entry.state" :data-state="entry.state"><strong>{{ entry.count }}</strong>{{ entry.label }}</span>
          </div>
          <p v-if="display.notDisclosedCount > 0" class="coverage-disclosed">明确未公开有留存来源依据；并非已满足。</p>
        <details v-if="proofView.facts.some(f=>f.sourceLabel || f.evidenceLabel || availabilityLabel(f.availability))" class="proof-provenance">
          <summary>各项依据来源</summary>
          <ul class="fact-list">
            <li v-for="fact in proofView.facts.filter(f=>f.sourceLabel || f.evidenceLabel || availabilityLabel(f.availability))" :key="fact.id">
              <strong class="fact-label">{{ fact.label }}</strong>
              <div class="fact-provenance"><small v-if="fact.sourceLabel">{{ fact.sourceLabel }}</small><small v-if="fact.evidenceLabel">{{ fact.evidenceLabel }}</small><small v-if="availabilityLabel(fact.availability)">{{ availabilityLabel(fact.availability) }}</small></div>
            </li>
          </ul>
        </details>
        <p v-if="display.omitted > 0" class="facts-omitted">本版另有 {{ display.omitted }} 条事实未在本栏展开；此处不是完整原始记录，遗漏数量不等于未覆盖需求数。</p>
      </details>
      <details v-if="status || versionDetail" class="proof-technical">
        <summary>展开完整执行记录{{ versionDetail ? '与因果图' : '' }}</summary>
        <p v-if="versionDetail && proofView.missingRelations" class="proof-limit">{{ proofView.missingRelations }} 条关系缺少可见端点，不能补造。</p>
        <section v-if="status && display" class="host-fact-section host-execution" aria-label="执行记录">
          <h4>执行回执<span>本栏留存 {{ display.execution.length }} 条</span></h4>
          <p class="execution-explainer">仅展示本版冻结的宿主工具、操作或观察回执。失败或待确认的执行记录不自动等于某个用户要求失败。</p>
          <p v-if="!display.execution.length" class="facts-empty">本版没有可展示的具体执行记录；不表示没有发生操作。</p>
          <ul v-else class="fact-list">
            <li v-for="fact in display.execution" :key="fact.id">
              <div class="fact-row"><span class="fact-state" :data-state="fact.state">{{ fact.stateLabel }}</span><span class="fact-label">{{ fact.label }}</span></div>
              <div class="source-info">
  <small v-if="availabilityLabel(fact.availability)">{{ availabilityLabel(fact.availability) }}</small>
  <button v-if="fact.proofRef && api && versionId" type="button" class="sm ghost" :disabled="factSourceSelected(executionSection,fact) && sourceBusy" :aria-expanded="factSourceSelected(executionSection,fact)" @click="readSource(fact,false,'facts',factKey(executionSection,fact))">{{ factSourceSelected(executionSection,fact) ? "收起原始回执" : "查看原始回执" }}</button>
</div>
<div v-if="factSourceSelected(executionSection,fact)" class="proof-slice">
  <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy && !sourceText" role="status">正在读取授权回执…</p>
  <p v-if="sourceText && sourceCoverage === 'host_received_partial'">宿主只收到部分原始内容，不能据此判断完整结果。</p>
  <div v-if="sourceExcerpt" class="proof-original-excerpt"><small>本项原始依据</small><blockquote>{{ sourceExcerpt }}</blockquote></div>
  <details v-if="sourceText && sourceExcerpt" class="raw-source">
    <summary>展开完整原始回执</summary><pre>{{ sourceText }}</pre>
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
        <HostCausalIndex v-if="versionDetail" :index="causalIndex" :facts="status?.facts" initially-open
          :can-read="!!api && !!versionId && !!employeeId && !!taskId"
          :selected-event="sourceOrigin === 'causal' ? causalEvent : null" :busy="sourceBusy"
          @read-proof="({key,fact}) => readSource(fact,false,'causal',key)">
          <template #source>
            <div v-if="sourceOrigin === 'causal' && sourceRef" class="proof-slice" aria-label="因果链原始回执">
              <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy && !sourceText" role="status">正在读取授权回执…</p>
              <p v-if="sourceText && sourceCoverage === 'host_received_partial'">宿主只收到部分原始内容，不能据此判断完整结果。</p>
              <div v-if="sourceExcerpt" class="proof-original-excerpt"><small>本项原始依据</small><blockquote>{{ sourceExcerpt }}</blockquote></div>
              <details v-if="sourceText && sourceExcerpt" class="raw-source">
                <summary>展开完整原始回执</summary><pre>{{ sourceText }}</pre>
                <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource({proofRef:sourceRef},true,'causal',causalEvent)">读取下一段</button>
              </details>
              <template v-else>
                <pre v-if="sourceText">{{ sourceText }}</pre>
                <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource({proofRef:sourceRef},true,'causal',causalEvent)">读取下一段</button>
              </template>
            </div>
          </template>
        </HostCausalIndex>
      </details>
    </div>
  </details>
</template>
<style scoped>
.host-facts{min-width:0;border:1px solid var(--border);border-radius:9px;padding:10px 12px;margin:10px 0;color:var(--text);background:var(--surface)}
.host-facts>summary{display:flex;align-items:center;gap:7px;flex-wrap:wrap;cursor:pointer;font-size:13px;list-style:none;min-width:0}
.host-facts>summary:before{content:"›";color:var(--muted);font-size:16px}.host-facts[open]>summary:before{transform:rotate(90deg)}
.host-facts.gaps>summary{color:var(--warn)}.host-facts-note{font-size:11px;color:var(--muted);font-weight:400}.host-facts-rates{margin-left:auto;max-width:100%;font-size:11px;color:var(--text-2);font-variant-numeric:tabular-nums;font-weight:500;overflow-wrap:anywhere}
.host-facts-content{font-size:12px;line-height:1.55;color:var(--text-2);min-width:0}.fact-scope{overflow-wrap:anywhere}
.host-fact-section{min-width:0;margin:12px 0}.host-fact-section+.host-fact-section{border-top:1px solid var(--border);padding-top:12px}
.host-fact-section h4{display:flex;gap:7px;align-items:baseline;flex-wrap:wrap;margin:0 0 6px;font-size:13px;color:var(--text)}
.host-fact-section h4 span{font-size:11px;font-weight:400;color:var(--muted)}
.fact-scope,.coverage-explainer,.execution-explainer,.facts-empty,.facts-omitted{color:var(--muted);overflow-wrap:anywhere;line-height:1.55}
.coverage-rates{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,136px),1fr));gap:7px;margin:9px 0}
.coverage-rate{display:flex;min-width:0;flex-direction:column;gap:4px;padding:9px 10px;border:1px solid var(--border);border-radius:7px;background:var(--surface-2);overflow-wrap:anywhere}
.coverage-rate-label{font-weight:600;color:var(--text-2);font-size:12px}.coverage-rate strong{font-size:20px;font-variant-numeric:tabular-nums;color:var(--text);line-height:1.25}
.coverage-rate small{font-size:11px;color:var(--muted);white-space:normal}
.coverage-rate-track{height:4px;border-radius:4px;overflow:hidden;background:var(--border)}.coverage-rate-track span{display:block;height:100%;background:var(--accent)}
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
.proof-pairing p{margin:2px 0}
.proof-disclaimer,.proof-limit{color:var(--muted);font-size:11px;line-height:1.4;overflow-wrap:anywhere}.proof-disclaimer{margin:5px 0 7px}.host-requirements{margin:6px 0}
.proof-conclusion-list{display:grid;gap:6px}.proof-conclusion-list li{padding:7px 8px;border:1px solid var(--border);border-radius:8px;background:var(--surface)}
.proof-card-heading{display:flex;align-items:baseline;gap:5px 8px;flex-wrap:wrap;color:var(--text);min-width:0}
.proof-card-heading strong{font-size:13px;font-weight:600;min-width:0;flex:1;overflow-wrap:anywhere}.proof-card-heading .fact-state{font-size:11px;max-width:100%;font-weight:500}
.proof-evidence{min-width:0;margin-top:4px}.proof-evidence p,.proof-evidence blockquote,.proof-summary{margin:2px 0;overflow-wrap:anywhere;color:var(--text-2)}
.proof-evidence blockquote,.proof-original-excerpt blockquote{margin:3px 0;padding:6px 8px;background:var(--surface-2);border-left:2px solid var(--border-strong);border-radius:4px;color:var(--text);white-space:pre-wrap;overflow-wrap:anywhere}
.proof-evidence blockquote{margin:2px 0;padding:3px 6px}.proof-evidence blockquote small,.proof-report-claim small{display:block;color:var(--muted);font-size:11px}.proof-report-claim{margin:4px 0;white-space:pre-wrap;overflow-wrap:anywhere;color:var(--text)}.proof-source-caption{margin:3px 0;color:var(--muted);font-size:11px;overflow-wrap:anywhere}.proof-unresolved{background:var(--surface-2);margin:6px 0}.proof-unresolved summary{display:list-item}.proof-pending-preview{display:block;overflow-wrap:anywhere;margin-top:3px;font-weight:400}.proof-unresolved li{display:block;padding:4px 0;min-width:0}.unresolved-heading{display:flex;flex-wrap:wrap;align-items:baseline;gap:3px 8px;overflow-wrap:anywhere}.unresolved-heading strong{font-weight:500;min-width:0}.unresolved-claim{color:var(--text-2);margin:3px 0;white-space:pre-wrap;overflow-wrap:anywhere}.proof-card-bottom{display:flex;align-items:baseline;gap:4px 8px;min-width:0}.proof-summary{flex:1;min-width:0;font-size:11px;color:var(--muted)}.proof-card-bottom .proof-source,.proof-unresolved .proof-source{flex:none;min-height:26px;padding:0 2px;font-size:11px;background:none;border:0;color:var(--accent);text-decoration:underline;text-underline-offset:2px}.proof-limit{margin:3px 0}.proof-more{margin-top:4px}.proof-provenance{margin:7px 0;color:var(--muted)}.proof-provenance>summary{cursor:pointer;font-size:12px}
.proof-related {min-width:0;margin:7px 0}.proof-related h4{display:flex;flex-wrap:wrap;gap:4px 8px;align-items:baseline;font-size:13px;color:var(--text);margin:0 0 5px}
.coverage-stats,.proof-technical{min-width:0;margin-top:10px;padding:7px 9px;border:1px solid var(--border);border-radius:6px}
.coverage-stats>summary,.proof-technical>summary,.raw-source>summary{cursor:pointer;color:var(--text-2);font-size:12px;overflow-wrap:anywhere}
.proof-original-excerpt small{color:var(--muted)}.raw-source{min-width:0;margin-top:7px}
.compact{padding:7px 9px}
</style>
