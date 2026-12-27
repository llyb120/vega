<script setup vapor>
import {ref} from "vue";
import {DEMO_RULES, initialDemoPicks, publishDemoRules, importDemoRules} from "./tutorial-scenarios";
const emit=defineEmits(["solved"]);
const author=ref(true), picks=ref(initialDemoPicks()), published=ref(null), imported=ref([]);
function publish() { published.value=publishDemoRules(picks.value); }
function importSnapshot() {
  if (author.value || !published.value) return;
  imported.value=importDemoRules(imported.value,published.value);
  if (imported.value.some(rule=>rule.title===DEMO_RULES.report.title && rule.text===DEMO_RULES.report.versions.V1)) emit("solved");
}
</script>
<template>
  <div class="lab-flow" data-drill="principles">
    <div class="lab-switches" role="group" aria-label="切换示例身份">
      <button type="button" :aria-pressed="author" @click="author=true">作者</button>
      <button type="button" :aria-pressed="!author" @click="author=false">队友</button>
    </div>
    <template v-if="author">
      <div v-for="(rule,id) in DEMO_RULES" :key="id" class="lab-rule">
        <strong>{{ rule.title }}</strong>
        <div class="lab-switches" role="group" :aria-label="rule.title+'版本'">
          <button v-for="(body,version) in rule.versions" :key="version" type="button" :aria-pressed="picks[id]===version" @click="picks[id]=version">{{ version }}</button>
        </div>
        <p>{{ rule.versions[picks[id]] }}</p>
      </div>
      <p class="lab-example"><small>报告示例</small> {{ picks.report==='V1'?'青禾馆够坐：需要 20 座，主厅有 24 座。':'需要 20 座，主厅有 24 座，因此青禾馆够坐。' }}</p>
      <button type="button" @click="publish">模拟发布</button>
      <p v-if="published" aria-live="polite">已发布：{{ published.map(rule=>rule.title).join('、') }}。切到「队友」试试。</p>
    </template>
    <template v-else>
      <div class="lab-inset">
        <strong>团队公开的原则 · 作者：小周</strong>
        <ul v-if="published"><li v-for="rule in published" :key="rule.title">{{ rule.title }}：{{ rule.text }}</li></ul>
        <p v-else>还没有发布。切到「作者」，选好要分享的版本。</p>
        <button type="button" :disabled="!published" @click="importSnapshot">一键导入</button>
      </div>
      <div v-if="imported.length" class="lab-inset" aria-live="polite"><strong>已导入我的原则</strong><p>这些是独立副本，均从本地 V1 开始；不带作者历史，不随作者更新。</p>
        <ul><li v-for="rule in imported" :key="rule.localId">{{ rule.title }} · 我的 {{ rule.localVersion }}：{{ rule.text }}</li></ul>
        <p v-if="!imported.some(rule=>rule.title===DEMO_RULES.report.title && rule.text===DEMO_RULES.report.versions.V1)">这份规则仍是先列过程。请让作者恢复「先给结论」后重新发布。</p>
      </div>
    </template>
  </div>
</template>
