import type {
  BoardReactionPayload,
  NpcActivity,
  NpcEncounterScript,
  TownResidentMode,
  TownSnapshot,
  TownSseEvent,
  TownTrophy,
  TownViewportSummary,
  TownZoneId,
} from "./town-types";

/**
 * Single Source of Truth for 「一群一户 · Modern Office」 across BOTH real-time engines:
 *   1. Real-Time 2.5D Isometric Vector (`web/src/office-engine-25d.js`)
 *   2. Real-Time Flat Top-Down 3/4 Pixel (`web/src/office-engine-pixel.js`)
 *
 * Strictly zero Node or DOM dependencies so backend, Vite frontend, and Node unit tests import identically.
 *
 * Canonical Normalized Logical Space:
 *   - Main office footprint: `MAIN_OFFICE_COLS = 38` (`gx ∈ [0, 37]`, 608 × 384 px)
 *   - Full expanded footprint with attached East-Wing Bedroom Annex: `OFFICE_COLS = 46`, `OFFICE_ROWS = 24`, `tileSize = 16` (736 × 384 logical pixel world)
 *   - Main exterior North Curtain Wall / Vista occupies rows `0..4`, West wall `gx = 0`, shared East seam wall `gx = 37` (2-tile doorway at `gy = 8..9`), South plinth `gy = 22..23`
 *   - Main walkable interior floor spans `gx ∈ [1, 36]` (36 tiles wide) × `gy ∈ [5, 21]` (17 tiles deep) — UNCHANGED from `d4b5784`
 *   - East-Wing Bedroom Annex outer rect spans `gx ∈ [37, 45]` (`gw = 9`) × `gy ∈ [5, 12]` (`gh = 8`), interior walkable floor `gx ∈ [38, 44]` (`gw = 7`) × `gy ∈ [6, 11]` (`gh = 6`)
 *   - All void tiles outside the main office & east-wing annex (`gx >= 37` with `gy < 5` or `gy > 12`) are solid (`walkableGrid = 1`, `zoneGrid = null`)
 *   - 2.5D isometric mapping: `floorGridToIso(gx, gy, isoCols, isoRows)` anchors main floor → `[0, isoCols] × [0, isoRows]` and extrapolates linearly eastward (`gx = 46` → `ix = 22.5`)
 */

export const MAIN_OFFICE_COLS = 38 as const;
export const OFFICE_COLS = 46 as const;
export const OFFICE_ROWS = 24 as const;
export const OFFICE_TILE_SIZE = 16 as const;
export const MAIN_OFFICE_PIXEL_WIDTH = MAIN_OFFICE_COLS * OFFICE_TILE_SIZE; // 608
export const OFFICE_PIXEL_WIDTH = OFFICE_COLS * OFFICE_TILE_SIZE; // 736
export const OFFICE_PIXEL_HEIGHT = OFFICE_ROWS * OFFICE_TILE_SIZE; // 384

export const OFFICE_FLOOR_BOUNDS = Object.freeze({
  minX: 1,
  maxX: 36,
  minY: 5,
  maxY: 21,
  width: 36,
  height: 17,
} as const);

/** Attached East-Wing Bedroom Annex bounds (flush with main east seam `gx = 37` and north wall line `gy = 5`). */
export const OFFICE_ANNEX_BOUNDS = Object.freeze({
  minX: 38,
  maxX: 44,
  minY: 6,
  maxY: 11,
  width: 7,
  height: 6,
  outerMinX: 37,
  outerMaxX: 45,
  outerMinY: 5,
  outerMaxY: 12,
  outerWidth: 9,
  outerHeight: 8,
} as const);

export const OFFICE_ENGINE_STYLES = ["25d", "pixel"] as const;
export type OfficeEngineStyle = (typeof OFFICE_ENGINE_STYLES)[number];

export const OFFICE_ENGINE_STYLE_META: Readonly<
  Record<OfficeEngineStyle, { id: OfficeEngineStyle; label: string; shortLabel: string; desc: string }>
> = Object.freeze({
  "25d": {
    id: "25d",
    label: "2.5D 等距矢量",
    shortLabel: "2.5D",
    desc: "明快手绘等轴测现代办公空间，丝滑缩放与清新光影",
  },
  pixel: {
    id: "pixel",
    label: "平面像素风",
    shortLabel: "像素",
    desc: "高清晰 3/4 俯视现代像素工作室，复古清新零模糊",
  },
});

export const OFFICE_ARCHETYPE_IDS = ["classic", "mirrored", "atrium", "panoramic"] as const;
export type OfficeArchetypeId = (typeof OFFICE_ARCHETYPE_IDS)[number];

export const OFFICE_THEME_IDS = ["nordic", "kyoto", "loft", "coastal"] as const;
export type OfficeThemeId = (typeof OFFICE_THEME_IDS)[number];

export const OFFICE_BEDROOM_BED_COUNT = 4 as const;
export const OFFICE_BEDROOM_BED_IDS = ["bed_1", "bed_2", "bed_3", "bed_4"] as const;
export type OfficeBedroomBedId = (typeof OFFICE_BEDROOM_BED_IDS)[number];

export type OfficeExteriorView = "city" | "bamboo" | "twilight_city" | "ocean";
export type OfficeFacing = "up" | "down" | "left" | "right";
export type OfficePlantKind = "monstera" | "fiddle" | "olive" | "bamboo";
export type OfficePotStyle = "terracotta" | "ceramic_cream" | "ceramic_sage" | "matte_stone";
export type OfficeDeskScreenTheme = "code" | "design" | "logs" | "chart";
export type OfficeCameraPresetId = "overview" | "desks" | "strategy" | "coffee" | "lounge" | "bedroom";

export type OfficeZoneAction =
  | "territory_map"
  | "star_map"
  | "tavern"
  | "board"
  | "trophies"
  | "desks"
  | "lounge"
  | "bedroom";

export const OFFICE_ZONE_LABELS: Readonly<Record<TownZoneId, string>> = Object.freeze({
  guild_board: "玻璃战略室",
  tavern: "意式咖啡吧",
  plaza: "中庭休闲区",
  workshop: "研发工位区",
  library: "星空白板区",
  gate: "迎宾走廊",
  altar: "全景窗台",
  residence: "静谧休憩角",
  bedroom: "温馨卧室",
  trophy_shelf: "工作室纪念架",
});

export interface OfficeBedroomPalette {
  floorBase: string;
  floorBorder: string;
  wallTint: string;
  wallAccent: string;
  rugBase: string;
  rugBorder: string;
  bedWood: string;
  mattress: string;
  pillow: string;
  lampGlow: string;
  curtain: string;
  blankets: readonly [string, string, string, string];
}

export const OFFICE_BEDROOM_PALETTES: Readonly<Record<OfficeThemeId, OfficeBedroomPalette>> = Object.freeze({
  nordic: {
    floorBase: "#ede2d1",
    floorBorder: "#d5c5ad",
    wallTint: "#f3ece1",
    wallAccent: "#c9aa80",
    rugBase: "#e8dfd2",
    rugBorder: "#cbbba5",
    bedWood: "#b48d63",
    mattress: "#faf6ef",
    pillow: "#fffdf9",
    lampGlow: "#ffda8c",
    curtain: "#efe6d8",
    blankets: ["#8ea9bd", "#c98b70", "#8cab8e", "#bfa38a"],
  },
  kyoto: {
    floorBase: "#e5d7b8",
    floorBorder: "#c8b68e",
    wallTint: "#f1ebd9",
    wallAccent: "#9c7c52",
    rugBase: "#dce2d2",
    rugBorder: "#a8b89b",
    bedWood: "#8f6944",
    mattress: "#f7f3e8",
    pillow: "#fcfaf2",
    lampGlow: "#ffd684",
    curtain: "#e7e4d3",
    blankets: ["#7f9c7b", "#c9955d", "#6e8894", "#b89f7d"],
  },
  loft: {
    floorBase: "#ddd7cf",
    floorBorder: "#bfb7ac",
    wallTint: "#e8e4dc",
    wallAccent: "#8f7a68",
    rugBase: "#d8d1c8",
    rugBorder: "#b5aba0",
    bedWood: "#6e5a4c",
    mattress: "#f5f2ec",
    pillow: "#fbfaf7",
    lampGlow: "#ffcf7d",
    curtain: "#dfd9d0",
    blankets: ["#6b829e", "#c27c54", "#849482", "#a38d7c"],
  },
  coastal: {
    floorBase: "#f0ebe1",
    floorBorder: "#cdd9e2",
    wallTint: "#f2f6f9",
    wallAccent: "#9ab5c7",
    rugBase: "#e1eaf0",
    rugBorder: "#adc4d4",
    bedWood: "#b89c7d",
    mattress: "#f8fbfd",
    pillow: "#ffffff",
    lampGlow: "#ffe29e",
    curtain: "#e8f0f5",
    blankets: ["#7fa9c4", "#d98f79", "#87b5ad", "#d4be92"],
  },
});

// ---------------------------------------------------------------------------
// Theme Palette Definitions (4 Harmonious Modern Interior Material Palettes)
// ---------------------------------------------------------------------------

export interface OfficeThemeColors {
  floorBase: string;
  floorAlt: string;
  floorHighlight: string;
  floorPlankLine: string;
  wallPlaster: string;
  wallShade: string;
  wallTrim: string;
  plinthTop: string;
  plinthFront: string;
  plinthDeep: string;
  meetingFloor: string;
  meetingBorder: string;
  glassTint: string;
  glassMullion: string;
  terrazzoBase: string;
  terrazzoBorder: string;
  terrazzoChips: readonly [string, string, string, string];
  counterFront: string;
  counterFrontShade: string;
  deskTop: string;
  deskHighlight: string;
  deskEdge: string;
  rugBase: string;
  rugInner: string;
  rugBorder: string;
  sofaMain: string;
  sofaShade: string;
  sofaDeep: string;
  pillowA: string;
  pillowB: string;
  tableWood: string;
  tableWoodHi: string;
  tableWoodDark: string;
  brass: string;
  accent: string;
  ink: string;
  backdropDay: string;
  backdropDusk: string;
  backdropNight: string;
}

export interface OfficeThemeSpec {
  id: OfficeThemeId;
  label: string;
  subtitle: string;
  exteriorView: OfficeExteriorView;
  exteriorLabel: string;
  preferredPlants: readonly OfficePlantKind[];
  colors: OfficeThemeColors;
}

export const OFFICE_THEMES: Readonly<Record<OfficeThemeId, OfficeThemeSpec>> = Object.freeze({
  nordic: {
    id: "nordic",
    label: "北欧原木",
    subtitle: "浅橡木地板 · 暖白粉墙 · 燕麦亚麻与水磨石吧台",
    exteriorView: "city",
    exteriorLabel: "晴空公园天际线",
    preferredPlants: ["monstera", "fiddle", "olive"],
    colors: {
      floorBase: "#f0e5d3",
      floorAlt: "#ebe0cd",
      floorHighlight: "#f5ecdc",
      floorPlankLine: "#dfd1bb",
      wallPlaster: "#f6f2ea",
      wallShade: "#e3dcd0",
      wallTrim: "#d9b168",
      plinthTop: "#dcd4c6",
      plinthFront: "#c8beae",
      plinthDeep: "#b1a594",
      meetingFloor: "#e7e5df",
      meetingBorder: "#d3cfc6",
      glassTint: "#dff0ff",
      glassMullion: "#2c313b",
      terrazzoBase: "#f5f1e8",
      terrazzoBorder: "#dfd6c7",
      terrazzoChips: ["#c9b89e", "#95aa96", "#d99d7a", "#c4c0b8"],
      counterFront: "#d8be98",
      counterFrontShade: "#caa97f",
      deskTop: "#e6cfa9",
      deskHighlight: "#f3e2c3",
      deskEdge: "#c9ae84",
      rugBase: "#ece4d4",
      rugInner: "#f4eee2",
      rugBorder: "#d6cab5",
      sofaMain: "#efeae0",
      sofaShade: "#ddd5c7",
      sofaDeep: "#c6bdb0",
      pillowA: "#d47452",
      pillowB: "#7ca382",
      tableWood: "#8e6847",
      tableWoodHi: "#a67d59",
      tableWoodDark: "#6a4b32",
      brass: "#d9ae62",
      accent: "#2860e1",
      ink: "#2c2e38",
      backdropDay: "#e6edf4",
      backdropDusk: "#4e3e58",
      backdropNight: "#0f172a",
    },
  },
  kyoto: {
    id: "kyoto",
    label: "京都抹茶",
    subtitle: "桧木暖地板 · 榻榻米浅绿战略室 · 胡桃木吧台与竹林窗景",
    exteriorView: "bamboo",
    exteriorLabel: "庭院青竹林",
    preferredPlants: ["bamboo", "olive", "monstera"],
    colors: {
      floorBase: "#e9dbb9",
      floorAlt: "#e3d3af",
      floorHighlight: "#efe2c4",
      floorPlankLine: "#d2bf99",
      wallPlaster: "#f4efe2",
      wallShade: "#dfd7c5",
      wallTrim: "#b99559",
      plinthTop: "#d2c5ae",
      plinthFront: "#bca98e",
      plinthDeep: "#a18d72",
      meetingFloor: "#dde3d2",
      meetingBorder: "#c0ccb1",
      glassTint: "#e2f0e6",
      glassMullion: "#363830",
      terrazzoBase: "#eff2e8",
      terrazzoBorder: "#d2dbc8",
      terrazzoChips: ["#8aa382", "#c8b38c", "#a3b599", "#d6c8ad"],
      counterFront: "#a37b56",
      counterFrontShade: "#8e6846",
      deskTop: "#d4b082",
      deskHighlight: "#e6c89e",
      deskEdge: "#b38c5e",
      rugBase: "#e4dfd0",
      rugInner: "#eeeadc",
      rugBorder: "#a4b898",
      sofaMain: "#dce3d4",
      sofaShade: "#c6d1bc",
      sofaDeep: "#adbba2",
      pillowA: "#d89248",
      pillowB: "#f4efe2",
      tableWood: "#765339",
      tableWoodHi: "#8f6749",
      tableWoodDark: "#573c28",
      brass: "#cfa358",
      accent: "#3f7d58",
      ink: "#2c2d27",
      backdropDay: "#e6ece1",
      backdropDusk: "#473f47",
      backdropNight: "#121b1a",
    },
  },
  loft: {
    id: "loft",
    label: "暖灰 Loft",
    subtitle: "烟熏浅灰木地 · 美术馆石膏墙 · 焦糖皮质沙发与暮色都市",
    exteriorView: "twilight_city",
    exteriorLabel: "暮色都市天际线",
    preferredPlants: ["fiddle", "olive", "monstera"],
    colors: {
      floorBase: "#e2dfd9",
      floorAlt: "#dcd9d2",
      floorHighlight: "#e8e5e0",
      floorPlankLine: "#ccc8c0",
      wallPlaster: "#eeece7",
      wallShade: "#d9d6cf",
      wallTrim: "#c49a5d",
      plinthTop: "#cbc8c1",
      plinthFront: "#b4b0a8",
      plinthDeep: "#9b9790",
      meetingFloor: "#d8dce2",
      meetingBorder: "#bfc6d0",
      glassTint: "#d9e6f5",
      glassMullion: "#252932",
      terrazzoBase: "#f0ebe3",
      terrazzoBorder: "#d8d1c5",
      terrazzoChips: ["#9b958e", "#c98b5b", "#778596", "#c4beb5"],
      counterFront: "#b2906d",
      counterFrontShade: "#9b7a59",
      deskTop: "#d8be98",
      deskHighlight: "#e9d4b4",
      deskEdge: "#b79b74",
      rugBase: "#e3ded6",
      rugInner: "#ece8e1",
      rugBorder: "#c2bab0",
      sofaMain: "#d8a374",
      sofaShade: "#c28b5d",
      sofaDeep: "#a67247",
      pillowA: "#587498",
      pillowB: "#f3eee6",
      tableWood: "#564a44",
      tableWoodHi: "#6d5f58",
      tableWoodDark: "#3e3531",
      brass: "#d4a65a",
      accent: "#c96f3b",
      ink: "#252730",
      backdropDay: "#e2e5ea",
      backdropDusk: "#43384c",
      backdropNight: "#0d1321",
    },
  },
  coastal: {
    id: "coastal",
    label: "海景玻璃屋",
    subtitle: "白枫浅木地板 · 海盐白墙 · 雾蓝亚麻沙发与波光海面窗景",
    exteriorView: "ocean",
    exteriorLabel: "晴蓝海面与帆影",
    preferredPlants: ["olive", "monstera", "fiddle"],
    colors: {
      floorBase: "#f4efe6",
      floorAlt: "#efe9de",
      floorHighlight: "#f8f4ec",
      floorPlankLine: "#e2dacb",
      wallPlaster: "#f7f9fb",
      wallShade: "#dfe6ee",
      wallTrim: "#d7b46a",
      plinthTop: "#d7e0ea",
      plinthFront: "#bfccd9",
      plinthDeep: "#a5b5c7",
      meetingFloor: "#e2eef3",
      meetingBorder: "#c4dae4",
      glassTint: "#d8f2fb",
      glassMullion: "#2c3c4c",
      terrazzoBase: "#f5f8fa",
      terrazzoBorder: "#d8e2ea",
      terrazzoChips: ["#8db6cf", "#e0a588", "#a8c7c1", "#ccd5de"],
      counterFront: "#d8ccb7",
      counterFrontShade: "#c5b79f",
      deskTop: "#ecdfc9",
      deskHighlight: "#f7efe0",
      deskEdge: "#cfc0a6",
      rugBase: "#e7ecf0",
      rugInner: "#f2f5f7",
      rugBorder: "#b4cbd9",
      sofaMain: "#dde8f2",
      sofaShade: "#c4d5e4",
      sofaDeep: "#a8bed1",
      pillowA: "#e0846c",
      pillowB: "#e6cfa4",
      tableWood: "#b49777",
      tableWoodHi: "#cab091",
      tableWoodDark: "#8f7558",
      brass: "#dfc074",
      accent: "#1f7bb6",
      ink: "#263240",
      backdropDay: "#dcecf7",
      backdropDusk: "#484566",
      backdropNight: "#0b192c",
    },
  },
});

export const OFFICE_ARCHETYPE_META: Readonly<
  Record<OfficeArchetypeId, { id: OfficeArchetypeId; label: string; desc: string }>
> = Object.freeze({
  classic: {
    id: "classic",
    label: "三翼开放经典型",
    desc: "左侧工位区 · 中央玻璃战略室与沙发区 · 右侧意式咖啡吧 · 东翼独立卧室",
  },
  mirrored: {
    id: "mirrored",
    label: "镜像暖咖工作室",
    desc: "左侧水磨石咖啡吧 · 中庭沙发与南侧会议室 · 右侧静谧工位区 · 东翼独立卧室",
  },
  atrium: {
    id: "atrium",
    label: "中庭绿洲双廊型",
    desc: "北侧战略室与咖啡吧分立 · 中央挑高画廊 · 南侧宽幅研发工位带 · 东翼独立卧室",
  },
  panoramic: {
    id: "panoramic",
    label: "全景窗台工位型",
    desc: "北侧落地窗双翼工位 · 中央星图画廊 · 南侧咖啡吧与玻璃战略室 · 东翼独立卧室",
  },
});

// ---------------------------------------------------------------------------
// Layout Data Types
// ---------------------------------------------------------------------------

export interface OfficeGridPoint {
  gx: number;
  gy: number;
}

export interface OfficeGridRect {
  gx: number;
  gy: number;
  gw: number;
  gh: number;
}

export interface OfficeDeskSpec {
  id: string;
  label: string;
  gx: number;
  gy: number;
  gw: number;
  gh: number;
  chairX: number;
  chairY: number;
  facing: OfficeFacing;
  lampX: number;
  lampY: number;
  slotId: string;
  screenTheme: OfficeDeskScreenTheme;
}

export interface OfficeChairSpot {
  id: string;
  gx: number;
  gy: number;
  facing: OfficeFacing;
  slotId?: string;
}

export interface OfficeMeetingRoomSpec {
  gx: number;
  gy: number;
  gw: number;
  gh: number;
  door: {
    gx: number;
    gy: number;
    width: number;
    side: "north" | "south";
    approachX: number;
    approachY: number;
  };
  table: {
    gx: number;
    gy: number;
    rx: number;
    ry: number;
    solidRect: OfficeGridRect;
  };
  chairs: OfficeChairSpot[];
  sprintBoard: {
    gx: number;
    gy: number;
    facing: OfficeFacing;
  };
  zone: "guild_board";
}

export interface OfficeEspressoBarSpec {
  gx: number;
  gy: number;
  gw: number;
  gh: number;
  credenza: OfficeGridRect;
  counter: OfficeGridRect;
  machine: OfficeGridPoint;
  baristaSpot: OfficeGridPoint & { facing: OfficeFacing; slotId: string };
  stools: OfficeChairSpot[];
  pendants: OfficeGridPoint[];
  bistroTable?: {
    gx: number;
    gy: number;
    solidRect: OfficeGridRect;
    chairs: OfficeChairSpot[];
  };
  zone: "tavern";
}

export interface OfficeLoungeSpec {
  gx: number;
  gy: number;
  gw: number;
  gh: number;
  rug: OfficeGridRect;
  sofa: OfficeGridRect & { facing: OfficeFacing };
  coffeeTable: OfficeGridRect;
  seats: OfficeChairSpot[];
  zone: "plaza";
}

export interface OfficeBedroomBedSpec {
  id: OfficeBedroomBedId;
  label: string;
  gx: number;
  gy: number;
  gw: number;
  gh: number;
  pillowX: number;
  pillowY: number;
  sleepX: number;
  sleepY: number;
  approachX: number;
  approachY: number;
  facing: OfficeFacing;
  tier?: 0 | 1;
  blanketColorIndex: number;
  slotId: string;
  slippers?: OfficeGridPoint;
}

export interface OfficeBedroomNightstandSpec {
  id: string;
  gx: number;
  gy: number;
  gw: number;
  gh: number;
  lampX: number;
  lampY: number;
}

export interface OfficeBedroomWallSegment {
  id: string;
  side: "north" | "south" | "west" | "east";
  gx: number;
  gy: number;
  gw: number;
  gh: number;
}

export interface OfficeBedroomWindowSpec {
  id: string;
  gx: number;
  gy: number;
  length: number;
  mullions: number;
  side: "north";
}

export interface OfficeBedroomSpec {
  gx: number;
  gy: number;
  gw: number;
  gh: number;
  /** True when the bedroom is an exterior side-wing annex outside `OFFICE_FLOOR_BOUNDS`. */
  isAnnex: boolean;
  wingSide: "east";
  /** Full outer wall-inclusive rect (`{ gx: 37, gy: 5, gw: 9, gh: 8 }`). */
  outerRect: OfficeGridRect;
  /** Interior walkable floor rect inside perimeter walls (`{ gx: 38, gy: 6, gw: 7, gh: 6 }`). */
  floorRect: OfficeGridRect;
  /** Optional cozy window along the annex's north exterior wall. */
  window?: OfficeBedroomWindowSpec;
  door: {
    gx: number;
    gy: number;
    width: number;
    side: "north" | "south" | "west" | "east";
    approachX: number;
    approachY: number;
  };
  walls: OfficeBedroomWallSegment[];
  rug: OfficeGridRect;
  beds: OfficeBedroomBedSpec[];
  nightstands: OfficeBedroomNightstandSpec[];
  lamps: OfficeGridPoint[];
  curtain?: {
    gx: number;
    gy: number;
    width: number;
    side: "north" | "south" | "west" | "east";
  };
  wallArt?: Array<{
    id: string;
    gx: number;
    gy: number;
    wall: "north" | "west" | "east";
    variant: "moon" | "botanical" | "horizon";
  }>;
  palette: OfficeBedroomPalette;
  zone: "bedroom";
}

export interface OfficeWhiteboardSpec {
  gx: number;
  gy: number;
  gw: number;
  gh: number;
  facing: OfficeFacing;
  standSpots: OfficeChairSpot[];
  zone: "library";
}

export interface OfficeTrophyPedestal {
  index: number;
  gx: number;
  gy: number;
  shelfRow: 0 | 1;
  zone: "trophy_shelf";
}

export interface OfficeTrophyShelfSpec {
  gx: number;
  gy: number;
  gw: number;
  gh: number;
  facing: OfficeFacing;
  pedestals: OfficeTrophyPedestal[];
  viewSpots: OfficeChairSpot[];
  zone: "trophy_shelf";
}

export interface OfficePlantSpec {
  id: string;
  kind: OfficePlantKind;
  pot: OfficePotStyle;
  gx: number;
  gy: number;
  scale: number;
}

export interface OfficeDecorSpec {
  wallClock: { gx: number; gy: number; wall: "north" };
  framedArt: Array<{
    id: string;
    gx: number;
    gy: number;
    gw: number;
    wall: "north";
    variant: "bauhaus" | "botanical" | "horizon" | "calligraphy";
  }>;
  floorLamp: { gx: number; gy: number };
}

export interface OfficeWindowSegment {
  id: string;
  side: "north" | "west";
  start: number;
  length: number;
  mullions: number;
}

export interface OfficeInteractiveZone {
  id: string;
  zone: TownZoneId;
  action: OfficeZoneAction;
  label: string;
  hoverLabel: string;
  bounds: OfficeGridRect;
  centerX: number;
  centerY: number;
  cameraPreset: OfficeCameraPresetId;
}

export interface OfficeZoneSummary {
  id: TownZoneId;
  label: string;
  hoverLabel: string;
  action: OfficeZoneAction;
  bounds: OfficeGridRect;
  centerX: number;
  centerY: number;
  /** Pathfinder-compatible aliases (grid center). */
  tx: number;
  ty: number;
  slotIds: string[];
}

export interface OfficeSlot {
  id: string;
  zone: TownZoneId;
  gx: number;
  gy: number;
  /** Pathfinder-compatible tile aliases (`tx === gx`, `ty === gy`). */
  tx: number;
  ty: number;
  facing: OfficeFacing;
  activityHint: string;
  indoor?: boolean;
  capacity?: number;
  seatOffsetY?: number;
  seated?: boolean;
  deskId?: string;
  bedId?: OfficeBedroomBedId;
  sleepX?: number;
  sleepY?: number;
}

export interface OfficeResidentAnchor {
  residentId: "resident:tavern_keeper" | "resident:guild_maid" | "resident:postman";
  zone: TownZoneId;
  homeSlotId: string;
  slotId: string;
  gx: number;
  gy: number;
  tx: number;
  ty: number;
  facing: OfficeFacing;
  patrolSlots: string[];
}

export interface OfficeCameraPreset {
  id: OfficeCameraPresetId;
  label: string;
  gx: number;
  gy: number;
  zoom: number;
}

export interface OfficeReachabilityReport {
  origin: OfficeGridPoint;
  reachableCount: number;
  totalWalkableCount: number;
  allSlotsReachable: boolean;
  unreachableIds: string[];
}

export interface OfficeLayout {
  version: 1;
  groupId: string;
  layoutSeed: number;
  seedHash: number;
  groupCode: string;
  citizenCount: number;
  archetypeId: OfficeArchetypeId;
  archetypeLabel: string;
  archetypeDesc: string;
  themeId: OfficeThemeId;
  theme: OfficeThemeSpec;
  exteriorView: OfficeExteriorView;
  cols: typeof OFFICE_COLS;
  mainCols: typeof MAIN_OFFICE_COLS;
  rows: typeof OFFICE_ROWS;
  tileSize: typeof OFFICE_TILE_SIZE;
  width: number;
  mainWidth: number;
  height: number;
  floorBounds: typeof OFFICE_FLOOR_BOUNDS;
  annexBounds: typeof OFFICE_ANNEX_BOUNDS;
  desks: OfficeDeskSpec[];
  meetingRoom: OfficeMeetingRoomSpec;
  espressoBar: OfficeEspressoBarSpec;
  lounge: OfficeLoungeSpec;
  bedroom: OfficeBedroomSpec;
  whiteboard: OfficeWhiteboardSpec;
  trophyShelf: OfficeTrophyShelfSpec;
  plants: OfficePlantSpec[];
  decor: OfficeDecorSpec;
  windows: OfficeWindowSegment[];
  zones: Record<TownZoneId, OfficeZoneSummary>;
  interactiveZones: OfficeInteractiveZone[];
  slots: Record<string, OfficeSlot>;
  residentAnchors: OfficeResidentAnchor[];
  cameraPresets: Record<OfficeCameraPresetId, OfficeCameraPreset>;
  /** `0 = walkable`, `1 = solid` (length `cols * rows = 1104`). */
  walkableGrid: number[];
  /** Pathfinder-compatible alias for `walkableGrid`. */
  collision: number[];
  /** Movement cost per tile (`0 = solid`, `1.0` primary aisle, `1.15` rug/room). */
  moveCost: number[];
  zoneGrid: Array<TownZoneId | null>;
  reachability: OfficeReachabilityReport;
}

// ---------------------------------------------------------------------------
// Unified Engine Contract Interfaces (Shared by 2.5D / Pixel Engines)
// ---------------------------------------------------------------------------

export interface OfficeHoverTarget {
  kind: "npc" | "resident" | "zone" | "trophy";
  id: string;
  title: string;
  subtitle?: string;
  color?: string;
  clientX: number;
  clientY: number;
  zone?: TownZoneId;
  action?: OfficeZoneAction;
}

export interface OfficeDragAssignGuide {
  employeeId?: string | null;
  fromX?: number;
  fromY?: number;
  toX?: number;
  toY?: number;
  clientX?: number;
  clientY?: number;
}

export interface OfficeEngineCallbacks {
  onSelectNpc?: (actor: { id: string; name?: string; zone?: TownZoneId; activity?: NpcActivity }) => void;
  onSelectResident?: (actor: { id: string; name?: string; zone?: TownZoneId }) => void;
  onSelectZone?: (zone: OfficeInteractiveZone) => void;
  /** Backwards-compatible alias triggered alongside `onSelectZone`. */
  onSelectBuilding?: (building: {
    id: string;
    zone: TownZoneId;
    action?: string;
    label?: string;
    hoverTag?: string;
  }) => void;
  onSelectTrophy?: (trophy: TownTrophy) => void;
  onClickAlertPointer?: (actor: { id: string; name?: string }) => void;
  onHoverChange?: (hover: OfficeHoverTarget | null) => void;
  onViewportChange?: (summary: TownViewportSummary) => void;
}

export interface OfficeEngineOptions {
  layout?: OfficeLayout;
  groupId?: string;
  layoutSeed?: number;
  citizenCount?: number;
  residentMode?: TownResidentMode;
  showResidents?: boolean;
  stripMode?: boolean;
  residents?: readonly unknown[];
  pickResidentLine?: (...args: any[]) => string;
  resolveTownAvatar?: (...args: any[]) => any;
  renderChibiSprite?: (...args: any[]) => any;
  blitChibiToCanvas?: (...args: any[]) => any;
  getLocomotionPose?: (...args: any[]) => any;
  createPoseScratch?: (...args: any[]) => any;
  blendLocomotionWithClip?: (...args: any[]) => any;
  pickQuirkyClip?: (...args: any[]) => any;
  callbacks?: OfficeEngineCallbacks;
}

export interface OfficeEngineState {
  style: OfficeEngineStyle;
  groupId: string;
  layoutSeed: number;
  archetypeId: OfficeArchetypeId;
  themeId: OfficeThemeId;
  townHour: number;
  townDay: number;
  dayPhase: string;
  weather: string;
  stripMode: boolean;
  showResidents: boolean;
  residentMode: TownResidentMode;
  npcCount: number;
  trophyCount: number;
}

export interface OfficeEngineAPI {
  readonly style: OfficeEngineStyle;
  applySnapshot(snapshot: TownSnapshot): void;
  applyEvent(event: TownSseEvent | { type: string; data?: any }): void;
  playEncounterScript(script: NpcEncounterScript): void;
  triggerBoardReactions(reactions: BoardReactionPayload): void;
  triggerFireworks(durationMs?: number): void;
  triggerConfetti(x?: number, y?: number, count?: number): void;
  setLayout(layout: OfficeLayout): void;
  getLayout(): OfficeLayout;
  flyToNpc(employeeId: string): void;
  flyToZone(zone: TownZoneId): void;
  flyToPreset(preset: OfficeCameraPresetId): void;
  resetCamera(animate?: boolean): void;
  zoomBy(factor: number, opts?: { animate?: boolean }): void;
  getCamera(): { x: number; y: number; scale: number };
  setPinnedIds(ids: Iterable<string> | null): void;
  setSelectedNpcId(id: string | null): void;
  setFocusedNpcId(id: string | null): void;
  setShowResidents(visible: boolean): void;
  setResidentMode(mode: TownResidentMode): void;
  setStripMode(enabled: boolean): void;
  setDragAssignGuide(guide: OfficeDragAssignGuide | null): void;
  clearDragAssignGuide(): void;
  setCallbacks(callbacks: OfficeEngineCallbacks): void;
  getViewportSummary(): TownViewportSummary;
  getState(): OfficeEngineState;
  resize(): void;
  pause(): void;
  resume(): void;
  destroy(): void;
}

export interface OfficeRenderContractSpec {
  version: 1;
  styles: readonly OfficeEngineStyle[];
  grid: {
    cols: typeof OFFICE_COLS;
    mainCols: typeof MAIN_OFFICE_COLS;
    rows: typeof OFFICE_ROWS;
    tileSize: typeof OFFICE_TILE_SIZE;
    pixelWidth: number;
    mainPixelWidth: number;
    pixelHeight: number;
    floorBounds: typeof OFFICE_FLOOR_BOUNDS;
    annexBounds: typeof OFFICE_ANNEX_BOUNDS;
  };
  iso25D: {
    defaultCols: 18;
    defaultRows: 12;
  };
  requiredMethods: readonly (keyof OfficeEngineAPI)[];
  zoneActions: readonly OfficeZoneAction[];
  archetypes: readonly OfficeArchetypeId[];
  themes: readonly OfficeThemeId[];
}

export function getOfficeRenderContractSpec(): OfficeRenderContractSpec {
  return {
    version: 1,
    styles: OFFICE_ENGINE_STYLES,
    grid: {
      cols: OFFICE_COLS,
      mainCols: MAIN_OFFICE_COLS,
      rows: OFFICE_ROWS,
      tileSize: OFFICE_TILE_SIZE,
      pixelWidth: OFFICE_PIXEL_WIDTH,
      mainPixelWidth: MAIN_OFFICE_PIXEL_WIDTH,
      pixelHeight: OFFICE_PIXEL_HEIGHT,
      floorBounds: OFFICE_FLOOR_BOUNDS,
      annexBounds: OFFICE_ANNEX_BOUNDS,
    },
    iso25D: {
      defaultCols: 18,
      defaultRows: 12,
    },
    requiredMethods: [
      "applySnapshot",
      "applyEvent",
      "playEncounterScript",
      "triggerBoardReactions",
      "triggerFireworks",
      "triggerConfetti",
      "setLayout",
      "getLayout",
      "flyToNpc",
      "flyToZone",
      "flyToPreset",
      "resetCamera",
      "zoomBy",
      "getCamera",
      "setPinnedIds",
      "setSelectedNpcId",
      "setFocusedNpcId",
      "setShowResidents",
      "setResidentMode",
      "setStripMode",
      "setDragAssignGuide",
      "clearDragAssignGuide",
      "setCallbacks",
      "getViewportSummary",
      "getState",
      "resize",
      "pause",
      "resume",
      "destroy",
    ],
    zoneActions: ["territory_map", "star_map", "tavern", "board", "trophies", "desks", "lounge", "bedroom"],
    archetypes: OFFICE_ARCHETYPE_IDS,
    themes: OFFICE_THEME_IDS,
  };
}

// ---------------------------------------------------------------------------
// Deterministic Hash, PRNG & Coordinate Mapping Helpers
// ---------------------------------------------------------------------------

/** Deterministic 32-bit FNV-1a string hash. */
export function hashString(input: string): number {
  let h = 2166136261 >>> 0;
  const s = String(input ?? "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/** Murmur3-style 32-bit avalanche mixer for uniform bit distribution across sequential seeds. */
function avalanche32(x: number): number {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** Deterministic Mulberry32 PRNG returning floats in `[0, 1)`. */
export function createSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Map interior floor grid coords (`gx ∈ [1, 37]`, `gy ∈ [5, 22]`) into 2.5D isometric grid `[0, isoCols] × [0, isoRows]`. */
export function floorGridToIso(
  gx: number,
  gy: number,
  isoCols = 18,
  isoRows = 12,
): { ix: number; iy: number } {
  const nx = (gx - OFFICE_FLOOR_BOUNDS.minX) / OFFICE_FLOOR_BOUNDS.width;
  const ny = (gy - OFFICE_FLOOR_BOUNDS.minY) / OFFICE_FLOOR_BOUNDS.height;
  return {
    ix: nx * isoCols,
    iy: ny * isoRows,
  };
}

export function isoToFloorGrid(
  ix: number,
  iy: number,
  isoCols = 18,
  isoRows = 12,
): { gx: number; gy: number } {
  return {
    gx: OFFICE_FLOOR_BOUNDS.minX + (ix / isoCols) * OFFICE_FLOOR_BOUNDS.width,
    gy: OFFICE_FLOOR_BOUNDS.minY + (iy / isoRows) * OFFICE_FLOOR_BOUNDS.height,
  };
}

/** Map logical grid coords directly into 736×384 pixel canvas coordinates (main office = 0..608, east annex = 592..736). */
export function gridToPixel(gx: number, gy: number): { x: number; y: number } {
  return {
    x: gx * OFFICE_TILE_SIZE,
    y: gy * OFFICE_TILE_SIZE,
  };
}

export function pixelToGrid(x: number, y: number): { gx: number; gy: number } {
  return {
    gx: x / OFFICE_TILE_SIZE,
    gy: y / OFFICE_TILE_SIZE,
  };
}

/** Map `OfficeZoneAction` to legacy `GroupPixelTown.vue` building action string for 100% compatibility. */
export function officeActionToBuildingAction(action: OfficeZoneAction): string {
  switch (action) {
    case "territory_map":
      return "open_territory";
    case "star_map":
      return "open_star_map";
    case "tavern":
      return "open_tavern";
    case "board":
      return "open_board";
    case "trophies":
      return "open_trophies";
    case "desks":
      return "open_workshop";
    case "lounge":
    case "bedroom":
      return "inspect_zone";
  }
}

export function isOfficeEngineStyle(value: unknown): value is OfficeEngineStyle {
  return typeof value === "string" && (OFFICE_ENGINE_STYLES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Internal Archetype & Feature Builders
// ---------------------------------------------------------------------------

const DESK_SCREEN_THEMES: readonly OfficeDeskScreenTheme[] = ["code", "logs", "design", "chart"];

function computeDeskCount(citizenCount?: number): number {
  const n = Number.isFinite(Number(citizenCount)) ? Math.max(1, Math.floor(Number(citizenCount))) : 4;
  return Math.max(4, Math.min(12, Math.ceil(n / 2) * 2));
}

function makeDesk(index: number, gx: number, gy: number, facing: OfficeFacing = "up"): OfficeDeskSpec {
  const num = index + 1;
  const chairY = facing === "up" ? gy + 1 : gy - 1;
  return {
    id: `desk_${num}`,
    label: `工位 ${String(num).padStart(2, "0")}`,
    gx,
    gy,
    gw: 3,
    gh: 1,
    chairX: gx + 1,
    chairY,
    facing,
    lampX: gx + 2,
    lampY: gy,
    slotId: `workshop_desk_${num}`,
    screenTheme: DESK_SCREEN_THEMES[index % DESK_SCREEN_THEMES.length],
  };
}

function buildVerticalBayDesks(originX: number, deskCount: number): OfficeDeskSpec[] {
  // Wing spans gx = originX..originX+10 (11 tiles wide), gy = 6..19 (14 tiles tall).
  // Supports 4, 6, 8, 10, 12 non-overlapping desks with full aisles on every side.
  let coords: Array<[number, number]>;
  if (deskCount <= 4) {
    coords = [
      [originX, 8],
      [originX + 6, 8],
      [originX, 14],
      [originX + 6, 14],
    ];
  } else if (deskCount <= 6) {
    coords = [
      [originX, 7],
      [originX + 6, 7],
      [originX, 12],
      [originX + 6, 12],
      [originX, 17],
      [originX + 6, 17],
    ];
  } else if (deskCount <= 8) {
    coords = [
      [originX, 6],
      [originX + 6, 6],
      [originX, 10],
      [originX + 6, 10],
      [originX, 14],
      [originX + 6, 14],
      [originX, 18],
      [originX + 6, 18],
    ];
  } else {
    // 10 or 12 desks: 3 crisp columns (1-tile vertical aisle between each) × 4 rows (2-tile aisle between rows)
    const all12: Array<[number, number]> = [];
    const rows = [6, 10, 14, 18];
    const cols = [originX, originX + 4, originX + 8];
    for (const y of rows) {
      for (const x of cols) all12.push([x, y]);
    }
    coords = all12.slice(0, deskCount);
  }
  return coords.map(([x, y], i) => makeDesk(i, x, y, "up"));
}

function buildHorizontalBayDesks(deskCount: number): OfficeDeskSpec[] {
  // Atrium southern wide workstation bay: gx = 2..24 (23 tiles wide), gy = 14..20.
  let coords: Array<[number, number]>;
  if (deskCount <= 4) {
    coords = [
      [3, 16],
      [8, 16],
      [13, 16],
      [18, 16],
    ];
  } else if (deskCount <= 6) {
    coords = [
      [3, 14],
      [10, 14],
      [17, 14],
      [3, 18],
      [10, 18],
      [17, 18],
    ];
  } else if (deskCount <= 8) {
    coords = [
      [2, 14],
      [8, 14],
      [14, 14],
      [20, 14],
      [2, 18],
      [8, 18],
      [14, 18],
      [20, 18],
    ];
  } else if (deskCount <= 10) {
    coords = [
      [2, 14],
      [6, 14],
      [10, 14],
      [14, 14],
      [18, 14],
      [2, 18],
      [6, 18],
      [10, 18],
      [14, 18],
      [18, 18],
    ];
  } else {
    coords = [
      [2, 14],
      [6, 14],
      [10, 14],
      [14, 14],
      [18, 14],
      [22, 14],
      [2, 18],
      [6, 18],
      [10, 18],
      [14, 18],
      [18, 18],
      [22, 18],
    ];
  }
  return coords.map(([x, y], i) => makeDesk(i, x, y, "up"));
}

function buildPanoramicTwinDesks(deskCount: number): OfficeDeskSpec[] {
  // West Wing gx = 2..12, East Wing gx = 25..35, gy = 6..11 (facing the panoramic north windows!)
  let coords: Array<[number, number]>;
  if (deskCount <= 4) {
    coords = [
      [3, 8],
      [9, 8],
      [26, 8],
      [32, 8],
    ];
  } else if (deskCount <= 6) {
    coords = [
      [2, 8],
      [6, 8],
      [10, 8],
      [25, 8],
      [29, 8],
      [33, 8],
    ];
  } else if (deskCount <= 8) {
    coords = [
      [3, 6],
      [9, 6],
      [26, 6],
      [32, 6],
      [3, 10],
      [9, 10],
      [26, 10],
      [32, 10],
    ];
  } else if (deskCount <= 10) {
    coords = [
      [2, 6],
      [6, 6],
      [10, 6],
      [25, 6],
      [29, 6],
      [33, 6],
      [3, 10],
      [9, 10],
      [26, 10],
      [32, 10],
    ];
  } else {
    coords = [
      [2, 6],
      [6, 6],
      [10, 6],
      [25, 6],
      [29, 6],
      [33, 6],
      [2, 10],
      [6, 10],
      [10, 10],
      [25, 10],
      [29, 10],
      [33, 10],
    ];
  }
  return coords.map(([x, y], i) => makeDesk(i, x, y, "up"));
}

function buildMeetingRoom(gx: number, gy: number, doorSide: "north" | "south"): OfficeMeetingRoomSpec {
  const gw = 10;
  const gh = 7;
  const doorGx = gx + 4;
  const doorGy = doorSide === "south" ? gy + gh - 1 : gy;
  const approachY = doorSide === "south" ? doorGy + 1 : doorGy - 1;
  const tableSolid: OfficeGridRect = { gx: gx + 3, gy: gy + 3, gw: 4, gh: 1 };
  const chairs: OfficeChairSpot[] = [
    { id: "meeting_chair_1", gx: gx + 4, gy: gy + 2, facing: "down", slotId: "board_watch_1" },
    { id: "meeting_chair_2", gx: gx + 5, gy: gy + 2, facing: "down", slotId: "board_watch_2" },
    { id: "meeting_chair_3", gx: gx + 4, gy: gy + 4, facing: "up", slotId: "board_watch_3" },
    { id: "meeting_chair_4", gx: gx + 5, gy: gy + 4, facing: "up", slotId: "board_watch_4" },
    { id: "meeting_chair_5", gx: gx + 2, gy: gy + 3, facing: "right", slotId: "meeting_seat_5" },
    { id: "meeting_chair_6", gx: gx + 7, gy: gy + 3, facing: "left", slotId: "meeting_seat_6" },
  ];
  return {
    gx,
    gy,
    gw,
    gh,
    door: {
      gx: doorGx,
      gy: doorGy,
      width: 2,
      side: doorSide,
      approachX: doorGx,
      approachY,
    },
    table: {
      gx: gx + 5,
      gy: gy + 3.5,
      rx: 2,
      ry: 0.9,
      solidRect: tableSolid,
    },
    chairs,
    sprintBoard: {
      gx: gx + 2,
      gy: doorGy,
      facing: doorSide === "south" ? "down" : "up",
    },
    zone: "guild_board",
  };
}

function buildEspressoBar(gx: number, gy: number, withBistro: boolean): OfficeEspressoBarSpec {
  const gw = 9;
  const gh = withBistro ? 12 : 6;
  const credenza: OfficeGridRect = { gx: gx + 1, gy, gw: 7, gh: 1 };
  const counter: OfficeGridRect = { gx: gx + 1, gy: gy + 3, gw: 6, gh: 1 };
  const machine: OfficeGridPoint = { gx: gx + 4, gy };
  const baristaSpot = {
    gx: gx + 4,
    gy: gy + 1,
    facing: "down" as OfficeFacing,
    slotId: "tavern_bar_1",
  };
  const stools: OfficeChairSpot[] = [
    { id: "stool_1", gx: gx + 2, gy: gy + 4, facing: "up", slotId: "tavern_seat_1" },
    { id: "stool_2", gx: gx + 4, gy: gy + 4, facing: "up", slotId: "tavern_seat_2" },
    { id: "stool_3", gx: gx + 6, gy: gy + 4, facing: "up", slotId: "tavern_seat_3" },
  ];
  const pendants: OfficeGridPoint[] = [
    { gx: gx + 2, gy: gy + 3 },
    { gx: gx + 4, gy: gy + 3 },
    { gx: gx + 6, gy: gy + 3 },
  ];
  const bistroTable = withBistro
    ? {
        gx: gx + 4.5,
        gy: gy + 8.5,
        solidRect: { gx: gx + 4, gy: gy + 8, gw: 2, gh: 1 },
        chairs: [
          { id: "bistro_chair_1", gx: gx + 3, gy: gy + 8, facing: "right" as OfficeFacing, slotId: "tavern_seat_4" },
          { id: "bistro_chair_2", gx: gx + 6, gy: gy + 8, facing: "left" as OfficeFacing, slotId: "tavern_lounge_1" },
        ],
      }
    : undefined;

  return {
    gx,
    gy,
    gw,
    gh,
    credenza,
    counter,
    machine,
    baristaSpot,
    stools,
    pendants,
    ...(bistroTable ? { bistroTable } : {}),
    zone: "tavern",
  };
}

function buildLounge(gx: number, gy: number, gh = 5): OfficeLoungeSpec {
  const gw = 10;
  const rug: OfficeGridRect = { gx, gy, gw, gh };
  const sofa = { gx: gx + 3, gy, gw: 4, gh: 1, facing: "down" as OfficeFacing };
  const coffeeTable: OfficeGridRect = { gx: gx + 4, gy: gy + 2, gw: 2, gh: 1 };
  const seats: OfficeChairSpot[] = [
    { id: "sofa_seat_1", gx: gx + 3, gy: gy + 1, facing: "down", slotId: "plaza_spot_1" },
    { id: "sofa_seat_2", gx: gx + 4, gy: gy + 1, facing: "down", slotId: "plaza_spot_2" },
    { id: "sofa_seat_3", gx: gx + 6, gy: gy + 1, facing: "down", slotId: "residence_sleep_1" },
    { id: "pouf_left", gx: gx + 2, gy: gy + 2, facing: "right", slotId: "plaza_spot_3" },
    { id: "pouf_right", gx: gx + 7, gy: gy + 2, facing: "left", slotId: "plaza_spot_4" },
    { id: "lounge_front_1", gx: gx + 4, gy: gy + 3, facing: "up", slotId: "plaza_alert_1" },
    { id: "lounge_front_2", gx: gx + 6, gy: gy + 3, facing: "up", slotId: "plaza_alert_2" },
  ];
  return { gx, gy, gw, gh, rug, sofa, coffeeTable, seats, zone: "plaza" };
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * Attached East-Wing Bedroom Annex (`gx = 37..45, gy = 5..12`, outer `9×8`, interior `7×6`).
 * - Shares the main office east seam wall at `gx = 37` with a 2-tile wide west doorway at `gy = 8..9`.
 * - Aligned flush with the main north exterior wall (`gy = 5`), with a cozy 3-tile north window at `gx = 40..42`.
 * - Fits cleanly into the wide-open upper-right margin in 2.5D iso and flat pixel views while leaving
 *   the main office (`gx = 1..36, gy = 5..21`) 100% identical to `d4b5784`.
 */
function buildEastWingBedroomAnnex(palette: OfficeBedroomPalette): OfficeBedroomSpec {
  const gx = OFFICE_ANNEX_BOUNDS.outerMinX; // 37
  const gy = OFFICE_ANNEX_BOUNDS.outerMinY; // 5
  const gw = OFFICE_ANNEX_BOUNDS.outerWidth; // 9 (37..45)
  const gh = OFFICE_ANNEX_BOUNDS.outerHeight; // 8 (5..12)
  const doorWidth = 2;
  const doorGx = gx; // 37 (shared seam wall)
  const doorGy = gy + 3; // 8 (opens tiles (37, 8) & (37, 9))
  const approachX = gx - 1; // 36 (main-office side)
  const approachY = doorGy; // 8 (both (36, 8) & (36, 9) open)

  const outerRect: OfficeGridRect = { gx, gy, gw, gh };
  const floorRect: OfficeGridRect = {
    gx: OFFICE_ANNEX_BOUNDS.minX, // 38
    gy: OFFICE_ANNEX_BOUNDS.minY, // 6
    gw: OFFICE_ANNEX_BOUNDS.width, // 7 (38..44)
    gh: OFFICE_ANNEX_BOUNDS.height, // 6 (6..11)
  };

  // 5 non-overlapping wall segments framing the annex perimeter with the 2-tile west doorway cut out
  const walls: OfficeBedroomWallSegment[] = [
    { id: "wall_north", side: "north", gx, gy, gw, gh: 1 },
    { id: "wall_south", side: "south", gx, gy: gy + gh - 1, gw, gh: 1 },
    { id: "wall_west_top", side: "west", gx, gy: gy + 1, gw: 1, gh: doorGy - (gy + 1) },
    {
      id: "wall_west_bottom",
      side: "west",
      gx,
      gy: doorGy + doorWidth,
      gw: 1,
      gh: gy + gh - 1 - (doorGy + doorWidth),
    },
    { id: "wall_east", side: "east", gx: gx + gw - 1, gy: gy + 1, gw: 1, gh: gh - 2 },
  ];

  // Spacious 4 twin beds flanking a 3-tile center aisle (`gx = 40..42`) and a 2-tile west entry cross-aisle (`gy = 8..9`)
  const beds: OfficeBedroomBedSpec[] = [
    {
      id: "bed_1",
      label: "1号床",
      gx: gx + 1, // 38
      gy: gy + 1, // 6
      gw: 2,
      gh: 1,
      pillowX: round2(gx + 1.38),
      pillowY: round2(gy + 1.5),
      sleepX: round2(gx + 2.05),
      sleepY: round2(gy + 1.5),
      approachX: gx + 2, // 39
      approachY: gy + 2, // 7
      facing: "right",
      tier: 0,
      blanketColorIndex: 0,
      slotId: "bedroom_bed_1",
      slippers: { gx: round2(gx + 2.4), gy: round2(gy + 2.25) },
    },
    {
      id: "bed_2",
      label: "2号床",
      gx: gx + 6, // 43
      gy: gy + 1, // 6
      gw: 2,
      gh: 1,
      pillowX: round2(gx + 7.62),
      pillowY: round2(gy + 1.5),
      sleepX: round2(gx + 6.95),
      sleepY: round2(gy + 1.5),
      approachX: gx + 6, // 43
      approachY: gy + 2, // 7
      facing: "left",
      tier: 0,
      blanketColorIndex: 1,
      slotId: "bedroom_bed_2",
      slippers: { gx: round2(gx + 6.6), gy: round2(gy + 2.25) },
    },
    {
      id: "bed_3",
      label: "3号床",
      gx: gx + 1, // 38
      gy: gy + 5, // 10
      gw: 2,
      gh: 1,
      pillowX: round2(gx + 1.38),
      pillowY: round2(gy + 5.5),
      sleepX: round2(gx + 2.05),
      sleepY: round2(gy + 5.5),
      approachX: gx + 2, // 39
      approachY: gy + 6, // 11
      facing: "right",
      tier: 0,
      blanketColorIndex: 2,
      slotId: "bedroom_bed_3",
      slippers: { gx: round2(gx + 2.4), gy: round2(gy + 6.25) },
    },
    {
      id: "bed_4",
      label: "4号床",
      gx: gx + 6, // 43
      gy: gy + 5, // 10
      gw: 2,
      gh: 1,
      pillowX: round2(gx + 7.62),
      pillowY: round2(gy + 5.5),
      sleepX: round2(gx + 6.95),
      sleepY: round2(gy + 5.5),
      approachX: gx + 6, // 43
      approachY: gy + 6, // 11
      facing: "left",
      tier: 0,
      blanketColorIndex: 3,
      slotId: "bedroom_bed_4",
      slippers: { gx: round2(gx + 6.6), gy: round2(gy + 6.25) },
    },
  ];

  // 2 warm bedside nightstands + lamps on the north-side bed headers (clear of the gy=8..9 west entry aisle!)
  const nightstands: OfficeBedroomNightstandSpec[] = [
    { id: "nightstand_west", gx: gx + 1, gy: gy + 2, gw: 1, gh: 1, lampX: round2(gx + 1.5), lampY: round2(gy + 2.5) },
    { id: "nightstand_east", gx: gx + 7, gy: gy + 2, gw: 1, gh: 1, lampX: round2(gx + 7.5), lampY: round2(gy + 2.5) },
  ];

  const lamps: OfficeGridPoint[] = nightstands.map((n) => ({ gx: n.lampX, gy: n.lampY }));

  return {
    gx,
    gy,
    gw,
    gh,
    isAnnex: true,
    wingSide: "east",
    outerRect,
    floorRect,
    window: {
      id: "win_bedroom_north",
      gx: gx + 3, // 40..42 (centered above the 3-tile central aisle)
      gy, // 5 (flush with main office north wall line)
      length: 3,
      mullions: 1,
      side: "north",
    },
    door: {
      gx: doorGx,
      gy: doorGy,
      width: doorWidth,
      side: "west",
      approachX,
      approachY,
    },
    walls,
    rug: { gx: gx + 3, gy: gy + 2, gw: 3, gh: 4 }, // 40..42 × 7..10 framed woven aisle rug
    beds,
    nightstands,
    lamps,
    curtain: { gx: doorGx, gy: doorGy, width: doorWidth, side: "west" },
    wallArt: [
      { id: "bedroom_art_west", gx: gx + 1, gy: gy + 2, wall: "west", variant: "moon" },
      { id: "bedroom_art_east", gx: gx + 7, gy: gy + 2, wall: "east", variant: "botanical" },
    ],
    palette,
    zone: "bedroom",
  };
}

function buildWhiteboard(gx: number, gy: number): OfficeWhiteboardSpec {
  return {
    gx,
    gy,
    gw: 3,
    gh: 1,
    facing: "down",
    standSpots: [
      { id: "wb_spot_1", gx, gy: gy + 1, facing: "up", slotId: "library_desk_1" },
      { id: "wb_spot_2", gx: gx + 1, gy: gy + 1, facing: "up", slotId: "library_desk_2" },
      { id: "wb_spot_3", gx: gx + 2, gy: gy + 1, facing: "up", slotId: "library_desk_3" },
      { id: "wb_spot_4", gx: gx + 1, gy: gy + 2, facing: "up", slotId: "library_desk_4" },
    ],
    zone: "library",
  };
}

function buildTrophyShelf(gx: number, gy: number): OfficeTrophyShelfSpec {
  const pedestals: OfficeTrophyPedestal[] = [];
  for (let i = 0; i < 8; i++) {
    const col = i % 4;
    const row = (i < 4 ? 0 : 1) as 0 | 1;
    pedestals.push({
      index: i,
      gx: gx + col + 0.5,
      gy: gy + 0.35 + row * 0.35,
      shelfRow: row,
      zone: "trophy_shelf",
    });
  }
  return {
    gx,
    gy,
    gw: 4,
    gh: 1,
    facing: "down",
    pedestals,
    viewSpots: [
      { id: "trophy_spot_1", gx, gy: gy + 1, facing: "up", slotId: "trophy_view_1" },
      { id: "trophy_spot_2", gx: gx + 1, gy: gy + 1, facing: "up", slotId: "trophy_view_2" },
      { id: "trophy_spot_3", gx: gx + 2, gy: gy + 1, facing: "up", slotId: "trophy_view_3" },
      { id: "trophy_spot_4", gx: gx + 3, gy: gy + 1, facing: "up", slotId: "trophy_view_4" },
    ],
    zone: "trophy_shelf",
  };
}

interface ArchetypeBlueprint {
  desks: OfficeDeskSpec[];
  deskBounds: OfficeGridRect;
  meetingRoom: OfficeMeetingRoomSpec;
  espressoBar: OfficeEspressoBarSpec;
  lounge: OfficeLoungeSpec;
  bedroom: OfficeBedroomSpec;
  whiteboard: OfficeWhiteboardSpec;
  trophyShelf: OfficeTrophyShelfSpec;
  plantAnchors: OfficeGridPoint[];
  gateSpots: Array<{ gx: number; gy: number; facing: OfficeFacing }>;
  altarSpots: Array<{ gx: number; gy: number; facing: OfficeFacing }>;
  residenceSpots: Array<{ gx: number; gy: number; facing: OfficeFacing }>;
  extraPlazaSpots: Array<{ gx: number; gy: number; facing: OfficeFacing }>;
  extraTavernSpots: Array<{ gx: number; gy: number; facing: OfficeFacing }>;
  centerOrigin: OfficeGridPoint;
  floorLamp: OfficeGridPoint;
}

function buildArchetypeBlueprint(
  archetypeId: OfficeArchetypeId,
  deskCount: number,
  bedroomPalette: OfficeBedroomPalette,
): ArchetypeBlueprint {
  const bedroom = buildEastWingBedroomAnnex(bedroomPalette);
  switch (archetypeId) {
    case "classic": {
      const desks = buildVerticalBayDesks(2, deskCount);
      return {
        desks,
        deskBounds: { gx: 2, gy: 6, gw: 11, gh: 14 },
        meetingRoom: buildMeetingRoom(14, 5, "south"),
        whiteboard: buildWhiteboard(14, 13),
        trophyShelf: buildTrophyShelf(20, 13),
        lounge: buildLounge(14, 16),
        espressoBar: buildEspressoBar(26, 6, true),
        bedroom,
        plantAnchors: [
          { gx: 1, gy: 5 },
          { gx: 13, gy: 5 },
          { gx: 24, gy: 5 },
          { gx: 36, gy: 5 },
          { gx: 1, gy: 21 },
          { gx: 13, gy: 21 },
          { gx: 25, gy: 21 },
          { gx: 36, gy: 21 },
        ],
        gateSpots: [
          { gx: 26, gy: 19, facing: "up" },
          { gx: 28, gy: 19, facing: "up" },
          { gx: 27, gy: 20, facing: "up" },
          { gx: 29, gy: 20, facing: "left" },
        ],
        altarSpots: [
          { gx: 4, gy: 5, facing: "up" },
          { gx: 7, gy: 5, facing: "up" },
          { gx: 28, gy: 5, facing: "up" },
          { gx: 31, gy: 5, facing: "up" },
        ],
        residenceSpots: [
          { gx: 19, gy: 17, facing: "down" },
          { gx: 15, gy: 17, facing: "right" },
          { gx: 22, gy: 17, facing: "left" },
          { gx: 15, gy: 19, facing: "up" },
          { gx: 22, gy: 19, facing: "up" },
          { gx: 15, gy: 20, facing: "right" },
          { gx: 22, gy: 20, facing: "left" },
        ],
        extraPlazaSpots: [
          { gx: 18, gy: 12, facing: "down" },
          { gx: 25, gy: 12, facing: "left" },
          { gx: 18, gy: 15, facing: "down" },
        ],
        extraTavernSpots: [
          { gx: 27, gy: 12, facing: "up" },
          { gx: 33, gy: 12, facing: "up" },
          { gx: 28, gy: 15, facing: "right" },
          { gx: 33, gy: 15, facing: "left" },
        ],
        centerOrigin: { gx: 18, gy: 12 },
        floorLamp: { gx: 23, gy: 16 },
      };
    }

    case "mirrored": {
      const desks = buildVerticalBayDesks(25, deskCount);
      return {
        desks,
        deskBounds: { gx: 25, gy: 6, gw: 11, gh: 14 },
        espressoBar: buildEspressoBar(2, 6, true),
        lounge: buildLounge(13, 6),
        bedroom,
        whiteboard: buildWhiteboard(13, 11),
        trophyShelf: buildTrophyShelf(19, 11),
        meetingRoom: buildMeetingRoom(13, 14, "north"),
        plantAnchors: [
          { gx: 1, gy: 5 },
          { gx: 12, gy: 5 },
          { gx: 24, gy: 5 },
          { gx: 36, gy: 5 },
          { gx: 1, gy: 21 },
          { gx: 12, gy: 21 },
          { gx: 24, gy: 21 },
          { gx: 36, gy: 21 },
        ],
        gateSpots: [
          { gx: 3, gy: 19, facing: "up" },
          { gx: 5, gy: 19, facing: "up" },
          { gx: 4, gy: 20, facing: "up" },
          { gx: 7, gy: 20, facing: "left" },
        ],
        altarSpots: [
          { gx: 5, gy: 5, facing: "up" },
          { gx: 8, gy: 5, facing: "up" },
          { gx: 27, gy: 5, facing: "up" },
          { gx: 30, gy: 5, facing: "up" },
        ],
        residenceSpots: [
          { gx: 18, gy: 7, facing: "down" },
          { gx: 14, gy: 7, facing: "right" },
          { gx: 21, gy: 7, facing: "left" },
          { gx: 14, gy: 9, facing: "up" },
          { gx: 21, gy: 9, facing: "up" },
          { gx: 14, gy: 10, facing: "right" },
          { gx: 21, gy: 10, facing: "left" },
        ],
        extraPlazaSpots: [
          { gx: 17, gy: 13, facing: "down" },
          { gx: 12, gy: 13, facing: "right" },
          { gx: 23, gy: 13, facing: "left" },
        ],
        extraTavernSpots: [
          { gx: 3, gy: 12, facing: "up" },
          { gx: 9, gy: 12, facing: "up" },
          { gx: 4, gy: 15, facing: "right" },
          { gx: 9, gy: 15, facing: "left" },
        ],
        centerOrigin: { gx: 17, gy: 13 },
        floorLamp: { gx: 22, gy: 6 },
      };
    }

    case "atrium": {
      const desks = buildHorizontalBayDesks(deskCount);
      return {
        desks,
        deskBounds: { gx: 2, gy: 14, gw: 23, gh: 6 },
        meetingRoom: buildMeetingRoom(2, 5, "south"),
        trophyShelf: buildTrophyShelf(14, 6),
        whiteboard: buildWhiteboard(20, 6),
        espressoBar: buildEspressoBar(26, 6, false),
        lounge: buildLounge(26, 15),
        bedroom,
        plantAnchors: [
          { gx: 1, gy: 5 },
          { gx: 12, gy: 5 },
          { gx: 25, gy: 5 },
          { gx: 36, gy: 5 },
          { gx: 1, gy: 21 },
          { gx: 13, gy: 21 },
          { gx: 25, gy: 21 },
          { gx: 36, gy: 21 },
        ],
        gateSpots: [
          { gx: 15, gy: 11, facing: "down" },
          { gx: 17, gy: 11, facing: "down" },
          { gx: 19, gy: 11, facing: "down" },
          { gx: 21, gy: 11, facing: "left" },
        ],
        altarSpots: [
          { gx: 15, gy: 5, facing: "up" },
          { gx: 18, gy: 5, facing: "up" },
          { gx: 21, gy: 5, facing: "up" },
          { gx: 23, gy: 5, facing: "up" },
        ],
        residenceSpots: [
          { gx: 31, gy: 16, facing: "down" },
          { gx: 27, gy: 16, facing: "right" },
          { gx: 34, gy: 16, facing: "left" },
          { gx: 27, gy: 18, facing: "up" },
          { gx: 34, gy: 18, facing: "up" },
          { gx: 27, gy: 19, facing: "right" },
          { gx: 34, gy: 19, facing: "left" },
        ],
        extraPlazaSpots: [
          { gx: 17, gy: 12, facing: "down" },
          { gx: 24, gy: 12, facing: "left" },
          { gx: 18, gy: 9, facing: "down" },
        ],
        extraTavernSpots: [
          { gx: 27, gy: 11, facing: "up" },
          { gx: 29, gy: 11, facing: "up" },
          { gx: 31, gy: 11, facing: "up" },
          { gx: 33, gy: 11, facing: "up" },
          { gx: 34, gy: 10, facing: "left" },
        ],
        centerOrigin: { gx: 18, gy: 12 },
        floorLamp: { gx: 35, gy: 15 },
      };
    }

    case "panoramic": {
      const desks = buildPanoramicTwinDesks(deskCount);
      return {
        desks,
        deskBounds: { gx: 2, gy: 6, gw: 34, gh: 6 },
        whiteboard: buildWhiteboard(15, 6),
        trophyShelf: buildTrophyShelf(19, 6),
        espressoBar: buildEspressoBar(2, 14, false),
        lounge: buildLounge(13, 15),
        bedroom,
        meetingRoom: buildMeetingRoom(25, 14, "north"),
        plantAnchors: [
          { gx: 1, gy: 5 },
          { gx: 13, gy: 5 },
          { gx: 24, gy: 5 },
          { gx: 36, gy: 5 },
          { gx: 1, gy: 21 },
          { gx: 12, gy: 21 },
          { gx: 24, gy: 21 },
          { gx: 36, gy: 21 },
        ],
        gateSpots: [
          { gx: 16, gy: 11, facing: "down" },
          { gx: 18, gy: 11, facing: "down" },
          { gx: 20, gy: 11, facing: "down" },
          { gx: 22, gy: 11, facing: "left" },
        ],
        altarSpots: [
          { gx: 15, gy: 5, facing: "up" },
          { gx: 17, gy: 5, facing: "up" },
          { gx: 20, gy: 5, facing: "up" },
          { gx: 22, gy: 5, facing: "up" },
        ],
        residenceSpots: [
          { gx: 18, gy: 16, facing: "down" },
          { gx: 14, gy: 16, facing: "right" },
          { gx: 21, gy: 16, facing: "left" },
          { gx: 14, gy: 18, facing: "up" },
          { gx: 21, gy: 18, facing: "up" },
          { gx: 14, gy: 19, facing: "right" },
          { gx: 21, gy: 19, facing: "left" },
        ],
        extraPlazaSpots: [
          { gx: 18, gy: 13, facing: "down" },
          { gx: 12, gy: 13, facing: "right" },
          { gx: 24, gy: 13, facing: "left" },
        ],
        extraTavernSpots: [
          { gx: 3, gy: 19, facing: "up" },
          { gx: 5, gy: 19, facing: "up" },
          { gx: 7, gy: 19, facing: "up" },
          { gx: 9, gy: 19, facing: "up" },
          { gx: 10, gy: 18, facing: "left" },
        ],
        centerOrigin: { gx: 18, gy: 13 },
        floorLamp: { gx: 22, gy: 15 },
      };
    }
  }
}

function buildWindows(): OfficeWindowSegment[] {
  return [
    { id: "win_north_west", side: "north", start: 2, length: 10, mullions: 2 },
    { id: "win_north_center", side: "north", start: 14, length: 10, mullions: 2 },
    { id: "win_north_east", side: "north", start: 26, length: 10, mullions: 2 },
    { id: "win_west_main", side: "west", start: 6, length: 12, mullions: 2 },
  ];
}

function buildPlants(
  anchors: OfficeGridPoint[],
  theme: OfficeThemeSpec,
  rng: () => number,
): OfficePlantSpec[] {
  const pots: OfficePotStyle[] = ["terracotta", "ceramic_cream", "ceramic_sage", "matte_stone"];
  const allKinds: OfficePlantKind[] = ["monstera", "fiddle", "olive", "bamboo"];
  const plants: OfficePlantSpec[] = [];
  for (let i = 0; i < anchors.length; i++) {
    // Keep at least 6 lush corner/accent plants while giving slight per-seed organic variety
    if (i >= 4 && rng() < 0.2) continue;
    const anchor = anchors[i];
    const kind = rng() < 0.72
      ? theme.preferredPlants[Math.floor(rng() * theme.preferredPlants.length)]
      : allKinds[Math.floor(rng() * allKinds.length)];
    const pot = pots[Math.floor(rng() * pots.length)];
    plants.push({
      id: `plant_${i + 1}`,
      kind,
      pot,
      gx: anchor.gx,
      gy: anchor.gy,
      scale: Number((0.92 + rng() * 0.22).toFixed(2)),
    });
  }
  return plants;
}

function buildDecor(floorLamp: OfficeGridPoint, rng: () => number): OfficeDecorSpec {
  const artVariants: Array<"bauhaus" | "botanical" | "horizon" | "calligraphy"> = [
    "bauhaus",
    "botanical",
    "horizon",
    "calligraphy",
  ];
  const v1 = artVariants[Math.floor(rng() * artVariants.length)];
  const v2 = artVariants[(artVariants.indexOf(v1) + 1 + Math.floor(rng() * 3)) % artVariants.length];
  return {
    wallClock: { gx: 13, gy: 2, wall: "north" },
    framedArt: [
      { id: "art_pier_1", gx: 24, gy: 2, gw: 2, wall: "north", variant: v1 },
      { id: "art_pier_2", gx: 1, gy: 2, gw: 1, wall: "north", variant: v2 },
    ],
    floorLamp: { gx: floorLamp.gx, gy: floorLamp.gy },
  };
}

// ---------------------------------------------------------------------------
// BFS Reachability Check & Deterministic Layout Generator
// ---------------------------------------------------------------------------

/** Run 4-connected BFS over `walkableGrid` (`0 = walkable`, `1 = solid`) from `origin`. */
export function verifyOfficeReachability(
  cols: number,
  rows: number,
  walkableGrid: readonly number[],
  origin: OfficeGridPoint,
  targets: Array<{ id: string; gx: number; gy: number }>,
): OfficeReachabilityReport {
  const total = cols * rows;
  const idx = (x: number, y: number) => y * cols + x;
  const inBounds = (x: number, y: number) => x >= 0 && x < cols && y >= 0 && y < rows;

  let totalWalkableCount = 0;
  for (let i = 0; i < total; i++) {
    if (walkableGrid[i] === 0) totalWalkableCount++;
  }

  let startX = Math.round(origin.gx);
  let startY = Math.round(origin.gy);
  if (!inBounds(startX, startY) || walkableGrid[idx(startX, startY)] !== 0) {
    // Fallback to nearest walkable center tile
    outer: for (let r = 1; r <= 10; r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          const nx = startX + dx;
          const ny = startY + dy;
          if (inBounds(nx, ny) && walkableGrid[idx(nx, ny)] === 0) {
            startX = nx;
            startY = ny;
            break outer;
          }
        }
      }
    }
  }

  const visited = new Uint8Array(total);
  const queue: number[] = [];
  let reachableCount = 0;

  if (inBounds(startX, startY) && walkableGrid[idx(startX, startY)] === 0) {
    const startIdx = idx(startX, startY);
    visited[startIdx] = 1;
    queue.push(startIdx);
    reachableCount = 1;
  }

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    const cx = cur % cols;
    const cy = (cur / cols) | 0;
    const neighbors: Array<[number, number]> = [
      [cx + 1, cy],
      [cx - 1, cy],
      [cx, cy + 1],
      [cx, cy - 1],
    ];
    for (const [nx, ny] of neighbors) {
      if (!inBounds(nx, ny)) continue;
      const ni = idx(nx, ny);
      if (walkableGrid[ni] === 0 && !visited[ni]) {
        visited[ni] = 1;
        reachableCount++;
        queue.push(ni);
      }
    }
  }

  const unreachableIds: string[] = [];
  for (const t of targets) {
    const tx = Math.round(t.gx);
    const ty = Math.round(t.gy);
    if (!inBounds(tx, ty) || walkableGrid[idx(tx, ty)] !== 0 || !visited[idx(tx, ty)]) {
      unreachableIds.push(t.id);
    }
  }

  return {
    origin: { gx: startX, gy: startY },
    reachableCount,
    totalWalkableCount,
    allSlotsReachable: unreachableIds.length === 0,
    unreachableIds,
  };
}

function makeGroupCode(seedHash: number): string {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const letter = letters[seedHash % letters.length];
  const digit = ((seedHash >>> 8) % 9) + 1;
  return `#${letter}${digit}`;
}

/**
 * Deterministic seeded 「一群一户」 Modern Office Layout generator.
 * Same `(groupId, layoutSeed, citizenCount)` ALWAYS produces an identical layout across all 3 engines.
 */
export function generateOfficeLayout(
  groupId: string,
  layoutSeed = 0,
  citizenCount = 4,
): OfficeLayout {
  const safeGroupId = String(groupId || "default-group").trim() || "default-group";
  const safeSeed = Number.isFinite(Number(layoutSeed)) ? Math.trunc(Number(layoutSeed)) : 0;
  const safeCitizenCount = Number.isFinite(Number(citizenCount))
    ? Math.max(1, Math.min(40, Math.floor(Number(citizenCount))))
    : 4;

  const rawHash = hashString(`${safeGroupId}:${safeSeed}`);
  const seedHash = avalanche32(rawHash);
  const rng = createSeededRng(seedHash);

  const combo = seedHash % 16;
  const archetypeId = OFFICE_ARCHETYPE_IDS[combo % OFFICE_ARCHETYPE_IDS.length];
  const themeId = OFFICE_THEME_IDS[Math.floor(combo / OFFICE_ARCHETYPE_IDS.length) % OFFICE_THEME_IDS.length];
  const theme = OFFICE_THEMES[themeId];
  const archMeta = OFFICE_ARCHETYPE_META[archetypeId];
  const deskCount = computeDeskCount(safeCitizenCount);

  const bp = buildArchetypeBlueprint(archetypeId, deskCount, OFFICE_BEDROOM_PALETTES[themeId]);
  const plants = buildPlants(bp.plantAnchors, theme, rng);
  const decor = buildDecor(bp.floorLamp, rng);
  const windows = buildWindows();

  // Build collision / walkableGrid (0 = walkable, 1 = solid), moveCost, and zoneGrid
  const cols = OFFICE_COLS;
  const rows = OFFICE_ROWS;
  const total = cols * rows;
  const walkableGrid = new Array<number>(total).fill(0);
  const moveCost = new Array<number>(total).fill(1.0);
  const zoneGrid = new Array<TownZoneId | null>(total).fill("plaza");

  const idx = (gx: number, gy: number) => gy * cols + gx;
  const inBounds = (gx: number, gy: number) => gx >= 0 && gx < cols && gy >= 0 && gy < rows;

  const setSolid = (gx: number, gy: number) => {
    if (!inBounds(gx, gy)) return;
    const i = idx(gx, gy);
    walkableGrid[i] = 1;
    moveCost[i] = 0;
  };
  const setOpen = (gx: number, gy: number, cost = 1.0) => {
    if (!inBounds(gx, gy)) return;
    const i = idx(gx, gy);
    walkableGrid[i] = 0;
    moveCost[i] = cost;
  };
  const fillSolidRect = (r: OfficeGridRect) => {
    for (let y = r.gy; y < r.gy + r.gh; y++) {
      for (let x = r.gx; x < r.gx + r.gw; x++) setSolid(x, y);
    }
  };
  const fillZoneRect = (r: OfficeGridRect, zone: TownZoneId, cost = 1.0) => {
    for (let y = r.gy; y < r.gy + r.gh; y++) {
      for (let x = r.gx; x < r.gx + r.gw; x++) {
        if (!inBounds(x, y)) continue;
        const i = idx(x, y);
        zoneGrid[i] = zone;
        if (walkableGrid[i] === 0) moveCost[i] = cost;
      }
    }
  };

  // 1. Exterior walls & void: everything outside main office floor (1..36, 5..21) starts solid (`zoneGrid = null`).
  //    The attached east-wing bedroom annex interior floor (`bp.bedroom.floorRect`) is carved open in step 3d2 below,
  //    keeping all void tiles outside main + annex strictly solid (`walkableGrid = 1`, `zoneGrid = null`)!
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      if (
        y < OFFICE_FLOOR_BOUNDS.minY ||
        y > OFFICE_FLOOR_BOUNDS.maxY ||
        x < OFFICE_FLOOR_BOUNDS.minX ||
        x > OFFICE_FLOOR_BOUNDS.maxX
      ) {
        setSolid(x, y);
        zoneGrid[idx(x, y)] = null;
      }
    }
  }

  // 2. Semantic zone regions
  fillZoneRect(bp.deskBounds, "workshop", 1.05);
  fillZoneRect(
    { gx: bp.meetingRoom.gx, gy: bp.meetingRoom.gy, gw: bp.meetingRoom.gw, gh: bp.meetingRoom.gh },
    "guild_board",
    1.1,
  );
  fillZoneRect(
    { gx: bp.espressoBar.gx, gy: bp.espressoBar.gy, gw: bp.espressoBar.gw, gh: bp.espressoBar.gh },
    "tavern",
    1.05,
  );
  fillZoneRect(bp.lounge.rug, "plaza", 1.15);
  fillZoneRect(
    { gx: bp.bedroom.gx, gy: bp.bedroom.gy, gw: bp.bedroom.gw, gh: bp.bedroom.gh },
    "bedroom",
    1.15,
  );
  fillZoneRect(
    { gx: bp.whiteboard.gx, gy: bp.whiteboard.gy, gw: bp.whiteboard.gw, gh: bp.whiteboard.gh + 2 },
    "library",
    1.05,
  );
  fillZoneRect(
    { gx: bp.trophyShelf.gx, gy: bp.trophyShelf.gy, gw: bp.trophyShelf.gw, gh: bp.trophyShelf.gh + 1 },
    "trophy_shelf",
    1.05,
  );

  // 3. Solid architectural partitions & furniture footprints
  // 3a. Workstations
  for (const desk of bp.desks) {
    fillSolidRect({ gx: desk.gx, gy: desk.gy, gw: desk.gw, gh: desk.gh });
  }

  // 3b. Glass Strategy Room walls (with 2-tile-wide open sliding doorway!) + oval conference table
  const mr = bp.meetingRoom;
  for (let x = mr.gx; x < mr.gx + mr.gw; x++) {
    setSolid(x, mr.gy);
    setSolid(x, mr.gy + mr.gh - 1);
  }
  for (let y = mr.gy; y < mr.gy + mr.gh; y++) {
    setSolid(mr.gx, y);
    setSolid(mr.gx + mr.gw - 1, y);
  }
  for (let dx = 0; dx < mr.door.width; dx++) {
    setOpen(mr.door.gx + dx, mr.door.gy, 1.0);
    setOpen(mr.door.gx + dx, mr.door.approachY, 1.0);
  }
  fillSolidRect(mr.table.solidRect);

  // 3c. Espresso Bar credenza, terrazzo island counter & optional bistro table
  fillSolidRect(bp.espressoBar.credenza);
  fillSolidRect(bp.espressoBar.counter);
  if (bp.espressoBar.bistroTable) {
    fillSolidRect(bp.espressoBar.bistroTable.solidRect);
  }

  // 3d. Cozy Lounge sofa back & coffee table (sofa cushion row directly in front remains walkable seats!)
  fillSolidRect(bp.lounge.sofa);
  fillSolidRect(bp.lounge.coffeeTable);

  // 3d2. Attached East-Wing Bedroom Annex: carve interior floor open, seal perimeter walls, open 2-tile doorway, place beds & nightstands
  const br = bp.bedroom;
  for (let y = br.floorRect.gy; y < br.floorRect.gy + br.floorRect.gh; y++) {
    for (let x = br.floorRect.gx; x < br.floorRect.gx + br.floorRect.gw; x++) {
      setOpen(x, y, 1.15);
    }
  }
  for (const wall of br.walls) {
    fillSolidRect({ gx: wall.gx, gy: wall.gy, gw: wall.gw, gh: wall.gh });
  }
  if (br.door.side === "west" || br.door.side === "east") {
    const insideX = br.door.side === "west" ? br.door.gx + 1 : br.door.gx - 1;
    for (let dy = 0; dy < br.door.width; dy++) {
      setOpen(br.door.gx, br.door.gy + dy, 1.0);
      setOpen(br.door.approachX, br.door.gy + dy, 1.0);
      setOpen(insideX, br.door.gy + dy, 1.0);
    }
  } else {
    for (let dx = 0; dx < br.door.width; dx++) {
      setOpen(br.door.gx + dx, br.door.gy, 1.0);
      setOpen(br.door.gx + dx, br.door.approachY, 1.0);
    }
  }
  for (const bed of br.beds) {
    fillSolidRect({ gx: bed.gx, gy: bed.gy, gw: bed.gw, gh: bed.gh });
  }
  for (const ns of br.nightstands) {
    fillSolidRect({ gx: ns.gx, gy: ns.gy, gw: ns.gw, gh: ns.gh });
  }

  // 3e. Rolling Star Whiteboard & Trophy Display Shelf
  fillSolidRect({ gx: bp.whiteboard.gx, gy: bp.whiteboard.gy, gw: bp.whiteboard.gw, gh: bp.whiteboard.gh });
  fillSolidRect({ gx: bp.trophyShelf.gx, gy: bp.trophyShelf.gy, gw: bp.trophyShelf.gw, gh: bp.trophyShelf.gh });

  // 3f. Potted plants on safe perimeter corners
  for (const plant of plants) {
    setSolid(plant.gx, plant.gy);
  }

  // 4. Populate ALL semantic slots covering all 9 TownZoneIds + backend semanticSlotId names
  const slots: Record<string, OfficeSlot> = {};
  const addSlot = (
    id: string,
    zone: TownZoneId,
    gx: number,
    gy: number,
    facing: OfficeFacing,
    activityHint: string,
    extra: Partial<OfficeSlot> = {},
  ) => {
    const slot: OfficeSlot = {
      id,
      zone,
      gx,
      gy,
      tx: gx,
      ty: gy,
      facing,
      activityHint,
      ...extra,
    };
    slots[id] = slot;
  };

  // 4a. Workshop desks (4..12 elastic desks)
  for (const desk of bp.desks) {
    addSlot(desk.slotId, "workshop", desk.chairX, desk.chairY, desk.facing, "work_desk", {
      seated: true,
      seatOffsetY: -2,
      deskId: desk.id,
    });
  }

  // 4b. Glass Strategy Room (`guild_board`) — meeting chairs + doorway briefing host
  for (const chair of mr.chairs) {
    if (!chair.slotId) continue;
    addSlot(chair.slotId, "guild_board", chair.gx, chair.gy, chair.facing, "inspect_board", {
      seated: true,
      seatOffsetY: -2,
    });
  }
  addSlot("board_host_1", "guild_board", mr.door.gx, mr.door.approachY, mr.door.side === "south" ? "down" : "up", "inspect_board");
  addSlot(
    "board_brief_1",
    "guild_board",
    mr.door.gx + 1,
    mr.door.approachY,
    mr.door.side === "south" ? "up" : "down",
    "chat_pair",
  );

  // 4c. Specialty Espresso Bar (`tavern`) — barista anchor + bar stools + bistro/lounge spots
  addSlot(
    bp.espressoBar.baristaSpot.slotId,
    "tavern",
    bp.espressoBar.baristaSpot.gx,
    bp.espressoBar.baristaSpot.gy,
    bp.espressoBar.baristaSpot.facing,
    "idle",
  );
  for (const stool of bp.espressoBar.stools) {
    if (!stool.slotId) continue;
    addSlot(stool.slotId, "tavern", stool.gx, stool.gy, stool.facing, "sit_coffee", {
      seated: true,
      seatOffsetY: -2,
    });
  }
  if (bp.espressoBar.bistroTable) {
    for (const c of bp.espressoBar.bistroTable.chairs) {
      if (!c.slotId) continue;
      addSlot(c.slotId, "tavern", c.gx, c.gy, c.facing, "sit_coffee", {
        seated: true,
        seatOffsetY: -2,
      });
    }
  } else {
    // Compact espresso bar still provides tavern_seat_4 & tavern_lounge_1..4 cleanly
    const s4 = bp.extraTavernSpots[0];
    addSlot("tavern_seat_4", "tavern", s4.gx, s4.gy, s4.facing, "sit_coffee");
    const l1 = bp.extraTavernSpots[1];
    addSlot("tavern_lounge_1", "tavern", l1.gx, l1.gy, l1.facing, "chat_pair");
  }
  const loungeStartIdx = bp.espressoBar.bistroTable ? 0 : 2;
  for (let i = 0; i < 3; i++) {
    const pt = bp.extraTavernSpots[(loungeStartIdx + i) % bp.extraTavernSpots.length];
    addSlot(`tavern_lounge_${i + 2}`, "tavern", pt.gx, pt.gy, pt.facing, "chat_pair");
  }

  // 4d. Cozy Lounge & Central Atrium (`plaza`)
  for (const seat of bp.lounge.seats) {
    if (!seat.slotId) continue;
    if (seat.slotId.startsWith("residence_")) continue;
    addSlot(seat.slotId, "plaza", seat.gx, seat.gy, seat.facing, seat.slotId.includes("alert") ? "alert_help" : "chat_pair", {
      seated: seat.id.startsWith("sofa_") || seat.id.startsWith("pouf_"),
      seatOffsetY: seat.id.startsWith("sofa_") ? -2 : 0,
    });
  }
  addSlot("plaza_alert_3", "plaza", bp.extraPlazaSpots[0].gx, bp.extraPlazaSpots[0].gy, bp.extraPlazaSpots[0].facing, "alert_help");
  addSlot("plaza_alert_4", "plaza", bp.extraPlazaSpots[1].gx, bp.extraPlazaSpots[1].gy, bp.extraPlazaSpots[1].facing, "cheer_deliver");
  addSlot("plaza_post_1", "plaza", bp.extraPlazaSpots[2].gx, bp.extraPlazaSpots[2].gy, bp.extraPlazaSpots[2].facing, "idle");

  // 4e. Rolling Frosted Star Whiteboard (`library`)
  for (const spot of bp.whiteboard.standSpots) {
    if (!spot.slotId) continue;
    addSlot(spot.slotId, "library", spot.gx, spot.gy, spot.facing, "read_memory");
  }

  // 4f. Studio Trophy Display Shelf (`trophy_shelf`)
  for (const spot of bp.trophyShelf.viewSpots) {
    if (!spot.slotId) continue;
    addSlot(spot.slotId, "trophy_shelf", spot.gx, spot.gy, spot.facing, "inspect_board");
  }

  // 4g. Quiet Rest / Cozy Sofa Nap Corner (`residence`)
  const sofaNap = bp.lounge.seats.find((s) => s.slotId === "residence_sleep_1");
  if (sofaNap) {
    addSlot("residence_sleep_1", "residence", sofaNap.gx, sofaNap.gy, sofaNap.facing, "nap", {
      seated: true,
      indoor: true,
      capacity: 4,
      seatOffsetY: -2,
    });
  }
  for (let i = 0; i < 3; i++) {
    const pt = bp.residenceSpots[i];
    addSlot(`residence_sleep_${i + 2}`, "residence", pt.gx, pt.gy, pt.facing, "nap", {
      indoor: true,
      capacity: 4,
    });
  }
  for (let i = 0; i < 4; i++) {
    const pt = bp.residenceSpots[3 + i];
    addSlot(`residence_porch_${i + 1}`, "residence", pt.gx, pt.gy, pt.facing, "idle");
  }

  // 4g2. Cozy Partitioned Bedroom (`bedroom`) — 4 single beds (capacity=1, distinct approach tiles) + 2 aisle spots
  for (const bed of br.beds) {
    addSlot(bed.slotId, "bedroom", bed.approachX, bed.approachY, bed.facing, "sleep", {
      indoor: true,
      capacity: 1,
      bedId: bed.id,
      sleepX: bed.sleepX,
      sleepY: bed.sleepY,
    });
  }
  addSlot("bedroom_idle_1", "bedroom", br.gx + 3, br.gy + 3, "right", "idle", { indoor: true });
  addSlot("bedroom_idle_2", "bedroom", br.gx + 5, br.gy + 4, "left", "idle", { indoor: true });

  // 4h. Entry / Expedition Corridor (`gate`)
  for (let i = 0; i < bp.gateSpots.length; i++) {
    const pt = bp.gateSpots[i];
    addSlot(`gate_dock_${i + 1}`, "gate", pt.gx, pt.gy, pt.facing, "carry_depart");
  }

  // 4i. Panoramic Window Overlook (`altar`)
  for (let i = 0; i < bp.altarSpots.length; i++) {
    const pt = bp.altarSpots[i];
    addSlot(`altar_stone_${i + 1}`, "altar", pt.gx, pt.gy, pt.facing, "idle");
  }

  // 5. Resident Anchors (Barista behind espresso bar, Guild coordinator by glass strategy door, Postman in central atrium)
  const residentAnchors: OfficeResidentAnchor[] = [
    {
      residentId: "resident:tavern_keeper",
      zone: "tavern",
      homeSlotId: "tavern_bar_1",
      slotId: "tavern_bar_1",
      gx: bp.espressoBar.baristaSpot.gx,
      gy: bp.espressoBar.baristaSpot.gy,
      tx: bp.espressoBar.baristaSpot.gx,
      ty: bp.espressoBar.baristaSpot.gy,
      facing: "down",
      patrolSlots: ["tavern_bar_1", "tavern_seat_2", "tavern_lounge_2"],
    },
    {
      residentId: "resident:guild_maid",
      zone: "guild_board",
      homeSlotId: "board_host_1",
      slotId: "board_host_1",
      gx: slots.board_host_1.gx,
      gy: slots.board_host_1.gy,
      tx: slots.board_host_1.gx,
      ty: slots.board_host_1.gy,
      facing: slots.board_host_1.facing,
      patrolSlots: ["board_host_1", "board_brief_1", "board_watch_1"],
    },
    {
      residentId: "resident:postman",
      zone: "plaza",
      homeSlotId: "plaza_post_1",
      slotId: "plaza_post_1",
      gx: slots.plaza_post_1.gx,
      gy: slots.plaza_post_1.gy,
      tx: slots.plaza_post_1.gx,
      ty: slots.plaza_post_1.gy,
      facing: slots.plaza_post_1.facing,
      patrolSlots: ["plaza_post_1", "plaza_alert_3", "trophy_view_2", "tavern_lounge_2"],
    },
  ];

  // 6. Interactive Zones & All-9 Zone Summaries
  const boundsOfPoints = (pts: Array<{ gx: number; gy: number }>): OfficeGridRect => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const p of pts) {
      if (p.gx < minX) minX = p.gx;
      if (p.gy < minY) minY = p.gy;
      if (p.gx > maxX) maxX = p.gx;
      if (p.gy > maxY) maxY = p.gy;
    }
    return {
      gx: minX,
      gy: minY,
      gw: Math.max(2, maxX - minX + 1),
      gh: Math.max(2, maxY - minY + 1),
    };
  };

  const gateBounds = boundsOfPoints(bp.gateSpots);
  const altarBounds = boundsOfPoints(bp.altarSpots);
  const residenceBounds = boundsOfPoints(bp.residenceSpots);

  const interactiveZones: OfficeInteractiveZone[] = [
    {
      id: "meeting_room",
      zone: "guild_board",
      action: "territory_map",
      label: "玻璃战略室",
      hoverLabel: "玻璃战略室 · 疆域图",
      bounds: { gx: mr.gx, gy: mr.gy, gw: mr.gw, gh: mr.gh },
      centerX: mr.gx + mr.gw * 0.5,
      centerY: mr.gy + mr.gh * 0.5,
      cameraPreset: "strategy",
    },
    {
      id: "sprint_board",
      zone: "guild_board",
      action: "board",
      label: "任务看板",
      hoverLabel: "团队任务看板 · 发布任务",
      bounds: { gx: mr.sprintBoard.gx - 1, gy: mr.sprintBoard.gy, gw: 2, gh: 1 },
      centerX: mr.sprintBoard.gx,
      centerY: mr.sprintBoard.gy + 0.5,
      cameraPreset: "strategy",
    },
    {
      id: "whiteboard",
      zone: "library",
      action: "star_map",
      label: "磨砂星空白板",
      hoverLabel: "磨砂星空白板 · 群星星图",
      bounds: { gx: bp.whiteboard.gx, gy: bp.whiteboard.gy, gw: bp.whiteboard.gw, gh: bp.whiteboard.gh + 1 },
      centerX: bp.whiteboard.gx + bp.whiteboard.gw * 0.5,
      centerY: bp.whiteboard.gy + 0.8,
      cameraPreset: "lounge",
    },
    {
      id: "espresso_bar",
      zone: "tavern",
      action: "tavern",
      label: "意式咖啡吧",
      hoverLabel: "意式咖啡吧 · 茶水间与简报",
      bounds: { gx: bp.espressoBar.gx, gy: bp.espressoBar.gy, gw: bp.espressoBar.gw, gh: bp.espressoBar.gh },
      centerX: bp.espressoBar.gx + bp.espressoBar.gw * 0.5,
      centerY: bp.espressoBar.gy + Math.min(5, bp.espressoBar.gh * 0.5),
      cameraPreset: "coffee",
    },
    {
      id: "trophy_shelf",
      zone: "trophy_shelf",
      action: "trophies",
      label: "工作室纪念架",
      hoverLabel: "工作室纪念架 · 成就陈列",
      bounds: { gx: bp.trophyShelf.gx, gy: bp.trophyShelf.gy, gw: bp.trophyShelf.gw, gh: bp.trophyShelf.gh + 1 },
      centerX: bp.trophyShelf.gx + bp.trophyShelf.gw * 0.5,
      centerY: bp.trophyShelf.gy + 0.8,
      cameraPreset: "lounge",
    },
    {
      id: "bedroom",
      zone: "bedroom",
      action: "bedroom",
      label: "温馨卧室",
      hoverLabel: "温馨卧室 · 午休与夜宿",
      bounds: { gx: br.gx, gy: br.gy, gw: br.gw, gh: br.gh },
      centerX: br.gx + br.gw * 0.5,
      centerY: br.gy + br.gh * 0.5,
      cameraPreset: "bedroom",
    },
    {
      id: "cozy_lounge",
      zone: "plaza",
      action: "lounge",
      label: "中庭休闲区",
      hoverLabel: "中庭休闲沙发区",
      bounds: bp.lounge.rug,
      centerX: bp.lounge.gx + bp.lounge.gw * 0.5,
      centerY: bp.lounge.gy + bp.lounge.gh * 0.5,
      cameraPreset: "lounge",
    },
    {
      id: "workstation_bay",
      zone: "workshop",
      action: "desks",
      label: "研发工位区",
      hoverLabel: "研发工位区 · 查看与派发任务",
      bounds: bp.deskBounds,
      centerX: bp.deskBounds.gx + bp.deskBounds.gw * 0.5,
      centerY: bp.deskBounds.gy + bp.deskBounds.gh * 0.5,
      cameraPreset: "desks",
    },
  ];

  const zoneConfigs: Array<{
    id: TownZoneId;
    label: string;
    hoverLabel: string;
    action: OfficeZoneAction;
    bounds: OfficeGridRect;
  }> = [
    {
      id: "guild_board",
      label: OFFICE_ZONE_LABELS.guild_board,
      hoverLabel: "玻璃战略室 · 疆域图",
      action: "territory_map",
      bounds: { gx: mr.gx, gy: mr.gy, gw: mr.gw, gh: mr.gh },
    },
    {
      id: "tavern",
      label: OFFICE_ZONE_LABELS.tavern,
      hoverLabel: "意式咖啡吧 · 茶水间与简报",
      action: "tavern",
      bounds: { gx: bp.espressoBar.gx, gy: bp.espressoBar.gy, gw: bp.espressoBar.gw, gh: bp.espressoBar.gh },
    },
    {
      id: "plaza",
      label: OFFICE_ZONE_LABELS.plaza,
      hoverLabel: "中庭休闲沙发区",
      action: "lounge",
      bounds: bp.lounge.rug,
    },
    {
      id: "workshop",
      label: OFFICE_ZONE_LABELS.workshop,
      hoverLabel: "研发工位区 · 查看与派发任务",
      action: "desks",
      bounds: bp.deskBounds,
    },
    {
      id: "library",
      label: OFFICE_ZONE_LABELS.library,
      hoverLabel: "磨砂星空白板 · 群星星图",
      action: "star_map",
      bounds: { gx: bp.whiteboard.gx, gy: bp.whiteboard.gy, gw: bp.whiteboard.gw, gh: bp.whiteboard.gh + 2 },
    },
    {
      id: "trophy_shelf",
      label: OFFICE_ZONE_LABELS.trophy_shelf,
      hoverLabel: "工作室纪念架 · 成就陈列",
      action: "trophies",
      bounds: { gx: bp.trophyShelf.gx, gy: bp.trophyShelf.gy, gw: bp.trophyShelf.gw, gh: bp.trophyShelf.gh + 1 },
    },
    {
      id: "gate",
      label: OFFICE_ZONE_LABELS.gate,
      hoverLabel: "迎宾走廊 · 协作与巡检",
      action: "board",
      bounds: gateBounds,
    },
    {
      id: "altar",
      label: OFFICE_ZONE_LABELS.altar,
      hoverLabel: `全景落地窗 · ${theme.exteriorLabel}`,
      action: "lounge",
      bounds: altarBounds,
    },
    {
      id: "residence",
      label: OFFICE_ZONE_LABELS.residence,
      hoverLabel: "静谧休憩角 · 同事小憩",
      action: "lounge",
      bounds: residenceBounds,
    },
    {
      id: "bedroom",
      label: OFFICE_ZONE_LABELS.bedroom,
      hoverLabel: "温馨卧室 · 午休与夜宿",
      action: "bedroom",
      bounds: { gx: br.gx, gy: br.gy, gw: br.gw, gh: br.gh },
    },
  ];

  const allSlotsList = Object.values(slots);
  const zones = {} as Record<TownZoneId, OfficeZoneSummary>;
  for (const cfg of zoneConfigs) {
    const cx = cfg.bounds.gx + cfg.bounds.gw * 0.5;
    const cy = cfg.bounds.gy + cfg.bounds.gh * 0.5;
    zones[cfg.id] = {
      id: cfg.id,
      label: cfg.label,
      hoverLabel: cfg.hoverLabel,
      action: cfg.action,
      bounds: cfg.bounds,
      centerX: cx,
      centerY: cy,
      tx: Math.round(cx),
      ty: Math.round(cy),
      slotIds: allSlotsList.filter((s) => s.zone === cfg.id).map((s) => s.id),
    };
  }

  // 7. Camera presets derived dynamically from this archetype's zone centers
  const cameraPresets: Record<OfficeCameraPresetId, OfficeCameraPreset> = {
    overview: { id: "overview", label: "全景", gx: 20.5, gy: 13.5, zoom: 1.0 },
    desks: {
      id: "desks",
      label: "工位",
      gx: zones.workshop.centerX,
      gy: zones.workshop.centerY,
      zoom: 1.5,
    },
    strategy: {
      id: "strategy",
      label: "会议室",
      gx: zones.guild_board.centerX,
      gy: zones.guild_board.centerY,
      zoom: 1.55,
    },
    coffee: {
      id: "coffee",
      label: "咖啡吧",
      gx: bp.espressoBar.gx + bp.espressoBar.gw * 0.5,
      gy: bp.espressoBar.gy + 3.5,
      zoom: 1.55,
    },
    lounge: {
      id: "lounge",
      label: "休闲区",
      gx: zones.plaza.centerX,
      gy: zones.plaza.centerY,
      zoom: 1.5,
    },
    bedroom: {
      id: "bedroom",
      label: "卧室",
      gx: zones.bedroom.centerX,
      gy: zones.bedroom.centerY,
      zoom: 1.6,
    },
  };

  const brDoorIsVertical = br.door.side === "west" || br.door.side === "east";
  const brInsideX = br.door.side === "west" ? br.door.gx + 1 : br.door.gx - 1;
  const brDoorTargets: Array<{ id: string; gx: number; gy: number }> = [];
  for (let d = 0; d < br.door.width; d++) {
    if (brDoorIsVertical) {
      brDoorTargets.push({ id: `bedroom_door_${d}`, gx: br.door.gx, gy: br.door.gy + d });
      brDoorTargets.push({ id: `bedroom_door_approach_${d}`, gx: br.door.approachX, gy: br.door.gy + d });
      brDoorTargets.push({ id: `bedroom_door_inside_${d}`, gx: brInsideX, gy: br.door.gy + d });
    } else {
      brDoorTargets.push({ id: `bedroom_door_${d}`, gx: br.door.gx + d, gy: br.door.gy });
      brDoorTargets.push({ id: `bedroom_door_approach_${d}`, gx: br.door.gx + d, gy: br.door.approachY });
    }
  }

  // 8. Verify 100% BFS reachability for EVERY door, bed approach, desk chair, meeting chair, stool, whiteboard, trophy spot, resident & slot!
  const reachTargets: Array<{ id: string; gx: number; gy: number }> = [
    { id: "meeting_door_0", gx: mr.door.gx, gy: mr.door.gy },
    { id: "meeting_door_1", gx: mr.door.gx + 1, gy: mr.door.gy },
    { id: "meeting_door_approach", gx: mr.door.approachX, gy: mr.door.approachY },
    ...brDoorTargets,
    ...br.beds.map((b) => ({ id: `bedroom_bed:${b.id}`, gx: b.approachX, gy: b.approachY })),
    ...bp.desks.map((d) => ({ id: `desk_chair:${d.id}`, gx: d.chairX, gy: d.chairY })),
    ...mr.chairs.map((c) => ({ id: `meeting_chair:${c.id}`, gx: c.gx, gy: c.gy })),
    ...bp.espressoBar.stools.map((s) => ({ id: `espresso_stool:${s.id}`, gx: s.gx, gy: s.gy })),
    ...bp.whiteboard.standSpots.map((w) => ({ id: `whiteboard:${w.id}`, gx: w.gx, gy: w.gy })),
    ...bp.trophyShelf.viewSpots.map((t) => ({ id: `trophy:${t.id}`, gx: t.gx, gy: t.gy })),
    ...residentAnchors.map((r) => ({ id: `resident:${r.residentId}`, gx: r.gx, gy: r.gy })),
    ...allSlotsList.map((s) => ({ id: `slot:${s.id}`, gx: s.gx, gy: s.gy })),
  ];

  const reachability = verifyOfficeReachability(cols, rows, walkableGrid, bp.centerOrigin, reachTargets);

  return {
    version: 1,
    groupId: safeGroupId,
    layoutSeed: safeSeed,
    seedHash,
    groupCode: makeGroupCode(seedHash),
    citizenCount: safeCitizenCount,
    archetypeId,
    archetypeLabel: archMeta.label,
    archetypeDesc: archMeta.desc,
    themeId,
    theme,
    exteriorView: theme.exteriorView,
    cols,
    mainCols: MAIN_OFFICE_COLS,
    rows,
    tileSize: OFFICE_TILE_SIZE,
    width: OFFICE_PIXEL_WIDTH,
    mainWidth: MAIN_OFFICE_PIXEL_WIDTH,
    height: OFFICE_PIXEL_HEIGHT,
    floorBounds: OFFICE_FLOOR_BOUNDS,
    annexBounds: OFFICE_ANNEX_BOUNDS,
    desks: bp.desks,
    meetingRoom: bp.meetingRoom,
    espressoBar: bp.espressoBar,
    lounge: bp.lounge,
    bedroom: bp.bedroom,
    whiteboard: bp.whiteboard,
    trophyShelf: bp.trophyShelf,
    plants,
    decor,
    windows,
    zones,
    interactiveZones,
    slots,
    residentAnchors,
    cameraPresets,
    walkableGrid,
    collision: walkableGrid,
    moveCost,
    zoneGrid,
    reachability,
  };
}

/**
 * Helper to pick a next `layoutSeed` for a group that guarantees a visibly distinct
 * `(archetypeId, themeId)` combination from `currentSeed`.
 */
export function pickNextDistinctLayoutSeed(groupId: string, currentSeed = 0): number {
  const safeCurrent = Number.isFinite(Number(currentSeed)) ? Math.trunc(Number(currentSeed)) : 0;
  const cur = generateOfficeLayout(groupId, safeCurrent, 4);
  for (let delta = 1; delta <= 64; delta++) {
    const candidate = safeCurrent + delta;
    const next = generateOfficeLayout(groupId, candidate, 4);
    if (next.archetypeId !== cur.archetypeId && next.themeId !== cur.themeId) {
      return candidate;
    }
  }
  return safeCurrent + 1;
}

/** Find the top-most interactive office zone containing logical grid point `(gx, gy)`. */
export function getInteractiveZoneAt(
  layout: OfficeLayout,
  gx: number,
  gy: number,
): OfficeInteractiveZone | null {
  for (const z of layout.interactiveZones) {
    const b = z.bounds;
    if (gx >= b.gx && gx <= b.gx + b.gw && gy >= b.gy && gy <= b.gy + b.gh) {
      return z;
    }
  }
  return null;
}

/** Look up the semantic `TownZoneId` at logical tile `(gx, gy)`. */
export function getOfficeZoneAtTile(layout: OfficeLayout, gx: number, gy: number): TownZoneId | null {
  const tx = Math.floor(gx);
  const ty = Math.floor(gy);
  if (tx < 0 || tx >= layout.cols || ty < 0 || ty >= layout.rows) return null;
  return layout.zoneGrid[ty * layout.cols + tx];
}
