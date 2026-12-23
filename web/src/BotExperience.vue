<script setup vapor>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import UserAvatar from "./UserAvatar.vue";
import Icon from "./Icon.vue";

const props = defineProps({ api: Function, employeeId: String, legacy: Boolean, name: String, avatar: String });
const path = "/employees/" + props.employeeId + (props.legacy ? "/legacy" : "/experience");
const accessLabel = { use: "可使用", read: "只读任务", revoked: "已取消共享" };
const users = ref([]), subject = ref(""), memberSearch = ref("");
const selected = computed(() => users.value.find(u => u.id === subject.value));
const members = computed(() => users.value.filter(u => u.username.toLowerCase().includes(memberSearch.value.trim().toLowerCase())));
const speaker = computed(() => props.legacy ? "我" : selected.value?.username);
const search = ref(""), query = ref(""), day = ref("");
const log = ref(null), rows = shallowRef([]), total = ref(0);
const loading = ref(true), error = ref("");
const date = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric" });
const time = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
let request = 0;

function url(item) {
  if (/^\/api\/(files|blobs)\//.test(item?.url)) return item.url;
  return item?.blobId ? "/api/blobs/" + encodeURIComponent(item.blobId) : "";
}

onBeforeUnmount(() => { request++; });
onMounted(start);
async function start() {
  if (props.legacy) return load();
  const id = ++request;
  loading.value = true;
  error.value = "";
  try {
    const data = await props.api(path);
    if (id !== request) return;
    users.value = data.users;
    if (data.users.length) return select(data.users[0].id);
  } catch (e) { if (id === request) error.value = e.message; }
  if (id === request) loading.value = false;
}

function select(id) {
  if (subject.value === id) return;
  subject.value = id;
  search.value = query.value;
  return load();
}
function filter(value, date) {
  search.value = value.trim();
  if (query.value === search.value && day.value === date && !error.value) return;
  query.value = search.value;
  day.value = date;
  return load();
}
async function load(older = false) {
  const id = ++request;
  if (!older) {
    rows.value = [];
    total.value = 0;
  }
  // Paging always uses the submitted query, even while the next search is being typed.
  const params = new URLSearchParams({ offset: String(rows.value.length), q: query.value, userId: subject.value });
  if (day.value) {
    const from = new Date(day.value + "T00:00:00");
    params.set("from", String(+from));
    from.setDate(from.getDate() + 1);
    params.set("to", String(+from));
  }
  loading.value = true;
  error.value = "";
  try {
    const data = await props.api(path + "?" + params);
    if (id !== request) return;
    const bottom = older ? log.value.scrollHeight - log.value.scrollTop : 0;
    // seq and timestamps can coincide across migrated groups. Keep existing DOM
    // nodes and the reading position when inserting a page at the beginning.
    const messages = data.messages.map((row, index) => ({
      ...row, key: id + "-" + index, date: row.at ? date.format(row.at) : "", time: row.at ? time.format(row.at) : "",
    }));
    rows.value = messages.concat(rows.value);
    total.value = data.total;
    loading.value = false;
    await nextTick();
    if (id === request && log.value) log.value.scrollTop = log.value.scrollHeight - bottom;
  } catch (e) {
    if (id === request) {
      error.value = e.message;
      loading.value = false;
    }
  }
}
</script>

<template>
  <section class="experience" :class="{ legacy }">
    <div v-if="!legacy && !users.length" class="card blank">
      <Icon name="chat" :size="28" />
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="loading" role="status">正在加载成员…</p>
      <template v-else><strong>暂无成员对话</strong><p>共享后，你可以在这里只读查看成员与 {{ name }} 的私聊。</p></template>
      <button v-if="error" class="sm" @click="start">重试</button>
    </div>
    <div v-else class="layout" :class="{ card: !legacy }">
      <aside v-if="!legacy">
        <h3>对话成员<span class="count">{{ users.length }}</span></h3>
        <input v-if="users.length > 6" v-model="memberSearch" type="search" placeholder="搜索成员" aria-label="搜索成员" />
        <div class="people">
          <button v-for="u in members" :key="u.id" type="button" class="ghost person"
            :aria-current="subject === u.id ? 'true' : undefined" @click="select(u.id)">
            <span class="picture"><UserAvatar :name="u.username" /></span>
            <span class="identity">
              <strong class="truncate" :title="u.username">{{ u.username }}</strong>
              <small>{{ accessLabel[u.access] }}</small>
            </span>
          </button>
          <p v-if="!members.length" class="muted">没有匹配的成员</p>
        </div>
      </aside>
      <div class="thread">
        <header>
          <div class="title">
            <h3 v-if="legacy">我的历史对话</h3>
            <template v-else>
              <h3 class="truncate subject" :title="speaker">{{ speaker }}</h3>
              <select :value="subject" aria-label="选择成员" @change="select($event.target.value)">
                <option v-for="u in users" :key="u.id" :value="u.id">{{ u.username }}{{ u.access === 'revoked' ? '（已取消共享）' : '' }}</option>
              </select>
            </template>
            <span v-if="!loading || rows.length" class="total">{{ total }} 条消息</span>
            <span class="readonly" title="不会改变成员的已读状态"><Icon name="lock" :size="13" />只读<span> · 不改变已读状态</span></span>
          </div>
          <form @submit.prevent="filter(search, day)">
            <label class="lookup">
              <Icon name="search" :size="15" />
              <input v-model="search" type="search" aria-label="搜索对话" placeholder="搜索消息、附件或任务"
                @input="!$event.target.value && query && filter('', day)" />
            </label>
            <label class="calendar" :class="{ active: day }" title="按日期筛选">
              <Icon name="calendar" :size="16" /><span>{{ day || '选择日期' }}</span>
              <input type="date" :value="day" aria-label="日期" @change="filter(search, $event.target.value)" />
            </label>
            <button type="submit" aria-label="查找"><Icon name="search" :size="16" /><span>查找</span></button>
          </form>
          <div v-if="query || day" class="results">
            <span class="truncate">{{ [day, query].filter(Boolean).join(' · ') }}</span>
            <button type="button" class="link" @click="filter('', '')">清除筛选</button>
          </div>
        </header>
        <div ref="log" class="chat-log" tabindex="0" aria-label="只读对话" :aria-busy="loading">
          <div v-if="error" class="retry" role="alert">
            {{ error }}<button type="button" class="sm" @click="load(!!rows.length)">重试</button>
          </div>
          <div v-else-if="!rows.length" class="blank" role="status">
            <Icon name="chat" :size="26" />
            <p>{{ loading ? '正在读取对话…' : query || day ? '没有匹配的消息' : '暂无对话记录' }}</p>
          </div>
          <button v-else-if="rows.length < total" type="button" class="ghost sm earlier" :disabled="loading" @click="load(true)">
            <Icon name="clock" :size="14" />{{ loading ? '正在读取…' : '查看更早的消息' }}
          </button>
          <template v-for="(row, i) in rows" :key="row.key">
            <div v-if="row.date && row.date !== rows[i - 1]?.date" class="date">{{ row.date }}</div>
            <article :class="{ user: row.role === 'user' }">
              <span class="picture" aria-hidden="true">
                <UserAvatar v-if="row.role === 'user'" :name="speaker" />
                <EmployeeAvatar v-else :employee-id="employeeId" :name="name" :avatar="avatar" />
              </span>
              <div class="body">
                <div class="meta">
                  <b>{{ row.role === 'user' ? speaker : name }}</b>
                  <span v-if="row.origin" class="origin"><Icon name="users" :size="12" />{{ row.origin }}</span>
                  <time>{{ row.time }}</time>
                </div>
                <div class="bubble">
                  <p v-if="row.text">{{ row.text }}</p>
                  <p v-if="row.stepText && row.stepText !== row.text"><b v-if="row.step">{{ row.step }} </b>{{ row.stepText }}</p>
                  <div v-for="task in row.tasks" :key="task.id" class="attachment"><Icon name="tasks" :size="14" />{{ task.title }}</div>
                  <template v-for="(file, index) in [...row.files, ...(row.images || [])]" :key="index">
                    <a v-if="url(file)" class="attachment" :href="url(file)" target="_blank" rel="noopener noreferrer">
                      <Icon :name="file.name ? 'file' : 'image'" :size="14" />{{ file.name || '查看图片' }}
                    </a>
                  </template>
                </div>
              </div>
            </article>
          </template>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.experience { width: 100%; height: 100%; min-height: 330px; min-width: 0; max-width: 1100px; margin: 0; container-type: inline-size; }
.layout { display: flex; height: 100%; padding: 0; overflow: hidden; }
aside { display: flex; flex-direction: column; flex: 0 0 clamp(196px, 23%, 252px); min-width: 0; padding: 18px 10px 10px; border-right: 1px solid var(--border); }
aside h3, .title, form, .readonly, .results, .meta, .origin, .attachment, .date, .retry { display: flex; align-items: center; gap: 8px; }
h3 { font-size: 14px; }
aside h3, aside input { margin: 0 8px 12px; }
.people, .chat-log { min-height: 0; overflow-y: auto; scrollbar-width: thin; overscroll-behavior: contain; }
.people p { padding: 10px; font-size: 12px; }
button.person { width: 100%; padding: 10px; gap: 10px; justify-content: flex-start; text-align: left; }
button.person[aria-current] { background: var(--accent-soft); color: var(--accent-text); }
.picture { flex: none; width: 34px; height: 34px; border-radius: 50%; font-size: 15px; }
.person[aria-current] .picture { background: var(--surface); box-shadow: 0 0 0 2px var(--surface); }
.identity { display: grid; min-width: 0; gap: 4px; }
.identity strong { font-size: 14px; font-weight: 550; }
.identity small, .total, .readonly, .meta, .date, .results { color: var(--muted); font-size: 12px; font-weight: 400; }
.thread { flex: 1; min-width: 0; display: flex; flex-direction: column; }
header { padding: 16px 20px 14px; border-bottom: 1px solid var(--border); }
.title { margin-bottom: 12px; }
.total, .readonly { flex: none; }
.readonly { margin-left: auto; gap: 4px; }
.title select, form button .icon-svg { display: none; }
.lookup { flex: 1; position: relative; min-width: 0; }
.lookup .icon-svg { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); color: var(--muted); pointer-events: none; }
.lookup input { width: 100%; padding-left: 32px; }
.calendar { position: relative; display: flex; flex: none; align-items: center; justify-content: center; gap: 6px; padding-inline: 12px; height: var(--control-h); border: 1px solid var(--input-border, var(--border-strong)); border-radius: var(--r-md); color: var(--text-2); white-space: nowrap; }
form button { flex: none; }
.calendar.active, .calendar:hover { background: var(--accent-soft); color: var(--accent-text); }
.calendar:focus-within { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-ring); }
.calendar input { position: absolute; inset: 0; width: 100%; height: 100%; cursor: pointer; opacity: 0; padding: 0; }
.calendar input::-webkit-calendar-picker-indicator { position: absolute; inset: 0; width: 100%; height: 100%; cursor: pointer; margin: 0; padding: 0; }
.results { margin-top: 8px; color: var(--text-2); }
.results button { margin-left: auto; font-size: 12px; }
.chat-log { flex: 1; overflow-anchor: none; padding: 16px 20px; }
.chat-log:focus-visible { outline-offset: -2px; }
.blank { display: grid; align-content: center; justify-items: center; gap: 8px; height: 100%; color: var(--muted); text-align: center; }
.blank strong { color: var(--text); font-size: 14px; }
.retry { justify-content: center; color: var(--danger); overflow-wrap: anywhere; }
.earlier { display: flex; margin: 0 auto 12px; color: var(--accent-text); }
.date { justify-content: center; gap: 14px; margin-bottom: 18px; }
.date::before, .date::after { content: ""; width: 42px; height: 1px; background: var(--border); }
article { display: flex; gap: 10px; align-items: flex-start; overflow-wrap: anywhere; }
article:not(:last-child) { margin-bottom: 18px; }
article:not(.user) .picture { border-radius: 11px; }
.body { display: grid; justify-items: start; gap: 4px; min-width: 0; max-width: min(78%, 620px); }
.meta { flex-wrap: wrap; gap: 2px 8px; }
.meta b { color: var(--text-2); font-weight: 500; }
.origin { gap: 4px; }
.bubble { min-width: 0; max-width: 100%; padding: 9px 13px; background: var(--assistant-bubble-bg, var(--surface-2)); border-radius: 4px 14px 14px 14px; box-shadow: var(--assistant-bubble-shadow, none); font-size: 14px; line-height: 1.65; }
.bubble p { white-space: pre-wrap; }
.bubble > * + * { margin-top: 7px; }
.attachment { gap: 6px; font-size: 13px; }
div.attachment { color: var(--text-2); }
.user { flex-direction: row-reverse; }
.user .body { justify-items: end; }
.user .meta { justify-content: flex-end; }
.user .bubble { background: var(--bubble-bg, var(--accent-soft)); color: var(--user-bubble-text, var(--text)); box-shadow: var(--user-bubble-shadow, none); border-radius: 14px 4px 14px 14px; }
.legacy { min-height: 0; height: min(46vh, 450px); max-width: var(--read-w); margin: 0 auto; }
.legacy header { padding-block: 10px; }
@container (max-width: 700px) {
  aside, .subject, .title select + .total, .readonly span { display: none; }
  .title select { display: block; max-width: calc(100% - 60px); }
  header, .chat-log { padding: 12px; }
  .body { max-width: calc(100% - 46px); }
  .title { margin-bottom: 8px; }
}
@container (max-width: 480px) {
  form { gap: 6px; }
  .lookup .icon-svg, form button span, .calendar span { display: none; }
  .lookup input { padding-left: 8px; }
  form button, .calendar { padding: 0; width: var(--control-h); }
  form button .icon-svg { display: block; }
  article { gap: 7px; }
  .picture { width: 28px; height: 28px; }
  .body { max-width: calc(100% - 36px); }
}
</style>
