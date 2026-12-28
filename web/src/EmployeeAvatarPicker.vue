<script setup vapor>
import { computed, ref, watch } from "vue";
import Icon from "./Icon.vue";
import EmployeeAvatar from "./EmployeeAvatar.vue";
import PixelAvatar from "./PixelAvatar.vue";
import { getPixelSprite } from "./pixel-avatar.js";
import {
  PIXEL_AVATAR_COLORS,
  PIXEL_AVATAR_GENDERS,
  PIXEL_AVATAR_ROLES,
  PIXEL_AVATAR_SERIES,
  parsePixelAvatar,
  pixelAvatarPreset,
  resolvePixelAvatar,
} from "../../shared/employee-avatars";
import { chatStickerImage, stickerForRole, STICKER_KINDS } from "../../shared/employee-stickers";

const props = defineProps({ api: Function, employeeId: String, avatar: String, name: String });
const emit = defineEmits(["change"]);

// Instant optimistic UI: clicking any role card or color swatch updates visually on the very next frame (<16ms)
// while a non-blocking latest-wins background queue syncs the choice to the server without ever locking buttons.
const optimisticAvatar = ref(null);
const savingPreset = ref(false);
const uploading = ref(false);
const error = ref("");
const fileInput = ref(null);
const genderFilter = ref("all");
const seriesFilter = ref("base");
const stickerExpanded = ref(false);
const seriesIcons = { base: "layers", travel: "globe", lab: "graph", summer: "sun" };
const previewClip = ref("");
const playingAction = ref("");
const hoveredRole = ref("");
const focusedRole = ref("");

let queuedPreset = null;
let presetDrainPromise = null;

const effectiveAvatar = computed(() => (optimisticAvatar.value !== null ? optimisticAvatar.value : props.avatar));
const busy = computed(() => uploading.value);

// Clear optimistic override once props.avatar catches up and no newer preset save is pending.
watch(() => props.avatar, (next) => {
  if (optimisticAvatar.value !== null && !savingPreset.value && queuedPreset === null) {
    optimisticAvatar.value = null;
  }
});

// Reset optimistic override when switching to a different employee.
watch(() => props.employeeId, () => {
  optimisticAvatar.value = null;
  queuedPreset = null;
  error.value = "";
});

const shouldAnimateCard = (roleId) => current.value?.role === roleId || hoveredRole.value === roleId || focusedRole.value === roleId;

// The color row and character grid edit one `pixel:<role>:<color>` preset; start from the current resolved citizen.
const current = computed(() => parsePixelAvatar(effectiveAvatar.value));
const draft = computed(() => resolvePixelAvatar(effectiveAvatar.value, props.employeeId || props.name || ""));
const activeRole = computed(() => PIXEL_AVATAR_ROLES.find((item) => item.id === draft.value.role) || PIXEL_AVATAR_ROLES[0]);
const activeClips = computed(() => getPixelSprite(draft.value.role).animations);
const colorHex = computed(() => PIXEL_AVATAR_COLORS.find((color) => color.id === draft.value.color)?.hex || "#3878fb");
const activeSeries = computed(() => PIXEL_AVATAR_SERIES.find(series => series.id === seriesFilter.value) || PIXEL_AVATAR_SERIES[0]);
const visibleRoles = computed(() => genderFilter.value === "all" ? activeSeries.value.roles : activeSeries.value.roles.filter((role) => role.gender === genderFilter.value));
const stickerPreview = computed(() => stickerExpanded.value && current.value
  ? STICKER_KINDS.map(kind => {
    const picture = chatStickerImage(stickerForRole(activeRole.value.id, kind));
    return { kind, ...picture, label: picture.alt.split(" · ").at(-1) };
  }) : []);

function chooseSeries(id) {
  // Browsing a collection is not a save action and does not change the BOT.
  seriesFilter.value = id;
  genderFilter.value = "all";
}
watch(() => draft.value.role, (role) => {
  previewClip.value = ""; playingAction.value = "";
  const series = PIXEL_AVATAR_SERIES.find(group => group.roles.some(item => item.id === role));
  if (series && series.id !== seriesFilter.value) chooseSeries(series.id);
}, { immediate: true });
watch(() => props.employeeId, () => {
  stickerExpanded.value = false;
  chooseSeries(PIXEL_AVATAR_SERIES.find(group => group.roles.some(role => role.id === draft.value.role))?.id || "base");
});

function defaultHexOf(role) {
  return PIXEL_AVATAR_COLORS.find((color) => color.id === role.defaultColor)?.hex || colorHex.value;
}
function cardHex(role) {
  return draft.value.role === role.id ? colorHex.value : defaultHexOf(role);
}
function genderCount(id) {
  return id === "all" ? activeSeries.value.roles.length : activeSeries.value.roles.filter((role) => role.gender === id).length;
}
function togglePreviewClip(id) {
  previewClip.value = previewClip.value === id ? "" : id;
}

async function drainPresetQueue() {
  savingPreset.value = true;
  try {
    while (queuedPreset !== null) {
      const targetPreset = queuedPreset;
      queuedPreset = null;
      try {
        const result = await props.api(`/employees/${props.employeeId}/avatar`, "POST", { preset: targetPreset });
        emit("change", result);
      } catch (failure) {
        error.value = failure.message;
        if (queuedPreset === null) optimisticAvatar.value = null;
      }
    }
  } finally {
    savingPreset.value = false;
    presetDrainPromise = null;
    if (queuedPreset === null && optimisticAvatar.value !== null && (props.avatar || "") === (optimisticAvatar.value || "")) {
      optimisticAvatar.value = null;
    }
  }
}

function choose(preset) {
  if (uploading.value) return;
  const currentVal = effectiveAvatar.value || "";
  if (currentVal === preset && !savingPreset.value) return;
  error.value = "";
  optimisticAvatar.value = preset;
  queuedPreset = preset;
  if (!presetDrainPromise) {
    presetDrainPromise = drainPresetQueue();
  }
}

const pickRole = (role) => choose(pixelAvatarPreset(role.id, current.value ? draft.value.color : role.defaultColor));
const pickColor = (color) => choose(pixelAvatarPreset(draft.value.role, color));

async function upload(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file || uploading.value) return;
  if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(file.type) || file.size > 5 * 1024 * 1024) {
    error.value = "请使用 5MiB 以内的 PNG、JPEG、WebP 或 GIF 图片";
    return;
  }
  uploading.value = true;
  error.value = "";
  queuedPreset = null;
  try {
    if (presetDrainPromise) await presetDrainPromise;
    const data = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.split(",")[1]);
      reader.onerror = () => reject(Error("读取头像失败"));
      reader.readAsDataURL(file);
    });
    const result = await props.api(`/employees/${props.employeeId}/avatar`, "POST", { mime: file.type, data });
    optimisticAvatar.value = null;
    emit("change", result);
  } catch (failure) {
    error.value = failure.message;
  } finally {
    uploading.value = false;
  }
}
</script>
<template>
  <section class="card avatar-picker" aria-label="热心市民头像" :aria-busy="uploading">
    <div class="avatar-head">
      <span class="avatar-current" aria-hidden="true">
        <EmployeeAvatar v-if="!previewClip" :employee-id="employeeId" :name="name" :avatar="effectiveAvatar" :animate="true" @clip="playingAction = $event.name" />
        <PixelAvatar v-else :role="draft.role" :hex="colorHex" :animate="true" :clip="previewClip" @clip="playingAction = $event.name" />
      </span>
      <div class="avatar-text">
        <div class="avatar-title-row">
          <h3>角色头像</h3>
          <span v-if="current" class="role-badge">{{ activeRole.name }} · {{ activeRole.gender === "female" ? "女" : "男" }}</span>
        </div>
        <p v-if="current" class="hint">动作预览 · {{ playingAction || activeRole.action }}</p>
        <p v-else class="hint">选择下方角色即可使用对应的动作和表情。</p>
        <div v-if="current" class="clip-pills" role="group" aria-label="预览角色动画">
          <button v-for="item in activeClips" :key="item.id" type="button" :class="['clip-pill', { selected: previewClip === item.id }]" :aria-pressed="previewClip === item.id" @click="togglePreviewClip(item.id)">{{ item.name }}</button>
        </div>
      </div>
    </div>

    <div v-if="current" class="sticker-preview">
      <button type="button" class="sticker-toggle" :aria-expanded="stickerExpanded" @click="stickerExpanded = !stickerExpanded">
        <Icon name="chat" :size="14" /><span>{{ activeRole.name }}的表情</span><span class="sticker-count">{{ STICKER_KINDS.length }} 张</span><Icon class="sticker-chevron" name="down" :size="14" />
      </button>
      <div v-if="stickerExpanded" class="sticker-grid" role="group" :aria-label="activeRole.name + '的表情预览'">
        <figure v-for="sticker in stickerPreview" :key="sticker.kind"><img :src="sticker.src" :alt="sticker.alt" loading="lazy" decoding="async" /><figcaption>{{ sticker.label }}</figcaption></figure>
      </div>
    </div>

    <div class="color-row" role="group" aria-label="头像主题色">
      <button v-for="color in PIXEL_AVATAR_COLORS" :key="color.id" type="button" :class="['swatch', { selected: current?.color === color.id }]" :style="{ '--swatch': color.hex }" :aria-pressed="current?.color === color.id" :aria-label="'使用' + color.name" :title="color.name" :disabled="uploading" @click="pickColor(color.id)"></button>
    </div>

    <div class="series-tabs" role="group" aria-label="角色系列">
      <button v-for="series in PIXEL_AVATAR_SERIES" :key="series.id" type="button" class="series-tab" :aria-pressed="seriesFilter === series.id" @click="chooseSeries(series.id)">
        <span class="series-icon" :data-series="series.id"><Icon :name="seriesIcons[series.id]" :size="14" /></span><span class="series-name">{{ series.name }}</span>
      </button>
    </div>

    <div class="gender-tabs" role="group" aria-label="按性别筛选角色">
      <button v-for="tab in PIXEL_AVATAR_GENDERS" :key="tab.id" type="button" :class="['gender-tab', { selected: genderFilter === tab.id }]" :aria-pressed="genderFilter === tab.id" @click="genderFilter = tab.id">{{ tab.name }}<span class="tab-count">{{ genderCount(tab.id) }}</span></button>
    </div>

    <div class="role-grid" role="group" :aria-label="activeSeries.name + '头像'">
      <button
        v-for="role in visibleRoles"
        :key="role.id"
        type="button"
        :class="['role-card', { selected: current?.role === role.id }]"
        :aria-pressed="current?.role === role.id"
        :aria-label="'使用' + role.name + '头像'"
        :title="role.name + '（' + (role.gender === 'female' ? '女' : '男') + ' · ' + role.actions.join(' / ') + '）'"
        :disabled="uploading"
        @pointerenter="hoveredRole = role.id"
        @pointerleave="hoveredRole === role.id && (hoveredRole = '')"
        @focus="focusedRole = role.id"
        @blur="focusedRole === role.id && (focusedRole = '')"
        @click="pickRole(role)"
      >
        <span class="role-sprite" aria-hidden="true"><PixelAvatar :role="role.id" :hex="cardHex(role)" :animate="shouldAnimateCard(role.id)" /></span>
        <span class="role-name">{{ role.name }}</span>
        <span v-if="current?.role === role.id" class="role-check"><Icon name="check" :size="10" /></span>
      </button>
    </div>

    <div class="avatar-actions">
      <button type="button" class="sm" :disabled="uploading" @click="fileInput.click()"><Icon name="image" :size="14" />上传图片</button>
      <button type="button" class="sm ghost" :disabled="uploading || !effectiveAvatar" @click="choose('')">恢复默认头像</button>
    </div>
    <input ref="fileInput" type="file" hidden accept="image/png,image/jpeg,image/webp,image/gif" aria-label="上传热心市民头像" :disabled="uploading" @change="upload" />
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-else class="hint foot">{{ uploading ? '正在上传头像…' : savingPreset ? '正在同步头像…' : '自定义图片会裁为正方形，GIF 取首帧；支持 PNG、JPEG、WebP、GIF，最大 5MiB。' }}</p>
  </section>
</template>
<style scoped>
.avatar-picker{container-type:inline-size}
.avatar-head{display:flex;align-items:flex-start;gap:12px}
.avatar-current{display:grid;place-items:center;flex:none;width:70px;height:70px;overflow:hidden;border:1px solid var(--border);border-radius:14px;background:var(--accent-soft)}
.avatar-text{min-width:0;flex:1}
.avatar-title-row{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;margin-bottom:2px}
.avatar-text h3{font-size:14px}
.role-badge{padding:1px 7px;border-radius:999px;background:var(--surface-2);color:var(--text-2);font-size:11px;font-weight:500}
.clip-pills{display:flex;flex-wrap:wrap;gap:4px;margin-top:6px}
.clip-pill{height:22px;min-height:0;padding:0 7px;border:1px solid var(--border);border-radius:999px;background:var(--surface);color:var(--text-2);font-size:11px;font-weight:400}
.clip-pill:hover:not(:disabled){border-color:var(--accent);color:var(--accent-text)}
.clip-pill.selected{border-color:var(--accent);background:var(--accent-soft);color:var(--accent-text);font-weight:500}
.sticker-preview{margin:10px 0 0;border:1px solid var(--border);border-radius:var(--r-md)}
.sticker-toggle{width:100%;min-height:32px;padding:0 9px;justify-content:flex-start;gap:6px;border:0;border-radius:inherit;color:var(--text-2);background:var(--surface-2);font-size:12px}
.sticker-toggle[aria-expanded=true]{border-radius:var(--r-md) var(--r-md) 0 0}
.sticker-count{margin-left:auto;color:var(--text-2);font-size:11px;font-weight:400}
.sticker-toggle[aria-expanded=true] .sticker-chevron{transform:rotate(180deg)}
.sticker-grid{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:7px 4px;max-height:162px;overflow-y:auto;scrollbar-width:thin;padding:7px}
.sticker-grid figure{display:flex;flex-direction:column;align-items:center;min-width:0;margin:0}
.sticker-grid img{display:block;width:min(100%,56px);height:auto;aspect-ratio:1;object-fit:contain}
.sticker-grid figcaption{color:var(--text-2);line-height:1.4;font-size:11px}
.color-row{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:1px;margin:12px 0}
.swatch{justify-self:center;width:min(100% - 4px,26px);aspect-ratio:1;min-height:0;padding:0;border:0;border-radius:50%;background:var(--swatch);box-shadow:inset 0 0 0 1px var(--swatch-ring, rgb(0 0 0 / .08))}
.swatch:hover:not(:disabled){background:var(--swatch)}
.swatch.selected{box-shadow:0 0 0 2px var(--surface),0 0 0 4px var(--swatch)}
.series-tabs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:3px;padding:3px;border-radius:var(--r-md);background:var(--surface-2)}
.series-tab{justify-content:flex-start;min-width:0;min-height:32px;padding:3px 8px;gap:6px;border:1px solid transparent;border-radius:var(--r-sm);background:transparent;color:var(--text-2);white-space:normal;text-align:left}
.series-tab[aria-pressed=true]{border-color:var(--border);background:var(--surface);color:var(--accent-text);box-shadow:var(--sh-xs)}
.series-name{min-width:0;text-wrap:balance}
.series-icon{display:grid;flex:none;place-items:center;width:21px;height:21px;border-radius:6px;color:var(--accent-text);background:color-mix(in srgb,currentColor 9%,transparent)}
.series-icon[data-series=travel]{color:var(--ok)}
.series-icon[data-series=lab]{color:color-mix(in srgb,var(--accent-text) 65%,var(--danger))}
.series-icon[data-series=summer]{color:var(--warn)}
.gender-tabs{display:flex;flex-wrap:wrap;gap:5px;margin:8px 0}
.gender-tab{display:inline-flex;align-items:center;gap:5px;height:26px;min-height:0;padding:0 9px;border:1px solid transparent;border-radius:999px;background:var(--surface);color:var(--text-2);font-size:12px;font-weight:500}
.gender-tab:hover:not(:disabled){border-color:var(--border-strong);color:var(--text)}
.gender-tab.selected{background:var(--accent-soft);color:var(--accent-text)}
.tab-count{font-size:11px;opacity:.72}
.role-grid{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:8px}
.role-card{position:relative;display:flex;flex-direction:column;align-items:center;gap:4px;height:auto;min-height:0;padding:4px 2px 6px;border:2px solid transparent;border-radius:10px;background:var(--surface-2);color:var(--text);transition:background .12s,border-color .12s}
.role-card:hover:not(:disabled){background:var(--accent-softer)}
.role-card.selected{border-color:var(--accent);background:var(--accent-soft)}
.role-sprite{display:grid;place-items:center;width:min(100%,56px);aspect-ratio:1;border-radius:7px;overflow:hidden}
.role-name{max-width:100%;white-space:normal;overflow-wrap:anywhere;text-wrap:balance;font-size:12px;font-weight:600;line-height:1.25}
.role-check{position:absolute;right:2px;top:2px;display:grid;place-items:center;width:14px;height:14px;border-radius:50%;background:var(--accent-text);color:var(--surface)}
.avatar-actions{display:flex;gap:6px;flex-wrap:wrap;margin:12px 0 0}
.foot{margin-top:10px;font-size:11px}
@container (max-width: 340px){.role-grid{grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
}
@container (max-width: 275px){.sticker-grid{grid-template-columns:repeat(5,minmax(0,1fr))}}
@container (max-width: 325px){.color-row{grid-template-columns:repeat(6,minmax(0,1fr));gap:9px 4px}
.avatar-head{gap:8px}
.avatar-current{width:60px;height:60px}
.series-tab{gap:4px;padding-inline:4px;font-size:12px}
.series-icon{width:17px;height:19px}
}
</style>
