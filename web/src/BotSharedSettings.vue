<script setup vapor>
import { ref } from "vue";
const props = defineProps({ employee: Object, api: Function });
const emit = defineEmits(["changed"]);
const name = ref(props.employee.name), instruction = ref(props.employee.instruction || ""), sleeping = ref(!!props.employee.sleeping);
const busy = ref(false), status = ref("");
async function save() {
  busy.value = true;
  try {
    await props.api("/employees/" + props.employee.id + "/control", "POST", {
      action: "settings", name: name.value, instruction: instruction.value,
      ...(sleeping.value !== !!props.employee.sleeping && { sleeping: sleeping.value }),
    });
    emit("changed");
    status.value = "设置已保存";
  } catch (e) { status.value = e.message; }
  finally { busy.value = false; }
}
</script>
<template>
  <form @submit.prevent="save">
    <h2>共享设置</h2>
    <label>名称<input v-model="name" maxlength="80" required /></label>
    <label>工作要求<textarea v-model="instruction" rows="10" maxlength="8000"></textarea></label>
    <label><input v-model="sleeping" type="checkbox" />睡眠模式</label>
    <div><button type="submit" class="primary" :disabled="busy">保存设置</button> <span role="status">{{ status }}</span></div>
  </form>
</template>
<style scoped>
form { max-width: 680px; margin: auto; padding: 20px; display: grid; gap: 16px; }
input:not([type=checkbox]), textarea { display: block; width: 100%; margin-top: 8px; }
input[type=checkbox] { width: auto; }
</style>
