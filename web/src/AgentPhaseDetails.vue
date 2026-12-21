<script setup vapor>
import { computed, ref, watch } from 'vue';
import MessageText from './MessageText.vue';
import { formatToolText, formatToolValue } from './tool-format.js';
import { openImageFromEvent } from './image-lightbox.js';
import { messageDiagnosticsLabel, phaseDiagnosticsSummary, phaseStatusLabel, phaseVerificationInfo } from './agent-phases.js';
import { archiveURL } from './markdown.js';

const props = defineProps({
  phase: { type: Object, required: true },
  archiveBase: String,
  expandAll: { type: Boolean, default: undefined },
  expandVersion: { type: Number, default: 0 },
  debug: { type: Boolean, default: false },
});
const emit = defineEmits(['open']);
const open = ref(!!props.expandAll);
const openedSub = ref({});

watch(
  () => [props.expandAll, props.expandVersion],
  ([next]) => {
    if (next === undefined) return;
    open.value = !!next;
    if (!next) openedSub.value = {};
  },
);

const isSubOpen = (key) => !!openedSub.value[key];
function onSubToggle(key, isOpen) {
  if (!!openedSub.value[key] === isOpen) return;
  openedSub.value = { ...openedSub.value, [key]: isOpen };
}

const cliResult = computed(() => {
  const receipt = props.phase.rows?.find(m => m.seq === props.phase.resultSeq);
  if (!receipt?.text) return '';
  try {
    const parsed = JSON.parse(receipt.text);
    return typeof parsed?.result === 'string' ? parsed.result : '';
  } catch {
    return '';
  }
});
const verification = computed(() => phaseVerificationInfo(props.phase));
const diagnostics = computed(() => phaseDiagnosticsSummary(props.phase));
const statusLabel = computed(() => phaseStatusLabel(props.phase));

function onImageClick(event) {
  if (event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (openImageFromEvent(event, event.currentTarget?.closest?.('.agent-phase'))) {
    event.preventDefault();
  }
}
</script>
<template>
  <details class="agent-phase" :class="phase.name" :open="open" @toggle="open = $event.target.open">
    <summary>
      <strong>{{ phase.name === 'code_agent' ? '编码阶段' : phase.name === 'ui_polish_agent' ? 'UI 精调阶段' : phase.name === 'planner' ? '规划器' : phase.name === 'verifier' ? '验证器' : '浏览器阶段' }}</strong> · {{ phase.task || '查看执行详情' }}
      <small>{{ statusLabel }}</small>
      <span v-if="verification" class="badge phase-badge" :class="verification.tone" :title="verification.title">{{ verification.label }}</span>
      <span v-if="diagnostics" class="badge phase-badge phase-diag" :title="diagnostics.title">{{ diagnostics.label }}</span>
    </summary>
    <section v-if="open">
      <p class="hint">
        {{ phase.name }} · 委托 #{{ phase.seq }}<template v-if="phase.executor"> · {{ phase.executor }}</template><template v-if="phase.resumedBySeq"> · 已在 #{{ phase.resumedBySeq }} 续做</template><template v-if="phase.checkpointed"> · 检查点收尾<template v-if="phase.checkpointTrigger">（{{ phase.checkpointTrigger }}）</template></template>
        <button v-if="phase.phaseSession" type="button" class="sm ghost phase-open" @click="emit('open', phase.phaseSession)">查看完整子阶段</button>
      </p>
      <p v-if="!phase.callId" class="hint">当前页不含委托起点，可向上加载更早记录。</p>
      <p v-if="phase.resultArchived" class="hint phase-archived">
        <strong>完整正文已归档</strong><template v-if="phase.resultArchivePath">：<code>{{ phase.resultArchivePath }}</code></template>（下方展示截取预览）
      </p>
      <div v-if="phase.evidence" class="phase-evidence">
        <p v-if="phase.evidence.filesChanged?.length" class="hint"><strong>改动文件：</strong><code>{{ phase.evidence.filesChanged.join('、') }}</code></p>
        <p v-if="phase.evidence.visitedUrls?.length" class="hint"><strong>访问页面：</strong>{{ phase.evidence.visitedUrls.map(u => u.url).join('、') }}</p>
        <p v-if="phase.evidence.specChecks?.length" class="hint"><strong>Spec 断言：</strong>{{ phase.evidence.specChecks.map(s => `${s.preflight ? 'Pre-flight ' : ''}PASS ${s.passed} / FAIL ${s.failed}${s.blocked ? ` / BLOCKED ${s.blocked}` : ''}${s.missing ? ` / MISSING ${s.missing}` : ''}`).join('；') }}</p>
        <p v-if="phase.evidence.errors?.length" class="hint phase-err"><strong>阻塞/错误：</strong>{{ phase.evidence.errors.join('；') }}</p>
        <div v-if="phase.evidence.screenshots?.length" class="phase-shots">
          <img
            v-for="(s, n) in phase.evidence.screenshots"
            :key="n"
            :src="archiveURL(s.url, debug)"
            alt="阶段截图证据"
            title="点击查看大图"
            loading="lazy"
            decoding="async"
            @click="onImageClick"
          />
        </div>
      </div>
      <template v-for="m in phase.rows || []" :key="m.seq">
        <template v-if="!m.phaseReturned && m.seq !== phase.seq">
          <MessageText v-if="m.role === 'assistant' && m.text" :text="m.displayText || m.text" :archive-base="archiveBase" :debug="debug" />
          <p v-if="m.role === 'assistant' && messageDiagnosticsLabel(m.diagnostics)" class="hint phase-msg-diag" :title="messageDiagnosticsLabel(m.diagnostics).title">{{ messageDiagnosticsLabel(m.diagnostics).label }}</p>
          <details
            v-for="c in m.calls || []"
            :key="c.id"
            @toggle="onSubToggle('c-' + m.seq + '-' + c.id, $event.target.open)"
          >
            <summary>#{{ m.seq }} · 调用 {{ c.name }}</summary>
            <pre v-if="isSubOpen('c-' + m.seq + '-' + c.id)">{{ formatToolValue(c.arguments) }}</pre>
          </details>
          <template v-if="m.role === 'tool'">
            <MessageText v-if="m.seq === phase.resultSeq" :text="cliResult" :archive-base="archiveBase" :debug="debug" />
            <details @toggle="onSubToggle('t-' + m.seq, $event.target.open)">
              <summary>#{{ m.seq }} · {{ m.name }} · {{ m.error ? '错误回执' : (m.name === phase.name && !phase.executor ? '委托回执' : '回执') }}</summary>
              <template v-if="isSubOpen('t-' + m.seq)">
                <pre>{{ formatToolText(m.text) }}</pre>
                <img
                  v-for="(im, n) in m.images || []"
                  :key="n"
                  :src="archiveURL(im.url || (im.blobId ? `/api/blobs/${im.blobId}` : `data:${im.mime};base64,${im.data}`), debug)"
                  alt="工具回执附图"
                  title="点击查看大图"
                  loading="lazy"
                  decoding="async"
                  @click="onImageClick"
                />
              </template>
            </details>
            <ol v-if="m.cliActivity?.steps.length"><li v-for="(s, n) in m.cliActivity.steps" :key="n">{{ s.action }} · <code>{{ s.detail }}</code><template v-if="s.exitCode != null">（退出码 {{ s.exitCode }}）</template></li></ol>
            <p v-if="m.cliActivity?.omitted" class="hint">另有 {{ m.cliActivity.omitted }} 项未记录。</p>
          </template>
        </template>
      </template>
      <p v-if="phase.executor === 'antigravity'" class="hint">此 CLI 只返回最终文本，不提供逐步操作。</p>
    </section>
  </details>
</template>
<style scoped>
.agent-phase { margin: .45rem 0; padding: .55rem .8rem; border-left: 3px solid var(--muted); overflow-wrap: anywhere; }
.agent-phase.ui_polish_agent { border-left-color: #db2777; }
.agent-phase.planner { border-left-color: #2563eb; }
.agent-phase.verifier { border-left-color: #0f766e; }
summary { cursor: pointer; } small { color: var(--muted); } section { margin-top: .5rem; } pre { white-space: pre-wrap; tab-size: 4; } img { max-width: 100%; max-height: 360px; cursor: zoom-in; }
.phase-open { margin-left: .5rem; } .phase-evidence { margin: .4rem 0; } .phase-err { color: var(--danger, #c93b6b); } .phase-shots { display: flex; flex-wrap: wrap; gap: 6px; margin-top: .3rem; }
.phase-badge { margin-left: .4rem; vertical-align: middle; }
.phase-diag { font-weight: 400; color: var(--text-2); }
.phase-archived { margin: .35rem 0; padding: .35rem .55rem; border: 1px solid var(--warn-border); border-radius: var(--r-sm); background: var(--warn-soft); color: var(--warn); }
.phase-archived code { color: inherit; }
.phase-msg-diag { margin: .15rem 0 .35rem; font-size: 11px; }
</style>
