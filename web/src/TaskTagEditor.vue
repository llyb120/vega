<script setup vapor>
import { ref } from "vue";
const props = defineProps({ api: Function, employeeId: String, tasks: Array, selected: Object });
const emit = defineEmits(["changed"]);
const edit = ref(false), value = ref(""), bulk = ref(false), busy = ref(false), error = ref("");
function start() {
  edit.value = true;
  error.value = "";
  value.value = props.selected?.tag || "";
  bulk.value = !props.selected;
}
async function save() {
  const ids = (bulk.value ? props.tasks : [props.selected]).filter(Boolean).map(t => t.id);
  if (!ids.length) return;
  busy.value = true;
  try {
    await props.api("/employees/" + props.employeeId + "/tags", "POST", { ids, tag: value.value });
    edit.value = false;
    emit("changed");
  } catch (e) { error.value = e.message; }
  finally { busy.value = false; }
}
</script>
<template>
  <button v-if="!edit" type="button" class="sm ghost" @click="start">改标签</button>
  <form v-else @submit.prevent="save">
    <select v-model="bulk" aria-label="标签修改范围">
      <option v-if="selected" :value="false">当前任务</option>
      <option :value="true">筛选结果（{{ tasks.length }}）</option>
    </select>
    <input v-model="value" maxlength="40" placeholder="留空清除" aria-label="新标签" />
    <button type="submit" class="sm primary" :disabled="busy">保存</button>
    <button type="button" class="sm" @click="edit = false">取消</button>
    <span v-if="error" role="alert">{{ error }}</span>
  </form>
</template>
<style scoped>
form { display: flex; gap: 5px; flex-wrap: wrap; flex-basis: 100%; }
select, input { flex: 1; min-width: 86px; }
</style>
