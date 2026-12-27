<script setup vapor>
import { computed, defineVaporAsyncComponent, ref, watch } from "vue";
import PageHeader from "./PageHeader.vue";
import Icon from "./Icon.vue";
const ProviderSettings = defineVaporAsyncComponent(() => import("./ProviderSettings.vue"));
const SceneSettings = defineVaporAsyncComponent(() => import("./SceneSettings.vue"));
const SchedulerSettings = defineVaporAsyncComponent(() => import("./SchedulerSettings.vue"));
const TokenBudgetSettings = defineVaporAsyncComponent(() => import("./TokenBudgetSettings.vue"));
const WorkPrinciplesSettings = defineVaporAsyncComponent(() => import("./WorkPrinciplesSettings.vue"));
const ExternalMcpSettings = defineVaporAsyncComponent(() => import("./ExternalMcpSettings.vue"));
const VaultSettings = defineVaporAsyncComponent(() => import("./VaultSettings.vue"));
const TriggerSettings = defineVaporAsyncComponent(() => import("./TriggerSettings.vue"));
const props = defineProps({
  api: Function,
  config: Object,
  models: Array,
  userId: String,
  tab: String,
  admin: Boolean,
  canExecute: Boolean,
  employees: Array,
  tokenBudget: Object,
});
const emit = defineEmits(["saved", "error", "notice", "tab", "budget-updated", "restart-tutorial","open-tutorial-examples"]);
const TRIGGERS = ["triggers", "触发器", "zap", "热心市民发送消息、任务结论或生成新产物时调用接口"];
const PRINCIPLES = ["principles", "公共工作原则", "scroll", "当前账号名下的热心市民共用"];
const ADMIN_SECTIONS = [["providers", "服务商", "server", "模型服务商与可用模型"], ["scenes", "场景模型", "layers", "不同工作场景使用的模型"], ["scheduler", "任务调度", "tasks", "全站和每位热心市民的并发上限"], ["token-budget", "预算与熔断", "shield", "每日 Token 与金额（USD）预算上限与熔断保护"], PRINCIPLES, ["external-mcp", "对外 MCP", "plug", "让外部客户端与热心市民或群聊对话"], ["vault", "密码本", "key", "加密保存账号、密钥和 SSH 私钥，可指定适用的热心市民"], TRIGGERS];
const OPERATOR_SECTIONS = [["providers", "我的服务商", "server", "配置个人模型服务商与可用模型"], ["scenes", "我的场景模型", "layers", "配置个人场景模型，或一键复用管理员配置"], ["vault", "密码本", "key", "加密保存账号、密钥和 SSH 私钥，可指定适用的热心市民"], ["external-mcp", "对外 MCP", "plug", "让外部客户端与热心市民或群聊对话"], PRINCIPLES, TRIGGERS];
const VIEWER_SECTIONS = [["vault", "密码本", "key", "加密保存账号、密钥和 SSH 私钥，可指定适用的热心市民"], ["external-mcp", "对外 MCP", "plug", "让外部客户端与热心市民或群聊对话"], PRINCIPLES];
const sections = computed(() => (props.admin ? ADMIN_SECTIONS : props.canExecute ? OPERATOR_SECTIONS : VIEWER_SECTIONS));
const first = computed(() => (props.admin || props.canExecute ? "providers" : "vault"));
// The open section lives in the address (/settings/scenes) so refresh keeps it.
const section = ref("providers");
const visited = ref(new Set());
function markVisited(id) {
  if (!id || visited.value.has(id)) return;
  const next = new Set(visited.value);
  next.add(id);
  visited.value = next;
}
watch([() => props.tab, sections], ([tab, list]) => {
  const next = list.some(([id]) => id === tab) ? String(tab) : first.value;
  section.value = next;
  markVisited(next);
}, { immediate: true });
watch(section, (id) => {
  markVisited(id);
  if (id !== (props.tab || first.value)) emit("tab", id === first.value ? "" : id);
});
</script>
<template>
  <PageHeader :title="admin ? '系统设置' : '设置'" :subtitle="sections.find((entry) => entry[0] === section)?.[3] || ''">
    <button type="button" class="sm" @click="emit('restart-tutorial')"><Icon name="sparkles" :size="15" />重新观看教学</button>
  </PageHeader>
  <div class="settings-layout">
    <nav class="settings-nav" aria-label="设置分类">
      <button type="button" @click="emit('open-tutorial-examples')"><Icon name="sparkles" :size="16"/><span>功能示例</span></button>
      <button v-for="[id, label, icon] in sections" :key="id" type="button" :class="{ selected: section === id }" :aria-current="section === id ? 'page' : undefined" @click="section = id">
        <Icon :name="icon" :size="16" /><span>{{ label }}</span><span v-if="id === 'token-budget' && tokenBudget?.tripped" class="dot danger pulse nav-alert-dot" aria-label="已熔断"></span>
      </button>
    </nav>
    <div class="settings-content">
      <template v-if="admin || canExecute">
        <div v-if="visited.has('providers')" v-show="section === 'providers'"><ProviderSettings :api="api" :config="config" :user-id="userId" :personal="!admin" @saved="emit('saved', $event)" @error="emit('error', $event)" @notice="emit('notice', $event)" /></div>
        <div v-if="visited.has('scenes')" v-show="section === 'scenes'"><SceneSettings :api="api" :config="config" :models="models" :personal="!admin" @saved="emit('saved', $event)" @open-providers="section = 'providers'" @error="emit('error', $event)" @notice="emit('notice', $event)" /></div>
      </template>
      <template v-if="admin">
        <div v-if="visited.has('scheduler')" v-show="section === 'scheduler'"><SchedulerSettings :api="api" :config="config" :active="section === 'scheduler'" @saved="emit('saved', $event)" @error="emit('error', $event)" @notice="emit('notice', $event)" /></div>
        <div v-if="visited.has('token-budget')" v-show="section === 'token-budget'"><TokenBudgetSettings :api="api" :summary="tokenBudget" @updated="emit('budget-updated', $event)" @error="emit('error', $event)" @notice="emit('notice', $event)" /></div>
      </template>
      <div v-if="visited.has('principles')" v-show="section === 'principles'"><WorkPrinciplesSettings :key="userId" :api="api" @error="emit('error', $event)" @notice="emit('notice', $event)" /></div>
      <div v-if="visited.has('external-mcp')" v-show="section === 'external-mcp'"><ExternalMcpSettings :api="api" :employees="employees || []" @error="emit('error', $event)" @notice="emit('notice', $event)" /></div>
      <div v-if="visited.has('vault')" v-show="section === 'vault'"><VaultSettings :api="api" :user-id="userId" :employees="employees || []" @error="emit('error', $event)" @notice="emit('notice', $event)" /></div>
      <div v-if="canExecute && visited.has('triggers')" v-show="section === 'triggers'"><TriggerSettings :api="api" :employees="employees || []" @error="emit('error', $event)" @notice="emit('notice', $event)" /></div>
    </div>
  </div>
</template>
<style scoped>
.settings-layout { display: grid; grid-template-columns: 200px minmax(0, 1fr); flex: 1; min-height: 0; background: var(--page-bg, var(--bg)); }
.settings-nav { display: grid; align-content: start; gap: 2px; padding: 16px 8px; border-right: 1px solid var(--border); }
.settings-nav button { position: relative; justify-content: flex-start; gap: 10px; width: 100%; min-height: 36px; padding: 0 10px; border: 0; background: transparent; color: var(--text-2); font-weight: 500; }
.settings-nav button:hover:not(:disabled) { background: var(--surface-3); }
.settings-nav button.selected { background: var(--nav-active-bg, var(--surface)); color: var(--text); box-shadow: var(--nav-active-shadow, var(--sh-sm)); }
.settings-nav button.selected::before { content: ""; position: absolute; left: 3px; top: 8px; bottom: 8px; width: 3px; border-radius: 999px; background: var(--nav-bar-bg, var(--accent)); box-shadow: 0 0 8px color-mix(in srgb, var(--accent) 50%, transparent); opacity: var(--nav-bar-on, 0); pointer-events: none; }
.settings-nav button .icon-svg { color: var(--muted); }
.settings-nav button.selected .icon-svg { color: var(--accent); }
.settings-nav button .nav-alert-dot { margin-left: auto; }
.settings-content { min-width: 0; min-height: 0; overflow-y: auto; padding: 20px 24px 40px; scrollbar-width: thin; }
.settings-content > * { max-width: 880px; }
.settings-content :deep(.card-head) { display: grid; gap: 2px; margin-bottom: 14px; }
.settings-content :deep(.card-head.row) { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.settings-content :deep(.card-head h3) { font-size: 15px; }
@media (max-width: 899px) {
  .settings-layout { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
  .settings-nav { display: flex; gap: 4px; padding: 8px 12px; overflow-x: auto; border-right: 0; border-bottom: 1px solid var(--border); background: var(--surface); scrollbar-width: none; }
  .settings-nav::-webkit-scrollbar { display: none; }
  .settings-nav button { flex: none; width: auto; min-height: 32px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface); }
  .settings-nav button.selected { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); box-shadow: none; }
  .settings-content { padding: 12px 12px 32px; }
}
</style>
