<script setup vapor>
import { computed, ref, onMounted } from "vue";
import PageHeader from "./PageHeader.vue";
import Icon from "./Icon.vue";
import UserAvatar from "./UserAvatar.vue";
import { formatBeijing } from "../../shared/time";
import {
  BOT_POLICY_MAX_GLOBAL,
  BOT_POLICY_MAX_PER_USER,
  DEFAULT_BOT_POLICY,
  normalizeBotPolicy,
} from "../../shared/bot-policy";
const props = defineProps({ api: Function, user: Object });
const emit = defineEmits(["error", "notice", "signed-out", "changed", "avatar"]);
const users = ref([]),
  busy = ref(false),
  create = ref({ username: "", password: "", role: "viewer" }),
  reset = ref({ id: "", password: "" }),
  currentPassword = ref(""),
  newPassword = ref(""),
  creating = ref(false),
  loadError = ref("");
const botPolicy = ref({ ...DEFAULT_BOT_POLICY });
const policyDraft = ref({
  botCreatePolicy: DEFAULT_BOT_POLICY.botCreatePolicy,
  defaultUnlimited: true,
  defaultMaxBotsPerUser: 5,
  globalUnlimited: true,
  globalMaxBots: 50,
  autoCreateDefaultBot: DEFAULT_BOT_POLICY.autoCreateDefaultBot,
});
const policySaving = ref(false);
const savingLimitId = ref("");
const capEdit = ref({ id: "", username: "", value: "5" });
const botsDrawer = ref({ userId: "", loading: false, error: "", items: [], deletingId: "" });
const labels = { admin: "管理员", operator: "操作用户", viewer: "只读用户" };
const globalBotCount = computed(() =>
  users.value.reduce((sum, u) => sum + (Number(u?.botCount) || 0), 0),
);
function syncPolicyDraft(policy) {
  const norm = normalizeBotPolicy(policy);
  botPolicy.value = norm;
  policyDraft.value = {
    botCreatePolicy: norm.botCreatePolicy,
    defaultUnlimited: norm.defaultMaxBotsPerUser === null,
    defaultMaxBotsPerUser: norm.defaultMaxBotsPerUser ?? 5,
    globalUnlimited: norm.globalMaxBots === null,
    globalMaxBots: norm.globalMaxBots ?? 50,
    autoCreateDefaultBot: norm.autoCreateDefaultBot,
  };
}
function effectiveLimitValue(u) {
  if (!u) return null;
  if (u.effectiveMaxBots !== undefined) return u.effectiveMaxBots;
  if (u.role === "viewer") return 0;
  if (u.role === "admin") {
    return typeof u.maxBotsOverride === "number" && u.maxBotsOverride >= 0 ? u.maxBotsOverride : null;
  }
  if (u.maxBotsOverride === -1) return null;
  if (typeof u.maxBotsOverride === "number" && u.maxBotsOverride >= 0) return u.maxBotsOverride;
  return botPolicy.value.defaultMaxBotsPerUser;
}
function effectiveLimitLabel(u) {
  const lim = effectiveLimitValue(u);
  return lim === null || lim === undefined ? "不限" : String(lim);
}
function quotaTone(u) {
  const lim = effectiveLimitValue(u);
  const used = Number(u?.botCount) || 0;
  if (lim === null || lim === undefined) return "";
  if (used > lim) return "danger";
  if (used >= lim && (lim > 0 || used > 0)) return "warn";
  return "";
}
function capModeOf(u) {
  if (u?.maxBotsOverride === -1) return "unlimited";
  if (typeof u?.maxBotsOverride === "number" && u.maxBotsOverride >= 0) return "custom";
  return "inherit";
}
// My avatar: shown on my messages and as my tile in group avatars.
const avatarInput = ref(null), avatarBusy = ref(false);
async function saveAvatar(payload) {
  avatarBusy.value = true;
  try {
    const res = await props.api("/me/avatar", "POST", payload);
    if (res && typeof res.avatar === "string") emit("avatar", res.avatar);
    emit("changed");
  }
  catch (e) { emit("error", e.message); }
  finally { avatarBusy.value = false; }
}
async function uploadAvatar(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type) || file.size > 5 * 1024 * 1024) { emit("error", "请使用 5MiB 以内的 PNG、JPEG、WebP 或 GIF 图片"); return; }
  const data = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(",")[1]); reader.onerror = () => reject(Error("读取头像失败")); reader.readAsDataURL(file); }).catch((e) => { emit("error", e.message); return ""; });
  if (data) await saveAvatar({ mime: file.type, data });
}
async function run(fn) {
  busy.value = true;
  try {
    await fn();
  } catch (e) {
    emit("error", e.message);
  } finally {
    busy.value = false;
  }
}
async function refresh() {
  if (props.user.role === "admin") {
    loadError.value = "";
    try {
      const res = await props.api("/users");
      users.value = Array.isArray(res?.users) ? res.users : [];
      if (res?.botPolicy) {
        syncPolicyDraft(res.botPolicy);
      } else {
        try {
          syncPolicyDraft(await props.api("/bot-policy"));
        } catch {}
      }
    } catch (e) {
      loadError.value = e.message || "加载成员列表失败";
      throw e;
    }
  }
}
async function saveBotPolicy() {
  if (policySaving.value) return;
  const d = policyDraft.value;
  let defaultMax = null;
  if (!d.defaultUnlimited) {
    const n = Number(d.defaultMaxBotsPerUser);
    if (!Number.isInteger(n) || n < 0 || n > BOT_POLICY_MAX_PER_USER) {
      emit("error", `每人默认上限需为 0 到 ${BOT_POLICY_MAX_PER_USER} 之间的整数`);
      return;
    }
    defaultMax = n;
  }
  let globalMax = null;
  if (!d.globalUnlimited) {
    const n = Number(d.globalMaxBots);
    if (!Number.isInteger(n) || n < 1 || n > BOT_POLICY_MAX_GLOBAL) {
      emit("error", `全站总上限需为 1 到 ${BOT_POLICY_MAX_GLOBAL} 之间的整数`);
      return;
    }
    globalMax = n;
  }
  policySaving.value = true;
  try {
    const saved = await props.api("/bot-policy", "POST", {
      botCreatePolicy: d.botCreatePolicy,
      defaultMaxBotsPerUser: defaultMax,
      globalMaxBots: globalMax,
      autoCreateDefaultBot: !!d.autoCreateDefaultBot,
    });
    syncPolicyDraft(saved);
    await refresh();
    emit("changed");
    emit("notice", "热心市民创建策略已保存");
  } catch (e) {
    emit("error", e.message);
  } finally {
    policySaving.value = false;
  }
}
async function saveUserCanCreate(u, value, selectEl = null) {
  if (savingLimitId.value) return;
  savingLimitId.value = u.id;
  try {
    await props.api(`/users/${encodeURIComponent(u.id)}/bot-limits`, "POST", {
      canCreateBot: value,
    });
    await refresh();
    emit("changed");
    emit("notice", `已更新 ${u.username} 的热心市民创建权限（无需重新登录）`);
  } catch (e) {
    if (selectEl) selectEl.value = u.canCreateBotOverride || "inherit";
    emit("error", e.message);
  } finally {
    savingLimitId.value = "";
  }
}
function openCapEdit(u) {
  const initial =
    typeof u.maxBotsOverride === "number" && u.maxBotsOverride >= 0
      ? u.maxBotsOverride
      : (botPolicy.value.defaultMaxBotsPerUser ?? 5);
  capEdit.value = { id: u.id, username: u.username, value: String(initial) };
}
function cancelCapEdit() {
  capEdit.value = { id: "", username: "", value: "5" };
}
async function onCapModeChange(u, mode, selectEl = null) {
  if (mode === "custom") {
    openCapEdit(u);
    if (selectEl) selectEl.value = capModeOf(u);
    return;
  }
  if (capEdit.value.id === u.id) cancelCapEdit();
  const maxBots = mode === "unlimited" ? -1 : null;
  if (savingLimitId.value) return;
  savingLimitId.value = u.id;
  try {
    await props.api(`/users/${encodeURIComponent(u.id)}/bot-limits`, "POST", { maxBots });
    await refresh();
    emit("changed");
    emit("notice", `已更新 ${u.username} 的热心市民数量上限`);
  } catch (e) {
    if (selectEl) selectEl.value = capModeOf(u);
    emit("error", e.message);
  } finally {
    savingLimitId.value = "";
  }
}
async function saveCustomCap() {
  const target = capEdit.value;
  if (!target.id || savingLimitId.value) return;
  const n = Number(target.value);
  if (!Number.isInteger(n) || n < 0 || n > BOT_POLICY_MAX_PER_USER) {
    emit("error", `数量上限需为 0 到 ${BOT_POLICY_MAX_PER_USER} 之间的整数`);
    return;
  }
  savingLimitId.value = target.id;
  try {
    await props.api(`/users/${encodeURIComponent(target.id)}/bot-limits`, "POST", { maxBots: n });
    const name = target.username;
    cancelCapEdit();
    await refresh();
    emit("changed");
    emit("notice", `已将 ${name} 的热心市民上限设为 ${n}`);
  } catch (e) {
    emit("error", e.message);
  } finally {
    savingLimitId.value = "";
  }
}
async function loadUserBots(userId) {
  botsDrawer.value = { userId, loading: true, error: "", items: [], deletingId: "" };
  try {
    const res = await props.api(`/users/${encodeURIComponent(userId)}/employees`);
    if (botsDrawer.value.userId !== userId) return;
    const list = Array.isArray(res) ? res : Array.isArray(res?.employees) ? res.employees : [];
    botsDrawer.value = { userId, loading: false, error: "", items: list, deletingId: "" };
  } catch (e) {
    if (botsDrawer.value.userId !== userId) return;
    botsDrawer.value = {
      userId,
      loading: false,
      error: e.message || "加载热心市民列表失败",
      items: [],
      deletingId: "",
    };
  }
}
function toggleUserBots(u) {
  if (botsDrawer.value.userId === u.id) {
    botsDrawer.value = { userId: "", loading: false, error: "", items: [], deletingId: "" };
    return;
  }
  void loadUserBots(u.id);
}
async function deleteUserBot(u, emp) {
  if (botsDrawer.value.deletingId) return;
  if (
    !confirm(
      `确认永久删除 ${u.username} 名下的热心市民「${emp.name || emp.id}」并释放名额？\n\n将彻底清理其任务、会话、记忆与仅授权给它的密码本条目；此操作不可撤销。`,
    )
  )
    return;
  botsDrawer.value = { ...botsDrawer.value, deletingId: emp.id };
  try {
    await props.api(
      `/users/${encodeURIComponent(u.id)}/employees/${encodeURIComponent(emp.id)}/delete?confirmed=true`,
      "POST",
      {},
    );
    await Promise.all([loadUserBots(u.id), refresh()]);
    emit("changed");
    emit("notice", `已删除「${emp.name || emp.id}」并释放名额`);
  } catch (e) {
    botsDrawer.value = { ...botsDrawer.value, deletingId: "" };
    emit("error", e.message);
  }
}
async function add() {
  await run(async () => {
    await props.api("/users", "POST", create.value);
    create.value = { username: "", password: "", role: "viewer" };
    creating.value = false;
    await refresh();
    emit("notice", "账号已创建；请通过安全渠道交付初始密码。");
  });
}
async function update(u, change, selectEl = null) {
  let applied = false;
  await run(async () => {
    if (
      !confirm(
        `确认修改 ${u.username} 的网站权限/停用状态？该用户的网页登录将失效，但内部任务继续运行；如需中止任务，请单独使用停止操作。`,
      )
    )
      return;
    await props.api("/users/" + u.id + "/update", "POST", change);
    applied = true;
    await refresh();
    if (u.id === props.user.id) emit("signed-out");
    else emit("notice", "权限已更新，旧登录会话已撤销。");
  });
  if (!applied && selectEl) {
    selectEl.value = u.role;
  }
}
async function loginAs(u) {
  if (!u?.id || u.id === props.user.id || u.disabled || busy.value) return;
  if (
    !confirm(
      `确认退出当前账号（${props.user.username}），一键登录为「${u.username}」（${labels[u.role] || u.role}）？`,
    )
  )
    return;
  await run(async () => {
    await props.api(`/users/${encodeURIComponent(u.id)}/login`, "POST", {});
    // Reload with the target account's new cookie; revoking the old session may reset this page before the response arrives.
    window.location.reload();
  });
}
async function resetPassword() {
  await run(async () => {
    const id = reset.value.id;
    await props.api("/users/" + id + "/update", "POST", { password: reset.value.password });
    reset.value = { id: "", password: "" };
    if (id === props.user.id) emit("signed-out");
    else emit("notice", "密码已重置，该用户的所有旧登录已撤销。");
  });
}
async function changePassword() {
  await run(async () => {
    await props.api("/auth/password", "POST", {
      currentPassword: currentPassword.value,
      newPassword: newPassword.value,
    });
    currentPassword.value = "";
    newPassword.value = "";
    emit("notice", "密码已修改，请重新登录。");
    emit("signed-out");
  });
}
onMounted(() => void run(refresh));
</script>
<template>
  <PageHeader title="账号与权限" :subtitle="user.username + ' · ' + labels[user.role]" />
  <div class="page-scroll accounts-page">
    <div class="accounts-inner">
      <section class="card me-card">
        <div class="me-head">
          <span class="me-avatar" aria-hidden="true"><UserAvatar :user-id="user.id" :name="user.username" :avatar="user.avatar" /></span>
          <div><h3>{{ user.username }}</h3><p class="hint">{{ labels[user.role] }} · 退出登录不影响已提交任务。</p></div>
          <div class="avatar-actions">
            <input ref="avatarInput" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden @change="uploadAvatar" />
            <button type="button" class="sm" :disabled="avatarBusy" @click="avatarInput.click()"><Icon name="image" :size="14" />{{ user.avatar ? '更换头像' : '上传头像' }}</button>
            <button v-if="user.avatar" type="button" class="sm ghost" :disabled="avatarBusy" @click="saveAvatar({ clear: true })">移除</button>
          </div>
        </div>
        <form class="password-form" @submit.prevent="changePassword">
          <div class="form-head"><strong>修改我的密码</strong><span class="hint">修改后需在所有设备重新登录。</span></div>
          <div class="form-grid three">
            <label>当前密码<input v-model="currentPassword" type="password" required autocomplete="current-password" /></label>
            <label>新密码<input v-model="newPassword" type="password" required minlength="12" maxlength="128" autocomplete="new-password" placeholder="至少 12 个字符" /></label>
            <button class="primary" :disabled="busy">修改密码并退出全部设备</button>
          </div>
        </form>
      </section>
      <section v-if="user.role === 'admin'" class="card policy-card">
        <div class="card-head row">
          <div>
            <h3>热心市民创建策略 <span class="count">全站现有 {{ globalBotCount }}</span></h3>
            <p class="hint">控制成员能否新建热心市民及数量上限；修改策略或个人覆盖不会撤销用户登录。</p>
          </div>
          <button type="button" class="primary sm" :disabled="policySaving || busy" @click="saveBotPolicy">{{ policySaving ? "保存中…" : "保存策略" }}</button>
        </div>
        <form class="policy-grid" @submit.prevent="saveBotPolicy">
          <label class="policy-field">
            <span>默认创建权限</span>
            <select v-model="policyDraft.botCreatePolicy" :disabled="policySaving">
              <option value="all_members">允许所有操作用户创建</option>
              <option value="admins_only">仅管理员可创建（操作用户需单独允许）</option>
            </select>
          </label>
          <div class="policy-field">
            <div class="policy-field-head">
              <span>每人默认上限</span>
              <label class="check"><input v-model="policyDraft.defaultUnlimited" type="checkbox" :disabled="policySaving" />不限</label>
            </div>
            <input
              v-if="!policyDraft.defaultUnlimited"
              v-model.number="policyDraft.defaultMaxBotsPerUser"
              type="number"
              min="0"
              :max="BOT_POLICY_MAX_PER_USER"
              step="1"
              aria-label="每人默认上限"
              :disabled="policySaving"
            />
            <span v-else class="policy-unlimited-hint">当前不限制单个操作用户数量（可在下方成员表单独设限）</span>
          </div>
          <div class="policy-field">
            <div class="policy-field-head">
              <span>全站总上限</span>
              <label class="check"><input v-model="policyDraft.globalUnlimited" type="checkbox" :disabled="policySaving" />不限</label>
            </div>
            <input
              v-if="!policyDraft.globalUnlimited"
              v-model.number="policyDraft.globalMaxBots"
              type="number"
              min="1"
              :max="BOT_POLICY_MAX_GLOBAL"
              step="1"
              aria-label="全站总上限"
              :disabled="policySaving"
            />
            <span v-else class="policy-unlimited-hint">当前不限制全站热心市民总数（已存在 {{ globalBotCount }} 位）</span>
          </div>
          <label class="check policy-auto">
            <input v-model="policyDraft.autoCreateDefaultBot" type="checkbox" :disabled="policySaving" />
            <span>新用户首次登录自动创建默认热心市民（受上方权限与数量上限约束）</span>
          </label>
        </form>
      </section>
      <section v-if="user.role === 'admin'" class="card members-card">
        <div class="card-head row">
          <div><h3>成员 <span class="count">{{ users.length }}</span></h3><p class="hint">管理员可管理网站，操作用户可提交任务，只读用户仅可查看授权内容。</p></div>
          <button type="button" class="sm" :class="creating ? '' : 'primary'" @click="creating = !creating"><Icon :name="creating ? 'close' : 'plus'" :size="14" />{{ creating ? '取消' : '新建账号' }}</button>
        </div>
        <p v-if="loadError" class="banner error" role="alert"><span>{{ loadError }}</span><button type="button" class="sm" :disabled="busy" @click="run(refresh)">重试</button></p>
        <p class="callout"><Icon name="alert" :size="16" /><span>网站角色控制站点权限，不等于执行沙箱。Docker 镜像按用户系统身份隔离私有目录；非 Docker 默认仍共享系统身份。不要向任务暴露宿主目录或管理凭据。</span></p>
        <form v-if="creating" class="create-form" @submit.prevent="add" @keydown.escape="creating = false">
          <div class="form-grid four">
            <label>用户名<input v-model="create.username" required minlength="3" maxlength="64" pattern="[a-zA-Z0-9][a-zA-Z0-9_.\-]{2,63}" autocomplete="off" autocapitalize="none" spellcheck="false" /></label>
            <label>初始密码<input v-model="create.password" type="password" required minlength="12" maxlength="128" autocomplete="new-password" placeholder="至少 12 个字符" /></label>
            <label>角色<select v-model="create.role"><option value="viewer">只读用户</option><option value="operator">操作用户（可信）</option><option value="admin">管理员</option></select></label>
            <button class="primary" :disabled="busy">创建账号</button>
          </div>
        </form>
        <div class="member-table" role="table" aria-label="成员列表">
          <div class="member-row member-header" role="row">
            <span role="columnheader">账号</span>
            <span role="columnheader">角色</span>
            <span role="columnheader">创建权限</span>
            <span role="columnheader">热心市民 / 上限</span>
            <span role="columnheader">最近登录</span>
            <span role="columnheader"><span class="sr-only">操作</span></span>
          </div>
          <template v-for="u in users" :key="u.id">
            <div class="member-row" :class="{ disabled: u.disabled }" role="row">
              <span class="member-name" role="cell"><span class="member-avatar" aria-hidden="true">{{ u.username.slice(0, 1).toUpperCase() }}</span><strong class="truncate">{{ u.username }}</strong><span v-if="u.id === user.id" class="badge info">我</span><span v-if="u.disabled" class="badge danger">已停用</span></span>
              <span class="member-role" role="cell"><select class="role-select" :value="u.role" :disabled="busy" :aria-label="u.username + '的角色'" @change="update(u, { role: $event.target.value }, $event.target)"><option value="viewer">只读用户</option><option value="operator">操作用户</option><option value="admin">管理员</option></select></span>
              <span class="member-create-perm" role="cell">
                <span v-if="u.role === 'admin'" class="badge ok">始终允许</span>
                <span v-else-if="u.role === 'viewer'" class="badge">只读不可创建</span>
                <select
                  v-else
                  class="limit-select"
                  :value="u.canCreateBotOverride || 'inherit'"
                  :disabled="busy || savingLimitId === u.id"
                  :aria-label="u.username + '的创建权限'"
                  @change="saveUserCanCreate(u, $event.target.value, $event.target)"
                >
                  <option value="inherit">跟随默认（{{ botPolicy.botCreatePolicy === 'admins_only' ? '禁止' : '允许' }}）</option>
                  <option value="allow">允许创建</option>
                  <option value="deny">禁止创建</option>
                </select>
              </span>
              <span class="member-quota" role="cell">
                <button
                  type="button"
                  class="bot-count-pill"
                  :class="[quotaTone(u), { active: botsDrawer.userId === u.id }]"
                  :aria-expanded="botsDrawer.userId === u.id"
                  :title="'查看或清理 ' + u.username + ' 的热心市民'"
                  @click="toggleUserBots(u)"
                >
                  <Icon name="users" :size="12" />
                  <span>{{ u.botCount ?? 0 }} / {{ effectiveLimitLabel(u) }}</span>
                </button>
                <template v-if="u.role !== 'viewer'">
                  <select
                    class="cap-select"
                    :value="capModeOf(u)"
                    :disabled="busy || savingLimitId === u.id"
                    :aria-label="u.username + '的热心市民上限'"
                    @change="onCapModeChange(u, $event.target.value, $event.target)"
                  >
                    <option value="inherit">{{ u.role === 'admin' ? '默认不限' : '跟随默认' }}</option>
                    <option v-if="u.role !== 'admin' || u.maxBotsOverride === -1" value="unlimited">不限</option>
                    <option value="custom">{{ typeof u.maxBotsOverride === 'number' && u.maxBotsOverride >= 0 ? `自定义(${u.maxBotsOverride})` : '自定义…' }}</option>
                  </select>
                  <button
                    v-if="typeof u.maxBotsOverride === 'number' && u.maxBotsOverride >= 0"
                    type="button"
                    class="sm ghost cap-edit-btn"
                    :disabled="busy || savingLimitId === u.id"
                    :title="'修改 ' + u.username + ' 的自定义上限'"
                    @click="openCapEdit(u)"
                  >改</button>
                </template>
              </span>
              <span class="member-login" role="cell"><Icon name="clock" :size="12" />{{ u.lastLogin ? formatBeijing(u.lastLogin) : "尚未登录" }}</span>
              <span class="member-actions" role="cell">
                <button
                  v-if="u.id !== user.id"
                  type="button"
                  class="sm ghost"
                  :disabled="busy || u.disabled"
                  :title="u.disabled ? '已停用账号无法登录，请先启用' : '退出当前账号并一键登录为 ' + u.username"
                  @click="loginAs(u)"
                ><Icon name="login" :size="13" />一键登录</button>
                <button type="button" class="sm ghost" :aria-expanded="reset.id === u.id" @click="reset = reset.id === u.id ? { id: '', password: '' } : { id: u.id, password: '' }"><Icon name="key" :size="13" />重置密码</button>
                <button type="button" class="sm" :class="u.disabled ? '' : 'danger-text'" :disabled="busy" @click="update(u, { disabled: !u.disabled })">{{ u.disabled ? "启用" : "停用" }}</button>
              </span>
            </div>
            <form v-if="capEdit.id === u.id" class="reset-row limit-edit-row" @submit.prevent="saveCustomCap" @keydown.escape="cancelCapEdit">
              <span class="hint">为 {{ u.username }} 设置自定义热心市民数量上限（设为 0 表示禁止新增，已有热心市民不受影响）。</span>
              <input
                v-model="capEdit.value"
                type="number"
                required
                min="0"
                :max="BOT_POLICY_MAX_PER_USER"
                step="1"
                :aria-label="u.username + '的自定义数量上限'"
              />
              <button class="primary sm" :disabled="savingLimitId === u.id">保存上限</button>
              <button type="button" class="ghost sm" :disabled="savingLimitId === u.id" @click="cancelCapEdit">取消</button>
            </form>
            <div v-if="botsDrawer.userId === u.id" class="bots-drawer">
              <div class="bots-drawer-head">
                <strong>{{ u.username }} 的热心市民（{{ botsDrawer.loading ? '加载中…' : botsDrawer.items.length + ' 位' }}）</strong>
                <div class="bots-drawer-actions">
                  <button type="button" class="sm ghost" :disabled="botsDrawer.loading" @click="loadUserBots(u.id)"><Icon name="refresh" :size="12" />刷新</button>
                  <button type="button" class="sm ghost" @click="toggleUserBots(u)">收起</button>
                </div>
              </div>
              <p v-if="botsDrawer.error" class="error">{{ botsDrawer.error }}</p>
              <p v-else-if="botsDrawer.loading" class="hint">正在加载热心市民元数据…</p>
              <p v-else-if="!botsDrawer.items.length" class="hint">该用户目前没有热心市民。</p>
              <ul v-else class="bots-drawer-list">
                <li v-for="emp in botsDrawer.items" :key="emp.id" class="bots-drawer-item">
                  <span class="bots-drawer-name">
                    <strong>{{ emp.name || emp.id }}</strong>
                    <span v-if="emp.sleeping" class="badge">睡眠中</span>
                    <span v-if="emp.activeTasks > 0" class="badge info">{{ emp.activeTasks }} 项任务</span>
                    <small v-if="emp.createdAt" class="hint">创建于 {{ formatBeijing(emp.createdAt) }}</small>
                  </span>
                  <button
                    type="button"
                    class="sm danger-text"
                    :disabled="!!botsDrawer.deletingId"
                    @click="deleteUserBot(u, emp)"
                  >
                    <Icon name="trash" :size="12" />{{ botsDrawer.deletingId === emp.id ? '删除中…' : '删除释放名额' }}
                  </button>
                </li>
              </ul>
            </div>
            <form v-if="reset.id === u.id" class="reset-row" @submit.prevent="resetPassword" @keydown.escape="reset = { id: '', password: '' }">
              <span class="hint">为 {{ u.username }} 设置新密码，旧登录会全部撤销。</span>
              <input v-model="reset.password" type="password" required minlength="12" maxlength="128" autocomplete="new-password" :aria-label="u.username + '的新密码'" placeholder="新密码（至少12字符）" />
              <button class="primary sm" :disabled="busy">重置并撤销旧登录</button>
            </form>
          </template>
        </div>
        <p class="hint isolation-note"><Icon name="lock" :size="12" />管理员可配置创建策略与数量上限。多人协作由原主人在「共享」中授权，成员私聊分开保存。</p>
      </section>
    </div>
  </div>
</template>
<style scoped>
.accounts-inner { display: grid; gap: 16px; max-width: 1120px; margin: 0 auto; }
.accounts-inner > .card + .card { margin-top: 0; }
.card-head { display: grid; gap: 2px; margin-bottom: 12px; }
.card-head.row { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.card-head h3 { display: flex; align-items: center; gap: 6px; font-size: 15px; }
.me-head { display: flex; align-items: center; gap: 12px; padding-bottom: 14px; margin-bottom: 14px; border-bottom: 1px solid var(--border); }
.me-avatar { display: grid; place-items: center; width: 44px; height: 44px; border-radius: 50%; background: var(--accent-2, var(--text)); color: #fff; font-size: 18px; font-weight: 600; }
.me-head h3 { font-size: 16px; }
.me-avatar { overflow: hidden; flex: none; }
.me-head .avatar-actions { display: flex; gap: 6px; margin-left: auto; }
.form-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
.form-head strong { font-size: 13px; }
.form-grid.three { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto; align-items: end; }
.form-grid.four { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 160px auto; align-items: end; }
.policy-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; align-items: start; }
.policy-field { display: grid; gap: 6px; font-size: 12px; color: var(--text-2); }
.policy-field-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.policy-unlimited-hint { display: flex; align-items: center; min-height: 36px; padding: 6px 10px; border: 1px dashed var(--border); border-radius: var(--r-md); background: var(--surface-2); color: var(--muted); font-size: 12px; }
.policy-auto { grid-column: 1 / -1; padding-top: 2px; font-size: 12.5px; color: var(--text-2); }
.callout { margin-bottom: 12px; }
.create-form { margin-bottom: 12px; padding: 12px; border: 1px solid var(--border); border-radius: var(--r-md); background: var(--surface-2); }
.member-table { display: grid; border: 1px solid var(--border); border-radius: var(--r-md); overflow: hidden; }
.member-row { display: grid; grid-template-columns: minmax(120px, 1.15fr) 108px 152px minmax(175px, 1.15fr) minmax(110px, 0.85fr) auto; align-items: center; gap: 10px; min-height: 52px; padding: 8px 12px; border-top: 1px solid var(--border); }
.member-row:first-child { border-top: 0; }
.member-header { min-height: 34px; background: var(--surface-2); color: var(--muted); font-size: 11px; font-weight: 600; }
.member-row.disabled .member-name strong { color: var(--muted); text-decoration: line-through; }
.member-name { display: flex; align-items: center; gap: 8px; min-width: 0; }
.member-avatar { display: grid; place-items: center; flex: none; width: 28px; height: 28px; border-radius: 50%; background: var(--surface-3); color: var(--text-2); font-size: 12px; font-weight: 600; }
.member-name strong { font-size: 13px; font-weight: 600; }
.role-select, .limit-select, .cap-select { height: 30px; font-size: 12px; }
.role-select, .limit-select { width: 100%; }
.member-create-perm { display: flex; align-items: center; min-width: 0; }
.member-quota { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.bot-count-pill { display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 8px; border: 1px solid var(--border); border-radius: 999px; background: var(--surface-2); color: var(--text-2); font-size: 11.5px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.bot-count-pill:hover:not(:disabled) { border-color: var(--accent); color: var(--accent-text); }
.bot-count-pill.active { border-color: var(--accent); background: var(--accent-soft); color: var(--accent-text); }
.bot-count-pill.warn { border-color: var(--warn-border); background: var(--warn-soft); color: var(--warn); }
.bot-count-pill.danger { border-color: var(--danger-border); background: var(--danger-soft); color: var(--danger); }
.cap-select { flex: 1 1 82px; min-width: 78px; max-width: 118px; }
.cap-edit-btn { min-width: 28px; padding: 0 6px; }
.member-login { display: flex; align-items: center; gap: 4px; color: var(--muted); font-size: 12px; }
.member-actions { display: flex; justify-content: flex-end; gap: 4px; flex-wrap: wrap; }
.member-actions button { white-space: nowrap; }
.reset-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px 12px 12px 48px; border-top: 1px dashed var(--border); background: var(--surface-2); }
.reset-row input { flex: 1; min-width: 180px; }
.limit-edit-row input { flex: 0 1 140px; min-width: 100px; }
.reset-row .hint { flex-basis: 100%; }
.bots-drawer { display: grid; gap: 8px; padding: 10px 14px 12px 48px; border-top: 1px dashed var(--border); background: var(--surface-2); }
.bots-drawer-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 12.5px; }
.bots-drawer-actions { display: flex; gap: 4px; }
.bots-drawer-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.bots-drawer-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 10px; border: 1px solid var(--border); border-radius: var(--r-sm); background: var(--surface); }
.bots-drawer-name { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; font-size: 12.5px; }
.isolation-note { display: flex; align-items: center; gap: 6px; margin-top: 12px; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
@media (max-width: 1023px) {
  .policy-grid { grid-template-columns: minmax(0, 1fr); }
  .member-header { display: none; }
  .member-row { grid-template-columns: minmax(0, 1fr) auto; gap: 8px; padding: 10px 12px; }
  .member-name { grid-column: 1 / -1; }
  .member-login { grid-column: 1 / -1; padding-left: 36px; }
  .member-role, .member-create-perm, .member-quota { padding-left: 36px; }
  .member-quota { grid-column: 1 / -1; }
  .member-actions { justify-content: flex-start; padding-left: 36px; grid-column: 1 / -1; }
  .reset-row, .bots-drawer { padding-left: 12px; }
}
@media (max-width: 899px) {
  .form-grid.four { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
}
@media (max-width: 767px) {
  .form-grid.three, .form-grid.four { grid-template-columns: minmax(0, 1fr); }
  .bots-drawer-item { flex-direction: column; align-items: flex-start; }
}
</style>
