<script setup vapor>
import { computed } from "vue";
import Icon from "./Icon.vue";

const props = defineProps({ display: { type: Object, required: true }, hideSemantic: Boolean });
const rates = computed(() => [
  { key: "coverage", label: props.display.associationMetrics ? "有可核对结果" : "有结果依据", value: props.display.coverage },
  { key: "verified", label: "满足检查条件", value: props.display.verified },
]);
const unavailable = computed(() => {
  if (!props.display.newMetrics) return "本版未独立记录覆盖率。";
  if (props.display.metricsInvalid) return "本版的统计数据不一致，无法计算比例。";
  return "未确定可统计的完整需求，无法计算覆盖率。";
});
</script>

<template>
  <section class="coverage-overview" aria-label="证据链覆盖率">
    <header>
      <strong>证据链覆盖率</strong>
      <span v-if="display.denominator">{{ display.scope === "registered" ? "仅统计已登记的" : "共" }} {{ display.denominator }} 项要求</span>
    </header>
    <div class="coverage-rates">
      <p v-if="!display.denominator" class="coverage-unavailable">{{ unavailable }}</p>
      <template v-else>
        <div v-for="rate in rates" :key="rate.key" class="coverage-rate" :data-rate="rate.key">
          <span>{{ rate.label }}</span>
          <span class="coverage-rate-track" aria-hidden="true"><i :style="{ width: rate.value.percent + '%' }"></i></span>
          <span class="fraction">{{ rate.value.fraction }}</span>
          <strong>{{ rate.value.percent }}%</strong>
        </div>
      </template>
    </div>
    <p v-if="display.associationMetrics && display.sourceAssociationCount !== null" class="coverage-sources">
      <Icon name="file-text" :size="14" />{{ display.sourceAssociationCount }} 项引用原始来源，{{ display.toolOutputAssociationCount }} 项引用工具输出。<template v-if="display.sourceAssociationCount && display.toolOutputAssociationCount">两者可能重合。</template>
    </p>
    <p class="coverage-note">
      <template v-if="display.denominator">检查失败也算有结果。{{ display.associationMetrics ? "只引用原文的项目可能无法自动核对。" : "" }}比例不代表报告准确率。</template>
      <template v-if="!hideSemantic">本版未进行语义复核。</template>
    </p>
  </section>
</template>

<style scoped>
.coverage-overview{background:var(--surface-2);padding:13px 15px;border-radius:10px;color:var(--text-2);overflow-wrap:anywhere}
header{display:flex;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:3px 8px}
header strong{font-size:14px;color:var(--text)}
.coverage-rates{display:grid;gap:8px;margin:12px 0}
.coverage-rate{display:grid;grid-template-columns:7em minmax(20px,1fr) auto 4em;align-items:center;gap:10px;font-variant-numeric:tabular-nums}
.coverage-rate strong{text-align:right;font-size:14px;color:var(--text)}
.coverage-rate-track{height:7px;border-radius:6px;background:var(--border);overflow:hidden}
.coverage-rate-track i{display:block;height:100%;border-radius:inherit;background:var(--accent)}
[data-rate=verified] i{background:var(--ok)}
.coverage-sources{margin-top:9px}.coverage-sources .icon-svg{vertical-align:-2px;margin-right:5px}
.coverage-note,.coverage-unavailable{margin-top:5px}
@container proof (max-width:400px){
  .coverage-overview{padding:11px}
  .coverage-rate{grid-template-columns:minmax(0,1fr) auto auto;gap:4px 10px}
  .coverage-rate-track{grid-column:1/-1;grid-row:2}
}
</style>
