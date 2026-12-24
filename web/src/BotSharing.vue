<script setup vapor>
import { computed, onBeforeUnmount, onMounted, reactive, ref, toRaw, watch } from "vue";
import Icon from "./Icon.vue";
import UserAvatar from "./UserAvatar.vue";

const props = defineProps({ api: Function, employee: Object });
const path = "/employees/" + props.employee.id + "/sharing";
const roles = { admin: "管理员", operator: "操作用户", viewer: "只读用户" };
const levels = [
  { value: "read", label: "只读任务" },
  { value: "use", label: "可使用" },
];
const permOptions = [
  { key: "skills", label: "Skill", title: "允许配置这位热心市民的 Skill 技能包" },
  { key: "mcp", label: "MCP", title: "允许配置这位热心市民的 MCP 客户端" },
  { key: "principles", label: "工作原则", title: "允许配置这位热心市民的私有工作原则" },
  { key: "browser", label: "浏览器", title: "开放查看和操作这位热心市民的浏览器" },
  { key: "settings", label: "基本设置", title: "允许修改这位热心市民的名称与睡眠模式" },
];

const members = ref([]);
const loading = ref(true);
const error = ref("");
const explain = ref(false);

const search = ref("");
const searching = ref(false);
const searchError = ref("");
const rawCandidates = ref([]);
const addingId = ref("");
const addError = ref("");

let disposed = false;
let searchSeq = 0;
const syncMap = new WeakMap();
const ECHO_TTL_MS = 5000;

function normalizePerms(raw) {
  const isUse = raw?.access === "use";
  return {
    settings: isUse && Boolean(raw?.settings),
    principles: isUse && (typeof raw?.principles === "boolean" ? raw.principles : Boolean(raw?.settings)),
    skills: isUse && Boolean(raw?.skills),
    mcp: isUse && Boolean(raw?.mcp),
    browser: isUse && Boolean(raw?.browser),
  };
}

function snapshotGrant(raw) {
  return { access: raw.access, ...normalizePerms(raw) };
}

function getSync(u) {
  const key = toRaw(u);
  let state = syncMap.get(key);
  if (!state) {
    state = { committed: snapshotGrant(u), inFlight: null, pendingEchoes: [] };
    syncMap.set(key, state);
  }
  return state;
}

function pushEcho(sync, grant) {
  const now = Date.now();
  sync.pendingEchoes = sync.pendingEchoes.filter((item) => now - item.at < ECHO_TTL_MS);
  sync.pendingEchoes.push({ ...grant, at: now });
  if (sync.pendingEchoes.length > 16) sync.pendingEchoes.shift();
}

function consumeEcho(sync, access, perms) {
  const now = Date.now();
  sync.pendingEchoes = sync.pendingEchoes.filter((item) => now - item.at < ECHO_TTL_MS);
  const idx = sync.pendingEchoes.findIndex((item) => sameGrant(item, access, perms));
  if (idx < 0) return false;
  sync.pendingEchoes.splice(0, idx + 1);
  return true;
}

function makeMember(u) {
  const grant = snapshotGrant(u);
  const member = reactive({
    id: u.id,
    username: u.username,
    role: u.role || "operator",
    disabled: Boolean(u.disabled),
    ...grant,
    saving: false,
    revoking: false,
    saved: false,
    error: "",
  });
  syncMap.set(toRaw(member), { committed: { ...grant }, inFlight: null, pendingEchoes: [] });
  return member;
}

function sameGrant(target, access, perms) {
  return target.access === access &&
    Boolean(target.settings) === Boolean(perms.settings) &&
    Boolean(target.principles) === Boolean(perms.principles) &&
    Boolean(target.skills) === Boolean(perms.skills) &&
    Boolean(target.mcp) === Boolean(perms.mcp) &&
    Boolean(target.browser) === Boolean(perms.browser);
}

const shared = computed(() => members.value.length);
const canUse = (u) => !u.disabled && u.role !== "viewer";
const canConfigure = (u) => canUse(u) && u.access === "use";

const activeIds = computed(() => new Set(members.value.map((m) => m.id)));
const candidates = computed(() => {
  const term = search.value.trim().toLowerCase();
  if (!term) return [];
  return rawCandidates.value.filter(
    (u) => !u.disabled && !activeIds.value.has(u.id) && String(u.username || "").toLowerCase().includes(term),
  );
});
const matchedExistingCount = computed(() => {
  const term = search.value.trim().toLowerCase();
  if (!term) return 0;
  return members.value.filter((u) => String(u.username || "").toLowerCase().includes(term)).length;
});

async function load() {
  loading.value = true;
  error.value = "";
  try {
    const result = await props.api(path);
    if (disposed) return;
    members.value = (result?.users || [])
      .filter((u) => u && u.access && u.access !== "revoked")
      .map(makeMember);
  } catch (e) {
    if (!disposed) error.value = e.message;
  } finally {
    if (!disposed) loading.value = false;
  }
}

async function runSearch() {
  const term = search.value.trim();
  const seq = ++searchSeq;
  addError.value = "";
  if (!term) {
    rawCandidates.value = [];
    searching.value = false;
    searchError.value = "";
    return;
  }
  searching.value = true;
  searchError.value = "";
  try {
    const result = await props.api(path + "?q=" + encodeURIComponent(term));
    if (disposed || seq !== searchSeq) return;
    rawCandidates.value = Array.isArray(result?.users) ? result.users : [];
  } catch (e) {
    if (!disposed && seq === searchSeq) {
      rawCandidates.value = [];
      searchError.value = e.message || "搜索用户失败";
    }
  } finally {
    if (!disposed && seq === searchSeq) searching.value = false;
  }
}

watch(search, () => { void runSearch(); });
onMounted(load);
onBeforeUnmount(() => { disposed = true; searchSeq++; });

// The owner can also edit grants in another tab. The event contains no dialog data.
function applyChange(incoming) {
  if (!incoming?.id) return;
  const idx = members.value.findIndex((user) => user.id === incoming.id);
  const perms = normalizePerms(incoming);
  if (incoming.access === "revoked") {
    if (idx >= 0) {
      const u = members.value[idx];
      const sync = getSync(u);
      if (sync.inFlight) sync.inFlight.superseded = true;
      sync.pendingEchoes.length = 0;
      members.value.splice(idx, 1);
    }
    return;
  }
  if (idx >= 0) {
    const u = members.value[idx];
    const sync = getSync(u);
    if (incoming.role) u.role = incoming.role;
    if (typeof incoming.disabled === "boolean") u.disabled = incoming.disabled;
    if (consumeEcho(sync, incoming.access, perms)) {
      if (sync.inFlight && sameGrant(sync.inFlight.grant, incoming.access, perms)) {
        sync.committed = { access: incoming.access, ...perms };
      }
      return;
    }
    if (u.revoking) return;
    sync.pendingEchoes.length = 0;
    sync.committed = { access: incoming.access, ...perms };
    if (sync.inFlight) sync.inFlight.superseded = true;
    if (!sameGrant(u, incoming.access, perms)) {
      Object.assign(u, { access: incoming.access, ...perms, error: "", saved: false });
    }
  } else if (incoming.username) {
    members.value.push(makeMember({ ...incoming, ...perms }));
  }
}
defineExpose({ applyChange });

async function addMember(candidate, access) {
  if (addingId.value || !candidate?.id) return;
  addingId.value = candidate.id;
  addError.value = "";
  const perms = { settings: false, principles: false, skills: false, mcp: false, browser: false };
  const grant = { access, ...perms };
  try {
    await props.api(path, "POST", { userId: candidate.id, ...grant });
    if (disposed) return;
    const existing = members.value.find((m) => m.id === candidate.id);
    if (existing) {
      getSync(existing).committed = { ...grant };
      Object.assign(existing, { ...grant, saved: true, error: "" });
    } else {
      const added = makeMember({ ...candidate, ...grant });
      pushEcho(getSync(added), grant);
      added.saved = true;
      members.value.push(added);
    }
    rawCandidates.value = rawCandidates.value.filter((item) => item.id !== candidate.id);
    if (!candidates.value.length) search.value = "";
  } catch (e) {
    if (!disposed) addError.value = e.message || "添加失败";
  } finally {
    if (!disposed) addingId.value = "";
  }
}

async function flushSave(u) {
  const sync = getSync(u);
  if (u.saving) return;
  u.saving = true;
  let lastSaved = false;
  try {
    while (!disposed) {
      if (u.revoking) {
        const perms = { settings: false, principles: false, skills: false, mcp: false, browser: false };
        const req = { grant: { access: "revoked", ...perms }, superseded: false };
        sync.inFlight = req;
        try {
          await props.api(path, "POST", { userId: u.id, access: "revoked", ...perms });
          if (disposed) return;
          const idx = members.value.findIndex((item) => item.id === u.id);
          if (idx >= 0) members.value.splice(idx, 1);
          if (search.value.trim()) void runSearch();
          return;
        } catch (e) {
          u.revoking = false;
          if (!disposed && !req.superseded) u.error = e.message;
          lastSaved = false;
          break;
        } finally {
          if (sync.inFlight === req) sync.inFlight = null;
        }
      }

      const target = snapshotGrant(u);
      if (sameGrant(sync.committed, target.access, target)) break;

      const req = { grant: target, superseded: false };
      sync.inFlight = req;
      pushEcho(sync, target);
      try {
        await props.api(path, "POST", { userId: u.id, ...target });
        if (disposed) return;
        if (!req.superseded) {
          sync.committed = { ...target };
        }
        lastSaved = !req.superseded && sameGrant(u, target.access, target);
      } catch (e) {
        const echoIdx = sync.pendingEchoes.findIndex((item) => sameGrant(item, target.access, target));
        if (echoIdx >= 0) sync.pendingEchoes.splice(echoIdx, 1);
        if (!disposed && !req.superseded) {
          Object.assign(u, sync.committed);
          u.error = e.message;
        }
        lastSaved = false;
        break;
      } finally {
        if (sync.inFlight === req) sync.inFlight = null;
      }
    }
    if (!disposed && !u.revoking && !u.error) {
      u.saved = lastSaved && sameGrant(u, sync.committed.access, sync.committed);
    }
  } finally {
    if (!disposed) u.saving = false;
  }
}

function update(u, nextAccess, nextPerms) {
  if (u.revoking) return;
  if (nextAccess === "revoked") {
    u.revoking = true;
    u.error = "";
    u.saved = false;
    void flushSave(u);
    return;
  }
  if (nextAccess === "use" && !canUse(u)) return;
  if (nextAccess === "read" && u.disabled) return;
  const perms = nextAccess === "use"
    ? normalizePerms({ access: "use", ...u, ...nextPerms })
    : { settings: false, principles: false, skills: false, mcp: false, browser: false };
  const sync = getSync(u);
  const changedUi = !sameGrant(u, nextAccess, perms);
  const needsSync = !sameGrant(sync.committed, nextAccess, perms);
  if (!changedUi && (!needsSync || u.saving)) return;
  if (changedUi) Object.assign(u, { access: nextAccess, ...perms });
  u.error = "";
  if (!needsSync && !u.saving) {
    u.saved = true;
    return;
  }
  u.saved = false;
  void flushSave(u);
}

function togglePerm(u, key, checked, event) {
  if (u.revoking || !canConfigure(u)) {
    if (event?.target) event.target.checked = Boolean(u[key]);
    return;
  }
  update(u, "use", {
    settings: u.settings,
    principles: u.principles,
    skills: u.skills,
    mcp: u.mcp,
    browser: u.browser,
    [key]: Boolean(checked),
  });
}
</script>

<template>
  <section class="sharing">
    <header>
      <div class="heading">
        <h2>共享成员</h2>
        <span v-if="!loading && !error" class="badge info">已共享 {{ shared }} 人</span>
        <button type="button" class="ghost sm help" :aria-expanded="explain" @click="explain = !explain">
          <Icon name="shield" :size="14" />权限说明<Icon :class="{ open: explain }" name="down" :size="13" />
        </button>
      </div>
      <div class="lookup">
        <Icon name="search" :size="15" />
        <input
          v-model="search"
          type="search"
          placeholder="搜索用户名添加成员…"
          aria-label="搜索用户名添加共享成员"
          autocomplete="off"
        />
        <button v-if="search" type="button" class="ghost sm clear-btn" aria-label="清除搜索" @click="search = ''">清除</button>
      </div>
    </header>

    <div v-if="explain" class="context-note">
      <p><b>只读任务</b>　只能查看任务，不能私聊或操作任务。</p>
      <p><b>可使用</b>　可以私聊、派发和处理所有任务；可按需勾选授权配置 <b>Skill</b>、<b>MCP</b>、<b>工作原则</b>、<b>基本设置</b>，或勾选开放 <b>浏览器</b>。</p>
      <p>共享成员（无论只读任务或可使用）均不开放「日程表」与「记忆」。</p>
      <p>每位成员只能看到自己的私聊。只有你能管理共享，并在「经历」中只读查看成员私聊。</p>
      <p>任务进度发给创建人，最终结论和协助请求发给所有共享成员。</p>
    </div>

    <div v-if="search.trim()" class="card search-panel" aria-label="搜索添加共享成员">
      <div class="search-head">
        <span>搜索结果 · {{ searching ? "搜索中…" : `${candidates.length} 人可添加` }}</span>
      </div>
      <div v-if="searchError || addError" class="search-alert" role="alert">
        <Icon name="alert" :size="14" />
        <span>{{ searchError || addError }}</span>
        <button v-if="searchError" type="button" class="sm ghost" @click="runSearch">重试</button>
      </div>
      <div v-if="searching && !candidates.length" class="search-empty" role="status">正在搜索用户…</div>
      <div v-else-if="!candidates.length" class="search-empty">
        <span>{{ matchedExistingCount ? "匹配的用户已在下方共享列表中" : "没有找到可添加的用户" }}</span>
      </div>
      <div v-else class="candidate-list">
        <div v-for="c in candidates" :key="c.id" class="candidate-row" :aria-busy="addingId === c.id">
          <div class="person">
            <span class="picture sm-pic"><UserAvatar :name="c.username" /></span>
            <div class="identity">
              <strong class="truncate" :title="c.username">{{ c.username }}</strong>
              <div class="caption"><span>{{ roles[c.role] || c.role }}</span></div>
            </div>
          </div>
          <div class="candidate-actions">
            <button
              type="button"
              class="sm"
              :disabled="!!addingId"
              :aria-label="'添加 ' + c.username + ' 为只读任务'"
              @click="addMember(c, 'read')"
            >
              <Icon name="plus" :size="13" />只读任务
            </button>
            <button
              v-if="canUse(c)"
              type="button"
              class="sm primary"
              :disabled="!!addingId"
              :aria-label="'添加 ' + c.username + ' 为可使用'"
              @click="addMember(c, 'use')"
            >
              <Icon name="plus" :size="13" />可使用
            </button>
          </div>
        </div>
      </div>
    </div>

    <div v-if="error" class="empty-state" role="alert">{{ error }}<button class="sm" @click="load">重试</button></div>
    <div v-else-if="loading" class="empty-state" role="status">正在加载共享成员…</div>
    <div v-else-if="!members.length" class="empty-state">
      <Icon name="users" :size="24" />暂未共享给其他成员，可在上方搜索用户名添加
    </div>
    <div v-else class="card roster">
      <div class="columns" aria-hidden="true">
        <span>生效成员 · {{ members.length }}</span>
        <span>访问权限</span>
        <span>可配置与开放项</span>
        <span>操作</span>
      </div>
      <div v-for="u in members" :key="u.id" class="member" :aria-busy="u.saving">
        <div class="person">
          <span class="picture"><UserAvatar :name="u.username" /></span>
          <div class="identity">
            <strong class="truncate" :title="u.username">{{ u.username }}</strong>
            <div class="caption">
              <span>{{ u.disabled ? "已停用" : roles[u.role] }}</span>
              <span role="status" :class="{ saved: !u.saving && u.saved }">
                <template v-if="u.saving">保存中…</template>
                <template v-else-if="u.saved"><Icon name="check" :size="12" />已保存</template>
              </span>
            </div>
          </div>
        </div>

        <div class="segmented" role="group" :aria-label="u.username + ' 的权限'">
          <button
            v-for="level in levels"
            :key="level.value"
            type="button"
            :aria-pressed="u.access === level.value"
            class="granted"
            :disabled="u.revoking || (level.value === 'use' && !canUse(u)) || (level.value === 'read' && u.disabled)"
            :aria-disabled="u.saving"
            @click="u.access !== level.value && update(u, level.value)"
          >
            {{ level.label }}
          </button>
        </div>

        <div class="perm-list" role="group" :aria-label="u.username + ' 的可配置与开放项'">
          <label
            v-for="opt in permOptions"
            :key="opt.key"
            class="check perm-check"
            :class="{ disabled: !canConfigure(u) }"
            :title="canConfigure(u) ? opt.title : '仅可使用的成员可勾选此项'"
          >
            <input
              type="checkbox"
              :checked="Boolean(u[opt.key])"
              :disabled="!canConfigure(u)"
              :aria-label="u.username + ' ' + opt.label"
              @change="togglePerm(u, opt.key, $event.target.checked, $event)"
            />
            <span>{{ opt.label }}</span>
          </label>
        </div>

        <button
          type="button"
          class="ghost sm danger-text remove-btn"
          :disabled="u.revoking"
          :aria-disabled="u.saving"
          :aria-label="'移除 ' + u.username"
          @click="update(u, 'revoked')"
        >
          <Icon name="close" :size="14" /><span>移除</span>
        </button>

        <div v-if="u.error" class="failure" role="alert"><Icon name="alert" :size="14" />保存失败，{{ u.error }}</div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.sharing { width: 100%; min-width: 0; max-width: 1100px; margin: 0; container-type: inline-size; display: grid; gap: 14px; }
header, .heading, .person, .caption, [role=status], .failure, .candidate-actions, .search-alert { display: flex; align-items: center; gap: 10px; }
header { justify-content: space-between; gap: 14px; flex-wrap: wrap; }
.heading { flex-wrap: wrap; min-width: 0; }
h2 { font-size: 17px; white-space: nowrap; }
.help { margin-left: 4px; color: var(--text-2); }
.help .open { transform: rotate(180deg); }
.lookup { position: relative; display: flex; align-items: center; flex: 0 1 280px; width: 280px; min-width: 0; }
.lookup > .icon-svg { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); color: var(--muted); pointer-events: none; }
.lookup input { width: 100%; min-width: 0; padding-left: 32px; padding-right: 52px; }
.clear-btn { position: absolute; right: 4px; min-height: 24px; padding: 0 6px; font-size: 12px; }
.context-note { padding: 12px 16px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface); line-height: 1.8; }

.search-panel { padding: 0; overflow: hidden; }
.search-head { padding: 8px 16px; background: var(--surface-2); font-size: 12px; color: var(--muted); border-bottom: 1px solid var(--border); }
.search-alert { padding: 8px 16px; color: var(--danger); font-size: 12px; border-bottom: 1px solid var(--border); flex-wrap: wrap; }
.search-empty { padding: 16px; text-align: center; color: var(--muted); font-size: 13px; }
.candidate-list { max-height: 240px; overflow-y: auto; }
.candidate-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 10px 16px; border-top: 1px solid var(--border); }
.candidate-row:first-child { border-top: 0; }
.candidate-row:hover { background: var(--surface-2); }
.candidate-actions { flex-wrap: wrap; gap: 6px; margin-left: auto; }

.roster { padding: 0; overflow: hidden; }
.columns, .member {
  display: grid;
  grid-template-columns: minmax(140px, 1.1fr) minmax(168px, 190px) minmax(240px, 1.8fr) auto;
  gap: 12px;
  align-items: center;
  padding: 12px 20px;
}
.columns { padding-block: 10px; background: var(--surface-2); font-size: 12px; color: var(--muted); }
.columns span:nth-child(2), .columns span:nth-child(4) { text-align: center; }
.member { border-top: 1px solid var(--border); }
.member:hover { background: var(--surface-2); }
.person, .identity { min-width: 0; }
.picture { flex: none; width: 36px; height: 36px; border-radius: 50%; font-size: 16px; }
.picture.sm-pic { width: 30px; height: 30px; font-size: 13px; }
.identity strong { display: block; font-size: 14px; font-weight: 550; }
.caption { gap: 8px; font-size: 12px; color: var(--muted); flex-wrap: wrap; }
.caption [role=status] { gap: 2px; white-space: nowrap; }
.caption [role=status]:empty { display: none; }
.saved { color: var(--ok); }
.segmented { justify-self: center; width: min(100%, 184px); }
.segmented > button { flex: 1; padding: 0 6px; min-height: 30px; }
.segmented > .granted[aria-pressed=true] { color: var(--accent-text); font-weight: 600; }

.perm-list { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; min-width: 0; }
.perm-check { display: inline-flex; align-items: center; gap: 5px; font-size: 13px; color: var(--text); cursor: pointer; white-space: nowrap; }
.perm-check input[type="checkbox"] { width: 15px; height: 15px; margin: 0; flex: none; }
.perm-check.disabled { color: var(--muted); cursor: not-allowed; }

.remove-btn { justify-self: end; white-space: nowrap; }
[aria-busy=true] button:not(:disabled), [aria-busy=true] input:not(:disabled) { cursor: progress; }
.failure { grid-column: 1 / -1; gap: 5px; color: var(--danger); font-size: 12px; overflow-wrap: anywhere; }

@container (max-width: 780px) {
  header { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
  .help { margin-left: auto; padding-inline: 3px; }
  .lookup { width: 100%; flex: 1 1 auto; }
  .columns { display: none; }
  .member { grid-template-columns: minmax(0, 1fr) auto; padding: 14px; gap: 10px; }
  .columns + .member { border-top: none; }
  .picture { width: 32px; height: 32px; }
  .remove-btn { grid-area: 1 / 2; padding-inline: 8px; }
  .segmented { grid-column: 1 / -1; width: 100%; justify-self: stretch; }
  .segmented > button { min-height: 34px; font-size: 13px; }
  .perm-list { grid-column: 1 / -1; padding-top: 2px; gap: 8px 12px; }
}
</style>
