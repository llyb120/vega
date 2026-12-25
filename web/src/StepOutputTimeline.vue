<script setup vapor>
import Icon from "./Icon.vue";
import StepOutput from "./StepOutput.vue";

defineProps({
  entries: Array,
  highlightedKey: String,
  archiveBase: String,
  employeeId: String,
  taskId: String,
  groupId: String,
  csrf: String,
  readonly: Boolean,
  canAnnotate: Boolean,
  noteCount: Function,
});
const emit = defineEmits(["annotate"]);
</script>

<template>
  <section v-if="entries?.length" class="detail-section step-outputs" aria-label="步骤产物">
    <header class="versions-heading">
      <Icon name="file" :size="16" />
      <h3>步骤产物</h3>
      <span>共 {{ entries.length }} 项</span>
    </header>
    <ol class="version-list">
      <li v-for="entry in entries" :key="entry.key" class="version-entry" :class="{historical:entry.revision>0&&entry.latestRevision>entry.revision, current:entry.revision===entry.latestRevision}" :data-output-index="entry.index">
        <StepOutput
          timeline
          :output="entry.output"
          :title="entry.title"
          :number="entry.number"
          :revision="entry.revision"
          :latest-revision="entry.latestRevision"
          :focused="highlightedKey === entry.key"
          :previous="entry.previous"
          :can-diff="entry.canDiff"
          :class="{ targeted: highlightedKey === entry.key }"
          :readonly="readonly"
          :can-annotate="canAnnotate"
          :note-count="noteCount ? noteCount([entry.index]) : 0"
          :archive-base="archiveBase"
          :employee-id="employeeId"
          :task-id="taskId"
          :group-id="groupId"
          :csrf="csrf"
          @annotate="emit('annotate', entry.index, $event)"
        />
      </li>
    </ol>
  </section>
</template>

<style scoped>
.step-outputs { min-width: 0; color: var(--text); }
.versions-heading { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 10px; }
.versions-heading > :deep(svg) { color: var(--accent-text); }
.versions-heading h3 { margin: 0; font-size: 14px; }
.versions-heading > span { margin-left: auto; color: var(--text-2); font-size: 12px; }
.version-list { margin: 0; padding: 0; list-style: none; }
.version-entry { position: relative; margin-left: 4px; padding: 0 0 13px 15px; border-left: 1px solid var(--border-strong); min-width: 0; }
.version-entry:last-child { border-left-color: transparent; padding-bottom: 0; }
.version-entry::before { content: ""; position: absolute; top: 7px; left: -4px; width: 7px; height: 7px; border: 1px solid var(--border-strong); border-radius: 50%; background: var(--surface); }
.version-entry.current::before { border-color: var(--accent); background: var(--accent); }
.version-entry.historical { padding-bottom:9px; }
</style>
