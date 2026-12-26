<script setup vapor>
import { computed } from "vue";
import Icon from "./Icon.vue";
import { ONBOARDING_STEPS } from "../../shared/onboarding";
const props = defineProps({
  state: Object, busy: Boolean, bot: Object, canCreate: Boolean, canChat: Boolean,
  canModels: Boolean, canTools: Boolean, canBrowser: Boolean, hasDraft: Boolean, inSettings: Boolean,
});
const emit = defineEmits(["action", "open-create", "choose-bot", "example", "tasks", "settings"]);
const title = computed(() => ["认识你的热心市民", "交代一个小目标", "跟进任务和成果", "按需设置能力"][props.state.step - 1]);
</script>
<template>
  <section class="onboarding-guide" aria-label="新手教学">
    <div class="guide-heading">
      <div class="guide-progress" aria-label="教学进度">
        <Icon name="sparkles" :size="17" />
        <strong>新手教学</strong>
        <span class="guide-pips" aria-hidden="true">
          <span v-for="n in ONBOARDING_STEPS" :key="n" :class="{ reached: n <= state.step }"></span>
        </span>
        <span class="guide-count" role="status">{{ state.step }} / {{ ONBOARDING_STEPS }}</span>
      </div>
      <div class="guide-dismiss">
        <button type="button" class="ghost" :disabled="busy" @click="emit('action', 'pause')">稍后</button>
        <button type="button" class="ghost" :disabled="busy" @click="emit('action', 'skip')">跳过</button>
      </div>
    </div>
    <div class="guide-main">
      <div class="guide-copy" aria-live="polite">
        <h2>{{ title }}</h2>
        <p v-if="state.step === 1">{{ bot ? '从侧栏选择热心市民，它可以替你处理工作。也能使用朋友共享给你的热心市民。' : canCreate ? '先召唤一位热心市民，给它起个名字；也可以等别人共享给你。' : '你暂时没有热心市民。请管理员开放创建权限或请朋友共享，也可以先了解其他功能。' }}</p>
        <p v-else-if="state.step === 2">{{ canChat ? (hasDraft ? '你已经有输入内容了，教学不会替换它。直接说出目标，需要时再自己发送。' : '告诉它目标即可，不需要先设置复杂流程。试填一个简单例子，发送由你决定。') : '有可对话的热心市民后，直接告诉它目标即可。当前没有可发送消息的权限，先了解下一步。' }}</p>
        <p v-else-if="state.step === 3">任务执行时可以随时查看进度。需要决定的事会提示你；完成后从任务详情查看报告和产物。</p>
        <p v-else>不需要全部配置就能开始。密码只在正式密码本安全输入，不发到聊天中。没有权限的功能不会在这里开放。</p>
      </div>
      <div class="guide-actions">
        <button v-if="state.step === 1 && bot" class="sm" type="button" @click="emit('choose-bot')">选择热心市民</button>
        <button v-else-if="state.step === 1 && canCreate" class="sm" type="button" @click="emit('open-create')">前往召唤</button>
        <button v-if="state.step === 2 && canChat && !hasDraft" class="sm" type="button" @click="emit('example')"><Icon name="chat" :size="14" />填入示例</button>
        <button v-if="state.step === 3 && bot" class="sm" type="button" @click="emit('tasks')"><Icon name="tasks" :size="14" />查看任务</button>
      </div>
    </div>
    <div v-if="state.step === 4" class="guide-settings">
      <button type="button" class="guide-link" @click="emit('settings', 'vault')"><Icon name="key" :size="16" /><span><strong>密码本</strong><small>加密保存账号、密钥，按需授权</small></span><Icon name="right" :size="14" /></button>
      <button v-if="canModels" type="button" class="guide-link" @click="emit('settings', 'scenes')"><Icon name="layers" :size="16" /><span><strong>模型</strong><small>有默认配置时不必更改</small></span><Icon name="right" :size="14" /></button>
      <button v-if="canTools" type="button" class="guide-link" @click="emit('settings', 'capabilities')"><Icon name="plug" :size="16" /><span><strong>技能 / MCP</strong><small>按需连接工具</small></span><Icon name="right" :size="14" /></button>
      <button v-if="canBrowser" type="button" class="guide-link" @click="emit('settings', 'browser')"><Icon name="globe" :size="16" /><span><strong>浏览器</strong><small>查看工作或按需登录服务</small></span><Icon name="right" :size="14" /></button>
    </div>
    <p v-if="inSettings" class="guide-settings-note">教学不会自动离开设置；前往其他页面前，请先保存编辑中的配置。</p>
    <div class="guide-footer">
      <button v-if="state.step > 1" type="button" class="ghost sm" :disabled="busy" @click="emit('action', 'back')"><Icon name="back" :size="14" />上一步</button>
      <button type="button" class="primary sm" :disabled="busy" @click="emit('action', 'next')">{{ state.step === ONBOARDING_STEPS ? '完成教学' : '下一步' }}<Icon :name="state.step === ONBOARDING_STEPS ? 'check' : 'right'" :size="14" /></button>
    </div>
  </section>
</template>
<style scoped>
.onboarding-guide { flex: none; align-self: center; width: min(100% - 24px, 840px); margin: 8px 12px 4px; padding: 12px 16px; border: 1px solid var(--border); border-left: 3px solid var(--accent); border-radius: 12px; background: var(--surface); box-shadow: var(--sh-sm); color: var(--text); }
.guide-heading,.guide-progress,.guide-dismiss,.guide-main,.guide-actions,.guide-footer { display:flex; align-items:center; gap:8px; }
.guide-heading,.guide-main { justify-content:space-between; }
.guide-progress { min-width:0; font-size:12px; color:var(--accent-text, var(--accent)); }
.guide-progress > strong { white-space:nowrap; }
.guide-pips { display:flex; gap:3px; }
.guide-pips > span { width:12px; height:4px; border-radius:4px; background:var(--border); }
.guide-pips > .reached { background:var(--accent); }
.guide-count { color: var(--text-2); white-space:nowrap; font-variant-numeric:tabular-nums; }
.guide-dismiss { flex:none; gap:2px; }
.guide-dismiss button { min-height:32px; font-size:12px; padding:0 7px; }
.guide-copy { min-width:0; }
.guide-copy h2 { font-size:16px; margin:5px 0 3px; }
.guide-copy p { margin:0; font-size:13px; line-height:1.45; color:var(--text-2); }
.guide-actions { flex:none; }
.guide-settings-note { color:var(--text-2); font-size:11px; margin:6px 0 0; }
.guide-footer { justify-content:flex-end; padding-top:8px; }
.guide-footer button { min-height:34px; }
.guide-settings { display:grid; grid-template-columns:repeat(4,minmax(0,1fr)); gap:6px; margin-top:8px; }
.guide-link { display:flex; align-items:center; justify-content:flex-start; text-align:left; gap:6px; min-width:0; min-height:44px; padding:7px; }
.guide-link > .icon-svg:first-child { color:var(--accent); flex:none; }
.guide-link > span { min-width:0; display:grid; gap:2px; }
.guide-link strong { font-size:12px; }
.guide-link small { white-space:normal; font-size:11px; line-height:1.35; color:var(--text-2); }
@media(max-width:650px) {
  .onboarding-guide { width:calc(100% - 16px); margin:5px 8px 2px; padding:8px 10px; }
  .guide-main { align-items:flex-start; flex-wrap:wrap; }
  .guide-copy h2 { font-size:15px; }
  .guide-copy p { font-size:12px; }
  .guide-settings { grid-template-columns:repeat(2,minmax(0,1fr)); }
  .guide-footer { padding-top:4px; }
  .guide-footer button,.guide-dismiss button,.guide-actions button { min-height:36px; }
}
@media(max-width:340px) { .guide-pips { display:none; } }
@media(max-height:500px) { .onboarding-guide { max-height:45vh; overflow:auto; } }
@media(max-width:767px) {
  /* A software keyboard can shrink the visual viewport without resizing the layout viewport. */
  .onboarding-guide { max-height:clamp(56px, calc(var(--app-height, 100dvh) - 340px), 45%); overflow-y:auto; overscroll-behavior:contain; }
}
</style>
