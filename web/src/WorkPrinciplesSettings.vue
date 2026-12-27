<script setup vapor>
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { principleItems, principleIssue, samePrinciples } from "../../shared/work-principles";
import PrincipleEditor from "./PrincipleEditor.vue";
const props = defineProps({ api: Function });
const emit = defineEmits(["error", "notice"]);
const busy = ref(false), loaded = ref(false), saved = ref([]), items = ref([]), conflict = ref(false);
const versions=ref([]), revision=ref(0), publication=ref({current:null,generation:0,canPublish:false});
const pane=ref("mine"), history=ref(null), preview=ref(false), team=ref([]), nextPage=ref(null), pack=ref(null);
const enabled=computed(()=>saved.value.filter(i=>i.enabled));
const dirty = computed(() => !samePrinciples(items.value, saved.value));
async function sync(save = false) {
  if (busy.value || (save && (!loaded.value || !dirty.value || principleIssue(items.value)))) return;
  busy.value = true;
  try {
    const result = save
      ? await props.api("/me/work-principles", "POST", { items: items.value, expectedItems: saved.value, expectedRevision: revision.value })
      : await props.api("/me/work-principles");
    accept(result);
    loaded.value = true;
    conflict.value = false;
    if (save) emit("notice", "公共工作原则已保存");
  } catch (e) {
    conflict.value = e.status === 409 || e.message.includes("重新加载");
    emit("error", e.message);
  } finally { busy.value = false; }
}
function accept(result) {
  saved.value = principleItems(result.workPrinciples, result.items); items.value = saved.value;
  revision.value = result.revision ?? 0; versions.value = result.versions || [];
  publication.value = result.publication || {current:null,generation:0,canPublish:false};
  history.value = null; preview.value = false; conflict.value = false;
}
async function run(action) {
  if (busy.value || dirty.value) return; busy.value=true;
  try { await action(); }
  catch(e) {
    conflict.value=e.status===409;
    if (conflict.value) { history.value=null;preview.value=false; }
    if (e.status===404 && pane.value==="team") {
      // A snapshot can be withdrawn between preview and import. Never leave its preview looking live.
      pack.value=null;
      try { const fresh=await props.api("/me/work-principles/team"); team.value=fresh.releases;nextPage.value=fresh.next; }
      catch { team.value=[];nextPage.value=null; }
    }
    emit("error",e.message);
  }
  finally { busy.value=false; }
}
async function loadHistory(id,more=false) {
  await run(async()=>{
    const old=history.value, h=await props.api("/me/work-principles/history/"+encodeURIComponent(id)+(more?"?before="+old.before:""));
    if(h.revision!==revision.value) { conflict.value=true; throw Object.assign(new Error("规则已更新，请重新加载"),{status:409}); }
    history.value={...h,id,versions:more?[...old.versions,...h.versions]:h.versions};preview.value=false;
  });
}
async function selectVersion(id,number) {
  await run(async()=>{accept(await props.api("/me/work-principles/select","POST",{ id,number,expectedRevision:revision.value }));
    emit("notice","已切换至 v"+number+"，其他原则未变");});
}
async function publicationAction(action) {
  await run(async()=>{ const r=await props.api("/me/work-principles/"+action,"POST",{expectedRevision:revision.value,expectedRelease:publication.value.current?.id??null,expectedPublicationGeneration:publication.value.generation});
    publication.value={...publication.value,current:r.current,generation:r.generation};preview.value=false;
    emit("notice",action==="publish"?"已向本实例团队发布当前版本":"已撤下，已导入的副本不受影响"); });
}
async function loadTeam(more=false) {
  await run(async()=>{const r=await props.api("/me/work-principles/team"+(more?"?offset="+nextPage.value:""));
    team.value=more?[...team.value,...r.releases]:r.releases;nextPage.value=r.next;pack.value=null;pane.value="team";});
}
async function viewPack(id) {
  await run(async()=>{pack.value=await props.api("/me/work-principles/team/"+encodeURIComponent(id));});
}
async function importPack() {
  await run(async()=>{const r=await props.api("/me/work-principles/import","POST",{releaseId:pack.value.id,expectedRevision:revision.value});
    accept(r);pack.value=null;pane.value="mine";emit("notice",r.imported?"已添加 "+r.imported+" 条独立原则，已有内容未被覆盖":"该版本已导入，无需重复添加");});
}
function beforeUnload(event) {
  if (dirty.value) { event.preventDefault(); event.returnValue = ""; }
}
onMounted(() => { void sync(); window.addEventListener("beforeunload", beforeUnload); });
onBeforeUnmount(() => window.removeEventListener("beforeunload", beforeUnload));
</script>
<template>
  <section class="card">
    <div class="card-head">
      <h3>公共工作原则</h3>
      <p class="hint">仅对你名下的热心市民生效。私有原则会接在后面，后续对话和任务均使用保存后的内容。</p>
    </div>
    <template v-if="loaded">
      <nav class="wp-nav" aria-label="工作原则视图">
        <button type="button" :class="{primary:pane==='mine'}" :disabled="busy" @click="pane='mine'">我的原则</button>
        <button type="button" :class="{primary:pane==='team'}" :disabled="busy || dirty" @click="loadTeam()">团队发布</button>
      </nav>
      <template v-if="pane==='mine'">
      <PrincipleEditor v-model="items" :disabled="busy" :versions="versions" :history-disabled="dirty" @history="loadHistory" />
      <section v-if="history && !dirty" class="wp-box" aria-label="版本历史">
        <header><h4>{{ saved.find(x=>x.id===history.id)?.title }} · 版本历史</h4><button class="link sm" @click="history=null">收起</button></header>
        <article v-for="v in history.versions" :key="v.number">
          <header><strong>v{{ v.number }} · {{ v.title }}</strong><span v-if="history.active===v.number" class="hint">正在使用</span>
            <button v-else class="sm" :disabled="busy" @click="selectVersion(history.id,v.number)">使用 v{{ v.number }}</button></header>
          <p>{{ v.content }}</p>
        </article>
        <button v-if="history.before" class="sm" :disabled="busy" @click="loadHistory(history.id,true)">更早版本</button>
      </section>
      <div class="actions end save-bar" :class="{ sticky: dirty }">
        <span v-if="dirty" class="hint" role="status">未保存</span>
        <button v-if="conflict" type="button" class="ghost" :disabled="busy" @click="sync()">{{ dirty ? "放弃草稿并重新加载" : "重新加载发布状态" }}</button>
        <button v-else-if="dirty" type="button" class="ghost" :disabled="busy" @click="items = saved">还原</button>
        <button type="button" class="primary" :disabled="busy || !dirty || !!principleIssue(items)" @click="sync(true)">{{ busy ? '保存中…' : '保存修改' }}</button>
      </div>
      <section v-if="publication.canPublish || publication.current" class="wp-box">
        <header><strong>我的团队发布</strong><span class="hint">{{ publication.current ? '当前已发布 '+publication.current.count+' 条' : '尚未发布' }}</span></header>
        <p class="hint">保存修改不会自动更新团队发布。团队成员导入后拥有独立副本。</p>
        <button v-if="publication.canPublish" :disabled="busy || dirty || conflict || !enabled.length" @click="preview=!preview;history=null">{{ preview ? '取消预览' : '预览并发布' }}</button>
        <button v-if="publication.current" :disabled="busy || dirty || conflict" @click="publicationAction('withdraw')">撤下发布</button>
        <div v-if="preview && !dirty" class="wp-confirm">
          <strong>将向本 Vega 实例所有已登录成员公开以下 {{ enabled.length }} 条</strong>
          <p class="hint">仅分享所列的标题和正文，不含历史版本、停用项或 Bot 私有原则。格式检查不能识别所有敏感信息，请在发布前核对。</p>
          <article v-for="r in enabled" :key="r.id"><strong>{{ r.title }}</strong><p>{{ r.content }}</p></article>
          <button class="primary" :disabled="busy" @click="publicationAction('publish')">确认发布当前版本</button>
        </div>
      </section>
      </template>
      <section v-else class="wp-box">
        <h4>团队发布</h4><p class="hint">本实例成员主动发布的原则。导入只添加当前发布的版本，不会覆盖你已有的原则。</p>
        <button v-if="conflict" class="sm" :disabled="busy" @click="sync();pane='mine'">重新加载我的原则</button>
        <p v-if="!team.length" class="hint">还没有团队发布。</p>
        <article v-for="r in team" :key="r.id"><header><strong>{{ r.publisher }}{{ r.mine?'（我）':'' }}</strong><button class="sm" :disabled="busy" @click="viewPack(r.id)">查看 {{r.count}} 条</button></header></article>
        <button v-if="nextPage!==null" :disabled="busy" @click="loadTeam(true)">更多发布</button>
        <div v-if="pack" class="wp-confirm"><header><strong>{{pack.publisher}} 当前发布的原则</strong><button class="link sm" @click="pack=null">收起</button></header>
          <article v-for="(r,i) in pack.rules" :key="i"><strong>{{r.title}}</strong><p>{{r.content}}</p></article>
          <button v-if="!pack.mine" class="primary" :disabled="busy" @click="importPack">一键导入为我的原则</button>
        </div>
      </section>
    </template>
    <button v-else type="button" class="sm" :disabled="busy" @click="sync()">{{ busy ? '加载中…' : '重新加载' }}</button>
  </section>
</template>
<style scoped>
.save-bar.sticky { position: sticky; bottom: 0; z-index: 1; background: var(--surface); padding-block: 10px; margin-bottom: -10px; }
.save-bar { margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--border); flex-wrap: wrap; }
.save-bar span { margin-right: auto; color: var(--warn); }
.wp-nav,.wp-box header {display:flex;align-items:center;gap:8px;flex-wrap:wrap}.wp-nav {margin-block:12px}.wp-box {margin-top:16px;padding:14px;border:1px solid var(--border);border-radius:10px;min-width:0}.wp-box article,.wp-confirm {margin-block:10px;padding-top:10px;border-top:1px solid var(--border)}.wp-box header>strong,.wp-box header>h4 {flex:1;min-width:0;overflow-wrap:anywhere}.wp-box p {white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.6}.wp-box button {margin:3px}.wp-box h4 {margin:0}
</style>
