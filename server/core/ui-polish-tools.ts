// Tool schema definitions for the dedicated `ui_*` tools (`ui_polish_agent` gets all 7;
// `browser_agent` gets read-only `ui_capture_element` + `ui_sample_pixels` for lossless canvas/chart inspection).
import type { Tool } from "./provider";
import type { Obj } from "./util";

export const UI_POLISH_READONLY_TOOLS = new Set([
  "ui_capture_element",
  "ui_sample_pixels",
]);

const cropSchema = (description: string): Obj => ({
  type: "object",
  description,
  properties: {
    x: { type: "integer", minimum: 0 },
    y: { type: "integer", minimum: 0 },
    width: { type: "integer", minimum: 1 },
    height: { type: "integer", minimum: 1 },
  },
  required: ["x", "y", "width", "height"],
  additionalProperties: false,
});

export const UI_POLISH_TOOL_DEFINITIONS: Tool[] = [
  {
    name: "ui_capture_element",
    description:
      "通过 CDP DOM.querySelectorAll（自动优先命中首个可见元素，跳过隐藏/0x0 容器）+ Page.captureScreenshot(format=png, fromSurface=true, clip) 截取目标容器或跨域 Canvas/ECharts 的无损 PNG 高清图（不受 cross-origin SecurityError 限制，也不走 0.7333x JPEG 降采样）；图片直接落盘到当前任务可共享目录 `/api/files/...`，并返回精确 CSS 坐标与缩放倍率。",
    parameters: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          minLength: 1,
          description: "目标容器 CSS 选择器（如 '.game-selector-panel'、'[_echarts_instance_]'、'canvas'），或填 'viewport' 截取无损视口图",
        },
        tab: { type: "string", description: "可选：目标标签页 tabTag，省略使用当前活跃标签" },
        index: { type: "integer", minimum: 0, description: "可选：当 selector 命中多个元素时取第几个匹配项（0-based，默认 0；与 visibleOnly 配合时为第 index 个可见元素）" },
        visibleOnly: { type: "boolean", description: "可选：是否自动过滤宽高为 0 或隐藏的匹配项，默认 true" },
        scale: { type: "number", minimum: 1, maximum: 3, description: "可选：缩放倍率，默认 2（匹配 Figma 2x）" },
        padding: { type: "integer", minimum: 0, maximum: 200, description: "可选：容器外扩留白（CSS px），默认 0" },
        hideCursor: { type: "boolean", description: "可选：截屏前隐藏虚拟鼠标指针，默认 true" },
        scrollIntoView: { type: "boolean", description: "可选：截屏前滚动元素到可视区域，默认 true" },
        captureBeyondViewport: { type: "boolean", description: "可选：允许截取超出当前视口高度的完整元素，默认 true" },
      },
      required: ["selector"],
      additionalProperties: false,
    },
  },
  {
    name: "ui_sample_pixels",
    description:
      "在 Vega 宿主侧用内置 sharp 对页面元素/跨域 Canvas/ECharts（经 CDP Page.captureScreenshot 无损 PNG 合成层截取，彻底规避 canvas.getImageData() SecurityError 与 bash 文件权限问题）或已有截图引用做精确像素与色彩采样：支持单点精确 RGBA/Hex 采样（points）、子区域均值/主色调 Top-K 调色板与非背景像素占比（rects / nonBackgroundRatio），以及传 selector 时的整元素主色与填充率汇总。",
    parameters: {
      type: "object",
      properties: {
        selector: {
          type: "string",
          minLength: 1,
          description: "可选（与 image 二选一）：通过 CDP 实时截取的目标元素 CSS 选择器（如 '[_echarts_instance_]'、'canvas'）或 'viewport'",
        },
        image: {
          type: "string",
          minLength: 1,
          description: "可选（与 selector 二选一）：已有截图引用（支持 /api/files/...、/api/blobs/...、sqlite:blob/... 或工作区绝对路径）",
        },
        tab: { type: "string", description: "可选（配合 selector）：目标标签页 tabTag，省略使用当前活跃标签" },
        index: { type: "integer", minimum: 0, description: "可选（配合 selector）：多匹配时取第 index 个元素（0-based，默认 0）" },
        visibleOnly: { type: "boolean", description: "可选（配合 selector）：是否跳过隐藏或 0x0 匹配元素，默认 true" },
        scale: { type: "number", minimum: 1, maximum: 3, description: "可选（配合 selector）：截屏缩放倍率，默认 1（1:1 CSS 像素，速度快）" },
        padding: { type: "integer", minimum: 0, maximum: 200, description: "可选（配合 selector）：容器外扩留白（CSS px），默认 0" },
        hideCursor: { type: "boolean", description: "可选（配合 selector）：截屏前隐藏虚拟鼠标指针，默认 true" },
        scrollIntoView: { type: "boolean", description: "可选（配合 selector）：截屏前滚动元素到可视区域，默认 true" },
        captureBeyondViewport: { type: "boolean", description: "可选（配合 selector）：允许截取超出视口的完整元素，默认 true" },
        saveCapture: { type: "boolean", description: "可选（配合 selector）：是否同时将本次无损 PNG 落盘并返回 path/url，默认 false" },
        coordinateSpace: {
          type: "string",
          enum: ["auto", "css", "pixel", "normalized"],
          description: "可选：points/rects 坐标系，默认 auto（小数 0..1 按归一化比例，其余按元素相对 CSS/像素坐标）",
        },
        points: {
          type: "array",
          minItems: 1,
          maxItems: 64,
          description: "可选：要精确读取 { r, g, b, a, hex } 的采样点列表（元素相对 CSS/像素坐标或 0..1 归一化坐标）",
          items: {
            type: "object",
            properties: {
              x: { type: "number", minimum: 0 },
              y: { type: "number", minimum: 0 },
              label: { type: "string", maxLength: 80 },
            },
            required: ["x", "y"],
            additionalProperties: false,
          },
        },
        rects: {
          type: "array",
          minItems: 1,
          maxItems: 32,
          description: "可选：要统计均值 RGB/Hex、Top-K 主色调与非背景占比（nonBackgroundRatio）的子区域列表",
          items: {
            type: "object",
            properties: {
              x: { type: "number", minimum: 0 },
              y: { type: "number", minimum: 0 },
              width: { type: "number", exclusiveMinimum: 0 },
              height: { type: "number", exclusiveMinimum: 0 },
              label: { type: "string", maxLength: 80 },
              backgroundHex: { type: "string", minLength: 4, maxLength: 32, description: "可选：覆盖该区域的背景参考色（如 #ffffff）" },
            },
            required: ["x", "y", "width", "height"],
            additionalProperties: false,
          },
        },
        topK: { type: "integer", minimum: 1, maximum: 20, description: "可选：返回前 K 个主色调，默认 8" },
        quantizeStep: { type: "integer", minimum: 1, maximum: 64, description: "可选：主色直方图量化步长（越小越精细），默认 8" },
        backgroundHex: { type: "string", minLength: 4, maxLength: 32, description: "可选：参考背景色（如 '#ffffff'），省略时自动取四角像素中位数作为背景色" },
        backgroundTolerance: { type: "integer", minimum: 0, maximum: 128, description: "可选：判定非背景像素的单通道色差阈值，默认 18" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ui_visual_diff",
    description:
      "在 Vega 宿主侧用内置 sharp 对设计稿与实测截图做 1:1 对齐与抗文案差异视觉比对（彻底避免 bash 沙箱 Permission denied）。自动生成并排对比图（sideBySide）、50% 半透明叠图（onionSkin）和差异热区图（diffHeatmap）直存 `/api/files/...`，并输出 Sobel 边缘相似度、结构 SSIM、色彩直方图偏差、1D 偏移量估计（dx/dy px）与 Top-K 偏差热区坐标，避免设计稿与测试数据文字不同导致的逐像素误报。",
    parameters: {
      type: "object",
      properties: {
        design: {
          type: "string",
          minLength: 1,
          description: "设计稿图片引用：支持工作区/本机绝对路径、/api/files/...、/api/blobs/... 或 sqlite:blob/...",
        },
        actual: {
          type: "string",
          minLength: 1,
          description: "页面实测截图引用（如 ui_capture_element 或 browser_view 返回的 path 或 url）",
        },
        designCrop: cropSchema("可选：裁切设计稿像素区域（去除 Figma 外阴影或画布留白）"),
        actualCrop: cropSchema("可选：裁切实测截图像素区域"),
        alignMode: {
          type: "string",
          enum: ["resize_design_to_actual", "resize_actual_to_design", "pad_top_left", "exact"],
          description: "可选：尺寸对齐方式，默认 resize_design_to_actual（保持浏览器像素坐标系 1:1）",
        },
        pixelThreshold: { type: "integer", minimum: 1, maximum: 128, description: "可选：单通道色差阈值，默认 16" },
        gridCols: { type: "integer", minimum: 2, maximum: 16, description: "可选：热区聚类网格列数，默认 6" },
        gridRows: { type: "integer", minimum: 2, maximum: 16, description: "可选：热区聚类网格行数，默认 6" },
        topK: { type: "integer", minimum: 1, maximum: 12, description: "可选：返回前 K 个偏差热区，默认 5" },
        regions: {
          type: "array",
          maxItems: 20,
          description: "可选：自定义命名的子区块坐标（支持像素坐标或 0..1 归一化坐标），输出每区块独立指标",
          items: {
            type: "object",
            properties: {
              name: { type: "string", minLength: 1, maxLength: 80 },
              x: { type: "number", minimum: 0 },
              y: { type: "number", minimum: 0 },
              width: { type: "number", exclusiveMinimum: 0 },
              height: { type: "number", exclusiveMinimum: 0 },
            },
            required: ["name", "x", "y", "width", "height"],
            additionalProperties: false,
          },
        },
        outputs: {
          type: "array",
          minItems: 1,
          maxItems: 3,
          description: "可选：要生成的对比图类型，默认生成 ['sideBySide', 'onionSkin', 'diffHeatmap'] 落盘且默认仅向模型上下文附加 1 张 sideBySide；显式指定时按所选附加",
          items: { type: "string", enum: ["sideBySide", "onionSkin", "diffHeatmap"] },
        },
      },
      required: ["design", "actual"],
      additionalProperties: false,
    },
  },
  {
    name: "ui_style_patch",
    description:
      "秒级 Live CSS/SCSS 热注入与安全回滚：修改本地 .scss/.css 后直接编译并经 CDP CSS.createStyleSheet/setStyleSheetText（或 style 标签）实时作用于当前 dev 页面，无需 push 等 20 分钟 CI。支持 op='apply'|'clear'|'list'；阶段退出时宿主自动兜底清理所有补丁，真包验收前须主动 clear 避免假阳性。",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["apply", "clear", "list"], description: "操作类型：apply 热注入/更新、clear 清理回滚、list 查看当前活跃补丁" },
        tab: { type: "string", description: "可选：目标标签页 tabTag" },
        patchId: { type: "string", maxLength: 64, description: "可选：补丁标识，默认 'default'；clear 时省略则清空当前会话该标签的全部补丁" },
        css: { type: "string", description: "apply 时可直接传入 CSS 文本" },
        scssPath: { type: "string", description: "apply 时可传本地 .scss/.sass/.css 文件绝对路径，宿主自动调用项目 sass 编译并反馈精确报错行号" },
        loadPaths: {
          type: "array",
          maxItems: 10,
          items: { type: "string" },
          description: "可选：额外的 Sass --load-path 目录列表",
        },
        mode: {
          type: "string",
          enum: ["cdp_stylesheet", "style_tag"],
          description: "可选：注入方式，默认 cdp_stylesheet（失败自动降级为 style_tag）",
        },
      },
      required: ["op"],
      additionalProperties: false,
    },
  },
  {
    name: "ui_inspect_styles",
    description:
      "样式级联归因 + 自动布局体检（支持单选择器 `selector` 或批量 `selectors` 一次测量多个同页元素，避免连发多条请求压垮重页面）。批量 `selectors` 默认 `includeCascade: false`（零 DOM/CSS 调试域单次轻量探测），单选择器 `selector` 默认 `includeCascade: true`（返回 CSS.getMatchedStylesForNode 级联胜出归因，内联样式写死直接标 blockedByInline/INLINE_STYLE_BLOCKED，结束后立即释放调试域）；`includeHealthAudit: true`（默认）附带遮挡检测、溢出、祖先 transform/overflow 影响链与虚拟列表/内联 SVG/body Portal 硬墙预警。",
    parameters: {
      type: "object",
      properties: {
        selector: { type: "string", minLength: 1, description: "要审计的单个目标元素 CSS 选择器（与 selectors 二选一）" },
        selectors: {
          type: "array",
          minItems: 1,
          maxItems: 20,
          items: { type: "string", minLength: 1 },
          description: "可选：批量审计多个 CSS 选择器（1–20 个），同页测多行/多子元素时优先一次传入（默认关闭级联以保持极速）",
        },
        tab: { type: "string", description: "可选：目标标签页 tabTag" },
        relativeTo: { type: "string", description: "可选：参考父容器选择器（如整个弹窗面板），返回相对原点的 relativeRect" },
        properties: {
          type: "array",
          maxItems: 80,
          items: { type: "string" },
          description: "可选：指定要审计的 CSS 属性列表，省略时使用默认布局+排版+视觉完整集合",
        },
        includeCascade: { type: "boolean", description: "可选：是否返回 CSS.getMatchedStylesForNode 级联归因；单选择器默认 true，批量 selectors 默认 false（显式传 true 均可开启）" },
        includeHealthAudit: { type: "boolean", description: "可选：是否运行遮挡/溢出/祖先链/硬墙自动体检，默认 true" },
        maxChildren: { type: "integer", minimum: 1, maximum: 100, description: "可选：容器内体检最大扫描节点数，默认 40" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ui_spec_check",
    description:
      "Design Spec JSON / Figma 节点树自动断言与开工前硬墙预检（Pre-flight）。将设计目标（几何尺寸、相对坐标、字号/字重/行高/精确色值/圆角/内边距、可见性、无横向溢出、元素数量）与页面实测值逐项机器断言，输出 [PASS] / [FAIL] / [BLOCKED_BY_INLINE_STYLE] / [BLOCKED_BY_HARD_WALL] 清单与 Markdown 对照表草稿。支持 mode='preflight' 在写 CSS 前第一时间发现不可达硬墙。",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["assert", "preflight"], description: "模式：assert 逐项验收（默认）、preflight 开工前硬墙预检" },
        tab: { type: "string", description: "可选：目标标签页 tabTag" },
        rootSelector: { type: "string", description: "可选：基准容器选择器，用于计算相对坐标 (x, y)" },
        tolerancePx: { type: "number", minimum: 0, maximum: 20, description: "可选：默认像素容差，默认 1" },
        spec: {
          type: "object",
          description: "结构化 Design Spec JSON（与 figmaNodes 二选一）",
          properties: {
            version: { type: "string" },
            name: { type: "string" },
            rootSelector: { type: "string" },
            tolerancePx: { type: "number", minimum: 0, maximum: 20 },
            colorTolerance: { type: "integer", minimum: 0, maximum: 64 },
            items: {
              type: "array",
              minItems: 1,
              maxItems: 40,
              items: {
                type: "object",
                properties: {
                  id: { type: "string", minLength: 1 },
                  selector: { type: "string", minLength: 1 },
                  label: { type: "string" },
                  box: {
                    type: "object",
                    properties: {
                      x: { type: "number" },
                      y: { type: "number" },
                      width: { type: "number" },
                      height: { type: "number" },
                      tolerancePx: { type: "number", minimum: 0, maximum: 20 },
                    },
                    additionalProperties: false,
                  },
                  styles: { type: "object", additionalProperties: { type: ["string", "number"] } },
                  colorTolerance: { type: "integer", minimum: 0, maximum: 64 },
                  mustBeVisible: { type: "boolean" },
                  noOverflowX: { type: "boolean" },
                  noOverflowY: { type: "boolean" },
                  count: { type: "integer", minimum: 0 },
                  minCount: { type: "integer", minimum: 0 },
                  maxCount: { type: "integer", minimum: 0 },
                },
                required: ["id", "selector"],
                additionalProperties: false,
              },
            },
          },
          required: ["items"],
          additionalProperties: false,
        },
        figmaNodes: {
          type: "object",
          description: "可选：直接传入 Figma MCP/REST 返回的节点树 JSON，自动解析为可执行 Design Spec 并检测隐藏图层/越界陷阱（需配合 selectorMap）",
        },
        selectorMap: {
          type: "object",
          description: "可选：Figma 节点 ID 或节点名称到页面 CSS 选择器的映射表，例如 {\"SearchBar\": \".search-input\"}",
          additionalProperties: { type: "string" },
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ui_snapshot_sandbox",
    description:
      "重页面离线 DOM+CSS+静态资源快照沙箱（完整版）：从已登录 dev 页面一键抓取当前渲染态 DOM（保留祖先壳层以保证 CSS 选择器 100% 命中）+ 全部样式表（含跨域 CSS 与 adoptedStyleSheets）+ 图片/字体离线缓存 + 冻结 Canvas 为静态 PNG，剥离重业务 JS 脚本后托管到本地回环/鉴权沙箱服务。让你在零主线程阻塞、CDP 永不超时、100ms 刷新的离线沙箱里调平全部像素（op='patch' 热更新 patch.css），最后切回真 dev 页面做交互复测。",
    parameters: {
      type: "object",
      properties: {
        op: { type: "string", enum: ["capture", "open", "patch", "list", "delete"], description: "操作类型：capture 抓取快照、open 新开沙箱标签、patch 更新沙箱样式、list 列出已有快照、delete 删除快照" },
        tab: { type: "string", description: "可选：capture 时为源页面标签，patch 时为已打开的沙箱标签" },
        selector: { type: "string", description: "可选（capture）：仅抓取目标容器子树并保留到 body 的祖先壳层；省略则抓取完整页面" },
        name: { type: "string", maxLength: 80, description: "可选（capture）：快照状态名称，如 'panel-open' / 'empty-state'" },
        stripHeavy: { type: "boolean", description: "可选（capture）：是否剥离 script/iframe 等重脚本，默认 true" },
        freezeCanvases: { type: "boolean", description: "可选（capture）：是否把页面 Canvas/ECharts 冻结为静态图片，默认 true" },
        open: { type: "boolean", description: "可选（capture）：抓取后是否自动在新标签页打开沙箱，默认 true" },
        matchViewport: { type: "boolean", description: "可选（capture/open）：打开沙箱标签时是否匹配源页面视口宽高，默认 true" },
        snapshotId: { type: "string", description: "open / patch / delete 时必填：快照 ID（sb-...）" },
        css: { type: "string", description: "patch 时直接写入沙箱 patch.css 的 CSS 字符串" },
        scssPath: { type: "string", description: "patch 时编译并写入沙箱 patch.css 的本地 .scss/.sass/.css 绝对路径" },
        loadPaths: {
          type: "array",
          maxItems: 10,
          items: { type: "string" },
          description: "可选（patch）：额外 Sass --load-path 目录",
        },
      },
      required: ["op"],
      additionalProperties: false,
    },
  },
];

export const UI_POLISH_READONLY_TOOL_DEFINITIONS: Tool[] = UI_POLISH_TOOL_DEFINITIONS.filter((tool) =>
  UI_POLISH_READONLY_TOOLS.has(tool.name),
);
