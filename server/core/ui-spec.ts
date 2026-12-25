// Pure Figma -> Executable Design Spec JSON parser, CSS value normalizer,
// assertion evaluator, pre-flight hard-wall classifier, and Markdown report builder.
import { assert, type Obj } from "./util";

export type RgbaColor = { r: number; g: number; b: number; a: number };

export type DesignSpecBox = {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  tolerancePx?: number;
};

export type DesignSpecItem = {
  id: string;
  selector: string;
  label?: string;
  box?: DesignSpecBox;
  styles?: Record<string, string | number>;
  colorTolerance?: number;
  mustBeVisible?: boolean;
  noOverflowX?: boolean;
  noOverflowY?: boolean;
  count?: number;
  minCount?: number;
  maxCount?: number;
};

export type DesignSpec = {
  version?: string;
  name?: string;
  rootSelector?: string;
  tolerancePx?: number;
  colorTolerance?: number;
  items: DesignSpecItem[];
};

export type ObservedElementSpecData = {
  found: boolean;
  matchCount: number;
  matchedIndex?: number;
  rect?: { x: number; y: number; width: number; height: number };
  relativeRect?: { x: number; y: number; width: number; height: number };
  relativeToFound?: boolean;
  computedStyles?: Record<string, string>;
  inlineStyles?: Record<string, string>;
  cascadeWinners?: Record<string, { source: string; selector?: string; important?: boolean; blockedByInline?: boolean; sourceUrl?: string }>;
  visible?: boolean;
  occludedRatio?: number;
  occludedBy?: string;
  occlusionUnverifiedReason?: string;
  overflowX?: { overflow: boolean; scrollWidth: number; clientWidth: number };
  overflowY?: { overflow: boolean; scrollHeight: number; clientHeight: number };
  healthAuditSkipped?: string;
  hardWalls?: { kind: string; detail: string; property?: string; recommendation?: string }[];
};

export type SpecAssertionStatus = "PASS" | "FAIL" | "BLOCKED_BY_INLINE_STYLE" | "BLOCKED_BY_HARD_WALL" | "MISSING";

export type SpecAssertionEntry = {
  itemId: string;
  selector: string;
  property: string;
  expected: string;
  actual: string;
  status: SpecAssertionStatus;
  reason?: string;
  blocker?: string;
};

export type PreflightHardWall = {
  itemId: string;
  selector: string;
  kind: string;
  property?: string;
  detail: string;
  recommendation: string;
};

export type SpecEvaluationResult = {
  mode: "assert" | "preflight";
  summary: {
    total: number;
    passed: number;
    failed: number;
    blocked: number;
    missing: number;
    allPassed: boolean;
  };
  assertions: SpecAssertionEntry[];
  lines: string[];
  preflight?: {
    reachableCount: number;
    hardWallCount: number;
    hardWalls: PreflightHardWall[];
    warnings: string[];
  };
  markdown: string;
};

const NAMED_COLORS: Record<string, RgbaColor> = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  red: { r: 255, g: 0, b: 0, a: 1 },
  green: { r: 0, g: 128, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 255, a: 1 },
  gray: { r: 128, g: 128, b: 128, a: 1 },
  grey: { r: 128, g: 128, b: 128, a: 1 },
};

const FONT_WEIGHT_MAP: Record<string, number> = {
  thin: 100,
  hairline: 100,
  extralight: 200,
  ultralight: 200,
  light: 300,
  normal: 400,
  regular: 400,
  medium: 500,
  semibold: 600,
  demibold: 600,
  bold: 700,
  extrabold: 800,
  ultrabold: 800,
  black: 900,
  heavy: 900,
};

export function toKebabCase(prop: string): string {
  const trimmed = prop.trim();
  if (trimmed.startsWith("--")) return trimmed;
  return trimmed.replace(/[A-Z]/g, (ch) => "-" + ch.toLowerCase());
}

export function parseCssColor(raw: unknown): RgbaColor | undefined {
  if (raw && typeof raw === "object") {
    const obj = raw as Obj;
    if (typeof obj.r === "number" && typeof obj.g === "number" && typeof obj.b === "number") {
      // Figma uses 0..1 floats; CSS objects may use 0..255.
      const scale = obj.r <= 1 && obj.g <= 1 && obj.b <= 1 ? 255 : 1;
      return {
        r: Math.round(Math.max(0, Math.min(255, obj.r * scale))),
        g: Math.round(Math.max(0, Math.min(255, obj.g * scale))),
        b: Math.round(Math.max(0, Math.min(255, obj.b * scale))),
        a: typeof obj.a === "number" ? Math.max(0, Math.min(1, obj.a)) : 1,
      };
    }
    return undefined;
  }
  const str = String(raw ?? "").trim().toLowerCase();
  if (!str) return undefined;
  if (NAMED_COLORS[str]) return { ...NAMED_COLORS[str] };
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(str);
  if (hex) {
    const h = hex[1];
    if (h.length === 3 || h.length === 4) {
      return {
        r: parseInt(h[0] + h[0], 16),
        g: parseInt(h[1] + h[1], 16),
        b: parseInt(h[2] + h[2], 16),
        a: h.length === 4 ? parseInt(h[3] + h[3], 16) / 255 : 1,
      };
    }
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }
  const rgb = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/.exec(str);
  if (rgb) {
    let a = 1;
    if (rgb[4] !== undefined) {
      a = rgb[4].endsWith("%") ? parseFloat(rgb[4]) / 100 : parseFloat(rgb[4]);
    }
    return {
      r: Math.round(Math.max(0, Math.min(255, parseFloat(rgb[1])))),
      g: Math.round(Math.max(0, Math.min(255, parseFloat(rgb[2])))),
      b: Math.round(Math.max(0, Math.min(255, parseFloat(rgb[3])))),
      a: Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1,
    };
  }
  return undefined;
}

export function formatHexColor(c: RgbaColor): string {
  const hex2 = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  if (c.a >= 0.995) return `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;
  return `rgba(${Math.round(c.r)}, ${Math.round(c.g)}, ${Math.round(c.b)}, ${Math.round(c.a * 100) / 100})`;
}

export function parsePxNumber(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const str = String(raw ?? "").trim().toLowerCase();
  if (!str) return undefined;
  if (str === "0") return 0;
  const m = /^(-?\d+(?:\.\d+)?)px$/.exec(str);
  if (m) return parseFloat(m[1]);
  const num = /^-?\d+(?:\.\d+)?$/.exec(str);
  if (num) return parseFloat(num[0]);
  return undefined;
}

function parseFontWeight(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return undefined;
  if (/^\d+$/.test(s)) return Number(s);
  return FONT_WEIGHT_MAP[s.replace(/[\s_-]+/g, "")];
}

const COLOR_PROPS = new Set([
  "color",
  "background-color",
  "border-color",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "outline-color",
  "fill",
  "stroke",
  "caret-color",
]);

const LENGTH_PROPS = new Set([
  "width",
  "height",
  "min-width",
  "max-width",
  "min-height",
  "max-height",
  "font-size",
  "line-height",
  "letter-spacing",
  "border-radius",
  "border-top-left-radius",
  "border-top-right-radius",
  "border-bottom-left-radius",
  "border-bottom-right-radius",
  "border-width",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "gap",
  "row-gap",
  "column-gap",
  "top",
  "right",
  "bottom",
  "left",
]);

const BOX_SHORTHAND_PROPS = new Set([
  "padding",
  "margin",
  "border-width",
  "border-radius",
  "inset",
]);

function parsePxTokens(raw: unknown, maxTokens: number): number[] | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) return [raw];
  const str = String(raw ?? "").trim();
  if (!str || str.includes("/")) return undefined;
  const parts = str.split(/\s+/).filter(Boolean);
  if (!parts.length || parts.length > maxTokens) return undefined;
  const nums: number[] = [];
  for (const part of parts) {
    const n = parsePxNumber(part);
    if (n === undefined) return undefined;
    nums.push(n);
  }
  return nums;
}

function expandBoxQuad(nums: number[]): [number, number, number, number] {
  if (nums.length === 1) return [nums[0], nums[0], nums[0], nums[0]];
  if (nums.length === 2) return [nums[0], nums[1], nums[0], nums[1]];
  if (nums.length === 3) return [nums[0], nums[1], nums[2], nums[1]];
  return [nums[0], nums[1], nums[2], nums[3]];
}

function expandColorQuad(raw: unknown): [RgbaColor, RgbaColor, RgbaColor, RgbaColor] | undefined {
  const single = parseCssColor(raw);
  if (single) return [single, single, single, single];
  const str = String(raw ?? "").trim();
  if (!str) return undefined;
  const tokens = str.match(/#[0-9a-f]{3,8}|rgba?\([^)]+\)|[a-z]+/gi) || [];
  if (tokens.length < 2 || tokens.length > 4) return undefined;
  const parsed: RgbaColor[] = [];
  for (const tok of tokens) {
    const c = parseCssColor(tok);
    if (!c) return undefined;
    parsed.push(c);
  }
  if (parsed.length === 2) return [parsed[0], parsed[1], parsed[0], parsed[1]];
  if (parsed.length === 3) return [parsed[0], parsed[1], parsed[2], parsed[1]];
  return [parsed[0], parsed[1], parsed[2], parsed[3]];
}

function compareCssProperty(
  propKebab: string,
  expectedRaw: string | number,
  actualRaw: string | undefined,
  tolerancePx: number,
  colorTolerance: number,
): { pass: boolean; expectedText: string; actualText: string; diffDetail?: string } {
  const actualStr = String(actualRaw ?? "").trim();
  if (!actualStr) {
    return {
      pass: false,
      expectedText: String(expectedRaw),
      actualText: "(unset)",
      diffDetail: "属性缺失或无法读取",
    };
  }

  if (COLOR_PROPS.has(propKebab)) {
    const expC = parseCssColor(expectedRaw);
    const actC = parseCssColor(actualStr);
    if (expC && actC) {
      if (expC.a <= 0.01 && actC.a <= 0.01) {
        return { pass: true, expectedText: "transparent", actualText: "transparent" };
      }
      const maxChannelDelta = Math.max(
        Math.abs(expC.r - actC.r),
        Math.abs(expC.g - actC.g),
        Math.abs(expC.b - actC.b),
      );
      const alphaDelta = Math.abs(expC.a - actC.a);
      const pass = maxChannelDelta <= colorTolerance && alphaDelta <= 0.04;
      return {
        pass,
        expectedText: formatHexColor(expC),
        actualText: formatHexColor(actC),
        ...(!pass ? { diffDetail: `rgbDelta=${maxChannelDelta}, alphaDelta=${Math.round(alphaDelta * 100) / 100}` } : {}),
      };
    }
    if (propKebab === "border-color") {
      const expQ = expandColorQuad(expectedRaw);
      const actQ = expandColorQuad(actualStr);
      if (expQ && actQ) {
        let maxRgb = 0;
        let maxAlpha = 0;
        for (let i = 0; i < 4; i++) {
          if (expQ[i].a <= 0.01 && actQ[i].a <= 0.01) continue;
          maxRgb = Math.max(maxRgb, Math.abs(expQ[i].r - actQ[i].r), Math.abs(expQ[i].g - actQ[i].g), Math.abs(expQ[i].b - actQ[i].b));
          maxAlpha = Math.max(maxAlpha, Math.abs(expQ[i].a - actQ[i].a));
        }
        const pass = maxRgb <= colorTolerance && maxAlpha <= 0.04;
        return {
          pass,
          expectedText: expQ.map(formatHexColor).join(" "),
          actualText: actQ.map(formatHexColor).join(" "),
          ...(!pass ? { diffDetail: `rgbDelta=${maxRgb}, alphaDelta=${Math.round(maxAlpha * 100) / 100}` } : {}),
        };
      }
    }
  }

  if (propKebab === "font-weight") {
    const expW = parseFontWeight(expectedRaw);
    const actW = parseFontWeight(actualStr);
    if (expW !== undefined && actW !== undefined) {
      return {
        pass: expW === actW,
        expectedText: String(expW),
        actualText: String(actW),
      };
    }
  }

  if (propKebab === "opacity") {
    const expO = Number(expectedRaw);
    const actO = Number(actualStr);
    if (Number.isFinite(expO) && Number.isFinite(actO)) {
      return {
        pass: Math.abs(expO - actO) <= 0.03,
        expectedText: String(expO),
        actualText: String(actO),
      };
    }
  }

  if (BOX_SHORTHAND_PROPS.has(propKebab)) {
    const expNums = parsePxTokens(expectedRaw, 4);
    const actNums = parsePxTokens(actualStr, 4);
    if (expNums && actNums) {
      const expQ = expandBoxQuad(expNums);
      const actQ = expandBoxQuad(actNums);
      let worstDelta = 0;
      for (let i = 0; i < 4; i++) {
        const d = Math.round((actQ[i] - expQ[i]) * 100) / 100;
        if (Math.abs(d) > Math.abs(worstDelta)) worstDelta = d;
      }
      const pass = Math.abs(worstDelta) <= tolerancePx;
      const fmt = (nums: number[]) => nums.map((n) => `${Math.round(n * 100) / 100}px`).join(" ");
      return {
        pass,
        expectedText: `${fmt(expNums)} ±${tolerancePx}`,
        actualText: fmt(actNums),
        ...(!pass ? { diffDetail: `maxDelta=${worstDelta > 0 ? "+" : ""}${worstDelta}px` } : {}),
      };
    }
  }

  if (propKebab === "gap") {
    const expNums = parsePxTokens(expectedRaw, 2);
    const actNums = parsePxTokens(actualStr, 2);
    if (expNums && actNums) {
      const expPair = expNums.length === 1 ? [expNums[0], expNums[0]] : [expNums[0], expNums[1]];
      const actPair = actNums.length === 1 ? [actNums[0], actNums[0]] : [actNums[0], actNums[1]];
      let worstDelta = 0;
      for (let i = 0; i < 2; i++) {
        const d = Math.round((actPair[i] - expPair[i]) * 100) / 100;
        if (Math.abs(d) > Math.abs(worstDelta)) worstDelta = d;
      }
      const pass = Math.abs(worstDelta) <= tolerancePx;
      const fmt = (nums: number[]) => nums.map((n) => `${Math.round(n * 100) / 100}px`).join(" ");
      return {
        pass,
        expectedText: `${fmt(expNums)} ±${tolerancePx}`,
        actualText: fmt(actNums),
        ...(!pass ? { diffDetail: `maxDelta=${worstDelta > 0 ? "+" : ""}${worstDelta}px` } : {}),
      };
    }
  }

  if (LENGTH_PROPS.has(propKebab)) {
    const expPx = parsePxNumber(expectedRaw);
    const actPx = parsePxNumber(actualStr);
    if (expPx !== undefined && actPx !== undefined) {
      const delta = Math.round((actPx - expPx) * 100) / 100;
      return {
        pass: Math.abs(delta) <= tolerancePx,
        expectedText: `${expPx}px ±${tolerancePx}`,
        actualText: `${Math.round(actPx * 100) / 100}px`,
        ...(Math.abs(delta) > tolerancePx ? { diffDetail: `delta=${delta > 0 ? "+" : ""}${delta}px` } : {}),
      };
    }
  }

  if (propKebab === "font-family") {
    const expFirst = String(expectedRaw).split(",")[0].replace(/["']/g, "").trim().toLowerCase();
    const actLower = actualStr.toLowerCase();
    const pass = Boolean(expFirst) && actLower.includes(expFirst);
    return { pass, expectedText: String(expectedRaw), actualText: actualStr };
  }

  const normExp = String(expectedRaw).replace(/\s+/g, " ").trim().toLowerCase();
  const normAct = actualStr.replace(/\s+/g, " ").trim().toLowerCase();
  return {
    pass: normExp === normAct,
    expectedText: String(expectedRaw),
    actualText: actualStr,
  };
}

/**
 * Parse a Figma MCP / REST API node tree into an executable DesignSpec JSON,
 * also surfacing Figma geometry traps (hidden layers, opacity=0, clipped children).
 */
export function parseFigmaToDesignSpec(
  figmaInput: Obj,
  options: {
    selectorMap?: Record<string, string>;
    rootSelector?: string;
    tolerancePx?: number;
    maxItems?: number;
  } = {},
): { spec: DesignSpec; warnings: string[] } {
  assert(figmaInput && typeof figmaInput === "object", "figmaNodes 必须是对象");
  const warnings: string[] = [];
  const selectorMap = options.selectorMap || {};
  const maxItems = Math.max(1, Math.min(80, options.maxItems ?? 40));

  // Unwrap common Figma REST/MCP envelopes: { document }, { nodes: { id: { document } } }, or direct node.
  let rootNode: Obj = figmaInput;
  if (figmaInput.document && typeof figmaInput.document === "object") {
    rootNode = figmaInput.document;
  } else if (figmaInput.nodes && typeof figmaInput.nodes === "object") {
    const first = Object.values(figmaInput.nodes)[0] as Obj | undefined;
    if (first?.document && typeof first.document === "object") rootNode = first.document;
    else if (first && typeof first === "object") rootNode = first;
  }

  const rootNodeName = String(rootNode.name || rootNode.id || "root").trim();
  const rootNodeId = String(rootNode.id || rootNodeName);
  const resolvedRootSelector = selectorMap[rootNodeId] || selectorMap[rootNodeName] || options.rootSelector;
  let warnedUnanchoredChildren = false;
  const rootBox = rootNode.absoluteBoundingBox as Obj | undefined;
  const originX = typeof rootBox?.x === "number" ? rootBox.x : 0;
  const originY = typeof rootBox?.y === "number" ? rootBox.y : 0;
  const items: DesignSpecItem[] = [];
  const usedIds = new Set<string>();

  const solidFillHex = (fills: unknown): string | undefined => {
    if (!Array.isArray(fills)) return undefined;
    const active = fills.find((f: any) => f && f.visible !== false && f.type === "SOLID" && f.color);
    if (!active) return undefined;
    const c = parseCssColor({
      r: active.color.r,
      g: active.color.g,
      b: active.color.b,
      a: (typeof active.opacity === "number" ? active.opacity : 1) * (typeof active.color.a === "number" ? active.color.a : 1),
    });
    return c ? formatHexColor(c) : undefined;
  };

  const walk = (node: Obj, depth: number) => {
    if (!node || typeof node !== "object" || items.length >= maxItems || depth > 12) return;
    const nodeName = String(node.name || node.id || `node_${items.length + 1}`).trim();
    const nodeId = String(node.id || nodeName);
    if (node.visible === false) {
      warnings.push(`Figma 隐藏图层已跳过：${nodeName} (${nodeId}) — 请勿把隐藏层误当作可见设计要求`);
      return;
    }
    if (typeof node.opacity === "number" && node.opacity <= 0.01) {
      warnings.push(`Figma 透明图层 (opacity=0) 已跳过：${nodeName} (${nodeId})`);
      return;
    }

    const mappedSelector =
      selectorMap[nodeId] ||
      selectorMap[nodeName] ||
      (depth === 0 ? options.rootSelector : undefined);

    const bbox = node.absoluteBoundingBox as Obj | undefined;
    if (bbox && typeof bbox.width === "number" && typeof bbox.height === "number") {
      if (bbox.width <= 0 || bbox.height <= 0) {
        warnings.push(`Figma 节点尺寸异常 (<=0)：${nodeName} (${bbox.width}x${bbox.height})`);
      } else if (rootBox && typeof rootBox.width === "number" && typeof rootBox.height === "number" && depth > 0) {
        if (bbox.x + bbox.width < originX - 2 || bbox.y + bbox.height < originY - 2) {
          warnings.push(`Figma 子节点坐标落在根容器之外：${nodeName} @(x=${Math.round(bbox.x - originX)}, y=${Math.round(bbox.y - originY)})`);
        }
      }
    }

    if (mappedSelector) {
      const styles: Record<string, string | number> = {};
      if (node.type === "TEXT") {
        const fillColor = solidFillHex(node.fills);
        if (fillColor) styles.color = fillColor;
        const st = node.style as Obj | undefined;
        if (st) {
          if (typeof st.fontSize === "number") styles["font-size"] = `${Math.round(st.fontSize * 100) / 100}px`;
          if (typeof st.fontWeight === "number") styles["font-weight"] = st.fontWeight;
          if (typeof st.lineHeightPx === "number") styles["line-height"] = `${Math.round(st.lineHeightPx * 100) / 100}px`;
          if (typeof st.letterSpacing === "number" && Math.abs(st.letterSpacing) > 0.01) {
            styles["letter-spacing"] = `${Math.round(st.letterSpacing * 100) / 100}px`;
          }
          if (typeof st.fontFamily === "string" && st.fontFamily) styles["font-family"] = st.fontFamily;
        }
      } else {
        const bg = solidFillHex(node.fills);
        if (bg) styles["background-color"] = bg;
        const border = solidFillHex(node.strokes);
        if (border) styles["border-color"] = border;
        if (typeof node.strokeWeight === "number" && node.strokeWeight > 0) {
          styles["border-width"] = `${node.strokeWeight}px`;
        }
        if (typeof node.cornerRadius === "number" && node.cornerRadius >= 0) {
          styles["border-radius"] = `${node.cornerRadius}px`;
        }
        for (const [fk, ck] of [
          ["paddingTop", "padding-top"],
          ["paddingRight", "padding-right"],
          ["paddingBottom", "padding-bottom"],
          ["paddingLeft", "padding-left"],
          ["itemSpacing", "gap"],
        ] as const) {
          if (typeof node[fk] === "number" && node[fk] >= 0) {
            styles[ck] = `${node[fk]}px`;
          }
        }
      }

      let itemId = nodeName.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "") || `item_${items.length + 1}`;
      if (usedIds.has(itemId)) itemId = `${itemId}_${items.length + 1}`;
      usedIds.add(itemId);

      const box: DesignSpecBox | undefined =
        bbox && typeof bbox.width === "number" && typeof bbox.height === "number"
          ? (() => {
              if (depth > 0 && !resolvedRootSelector && !warnedUnanchoredChildren) {
                warnedUnanchoredChildren = true;
                warnings.push("未指定 rootSelector（且根图层未映射选择器），子节点仅校验宽高与样式，跳过相对坐标 x/y");
              }
              return {
                ...(depth > 0 && resolvedRootSelector
                  ? { x: Math.round((bbox.x - originX) * 10) / 10, y: Math.round((bbox.y - originY) * 10) / 10 }
                  : {}),
                width: Math.round(bbox.width * 10) / 10,
                height: Math.round(bbox.height * 10) / 10,
              };
            })()
          : undefined;

      items.push({
        id: itemId,
        selector: mappedSelector,
        label: nodeName,
        ...(box ? { box } : {}),
        ...(Object.keys(styles).length ? { styles } : {}),
        mustBeVisible: true,
      });
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) walk(child, depth + 1);
    }
  };

  walk(rootNode, 0);

  if (!items.length) {
    warnings.push("未通过 selectorMap 匹配到任何 Figma 节点；请传 selectorMap 将 Figma 节点名/ID 映射到页面 CSS 选择器，或直接传入结构化 spec.items。");
  }

  return {
    spec: {
      version: "1.0",
      name: String(rootNode.name || figmaInput.name || "Figma Design Spec"),
      ...(resolvedRootSelector ? { rootSelector: resolvedRootSelector } : {}),
      tolerancePx: options.tolerancePx ?? 1,
      items,
    },
    warnings,
  };
}

/**
 * Evaluate a DesignSpec against observed live DOM measurements & cascade attribution.
 * Supports both `"assert"` (verification) and `"preflight"` (hard-wall detection before writing CSS).
 */
export function evaluateDesignSpec(
  spec: DesignSpec,
  observedByItemId: ReadonlyMap<string, ObservedElementSpecData>,
  options: { mode?: "assert" | "preflight"; figmaWarnings?: string[]; rootSelector?: string } = {},
): SpecEvaluationResult {
  assert(spec && Array.isArray(spec.items) && spec.items.length > 0, "spec.items 必须为非空数组");
  const seenSpecIds = new Set<string>();
  for (const item of spec.items) {
    const id = typeof item?.id === "string" ? item.id.trim() : "";
    assert(id, "spec.items 中的 item.id 不能为空");
    assert(!seenSpecIds.has(id), `spec.items 中存在重复的 item.id: "${id}"`);
    seenSpecIds.add(id);
  }

  const mode = options.mode || "assert";
  const expectedRootSelector = (options.rootSelector ?? spec.rootSelector)?.trim() || undefined;
  const defaultTolPx = Number.isFinite(spec.tolerancePx) ? Math.max(0, Number(spec.tolerancePx)) : 1;
  const defaultColorTol = Number.isFinite(spec.colorTolerance) ? Math.max(0, Number(spec.colorTolerance)) : 3;

  const assertions: SpecAssertionEntry[] = [];
  const hardWalls: PreflightHardWall[] = [];
  const seenWallKeys = new Set<string>();
  let reachableCount = 0;

  const pushWall = (w: PreflightHardWall) => {
    const key = `${w.itemId}:${w.kind}:${w.property || ""}:${w.detail}`;
    if (seenWallKeys.has(key)) return;
    seenWallKeys.add(key);
    hardWalls.push(w);
  };

  for (const item of spec.items) {
    const obs = observedByItemId.get(item.id);
    const tolPx = Number.isFinite(item.box?.tolerancePx) ? Math.max(0, Number(item.box!.tolerancePx)) : defaultTolPx;
    const colorTol = Number.isFinite(item.colorTolerance) ? Math.max(0, Number(item.colorTolerance)) : defaultColorTol;
    const actualCount = obs?.found ? obs.matchCount : 0;
    const hasCountRule = typeof item.count === "number" || typeof item.minCount === "number" || typeof item.maxCount === "number";
    const needsElement = Boolean(
      item.box ||
      (item.styles && Object.keys(item.styles).length > 0) ||
      item.mustBeVisible ||
      item.noOverflowX ||
      item.noOverflowY,
    );

    // Count assertions run first so `count: 0` / `maxCount: 0` pass cleanly when 0 elements match.
    if (typeof item.count === "number") {
      const pass = actualCount === item.count;
      assertions.push({
        itemId: item.id,
        selector: item.selector,
        property: "count",
        expected: String(item.count),
        actual: String(actualCount),
        status: pass ? "PASS" : "FAIL",
      });
    }
    if (typeof item.minCount === "number") {
      const pass = actualCount >= item.minCount;
      assertions.push({
        itemId: item.id,
        selector: item.selector,
        property: "minCount",
        expected: `>=${item.minCount}`,
        actual: String(actualCount),
        status: pass ? "PASS" : "FAIL",
      });
    }
    if (typeof item.maxCount === "number") {
      const pass = actualCount <= item.maxCount;
      assertions.push({
        itemId: item.id,
        selector: item.selector,
        property: "maxCount",
        expected: `<=${item.maxCount}`,
        actual: String(actualCount),
        status: pass ? "PASS" : "FAIL",
      });
    }

    if (!obs || !obs.found) {
      if (!hasCountRule || needsElement) {
        assertions.push({
          itemId: item.id,
          selector: item.selector,
          property: "exists",
          expected: "matched element",
          actual: "not found (0 matches)",
          status: "MISSING",
          reason: `页面中未找到选择器 ${item.selector}`,
        });
      } else {
        reachableCount++;
      }
      continue;
    }

    const isInlineWinner = (prop: string, inlineVal?: string): boolean => {
      if (!inlineVal) return false;
      const compVal = obs.computedStyles?.[prop];
      if (!compVal) return false;
      const winner = obs.cascadeWinners?.[prop];
      if (winner && winner.source !== "default") {
        return Boolean(winner.blockedByInline);
      }
      // Without authoritative cascade attribution, never claim INLINE_STYLE_BLOCKED on general properties
      // (an external !important with the same value could actually own the cascade); only allow explicit
      // structural virtualized-list walls where JS inline geometry is structurally detected.
      const hasStructuralInlineWall = (obs.hardWalls || []).some(
        (w) => w.kind === "VIRTUALIZED_LIST_INLINE" && (!w.property || w.property === prop),
      );
      return hasStructuralInlineWall && compareCssProperty(prop, inlineVal, compVal, 0.5, 1).pass;
    };

    let itemHasWall = false;
    for (const hw of obs.hardWalls || []) {
      if (hw.kind === "INLINE_STYLE_BLOCKED" && hw.property && !isInlineWinner(hw.property, obs.inlineStyles?.[hw.property])) {
        continue;
      }
      itemHasWall = true;
      pushWall({
        itemId: item.id,
        selector: item.selector,
        kind: hw.kind,
        property: hw.property,
        detail: hw.detail,
        recommendation: hw.recommendation || "建议评估是否需要调整原组件（暴露 CSS 变量/props）或与需求方确认接受当前偏差",
      });
    }

    // Geometry assertions (x, y, width, height)
    if (item.box) {
      for (const dim of ["x", "y", "width", "height"] as const) {
        const expVal = item.box[dim];
        if (typeof expVal !== "number") continue;
        const isPos = dim === "x" || dim === "y";
        if (isPos && expectedRootSelector && (obs.relativeToFound === false || !obs.relativeRect)) {
          assertions.push({
            itemId: item.id,
            selector: item.selector,
            property: dim,
            expected: `${expVal}px ±${tolPx}`,
            actual: "relative base unavailable",
            status: "FAIL",
            reason: `未找到相对基准容器 ${expectedRootSelector}，不能退化为视口坐标验证`,
          });
          continue;
        }
        const sourceRect = isPos ? (obs.relativeRect || obs.rect) : (obs.rect || obs.relativeRect);
        const actVal = sourceRect?.[dim];
        if (typeof actVal !== "number") {
          assertions.push({
            itemId: item.id,
            selector: item.selector,
            property: dim,
            expected: `${expVal}px ±${tolPx}`,
            actual: "unavailable",
            status: "FAIL",
          });
          continue;
        }
        const delta = Math.round((actVal - expVal) * 10) / 10;
        const pass = Math.abs(delta) <= tolPx;
        const inlinePropKey = dim === "width" || dim === "height"
          ? dim
          : dim === "y"
            ? (obs.inlineStyles?.top ? "top" : "transform")
            : "left";
        const inlineProp = obs.inlineStyles?.[inlinePropKey];
        const blockedByInline = !pass && Boolean(inlineProp) && isInlineWinner(inlinePropKey, inlineProp);
        if (blockedByInline) {
          itemHasWall = true;
          pushWall({
            itemId: item.id,
            selector: item.selector,
            kind: "INLINE_STYLE_BLOCKED",
            property: dim,
            detail: `元素带内联样式 ${dim}=${inlineProp}（当前 ${Math.round(actVal * 10) / 10}px vs 目标 ${expVal}px）`,
            recommendation: "该尺寸由 JS 内联样式写死（常见于虚拟列表 itemHeight 或表格列宽）；外层 CSS 强行覆盖易引发错位，建议改组件 props/CSS 变量或提前确认偏差",
          });
        }
        assertions.push({
          itemId: item.id,
          selector: item.selector,
          property: dim,
          expected: `${expVal}px ±${tolPx}`,
          actual: `${Math.round(actVal * 10) / 10}px`,
          status: pass ? "PASS" : blockedByInline ? "BLOCKED_BY_INLINE_STYLE" : "FAIL",
          ...(blockedByInline ? { blocker: `inline style (${dim}: ${inlineProp})` } : {}),
          ...(!pass ? { reason: `delta=${delta > 0 ? "+" : ""}${delta}px` } : {}),
        });
      }
    }

    // Computed CSS property assertions
    for (const [rawProp, expVal] of Object.entries(item.styles || {})) {
      const prop = toKebabCase(rawProp);
      const cmp = compareCssProperty(prop, expVal, obs.computedStyles?.[prop], tolPx, colorTol);
      const winner = obs.cascadeWinners?.[prop];
      const inlineVal = obs.inlineStyles?.[prop];
      const blockedByInline = !cmp.pass && isInlineWinner(prop, inlineVal);
      const svgWall = !cmp.pass && (prop === "color" || prop === "fill" || prop === "stroke") && (obs.hardWalls || []).some((w) => w.kind === "INLINE_SVG_COLOR");

      if (blockedByInline) {
        itemHasWall = true;
        pushWall({
          itemId: item.id,
          selector: item.selector,
          kind: "INLINE_STYLE_BLOCKED",
          property: prop,
          detail: `属性 ${prop} 被内联样式写死（inline=${inlineVal || "yes"}，实测 ${cmp.actualText} vs 目标 ${cmp.expectedText}）`,
          recommendation: "内联样式优先级高于普通外层选择器；请核查是否为组件内联写死，优先暴露 CSS 变量或确认是否允许 !important",
        });
      } else if (svgWall) {
        itemHasWall = true;
      }

      const status: SpecAssertionStatus = cmp.pass
        ? "PASS"
        : blockedByInline
          ? "BLOCKED_BY_INLINE_STYLE"
          : svgWall
            ? "BLOCKED_BY_HARD_WALL"
            : "FAIL";
      const blocker = blockedByInline
        ? `inline style (${prop}: ${inlineVal || cmp.actualText})`
        : svgWall
          ? "inline SVG hardcoded fill/stroke"
          : !cmp.pass && winner?.selector
            ? `overridden by ${winner.selector}${winner.important ? " !important" : ""}${winner.sourceUrl ? ` (${winner.sourceUrl})` : ""}`
            : undefined;
      assertions.push({
        itemId: item.id,
        selector: item.selector,
        property: prop,
        expected: cmp.expectedText,
        actual: cmp.actualText,
        status,
        ...(cmp.diffDetail ? { reason: cmp.diffDetail } : {}),
        ...(blocker ? { blocker } : {}),
      });
    }

    // Visibility & occlusion check (never assume unobstructed when health audit was skipped/unavailable)
    if (item.mustBeVisible) {
      const occluded = typeof obs.occludedRatio === "number" && obs.occludedRatio >= 0.15;
      const occlusionUnverified = obs.visible !== false && (Boolean(obs.healthAuditSkipped) || typeof obs.occludedRatio !== "number");
      const pass = obs.visible !== false && !occluded && !occlusionUnverified;
      assertions.push({
        itemId: item.id,
        selector: item.selector,
        property: "visible",
        expected: "visible & unobstructed",
        actual: obs.visible === false
          ? "hidden / zero-size"
          : occluded
            ? `occluded ${Math.round((obs.occludedRatio || 0) * 100)}% by ${obs.occludedBy || "other element"}`
            : occlusionUnverified
              ? "unverified (occlusion audit unavailable)"
              : "visible",
        status: pass ? "PASS" : "FAIL",
        ...(occlusionUnverified
          ? { reason: obs.healthAuditSkipped || obs.occlusionUnverifiedReason || "未取得遮挡检测结果，无法确认无遮挡" }
          : {}),
      });
    }

    // Overflow checks (never assume no-overflow when measurement was skipped/unavailable)
    if (item.noOverflowX) {
      if (!obs.overflowX || obs.healthAuditSkipped) {
        assertions.push({
          itemId: item.id,
          selector: item.selector,
          property: "overflowX",
          expected: "scrollWidth <= clientWidth",
          actual: "unverified (overflow audit unavailable)",
          status: "FAIL",
          reason: obs.healthAuditSkipped || "未取得横向溢出测量结果，无法验证",
        });
      } else {
        const pass = !obs.overflowX.overflow;
        assertions.push({
          itemId: item.id,
          selector: item.selector,
          property: "overflowX",
          expected: `scrollWidth <= clientWidth (${obs.overflowX.clientWidth}px)`,
          actual: `scrollWidth ${obs.overflowX.scrollWidth}px vs clientWidth ${obs.overflowX.clientWidth}px`,
          status: pass ? "PASS" : "FAIL",
        });
      }
    }
    if (item.noOverflowY) {
      if (!obs.overflowY || obs.healthAuditSkipped) {
        assertions.push({
          itemId: item.id,
          selector: item.selector,
          property: "overflowY",
          expected: "scrollHeight <= clientHeight",
          actual: "unverified (overflow audit unavailable)",
          status: "FAIL",
          reason: obs.healthAuditSkipped || "未取得纵向溢出测量结果，无法验证",
        });
      } else {
        const pass = !obs.overflowY.overflow;
        assertions.push({
          itemId: item.id,
          selector: item.selector,
          property: "overflowY",
          expected: `scrollHeight <= clientHeight (${obs.overflowY.clientHeight}px)`,
          actual: `scrollHeight ${obs.overflowY.scrollHeight}px vs clientHeight ${obs.overflowY.clientHeight}px`,
          status: pass ? "PASS" : "FAIL",
        });
      }
    }

    if (!itemHasWall) reachableCount++;
  }

  let passed = 0, failed = 0, blocked = 0, missing = 0;
  for (const a of assertions) {
    if (a.status === "PASS") passed++;
    else if (a.status === "BLOCKED_BY_INLINE_STYLE" || a.status === "BLOCKED_BY_HARD_WALL") blocked++;
    else if (a.status === "MISSING") missing++;
    else failed++;
  }

  const lines = assertions.map((a) => {
    const tail = [a.reason, a.blocker ? `<- ${a.blocker}` : ""].filter(Boolean).join(" ");
    return `[${a.status}] ${a.itemId}.${a.property}: ${a.actual} (expected ${a.expected})${tail ? " " + tail : ""}`;
  });

  const mdRows = assertions.map(
    (a) => `| \`${a.itemId}\` | \`${a.property}\` | ${a.expected} | ${a.actual} | **${a.status}** | ${a.blocker || a.reason || "-"} |`,
  );
  const mdSections: string[] = [
    `### Design Spec ${mode === "preflight" ? "Pre-flight 预检" : "自动断言"}结果（${passed}/${assertions.length} 通过，${failed} 项失败，${blocked} 项硬墙受阻${missing ? `，${missing} 项未命中` : ""}）`,
    "",
    "| 元素 | 属性 | 设计目标 | 页面实测 | 状态 | 归因/说明 |",
    "|---|---|---|---|---|---|",
    ...mdRows,
  ];
  if (hardWalls.length) {
    mdSections.push(
      "",
      "### 检测到的架构硬墙（建议前置确认）",
      ...hardWalls.map((w, i) => `${i + 1}. **${w.itemId}** (\`${w.selector}\`) [${w.kind}${w.property ? `/${w.property}` : ""}]: ${w.detail} → ${w.recommendation}`),
    );
  }
  if (options.figmaWarnings?.length) {
    mdSections.push("", "### Figma 节点警告", ...options.figmaWarnings.map((w) => `- ${w}`));
  }

  return {
    mode,
    summary: {
      total: assertions.length,
      passed,
      failed,
      blocked,
      missing,
      allPassed: assertions.length > 0 && failed === 0 && blocked === 0 && missing === 0,
    },
    assertions,
    lines,
    ...(mode === "preflight"
      ? {
          preflight: {
            reachableCount,
            hardWallCount: hardWalls.length,
            hardWalls,
            warnings: options.figmaWarnings || [],
          },
        }
      : {}),
    markdown: mdSections.join("\n"),
  };
}
