<script setup vapor>
import { ref, onMounted, onBeforeUnmount } from "vue";
import Icon from "./Icon.vue";
const props = defineProps({ api: Function, employeeId: String, legacy: Boolean, name: String });
const users = ref([]), subject = ref(""), search = ref(""), day = ref(""), rows = ref([]), total = ref(0);
const loading = ref(true), error = ref("");
const path = "/employees/" + props.employeeId + (props.legacy ? "/legacy" : "/experience");
let request = 0;
function url(item) {
  if (/^\/api\/(files|blobs)\//.test(item?.url)) return item.url;
  return item?.blobId ? "/api/blobs/" + encodeURIComponent(item.blobId) : "";
}
onBeforeUnmount(() => { request++; });
onMounted(async () => {
  if (!props.legacy) {
    try {
      users.value = (await props.api(path)).users;
      subject.value = users.value[0]?.id || "";
    } catch (e) { error.value = e.message; }
    if (!subject.value) { loading.value = false; return; }
  }
  await load();
});
async function load(older = false) {
  const id = ++request;
  if (!older) { rows.value = []; total.value = 0; }
  const query = new URLSearchParams({ offset: String(rows.value.length), q: search.value, userId: subject.value });
  if (day.value) {
    const date = new Date(day.value + "T00:00:00");
    query.set("from", String(+date));
    date.setDate(date.getDate() + 1);
    query.set("to", String(+date));
  }
  loading.value = true;
  error.value = "";
  try {
    const data = await props.api(path + "?" + query);
    if (id !== request) return;
    rows.value = [...data.messages, ...rows.value];
    total.value = data.total;
  } catch (e) { if (id === request) error.value = e.message; }
  finally { if (id === request) loading.value = false; }
}
</script>
<template>
  <section class="experience">
    <header>
      <strong>{{ legacy ? '我的历史对话' : '经历' }}</strong>
      <span><Icon name="lock" :size="13" />只读 · 不改变已读状态</span>
    </header>
    <form v-if="legacy || users.length" @submit.prevent="load()">
      <select v-if="!legacy" :value="subject" aria-label="选择成员" @change="subject = $event.target.value; load()">
        <option v-for="u in users" :key="u.id" :value="u.id">{{ u.username }}{{ u.access === 'revoked' ? '（已取消共享）' : '' }}</option>
      </select>
      <input v-model="day" type="date" aria-label="日期" @change="load()" />
      <input v-model="search" type="search" aria-label="搜索对话" placeholder="搜索消息、附件或任务" />
      <button type="submit" class="sm">查找</button>
    </form>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-else-if="loading">正在读取…</p>
    <p v-else-if="!rows.length">{{ !legacy && !users.length ? '还没有共享成员' : '没有匹配的对话' }}</p>
    <button v-else-if="rows.length < total" type="button" class="link" @click="load(true)">查看更早的消息</button>
    <article v-for="(row, i) in rows" :key="i">
      <header>
        <b>{{ row.role === 'user' ? (legacy ? '我' : users.find(u => u.id === subject)?.username) : name }}</b>
        <span>{{ row.origin }} {{ row.at ? new Date(row.at).toLocaleString() : '' }}</span>
      </header>
      <p v-if="row.text">{{ row.text }}</p>
      <p v-if="row.stepText && row.stepText !== row.text">{{ row.step }} {{ row.stepText }}</p>
      <div v-for="task in row.tasks" :key="task.id" class="task-ref"><Icon name="tasks" :size="13" />{{ task.title }}</div>
      <template v-for="(file, index) in [...row.files, ...(row.images || [])]" :key="index">
        <a v-if="url(file)" :href="url(file)" target="_blank" rel="noopener noreferrer">{{ file.name || '查看图片' }}</a>
      </template>
    </article>
  </section>
</template>
<style scoped>
.experience { max-width: 840px; margin: auto; padding: 16px; }
header, form, span, .task-ref { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
header { justify-content: space-between; }
form { margin: 14px 0; }
input, select { flex: 1 1 120px; min-width: 0; }
input[type=search] { flex-grow: 2; }
article { padding: 14px 0; border-top: 1px solid var(--border); overflow-wrap: anywhere; }
span, .task-ref { color: var(--muted); font-size: 12px; }
.task-ref { margin: 5px 0; }
p { white-space: pre-wrap; line-height: 1.65; margin: 8px 0; }
a { display: inline-block; margin-right: 12px; }
</style>
