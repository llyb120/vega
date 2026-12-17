<script setup vapor>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import PageHeader from "./PageHeader.vue";
import ContainerDirectory from "./ContainerDirectory.vue";
import Icon from "./Icon.vue";
import MessageText from "./MessageText.vue";
import {
  MAX_CLIENT_UPLOAD_BYTES,
  collectDroppedFiles,
  downloadUrl,
  formatBytes,
  formatFileTime,
  isAudioPreview,
  isImagePreview,
  isMarkdownFile,
  isPdfPreview,
  isVideoPreview,
  itemVisual,
  readFileBase64,
  sortEntries,
} from "./workspace-files.js";

const props = defineProps({
  api: Function,
  csrf: String,
  canExecute: Boolean,
  containerAdmin: Boolean,
  userId: String,
});
const emit = defineEmits(["error", "notice"]);

const VIEW_MODE_KEY = "vega:workspace-view-mode";
const LIST_ROW_HEIGHT = 52;
const LIST_SEARCH_ROW_HEIGHT = 60;
const LIST_HEAD_OFFSET = 50;
const LIST_OVERSCAN = 6;
const GRID_CARD_HEIGHT = 180;
const GRID_TOP_OFFSET = 12;
const GRID_OVERSCAN_ROWS = 3;
const MAX_GRID_THUMB_BYTES = 10 * 1024 * 1024;
const UPLOAD_BATCH_MAX_FILES = 10;
const UPLOAD_BATCH_MAX_BYTES = 32 * 1024 * 1024;
const CATEGORIES = [
  { id: "all", label: "全部类型", icon: "layers" },
  { id: "document", label: "文档", icon: "file-text" },
  { id: "image", label: "图片", icon: "image" },
  { id: "code", label: "代码", icon: "code" },
  { id: "archive", label: "压缩包", icon: "archive" },
  { id: "media", label: "音视频", icon: "video" },
];

function savedViewMode() {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === "grid" ? "grid" : "list";
  } catch {
    return "list";
  }
}

const containerOpen = ref(false);
const activeSection = ref("files"); // "files" | "previews"
const previews = ref([]);
const previewGroups = ref([]);
const selectedPreviewVersions = ref({});
const previewsTotalBytes = ref(0);
const previewsLoading = ref(false);
const previewsError = ref("");
const previewFilter = ref("");

const currentPath = ref("");
const breadcrumbs = ref([]);
const items = shallowRef([]);
const shortcuts = ref([]);
const stats = ref({ totalItems: 0, hiddenCount: 0, dirCount: 0, fileCount: 0, totalSize: 0 });
const isolated = ref(false);
const readonly = ref(false);
const rootLabel = ref("工作区");
const truncated = ref(false);

const loading = ref(false);
const loadError = ref("");
const viewMode = ref(savedViewMode());
const sortBy = ref("name");
const sortDir = ref("asc");
const showHidden = ref(false);
const activeCategory = ref("all");

const searchText = ref("");
const searchActive = ref(false);
const searchQuery = ref("");
const searchResults = shallowRef([]);
const searchTruncated = ref(false);
const searching = ref(false);

const selected = shallowRef([]);
const dragging = ref(false);
let dragDepth = 0;

// Virtual scroll state for list & grid modes
const bodyEl = ref(null);
const scrollTop = ref(0);
const viewportHeight = ref(640);
const gridCols = ref(4);
const gridGap = ref(12);
let bodyResizeObserver = null;
let scrollRaf = 0;
const visualCache = new WeakMap();

const fileInput = ref(null);
const folderInput = ref(null);
const uploadTasks = ref([]);
const uploading = ref(false);
const uploadPanelOpen = ref(false);
const zipBusy = ref(false);

// Preview / Editor drawer state
const previewItem = ref(null);
const previewLoading = ref(false);
const previewError = ref("");
const previewData = ref(null);
const previewTab = ref("preview"); // "preview" | "edit"
const editorText = ref("");
const editorDirty = ref(false);
const editorSaving = ref(false);

// Modals
const modal = ref(null); // { type: 'mkdir' | 'newfile' | 'rename' | 'move' | 'delete', ... }
const modalInput = ref("");
const modalContent = ref("");
const modalBusy = ref(false);
const modalError = ref("");

// Folder picker state for move/copy modal
const pickerPath = ref("");
const pickerBreadcrumbs = ref([]);
const pickerFolders = ref([]);
const pickerLoading = ref(false);

let requestSeq = 0;
let searchSeq = 0;
let dirController, searchController, previewController;
let searchTimer;
let disposed = false;

const canWrite = computed(() => props.canExecute && !readonly.value);

const selectedSet = computed(() => new Set(selected.value));

const rawList = computed(() => (searchActive.value ? searchResults.value : items.value));

function matchesCategory(item, category) {
  if (category === "all") return true;
  if (item.kind === "dir") return false;
  if (category === "media") return item.category === "video" || item.category === "audio";
  return item.category === category;
}

const visibleItems = computed(() => {
  const filtered = rawList.value.filter((item) => matchesCategory(item, activeCategory.value));
  return sortEntries(filtered, sortBy.value, sortDir.value);
});

function cachedVisual(item) {
  if (!item || typeof item !== "object") return itemVisual(item);
  let cached = visualCache.get(item);
  if (!cached) {
    cached = itemVisual(item);
    visualCache.set(item, cached);
  }
  return cached;
}

function canShowGridThumb(item) {
  return isImagePreview(item) && (Number(item?.size) || 0) <= MAX_GRID_THUMB_BYTES;
}

const listRowHeight = computed(() => (searchActive.value ? LIST_SEARCH_ROW_HEIGHT : LIST_ROW_HEIGHT));

const listStartIdx = computed(() => {
  if (viewMode.value !== "list") return 0;
  const total = visibleItems.value.length;
  if (!total) return 0;
  const rowH = listRowHeight.value;
  const vh = viewportHeight.value || 640;
  const maxRel = Math.max(0, total * rowH - vh);
  const rel = Math.min(Math.max(0, scrollTop.value - LIST_HEAD_OFFSET), maxRel);
  return Math.max(0, Math.min(total, Math.floor(rel / rowH) - LIST_OVERSCAN));
});

const listEndIdx = computed(() => {
  if (viewMode.value !== "list") return 0;
  const total = visibleItems.value.length;
  if (!total) return 0;
  const rowH = listRowHeight.value;
  const vh = viewportHeight.value || 640;
  const maxRel = Math.max(0, total * rowH - vh);
  const rel = Math.min(Math.max(0, scrollTop.value - LIST_HEAD_OFFSET), maxRel);
  return Math.max(listStartIdx.value, Math.min(total, Math.ceil((rel + vh) / rowH) + LIST_OVERSCAN));
});

const renderedListItems = computed(() => {
  if (viewMode.value !== "list") return [];
  return visibleItems.value.slice(listStartIdx.value, listEndIdx.value);
});

const listTopPad = computed(() => listStartIdx.value * listRowHeight.value);
const listBottomPad = computed(() => Math.max(0, (visibleItems.value.length - listEndIdx.value) * listRowHeight.value));

const gridRowPitch = computed(() => GRID_CARD_HEIGHT + gridGap.value);
const gridTotalRows = computed(() => Math.ceil(visibleItems.value.length / Math.max(1, gridCols.value)));

const gridStartRow = computed(() => {
  if (viewMode.value !== "grid") return 0;
  const totalRows = gridTotalRows.value;
  if (!totalRows) return 0;
  const pitch = gridRowPitch.value;
  const vh = viewportHeight.value || 640;
  const maxRel = Math.max(0, totalRows * pitch - vh);
  const rel = Math.min(Math.max(0, scrollTop.value - GRID_TOP_OFFSET), maxRel);
  return Math.max(0, Math.min(totalRows, Math.floor(rel / pitch) - GRID_OVERSCAN_ROWS));
});

const gridEndRow = computed(() => {
  if (viewMode.value !== "grid") return 0;
  const totalRows = gridTotalRows.value;
  if (!totalRows) return 0;
  const pitch = gridRowPitch.value;
  const vh = viewportHeight.value || 640;
  const maxRel = Math.max(0, totalRows * pitch - vh);
  const rel = Math.min(Math.max(0, scrollTop.value - GRID_TOP_OFFSET), maxRel);
  return Math.max(gridStartRow.value, Math.min(totalRows, Math.ceil((rel + vh) / pitch) + GRID_OVERSCAN_ROWS));
});

const renderedGridItems = computed(() => {
  if (viewMode.value !== "grid") return [];
  const cols = Math.max(1, gridCols.value);
  const start = gridStartRow.value * cols;
  const end = Math.min(visibleItems.value.length, gridEndRow.value * cols);
  return visibleItems.value.slice(start, end);
});

const gridTopPad = computed(() => gridStartRow.value * gridRowPitch.value);
const gridBottomPad = computed(() => Math.max(0, (gridTotalRows.value - gridEndRow.value) * gridRowPitch.value));

const categoryCounts = computed(() => {
  const counts = { all: rawList.value.length, document: 0, image: 0, code: 0, archive: 0, media: 0 };
  for (const item of rawList.value) {
    if (item.kind === "dir") continue;
    if (item.category === "document") counts.document++;
    else if (item.category === "image") counts.image++;
    else if (item.category === "code") counts.code++;
    else if (item.category === "archive") counts.archive++;
    else if (item.category === "video" || item.category === "audio") counts.media++;
  }
  return counts;
});

const allSelected = computed(() => visibleItems.value.length > 0 && visibleItems.value.every((item) => selectedSet.value.has(item.path)));

const selectedItems = computed(() => {
  const byPath = new Map(rawList.value.map((item) => [item.path, item]));
  return selected.value.map((p) => byPath.get(p)).filter(Boolean);
});

const filteredPreviewGroups = computed(() => {
  const q = previewFilter.value.trim().toLowerCase();
  if (!q) return previewGroups.value;
  return previewGroups.value.filter((group) =>
    group.versions.some((p) =>
      [p.title, p.employeeName, p.taskTitle, p.entry, p.id].some((v) => String(v || "").toLowerCase().includes(q)),
    ),
  );
});

function activePreviewOf(group) {
  const chosenId = selectedPreviewVersions.value[group.key];
  return group.versions.find((v) => v.id === chosenId) || group.versions[0];
}

const filteredPreviewCards = computed(() =>
  filteredPreviewGroups.value.map((group) => ({
    group,
    item: activePreviewOf(group),
  })),
);

function selectPreviewVersion(groupKey, previewId) {
  selectedPreviewVersions.value = { ...selectedPreviewVersions.value, [groupKey]: previewId };
}

const headerSubtitle = computed(() => {
  if (activeSection.value === "previews") {
    return previewGroups.value.length
      ? `我的网页预览 · ${previewGroups.value.length} 个项目（共 ${previews.value.length} 个版本，${formatBytes(previewsTotalBytes.value)}）`
      : "我的网页预览 · 集中管理热心市民发布的静态网页快照";
  }
  const scope = isolated.value ? "私有隔离工作区" : `工作区 · ${rootLabel.value}`;
  if (searchActive.value) return `${scope} · 搜索「${searchQuery.value}」找到 ${searchResults.value.length} 项`;
  const parts = [];
  if (stats.value.dirCount) parts.push(`${stats.value.dirCount} 个文件夹`);
  if (stats.value.fileCount) parts.push(`${stats.value.fileCount} 个文件`);
  const summary = parts.length ? `${parts.join("，")} · ${formatBytes(stats.value.totalSize)}` : "空目录";
  return `${scope} · ${summary}`;
});

const currentDirDisplay = computed(() => (currentPath.value ? `/${currentPath.value}` : "/"));

const uploadSummary = computed(() => {
  const total = uploadTasks.value.length;
  const done = uploadTasks.value.filter((t) => t.status === "done").length;
  const failed = uploadTasks.value.filter((t) => t.status === "error").length;
  const percent = total ? Math.round(((done + failed) / total) * 100) : 0;
  return { total, done, failed, percent };
});

const dockUploadTasks = computed(() => {
  const list = uploadTasks.value;
  if (list.length <= 12) return list;
  const priority = list.filter((t) => t.status === "uploading" || t.status === "error");
  const rest = list.filter((t) => t.status !== "uploading" && t.status !== "error");
  return [...priority, ...rest].slice(0, 12);
});

function measureBody(el = bodyEl.value) {
  if (!el) return;
  const h = el.clientHeight;
  if (h > 0 && h !== viewportHeight.value) viewportHeight.value = h;
  const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
  const padX = style ? (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0) : 32;
  const innerW = Math.max(140, el.clientWidth - padX);
  const compact = (typeof window !== "undefined" ? window.innerWidth : innerW) <= 640;
  const minCardW = compact ? 140 : 168;
  const gap = compact ? 8 : 12;
  const cols = Math.max(1, Math.floor((innerW + gap) / (minCardW + gap)));
  if (gap !== gridGap.value) gridGap.value = gap;
  if (cols !== gridCols.value) gridCols.value = cols;
}

function onBodyScroll() {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    const el = bodyEl.value;
    if (el) scrollTop.value = el.scrollTop;
  });
}

function resetScrollTop() {
  if (scrollRaf) {
    cancelAnimationFrame(scrollRaf);
    scrollRaf = 0;
  }
  scrollTop.value = 0;
  if (bodyEl.value) bodyEl.value.scrollTop = 0;
}

function detachBodyObservers(el) {
  if (el) el.removeEventListener("scroll", onBodyScroll);
  if (bodyResizeObserver) {
    bodyResizeObserver.disconnect();
    bodyResizeObserver = null;
  }
}

function setViewMode(mode) {
  if (mode !== "list" && mode !== "grid") return;
  if (viewMode.value === mode) return;
  const anchorIdx = viewMode.value === "list"
    ? Math.floor(Math.max(0, scrollTop.value - LIST_HEAD_OFFSET) / listRowHeight.value)
    : Math.floor(Math.max(0, scrollTop.value - GRID_TOP_OFFSET) / gridRowPitch.value) * Math.max(1, gridCols.value);
  viewMode.value = mode;
  try { localStorage.setItem(VIEW_MODE_KEY, mode); } catch {}
  void nextTick(() => {
    const el = bodyEl.value;
    if (!el) return;
    measureBody(el);
    if (anchorIdx <= 0) {
      resetScrollTop();
      return;
    }
    const target = mode === "list"
      ? anchorIdx * listRowHeight.value + LIST_HEAD_OFFSET
      : Math.floor(anchorIdx / Math.max(1, gridCols.value)) * gridRowPitch.value + GRID_TOP_OFFSET;
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const clamped = Math.max(0, Math.min(target, maxTop));
    el.scrollTop = clamped;
    scrollTop.value = clamped;
  });
}

function toggleSort(field) {
  if (sortBy.value === field) sortDir.value = sortDir.value === "asc" ? "desc" : "asc";
  else {
    sortBy.value = field;
    sortDir.value = field === "mtime" || field === "size" ? "desc" : "asc";
  }
}

async function loadDir(path = currentPath.value, opts = {}) {
  const seq = ++requestSeq;
  dirController?.abort();
  dirController = new AbortController();
  const dirChanged = path !== currentPath.value;
  loading.value = true;
  loadError.value = "";
  if (!opts.keepSearch) {
    clearTimeout(searchTimer);
    searchSeq++;
    searchController?.abort();
    searching.value = false;
    searchActive.value = false;
    searchQuery.value = "";
    searchText.value = "";
    searchResults.value = [];
  }
  try {
    const query = new URLSearchParams();
    if (path) query.set("path", path);
    if (showHidden.value) query.set("showHidden", "1");
    const result = await props.api(`/me/workspace/list?${query.toString()}`, "GET", undefined, { signal: dirController.signal });
    if (disposed || seq !== requestSeq) return;
    currentPath.value = result.path || "";
    breadcrumbs.value = result.breadcrumbs || [];
    items.value = Array.isArray(result.items) ? result.items.slice() : [];
    shortcuts.value = result.shortcuts || [];
    stats.value = result.stats || { totalItems: 0, hiddenCount: 0, dirCount: 0, fileCount: 0, totalSize: 0 };
    isolated.value = Boolean(result.isolated);
    readonly.value = Boolean(result.readonly);
    rootLabel.value = result.rootLabel || "工作区";
    truncated.value = Boolean(result.truncated);
    selected.value = [];
    if (dirChanged || opts.resetScroll) resetScrollTop();
  } catch (e) {
    if (disposed || seq !== requestSeq) return;
    loadError.value = e.message || "加载工作区失败";
  } finally {
    if (!disposed && seq === requestSeq) loading.value = false;
  }
}

async function runSearch(value = searchText.value) {
  const q = String(value || "").trim();
  if (!q) {
    clearSearch();
    return;
  }
  const seq = ++searchSeq;
  searchController?.abort();
  searchController = new AbortController();
  searching.value = true;
  searchActive.value = true;
  searchQuery.value = q;
  loadError.value = "";
  try {
    const params = new URLSearchParams({ q });
    if (currentPath.value) params.set("path", currentPath.value);
    if (showHidden.value) params.set("showHidden", "1");
    const result = await props.api(`/me/workspace/search?${params.toString()}`, "GET", undefined, { signal: searchController.signal });
    if (disposed || seq !== searchSeq) return;
    searchResults.value = Array.isArray(result.items) ? result.items.slice() : [];
    searchTruncated.value = Boolean(result.truncated);
    selected.value = [];
    resetScrollTop();
  } catch (e) {
    if (!disposed && seq === searchSeq) loadError.value = e.message || "搜索失败";
  } finally {
    if (!disposed && seq === searchSeq) searching.value = false;
  }
}

function onSearchInput() {
  searchController?.abort();
  clearTimeout(searchTimer);
  searchSeq++;
  const q = searchText.value.trim();
  if (!q) {
    clearSearch();
    return;
  }
  searchTimer = setTimeout(() => void runSearch(q), 320);
}

function clearSearch() {
  searchController?.abort();
  clearTimeout(searchTimer);
  searchSeq++;
  searchText.value = "";
  searchActive.value = false;
  searchQuery.value = "";
  searchResults.value = [];
  searchTruncated.value = false;
  searching.value = false;
  selected.value = [];
  resetScrollTop();
}

function navigateTo(path) {
  activeSection.value = "files";
  activeCategory.value = "all";
  resetScrollTop();
  void loadDir(path, { resetScroll: true });
}

function selectCategory(categoryId) {
  activeSection.value = "files";
  activeCategory.value = categoryId;
}

async function loadPreviews() {
  previewsLoading.value = true;
  previewsError.value = "";
  try {
    const res = await props.api("/me/workspace/previews");
    if (disposed) return;
    previews.value = res.previews || [];
    previewGroups.value = res.groups || [];
    previewsTotalBytes.value = Number(res.totalBytes) || 0;
  } catch (e) {
    if (!disposed) previewsError.value = e.message || "加载网页预览失败";
  } finally {
    if (!disposed) previewsLoading.value = false;
  }
}

function openPreviewsSection() {
  activeSection.value = "previews";
  selected.value = [];
  void loadPreviews();
}

function openDeletePreviewModal(item) {
  if (!canWrite.value || !item) return;
  modal.value = { type: "delete-preview", item };
  modalError.value = "";
}

function goUp() {
  if (!currentPath.value) return;
  const idx = currentPath.value.lastIndexOf("/");
  navigateTo(idx >= 0 ? currentPath.value.slice(0, idx) : "");
}

function toggleHidden() {
  showHidden.value = !showHidden.value;
  if (searchActive.value) void runSearch(searchQuery.value);
  else void loadDir(currentPath.value);
}

function toggleSelect(path, event) {
  if (event) event.stopPropagation();
  const next = new Set(selected.value);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  selected.value = [...next];
}

function toggleSelectAll() {
  if (allSelected.value) selected.value = [];
  else selected.value = visibleItems.value.map((item) => item.path);
}

async function copyPath(relPath) {
  const value = relPath ? `/${relPath}` : "/";
  try {
    await navigator.clipboard.writeText(value);
    emit("notice", `已复制路径：${value}`);
  } catch {
    emit("error", "复制路径失败");
  }
}

function openItem(item) {
  if (!item) return;
  if (item.kind === "dir") {
    navigateTo(item.path);
    return;
  }
  void openPreview(item);
}

async function openPreview(item, initialTab = "preview") {
  previewController?.abort();
  previewItem.value = item;
  previewError.value = "";
  previewData.value = null;
  editorText.value = "";
  editorDirty.value = false;
  previewTab.value = initialTab;

  if (isImagePreview(item) || isPdfPreview(item) || isVideoPreview(item) || isAudioPreview(item)) {
    previewLoading.value = false;
    return;
  }
  previewLoading.value = true;
  const controller = previewController = new AbortController();
  try {
    const res = await props.api(`/me/workspace/content?path=${encodeURIComponent(item.path)}`, "GET", undefined, { signal: controller.signal });
    if (controller.signal.aborted || disposed || previewItem.value?.path !== item.path) return;
    previewData.value = res;
    editorText.value = res.content || "";
    editorDirty.value = false;
    if (initialTab === "edit" && res.editable && !res.binary && !res.tooLarge) previewTab.value = "edit";
    else previewTab.value = "preview";
  } catch (e) {
    if (!controller.signal.aborted && !disposed && previewItem.value?.path === item.path) {
      previewError.value = e.message || "无法读取文件内容";
    }
  } finally {
    if (!controller.signal.aborted && !disposed && previewItem.value?.path === item.path) previewLoading.value = false;
  }
}

function closePreview() {
  if (editorDirty.value && !window.confirm("当前文件有未保存的修改，确定关闭预览吗？")) return;
  previewController?.abort();
  previewItem.value = null;
  previewData.value = null;
  previewError.value = "";
  editorText.value = "";
  editorDirty.value = false;
}

async function saveEditor() {
  if (!previewItem.value || !canWrite.value || editorSaving.value) return;
  editorSaving.value = true;
  try {
    const updated = await props.api("/me/workspace/content", "POST", {
      path: previewItem.value.path,
      content: editorText.value,
    });
    if (disposed) return;
    editorDirty.value = false;
    if (previewData.value) {
      previewData.value = { ...previewData.value, content: editorText.value, size: updated.size, mtimeMs: updated.mtimeMs };
    }
    previewItem.value = { ...previewItem.value, size: updated.size, mtimeMs: updated.mtimeMs };
    emit("notice", `已保存「${previewItem.value.name}」`);
    void refreshCurrent();
  } catch (e) {
    emit("error", e.message || "保存失败");
  } finally {
    editorSaving.value = false;
  }
}

async function copyPreviewText() {
  try {
    await navigator.clipboard.writeText(editorText.value);
    emit("notice", "已复制文件内容");
  } catch {
    emit("error", "复制失败");
  }
}

function triggerSingleDownload(item) {
  if (!item) return;
  if (item.kind === "dir") {
    void downloadZip([item.path]);
    return;
  }
  const a = document.createElement("a");
  a.href = downloadUrl(item.path, false);
  a.download = item.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

async function downloadZip(paths) {
  if (!paths?.length || zipBusy.value) return;
  zipBusy.value = true;
  try {
    const response = await fetch("/api/me/workspace/zip", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(props.csrf ? { "X-CSRF-Token": props.csrf } : {}),
      },
      body: JSON.stringify({ paths }),
    });
    if (!response.ok) {
      let msg = response.statusText || "打包下载失败";
      try {
        const err = await response.json();
        msg = err?.data?.error || err?.statusMessage || err?.message || msg;
      } catch {}
      throw Error(msg);
    }
    const blob = await response.blob();
    const disp = response.headers.get("content-disposition") || "";
    const star = /filename\*=UTF-8''([^;]+)/i.exec(disp);
    const plain = /filename="([^"]+)"/i.exec(disp);
    let filename = "workspace-files.zip";
    if (star?.[1]) {
      try { filename = decodeURIComponent(star[1]); } catch {}
    } else if (plain?.[1]) {
      filename = plain[1];
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch (e) {
    emit("error", e.message || "打包下载失败");
  } finally {
    zipBusy.value = false;
  }
}

function downloadSelected() {
  if (!selectedItems.value.length) return;
  if (selectedItems.value.length === 1 && selectedItems.value[0].kind === "file") {
    triggerSingleDownload(selectedItems.value[0]);
    return;
  }
  void downloadZip(selected.value);
}

// Upload handling (files, folder picker, drag-and-drop) with batched POST /me/workspace/upload
function buildUploadPayloadItem(task, data) {
  return task.relPath.includes("/")
    ? { name: task.file.name, relPath: task.relPath, data }
    : { name: task.file.name, data };
}

async function enqueueUploads(entries) {
  if (!canWrite.value || !entries?.length) return;
  uploadPanelOpen.value = true;
  const targetDir = currentPath.value;
  const tasks = entries.map((entry, idx) => ({
    id: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
    name: entry.relPath || entry.file.name,
    size: entry.file.size,
    status: "pending", // pending | uploading | done | error
    error: "",
    file: entry.file,
    relPath: entry.relPath || entry.file.name,
    targetDir,
  }));
  const prev = uploadTasks.value;
  const activePrev = prev.filter((t) => t.status === "pending" || t.status === "uploading");
  const keepDone = Math.max(0, 80 - tasks.length - activePrev.length);
  const donePrev = prev.filter((t) => t.status !== "pending" && t.status !== "uploading").slice(0, keepDone);
  uploadTasks.value = [...tasks, ...activePrev, ...donePrev];
  if (uploading.value) return;
  await processUploadQueue();
}

async function retryFailedUploads() {
  if (!canWrite.value || uploading.value) return;
  let resetAny = false;
  for (const task of uploadTasks.value) {
    if (task.status === "error" && task.file && task.size <= MAX_CLIENT_UPLOAD_BYTES) {
      task.status = "pending";
      task.error = "";
      resetAny = true;
    }
  }
  if (!resetAny) return;
  uploadTasks.value = [...uploadTasks.value];
  await processUploadQueue();
}

async function processUploadQueue() {
  if (uploading.value) return;
  uploading.value = true;
  let successCount = 0;
  let errorCount = 0;

  try {
    while (!disposed) {
      let rejectedAny = false;
      for (const task of uploadTasks.value) {
        if (task.status !== "pending") continue;
        if (task.size > MAX_CLIENT_UPLOAD_BYTES) {
          task.status = "error";
          task.error = `超过 ${Math.round(MAX_CLIENT_UPLOAD_BYTES / (1024 * 1024))} MB 限制`;
          task.file = null;
          errorCount++;
          rejectedAny = true;
        }
      }
      if (rejectedAny) uploadTasks.value = [...uploadTasks.value];

      const batch = [];
      let batchDir = null;
      let batchBytes = 0;
      for (const task of uploadTasks.value) {
        if (task.status !== "pending") continue;
        const dir = task.targetDir ?? currentPath.value;
        if (batchDir === null) batchDir = dir;
        else if (dir !== batchDir) continue;
        if (batch.length >= UPLOAD_BATCH_MAX_FILES) break;
        if (batch.length > 0 && batchBytes + task.size > UPLOAD_BATCH_MAX_BYTES) break;
        batch.push(task);
        batchBytes += task.size;
      }
      if (!batch.length) break;

      for (const task of batch) task.status = "uploading";
      uploadTasks.value = [...uploadTasks.value];

      const readResults = await Promise.allSettled(batch.map((task) => readFileBase64(task.file)));
      if (disposed) break;

      const ready = [];
      for (let i = 0; i < batch.length; i++) {
        const task = batch[i];
        const res = readResults[i];
        if (res.status === "fulfilled") {
          ready.push({ task, data: res.value });
        } else {
          task.status = "error";
          task.error = res.reason?.message || "读取文件失败";
          errorCount++;
        }
      }
      if (!ready.length) {
        uploadTasks.value = [...uploadTasks.value];
        continue;
      }

      try {
        await props.api("/me/workspace/upload", "POST", {
          dir: batchDir,
          conflict: "rename",
          files: ready.map(({ task, data }) => buildUploadPayloadItem(task, data)),
        });
        if (disposed) break;
        for (const { task } of ready) {
          task.status = "done";
          task.error = "";
          task.file = null;
        }
        successCount += ready.length;
      } catch (batchErr) {
        if (disposed) break;
        const msg = batchErr?.message || "上传失败";
        const unrecoverable = batchErr?.status === 401 || batchErr?.status === 403 || /只读|登录已失效|未登录/.test(msg);
        if (ready.length === 1 || unrecoverable) {
          for (const { task } of ready) {
            task.status = "error";
            task.error = msg;
            errorCount++;
          }
        } else {
          // Single-batch failure fallback: isolate failing item(s) without losing healthy files in the batch.
          for (const { task, data } of ready) {
            if (disposed) break;
            try {
              await props.api("/me/workspace/upload", "POST", {
                dir: batchDir,
                conflict: "rename",
                files: [buildUploadPayloadItem(task, data)],
              });
              task.status = "done";
              task.error = "";
              task.file = null;
              successCount++;
            } catch (singleErr) {
              task.status = "error";
              task.error = singleErr?.message || "上传失败";
              errorCount++;
            }
            uploadTasks.value = [...uploadTasks.value];
          }
        }
      }
      uploadTasks.value = [...uploadTasks.value];
    }
  } finally {
    uploading.value = false;
    if (!disposed) {
      if (successCount > 0) {
        emit("notice", errorCount ? `已上传 ${successCount} 个文件，${errorCount} 个失败` : `成功上传 ${successCount} 个文件`);
        void refreshCurrent();
      } else if (errorCount > 0) {
        emit("error", `${errorCount} 个文件上传失败`);
      }
    }
  }
}

function onFilePicked(event) {
  const files = [...(event.target.files || [])];
  event.target.value = "";
  if (!files.length) return;
  void enqueueUploads(files.map((file) => ({ file, relPath: file.name })));
}

function onFolderPicked(event) {
  const files = [...(event.target.files || [])];
  event.target.value = "";
  if (!files.length) return;
  void enqueueUploads(files.map((file) => ({ file, relPath: file.webkitRelativePath || file.name })));
}

function onDragEnter(event) {
  if (!canWrite.value) return;
  if (!event.dataTransfer?.types?.includes("Files")) return;
  event.preventDefault();
  dragDepth++;
  dragging.value = true;
}

function onDragOver(event) {
  if (!canWrite.value) return;
  if (!event.dataTransfer?.types?.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
}

function onDragLeave(event) {
  if (!canWrite.value) return;
  if (!event.dataTransfer?.types?.includes("Files")) return;
  event.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dragging.value = false;
}

async function onDrop(event) {
  if (!canWrite.value) return;
  event.preventDefault();
  dragDepth = 0;
  dragging.value = false;
  try {
    const collected = await collectDroppedFiles(event.dataTransfer);
    if (collected.length) void enqueueUploads(collected);
  } catch (e) {
    emit("error", e.message || "读取拖放文件失败");
  }
}

async function refreshCurrent() {
  if (activeSection.value === "previews") {
    await loadPreviews();
    return;
  }
  if (searchActive.value) await runSearch(searchQuery.value);
  else await loadDir(currentPath.value);
}

// Modals
function openMkdirModal() {
  if (!canWrite.value) return;
  modal.value = { type: "mkdir" };
  modalInput.value = "";
  modalError.value = "";
}

function openNewFileModal() {
  if (!canWrite.value) return;
  modal.value = { type: "newfile" };
  modalInput.value = "";
  modalContent.value = "";
  modalError.value = "";
}

function openRenameModal(item) {
  if (!canWrite.value || !item) return;
  modal.value = { type: "rename", item };
  modalInput.value = item.name;
  modalError.value = "";
}

function openDeleteModal(targets) {
  if (!canWrite.value || !targets?.length) return;
  modal.value = { type: "delete", items: targets };
  modalError.value = "";
}

async function loadPickerDir(path = "") {
  pickerLoading.value = true;
  try {
    const query = new URLSearchParams();
    if (path) query.set("path", path);
    if (showHidden.value) query.set("showHidden", "1");
    const res = await props.api(`/me/workspace/list?${query.toString()}`);
    if (disposed) return;
    pickerPath.value = res.path || "";
    pickerBreadcrumbs.value = res.breadcrumbs || [];
    const excluded = new Set((modal.value?.items || []).map((item) => item.path));
    pickerFolders.value = (res.items || []).filter((item) => item.kind === "dir" && !excluded.has(item.path));
  } catch (e) {
    modalError.value = e.message || "无法读取目标目录";
  } finally {
    pickerLoading.value = false;
  }
}

function openMoveModal(targets, copy = false) {
  if (!canWrite.value || !targets?.length) return;
  modal.value = { type: "move", items: targets, copy };
  modalError.value = "";
  void loadPickerDir(currentPath.value);
}

function closeModal() {
  if (modalBusy.value) return;
  modal.value = null;
  modalError.value = "";
}

async function submitModal() {
  if (!modal.value || modalBusy.value) return;
  modalBusy.value = true;
  modalError.value = "";
  try {
    const type = modal.value.type;
    if (type === "mkdir") {
      const name = modalInput.value.trim();
      if (!name) throw Error("请输入文件夹名称");
      await props.api("/me/workspace/mkdir", "POST", { path: currentPath.value, name });
      modal.value = null;
      emit("notice", `已新建文件夹「${name}」`);
      await refreshCurrent();
    } else if (type === "newfile") {
      const name = modalInput.value.trim();
      if (!name) throw Error("请输入文件名称");
      const created = await props.api("/me/workspace/file", "POST", {
        path: currentPath.value,
        name,
        content: modalContent.value,
      });
      modal.value = null;
      emit("notice", `已新建文件「${name}」`);
      await refreshCurrent();
      if (created?.editable) void openPreview(created, "edit");
    } else if (type === "rename") {
      const item = modal.value.item;
      const newName = modalInput.value.trim();
      if (!newName) throw Error("请输入新名称");
      const updated = await props.api("/me/workspace/rename", "POST", { path: item.path, newName });
      modal.value = null;
      emit("notice", `已重命名为「${newName}」`);
      if (previewItem.value?.path === item.path && updated) {
        previewItem.value = updated;
        if (previewData.value) previewData.value = { ...previewData.value, name: updated.name, path: updated.path };
      }
      await refreshCurrent();
    } else if (type === "move") {
      const isCopy = Boolean(modal.value.copy);
      const paths = modal.value.items.map((item) => item.path);
      await props.api("/me/workspace/move", "POST", {
        paths,
        destDir: pickerPath.value,
        copy: isCopy,
      });
      modal.value = null;
      emit("notice", `${isCopy ? "已复制" : "已移动"} ${paths.length} 项到 ${pickerPath.value ? "/" + pickerPath.value : "根目录"}`);
      if (!isCopy && previewItem.value && paths.includes(previewItem.value.path)) {
        previewItem.value = null;
      }
      await refreshCurrent();
    } else if (type === "delete") {
      const paths = modal.value.items.map((item) => item.path);
      await props.api("/me/workspace/delete", "POST", { paths });
      modal.value = null;
      emit("notice", `已删除 ${paths.length} 项`);
      if (previewItem.value && paths.some((p) => previewItem.value.path === p || previewItem.value.path.startsWith(p + "/"))) {
        previewItem.value = null;
        editorDirty.value = false;
      }
      await refreshCurrent();
    } else if (type === "delete-preview") {
      const item = modal.value.item;
      await props.api(`/me/workspace/previews/${encodeURIComponent(item.id)}/delete`, "POST", {});
      modal.value = null;
      emit("notice", `已删除网页预览「${item.title || item.id}」`);
      await loadPreviews();
    }
  } catch (e) {
    modalError.value = e.message || "操作失败";
  } finally {
    modalBusy.value = false;
  }
}

function onGlobalKeydown(event) {
  if (event.key === "Escape") {
    if (modal.value) {
      event.preventDefault();
      closeModal();
    } else if (previewItem.value) {
      event.preventDefault();
      closePreview();
    }
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
    if (previewItem.value && previewTab.value === "edit" && canWrite.value) {
      event.preventDefault();
      void saveEditor();
    }
  }
}

watch(bodyEl, (el, prev) => {
  detachBodyObservers(prev);
  if (!el) return;
  el.addEventListener("scroll", onBodyScroll, { passive: true });
  measureBody(el);
  scrollTop.value = el.scrollTop || 0;
  if (typeof ResizeObserver === "function") {
    bodyResizeObserver = new ResizeObserver(() => {
      measureBody(el);
      if (el.scrollTop !== scrollTop.value) scrollTop.value = el.scrollTop;
    });
    bodyResizeObserver.observe(el);
  }
});

watch([activeCategory, sortBy, sortDir], () => {
  resetScrollTop();
});

watch(() => visibleItems.value.length, () => {
  void nextTick(() => {
    const el = bodyEl.value;
    if (!el) return;
    measureBody(el);
    scrollTop.value = el.scrollTop || 0;
  });
});

watch(() => props.userId, () => {
  activeSection.value = "files";
  previewItem.value = null;
  modal.value = null;
  uploadTasks.value = [];
  previews.value = [];
  previewGroups.value = [];
  selectedPreviewVersions.value = {};
  previewFilter.value = "";
  resetScrollTop();
  void loadDir("", { resetScroll: true });
  void loadPreviews();
});

onMounted(() => {
  window.addEventListener("keydown", onGlobalKeydown);
  void loadDir("", { resetScroll: true });
  void loadPreviews();
});

onBeforeUnmount(() => {
  disposed = true;
  dirController?.abort();
  searchController?.abort();
  previewController?.abort();
  clearTimeout(searchTimer);
  if (scrollRaf) {
    cancelAnimationFrame(scrollRaf);
    scrollRaf = 0;
  }
  detachBodyObservers(bodyEl.value);
  window.removeEventListener("keydown", onGlobalKeydown);
});
</script>

<template>
  <PageHeader title="文件管理" :subtitle="containerAdmin && containerOpen ? '运行中容器 · 目录检查' : headerSubtitle">
    <button v-if="containerAdmin" type="button" class="sm" @click="containerOpen = !containerOpen">{{ containerOpen ? '返回我的工作区' : '容器目录' }}</button>
    <input ref="fileInput" type="file" multiple hidden @change="onFilePicked" />
    <input ref="folderInput" type="file" multiple webkitdirectory directory hidden @change="onFolderPicked" />
    <template v-if="!(containerAdmin && containerOpen) && activeSection === 'files'">
      <button v-if="canWrite" type="button" class="primary sm" :disabled="uploading" @click="fileInput?.click()">
        <Icon name="upload" :size="15" /><span>上传文件</span>
      </button>
      <button v-if="canWrite" type="button" class="sm hide-mobile" :disabled="uploading" title="上传整个文件夹（保留目录结构）" @click="folderInput?.click()">
        <Icon name="folder" :size="15" /><span>上传文件夹</span>
      </button>
      <button v-if="canWrite" type="button" class="sm" title="新建文件夹" @click="openMkdirModal">
        <Icon name="folder-plus" :size="15" /><span class="hide-mobile">新建文件夹</span>
      </button>
      <button v-if="canWrite" type="button" class="sm hide-mobile" title="新建空白文本或代码文件" @click="openNewFileModal">
        <Icon name="plus" :size="15" /><span>新建文件</span>
      </button>
    </template>
    <button v-if="!(containerAdmin && containerOpen)" type="button" class="icon sm" :title="activeSection === 'previews' ? '刷新预览列表' : '刷新目录'" aria-label="刷新" :disabled="loading || previewsLoading" @click="refreshCurrent">
      <Icon name="refresh" :size="15" />
    </button>
  </PageHeader>

  <ContainerDirectory v-if="containerAdmin && containerOpen" :api="api" />
  <div v-else class="drive-layout">
    <!-- 左侧网盘导航栏 -->
    <aside class="drive-rail" aria-label="工作区快捷导航">
      <div class="rail-group">
        <div class="rail-title">我的工作区</div>
        <button
          type="button"
          class="rail-item"
          :class="{ selected: activeSection === 'files' && currentPath === '' && !searchActive && activeCategory === 'all' }"
          @click="navigateTo('')"
        >
          <Icon name="home" :size="16" />
          <span class="truncate">全部文件</span>
        </button>
        <button
          type="button"
          class="rail-item"
          :class="{ selected: activeSection === 'previews' }"
          @click="openPreviewsSection"
        >
          <Icon name="globe" :size="16" />
          <span class="truncate">网页预览</span>
          <span v-if="previewGroups.length" class="rail-count">{{ previewGroups.length }}</span>
        </button>
      </div>

      <div class="rail-group">
        <div class="rail-title">按类型筛选</div>
        <button
          v-for="cat in CATEGORIES"
          :key="cat.id"
          type="button"
          class="rail-item"
          :class="{ selected: activeSection === 'files' && activeCategory === cat.id && (cat.id !== 'all' || currentPath !== '' || searchActive) }"
          @click="selectCategory(cat.id)"
        >
          <Icon :name="cat.icon" :size="15" />
          <span class="truncate">{{ cat.label }}</span>
          <span v-if="categoryCounts[cat.id]" class="rail-count">{{ categoryCounts[cat.id] }}</span>
        </button>
      </div>

      <div v-if="shortcuts.length" class="rail-group">
        <div class="rail-title">热心市民目录</div>
        <button
          v-for="sc in shortcuts"
          :key="sc.id"
          type="button"
          class="rail-item"
          :class="{ selected: activeSection === 'files' && (currentPath === sc.path || currentPath.startsWith(sc.path + '/')) }"
          :title="'/' + sc.path"
          @click="navigateTo(sc.path)"
        >
          <Icon name="folder" :size="15" />
          <span class="truncate">{{ sc.name }}</span>
        </button>
      </div>

      <div class="rail-summary">
        <div class="rail-summary-head">
          <span class="pill" :class="isolated ? 'green' : ''">{{ isolated ? "私有隔离" : "本地工作区" }}</span>
          <span v-if="!canWrite" class="pill amber">只读</span>
        </div>
        <dl class="rail-metrics">
          <div><dt>当前目录</dt><dd>{{ stats.dirCount }} 文件夹 · {{ stats.fileCount }} 文件</dd></div>
          <div><dt>文件体积</dt><dd>{{ formatBytes(stats.totalSize) }}</dd></div>
        </dl>
        <p v-if="canWrite" class="rail-tip">支持将本地文件或整个文件夹直接拖入右侧区域上传。</p>
      </div>
    </aside>

    <!-- 右侧主区：我的网页预览 -->
    <section v-if="activeSection === 'previews'" class="drive-main">
      <div class="drive-toolbar">
        <div class="crumb-bar preview-crumb-bar">
          <span class="preview-section-title">
            <Icon name="globe" :size="15" />
            <strong>我的网页预览</strong>
          </span>
          <span class="pill preview-section-pill">安全静态快照 · 独立存档</span>
        </div>
        <div class="toolbar-right">
          <div class="search-box">
            <Icon name="search" :size="14" />
            <input
              v-model="previewFilter"
              type="search"
              placeholder="筛选预览标题或热心市民…"
              aria-label="筛选网页预览"
            />
            <button v-if="previewFilter" type="button" class="icon sm search-clear" aria-label="清除筛选" @click="previewFilter = ''">
              <Icon name="close" :size="13" />
            </button>
          </div>
        </div>
      </div>

      <div class="drive-body">
        <div v-if="previewsError" class="callout warn drive-alert" role="alert">
          <Icon name="alert" :size="16" />
          <div class="drive-alert-text">
            <strong>无法加载网页预览</strong>
            <p>{{ previewsError }}</p>
          </div>
          <button type="button" class="sm" @click="loadPreviews">重试</button>
        </div>

        <div v-else-if="previewsLoading && !previews.length" class="drive-loading">
          <span class="spinner"></span>
          <span>正在加载网页预览列表…</span>
        </div>

        <div v-else-if="!filteredPreviewGroups.length" class="drive-empty">
          <div class="empty-illustration">
            <Icon name="globe" :size="34" />
          </div>
          <strong>{{ previewFilter ? "没有匹配的网页预览" : "还没有发布过网页预览" }}</strong>
          <p class="hint">
            {{ previewFilter ? "换个关键词试试，或清空筛选查看全部。" : "热心市民在任务中生成的交互式静态网页快照会自动归档到这里，同任务的多次调整会自动聚合为一个项目的不同版本。" }}
          </p>
          <div v-if="previewFilter" class="actions">
            <button type="button" class="sm" @click="previewFilter = ''">清空筛选</button>
          </div>
        </div>

        <div v-else class="preview-grid" aria-label="已发布的网页预览">
          <article v-for="{ group, item } in filteredPreviewCards" :key="group.key" class="preview-card">
            <div class="preview-card-head">
              <span class="file-tile tone-doc">
                <Icon name="globe" :size="18" />
              </span>
              <div class="preview-card-title-wrap">
                <div class="preview-title-line">
                  <h3 class="preview-card-title" :title="item.title">{{ item.title || item.id }}</h3>
                  <span v-if="group.versions.length > 1" class="badge" :class="item.id === group.latestId ? 'ok' : 'warn'">
                    v{{ item.version }}{{ item.id === group.latestId ? " · 最新" : " · 历史" }}
                  </span>
                </div>
                <div class="preview-card-meta">
                  <span v-if="item.employeeName">{{ item.employeeName }}</span>
                  <span v-if="item.employeeName">·</span>
                  <span>{{ formatFileTime(item.createdAt) }}</span>
                  <span v-if="item.groupId" class="badge info">群聊</span>
                  <span v-if="!item.exists" class="badge danger">文件已缺失</span>
                </div>
              </div>
            </div>

            <p v-if="group.taskTitle || item.taskTitle" class="preview-task-note truncate" :title="item.taskTitle || group.taskTitle">
              来源任务：{{ item.taskTitle || group.taskTitle }}
            </p>

            <div class="preview-card-foot">
              <!-- 多版本切换器 -->
              <div v-if="group.versions.length > 1" class="preview-version-bar">
                <label class="version-label">
                  <span>版本（共 {{ group.versions.length }} 个）</span>
                  <select
                    class="version-select"
                    :value="item.id"
                    aria-label="切换预览版本"
                    @change="selectPreviewVersion(group.key, $event.target.value)"
                  >
                    <option v-for="ver in group.versions" :key="ver.id" :value="ver.id">
                      v{{ ver.version }}{{ ver.id === group.latestId ? "（最新）" : "" }} · {{ formatFileTime(ver.createdAt) }}{{ ver.title && ver.title !== item.title ? " · " + ver.title : "" }}
                    </option>
                  </select>
                </label>
              </div>

              <div class="preview-stats-row">
                <span class="pill mono">{{ item.entry || "index.html" }}</span>
                <span class="pill">{{ item.fileCount }} 个文件</span>
                <span class="pill">{{ formatBytes(item.totalBytes) }}</span>
              </div>

              <div class="preview-card-actions">
                <a
                  v-if="item.exists"
                  class="button-link sm preview-open-btn"
                  :href="item.url"
                  target="_blank"
                  rel="noopener"
                >
                  <Icon name="external" :size="14" /><span>打开预览</span>
                </a>
                <span v-else class="hint">快照文件已不存在</span>
                <a
                  v-if="item.exists"
                  class="button-link sm"
                  :href="'/api/me/workspace/previews/' + encodeURIComponent(item.id) + '/zip'"
                  :download="(item.title || item.id) + '.zip'"
                  title="打包下载当前所选版本的静态文件 (ZIP)"
                >
                  <Icon name="download" :size="14" /><span>下载源码</span>
                </a>
                <button
                  v-if="canWrite"
                  type="button"
                  class="icon sm danger-text preview-del-btn"
                  :title="group.versions.length > 1 ? `删除当前版本 (v${item.version})` : '删除该网页预览'"
                  aria-label="删除网页预览"
                  @click="openDeletePreviewModal(item)"
                >
                  <Icon name="trash" :size="14" />
                </button>
              </div>
            </div>
          </article>
        </div>
      </div>
    </section>

    <!-- 右侧网盘主区域 -->
    <section
      v-else
      class="drive-main"
      :class="{ dragging }"
      @dragenter="onDragEnter"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop="onDrop"
    >
      <!-- 工具栏：面包屑 + 搜索 + 排序/视图切换 -->
      <div class="drive-toolbar">
        <div class="crumb-bar">
          <button type="button" class="icon sm" title="返回上一级" aria-label="返回上一级" :disabled="!currentPath && !searchActive" @click="searchActive ? clearSearch() : goUp()">
            <Icon name="back" :size="15" />
          </button>
          <nav class="breadcrumbs" aria-label="目录路径">
            <button type="button" class="crumb" :class="{ current: !currentPath && !searchActive }" @click="navigateTo('')">
              <Icon name="home" :size="14" /><span>工作区</span>
            </button>
            <template v-for="(crumb, index) in breadcrumbs" :key="crumb.path">
              <span class="crumb-sep" aria-hidden="true">/</span>
              <button
                type="button"
                class="crumb"
                :class="{ current: !searchActive && index === breadcrumbs.length - 1 }"
                :title="'/' + crumb.path"
                @click="navigateTo(crumb.path)"
              >
                <span class="truncate">{{ crumb.label ? `${crumb.name}（${crumb.label}）` : crumb.name }}</span>
              </button>
            </template>
          </nav>
          <button type="button" class="icon sm crumb-copy" :title="'复制路径：' + currentDirDisplay" aria-label="复制当前路径" @click="copyPath(currentPath)">
            <Icon name="copy" :size="14" />
          </button>
        </div>

        <div class="toolbar-right">
          <form class="search-box" @submit.prevent="runSearch()">
            <Icon name="search" :size="14" />
            <input
              v-model="searchText"
              type="search"
              placeholder="搜索文件名…"
              aria-label="搜索工作区文件"
              @input="onSearchInput"
            />
            <button v-if="searchText || searchActive" type="button" class="icon sm search-clear" aria-label="清除搜索" @click="clearSearch">
              <Icon name="close" :size="13" />
            </button>
          </form>

          <div class="sort-group">
            <select v-model="sortBy" aria-label="排序方式" class="sort-select">
              <option value="name">按名称</option>
              <option value="mtime">按修改时间</option>
              <option value="size">按大小</option>
            </select>
            <button
              type="button"
              class="icon sm"
              :title="sortDir === 'asc' ? '当前升序，点击切换降序' : '当前降序，点击切换升序'"
              @click="sortDir = sortDir === 'asc' ? 'desc' : 'asc'"
            >
              <Icon :name="sortDir === 'asc' ? 'arrow-up' : 'down'" :size="14" />
            </button>
          </div>

          <button
            type="button"
            class="icon sm"
            :class="{ 'toggle-active': showHidden }"
            :title="showHidden ? '隐藏以 . 开头的隐藏文件' : `显示隐藏文件${stats.hiddenCount ? `（当前隐藏 ${stats.hiddenCount} 项）` : ''}`"
            @click="toggleHidden"
          >
            <Icon :name="showHidden ? 'eye' : 'eye-off'" :size="15" />
          </button>

          <div class="segmented view-switch" role="group" aria-label="切换视图">
            <button type="button" :aria-pressed="viewMode === 'list'" title="列表视图" @click="setViewMode('list')">
              <Icon name="list" :size="14" />
            </button>
            <button type="button" :aria-pressed="viewMode === 'grid'" title="网格视图" @click="setViewMode('grid')">
              <Icon name="grid" :size="14" />
            </button>
          </div>
        </div>
      </div>

      <!-- 搜索结果提示条 -->
      <div v-if="searchActive" class="search-strip">
        <span>
          <template v-if="searching"><span class="spinner"></span>正在搜索「{{ searchQuery }}」…</template>
          <template v-else>在 <code>{{ currentDirDisplay }}</code> 下搜索「<strong>{{ searchQuery }}</strong>」，共找到 {{ searchResults.length }} 项<template v-if="searchTruncated">（结果已截断，请缩小关键词范围）</template></template>
        </span>
        <button type="button" class="sm ghost" @click="clearSearch">返回目录</button>
      </div>

      <!-- 多选批量操作栏 -->
      <div v-if="selected.length" class="batch-bar">
        <div class="batch-left">
          <span class="batch-count">已选择 <strong>{{ selected.length }}</strong> 项</span>
          <button type="button" class="link" @click="toggleSelectAll">{{ allSelected ? "取消全选" : "全选当前" }}</button>
          <button type="button" class="link" @click="selected = []">清空</button>
        </div>
        <div class="batch-actions">
          <button type="button" class="sm" :disabled="zipBusy" @click="downloadSelected">
            <Icon name="download" :size="14" /><span>{{ zipBusy ? "打包中…" : selectedItems.length === 1 && selectedItems[0]?.kind === "file" ? "下载" : "打包下载 (ZIP)" }}</span>
          </button>
          <button v-if="canWrite" type="button" class="sm" @click="openMoveModal(selectedItems, false)">
            <Icon name="move" :size="14" /><span>移动到</span>
          </button>
          <button v-if="canWrite" type="button" class="sm" @click="openMoveModal(selectedItems, true)">
            <Icon name="copy" :size="14" /><span>复制到</span>
          </button>
          <button v-if="canWrite" type="button" class="sm danger" @click="openDeleteModal(selectedItems)">
            <Icon name="trash" :size="14" /><span>删除</span>
          </button>
        </div>
      </div>

      <!-- 主文件区 -->
      <div ref="bodyEl" class="drive-body">
        <div v-if="loadError" class="callout warn drive-alert" role="alert">
          <Icon name="alert" :size="16" />
          <div class="drive-alert-text">
            <strong>{{ searchActive ? "搜索工作区失败" : "无法访问工作区" }}</strong>
            <p>{{ loadError }}</p>
          </div>
          <button type="button" class="sm" @click="refreshCurrent">重试</button>
        </div>

        <div v-else-if="loading && !items.length" class="drive-loading">
          <span class="spinner"></span>
          <span>正在加载工作区文件…</span>
        </div>

        <div v-else-if="!visibleItems.length" class="drive-empty">
          <div class="empty-illustration">
            <Icon :name="searchActive || activeCategory !== 'all' ? 'search' : 'folder'" :size="34" />
          </div>
          <strong>{{ searchActive ? "没有找到匹配的文件" : activeCategory !== "all" ? "当前目录下没有此类型文件" : "这个目录还是空的" }}</strong>
          <p class="hint">
            <template v-if="searchActive">换个关键词，或者回到上级目录再搜试试。</template>
            <template v-else-if="activeCategory !== 'all'">点击「全部类型」查看所有文件与子文件夹。</template>
            <template v-else-if="canWrite">把文件或文件夹直接拖进来，或点击下方按钮开始整理你的工作区。</template>
            <template v-else>当前工作区暂无可浏览文件。</template>
          </p>
          <div class="actions">
            <button v-if="searchActive" type="button" class="sm" @click="clearSearch">返回目录</button>
            <button v-else-if="activeCategory !== 'all'" type="button" class="sm" @click="activeCategory = 'all'">查看全部类型</button>
            <template v-else-if="canWrite">
              <button type="button" class="primary sm" @click="fileInput?.click()"><Icon name="upload" :size="14" />上传文件</button>
              <button type="button" class="sm" @click="openMkdirModal"><Icon name="folder-plus" :size="14" />新建文件夹</button>
              <button type="button" class="sm" @click="openNewFileModal"><Icon name="plus" :size="14" />新建文件</button>
            </template>
          </div>
        </div>

        <!-- 列表视图 -->
        <div v-else-if="viewMode === 'list'" class="file-list" role="grid" aria-label="工作区文件列表">
          <div class="list-head" role="row">
            <div class="col-check">
              <input type="checkbox" :checked="allSelected" aria-label="全选" @change="toggleSelectAll" />
            </div>
            <button type="button" class="col-name sort-head" @click="toggleSort('name')">
              <span>名称</span>
              <span v-if="sortBy === 'name'" class="sort-mark">{{ sortDir === "asc" ? "↑" : "↓" }}</span>
            </button>
            <button type="button" class="col-size sort-head" @click="toggleSort('size')">
              <span>大小</span>
              <span v-if="sortBy === 'size'" class="sort-mark">{{ sortDir === "asc" ? "↑" : "↓" }}</span>
            </button>
            <button type="button" class="col-time sort-head" @click="toggleSort('mtime')">
              <span>修改时间</span>
              <span v-if="sortBy === 'mtime'" class="sort-mark">{{ sortDir === "asc" ? "↑" : "↓" }}</span>
            </button>
            <div class="col-ops">操作</div>
          </div>

          <div
            class="file-list-rows"
            :style="{ paddingTop: listTopPad + 'px', paddingBottom: listBottomPad + 'px' }"
          >
            <div
              v-for="item in renderedListItems"
              :key="item.path"
              class="list-row"
              :class="{ selected: selectedSet.has(item.path), active: previewItem?.path === item.path, 'has-subpath': searchActive }"
              role="row"
              @click="openItem(item)"
            >
              <div class="col-check" @click.stop>
                <input
                  type="checkbox"
                  :checked="selectedSet.has(item.path)"
                  :aria-label="'选择 ' + item.name"
                  @change="toggleSelect(item.path)"
                />
              </div>

              <div class="col-name">
                <span class="file-tile" :class="'tone-' + cachedVisual(item).tone">
                  <Icon :name="cachedVisual(item).icon" :size="17" />
                </span>
                <div class="name-stack">
                  <div class="name-line">
                    <span class="item-name truncate" :title="item.name">{{ item.name }}</span>
                    <span v-if="item.employeeName" class="badge info">{{ item.employeeName }}</span>
                    <span v-if="item.kind === 'symlink'" class="badge">链接</span>
                    <span v-if="item.hidden" class="badge">隐藏</span>
                  </div>
                  <span v-if="searchActive" class="item-subpath truncate">/{{ item.path }}</span>
                </div>
              </div>

              <div class="col-size">{{ item.kind === "dir" ? "—" : formatBytes(item.size) }}</div>
              <div class="col-time" :title="formatFileTime(item.mtimeMs)">{{ formatFileTime(item.mtimeMs) }}</div>

              <div class="col-ops" @click.stop>
                <button v-if="item.kind === 'file'" type="button" class="icon sm" title="预览" aria-label="预览" @click="openPreview(item)">
                  <Icon name="eye" :size="14" />
                </button>
                <button type="button" class="icon sm" :title="item.kind === 'dir' ? '打包下载 ZIP' : '下载'" aria-label="下载" @click="triggerSingleDownload(item)">
                  <Icon name="download" :size="14" />
                </button>
                <button v-if="canWrite" type="button" class="icon sm" title="重命名" aria-label="重命名" @click="openRenameModal(item)">
                  <Icon name="edit" :size="14" />
                </button>
                <button v-if="canWrite" type="button" class="icon sm" title="移动到" aria-label="移动到" @click="openMoveModal([item], false)">
                  <Icon name="move" :size="14" />
                </button>
                <button v-if="canWrite" type="button" class="icon sm danger-text" title="删除" aria-label="删除" @click="openDeleteModal([item])">
                  <Icon name="trash" :size="14" />
                </button>
              </div>
            </div>
          </div>

          <p v-if="truncated" class="list-foot hint">当前目录包含超过 2000 项，仅展示前 2000 项；可使用搜索快速定位文件。</p>
        </div>

        <!-- 网格视图 -->
        <div v-else class="file-grid-wrap">
          <div
            class="file-grid-virtual"
            :style="{ paddingTop: gridTopPad + 'px', paddingBottom: gridBottomPad + 'px' }"
          >
            <div
              class="file-grid"
              aria-label="工作区文件网格"
              :style="{ gridTemplateColumns: 'repeat(' + gridCols + ', minmax(0, 1fr))', gap: gridGap + 'px' }"
            >
              <article
                v-for="item in renderedGridItems"
                :key="item.path"
                class="grid-card"
                :class="{ selected: selectedSet.has(item.path), active: previewItem?.path === item.path }"
                @click="openItem(item)"
              >
                <div class="grid-card-top" @click.stop>
                  <input
                    type="checkbox"
                    class="grid-check"
                    :checked="selectedSet.has(item.path)"
                    :aria-label="'选择 ' + item.name"
                    @change="toggleSelect(item.path)"
                  />
                  <div class="grid-quick">
                    <button type="button" class="icon sm" :title="item.kind === 'dir' ? '打包下载' : '下载'" @click="triggerSingleDownload(item)">
                      <Icon name="download" :size="13" />
                    </button>
                    <button v-if="canWrite" type="button" class="icon sm" title="重命名" @click="openRenameModal(item)">
                      <Icon name="edit" :size="13" />
                    </button>
                    <button v-if="canWrite" type="button" class="icon sm danger-text" title="删除" @click="openDeleteModal([item])">
                      <Icon name="trash" :size="13" />
                    </button>
                  </div>
                </div>

                <div class="grid-thumb" :class="'thumb-' + cachedVisual(item).tone">
                  <img
                    v-if="canShowGridThumb(item)"
                    :src="downloadUrl(item.path, true)"
                    :alt="item.name"
                    loading="lazy"
                    decoding="async"
                    fetchpriority="low"
                    width="180"
                    height="112"
                    class="grid-img"
                  />
                  <template v-else>
                    <span class="grid-icon-badge" :class="'tone-' + cachedVisual(item).tone">
                      <Icon :name="cachedVisual(item).icon" :size="28" />
                    </span>
                    <span v-if="item.kind === 'file' && cachedVisual(item).badge" class="grid-ext-tag">{{ cachedVisual(item).badge }}</span>
                  </template>
                </div>

                <div class="grid-meta">
                  <div class="grid-name truncate" :title="item.name">{{ item.name }}</div>
                  <div class="grid-sub">
                    <span v-if="item.employeeName" class="badge info">{{ item.employeeName }}</span>
                    <span v-else class="truncate">{{ item.kind === "dir" ? "文件夹" : formatBytes(item.size) }}</span>
                    <span class="grid-time">{{ formatFileTime(item.mtimeMs) }}</span>
                  </div>
                </div>
              </article>
            </div>
          </div>
          <p v-if="truncated" class="list-foot grid-foot hint">当前目录包含超过 2000 项，仅展示前 2000 项；可使用搜索快速定位文件。</p>
        </div>
      </div>

      <!-- 拖拽上传遮罩 -->
      <div v-if="dragging" class="drop-overlay" aria-hidden="true">
        <div class="drop-card">
          <span class="drop-icon"><Icon name="upload" :size="30" /></span>
          <strong>松开即可上传到当前目录</strong>
          <span>目标位置：{{ currentDirDisplay }}（支持多文件与整个文件夹）</span>
        </div>
      </div>

      <!-- 上传任务浮窗 -->
      <aside v-if="uploadPanelOpen && uploadTasks.length" class="upload-dock" aria-label="上传队列">
        <header class="upload-dock-head">
          <strong>{{ uploading ? `正在上传 (${uploadSummary.done}/${uploadSummary.total})` : uploadSummary.failed ? `上传完成 (${uploadSummary.done}/${uploadSummary.total}，${uploadSummary.failed} 失败)` : `上传完成 (${uploadSummary.done}/${uploadSummary.total})` }}</strong>
          <div class="upload-dock-actions">
            <button v-if="!uploading && uploadSummary.failed && canWrite" type="button" class="link sm" @click="retryFailedUploads">重试失败</button>
            <button type="button" class="icon sm" aria-label="关闭上传面板" @click="uploadPanelOpen = false">
              <Icon name="close" :size="14" />
            </button>
          </div>
        </header>
        <div class="upload-progress">
          <div class="upload-progress-bar" :style="{ width: uploadSummary.percent + '%' }"></div>
        </div>
        <ul class="upload-list">
          <li v-for="task in dockUploadTasks" :key="task.id" :class="'status-' + task.status">
            <span class="upload-state">
              <span v-if="task.status === 'uploading'" class="spinner"></span>
              <Icon v-else-if="task.status === 'done'" name="check" :size="13" />
              <Icon v-else-if="task.status === 'error'" name="alert" :size="13" />
              <Icon v-else name="clock" :size="13" />
            </span>
            <span class="upload-name truncate" :title="task.name">{{ task.name }}</span>
            <small class="upload-info">{{ task.status === "error" ? task.error : formatBytes(task.size) }}</small>
          </li>
        </ul>
      </aside>
    </section>
  </div>

  <!-- 右侧滑出预览 / 编辑抽屉 -->
  <div v-if="previewItem" class="drawer-backdrop" @click="closePreview">
    <aside class="preview-drawer" role="dialog" :aria-label="previewItem.name" @click.stop>
      <header class="drawer-head">
        <span class="file-tile" :class="'tone-' + itemVisual(previewItem).tone">
          <Icon :name="itemVisual(previewItem).icon" :size="18" />
        </span>
        <div class="drawer-title">
          <h3 class="truncate" :title="previewItem.name">{{ previewItem.name }}</h3>
          <div class="drawer-sub">
            <button type="button" class="link mono truncate" title="点击复制路径" @click="copyPath(previewItem.path)">/{{ previewItem.path }}</button>
            <span>·</span>
            <span>{{ formatBytes(previewItem.size) }}</span>
            <span>·</span>
            <span>{{ formatFileTime(previewItem.mtimeMs) }}</span>
          </div>
        </div>
        <div class="drawer-actions">
          <button type="button" class="sm" @click="triggerSingleDownload(previewItem)">
            <Icon name="download" :size="14" /><span>下载</span>
          </button>
          <button v-if="canWrite" type="button" class="icon sm" title="重命名" @click="openRenameModal(previewItem)">
            <Icon name="edit" :size="14" />
          </button>
          <button v-if="canWrite" type="button" class="icon sm danger-text" title="删除" @click="openDeleteModal([previewItem])">
            <Icon name="trash" :size="14" />
          </button>
          <button type="button" class="icon sm" title="关闭预览 (Esc)" aria-label="关闭预览" @click="closePreview">
            <Icon name="close" :size="15" />
          </button>
        </div>
      </header>

      <!-- 文本/Markdown 预览与编辑切换栏 -->
      <div v-if="previewData && !previewData.binary && !previewData.tooLarge" class="drawer-bar">
        <div class="segmented" role="tablist">
          <button type="button" :aria-pressed="previewTab === 'preview'" @click="previewTab = 'preview'">
            {{ isMarkdownFile(previewItem.name) ? "渲染预览" : "阅读视图" }}
          </button>
          <button v-if="canWrite" type="button" :aria-pressed="previewTab === 'edit'" @click="previewTab = 'edit'">
            在线编辑<span v-if="editorDirty" class="dirty-dot" title="有未保存修改"></span>
          </button>
        </div>
        <div class="actions">
          <button type="button" class="sm ghost" @click="copyPreviewText"><Icon name="copy" :size="13" />复制内容</button>
          <button v-if="previewTab === 'edit' && canWrite" type="button" class="primary sm" :disabled="editorSaving || !editorDirty" @click="saveEditor">
            <Icon name="save" :size="13" />{{ editorSaving ? "保存中…" : "保存 (Ctrl+S)" }}
          </button>
        </div>
      </div>

      <div class="drawer-body">
        <!-- 图片预览 -->
        <div v-if="isImagePreview(previewItem)" class="media-stage image-stage">
          <img :src="downloadUrl(previewItem.path, true)" :alt="previewItem.name" loading="lazy" decoding="async" />
          <a class="button-link sm" :href="downloadUrl(previewItem.path, true)" target="_blank" rel="noopener">
            <Icon name="external" :size="13" />新标签页查看原图
          </a>
        </div>

        <!-- PDF 预览 -->
        <iframe v-else-if="isPdfPreview(previewItem)" class="pdf-frame" :src="downloadUrl(previewItem.path, true)" :title="previewItem.name"></iframe>

        <!-- 视频预览 -->
        <div v-else-if="isVideoPreview(previewItem)" class="media-stage">
          <video controls preload="metadata" :src="downloadUrl(previewItem.path, true)" class="video-player"></video>
        </div>

        <!-- 音频预览 -->
        <div v-else-if="isAudioPreview(previewItem)" class="media-stage audio-stage">
          <span class="grid-icon-badge tone-audio"><Icon name="audio" :size="34" /></span>
          <strong>{{ previewItem.name }}</strong>
          <audio controls preload="metadata" :src="downloadUrl(previewItem.path, true)" class="audio-player"></audio>
        </div>

        <!-- 文本加载 / 错误 -->
        <div v-else-if="previewLoading" class="drive-loading"><span class="spinner"></span><span>正在读取文件…</span></div>
        <div v-else-if="previewError" class="callout warn drive-alert preview-error" role="alert">
          <Icon name="alert" :size="15" />
          <span class="drive-alert-text">{{ previewError }}</span>
          <button type="button" class="sm" @click="openPreview(previewItem, previewTab)">重试</button>
        </div>

        <!-- 二进制或过大文件 -->
        <div v-else-if="previewData?.binary || previewData?.tooLarge" class="binary-stage">
          <span class="grid-icon-badge" :class="'tone-' + itemVisual(previewItem).tone">
            <Icon :name="itemVisual(previewItem).icon" :size="34" />
          </span>
          <strong>{{ previewItem.name }}</strong>
          <p class="hint">
            {{ previewData.tooLarge ? "文件超过 2 MB，不支持在线文本预览，请下载后查看。" : "此文件为二进制格式，暂不支持在线文本预览。" }}
          </p>
          <button type="button" class="primary" @click="triggerSingleDownload(previewItem)">
            <Icon name="download" :size="15" />下载文件（{{ formatBytes(previewItem.size) }}）
          </button>
        </div>

        <!-- 文本编辑模式 -->
        <div v-else-if="previewTab === 'edit' && canWrite" class="editor-wrap">
          <textarea
            v-model="editorText"
            class="code-editor"
            spellcheck="false"
            aria-label="编辑文件内容"
            @input="editorDirty = true"
          ></textarea>
        </div>

        <!-- Markdown 渲染预览 -->
        <div v-else-if="previewData && isMarkdownFile(previewItem.name)" class="md-preview">
          <MessageText :text="editorText" />
        </div>

        <!-- 代码/文本只读阅读 -->
        <pre v-else-if="previewData" class="code-viewer">{{ editorText }}</pre>
      </div>
    </aside>
  </div>

  <!-- 通用弹窗：新建文件夹 / 新建文件 / 重命名 / 移动复制 / 删除确认 -->
  <div v-if="modal" class="modal-backdrop" @click="closeModal">
    <form class="modal-card" :class="{ wide: modal.type === 'move' || modal.type === 'newfile' }" role="dialog" @click.stop @submit.prevent="submitModal">
      <header class="modal-head">
        <h3>
          <template v-if="modal.type === 'mkdir'">新建文件夹</template>
          <template v-else-if="modal.type === 'newfile'">新建文件</template>
          <template v-else-if="modal.type === 'rename'">重命名</template>
          <template v-else-if="modal.type === 'move'">{{ modal.copy ? "复制到…" : "移动到…" }}</template>
          <template v-else-if="modal.type === 'delete'">确认删除</template>
          <template v-else-if="modal.type === 'delete-preview'">删除网页预览</template>
        </h3>
        <button type="button" class="icon sm" aria-label="关闭" @click="closeModal"><Icon name="close" :size="15" /></button>
      </header>

      <div class="modal-body">
        <p v-if="modalError" class="callout warn" role="alert"><Icon name="alert" :size="14" /><span>{{ modalError }}</span></p>

        <template v-if="modal.type === 'mkdir'">
          <label class="field">
            <span>文件夹名称（将在 <code>{{ currentDirDisplay }}</code> 下创建）</span>
            <input v-model="modalInput" required maxlength="200" placeholder="例如：项目资料、输出报告" autofocus />
          </label>
        </template>

        <template v-else-if="modal.type === 'newfile'">
          <label class="field">
            <span>文件名称（将在 <code>{{ currentDirDisplay }}</code> 下创建）</span>
            <input v-model="modalInput" required maxlength="200" placeholder="例如：notes.md、config.json、script.py" autofocus />
          </label>
          <label class="field">
            <span>初始内容（可选）</span>
            <textarea v-model="modalContent" rows="6" class="mono" placeholder="可留空，创建后也可在线编辑…"></textarea>
          </label>
        </template>

        <template v-else-if="modal.type === 'rename'">
          <label class="field">
            <span>新名称</span>
            <input v-model="modalInput" required maxlength="200" autofocus />
          </label>
        </template>

        <template v-else-if="modal.type === 'move'">
          <p class="hint">
            将 <strong>{{ modal.items.length }}</strong> 项{{ modal.copy ? "复制" : "移动" }}到所选目录：
          </p>
          <div class="picker-crumbs">
            <button type="button" class="crumb" :class="{ current: !pickerPath }" @click="loadPickerDir('')">
              <Icon name="home" :size="13" /><span>工作区根目录</span>
            </button>
            <template v-for="crumb in pickerBreadcrumbs" :key="crumb.path">
              <span class="crumb-sep">/</span>
              <button type="button" class="crumb" @click="loadPickerDir(crumb.path)">{{ crumb.label || crumb.name }}</button>
            </template>
          </div>
          <div class="picker-list">
            <div v-if="pickerLoading" class="picker-empty"><span class="spinner"></span>加载目录中…</div>
            <div v-else-if="!pickerFolders.length" class="picker-empty hint">此目录下没有子文件夹</div>
            <button
              v-for="dir in pickerFolders"
              :key="dir.path"
              type="button"
              class="picker-row"
              @click="loadPickerDir(dir.path)"
            >
              <Icon name="folder" :size="16" class="picker-folder-icon" />
              <span class="truncate">{{ dir.name }}</span>
              <span v-if="dir.employeeName" class="badge info">{{ dir.employeeName }}</span>
              <Icon name="right" :size="14" class="picker-arrow" />
            </button>
          </div>
          <p class="hint">当前目标：<code>{{ pickerPath ? "/" + pickerPath : "/" }}</code></p>
        </template>

        <template v-else-if="modal.type === 'delete'">
          <p>
            确定要永久删除以下 <strong>{{ modal.items.length }}</strong> 项吗？此操作无法撤销。
          </p>
          <ul class="delete-list">
            <li v-for="item in modal.items.slice(0, 6)" :key="item.path">
              <Icon :name="item.kind === 'dir' ? 'folder' : 'file'" :size="14" />
              <span class="truncate">{{ item.name }}</span>
              <span v-if="item.kind === 'dir'" class="badge warn">文件夹及全部内容</span>
            </li>
            <li v-if="modal.items.length > 6" class="hint">…以及其他 {{ modal.items.length - 6 }} 项</li>
          </ul>
        </template>

        <template v-else-if="modal.type === 'delete-preview'">
          <p>
            确定要永久删除网页预览 <strong>「{{ modal.item.title || modal.item.id }}」</strong><template v-if="modal.item.versionCount > 1">（v{{ modal.item.version }}）</template>吗？
          </p>
          <p class="callout">
            <Icon name="alert" :size="14" />
            <span>删除后将同时清理该版本的存档文件与数据库索引，历史对话中指向此版本的预览卡片将无法再打开<template v-if="modal.item.versionCount > 1">；同一任务的其他版本不受影响</template>。</span>
          </p>
        </template>
      </div>

      <footer class="modal-foot">
        <button type="button" class="ghost" :disabled="modalBusy" @click="closeModal">取消</button>
        <button
          type="submit"
          :class="modal.type === 'delete' || modal.type === 'delete-preview' ? 'danger' : 'primary'"
          :disabled="modalBusy"
        >
          <span v-if="modalBusy" class="spinner"></span>
          <template v-if="modal.type === 'mkdir'">创建</template>
          <template v-else-if="modal.type === 'newfile'">创建文件</template>
          <template v-else-if="modal.type === 'rename'">保存名称</template>
          <template v-else-if="modal.type === 'move'">{{ modal.copy ? "复制到此处" : "移动到此处" }}</template>
          <template v-else-if="modal.type === 'delete' || modal.type === 'delete-preview'">确认删除</template>
        </button>
      </footer>
    </form>
  </div>
</template>

<style scoped>
.drive-layout {
  display: grid;
  grid-template-columns: 224px minmax(0, 1fr);
  flex: 1;
  min-height: 0;
  background: var(--bg);
}

/* 左侧导航 */
.drive-rail {
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 10px 16px;
  border-right: 1px solid var(--border);
  background: var(--sidebar);
  scrollbar-width: thin;
}
.rail-group { display: grid; gap: 2px; }
.rail-title {
  padding: 4px 10px 4px;
  color: var(--muted);
  font-size: 11px;
  font-weight: 600;
  letter-spacing: .04em;
}
.rail-item {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 9px;
  width: 100%;
  min-height: 34px;
  padding: 0 10px;
  border: 0;
  border-radius: var(--r-md);
  background: transparent;
  color: var(--text-2);
  font-size: 13px;
  font-weight: 500;
  text-align: left;
}
.rail-item:hover:not(:disabled) { background: var(--surface-3); color: var(--text); }
.rail-item.selected { background: var(--surface); color: var(--text); box-shadow: var(--sh-sm); }
.rail-item .icon-svg { color: var(--muted); }
.rail-item.selected .icon-svg { color: var(--accent); }
.rail-count {
  margin-left: auto;
  color: var(--muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.rail-summary {
  margin-top: auto;
  padding: 12px;
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--surface);
  display: grid;
  gap: 8px;
}
.rail-summary-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.rail-metrics { display: grid; gap: 6px; margin: 0; font-size: 12px; }
.rail-metrics > div { display: flex; justify-content: space-between; gap: 8px; }
.rail-metrics dt { color: var(--muted); }
.rail-metrics dd { margin: 0; color: var(--text); font-weight: 500; font-variant-numeric: tabular-nums; }
.rail-tip { color: var(--muted); font-size: 11px; line-height: 1.5; }

/* 右侧主区 */
.drive-main {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--surface);
}
.drive-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  flex: none;
  padding: 10px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}
.crumb-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: 1 1 240px;
  min-width: 0;
}
.breadcrumbs {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}
.breadcrumbs::-webkit-scrollbar { display: none; }
.crumb {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 28px;
  max-width: 200px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--r-sm);
  background: transparent;
  color: var(--text-2);
  font-size: 13px;
  font-weight: 500;
}
.crumb:hover:not(:disabled) { background: var(--surface-2); color: var(--text); }
.crumb.current { color: var(--text); font-weight: 600; }
.crumb-sep { color: var(--faint); font-size: 12px; user-select: none; }
.crumb-copy { color: var(--muted); flex: none; }

.toolbar-right {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.search-box {
  position: relative;
  display: flex;
  align-items: center;
  width: 210px;
}
.search-box > .icon-svg {
  position: absolute;
  left: 9px;
  color: var(--muted);
  pointer-events: none;
}
.search-box input {
  width: 100%;
  min-height: 30px;
  padding: 4px 28px 4px 30px;
  border-radius: 999px;
  background: var(--surface-2);
  border-color: transparent;
  font-size: 12.5px;
}
.search-box input:focus {
  background: var(--surface);
  border-color: var(--accent);
}
.search-clear {
  position: absolute;
  right: 3px;
  width: 22px;
  min-height: 22px;
}
.sort-group { display: inline-flex; align-items: center; gap: 3px; }
.sort-select { min-height: 30px; padding: 3px 26px 3px 9px; font-size: 12px; }
.toggle-active { background: var(--accent-soft); color: var(--accent-text); }
.view-switch > button { min-height: 26px; padding: 0 8px; }

.search-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 7px 16px;
  border-bottom: 1px solid var(--border);
  background: var(--accent-softer);
  color: var(--text-2);
  font-size: 12px;
}
.search-strip > span { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }

.batch-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 8px 16px;
  border-bottom: 1px solid color-mix(in srgb, var(--accent) 26%, var(--border));
  background: var(--accent-softer);
  animation: rise-in .14s ease;
}
.batch-left { display: flex; align-items: center; gap: 12px; font-size: 12.5px; }
.batch-count { color: var(--accent-text); }
.batch-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

.drive-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 16px 28px;
  scrollbar-width: thin;
}
.drive-alert { align-items: center; }
.drive-alert-text { flex: 1; min-width: 0; }
.drive-alert-text strong { display: block; margin-bottom: 2px; }
.drive-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 64px 16px;
  color: var(--muted);
  font-size: 13px;
}
.drive-empty {
  display: grid;
  justify-items: center;
  gap: 10px;
  max-width: 420px;
  margin: 48px auto;
  padding: 36px 24px;
  border: 1.5px dashed var(--border-strong);
  border-radius: 16px;
  background: var(--bg);
  text-align: center;
}
.empty-illustration {
  display: grid;
  place-items: center;
  width: 64px;
  height: 64px;
  border-radius: 18px;
  background: var(--surface);
  color: var(--accent);
  box-shadow: var(--sh-sm);
}
.drive-empty strong { font-size: 15px; color: var(--text); }

/* 彩色文件类型图标 */
.file-tile, .grid-icon-badge {
  display: grid;
  place-items: center;
  flex: none;
  border-radius: 9px;
}
.file-tile { width: 34px; height: 34px; }
.grid-icon-badge { width: 56px; height: 56px; border-radius: 14px; }
.tone-folder { background: color-mix(in srgb, #f59e0b 16%, var(--surface)); color: #e59a24; }
.tone-image { background: color-mix(in srgb, #10b981 16%, var(--surface)); color: #28b885; }
.tone-doc { background: color-mix(in srgb, #3b82f6 16%, var(--surface)); color: #5490ff; }
.tone-pdf { background: color-mix(in srgb, #ef4444 16%, var(--surface)); color: #f0655c; }
.tone-sheet { background: color-mix(in srgb, #22c55e 16%, var(--surface)); color: #36c46d; }
.tone-slide { background: color-mix(in srgb, #f97316 16%, var(--surface)); color: #f08238; }
.tone-code { background: color-mix(in srgb, #8b5cf6 16%, var(--surface)); color: #9c7bff; }
.tone-archive { background: color-mix(in srgb, #d97706 16%, var(--surface)); color: #e28d38; }
.tone-video { background: color-mix(in srgb, #a855f7 16%, var(--surface)); color: #b57bff; }
.tone-audio { background: color-mix(in srgb, #ec4899 16%, var(--surface)); color: #f06aa8; }
.tone-other { background: var(--surface-2); color: var(--text-2); }

/* 列表视图 */
.file-list {
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--surface);
  overflow: hidden;
}
.list-head, .list-row {
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr) 96px 150px 156px;
  align-items: center;
  gap: 8px;
  padding: 0 12px;
}
.list-head {
  height: 38px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
  color: var(--muted);
  font-size: 12px;
  font-weight: 600;
}
.sort-head {
  display: inline-flex;
  align-items: center;
  justify-content: flex-start;
  gap: 4px;
  min-height: 28px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 12px;
  font-weight: 600;
}
.sort-head:hover:not(:disabled) { background: transparent; color: var(--text); }
.sort-mark { color: var(--accent); font-size: 11px; }
.file-list-rows {
  box-sizing: border-box;
}
.list-row {
  height: 52px;
  box-sizing: border-box;
  padding-top: 6px;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--border);
  cursor: pointer;
  transition: background .1s;
  contain: layout style;
}
.list-row.has-subpath {
  height: 60px;
}
.list-row:last-child { border-bottom: 0; }
.list-row:hover { background: var(--bg); }
.list-row.selected { background: var(--accent-softer); }
.list-row.active { box-shadow: inset 3px 0 0 var(--accent); }
.col-check { display: grid; place-items: center; }
.col-name { display: flex; align-items: center; gap: 11px; min-width: 0; }
.name-stack { display: grid; gap: 2px; min-width: 0; }
.name-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.item-name { font-size: 13.5px; font-weight: 500; color: var(--text); }
.item-subpath { color: var(--muted); font-family: var(--mono); font-size: 11px; }
.col-size, .col-time {
  color: var(--muted);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.col-ops {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
  opacity: .18;
  transition: opacity .12s;
}
.list-row:hover .col-ops,
.list-row:focus-within .col-ops,
.list-row.selected .col-ops { opacity: 1; }
.list-foot { padding: 10px 14px; border-top: 1px solid var(--border); background: var(--bg); }

/* 网格视图 */
.file-grid-virtual {
  box-sizing: border-box;
}
.file-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
  gap: 12px;
}
.grid-card {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 180px;
  box-sizing: border-box;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface);
  overflow: hidden;
  cursor: pointer;
  transition: border-color .14s, box-shadow .14s;
  contain: layout paint style;
}
.grid-foot {
  margin-top: 12px;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
}
.grid-card:hover {
  border-color: var(--border-strong);
  box-shadow: var(--sh-sm);
}
.grid-card.selected, .grid-card.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px var(--accent-ring);
}
.grid-card-top {
  position: absolute;
  top: 8px;
  left: 8px;
  right: 8px;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  pointer-events: none;
}
.grid-card-top > * { pointer-events: auto; }
.grid-check { opacity: 0; transition: opacity .12s; }
.grid-quick {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--r-md);
  background: rgb(255 255 255 / 92%);
  box-shadow: var(--sh-xs);
  opacity: 0;
  transition: opacity .12s;
}
.grid-card:hover .grid-check,
.grid-card:hover .grid-quick,
.grid-card.selected .grid-check,
.grid-card:focus-within .grid-check,
.grid-card:focus-within .grid-quick { opacity: 1; }

.grid-thumb {
  position: relative;
  display: grid;
  place-items: center;
  height: 112px;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  overflow: hidden;
}
.grid-img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.grid-ext-tag {
  position: absolute;
  right: 8px;
  bottom: 6px;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgb(255 255 255 / 88%);
  color: var(--text-2);
  font-family: var(--mono);
  font-size: 10px;
  font-weight: 600;
}
.grid-meta { flex: 1; min-height: 0; display: grid; align-content: center; gap: 4px; padding: 10px 11px 11px; }
.grid-name { font-size: 13px; font-weight: 600; color: var(--text); }
.grid-sub {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  color: var(--muted);
  font-size: 11px;
}
.grid-time { flex: none; font-size: 10.5px; }

/* 拖拽遮罩 */
.drop-overlay {
  position: absolute;
  inset: 10px;
  z-index: 30;
  display: grid;
  place-items: center;
  border: 2px dashed var(--accent);
  border-radius: 14px;
  background: rgb(235 241 255 / 86%);
  backdrop-filter: blur(4px);
  pointer-events: none;
  animation: fade-in .12s ease;
}
.drop-card {
  display: grid;
  justify-items: center;
  gap: 8px;
  padding: 24px 32px;
  border-radius: 14px;
  background: var(--surface);
  box-shadow: var(--sh-lg);
  text-align: center;
}
.drop-icon {
  display: grid;
  place-items: center;
  width: 56px;
  height: 56px;
  border-radius: 50%;
  background: var(--accent-soft);
  color: var(--accent);
}
.drop-card strong { font-size: 15px; }
.drop-card span { color: var(--muted); font-size: 12px; }

/* 上传浮窗 */
.upload-dock {
  position: absolute;
  right: 16px;
  bottom: 16px;
  z-index: 25;
  width: min(360px, calc(100% - 32px));
  border: 1px solid var(--border);
  border-radius: var(--r-lg);
  background: var(--surface);
  box-shadow: var(--sh-lg);
  overflow: hidden;
  animation: rise-in .16s ease;
}
.upload-dock-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px 8px 14px;
  background: var(--bg);
  border-bottom: 1px solid var(--border);
  font-size: 12.5px;
}
.upload-dock-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: none;
}
.upload-progress { height: 3px; background: var(--surface-3); }
.upload-progress-bar { height: 100%; background: var(--accent); transition: width .2s ease; }
.upload-list {
  max-height: 220px;
  overflow-y: auto;
  margin: 0;
  padding: 6px 10px;
  list-style: none;
  display: grid;
  gap: 6px;
}
.upload-list li {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12px;
}
.upload-state { display: grid; place-items: center; width: 16px; flex: none; color: var(--muted); }
.upload-list li.status-done .upload-state { color: var(--ok); }
.upload-list li.status-error .upload-state { color: var(--danger); }
.upload-name { flex: 1; min-width: 0; }
.upload-info { flex: none; color: var(--muted); font-size: 11px; max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.upload-list li.status-error .upload-info { color: var(--danger); }

/* 预览 / 编辑抽屉 */
.drawer-backdrop {
  position: fixed;
  inset: 0;
  z-index: 50;
  display: flex;
  justify-content: flex-end;
  background: rgb(15 20 30 / 34%);
  animation: fade-in .14s ease;
}
.preview-drawer {
  display: flex;
  flex-direction: column;
  width: min(760px, 95vw);
  height: 100%;
  background: var(--surface);
  box-shadow: var(--sh-lg);
}
.drawer-head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border);
}
.drawer-title { display: grid; gap: 2px; flex: 1; min-width: 0; }
.drawer-title h3 { font-size: 15px; }
.drawer-sub {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  color: var(--muted);
  font-size: 11.5px;
}
.drawer-actions { display: flex; align-items: center; gap: 4px; flex: none; }
.drawer-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  flex: none;
  padding: 8px 14px;
  border-bottom: 1px solid var(--border);
  background: var(--bg);
}
.dirty-dot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-left: 4px;
  border-radius: 50%;
  background: var(--warn);
}
.drawer-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
}
.preview-error { margin: 16px; }
.media-stage {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 24px;
  background: var(--bg);
}
.image-stage img {
  max-width: 100%;
  max-height: calc(100vh - 180px);
  border-radius: var(--r-md);
  border: 1px solid var(--border);
  background: repeating-conic-gradient(var(--checker-a, #eceef2) 0 25%, var(--checker-b, #ffffff) 0 50%) 50% / 16px 16px;
  box-shadow: var(--sh-sm);
}
.video-player { max-width: 100%; max-height: 75vh; border-radius: var(--r-md); background: #000; }
.audio-stage { gap: 12px; }
.audio-player { width: min(440px, 100%); }
.pdf-frame { flex: 1; width: 100%; border: 0; min-height: 480px; }
.binary-stage {
  flex: 1;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 12px;
  padding: 32px;
  text-align: center;
}
.editor-wrap { flex: 1; display: flex; padding: 12px; background: var(--bg); }
.code-editor {
  flex: 1;
  width: 100%;
  min-height: 360px;
  padding: 14px;
  border-radius: var(--r-md);
  font-family: var(--mono);
  font-size: 13px;
  line-height: 1.6;
  resize: none;
  tab-size: 2;
}
.md-preview { padding: 20px 24px; }
.code-viewer {
  flex: 1;
  margin: 0;
  padding: 16px 20px;
  background: var(--bg-code, #fafbfc);
  color: var(--text);
  font-family: var(--mono);
  font-size: 12.5px;
  line-height: 1.65;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  tab-size: 2;
}

/* 弹窗 */
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 55;
  display: grid;
  place-items: center;
  padding: 16px;
  background: rgb(15 20 30 / 40%);
  animation: fade-in .12s ease;
}
.modal-card {
  display: flex;
  flex-direction: column;
  width: min(440px, 100%);
  max-height: 86vh;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--surface);
  box-shadow: var(--sh-lg);
  overflow: hidden;
  animation: rise-in .14s ease;
}
.modal-card.wide { width: min(540px, 100%); }
.modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px 12px 18px;
  border-bottom: 1px solid var(--border);
}
.modal-head h3 { font-size: 15px; }
.modal-body {
  display: grid;
  gap: 12px;
  padding: 16px 18px;
  overflow-y: auto;
}
.modal-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  padding: 10px 18px;
  border-top: 1px solid var(--border);
  background: var(--bg);
}
.picker-crumbs {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 2px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--bg);
}
.picker-list {
  display: grid;
  align-content: start;
  min-height: 160px;
  max-height: 260px;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
}
.picker-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 36px 12px;
}
.picker-row {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  width: 100%;
  min-height: 38px;
  padding: 6px 12px;
  border: 0;
  border-bottom: 1px solid var(--border);
  border-radius: 0;
  background: var(--surface);
  text-align: left;
}
.picker-row:last-child { border-bottom: 0; }
.picker-row:hover { background: var(--bg); }
.picker-folder-icon { color: #d4820a; }
.picker-arrow { margin-left: auto; color: var(--faint); }
.delete-list {
  margin: 0;
  padding: 8px 10px;
  list-style: none;
  display: grid;
  gap: 6px;
  border: 1px solid var(--border);
  border-radius: var(--r-md);
  background: var(--bg);
  font-size: 12.5px;
}
.delete-list li { display: flex; align-items: center; gap: 8px; min-width: 0; }

/* 我的网页预览 */
.preview-crumb-bar {
  gap: 10px;
}
.preview-section-title {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 13.5px;
  color: var(--text);
}
.preview-section-title .icon-svg { color: var(--accent); }
.preview-section-pill {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 9px;
}
.preview-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 310px), 1fr));
  gap: 14px;
}
.preview-card {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--border);
  border-radius: 13px;
  background: var(--surface);
  transition: border-color .14s, box-shadow .14s;
}
.preview-card:hover {
  border-color: var(--border-strong);
  box-shadow: var(--sh-sm);
}
.preview-card-head {
  display: flex;
  align-items: flex-start;
  gap: 11px;
  min-width: 0;
}
.preview-card-title-wrap {
  display: grid;
  gap: 4px;
  flex: 1;
  min-width: 0;
}
.preview-title-line {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}
.preview-card-title {
  font-size: 14px;
  line-height: 1.4;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.preview-card-foot {
  display: grid;
  gap: 10px;
  margin-top: auto;
  min-width: 0;
}
.preview-version-bar {
  display: grid;
  gap: 4px;
  min-width: 0;
}
.version-label {
  display: grid;
  gap: 5px;
  min-width: 0;
  font-size: 11.5px;
  color: var(--muted);
}
.version-select {
  width: 100%;
  min-width: 0;
  max-width: 100%;
  min-height: 32px;
  padding: 4px 30px 4px 10px;
  font-size: 12px;
  background-color: var(--bg);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.preview-card-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  color: var(--muted);
  font-size: 11.5px;
}
.preview-task-note {
  padding: 6px 9px;
  border-radius: var(--r-sm);
  background: var(--bg);
  color: var(--text-2);
  font-size: 12px;
}
.preview-stats-row {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}
.preview-card-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.preview-open-btn {
  border-color: var(--accent);
  background: var(--accent);
  color: #fff;
}
.preview-open-btn:hover {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
  color: #fff;
}
.preview-del-btn { margin-left: auto; }

/* 响应式 */
@media (max-width: 960px) {
  .drive-layout { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
  .drive-rail {
    flex-direction: row;
    align-items: center;
    gap: 6px;
    padding: 8px 12px;
    overflow-x: auto;
    overflow-y: hidden;
    border-right: 0;
    border-bottom: 1px solid var(--border);
    background: var(--surface);
    scrollbar-width: none;
  }
  .drive-rail::-webkit-scrollbar { display: none; }
  .rail-group { display: flex; align-items: center; gap: 4px; flex: none; }
  .rail-title, .rail-summary { display: none; }
  .rail-item {
    width: auto;
    flex: none;
    min-height: 30px;
    padding: 0 10px;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--surface);
    font-size: 12px;
  }
  .rail-item.selected {
    border-color: var(--accent);
    background: var(--accent-soft);
    color: var(--accent-text);
    box-shadow: none;
  }
  .list-head, .list-row { grid-template-columns: 32px minmax(0, 1fr) 80px 120px; }
  .col-time { display: none; }
  .col-ops { opacity: 1; }
}
@media (max-width: 767px) {
  .preview-section-pill { display: none; }
}
@media (max-width: 640px) {
  .drive-toolbar { padding: 8px 12px; }
  .search-box { width: 100%; order: 3; }
  .toolbar-right { width: 100%; justify-content: space-between; }
  .drive-body { padding: 10px 12px 24px; }
  .list-head, .list-row { grid-template-columns: 28px minmax(0, 1fr) 92px; padding: 0 8px; }
  .col-size { display: none; }
  .file-grid { grid-template-columns: repeat(auto-fill, minmax(140px, 1fr)); gap: 8px; }
  .grid-check, .grid-quick { opacity: 1; }
}
</style>
