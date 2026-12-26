<script setup vapor>
defineProps({ value: Number });
</script>

<template>
  <span :title="String(value)">
    <template v-if="value > 99">
      <span class="exact">{{ value }}</span><span class="short" aria-hidden="true">99+</span>
    </template>
    <template v-else>{{ value }}</template>
  </span>
</template>

<style scoped>
.short { display: none; }
@media (max-width: 767px), (max-width: 1023px) and (max-height: 500px) {
  /* Keep the full number available to assistive technology. */
  .exact { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .short { display: inline; }
}
</style>
