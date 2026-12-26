<script setup vapor>
import { computed, ref, watch, onBeforeUnmount } from "vue";
import Icon from "./Icon.vue";
import MessageText from "./MessageText.vue";
import FileCard from "./FileCard.vue";
import { formatBeijing } from "../../shared/time";

const props = defineProps({
  detail: { type: Object, default: null },
  fallbackStage: { type: Object, default: null },
  selectedCallId: { type: String, default: "" },
  busy: { type: Boolean, default: false },
  error: { type: String, default: "" },
  archiveBase: { type: String, default: "" },
  expandAll: { type: Boolean, default: false },
  expandVersion: { type: Number, default: 0 },
  debug: { type: Boolean, default: false },
  formatAttempt: { type: Function, default: null },
  loadInputArchive: { type: Function, default: null },
});
const emit = defineEmits(["back-to-main", "jump-to-seq", "select-call", "retry"]);

const bodyMode = ref("preview");
const folds = ref({});
const inputArchive = ref(null), archivePage = ref(null), archiveBusy = ref(false), archiveError = ref("");
let archiveRequest = null;
function clearArchive() {
  archiveRequest?.abort();
  archiveRequest = null;
  inputArchive.value = null;
  archivePage.value = null;
  archiveBusy.value = false;
  archiveError.value = "";
}
onBeforeUnmount(clearArchive);
async function requestArchive(component, page) {
  if (!props.loadInputArchive || !props.detail?.rootSessionId || !props.detail?.call?.id) return;
  archiveRequest?.abort();
  const ctrl = new AbortController();
  archiveRequest = ctrl;
  archiveBusy.value = true;
  archiveError.value = "";
  try {
    const value = await props.loadInputArchive({ rootSessionId: props.detail.rootSessionId,
      callId: props.detail.call.id, component, page, signal: ctrl.signal });
    if (ctrl.signal.aborted || archiveRequest !== ctrl) return;
    if (component === undefined) { inputArchive.value = value; archivePage.value = null; }
    else archivePage.value = value;
  } catch (err) {
    if (!ctrl.signal.aborted && archiveRequest === ctrl) archiveError.value = err?.message || "读取归档失败";
  } finally {
    if (archiveRequest === ctrl) archiveBusy.value = false;
  }
}
const archiveSource = { input: "本次送审数据包", history: "前序复核上下文", recovery: "空结论恢复提示" };
const archiveReason = { sensitive_content: "含敏感字段，已省略本条", non_visible_role: "非可见消息，未归档",
  component_size_limit: "超过单条扫描上限", call_size_limit: "超过单次归档上限", non_text: "无可见文本" };
const archiveState = { historical_not_archived: "历史版本未归档完整入参，不可还原",
  expired_or_missing: "归档已被保留限额清理或缺失", capture_failed: "此次调用未能保存完整入参" };
const chars = n => Number.isFinite(n) ? n.toLocaleString() : "未知";


watch(
  () => props.detail?.call?.id,
  () => {
    bodyMode.value = "preview";
    folds.value = {};
    clearArchive();
  },
);

watch(
  () => [props.expandAll, props.expandVersion],
  () => {
    folds.value = {};
  },
);

function isFoldOpen(key, defaultOpen = false) {
  if (key in folds.value) return folds.value[key];
  return props.expandAll ? true : defaultOpen;
}

function onFoldToggle(key, open) {
  if (isFoldOpen(key) === open) return;
  folds.value = { ...folds.value, [key]: open };
}

const ROLE_LABELS = {
  audit: "交付审计",
  precheck: "预审",
  planner: "规划器",
  verifier: "验证器",
};

const MODE_LABELS = {
  review: "终审复核",
  read_continuation: "只读补读续审",
  reference_repair: "引用编号修复",
  preview: "编码阶段摘录复核",
  precheck: "异步预审",
  advisor: "只读顾问调用",
};

// The top card describes the selected raw call, not the aggregate verdict
// while its exact detail request is still loading.
const rawStage = computed(() => props.fallbackStage?.reviewGroup
  ? props.fallbackStage.reviewMembers?.find(m => m.id === props.selectedCallId) || null
  : props.fallbackStage);
const roleKey = computed(() => props.detail?.call?.role || rawStage.value?.kind || "audit");
const roleLabel = computed(() => ROLE_LABELS[roleKey.value] || "交付审计");

const modeLabel = computed(() => {
  const d = props.detail;
  if (!d) return "审计调用详情";
  const base = MODE_LABELS[d.mode] || "终审复核";
  const parts = [base];
  if (d.call?.section) {
    parts.push(
      d.call.totalSections && d.call.totalSections > 1
        ? `第 ${d.call.section}/${d.call.totalSections} 段`
        : `第 ${d.call.section} 段`,
    );
  }
  if (d.readStep) parts.push(`第 ${d.readStep} 次补读`);
  return parts.join(" · ");
});

const verdictMeta = computed(() => {
  const d = props.detail;
  const status = d?.call?.status || rawStage.value?.callStatus;
  if (status === "running" || d?.verdict === "running") {
    const role = d?.call?.role || rawStage.value?.kind;
    if (role === "audit" || role === "precheck") return { label: "历史复核已停止 · 无结束记录", tone: "muted", live: false };
    return { label: "调用进行中", tone: "info", live: true };
  }
  const v = d?.verdict || rawStage.value?.callVerdict;
  if (v === "passed") return { label: "宿主接受审计通过判定", tone: "ok", live: false };
  if (v === "gaps") {
    const count = d?.submission?.outcome?.missingCount || d?.submission?.outcome?.missing?.length || 0;
    return { label: count ? `退回补证 · ${count} 项待核查` : "发现证据缺口", tone: "err", live: false };
  }
  if (v === "read_request") return { label: "只读补查材料", tone: "info", live: false };
  if (v === "reference_repair") return { label: "引用编号修复", tone: "muted", live: false };
  if (v === "preview") {
    const safe = d?.transcript?.parsedReply?.kind === "preview" ? d.transcript.parsedReply.safe : undefined;
    return {
      label: safe === true ? "模型建议阶段摘录" : safe === false ? "模型不建议阶段摘录" : "阶段摘录复核",
      tone: "info",
      live: false,
    };
  }
  if (v === "unknown") return { label: "无确切宿主判定", tone: "muted", live: false };
  if (v === "unavailable" || status === "failed" || status === "stopped") {
    return { label: status === "stopped" ? "审计已中断" : "复核未完成", tone: "warn", live: false };
  }
  return { label: status === "returned" ? "调用已返回" : "审计记录", tone: "muted", live: false };
});

const durationText = computed(() => {
  const call = props.detail?.call;
  const attMs = props.detail?.attempt?.elapsedMs;
  const ms = Number.isFinite(attMs) && attMs > 0
    ? attMs
    : (call?.endedAt && call?.at && call.endedAt >= call.at ? call.endedAt - call.at : null);
  if (ms === null) return "";
  return ms < 1000 ? `${ms} 毫秒` : `${(ms / 1000).toFixed(2)} 秒`;
});

const startedAtText = computed(() => {
  const ts = props.detail?.call?.at || rawStage.value?.updated;
  return ts ? formatBeijing(ts) : "";
});

const endedAtText = computed(() => {
  const ts = props.detail?.call?.endedAt;
  return ts ? formatBeijing(ts) : "";
});

const outcome = computed(() => props.detail?.submission?.outcome || null);
const parsedReply = computed(() => props.detail?.transcript?.parsedReply || null);
const hasProposal = computed(() => {
  const sub = props.detail?.submission;
  if (!sub) return false;
  return Boolean(
    sub.summary ||
    sub.evidence ||
    sub.deliverable ||
    sub.caveats?.length ||
    sub.files?.length,
  );
});

const basisLabel = computed(() => {
  const b = outcome.value?.basis;
  if (b === "receipts") return "原始执行回执核验（receipts）";
  if (b === "answer") return "正文内容直接满足（answer）";
  return "";
});

const attemptTimingLine = computed(() => {
  const a = props.detail?.attempt;
  if (!a) return "";
  return typeof props.formatAttempt === "function" ? props.formatAttempt(a) : "";
});

const usageSummary = computed(() => {
  const u = props.detail?.transcript?.usage;
  const a = props.detail?.attempt;
  const parts = [];
  if (Number.isFinite(a?.inputChars) && a.inputChars > 0) parts.push(`输入 ${a.inputChars.toLocaleString()} 字符`);
  if (Number.isFinite(u?.input) && u.input > 0) parts.push(`输入 ${u.input.toLocaleString()} tokens`);
  if (Number.isFinite(u?.cacheRead) && u.cacheRead > 0) parts.push(`缓存命中 ${u.cacheRead.toLocaleString()} tokens`);
  const outTokens = Number.isFinite(u?.output) ? u.output : a?.outputTokens;
  if (Number.isFinite(outTokens)) parts.push(`输出 ${outTokens.toLocaleString()} tokens`);
  if (Number.isFinite(a?.outputBudget) && a.outputBudget > 0) parts.push(`上限 ${a.outputBudget.toLocaleString()} tokens`);
  return parts.join(" · ");
});

function formatAttemptRow(attempt) {
  if (typeof props.formatAttempt === "function") return props.formatAttempt(attempt);
  return `第 ${attempt.section || 1} 段 · ${attempt.outcome || ""}`;
}
</script>

<template>
  <div class="flow-audit-view" data-testid="flow-call-detail-view">
    <section v-if="fallbackStage?.reviewGroup" class="audit-card review-group-card" data-testid="review-flow-group">
      <div class="section-head-row">
        <h3>{{ fallbackStage.title }} · 同一复核阶段</h3>
        <span class="audit-tag">{{ fallbackStage.reviewMembers?.length || 0 }} 次调用</span>
      </div>
      <p>{{ fallbackStage.preview }}</p>
      <details class="review-group-members">
        <summary>展开内部调用记录</summary>
        <ol class="attempts-list">
          <li v-for="member in fallbackStage.reviewMembers || []" :key="member.id" class="attempt-item"
            :class="{ current: member.id === selectedCallId }">
            <span class="attempt-text">{{ member.taskSummary }}<small>{{ member.resultSummary }}</small></span>
            <span v-if="member.id === selectedCallId" class="audit-tag accent">当前查看</span>
            <button v-else type="button" class="sm ghost" @click="emit('select-call', member.id)">查看此次实际调用</button>
          </li>
        </ol>
      </details>
      <p v-if="fallbackStage.resultSummary?.includes('截断')" class="hint">原始索引可能已截断，仅展示当前可访问的实际调用。</p>
    </section>
    <!-- Top Summary Card -->
    <section class="audit-card audit-hero" :class="roleKey">
      <div class="audit-hero-top">
        <div class="audit-identity">
          <span class="audit-role-pill" :class="roleKey">{{ roleLabel }}</span>
          <strong class="audit-mode-title">{{ modeLabel }}</strong>
          <span v-if="detail?.backup" class="audit-tag warn">备用模型</span>
          <span v-if="detail?.call?.retry && !detail?.backup" class="audit-tag">重试</span>
          <span v-if="detail?.emptyRecovery" class="audit-tag">空结论恢复</span>
        </div>
        <span class="verdict-badge" :class="verdictMeta.tone">
          <span v-if="verdictMeta.live" class="dot info pulse"></span>
          {{ verdictMeta.label }}
        </span>
      </div>

      <p v-if="detail?.summaryText || rawStage?.preview || rawStage?.resultSummary" class="audit-lead">
        {{ detail?.summaryText || rawStage?.preview || rawStage?.resultSummary }}
      </p>

      <dl class="audit-meta-grid">
        <template v-if="startedAtText">
          <dt>{{ detail?.call?.receipt ? "记录时间" : "开始时间" }}</dt>
          <dd>
            {{ startedAtText }}
            <template v-if="endedAtText"> → {{ endedAtText }}</template>
            <template v-if="durationText">（耗时 {{ durationText }}）</template>
          </dd>
        </template>
        <template v-if="detail?.model">
          <dt>复核模型</dt>
          <dd><code>{{ detail.model }}</code></dd>
        </template>
        <template v-if="detail?.call?.sectionFile || detail?.call?.sectionFocus">
          <dt>分段范围</dt>
          <dd>{{ [detail.call.sectionFile, detail.call.sectionFocus].filter(Boolean).join(" · ") }}</dd>
        </template>
        <template v-if="usageSummary">
          <dt>规模与用量</dt>
          <dd>{{ usageSummary }}</dd>
        </template>
        <template v-if="attemptTimingLine">
          <dt>执行诊断</dt>
          <dd>{{ attemptTimingLine }}</dd>
        </template>
      </dl>

      <div class="audit-hero-actions">
        <button
          v-if="detail?.rootSessionId && Number.isFinite(detail?.jumpSeq)"
          type="button"
          class="sm primary"
          @click="emit('jump-to-seq', detail.rootSessionId, detail.jumpSeq)"
        >
          <Icon name="code" :size="13" />
          <span>定位到主控提交记录 (#{{ detail.jumpSeq }})</span>
        </button>
        <button type="button" class="sm" @click="emit('back-to-main')">
          <span>返回主控会话</span>
        </button>
      </div>
    </section>

    <div v-if="error" class="banner error" role="alert">
      <span>{{ error }}</span>
      <button type="button" class="sm ghost" :disabled="busy" @click="emit('retry')">重试</button>
    </div>

    <p v-if="busy && !detail" class="context-note" role="status">
      <span class="spinner"></span>正在读取交付审计具体内容…
    </p>

    <template v-if="detail">
      <!-- Legacy Advisor View (planner / verifier without child session) -->
      <section v-if="detail.mode === 'advisor'" class="audit-card">
        <h3>{{ roleLabel }}结论</h3>
        <div v-if="detail.advisor?.findings?.length" class="audit-findings">
          <div v-for="(f, idx) in detail.advisor.findings" :key="idx" class="finding-item" :class="f.status">
            <strong>{{ f.id }} · {{ f.status === 'aligned' ? '已对齐' : '存在偏差' }}</strong>
            <p>{{ f.note }}</p>
            <small v-if="f.refs?.length">依据：{{ f.refs.join("、") }}</small>
          </div>
        </div>
        <div v-if="detail.advisor?.text" class="audit-prose">
          <MessageText :text="detail.advisor.text" :archive-base="archiveBase" :debug="debug" />
        </div>
        <p v-else-if="!detail.advisor?.findings?.length" class="audit-empty-note">该次顾问调用未附带额外正文记录。</p>
      </section>

      <!-- Delivery Audit / Precheck Verdict & Evidence Section -->
      <section v-else class="audit-card">
        <h3>审计判定与核查明细</h3>

        <div v-if="detail.transcript?.error" class="audit-callout warn" role="alert">
          <strong>调用异常说明：</strong>{{ detail.transcript.error }}
        </div>

        <!-- Read-only session READ / FIND command -->
        <div v-if="parsedReply?.kind === 'read_request'" class="audit-read-cmd">
          <span class="read-cmd-label">只读复核会话补查指令</span>
          <code>{{ parsedReply.command }}</code>
          <p class="hint">审计模型在本次调用中暂缓最终判定，按快照编号补读原始段落或执行回执，收到补读结果后在下一轮继续裁决。</p>
        </div>

        <!-- Coding Interim Preview result -->
        <div v-else-if="parsedReply?.kind === 'preview'" class="audit-verdict-block">
          <p><strong>模型阶段摘录建议（非宿主验收）：</strong>{{ parsedReply.safe ? "建议展示局部事实；宿主验收结果未归档" : "存在未涵盖风险或缺少独立回执支持，模型不建议展示" }}</p>
          <div v-if="parsedReply.facts?.length" class="audit-sublist">
            <strong>模型给出的局部事实</strong>
            <ul>
              <li v-for="(f, i) in parsedReply.facts" :key="i">
                {{ f.text }}
                <small v-if="f.refs?.length">（引用：{{ f.refs.join("、") }}）</small>
              </li>
            </ul>
          </div>
          <div v-if="parsedReply.limits?.length" class="audit-sublist">
            <strong>未完成限制说明</strong>
            <ol>
              <li v-for="(l, i) in parsedReply.limits" :key="i">{{ l.text }}</li>
            </ol>
          </div>
        </div>

        <!-- Reference repair result -->
        <div v-else-if="detail.mode === 'reference_repair'" class="audit-verdict-block">
          <p>本次调用仅对审计判定中已识别的回执引用编号进行格式归一整理，不改变审计通过/退回结论。</p>
          <p v-if="parsedReply?.kind === 'reference_repair' && parsedReply.groups?.length">
            <strong>整理后引用分组：</strong>
            <code>{{ parsedReply.groups.map((g) => g.join(", ") || "∅").join(" | ") }}</code>
          </p>
        </div>

        <!-- A raw answer can be rejected by the host. Keep model and host outcomes separate. -->
        <p v-if="parsedReply?.kind === 'verdict'" class="hint">
          模型原始判定：{{ parsedReply.passed ? "通过" : "退回" }}；{{ detail.verdict === 'unknown' ? '无确切宿主判定记录' : detail.verdict === 'unavailable' ? '本次未通过宿主验收' : '宿主判定见下方' }}。
        </p>

        <!-- Missing evidence / Refusal gaps -->
        <div v-if="outcome?.missing?.length" class="audit-gaps-box">
          <div class="gaps-head">
            <strong>{{ outcome.verdict === 'unavailable' ? '复核未完成原因' : `待补证缺口清单（共 ${outcome.missing.length} 项）` }}</strong>
            <span v-if="outcome.reusedReview" class="audit-tag">复用上次未变更判定</span>
          </div>
          <ol class="audit-gaps-list">
            <li v-for="(gap, i) in outcome.missing" :key="i">{{ gap }}</li>
          </ol>
          <p v-if="outcome.next" class="gaps-next"><strong>后续处理提示：</strong>{{ outcome.next }}</p>
        </div>

        <!-- Passed verdict details -->
        <div v-else-if="outcome?.verdict === 'passed' && detail.verdict === 'passed'" class="audit-pass-box">
          <div class="pass-row">
            <span v-if="basisLabel"><strong>核验依据：</strong>{{ basisLabel }}</span>
            <span v-if="Number.isFinite(outcome?.refCount)"><strong>本次判定有效引用：</strong>{{ outcome.refCount }} 条</span>
            <span v-if="outcome?.deliveryQuality">
              <strong>交付质量：</strong>{{ outcome.deliveryQuality === 'partial' ? '部分交付（含已披露未验证项）' : '完整交付' }}
            </span>
          </div>

          <div v-if="!detail.submission?.finalOutcome && outcome?.refs?.length" class="audit-refs-block">
            <strong>本次可确切归属的执行回执引用（{{ outcome.refs.length }} 条）</strong>
            <div class="ref-chips">
              <template v-for="r in outcome.refs" :key="r.ref">
                <button
                  v-if="r.sessionId && r.seq"
                  type="button"
                  class="ref-chip clickable"
                  :title="`点击跳转到 ${r.label} 查看原始回执`"
                  @click="emit('jump-to-seq', r.sessionId, r.seq)"
                >
                  <span>{{ r.label }}</span>
                  <code v-if="r.tool">{{ r.tool }}</code>
                </button>
                <span v-else class="ref-chip">
                  <code>{{ r.label || r.ref }}</code>
                </span>
              </template>
            </div>
          </div>

          <div v-if="outcome?.excluded?.length" class="audit-sublist">
            <strong>用户补充已明确豁免/收窄项</strong>
            <ul>
              <li v-for="(ex, i) in outcome.excluded" :key="i">
                <code>{{ ex.id }}</code> — 引用原文：“{{ ex.quote }}”
              </li>
            </ul>
          </div>

          <div v-if="outcome?.resolved?.length" class="audit-sublist">
            <strong>后续补查已闭环项</strong>
            <ul>
              <li v-for="(rs, i) in outcome.resolved" :key="i">
                <code>{{ rs.id }}</code> — 补证回执：<code>{{ (rs.refs || []).join("、") }}</code>
              </li>
            </ul>
          </div>
        </div>

        <p v-else-if="detail.verdict === 'gaps'" class="audit-empty-note">宿主判定本次有证据缺口。具体说明见本轮提交整体结果及审计模型原文。</p>
        <p v-else-if="detail.verdict === 'unknown'" class="audit-empty-note">调用返回不等于验收通过。只有可确切归属本次调用的宿主判定才会显示为通过或退回。</p>
        <p
          v-else-if="detail.call?.status === 'running'"
          class="audit-empty-note"
        >{{ ["audit","precheck"].includes(detail.call?.role) ? "历史独立复核已停用，保留已记录的调用；尚无结束记录。" : "调用进行中，尚无结束记录。" }}</p>
        <p
          v-else-if="!parsedReply && !detail.transcript?.error"
          class="audit-empty-note"
        >该次调用已完成响应返回（详见下方送审内容与执行指标）。</p>

        <div v-if="detail.submission?.finalOutcome" class="audit-sublist">
          <p class="hint">
            <strong>本轮提交整体结果：</strong>{{ detail.submission.finalOutcome.verdict === 'passed'
              ? (detail.submission.finalOutcome.deliveryQuality === 'partial' ? '部分交付' : '已交付')
              : detail.submission.finalOutcome.verdict === 'pending' ? '历史复核已停用，原稿尚未验收'
              : detail.submission.finalOutcome.verdict === 'not_reviewed' ? (detail.submission.finalOutcome.pendingAcceptance ? '仍待用户确认，未通过独立复核' : '已记录提交，未记录独立复核通过')
              : detail.submission.finalOutcome.verdict === 'unavailable' ? '复核未完成' : detail.submission.finalOutcome.verdict === 'gaps' ? '尚有缺口' : '编码阶段摘录' }}。此结果不代表每次模型调用都已通过。
          </p>
          <div v-if="detail.submission.finalOutcome.verdict === 'passed' && detail.submission.finalOutcome.refs?.length" class="audit-refs-block">
            <strong>本轮提交验收引用（{{ detail.submission.finalOutcome.refs.length }} 条）</strong>
            <div class="ref-chips">
              <template v-for="r in detail.submission.finalOutcome.refs" :key="r.ref">
                <button v-if="r.sessionId && r.seq" type="button" class="ref-chip clickable"
                  :title="`点击跳转到 ${r.label} 查看原始回执`"
                  @click="emit('jump-to-seq', r.sessionId, r.seq)">
                  <span>{{ r.label }}</span><code v-if="r.tool">{{ r.tool }}</code>
                </button>
                <span v-else class="ref-chip"><code>{{ r.label || r.ref }}</code></span>
              </template>
            </div>
          </div>
          <ol v-if="detail.submission.finalOutcome.missing?.length">
            <li v-for="(gap, i) in detail.submission.finalOutcome.missing" :key="i">{{ gap }}</li>
          </ol>
          <p v-if="detail.submission.finalOutcome.next" class="hint">{{ detail.submission.finalOutcome.next }}</p>
          <template v-if="detail.submission.finalOutcome.excluded?.length">
            <strong>本轮整体豁免/收窄项</strong>
            <ul>
              <li v-for="(ex, i) in detail.submission.finalOutcome.excluded" :key="i">
                <code>{{ ex.id }}</code> — 引用原文：“{{ ex.quote }}”
              </li>
            </ul>
          </template>
          <template v-if="detail.submission.finalOutcome.resolved?.length">
            <strong>本轮整体补证闭环项</strong>
            <ul>
              <li v-for="(rs, i) in detail.submission.finalOutcome.resolved" :key="i">
                <code>{{ rs.id }}</code> — 补证回执：<code>{{ (rs.refs || []).join("、") }}</code>
              </li>
            </ul>
          </template>
        </div>
      </section>

      <!-- Multi-attempt table when a submission involved multiple sections, reads, or backup failover -->
      <section v-if="detail.attempts?.length > 1" class="audit-card">
        <h3>同轮送审全部调用记录（共 {{ detail.attempts.length }} 次）</h3>
        <ol class="attempts-list">
          <li
            v-for="(att, idx) in detail.attempts"
            :key="idx"
            class="attempt-item"
            :class="{ current: att.flowCallId === detail.call.flowCallId }"
          >
            <span class="attempt-text">{{ formatAttemptRow(att) }}</span>
            <span v-if="att.flowCallId === detail.call.flowCallId" class="audit-tag accent">当前查看</span>
            <button
              v-else-if="att.flowCallId"
              type="button"
              class="sm ghost"
              @click="emit('select-call', att.flowCallId)"
            >查看此次调用</button>
          </li>
        </ol>
      </section>

      <!-- Submitted Delivery Proposal -->
      <section v-if="hasProposal" class="audit-card">
        <div class="section-head-row">
          <h3>送审交付内容</h3>
          <div v-if="detail.submission?.deliverable" class="segmented body-view-toggle" role="group" aria-label="送审正文视图">
            <button type="button" :aria-pressed="bodyMode === 'preview'" @click="bodyMode = 'preview'">预览</button>
            <button type="button" :aria-pressed="bodyMode === 'raw'" @click="bodyMode = 'raw'">原文</button>
          </div>
        </div>

        <div v-if="detail.submission.summary" class="proposal-field">
          <span class="field-label">交付摘要</span>
          <p class="field-value">{{ detail.submission.summary }}</p>
        </div>

        <div v-if="detail.submission.evidence" class="proposal-field">
          <span class="field-label">证据与核验说明</span>
          <p class="field-value pre-line">{{ detail.submission.evidence }}</p>
        </div>

        <div v-if="detail.submission.caveats?.length" class="proposal-field">
          <span class="field-label">注意事项 / 未验证项</span>
          <ul class="caveats-list">
            <li v-for="(c, i) in detail.submission.caveats" :key="i">{{ c }}</li>
          </ul>
        </div>

        <details
          v-if="detail.submission.deliverable"
          class="audit-fold proposal-body-fold"
          :open="isFoldOpen('deliverable', true)"
          @toggle="onFoldToggle('deliverable', $event.target.open)"
        >
          <summary>送审报告正文（{{ detail.submission.deliverable.length.toLocaleString() }} 字符）</summary>
          <div v-if="isFoldOpen('deliverable', true)" class="proposal-body-box">
            <MessageText
              v-if="bodyMode === 'preview'"
              :text="detail.submission.deliverable"
              :archive-base="archiveBase"
              :debug="debug"
              report
            />
            <pre v-else class="raw-pre">{{ detail.submission.deliverable }}</pre>
          </div>
        </details>

        <div v-if="detail.submission.files?.length" class="proposal-field">
          <span class="field-label">送审附件（{{ detail.submission.files.length }}）</span>
          <div class="proposal-files">
            <FileCard v-for="(f, i) in detail.submission.files" :key="i" :file="f" :debug="debug" />
          </div>
        </div>
      </section>

      <section v-if="loadInputArchive && detail.transcript?.inputArchiveAvailable" class="audit-card" aria-label="完整送审入参归档">
        <h3>完整送审入参归档</h3>
        <p class="hint">保存本次调用前宿主实际提交的可见文本（包含补读对话），不含系统提示词、私有推理、图片/文件数据或供应商请求体。链接、路径及敏感内容已脱敏，业务内容仍需谨慎分享。</p>
        <button v-if="!inputArchive" type="button" class="sm" :disabled="archiveBusy" @click="requestArchive()">{{ archiveBusy ? '读取中…' : '查看归档' }}</button>
        <p v-if="archiveError" role="alert" class="hint">{{ archiveError }}</p>
        <p v-if="inputArchive && inputArchive.state !== 'recorded'" role="status" class="hint">{{ archiveState[inputArchive.state] || '此调用无可用归档' }}</p>
        <template v-if="inputArchive?.state === 'recorded'">
          <p class="hint">保存 {{ chars(inputArchive.savedChars) }} / 原始 {{ chars(inputArchive.originalChars) }} 字符；脱敏会改变长度。<span v-if="inputArchive.historyOmitted">此前 {{ inputArchive.historyOmitted }} 条上下文超出保留上限。</span></p>
          <ol class="input-archive-list">
            <li v-for="c in inputArchive.components" :key="c.index">
              <strong>{{ archiveSource[c.source] }} · #{{ c.index + 1 }}</strong>
              <small>{{ c.role === 'assistant' ? '审计模型' : c.role === 'user' ? '宿主材料' : '已排除' }} · {{ chars(c.savedChars) }} / {{ chars(c.originalChars) }} 字符<span v-if="c.redacted"> · 已脱敏</span><span v-if="c.truncated"> · 已截断</span><span v-if="c.omitted"> · {{ archiveReason[c.omitted] || '未保存' }}</span></small>
              <button v-if="c.pages" type="button" class="sm ghost" :disabled="archiveBusy" @click="requestArchive(c.index,0)">查看原文（{{ c.pages }} 页）</button>
              <div v-if="archivePage?.component === c.index" class="archive-page">
                <div class="section-head-row">
                  <button type="button" class="sm ghost" :disabled="archiveBusy || archivePage.page <= 0" @click="requestArchive(c.index, archivePage.page - 1)">上一页</button>
                  <span role="status">{{ archivePage.page + 1 }} / {{ archivePage.pages }}</span>
                  <button type="button" class="sm ghost" :disabled="archiveBusy || archivePage.page + 1 >= archivePage.pages" @click="requestArchive(c.index, archivePage.page + 1)">下一页</button>
                </div>
                <pre class="raw-pre">{{ archivePage.text }}</pre>
              </div>
            </li>
          </ol>
        </template>
      </section>

      <!-- Model Thinking & Raw Audit Transcript -->
      <section class="audit-card">
        <h3>审计模型推理与交互原文</h3>

        <p v-if="detail.transcript?.historicalOnly" class="callout info historical-note">
          <Icon name="info" :size="14" />
          <span>该次审计执行于历史版本会话中，仅显示可确切归属的审计判定；历史记录未单独存档模型原文，不能推定该调用已通过。</span>
        </p>

        <template v-else>
          <details
            v-if="detail.transcript?.thinking"
            class="audit-fold reasoning"
            :open="isFoldOpen('thinking', false)"
            @toggle="onFoldToggle('thinking', $event.target.open)"
          >
            <summary>思考过程（{{ detail.transcript.thinking.length.toLocaleString() }} 字符）</summary>
            <pre v-if="isFoldOpen('thinking', false)" class="raw-pre">{{ detail.transcript.thinking }}</pre>
          </details>

          <details
            v-if="detail.transcript?.history?.length"
            class="audit-fold"
            :open="isFoldOpen('history', true)"
            @toggle="onFoldToggle('history', $event.target.open)"
          >
            <summary>只读复核上下文与补读对话（{{ detail.transcript.history.length }} 条消息）</summary>
            <div v-if="isFoldOpen('history', true)" class="audit-history-turns">
              <div v-for="(turn, idx) in detail.transcript.history" :key="idx" class="history-turn" :class="turn.role">
                <span class="turn-role">{{ turn.role === "assistant" ? "审计模型" : "宿主快照材料" }}</span>
                <pre class="raw-pre">{{ turn.text }}</pre>
              </div>
            </div>
          </details>

          <details
            v-if="detail.transcript?.reply"
            class="audit-fold"
            :open="isFoldOpen('reply', true)"
            @toggle="onFoldToggle('reply', $event.target.open)"
          >
            <summary>审计模型原始输出</summary>
            <pre v-if="isFoldOpen('reply', true)" class="raw-pre">{{ detail.transcript.reply }}</pre>
          </details>

          <details
            v-if="detail.transcript?.recoveryHint"
            class="audit-fold"
            :open="isFoldOpen('recovery', false)"
            @toggle="onFoldToggle('recovery', $event.target.open)"
          >
            <summary>空结论恢复提示</summary>
            <pre v-if="isFoldOpen('recovery', false)" class="raw-pre">{{ detail.transcript.recoveryHint }}</pre>
          </details>

          <details
            v-if="detail.transcript?.input"
            class="audit-fold"
            :open="isFoldOpen('input', false)"
            @toggle="onFoldToggle('input', $event.target.open)"
          >
            <summary>送审数据包快照（已脱敏 · {{ detail.transcript.input.length.toLocaleString() }} 字符）</summary>
            <pre v-if="isFoldOpen('input', false)" class="raw-pre">{{ detail.transcript.input }}</pre>
          </details>

          <p
            v-if="!detail.transcript?.thinking && !detail.transcript?.reply && !detail.transcript?.input"
            class="audit-empty-note"
          >暂无原始推理或正文输出。</p>
        </template>
      </section>
    </template>
  </div>
</template>

<style scoped>
.input-archive-list { padding: 0; list-style: none; }
.input-archive-list li { border-top: 1px solid var(--border); padding: 8px 0; overflow-wrap: anywhere; }
.input-archive-list small { display: block; margin: 4px 0; color: var(--muted); }
.archive-page { margin: 6px 0; min-width: 0; }
.flow-audit-view { display: flex; flex-direction: column; gap: 14px; padding-bottom: 24px; color: var(--text); }
.audit-card { padding: 14px 16px; border: 1px solid var(--border); border-radius: var(--r-lg, 12px); background: var(--surface); }
.audit-card h3 { margin: 0 0 10px; font-size: 14px; font-weight: 600; color: var(--text); }
.audit-hero { border-left: 4px solid #7e22ce; background: color-mix(in srgb, #7e22ce 3%, var(--surface)); }
.audit-hero.precheck { border-left-color: #a16207; background: color-mix(in srgb, #a16207 3%, var(--surface)); }
.audit-hero.planner { border-left-color: #2563eb; background: color-mix(in srgb, #2563eb 3%, var(--surface)); }
.audit-hero.verifier { border-left-color: #0f766e; background: color-mix(in srgb, #0f766e 3%, var(--surface)); }

.audit-hero-top { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.audit-identity { display: flex; flex-wrap: wrap; align-items: center; gap: 7px; min-width: 0; }
.audit-role-pill {
  padding: 2px 8px;
  border-radius: 999px;
  background: color-mix(in srgb, #7e22ce 14%, var(--surface));
  color: #7e22ce;
  font-size: 11.5px;
  font-weight: 700;
}
.audit-role-pill.precheck { background: color-mix(in srgb, #a16207 14%, var(--surface)); color: #a16207; }
.audit-role-pill.planner { background: color-mix(in srgb, #2563eb 14%, var(--surface)); color: #2563eb; }
.audit-role-pill.verifier { background: color-mix(in srgb, #0f766e 14%, var(--surface)); color: #0f766e; }
.audit-mode-title { font-size: 14px; color: var(--text); }

.audit-tag {
  padding: 1px 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--surface-2);
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
}
.audit-tag.warn { border-color: var(--warn-border); background: var(--warn-soft); color: var(--warn); }
.audit-tag.accent { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); }

.verdict-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
}
.verdict-badge.ok { background: var(--ok-soft); color: var(--ok); }
.verdict-badge.err { background: var(--danger-soft); color: var(--danger); }
.verdict-badge.warn { background: var(--warn-soft); color: var(--warn); }
.verdict-badge.info { background: var(--accent-soft); color: var(--accent-text); }
.verdict-badge.muted { background: var(--surface-2); color: var(--muted); }

.audit-lead { margin: 8px 0 0; color: var(--text-2); font-size: 13px; line-height: 1.55; overflow-wrap: anywhere; }

.audit-meta-grid {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 5px 12px;
  margin: 10px 0 0;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--r-md, 8px);
  background: var(--surface);
  font-size: 12px;
}
.audit-meta-grid dt { color: var(--muted); white-space: nowrap; }
.audit-meta-grid dd { margin: 0; color: var(--text-2); overflow-wrap: anywhere; }

.audit-hero-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }

.audit-callout.warn {
  margin: 0 0 10px;
  padding: 8px 11px;
  border: 1px solid var(--warn-border);
  border-radius: var(--r-md, 8px);
  background: var(--warn-soft);
  color: var(--warn);
  font-size: 12.5px;
  overflow-wrap: anywhere;
}

.audit-read-cmd {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--r-md, 8px);
  background: var(--surface-2);
}
.read-cmd-label { font-size: 11.5px; font-weight: 600; color: var(--accent-text); }
.audit-read-cmd code { font-family: var(--mono); font-size: 13px; color: var(--text); overflow-wrap: anywhere; }
.audit-read-cmd .hint { margin: 0; font-size: 12px; color: var(--muted); }

.audit-gaps-box {
  padding: 10px 12px;
  border: 1px solid var(--danger-border, var(--warn-border));
  border-radius: var(--r-md, 8px);
  background: color-mix(in srgb, var(--danger-soft) 55%, var(--surface));
}
.gaps-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 6px; font-size: 13px; color: var(--danger); }
.audit-gaps-list { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 6px; font-size: 13px; line-height: 1.6; overflow-wrap: anywhere; }
.gaps-next { margin: 10px 0 0; padding-top: 8px; border-top: 1px dashed var(--border); font-size: 12px; color: var(--text-2); line-height: 1.55; overflow-wrap: anywhere; }

.audit-pass-box { display: flex; flex-direction: column; gap: 10px; font-size: 13px; }
.pass-row { display: flex; flex-wrap: wrap; gap: 8px 18px; color: var(--text-2); }
.audit-refs-block { display: flex; flex-direction: column; gap: 7px; }
.ref-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.ref-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 2px 9px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--surface-2);
  color: var(--text);
  font-size: 12px;
}
.ref-chip.clickable { cursor: pointer; background: var(--surface); }
.ref-chip.clickable:hover { border-color: var(--accent); color: var(--accent-text); background: var(--accent-softer); }
.ref-chip code { font-size: 11px; color: var(--muted); }

.audit-sublist { margin-top: 8px; font-size: 12.5px; line-height: 1.6; overflow-wrap: anywhere; }
.audit-sublist ul, .audit-sublist ol { margin: 4px 0 0; padding-left: 20px; }

.attempts-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
.attempt-item {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: var(--surface-2);
  font-size: 12px;
}
.attempt-item.current { border-color: #7e22ce; background: color-mix(in srgb, #7e22ce 7%, var(--surface)); }
.attempt-text { flex: 1; min-width: 180px; color: var(--text-2); overflow-wrap: anywhere; }

.section-head-row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px; }
.section-head-row h3 { margin: 0; }
.body-view-toggle > button { min-height: 24px; padding: 0 9px; }

.proposal-field { margin-bottom: 10px; }
.proposal-field:last-child { margin-bottom: 0; }
.field-label { display: block; margin-bottom: 3px; font-size: 11.5px; font-weight: 600; color: var(--muted); }
.field-value { margin: 0; font-size: 13px; line-height: 1.6; color: var(--text); overflow-wrap: anywhere; }
.field-value.pre-line { white-space: pre-line; }
.caveats-list { margin: 4px 0 0; padding-left: 20px; font-size: 12.5px; line-height: 1.55; color: var(--text-2); }
.proposal-files { display: flex; flex-wrap: wrap; gap: 8px; }

.audit-fold {
  margin-top: 8px;
  border: 1px solid var(--border);
  border-radius: var(--r-md, 8px);
  background: var(--surface-2);
  overflow: hidden;
}
.audit-fold:first-of-type { margin-top: 0; }
.audit-fold > summary {
  padding: 8px 12px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-2);
  cursor: pointer;
  user-select: none;
}
.audit-fold > summary:hover { color: var(--text); background: color-mix(in srgb, var(--text) 4%, transparent); }
.proposal-body-box {
  max-height: min(60vh, 38rem);
  overflow: auto;
  padding: 12px 14px;
  border-top: 1px solid var(--border);
  background: var(--surface);
  overflow-wrap: anywhere;
}
.raw-pre {
  margin: 0;
  max-height: min(52vh, 32rem);
  overflow: auto;
  padding: 10px 12px;
  border-top: 1px solid var(--border);
  background: var(--surface);
  font: 12px/1.6 var(--mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.audit-history-turns { display: flex; flex-direction: column; gap: 8px; padding: 10px; border-top: 1px solid var(--border); background: var(--surface); }
.history-turn { border: 1px solid var(--border); border-radius: 7px; overflow: hidden; }
.turn-role { display: block; padding: 4px 10px; background: var(--surface-2); font-size: 11px; font-weight: 600; color: var(--muted); }
.historical-note { margin: 0; }
.audit-empty-note { margin: 0; font-size: 12.5px; color: var(--muted); }
.audit-findings { display: flex; flex-direction: column; gap: 8px; margin-bottom: 10px; }
.finding-item { padding: 8px 11px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface-2); font-size: 12.5px; }
.finding-item p { margin: 4px 0; }
@media (max-width: 600px) {
  .audit-meta-grid { grid-template-columns: 1fr; gap: 3px; }
}

.review-group-card { display: grid; gap: 8px; }
.review-group-card p { margin: 0; }
.review-group-members summary { cursor: pointer; font-weight: 600; padding-block: 6px; }
.review-group-members .attempt-text { min-width: 0; overflow-wrap: anywhere; }
.review-group-members .attempt-text small { display: block; color: var(--text-2); }
</style>
