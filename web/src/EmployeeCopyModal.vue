<script setup vapor>
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { hasStoredSecret } from "../../shared/mcp-config";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import Icon from "./Icon.vue";

const ROLE_LABELS = {
  admin: "管理员",
  operator: "操作用户",
  viewer: "只读用户",
};

const props = defineProps({
  open: Boolean,
  employee: Object,
  currentUser: Object,
  /** Optional Vega App.vue `api(path, method, data)` helper; falls back to fetch("/api" + path). */
  api: Function,
  /** Optional CSRF token used only when `api` prop is omitted. */
  csrfToken: String,
});

const emit = defineEmits(["close", "copied"]);

const searchInput = ref(null);
const loadingTargets = ref(false);
const targetsError = ref("");
const targets = ref([]);
const searchQuery = ref("");
const selectedUserId = ref("");
const customName = ref("");
const includeMcpSecrets = ref(false);
const bypassQuota = ref(false);

const capsLoaded = ref(false);
const skillCount = ref(0);
const mcpCount = ref(0);
const mcpHasSecrets = ref(false);
const mcpHasOAuth = ref(false);

const submitting = ref(false);
const errorMsg = ref("");
const quotaExceeded = ref(false);
const result = ref(null);

let loadSeq = 0;

const isAdmin = computed(() => props.currentUser?.role === "admin");

const sourceMemoryCount = computed(() => {
  const emp = props.employee;
  if (!emp) return null;
  if (typeof emp.memoryCount === "number") return emp.memoryCount;
  if (Array.isArray(emp.memories)) {
    return emp.memories.filter((m) => m && m.status === "active").length;
  }
  return null;
});

const sortedTargets = computed(() => {
  const myId = props.currentUser?.id || "";
  return [...targets.value].sort((a, b) => {
    const aSelf = a.id === myId ? 1 : 0;
    const bSelf = b.id === myId ? 1 : 0;
    if (aSelf !== bSelf) return aSelf - bSelf;
    return String(a.username || "").localeCompare(String(b.username || ""), undefined, { sensitivity: "base" });
  });
});

const filteredTargets = computed(() => {
  const q = searchQuery.value.trim().toLowerCase();
  if (!q) return sortedTargets.value;
  return sortedTargets.value.filter((u) => String(u.username || "").toLowerCase().includes(q));
});

const selectedTarget = computed(() =>
  targets.value.find((u) => u.id === selectedUserId.value) || null,
);

const namePlaceholder = computed(() => {
  const base = props.employee?.name || "热心市民";
  return `留空保持「${base}」，重名自动追加 (副本)`;
});

const canSubmit = computed(() =>
  !submitting.value &&
  !loadingTargets.value &&
  Boolean(props.employee?.id) &&
  Boolean(selectedUserId.value),
);

async function request(path, method = "GET", data) {
  if (typeof props.api === "function") {
    return await props.api(path, method, data);
  }
  const normalizedMethod = String(method || "GET").toUpperCase();
  const response = await fetch(`/api${path}`, {
    method: normalizedMethod,
    credentials: "same-origin",
    headers: {
      ...(normalizedMethod !== "GET" && props.csrfToken ? { "X-CSRF-Token": props.csrfToken } : {}),
      ...(data !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  let body = {};
  try {
    body = await response.json();
  } catch {
    body = {};
  }
  if (!response.ok) {
    const message =
      body?.data?.error ||
      body?.statusMessage ||
      body?.message ||
      (typeof body?.error === "string" ? body.error : "") ||
      response.statusText ||
      "请求失败";
    throw Object.assign(Error(message), {
      status: response.status,
      code: body?.data?.code || body?.code || "",
      data: body?.data,
    });
  }
  return body;
}

function resetState() {
  searchQuery.value = "";
  selectedUserId.value = "";
  customName.value = "";
  includeMcpSecrets.value = false;
  bypassQuota.value = false;
  errorMsg.value = "";
  quotaExceeded.value = false;
  result.value = null;
  submitting.value = false;
}

async function loadModalData() {
  const empId = props.employee?.id;
  if (!empId) return;
  const seq = ++loadSeq;
  loadingTargets.value = true;
  targetsError.value = "";
  capsLoaded.value = false;
  skillCount.value = 0;
  mcpCount.value = 0;
  mcpHasSecrets.value = false;
  mcpHasOAuth.value = false;

  const targetsPromise = request("/employees/copy-targets")
    .then((res) => {
      if (seq !== loadSeq || !props.open) return;
      targets.value = Array.isArray(res?.users) ? res.users : [];
      if (selectedUserId.value && !targets.value.some((u) => u.id === selectedUserId.value)) {
        selectedUserId.value = "";
      }
    })
    .catch((err) => {
      if (seq !== loadSeq || !props.open) return;
      targets.value = [];
      targetsError.value = err?.message || "加载目标用户列表失败";
    })
    .finally(() => {
      if (seq === loadSeq) loadingTargets.value = false;
    });

  const capsPromise = request(`/employees/${encodeURIComponent(empId)}/capabilities`)
    .then((caps) => {
      if (seq !== loadSeq || !props.open) return;
      const skills = Array.isArray(caps?.skills) ? caps.skills : [];
      const mcp = Array.isArray(caps?.mcp) ? caps.mcp : [];
      skillCount.value = skills.length;
      mcpCount.value = mcp.length;
      mcpHasSecrets.value = mcp.some((item) => hasStoredSecret(item?.config));
      mcpHasOAuth.value = mcp.some((item) => Boolean(item?.oauth?.authorized));
      capsLoaded.value = true;
    })
    .catch(() => {
      // Capabilities preview is best-effort; backend enforces actual copy behavior.
    });

  await Promise.allSettled([targetsPromise, capsPromise]);
}

function selectTarget(userId) {
  selectedUserId.value = userId;
  errorMsg.value = "";
  quotaExceeded.value = false;
  bypassQuota.value = false;
}

async function submitCopy(forceBypass = false) {
  if (!canSubmit.value || !props.employee?.id) return;
  const shouldBypass = isAdmin.value && (forceBypass || bypassQuota.value);
  submitting.value = true;
  errorMsg.value = "";
  quotaExceeded.value = false;
  try {
    const payload = {
      targetUserId: selectedUserId.value,
      ...(customName.value.trim() ? { name: customName.value.trim() } : {}),
      includeSkills: true,
      includeMcp: true,
      includeMcpSecrets: includeMcpSecrets.value,
      includeMemories: true,
      ...(shouldBypass ? { bypassQuota: true } : {}),
    };
    const res = await request(`/employees/${encodeURIComponent(props.employee.id)}/copy`, "POST", payload);
    result.value = res;
    emit("copied", res);
  } catch (err) {
    const code = err?.code || err?.data?.code || "";
    const msg = err?.message || "复制失败，请稍后重试";
    errorMsg.value = msg;
    quotaExceeded.value =
      code === "USER_BOT_QUOTA_EXCEEDED" ||
      code === "GLOBAL_BOT_QUOTA_EXCEEDED" ||
      (err?.status === 409 && /上限|配额|quota/i.test(String(msg)));
  } finally {
    submitting.value = false;
  }
}

function copyAgain() {
  result.value = null;
  selectedUserId.value = "";
  customName.value = "";
  errorMsg.value = "";
  quotaExceeded.value = false;
  bypassQuota.value = false;
  nextTick(() => searchInput.value?.focus?.());
}

function requestClose() {
  if (submitting.value) return;
  emit("close");
}

function onKeydown(event) {
  if (!props.open) return;
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    requestClose();
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      resetState();
      void loadModalData();
      nextTick(() => searchInput.value?.focus?.());
    } else {
      loadSeq++;
      submitting.value = false;
    }
  },
  { immediate: true },
);

watch(
  () => props.employee?.id,
  () => {
    if (props.open) {
      resetState();
      void loadModalData();
    }
  },
);

onBeforeUnmount(() => {
  loadSeq++;
});
</script>

<template>
  <div
    v-if="open"
    class="copy-backdrop"
    role="dialog"
    aria-modal="true"
    aria-label="复制热心市民"
    @click.self="requestClose"
    @keydown="onKeydown"
  >
    <div class="copy-modal">
      <header class="copy-head">
        <div class="copy-head-id">
          <span class="copy-avatar" aria-hidden="true">
            <EmployeeAvatar
              v-if="employee"
              :employee-id="employee.id"
              :name="employee.name"
              :avatar="employee.avatar"
            />
          </span>
          <div class="copy-head-text">
            <h3>复制热心市民</h3>
            <p class="hint truncate">源热心市民：{{ employee?.name || "未命名" }}</p>
          </div>
        </div>
        <button
          type="button"
          class="icon sm"
          aria-label="关闭复制弹窗"
          :disabled="submitting"
          @click="requestClose"
        >
          <Icon name="close" :size="15" />
        </button>
      </header>

      <!-- Success Summary View -->
      <div v-if="result" class="copy-body">
        <div class="copy-done-hero">
          <span class="done-badge" aria-hidden="true"><Icon name="check" :size="18" /></span>
          <div class="done-copy">
            <strong>复制完成</strong>
            <p class="hint">
              已将「{{ result.employee?.name }}」{{
                result.employee?.ownerId === currentUser?.id
                  ? "克隆到你的热心市民列表"
                  : `复制给 ${result.employee?.targetUsername || "目标用户"}`
              }}，对方侧边栏将自动出现。
            </p>
          </div>
        </div>

        <div class="summary-grid">
          <div class="summary-tile">
            <span class="summary-label">Skill 技能</span>
            <strong>{{ result.summary?.skillsCopied ?? 0 }} 个</strong>
          </div>
          <div class="summary-tile">
            <span class="summary-label">MCP 配置</span>
            <strong>{{ result.summary?.mcpCopied ?? 0 }} 个</strong>
          </div>
          <div class="summary-tile">
            <span class="summary-label">长期记忆</span>
            <strong>
              {{ result.summary?.memoriesCopied ?? 0 }} 条
              <small v-if="result.summary?.memoriesSkipped">（跳过 {{ result.summary.memoriesSkipped }}）</small>
            </strong>
          </div>
          <div class="summary-tile">
            <span class="summary-label">操作经验</span>
            <strong>{{ result.summary?.experiencesCopied ?? 0 }} 条</strong>
          </div>
          <div class="summary-tile muted-tile">
            <span class="summary-label">密码本（Vault）</span>
            <strong>0 条（未复制）</strong>
          </div>
        </div>

        <p v-if="result.summary?.mcpSecretsStripped?.length" class="callout">
          <Icon name="key" :size="15" />
          <span>
            以下 MCP 已清空密钥，请提醒接收人自行补充请求头或环境变量：
            <strong class="mono">{{ result.summary.mcpSecretsStripped.join("、") }}</strong>
          </span>
        </p>

        <p v-if="result.summary?.mcpOAuthExcluded?.length" class="callout info">
          <Icon name="lock" :size="15" />
          <span>
            以下 MCP 未复制个人 OAuth 授权，接收人需在能力页重新登录授权：
            <strong class="mono">{{ result.summary.mcpOAuthExcluded.join("、") }}</strong>
          </span>
        </p>
      </div>

      <!-- Copy Form View -->
      <form v-else class="copy-body" @submit.prevent="submitCopy(false)">
        <div class="field">
          <div class="field-head">
            <label for="copy-target-search">选择接收人</label>
            <span v-if="selectedTarget" class="selected-hint">
              已选：<strong>{{ selectedTarget.username }}</strong>
              <span v-if="selectedTarget.id === currentUser?.id">（自己）</span>
            </span>
          </div>

          <div class="picker-search">
            <Icon name="search" :size="14" class="picker-search-icon" />
            <input
              id="copy-target-search"
              ref="searchInput"
              v-model="searchQuery"
              type="text"
              class="picker-search-input"
              placeholder="搜索用户名…"
              autocomplete="off"
              :disabled="submitting"
            />
            <button
              v-if="searchQuery"
              type="button"
              class="ghost sm"
              @click="searchQuery = ''; searchInput?.focus?.()"
            >
              清空
            </button>
          </div>

          <div v-if="targetsError" class="banner error inline-banner" role="alert">
            <span>{{ targetsError }}</span>
            <button type="button" class="sm" :disabled="loadingTargets" @click="loadModalData">重试</button>
          </div>

          <div v-else class="target-list" role="radiogroup" aria-label="接收用户列表">
            <div v-if="loadingTargets" class="target-empty">
              <span class="spinner" aria-hidden="true"></span>
              <span>正在加载可选成员…</span>
            </div>
            <div v-else-if="!filteredTargets.length" class="target-empty">
              <span>{{ searchQuery.trim() ? "没有匹配的可用成员" : "暂无可接收热心市民的成员" }}</span>
            </div>
            <button
              v-for="u in filteredTargets"
              :key="u.id"
              type="button"
              role="radio"
              class="target-row"
              :class="{ selected: selectedUserId === u.id }"
              :aria-checked="selectedUserId === u.id"
              :disabled="submitting"
              @click="selectTarget(u.id)"
            >
              <span class="target-avatar" aria-hidden="true">{{ String(u.username || "?").slice(0, 1).toUpperCase() }}</span>
              <span class="target-name truncate">{{ u.username }}</span>
              <span v-if="u.id === currentUser?.id" class="badge info">自己</span>
              <span class="badge">{{ ROLE_LABELS[u.role] || u.role }}</span>
              <Icon v-if="selectedUserId === u.id" name="check" :size="15" class="target-check" />
            </button>
          </div>
        </div>

        <label class="field">
          <span>新名称（可选）</span>
          <input
            v-model="customName"
            type="text"
            maxlength="80"
            :placeholder="namePlaceholder"
            :disabled="submitting"
          />
        </label>

        <div class="manifest-grid">
          <section class="manifest-box included">
            <h4><Icon name="check" :size="14" />将一并复制</h4>
            <ul>
              <li>人设、头像与私有工作原则</li>
              <li>
                Skill 技能包
                <span v-if="capsLoaded" class="manifest-count">（{{ skillCount }} 个）</span>
              </li>
              <li>
                MCP 服务配置
                <span v-if="capsLoaded" class="manifest-count">（{{ mcpCount }} 个）</span>
              </li>
              <li>
                长期记忆与操作经验
                <span v-if="sourceMemoryCount !== null" class="manifest-count">（{{ sourceMemoryCount }} 条）</span>
              </li>
            </ul>
          </section>

          <section class="manifest-box excluded">
            <h4><Icon name="lock" :size="14" />不会复制</h4>
            <ul>
              <li>密码本（Vault 条目与绑定）</li>
              <li>MCP OAuth 个人授权令牌</li>
              <li>私聊记录、任务与定时任务</li>
              <li>群聊归属、工作目录与浏览器登录态</li>
            </ul>
          </section>
        </div>

        <div v-if="mcpCount > 0" class="mcp-secret-box">
          <label class="check secret-check">
            <input v-model="includeMcpSecrets" type="checkbox" :disabled="submitting" />
            <span>同时复制 MCP 配置中的请求头 / 环境变量密钥（仅限受信任成员）</span>
          </label>
          <p class="hint secret-hint">
            <template v-if="includeMcpSecrets">
              将保留 MCP 中的静态 headers / env 值；仍不会复制个人 OAuth 令牌，且管理员的 <code class="mono">{env:...}</code> 环境变量模板不会复制给普通用户。
            </template>
            <template v-else>
              默认清空 MCP 密钥{{ mcpHasSecrets ? "（检测到已保存密钥）" : "" }}{{ mcpHasOAuth ? "与 OAuth 授权" : "" }}，接收人收到后需自行填写凭据或重新授权。
            </template>
          </p>
        </div>

        <div v-if="errorMsg" class="banner error inline-banner" role="alert">
          <div class="error-content">
            <span>{{ errorMsg }}</span>
            <div v-if="quotaExceeded && isAdmin" class="admin-bypass-row">
              <label class="check bypass-check">
                <input v-model="bypassQuota" type="checkbox" :disabled="submitting" />
                <span>忽略目标数量上限强制复制（仅管理员可用）</span>
              </label>
              <button
                type="button"
                class="sm primary"
                :disabled="submitting || !selectedUserId"
                @click="submitCopy(true)"
              >
                忽略上限并重试
              </button>
            </div>
          </div>
        </div>
      </form>

      <footer class="copy-foot">
        <template v-if="result">
          <button type="button" class="ghost" @click="copyAgain">继续复制给其他人</button>
          <button type="button" class="primary" @click="requestClose">完成</button>
        </template>
        <template v-else>
          <button type="button" class="ghost" :disabled="submitting" @click="requestClose">取消</button>
          <button
            type="button"
            class="primary"
            :disabled="!canSubmit"
            @click="submitCopy(false)"
          >
            <span v-if="submitting" class="spinner" aria-hidden="true"></span>
            <Icon v-else name="copy" :size="14" />
            <span>{{ submitting ? "正在复制…" : "确认复制" }}</span>
          </button>
        </template>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.copy-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px 16px;
  background: rgb(15 20 30 / 44%);
  backdrop-filter: blur(2px);
  animation: fade-in .12s ease;
}
.copy-modal {
  display: flex;
  flex-direction: column;
  width: min(560px, 100%);
  max-height: min(86vh, 720px);
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: 0 20px 48px rgb(15 23 42 / 22%), 0 2px 8px rgb(15 23 42 / 8%);
  overflow: hidden;
  animation: rise-in .14s ease;
}
.copy-head {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  border-bottom: 1px solid var(--border);
}
.copy-head-id {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.copy-avatar {
  display: grid;
  place-items: center;
  flex: none;
  width: 36px;
  height: 36px;
  overflow: hidden;
  border-radius: 10px;
  background: var(--accent-soft);
}
.copy-head-text {
  display: grid;
  min-width: 0;
  gap: 1px;
}
.copy-head-text h3 {
  font-size: 15px;
  line-height: 1.3;
}
.copy-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: grid;
  gap: 14px;
  padding: 16px;
  align-content: start;
}
.field-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.selected-hint {
  font-size: 12px;
  color: var(--accent-text);
}
.picker-search {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 6px 0 10px;
  border: 1px solid var(--input-border, var(--border-strong));
  border-radius: var(--r-md);
  background: var(--input-bg, var(--surface));
}
.picker-search:focus-within {
  border-color: var(--input-focus-border, var(--accent));
  box-shadow: 0 0 0 3px var(--accent-ring);
}
.picker-search-icon {
  color: var(--muted);
  flex: none;
}
.picker-search-input {
  flex: 1;
  min-width: 0;
  border: 0;
  padding: 6px 2px;
  background: transparent;
  box-shadow: none;
}
.picker-search-input:focus {
  border: 0;
  box-shadow: none;
  outline: none;
}
.target-list {
  display: grid;
  gap: 4px;
  max-height: 176px;
  overflow-y: auto;
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface-2);
  scrollbar-width: thin;
}
.target-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  min-height: 64px;
  color: var(--muted);
  font-size: 12px;
}
.target-row {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  width: 100%;
  min-height: 36px;
  padding: 6px 10px;
  border: 1px solid transparent;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text);
  font-weight: 400;
  text-align: left;
}
.target-row:hover:not(:disabled) {
  background: var(--surface);
  border-color: var(--border);
}
.target-row.selected {
  background: var(--accent-softer);
  border-color: color-mix(in srgb, var(--accent) 45%, transparent);
  color: var(--accent-text);
  font-weight: 500;
}
.target-avatar {
  display: inline-grid;
  place-items: center;
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--surface-3);
  color: var(--text-2);
  font-size: 11px;
  font-weight: 600;
}
.target-row.selected .target-avatar {
  background: var(--accent);
  color: #fff;
}
.target-name {
  flex: 1;
}
.target-check {
  color: var(--accent);
  flex: none;
}
.manifest-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.manifest-box {
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface-2);
}
.manifest-box.included {
  border-color: color-mix(in srgb, var(--ok) 28%, var(--border));
  background: color-mix(in srgb, var(--ok-soft) 40%, var(--surface));
}
.manifest-box h4 {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
  font-size: 12px;
}
.manifest-box.included h4 {
  color: var(--ok);
}
.manifest-box.excluded h4 {
  color: var(--text-2);
}
.manifest-box ul {
  margin: 0;
  padding-left: 16px;
  display: grid;
  gap: 3px;
  font-size: 12px;
  color: var(--text-2);
}
.manifest-count {
  color: var(--muted);
}
.mcp-secret-box {
  display: grid;
  gap: 6px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface-2);
}
.secret-check {
  font-size: 12.5px;
}
.secret-hint {
  padding-left: 24px;
  font-size: 11.5px;
}
.inline-banner {
  margin: 0;
}
.error-content {
  display: grid;
  gap: 8px;
}
.admin-bypass-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 6px;
  border-top: 1px solid color-mix(in srgb, var(--danger-border) 70%, transparent);
}
.bypass-check {
  color: var(--text);
  font-size: 12px;
}
.copy-done-hero {
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 12px;
  border: 1px solid color-mix(in srgb, var(--ok) 30%, var(--border));
  border-radius: var(--r-md);
  background: color-mix(in srgb, var(--ok-soft) 55%, var(--surface));
}
.done-badge {
  display: grid;
  place-items: center;
  flex: none;
  width: 32px;
  height: 32px;
  border-radius: 50%;
  background: var(--ok);
  color: #fff;
}
.done-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}
.done-copy strong {
  font-size: 14px;
  color: var(--text);
}
.summary-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.summary-tile {
  display: grid;
  gap: 2px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--surface-2);
}
.summary-tile.muted-tile {
  grid-column: 1 / -1;
}
.summary-label {
  font-size: 11.5px;
  color: var(--muted);
}
.summary-tile strong {
  font-size: 13px;
  color: var(--text);
}
.summary-tile strong small {
  font-weight: 400;
  color: var(--muted);
}
.copy-foot {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 12px 16px;
  border-top: 1px solid var(--border);
  background: var(--surface);
}
@media (max-width: 639px) {
  .manifest-grid,
  .summary-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
