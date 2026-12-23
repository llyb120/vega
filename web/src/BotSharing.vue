<script setup vapor>
import { computed, onMounted, ref } from "vue";
import Icon from "./Icon.vue";
const props = defineProps({ api: Function, employee: Object });
const emit = defineEmits(["changed"]);
const users = ref([]), loading = ref(true), busy = ref(""), error = ref(""), search = ref("");
const path = "/employees/" + props.employee.id + "/sharing";
const filtered = computed(() => users.value.filter(u => (!u.disabled || u.access !== "revoked") &&
  u.username.toLowerCase().includes(search.value.trim().toLowerCase())).sort((a,b) => Number(a.access === "revoked") - Number(b.access === "revoked")));
onMounted(async () => {
  try { users.value = (await props.api(path)).users; }
  catch (e) { error.value = e.message; }
  finally { loading.value = false; }
});
async function update(u, access, settings) {
  if (busy.value) return;
  busy.value = u.id;
  error.value = "";
  try {
    await props.api(path, "POST", { userId: u.id, access, settings });
    Object.assign(u, { access, settings: access === "use" && settings });
    emit("changed");
  } catch (e) { error.value = e.message; }
  finally { busy.value = ""; }
}
</script>
<template>
  <section class="sharing">
    <h2>共享 {{ employee.name }}</h2>
    <p>可使用的成员能私聊、派发和处理所有任务，共用记忆。只有你能管理共享、在「经历」只读查看成员私聊。</p>
    <p>只读成员只能查看任务。进度发给创建人，结论和协助请求发给所有成员。</p>
    <input v-model="search" type="search" placeholder="搜索成员" aria-label="搜索成员" />
    <p v-if="error" class="banner error" role="alert">{{ error }}</p>
    <p v-if="loading">正在加载成员…</p>
    <p v-else-if="!filtered.length">没有匹配的成员</p>
    <div v-for="u in filtered" :key="u.id" class="member">
      <strong><Icon name="user" :size="16" />{{ u.username }}{{ u.disabled ? '（已停用）' : '' }}</strong>
      <label v-if="u.access === 'use' && u.role !== 'viewer' && !u.disabled">
        <input type="checkbox" :checked="u.settings" :disabled="!!busy" @change="update(u, u.access, $event.target.checked)" />允许修改设置
      </label>
      <select :key="u.access + String(!!busy)" :value="u.access" :disabled="!!busy" :aria-label="u.username + ' 的权限'" @change="update(u, $event.target.value, false)">
        <option value="revoked">未共享</option>
        <option value="read" :disabled="u.disabled">只读任务</option>
        <option value="use" :disabled="u.role === 'viewer' || u.disabled">可使用</option>
      </select>
    </div>
  </section>
</template>
<style scoped>
.sharing { max-width: 760px; margin: 0 auto; padding: 20px 16px 64px; }
.sharing p { line-height: 1.7; color: var(--muted); }
.sharing input[type=search] { width: 100%; margin: 10px 0; }
.member, label, strong { display: flex; align-items: center; gap: 8px; }
.member { padding: 14px 0; border-bottom: 1px solid var(--border); flex-wrap: wrap; }
strong { margin-right: auto; overflow-wrap: anywhere; }
select { width: auto; } label { font-size: 13px; } input[type=checkbox] { width: auto; }
</style>
