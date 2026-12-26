<script setup vapor>
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { deliveryVersionPath } from "./export-meta.js";
import Icon from "./Icon.vue";
import HostCausalIndex from "./HostCausalIndex.vue";
import { hostCoverageDisplay, hostDeliveryIssues } from "./host-coverage-display.js";

const props = defineProps({ acceptance: Object, versionId: String, employeeId: String, taskId: String, groupId: String, api: Function, compact: Boolean, hideSemantic: Boolean, versionDetail: Boolean, causalIndex: Object, coverageIssues: Object });
const status = computed(() => props.acceptance?.semantic === "not_performed" && props.acceptance?.factsVersion === 1 ? props.acceptance : null);
const display = computed(() => hostCoverageDisplay(status.value));
const kind = computed(() => status.value?.kind === "host_gaps" ? "交付条件有缺口" : status.value?.kind === "host_partial" ? "部分成果" : "已检查交付条件");
const scope = computed(() => display.value?.scope === "closed" ? "已明确闭合的要求范围" : display.value?.scope === "registered" ? "已登记的要求范围（不是全部潜在要求）" : "完整要求范围未知");
const scopeBadge = computed(() => display.value?.scope === "unknown" || !display.value?.required ? "覆盖范围未确认" : display.value.scope === "registered" ? "仅已登记范围" : "已明确范围");
const issues = computed(() => hostDeliveryIssues(status.value, props.versionDetail ? props.coverageIssues : undefined));
const issueLimit = ref(8);
const sections = computed(() => [
  {key:"requirements",label:"需求覆盖",rows:display.value?.requirements||[]},
  {key:"execution",label:"执行记录",rows:display.value?.execution||[]},
]);
const rates = computed(() => [
  {key:"coverage",label:display.value?.scope === "registered" ? "已登记项覆盖率" : "需求覆盖率",value:display.value?.coverage},
  {key:"verified",label:display.value?.scope === "registered" ? "已登记项程序验证率" : "程序验证率",value:display.value?.verified},
]);
const sourceRef = ref(""), sourceText = ref(""), sourceError = ref(""), sourceBusy = ref(false), nextOffset = ref(null), sourceCoverage = ref(""), sourceOrigin = ref(""), causalEvent = ref(null);
let sourceRequest;
function clear() {
  sourceRequest?.abort(); sourceRequest = undefined;
  sourceRef.value = ""; sourceText.value = ""; sourceError.value = ""; sourceBusy.value = false; nextOffset.value = null; sourceCoverage.value = ""; sourceOrigin.value = ""; causalEvent.value = null;
}
watch(() => [props.employeeId, props.taskId, props.groupId, props.versionId, status.value?.digest], () => { clear(); issueLimit.value=8; }, { flush: "sync" });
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
const factKey = (section, fact) => section.key + ":" + fact.id;
const factSourceSelected = (section, fact) => sourceOrigin.value === "facts" && sourceRef.value === fact.proofRef && causalEvent.value === factKey(section,fact);
const availabilityLabel = value => ({ captured: "已留存原始回执", captured_partial: "仅部分留存", inline: "有限内联片段", preview_only: "仅留存预览", sensitive_omitted: "敏感内容已省略", archive_unavailable: "原回执不可用" }[value] || "");
</script>
<template>
  <details v-if="status && display" class="host-facts" :class="{compact, gaps: status.kind === 'host_gaps'}" :open="status.kind === 'host_gaps' && !compact">
    <summary><Icon :name="status.kind === 'host_gaps' ? 'alert' : 'layers'" :size="15" /><strong>程序验收记录</strong><span class="host-facts-note">{{ kind }} · {{ scopeBadge }}</span><span v-if="!hideSemantic" class="host-facts-note">未进行语义复核</span><span v-if="display.coverage.percent !== null || display.verified.percent !== null" class="host-facts-rates">{{ display.scope === 'registered' ? '登记项覆盖 ' : '需求覆盖 ' }}{{ display.coverage.percent === null ? '—' : display.coverage.percent + '%' }} · 程序验证 {{ display.verified.percent === null ? '—' : display.verified.percent + '%' }}</span></summary>
    <div class="host-facts-content">
      <section v-for="section in sections" :key="section.key" :class="['host-fact-section', 'host-' + section.key]" :aria-label="section.label">
        <h4>{{ section.label }}<span v-if="section.key === 'execution'">本栏留存 {{ section.rows.length }} 条</span></h4>
        <template v-if="section.key === 'requirements'">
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
          <p class="coverage-explainer">覆盖只计已有有效结果证据的要求，包含有依据的失败或明确未公开结果；程序验证只计确定性条件满足。工具回执数不参与分子。二者均不代表正文事实已经语义复核。</p>
          <p v-if="display.required > 0 && display.investigationCount !== null" class="coverage-investigated">已调查 {{ display.investigationCount }} / {{ display.required }} 项（调查过不等于获得有效结果）。</p>
          <div v-if="display.stateCounts.length" class="fact-counts" aria-label="已登记需求状态">
            <span v-for="entry in display.stateCounts" :key="entry.state" :data-state="entry.state"><strong>{{ entry.count }}</strong>{{ entry.label }}</span>
          </div>
          <p v-if="display.notDisclosedCount > 0" class="coverage-disclosed">明确未公开有留存来源依据；并非已满足。</p>
          <details v-if="issues?.items?.length || issues?.unnamedCount > 0" class="requirement-issues">
            <summary>{{ issues.total === 0 && issues.unnamedCount > 0 ? '未确定具体要求 · ' + issues.unnamedCount + ' 项' : '尚未确认或完成 · ' + (issues.total === null ? '本版已留存 ' + issues.items.length : issues.total) + ' 项' }}</summary>
            <ul v-if="issues.items.length">
              <li v-for="issue in issues.items.slice(0,issueLimit)" :key="issue.id">
                <span>{{ issue.label }}</span><small>{{ issue.stateLabel }}<template v-if="issue.reasonLabel && issue.reasonLabel !== issue.stateLabel"> · {{ issue.reasonLabel }}</template></small>
              </li>
            </ul>
            <button v-if="issues.items.length > issueLimit" type="button" class="sm ghost" @click="issueLimit += 32">继续显示（还有 {{ issues.items.length - issueLimit }} 项）</button>
            <p v-if="issues.omitted > 0">{{ issues.omitted }} 项{{ issues.exact ? '未纳入本版留存明细，不能补造。' : versionDetail ? '未在本版摘要展开，完整明细未提供。' : '未在此摘要展开；对应版本详情可查看已留存明细。' }}</p>
            <p v-if="issues.unnamedCount > 0">另有 {{ issues.unnamedCount }} 项未登记具体名称，不能凭空列出。</p>
          </details>
          <p v-if="!section.rows.length" class="facts-empty">{{ display.required > 0 ? '本版未保留可展示的具体要求项，不推断缺失项的状态。' : '本版未登记明确要求项。交付条件检查结束不代表全部需求均已覆盖。' }}</p>
          <p v-else-if="display.required !== null && section.rows.length < display.required" class="facts-empty">本栏仅展示 {{ section.rows.length }} / {{ display.required }} 个已登记项；未展开项不作额外推断。</p>
        </template>
        <template v-else>
          <p class="execution-explainer">仅展示本版冻结的宿主工具、操作或观察回执。失败或待确认的执行记录不自动等于某个用户要求失败。</p>
          <p v-if="!section.rows.length" class="facts-empty">本版没有可展示的具体执行记录；不表示没有发生操作。</p>
        </template>
        <ul v-if="section.rows.length" class="fact-list">
          <li v-for="fact in section.rows" :key="fact.id">
            <div class="fact-row"><span class="fact-state" :data-state="fact.state">{{ fact.stateLabel }}</span><span class="fact-label">{{ fact.label }}</span></div>
            <div v-if="fact.sourceLabel || fact.evidenceLabel || fact.investigated === true && section.key === 'requirements'" class="fact-provenance">
              <small v-if="fact.sourceLabel">{{ fact.sourceLabel }}</small><small v-if="fact.evidenceLabel">{{ fact.evidenceLabel }}</small><small v-if="!fact.evidenceLabel && section.key === 'requirements' && fact.investigated === true">已调查</small>
            </div>
            <div class="source-info">
              <small v-if="availabilityLabel(fact.availability)">{{ availabilityLabel(fact.availability) }}</small>
              <button v-if="fact.proofRef && api && versionId" type="button" class="sm ghost" :disabled="factSourceSelected(section,fact) && sourceBusy" :aria-expanded="factSourceSelected(section,fact)" @click="readSource(fact,false,'facts',factKey(section,fact))">{{ factSourceSelected(section,fact) ? "收起原始回执" : "查看原始回执" }}</button>
            </div>
            <div v-if="factSourceSelected(section,fact)" class="proof-slice">
              <p v-if="sourceError" role="alert">{{ sourceError }}</p><p v-else-if="sourceBusy && !sourceText" role="status">正在读取授权回执…</p>
              <p v-if="sourceText && sourceCoverage === 'host_received_partial'">宿主只收到部分原始内容，不能据此判断完整结果。</p>
              <pre v-if="sourceText">{{ sourceText }}</pre>
              <button v-if="nextOffset !== null" type="button" class="sm" :disabled="sourceBusy" @click="readSource(fact,true,'facts',factKey(section,fact))">读取下一段</button>
            </div>
          </li>
        </ul>
      </section>
      <p v-if="display.omitted > 0" class="facts-omitted">本版另有 {{ display.omitted }} 条事实未在本栏展开；此处不是完整原始记录，遗漏数量不等于未覆盖需求数。</p>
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
.compact{padding:7px 9px}
</style>
