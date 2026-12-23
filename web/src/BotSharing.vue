<script setup vapor>
import { computed, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
import UserAvatar from "./UserAvatar.vue";

const props = defineProps({ api: Function, employee: Object });
const path = "/employees/" + props.employee.id + "/sharing";
const roles = { admin: "管理员", operator: "操作用户", viewer: "只读用户" };
const levels = [
  { value: "revoked", label: "未共享" },
  { value: "read", label: "只读任务" },
  { value: "use", label: "可使用" },
];
const users = ref([]), loading = ref(true), error = ref(""), search = ref(""), explain = ref(false);
const filtered = computed(() => {
  const term = search.value.trim().toLowerCase();
  return users.value.filter(u => u.username.toLowerCase().includes(term));
});
const shared = computed(() => users.value.filter(u => u.access !== "revoked").length);
const canUse = u => !u.disabled && u.role !== "viewer";
const canConfigure = u => canUse(u) && (u.pending || u).access === "use";

async function load() {
  loading.value = true;
  error.value = "";
  try {
    const result = await props.api(path);
    // Group shared members on entry only. An edit must never move the current row.
    users.value = result.users.filter(u => !u.disabled || u.access !== "revoked")
      .sort((a, b) => Number(a.access === "revoked") - Number(b.access === "revoked"));
  } catch (e) { error.value = e.message; }
  finally { loading.value = false; }
}
onMounted(load);

// The owner can also edit grants in another tab. The event contains no dialog data.
function applyChange({ id, access, settings }) {
  const u = users.value.find(user => user.id === id);
  if (!u) return;
  if (u.pending?.access === access && u.pending.settings === settings) u.pending.confirmed = true;
  if (u.access !== access || u.settings !== settings)
    Object.assign(u, { access, settings, error: "", saved: false });
}
defineExpose({ applyChange });

async function update(u, access, settings = false) {
  if (u.pending || (access === u.access && settings === u.settings)) return;
  u.pending = { access, settings };
  u.error = "";
  u.saved = false;
  try {
    await props.api(path, "POST", { userId: u.id, access, settings });
    // An ordered event may already have confirmed this write and a newer one.
    if (!u.pending.confirmed) Object.assign(u, { access, settings });
    u.saved = u.access === access && u.settings === settings;
  } catch (e) {
    if (!u.pending.confirmed) u.error = e.message;
  } finally { u.pending = null; }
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
      <label class="lookup">
        <Icon name="search" :size="15" />
        <input v-model="search" type="search" placeholder="搜索成员" aria-label="搜索成员" />
      </label>
    </header>
    <div v-if="explain" class="context-note">
      <p><b>只读任务</b>　只能查看任务，不能私聊或操作任务。</p>
      <p><b>可使用</b>　可以私聊、派发和处理所有任务，共用记忆。修改设置需单独授权。</p>
      <p>每位成员只能看到自己的私聊。只有你能管理共享，并在「经历」中只读查看成员私聊。</p>
      <p>任务进度发给创建人，最终结论和协助请求发给所有共享成员。</p>
    </div>
    <div v-if="error" class="empty-state" role="alert">{{ error }}<button class="sm" @click="load">重试</button></div>
    <div v-else-if="loading" class="empty-state" role="status">正在加载成员…</div>
    <div v-else-if="!filtered.length" class="empty-state">
      <Icon name="users" :size="24" />{{ search ? '没有匹配的成员' : '暂无可共享的成员' }}
      <button v-if="search" class="link" @click="search = ''">清除搜索</button>
    </div>
    <div v-else class="card roster">
      <div class="columns" aria-hidden="true">
        <span>成员 · {{ filtered.length }}</span><span>访问权限</span><span>允许修改设置</span>
      </div>
      <div v-for="u in filtered" :key="u.id" class="member" :aria-busy="!!u.pending">
        <div class="person">
          <span class="picture"><UserAvatar :name="u.username" /></span>
          <div class="identity">
            <strong class="truncate" :title="u.username">{{ u.username }}</strong>
            <div class="caption">
              <span>{{ u.disabled ? '已停用' : roles[u.role] }}</span>
              <span role="status" :class="{ saved: u.saved }">
                <template v-if="u.pending">保存中…</template>
                <template v-else-if="u.saved"><Icon name="check" :size="12" />已保存</template>
              </span>
            </div>
          </div>
        </div>
        <div class="segmented" role="group" :aria-label="u.username + ' 的权限'">
          <button v-for="level in levels" :key="level.value" type="button"
            :aria-pressed="(u.pending || u).access === level.value"
            :class="{ granted: level.value !== 'revoked' }"
            :disabled="(level.value === 'use' && !canUse(u)) || (level.value === 'read' && u.disabled)"
            :aria-disabled="!!u.pending"
            @click="(u.pending || u).access !== level.value && update(u, level.value)">
            {{ level.label }}
          </button>
        </div>
        <button type="button" class="ghost execution-switch" role="switch"
          :aria-label="u.username + ' 允许修改设置'" :aria-checked="(u.pending || u).settings"
          :disabled="!canConfigure(u)" :aria-disabled="!!u.pending || !canConfigure(u)"
          :title="(u.pending || u).access === 'use' ? '允许修改设置' : '仅可使用的成员可获授权'"
          @click="update(u, 'use', !u.settings)">
          <span class="mobile-label">修改设置</span><span class="execution-track"></span>
        </button>
        <div v-if="u.error" class="failure" role="alert"><Icon name="alert" :size="14" />保存失败，{{ u.error }}</div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.sharing { width: 100%; min-width: 0; max-width: 1100px; margin: 0; container-type: inline-size; }
header, .heading, .person, .caption, [role=status], .failure { display: flex; align-items: center; gap: 10px; }
header { justify-content: space-between; gap: 14px; margin-bottom: 14px; }
.heading { flex-wrap: wrap; min-width: 0; }
h2 { font-size: 17px; white-space: nowrap; }
.help { margin-left: 4px; color: var(--text-2); }
.help .open { transform: rotate(180deg); }
.lookup { position: relative; flex: 0 1 228px; width: 228px; min-width: 0; }
.lookup .icon-svg { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); color: var(--muted); pointer-events: none; }
.lookup input { width: 100%; padding-left: 32px; }
.context-note { padding: 12px 16px; border: 1px solid var(--border); background: var(--surface); line-height: 1.8; }
.roster { padding: 0; overflow: hidden; }
.columns, .member { display: grid; grid-template-columns: minmax(0, 1fr) minmax(220px, 36%) minmax(108px, 22%); gap: 10px; align-items: center; padding: 12px 20px; }
.columns { padding-block: 10px; background: var(--surface-2); font-size: 12px; color: var(--muted); }
.columns span:not(:first-child) { text-align: center; }
.member { border-top: 1px solid var(--border); }
.member:hover { background: var(--surface-2); }
.person, .identity { min-width: 0; }
.picture { flex: none; width: 36px; height: 36px; border-radius: 50%; font-size: 16px; }
.identity strong { display: block; font-size: 14px; font-weight: 550; }
.caption { gap: 8px; font-size: 12px; color: var(--muted); }
.caption [role=status] { gap: 2px; }
.saved { color: var(--ok); }
.segmented, .execution-switch { justify-self: center; }
.segmented { width: min(100%, 254px); }
.segmented > button { flex: 1; padding: 0 6px; min-height: 30px; }
.segmented > .granted[aria-pressed=true] { color: var(--accent-text); font-weight: 600; }
[aria-busy=true] button:not(:disabled) { cursor: progress; }
.mobile-label { display: none; }
.failure { grid-column: 1 / -1; gap: 5px; color: var(--danger); font-size: 12px; overflow-wrap: anywhere; }
@container (max-width: 590px) {
  header { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; margin-bottom: 10px; }
  .help { margin-left: auto; padding-inline: 3px; }
  .lookup { width: 100%; }
  .columns { display: none; }
  .member { grid-template-columns: minmax(0, 1fr) auto; padding: 14px; }
  .columns + .member { border-top: none; }
  .picture { width: 32px; height: 32px; }
  .execution-switch { grid-area: 1 / 2; padding: 0; }
  .mobile-label { display: inline; }
  .segmented { grid-column: 1 / -1; width: 100%; }
  .segmented > button { min-height: 34px; font-size: 13px; }
}
</style>
