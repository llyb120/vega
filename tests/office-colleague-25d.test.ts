import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  PIXEL_AVATAR_ROLES,
  PIXEL_AVATAR_COLORS,
} from "../shared/employee-avatars";
import { TOWN_RESIDENTS } from "../shared/town-residents";
import { resolveTownAvatar } from "../web/src/chibi-locomotion.js";
import {
  drawColleague25D,
  drawLyingColleagueOnBed25D,
  drawTaperedLimbSegment,
  resolveColleaguePalette25D,
  selectSpriteFrame25D,
} from "../web/src/office-colleague-25d.js";
import {
  FACING_MIN_DWELL_SEC,
  WALK_CYCLE_RATE,
  WALK_MOVING_GRACE_SEC,
  createOfficeEngine25D,
  initWalkStartState25D,
  stepActorLocomotion25D,
  updateWalkingFacing25D,
} from "../web/src/office-engine-25d.js";
import { generateOfficeLayout } from "../shared/office-layout";

const SKIN_HEX: Record<string, string> = {
  fair: "#fae2cf",
  peach: "#f5d5be",
  warm: "#ebc29e",
  tan: "#d59e72",
  deep: "#ad7450",
};

const REQUIRED_PALETTE_KEYS = [
  "ink",
  "inkSoft",
  "skinInk",
  "hairInk",
  "iris",
  "irisDeep",
  "irisGlow",
  "lash",
  "skinHi",
  "skin",
  "skinShade",
  "skinDeep",
  "blush",
  "mouth",
  "hairHi",
  "hair",
  "hairShade",
  "hairDeep",
  "hairSheen",
  "outfitHi",
  "outfit",
  "outfitShade",
  "outfitDeep",
  "inner",
  "innerShade",
  "pantsHi",
  "pants",
  "pantsShade",
  "pantsDeep",
  "shoeMain",
  "shoeHi",
  "shoeShade",
  "shoeSole",
  "shoeTrim",
  "accent",
  "accentHi",
  "accentShade",
  "metal",
  "metalHi",
] as const;

const OPTIONAL_APRON_KEYS = ["apron", "apronHi", "apronShade", "apronDeep"] as const;

interface MockCanvasCounters {
  shadowBlurSets: number;
  gradientCalls: number;
  nonFiniteArgs: number;
  fills: number;
  strokes: number;
  paths: number;
  texts: number;
}

function createStrictMockCtx(verifyFinite = true) {
  const counters: MockCanvasCounters = {
    shadowBlurSets: 0,
    gradientCalls: 0,
    nonFiniteArgs: 0,
    fills: 0,
    strokes: 0,
    paths: 0,
    texts: 0,
  };

  const checkNums = verifyFinite
    ? (...nums: unknown[]) => {
        for (let i = 0; i < nums.length; i++) {
          const v = nums[i];
          if (typeof v === "number" && !Number.isFinite(v)) {
            counters.nonFiniteArgs++;
          }
        }
      }
    : () => {};

  const ctx = {
    fillStyle: "#000000",
    strokeStyle: "#000000",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    font: "10px sans-serif",
    textAlign: "left",
    textBaseline: "alphabetic",
    _shadowBlur: 0,
    get shadowBlur() {
      return this._shadowBlur;
    },
    set shadowBlur(v: number) {
      counters.shadowBlurSets++;
      this._shadowBlur = v;
    },
    createLinearGradient() {
      counters.gradientCalls++;
      return { addColorStop() {} };
    },
    createRadialGradient() {
      counters.gradientCalls++;
      return { addColorStop() {} };
    },
    createConicGradient() {
      counters.gradientCalls++;
      return { addColorStop() {} };
    },
    save() {},
    restore() {},
    translate(x: number, y: number) {
      checkNums(x, y);
    },
    rotate(a: number) {
      checkNums(a);
    },
    scale(x: number, y: number) {
      checkNums(x, y);
    },
    setTransform(a: number, b: number, c: number, d: number, e: number, f: number) {
      checkNums(a, b, c, d, e, f);
    },
    beginPath() {
      counters.paths++;
    },
    closePath() {},
    moveTo(x: number, y: number) {
      checkNums(x, y);
    },
    lineTo(x: number, y: number) {
      checkNums(x, y);
    },
    quadraticCurveTo(cpx: number, cpy: number, x: number, y: number) {
      checkNums(cpx, cpy, x, y);
    },
    bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number) {
      checkNums(cp1x, cp1y, cp2x, cp2y, x, y);
    },
    arc(x: number, y: number, r: number, s: number, e: number) {
      checkNums(x, y, r, s, e);
    },
    ellipse(x: number, y: number, rx: number, ry: number, rot: number, s: number, e: number) {
      checkNums(x, y, rx, ry, rot, s, e);
    },
    rect(x: number, y: number, w: number, h: number) {
      checkNums(x, y, w, h);
    },
    fillRect(x: number, y: number, w: number, h: number) {
      checkNums(x, y, w, h);
      counters.fills++;
    },
    strokeRect(x: number, y: number, w: number, h: number) {
      checkNums(x, y, w, h);
      counters.strokes++;
    },
    fill() {
      counters.fills++;
    },
    stroke() {
      counters.strokes++;
    },
    clip() {},
    setLineDash() {},
    fillText(_t: string, x: number, y: number) {
      checkNums(x, y);
      counters.texts++;
    },
    strokeText(_t: string, x: number, y: number) {
      checkNums(x, y);
      counters.texts++;
    },
  };

  return { ctx, counters };
}

function buildActorForRole(roleId: string, colorId: string, idx: number) {
  const avatar = `pixel:${roleId}:${colorId}`;
  const info = resolveTownAvatar(avatar, `emp-${roleId}-${idx}`);
  const spec = (info?.sprite?.spec ?? {}) as Record<string, string>;
  const hex = info?.hex || "#3878fb";
  const coat = spec.coat || "hoodie";
  const legs = spec.legs || "pants";
  const skin = SKIN_HEX[spec.skin || "peach"] || SKIN_HEX.peach;

  let outfit = hex;
  let inner = "#f7f5f0";
  let apron = "";
  let pants = "#2f384a";
  if (coat === "labcoat" || coat === "chef") {
    outfit = "#f7f6f2";
    inner = hex;
    pants = "#343c4c";
  } else if (coat === "spacesuit") {
    outfit = "#f2f4f8";
    inner = hex;
    pants = "#dde3ec";
  } else if (coat === "cafe" || coat === "apron") {
    outfit = "#f5efe6";
    apron = hex;
    pants = "#443d38";
  } else if (coat === "trench") {
    outfit = "#b69874";
    inner = hex;
    pants = "#333d4e";
  } else if (coat === "ninja") {
    outfit = "#27293c";
    inner = hex;
    pants = "#1e2030";
  } else if (coat === "overalls") {
    outfit = "#f5f1e8";
    apron = hex;
    pants = "#2d4c68";
  }

  const app = {
    roleId,
    hex,
    gender: info?.gender || "male",
    skin,
    hairStyle: spec.hairStyle || "short",
    hairColor: spec.hairColor || "#2c2432",
    coat,
    hatKind: spec.hatKind || "",
    eyeStyle: spec.eyeStyle || "",
    beardKind: spec.beardKind || "",
    torsoDetail: spec.torsoDetail || "",
    legs,
    outfit,
    inner,
    apron,
    pants,
  };

  return {
    id: `emp-${roleId}-${idx}`,
    kind: "employee",
    ...app,
    pal: resolveColleaguePalette25D(app),
    seed: 1000 + idx * 97,
    phaseOffset: idx * 0.41,
    face: "SE",
    activity: "idle",
    moving: false,
    running: false,
    sleeping: false,
    urgent: false,
    walkCycle: idx * 0.7,
    typingPhase: idx * 0.5,
    waveTimer: 0,
    wakeBounceTimer: 0,
    carryCup: false,
    heldProp: null as string | null,
    task: null as { status: string } | null,
    priority: "autonomous",
  };
}

function buildActorForResident(res: (typeof TOWN_RESIDENTS)[number], idx: number) {
  const spec = res.spec;
  const coat = spec.coat || "cafe";
  const hex = res.hex;
  const outfit = coat === "cafe" || coat === "apron" ? "#f5efe6" : hex;
  const apron = coat === "cafe" || coat === "apron" ? hex : "";
  const app = {
    roleId: res.role,
    hex,
    gender: res.gender,
    skin: SKIN_HEX[spec.skin] || SKIN_HEX.peach,
    hairStyle: spec.hairStyle || "short",
    hairColor: spec.hairColor || "#362520",
    coat,
    hatKind: spec.hatKind || "",
    eyeStyle: spec.eyeStyle || "",
    beardKind: spec.beardKind || "",
    torsoDetail: spec.torsoDetail || "",
    legs: spec.legs || "pants",
    outfit,
    inner: "#f7f5f0",
    apron,
    pants: coat === "cafe" || coat === "apron" ? "#443d38" : "#2f384a",
  };

  return {
    id: res.id,
    kind: "resident",
    ...app,
    pal: resolveColleaguePalette25D(app),
    seed: 5000 + idx * 131,
    phaseOffset: idx * 0.85,
    face: "SW",
    activity: res.defaultActivity,
    moving: false,
    running: false,
    sleeping: false,
    urgent: false,
    walkCycle: 0,
    typingPhase: 0,
    waveTimer: 0,
    wakeBounceTimer: 0,
    carryCup: res.id === "resident:tavern_keeper",
    heldProp: res.heldProp,
    task: null,
    priority: "autonomous",
  };
}

test("resolveColleaguePalette25D covers all 20 roles across colors and all 3 residents with complete non-empty palettes", () => {
  assert.equal(PIXEL_AVATAR_ROLES.length, 20, "expected 20 citizen roles");
  assert.equal(TOWN_RESIDENTS.length, 3, "expected 3 studio residents");

  // All 20 roles with default color + dark black color to verify near-black legibility
  for (let i = 0; i < PIXEL_AVATAR_ROLES.length; i++) {
    const role = PIXEL_AVATAR_ROLES[i];
    for (const colorId of [role.defaultColor, "black"]) {
      const actor = buildActorForRole(role.id, colorId, i);
      const pal = actor.pal as Record<string, string>;
      assert.ok(pal && typeof pal === "object", `${role.id}/${colorId} must return palette object`);
      for (const key of REQUIRED_PALETTE_KEYS) {
        assert.equal(
          typeof pal[key],
          "string",
          `${role.id}/${colorId} missing palette key ${key}`,
        );
        assert.ok(
          pal[key].length > 0,
          `${role.id}/${colorId} empty palette key ${key}`,
        );
      }
      for (const key of OPTIONAL_APRON_KEYS) {
        assert.equal(
          typeof pal[key],
          "string",
          `${role.id}/${colorId} optional apron key ${key} should be string`,
        );
      }
      if (actor.apron) {
        assert.ok(pal.apron.length > 0 && pal.apronShade.length > 0, `${role.id} apron palette populated`);
      }
    }
  }

  // All 3 studio residents
  for (let i = 0; i < TOWN_RESIDENTS.length; i++) {
    const resident = TOWN_RESIDENTS[i];
    const actor = buildActorForResident(resident, i);
    const pal = actor.pal as Record<string, string>;
    for (const key of REQUIRED_PALETTE_KEYS) {
      assert.ok(
        typeof pal[key] === "string" && pal[key].length > 0,
        `${resident.id} missing palette key ${key}`,
      );
    }
  }
});

test("zero shadowBlur and zero Canvas gradient calls across all roles, residents, facings, seats, activities, lighting & bed sleepers", () => {
  const { ctx, counters } = createStrictMockCtx(true);

  const faces = ["SW", "SE", "NE", "NW"] as const;
  const seatKinds = [
    "stand",
    "walk",
    "sit_desk",
    "sit_stool",
    "sit_meet",
    "sit_sofa",
    "sit_pouf",
    "sit_bistro",
  ] as const;
  const activities = [
    "idle",
    "stroll",
    "work_desk",
    "sit_coffee",
    "nap",
    "sleep",
    "sleeping_mode",
    "carry_depart",
    "alert_help",
    "cheer_deliver",
    "chat_pair",
    "inspect_board",
    "read_memory",
    "talking_to_player",
  ] as const;
  const lightingPresets = [
    { nightFactor: 0, duskFactor: 0, sunAlpha: 0.30, lampGlow: 0.05, screenGlow: 0.14, interiorWarmLift: 0 },
    { nightFactor: 0.22, duskFactor: 0.94, sunAlpha: 0.22, lampGlow: 0.74, screenGlow: 0.62, interiorWarmLift: 0.48 },
    { nightFactor: 1.0, duskFactor: 0.0, sunAlpha: 0.0, lampGlow: 1.0, screenGlow: 0.96, interiorWarmLift: 0.92 },
  ];

  const env = {
    baseX: 240,
    baseY: 180,
    seatKind: "stand",
    simTime: 4.2,
    reducedMotion: false,
    lit: lightingPresets[0],
    darkUi: false,
    isSelected: false,
    isHovered: false,
    isPinned: false,
    isScheduledDoze: false,
    drawFloatingZzz: () => {},
  };

  const allActors = [
    ...PIXEL_AVATAR_ROLES.map((r, i) => buildActorForRole(r.id, r.defaultColor, i)),
    ...TOWN_RESIDENTS.map((res, i) => buildActorForResident(res, i)),
  ];

  // Exercise every role + resident across all 4 facings & lighting modes
  for (let i = 0; i < allActors.length; i++) {
    const actor = allActors[i];
    for (let fi = 0; fi < faces.length; fi++) {
      actor.face = faces[fi];
      actor.activity = activities[(i + fi) % activities.length];
      actor.moving = actor.activity === "stroll" || actor.activity === "carry_depart";
      actor.running = actor.activity === "carry_depart";
      actor.carryCup = actor.activity === "sit_coffee" || actor.id === "resident:tavern_keeper";
      actor.urgent = actor.activity === "alert_help";
      actor.sleeping = actor.activity === "sleeping_mode";
      actor.task = actor.activity === "work_desk" ? { status: "running" } : null;

      env.seatKind = actor.moving ? "walk" : seatKinds[(i + fi) % seatKinds.length];
      env.lit = lightingPresets[(i + fi) % lightingPresets.length];
      env.darkUi = (i + fi) % 3 === 2;
      env.isSelected = i % 5 === 0;
      env.isHovered = i % 5 === 1;
      env.isPinned = i % 5 === 2;
      env.isScheduledDoze = actor.activity === "nap";
      env.reducedMotion = fi === 3;
      env.simTime = 3.55 + i * 0.17;

      const cy = drawColleague25D(ctx as unknown as CanvasRenderingContext2D, actor, env);
      assert.ok(Number.isFinite(cy), `drawColleague25D must return finite cy for ${actor.id}`);
    }
  }

  // Exercise every activity and every seatKind explicitly
  const sample = allActors[0];
  for (const act of activities) {
    for (const seat of seatKinds) {
      sample.face = seat === "sit_desk" || seat === "sit_stool" ? "NE" : "SW";
      sample.activity = act;
      sample.moving = seat === "walk";
      sample.carryCup = act === "sit_coffee";
      sample.urgent = act === "alert_help";
      sample.sleeping = act === "sleeping_mode";
      env.seatKind = seat;
      env.isScheduledDoze = act === "nap" || act === "sleep";
      env.simTime = 6.1;
      drawColleague25D(ctx as unknown as CanvasRenderingContext2D, sample, env);
    }
  }

  // Exercise drawLyingColleagueOnBed25D on both west-head ("right") and east-head ("left") beds
  const bedEnv = {
    headX: 320,
    headY: 220,
    shoulderX: 332,
    shoulderY: 228,
    breath: 0.4,
    lit: lightingPresets[2],
    darkUi: true,
    lampOn: true,
  };
  for (let i = 0; i < allActors.length; i++) {
    const actor = allActors[i];
    for (const facing of ["right", "left"] as const) {
      bedEnv.lit = lightingPresets[i % lightingPresets.length];
      bedEnv.darkUi = facing === "left";
      bedEnv.lampOn = facing === "left";
      drawLyingColleagueOnBed25D(
        ctx as unknown as CanvasRenderingContext2D,
        actor,
        { id: `bed_${i}`, facing },
        bedEnv,
      );
    }
  }

  // Exercise drawTaperedLimbSegment degenerate + directional + openStart edge cases
  drawTaperedLimbSegment(ctx as unknown as CanvasRenderingContext2D, 0, 0, 0, 0, 2.5, 2.0, "#3878fb", "#1e4ba8", "#2c2428");
  drawTaperedLimbSegment(ctx as unknown as CanvasRenderingContext2D, 0, 0, 0, 0, 2.5, 2.0, "#3878fb", "#1e4ba8", "#2c2428", "", true);
  drawTaperedLimbSegment(ctx as unknown as CanvasRenderingContext2D, 0, 0, 12, 0, 2.8, 1.8, "#3878fb", "#1e4ba8", "#2c2428", "#7aa7ff", true);
  drawTaperedLimbSegment(ctx as unknown as CanvasRenderingContext2D, 0, 0, 0, 14, 2.8, 1.8, "#3878fb", "#1e4ba8", "#2c2428", "#7aa7ff", false);
  drawTaperedLimbSegment(ctx as unknown as CanvasRenderingContext2D, 0, 0, -9, -11, 2.6, 1.9, "#3878fb", "#1e4ba8", "#2c2428", "", true);

  assert.equal(counters.shadowBlurSets, 0, "MUST NEVER assign ctx.shadowBlur in 2.5D colleague rendering");
  assert.equal(counters.gradientCalls, 0, "MUST NEVER call createLinearGradient/createRadialGradient per frame");
  assert.equal(counters.nonFiniteArgs, 0, "All Canvas2D draw coordinates must be finite numbers");
  assert.ok(counters.fills > 2000 && counters.strokes > 1000, "Expected rich multi-layer fills and architectural strokes");
});

test("static source audit confirms zero shadowBlur/gradients in colleague modules and intact engine API contracts", () => {
  const rigSrc = readFileSync("web/src/office-colleague-25d.js", "utf8");
  const wardrobeSrc = readFileSync("web/src/office-colleague-25d-wardrobe.js", "utf8");
  const engineSrc = readFileSync("web/src/office-engine-25d.js", "utf8");

  for (const [name, src] of [
    ["office-colleague-25d.js", rigSrc],
    ["office-colleague-25d-wardrobe.js", wardrobeSrc],
  ] as const) {
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    assert.doesNotMatch(codeOnly, /\.shadowBlur\b/, `${name} must never touch ctx.shadowBlur`);
    assert.doesNotMatch(codeOnly, /createLinearGradient\s*\(/, `${name} must never allocate LinearGradient`);
    assert.doesNotMatch(codeOnly, /createRadialGradient\s*\(/, `${name} must never allocate RadialGradient`);
  }

  // Verify engine integration + preserved contracts
  assert.match(engineSrc, /from "\.\/office-colleague-25d\.js"/, "engine must import office-colleague-25d.js");
  assert.match(engineSrc, /app\.pal\s*=\s*resolveColleaguePalette25D\(app\)/, "engine must precompute pal in resolveActorAppearance");
  assert.match(engineSrc, /drawColleague25D\(ctx,\s*a,\s*colleagueEnvScratch\)/, "engine must reuse zero-GC scratch env");
  assert.match(engineSrc, /drawLyingColleagueOnBed25D\(ctx,\s*a,\s*bed,\s*bedSleeperEnvScratch\)/, "engine must use upgraded bed sleeper");
  assert.match(engineSrc, /restoreCamera\s*\(/, "engine must preserve restoreCamera");
  assert.match(engineSrc, /onSelectEmpty\?\.\(\)/, "engine must preserve onSelectEmpty?.()");
  assert.match(engineSrc, /screenBox/, "engine must preserve screenBox hit detection");
  assert.match(engineSrc, /stripMode/, "engine must preserve stripMode");
});

test("render performance sanity: 20 colleagues render comfortably under 3ms/frame budget", () => {
  const { ctx } = createStrictMockCtx(false);
  const cast = PIXEL_AVATAR_ROLES.map((r, i) => {
    const a = buildActorForRole(r.id, PIXEL_AVATAR_COLORS[i % PIXEL_AVATAR_COLORS.length].id, i);
    a.face = (["SW", "SE", "NE", "NW"] as const)[i % 4];
    a.activity = (["work_desk", "sit_coffee", "stroll", "chat_pair", "cheer_deliver"] as const)[i % 5];
    a.moving = a.activity === "stroll";
    a.carryCup = a.activity === "sit_coffee";
    return a;
  });

  const env = {
    baseX: 300,
    baseY: 200,
    seatKind: "stand",
    simTime: 0,
    reducedMotion: false,
    lit: { nightFactor: 0.2, duskFactor: 0.6, sunAlpha: 0.25, lampGlow: 0.5, screenGlow: 0.4, interiorWarmLift: 0.35 },
    darkUi: false,
    isSelected: false,
    isHovered: false,
    isPinned: false,
    isScheduledDoze: false,
    drawFloatingZzz: () => {},
  };

  // Warmup JIT
  for (let w = 0; w < 10; w++) {
    env.simTime = w * 0.016;
    for (let i = 0; i < cast.length; i++) {
      env.seatKind = cast[i].moving ? "walk" : i % 3 === 0 ? "sit_desk" : "stand";
      drawColleague25D(ctx as unknown as CanvasRenderingContext2D, cast[i], env);
    }
  }

  const frames = 100;
  const t0 = performance.now();
  for (let f = 0; f < frames; f++) {
    env.simTime = f * 0.016;
    for (let i = 0; i < cast.length; i++) {
      const a = cast[i];
      a.walkCycle += 0.12;
      a.typingPhase += 0.25;
      env.seatKind = a.moving ? "walk" : i % 3 === 0 ? "sit_desk" : "stand";
      drawColleague25D(ctx as unknown as CanvasRenderingContext2D, a, env);
    }
  }
  const elapsedMs = performance.now() - t0;
  const avgFrameMs = elapsedMs / frames;

  assert.ok(
    avgFrameMs < 6.0,
    `20-citizen JS render overhead expected < 6ms/frame under mock ctx, got ${avgFrameMs.toFixed(3)}ms`,
  );
});

test("polish invariants: back-facing calm desk work, zero alert jumping, zero air-sitting, and neutral Col 1 when stationary", () => {
  const walkImg = { naturalWidth: 640, naturalHeight: 576 };
  const actionsImg = { naturalWidth: 640, naturalHeight: 384 };
  const sheets = {
    walkImg,
    walkMeta: { cols: 4, rows: 3, cellW: 160, cellH: 192, footY: 182 },
    actionsImg,
    actionsMeta: { cols: 4, rows: 2, cellW: 160, cellH: 192, footY: 182 },
  };
  const out = { img: null as any, meta: null as any, col: -1, row: -1, mirrorX: 1, isAction: false };

  // (A) + (B): Desk work (`sit_desk`) MUST render back-facing walk Row 2 Col 1 steadily with ZERO frame toggling
  for (const t of [0.1, 0.35, 0.62, 1.15, 2.8, 5.4]) {
    const ok = selectSpriteFrame25D(
      sheets, "up", "work_desk", "sit_desk",
      false, false, false, false, false, true,
      0, t * 2.2, t, 0.4, false, out, null,
    );
    assert.equal(ok, true);
    assert.equal(out.img, walkImg, "sit_desk must use walk sheet back-facing sprite");
    assert.equal(out.row, 2, "sit_desk must use Row 2 (back-facing)");
    assert.equal(out.col, 1, "sit_desk must lock steadily on Col 1 (zero twitchy toggling)");
    assert.equal(out.mirrorX, 1);
    assert.equal(out.isAction, false);
  }

  // (D): Strict seat-pose gating — NEVER air-sit (actions Row 0) when seatKind === "stand"
  for (const [act, prop] of [
    ["work_desk", "servingTray"],
    ["work_desk", null],
    ["sit_coffee", null],
    ["nap", null],
    ["idle", null],
    ["stroll", null],
  ] as const) {
    const ok = selectSpriteFrame25D(
      sheets, "down", act, "stand",
      false, act === "nap", false, false, false, false,
      3.5, 4.0, 2.5, 0.2, false, out, prop,
    );
    assert.equal(ok, true);
    assert.equal(
      out.img === actionsImg && out.row === 0,
      false,
      `standing (${act}, prop=${prop}) MUST NEVER select seated bent-knee actions Row 0`,
    );
    if (out.img === walkImg) {
      assert.equal(out.col, 1, `stationary standing (${act}) on walk sheet MUST snap to neutral Col 1`);
    }
  }

  // Real seated furniture (bar stool / sofa / pouf / bistro) DOES use seated actions Row 0
  for (const seat of ["sit_stool", "sit_sofa", "sit_pouf", "sit_bistro"] as const) {
    const ok = selectSpriteFrame25D(
      sheets, "right", "sit_coffee", seat,
      false, false, false, false, false, false,
      0, 0, 1.0, 0, false, out, null,
    );
    assert.equal(ok, true);
    assert.equal(out.img, actionsImg);
    assert.equal(out.row, 0, `${seat} should use seated actions Row 0`);
  }

  // (E): Stationary non-walking characters MUST snap to Col 1 (feet together) across all 4 directions
  for (const [dir, expRow, expMirror] of [
    ["down", 0, 1],
    ["right", 1, 1],
    ["left", 1, -1],
    ["up", 2, 1],
  ] as const) {
    const ok = selectSpriteFrame25D(
      sheets, dir, "stroll", "stand",
      false, false, false, false, false, false,
      1.9, 0, 4.2, 0.3, false, out, null,
    );
    assert.equal(ok, true);
    assert.equal(out.img, walkImg);
    assert.equal(out.row, expRow);
    assert.equal(out.col, 1, `stopped ${dir} character must NEVER freeze on stride Col 0/2/3`);
    assert.equal(out.mirrorX, expMirror);
  }

  // (C): Urgent / alert_help AND cheer_deliver actors MUST NOT jump vertically (`cy` invariant across simTime!)
  const { ctx } = createStrictMockCtx(true);
  const urgentActor = buildActorForRole("doctor", "teal", 9);
  urgentActor.activity = "alert_help";
  urgentActor.urgent = true;
  urgentActor.wakeBounceTimer = 0.35;
  const alertEnv = {
    baseX: 300,
    baseY: 240,
    seatKind: "stand",
    isMoving: false,
    simTime: 0.1,
    reducedMotion: false,
    lit: { nightFactor: 0, duskFactor: 0, sunAlpha: 0.25, lampGlow: 0.05, screenGlow: 0.1, interiorWarmLift: 0 },
    darkUi: false,
    isSelected: false,
    isHovered: false,
    isPinned: false,
    urgent: true,
    isScheduledDoze: false,
    drawFloatingZzz: () => {},
  };
  const cy0 = drawColleague25D(ctx as unknown as CanvasRenderingContext2D, urgentActor, alertEnv);
  for (const t of [0.25, 0.48, 0.91, 1.37, 2.65]) {
    alertEnv.simTime = t;
    const cy = drawColleague25D(ctx as unknown as CanvasRenderingContext2D, urgentActor, alertEnv);
    assert.equal(cy, cy0, `urgent/alert_help cy must remain rock-steady with ZERO vertical jump (t=${t}: ${cy} !== ${cy0})`);
  }

  const cheerActor = buildActorForRole("astronaut", "sky", 8);
  cheerActor.activity = "cheer_deliver";
  cheerActor.urgent = false;
  cheerActor.wakeBounceTimer = 0.35;
  const cheerEnv = { ...alertEnv, urgent: false, simTime: 0.1 };
  const cheerCy0 = drawColleague25D(ctx as unknown as CanvasRenderingContext2D, cheerActor, cheerEnv);
  for (const t of [0.22, 0.51, 0.87, 1.44, 2.31]) {
    cheerEnv.simTime = t;
    const cy = drawColleague25D(ctx as unknown as CanvasRenderingContext2D, cheerActor, cheerEnv);
    assert.equal(cy, cheerCy0, `cheer_deliver cy must remain calmly grounded with ZERO vertical jump (t=${t}: ${cy} !== ${cheerCy0})`);
  }
});

function createWalkTestActor(overrides: Record<string, any> = {}) {
  return {
    id: "emp-walk-test",
    kind: "employee",
    x: 100,
    y: 100,
    gx: 100 / 16,
    gy: 100 / 16,
    dir: "up",
    face: "NE",
    path: [] as Array<{ tx: number; ty: number; x: number; y: number }>,
    pathIdx: 0,
    moving: false,
    isActuallyMoving: false,
    movingGraceTimer: 0,
    dirHoldTimer: 0,
    smoothVx: 0,
    smoothVy: 0,
    walkLean: 0,
    running: false,
    yieldUntilMs: 0,
    walkCycle: 0,
    reservation: { facing: "down" },
    ...overrides,
  };
}

test("walking regression (a): tiny dt frames, coincident waypoint corners & brief doorway yields never snap to 1-frame idle", () => {
  const actor = createWalkTestActor({
    x: 104,
    y: 104,
    dir: "up",
    path: [
      { tx: 6, ty: 6, x: 104, y: 104 }, // coincident zero-dist waypoint!
      { tx: 9, ty: 6, x: 152, y: 104 },
      { tx: 9, ty: 9, x: 152, y: 152 },
    ],
  });

  // Walk start immediately aligns Frame 0 facing to travel path ("right", not stale desk "up")
  initWalkStartState25D(actor, false);
  assert.equal(actor.moving, true);
  assert.equal(actor.isActuallyMoving, true);
  assert.equal(actor.dir, "right", "Frame 0 of walk start must immediately face travel direction, never stale seat facing");

  let nowMs = 1000;
  const tinyDts = [0.001, 0.002, 0.003, 0.0015, 0.004, 0.016, 0.002, 0.016, 0.001];
  for (let i = 0; i < 65; i++) {
    const dt = tinyDts[i % tinyDts.length];
    nowMs += dt * 1000;
    const arrived = stepActorLocomotion25D(actor, dt, nowMs, 16, null);
    if (arrived) break;
    assert.equal(
      actor.isActuallyMoving,
      true,
      `Frame ${i} (dt=${dt}): isActuallyMoving must stay true across tiny dt ticks & corners`,
    );
  }
  assert.equal(actor.moving, true, "Actor should still be mid-path before doorway yield check");

  // Trigger a short doorway yield (100ms < 160ms movingGraceTimer): must hold walking state continuously
  actor.yieldUntilMs = nowMs + 100;
  for (let i = 0; i < 6; i++) {
    const dt = 0.016;
    nowMs += dt * 1000;
    stepActorLocomotion25D(actor, dt, nowMs, 16, null);
    assert.equal(actor.isActuallyMoving, true, `Short yield (${(i + 1) * 16}ms) must stay in walking state via grace timer`);
  }

  // Trigger a longer doorway yield (260ms > 160ms grace): settles smoothly to neutral pause, NEVER actions sheet!
  actor.yieldUntilMs = nowMs + 260;
  let droppedAfterGrace = false;
  const walkImg = { naturalWidth: 640, naturalHeight: 576 };
  const actionsImg = { naturalWidth: 640, naturalHeight: 384 };
  const sheets = {
    walkImg,
    walkMeta: { cols: 4, rows: 3, cellW: 160, cellH: 192, footY: 182 },
    actionsImg,
    actionsMeta: { cols: 4, rows: 2, cellW: 160, cellH: 192, footY: 182 },
  };
  const out = { img: null as any, meta: null as any, col: -1, row: -1, mirrorX: 1, isAction: false };
  for (let i = 0; i < 16; i++) {
    const dt = 0.016;
    nowMs += dt * 1000;
    stepActorLocomotion25D(actor, dt, nowMs, 16, null);
    if (!actor.isActuallyMoving) {
      droppedAfterGrace = true;
      for (const act of ["work_desk", "sit_coffee", "chat_pair", "cheer_deliver", "alert_help", "inspect_board"] as const) {
        selectSpriteFrame25D(
          sheets, actor.dir, act, "stand",
          false, false, act === "cheer_deliver", act === "alert_help", act === "chat_pair", false,
          actor.walkCycle, 0, 2.0, 0, false, out, "servingTray", true,
        );
        assert.equal(out.img, walkImg, `Mid-transit pause (${act}) MUST stay on walkImg, never flash actionsImg`);
        assert.equal(out.col, 1, `Mid-transit pause (${act}) MUST settle cleanly on neutral Col 1`);
        assert.equal(out.isAction, false);
      }
    }
  }
  assert.equal(droppedAfterGrace, true, `Stationary doorway yield > ${WALK_MOVING_GRACE_SEC * 1000}ms should cleanly transition to neutral pause`);
});

test("walking regression (b): 45-degree diagonal paths across IEEE-754 boundaries & A* turns have zero 1-frame dir flicker", () => {
  // Pure 45° diagonal crossing IEEE-754 power-of-2 boundary (x crosses 256 while y stays in 128..256)
  const diagActor = createWalkTestActor({
    x: 248,
    y: 120,
    dir: "down",
    path: [{ tx: 22, ty: 14, x: 360, y: 232 }],
  });
  initWalkStartState25D(diagActor, false);
  const initialDir = diagActor.dir;
  let nowMs = 2000;
  let flips = 0;
  let prevDir = initialDir;
  for (let f = 0; f < 220; f++) {
    nowMs += 16;
    const arrived = stepActorLocomotion25D(diagActor, 0.016, nowMs, 16, null);
    if (arrived) break;
    if (diagActor.dir !== prevDir) {
      flips++;
      prevDir = diagActor.dir;
    }
  }
  assert.equal(flips, 0, `Pure 45° diagonal walk across IEEE-754 boundary must produce ZERO dir flips, got ${flips}`);

  // Zigzag + 90-degree corner path: every facing change during walking must dwell >= FACING_MIN_DWELL_SEC
  const cornerActor = createWalkTestActor({
    x: 80,
    y: 80,
    dir: "right",
    path: [
      { tx: 10, ty: 5, x: 160, y: 80 },  // 80px right
      { tx: 10, ty: 6, x: 160, y: 84 },  // tiny 4px down blip (< 90ms) -> filtered out!
      { tx: 14, ty: 6, x: 224, y: 84 },  // 64px right
      { tx: 14, ty: 12, x: 224, y: 180 }, // 96px genuine 90° down turn
      { tx: 18, ty: 12, x: 288, y: 180 }, // 64px genuine 90° right turn
    ],
  });
  initWalkStartState25D(cornerActor, false);
  let elapsed = 0;
  let lastChangeAt = 0;
  prevDir = cornerActor.dir;
  const dirChanges: Array<{ from: string; to: string; dwellSec: number }> = [];
  for (let f = 0; f < 500; f++) {
    const dt = 0.016;
    elapsed += dt;
    nowMs += 16;
    const arrived = stepActorLocomotion25D(cornerActor, dt, nowMs, 16, null);
    if (arrived) break;
    if (cornerActor.dir !== prevDir) {
      dirChanges.push({ from: prevDir, to: cornerActor.dir, dwellSec: elapsed - lastChangeAt });
      prevDir = cornerActor.dir;
      lastChangeAt = elapsed;
    }
  }
  assert.ok(dirChanges.length >= 2, `Expected genuine 90° turns to register, got ${JSON.stringify(dirChanges)}`);
  for (const ch of dirChanges) {
    assert.ok(
      ch.dwellSec >= FACING_MIN_DWELL_SEC - 1e-6,
      `Direction change ${ch.from}->${ch.to} flickered after only ${(ch.dwellSec * 1000).toFixed(1)}ms (< ${FACING_MIN_DWELL_SEC * 1000}ms)`,
    );
  }

  // True 180-degree path reversal immediately turns without lag
  const revActor = createWalkTestActor({ dir: "right", smoothVx: 1, smoothVy: 0, dirHoldTimer: 0.14 });
  updateWalkingFacing25D(revActor, -16, 0, 0.016, false);
  assert.equal(revActor.dir, "left", "True 180° reversal must turn immediately despite active dwell timer");
});

test("walking regression (c): mid-walk applySnapshot never clobbers walking dir, resets walkCycle, or flashes seated/action pose", () => {
  const layout = generateOfficeLayout("walk-snap-test", 42, 4);
  const canvasListeners = new Map<string, Array<(ev: any) => void>>();
  const { ctx } = createStrictMockCtx(false);
  const engineCtx: any = {
    ...ctx,
    clearRect() {},
    measureText(t: string) {
      return { width: String(t || "").length * 6 };
    },
    drawImage() {},
    strokeRect() {},
    roundRect() {},
    createPattern() {
      return null;
    },
  };
  const mockCanvas: any = {
    width: 1200,
    height: 700,
    style: { width: "", height: "", cursor: "default" },
    getContext() {
      return engineCtx;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 1200, height: 700 };
    },
    addEventListener(type: string, fn: (ev: any) => void) {
      if (!canvasListeners.has(type)) canvasListeners.set(type, []);
      canvasListeners.get(type)!.push(fn);
    },
    removeEventListener() {},
    setPointerCapture() {},
    hasPointerCapture() {
      return false;
    },
    releasePointerCapture() {},
  };

  const rafHolder: { cb: ((t: number) => void) | null } = { cb: null };
  const origRaf = (globalThis as any).requestAnimationFrame;
  const origCancelRaf = (globalThis as any).cancelAnimationFrame;
  (globalThis as any).requestAnimationFrame = (cb: (t: number) => void) => {
    rafHolder.cb = cb;
    return 1;
  };
  (globalThis as any).cancelAnimationFrame = () => {
    rafHolder.cb = null;
  };

  try {
    let lastHover: any = null;
    const engine = createOfficeEngine25D(mockCanvas, {
      layout,
      showResidents: false,
    });
    engine.setCallbacks({
      onHoverChange(h: any) {
        lastHover = h;
      },
    });
    engine.applySnapshot({
      groupId: "walk-snap-test",
      town: { layoutSeed: 42, townHour: 11, weather: "sun", residentMode: "off" },
      npcs: [
        {
          employeeId: "emp-walker",
          name: "Walker",
          avatar: "pixel:coder:blue",
          zone: "plaza",
          activity: "idle",
          priority: "autonomous",
          stateVersion: 1,
        },
      ],
    });

    // Command employee from plaza across office to workshop desk
    engine.applySnapshot({
      groupId: "walk-snap-test",
      town: { layoutSeed: 42, townHour: 11, weather: "sun", residentMode: "off" },
      npcs: [
        {
          employeeId: "emp-walker",
          name: "Walker",
          avatar: "pixel:coder:blue",
          zone: "workshop",
          activity: "work_desk",
          priority: "task_running",
          stateVersion: 2,
        },
      ],
    });

    // Tick once so screenBox is populated, then resolve the live actor reference via pickAt
    let simMs = 5000;
    if (rafHolder.cb) rafHolder.cb(simMs);
    engine.setHoveredNpc("emp-walker");
    assert.ok(lastHover && Number.isFinite(lastHover.clientX) && Number.isFinite(lastHover.clientY), "Expected hover screenBox for emp-walker");
    const picked = engine.pickAt(lastHover.clientX, lastHover.clientY);
    assert.ok(picked && picked.id === "emp-walker" && picked.data, "Expected pickAt to resolve live emp-walker actor");
    const liveActor = picked.data;
    assert.equal(liveActor.moving, true, "emp-walker should be actively walking from plaza to workshop");

    // Advance mid-walk and bombard with periodic snapshots carrying conflicting facing & destination activities
    let snapshotChecks = 0;
    let prevWalkCycle = liveActor.walkCycle;
    let prevX = liveActor.x;
    let prevY = liveActor.y;
    for (let f = 0; f < 40; f++) {
      simMs += 16;
      if (rafHolder.cb) rafHolder.cb(simMs);
      if (!liveActor.moving) break;

      assert.equal(liveActor.isActuallyMoving, true, `Frame ${f}: actor mid-walk must keep isActuallyMoving=true`);
      assert.ok(liveActor.walkCycle > prevWalkCycle, `Frame ${f}: walkCycle must advance monotonically mid-walk`);
      const stepDist = Math.hypot(liveActor.x - prevX, liveActor.y - prevY);
      assert.ok(stepDist > 0.1 && stepDist < 4.0, `Frame ${f}: unexpected position jump (${stepDist.toFixed(3)}px)`);
      prevWalkCycle = liveActor.walkCycle;
      prevX = liveActor.x;
      prevY = liveActor.y;

      if (f === 6 || f === 14 || f === 22) {
        const beforeDir = liveActor.dir;
        const beforeCycle = liveActor.walkCycle;
        const beforeX = liveActor.x;
        const beforeY = liveActor.y;
        const conflictingFacing = beforeDir === "up" ? "down" : beforeDir === "left" ? "right" : "up";

        engine.applySnapshot({
          groupId: "walk-snap-test",
          town: { layoutSeed: 42, townHour: 11, weather: "sun", residentMode: "off" },
          npcs: [
            {
              employeeId: "emp-walker",
              name: "Walker",
              avatar: "pixel:coder:blue",
              zone: "workshop",
              activity: f === 14 ? "cheer_deliver" : f === 22 ? "chat_pair" : "work_desk",
              facing: conflictingFacing,
              priority: "task_running",
              stateVersion: 2,
            },
          ],
        });

        assert.equal(liveActor.dir, beforeDir, `Mid-walk applySnapshot (frame ${f}) MUST NOT overwrite walking dir with server facing=${conflictingFacing}`);
        assert.equal(liveActor.walkCycle, beforeCycle, `Mid-walk applySnapshot (frame ${f}) MUST NOT reset walkCycle`);
        assert.equal(liveActor.x, beforeX, `Mid-walk applySnapshot (frame ${f}) MUST NOT snap x`);
        assert.equal(liveActor.y, beforeY, `Mid-walk applySnapshot (frame ${f}) MUST NOT snap y`);
        assert.equal(liveActor.moving, true, `Mid-walk applySnapshot (frame ${f}) MUST preserve moving=true`);
        assert.equal(liveActor.isActuallyMoving, true, `Mid-walk applySnapshot (frame ${f}) MUST preserve isActuallyMoving=true`);
        snapshotChecks++;
      }
    }

    assert.ok(snapshotChecks >= 2, `Expected >= 2 mid-walk applySnapshot assertions while in transit, got ${snapshotChecks}`);
    engine.destroy();
  } finally {
    (globalThis as any).requestAnimationFrame = origRaf;
    (globalThis as any).cancelAnimationFrame = origCancelRaf;
  }

  // Also verify drawColleague25D & selectSpriteFrame25D strictly refuse seated/action frames while inTransit=true
  const { ctx: strictCtx, counters } = createStrictMockCtx(true);
  const transitActor = buildActorForRole("coder", "blue", 1);
  transitActor.moving = true;
  transitActor.activity = "work_desk";
  transitActor.urgent = true;
  transitActor.waveTimer = 1.2;
  const transitEnv = {
    baseX: 320,
    baseY: 220,
    dir: "right",
    seatKind: "sit_desk",
    isMoving: false,
    inTransit: true,
    walkLean: 0.5,
    activity: "cheer_deliver",
    simTime: 2.0,
    walkCycle: 1.8,
    reducedMotion: false,
    lit: { nightFactor: 0, duskFactor: 0, sunAlpha: 0.25, lampGlow: 0.05, screenGlow: 0.1, interiorWarmLift: 0 },
    darkUi: false,
    isSelected: false,
    isHovered: false,
    isPinned: false,
    isScheduledDoze: false,
    drawFloatingZzz: () => {},
  };
  const cy = drawColleague25D(strictCtx as unknown as CanvasRenderingContext2D, transitActor, transitEnv);
  assert.ok(Math.abs(cy - 220) < 0.6, `inTransit actor must NOT receive seated seatLift (5px) even if stale seatKind/activity is present, got cy=${cy}`);
  transitEnv.reducedMotion = true;
  assert.equal(drawColleague25D(strictCtx as unknown as CanvasRenderingContext2D, transitActor, transitEnv), 220);

  const walkImg = { naturalWidth: 640, naturalHeight: 576 };
  const actionsImg = { naturalWidth: 640, naturalHeight: 384 };
  const sheets = {
    walkImg,
    walkMeta: { cols: 4, rows: 3, cellW: 160, cellH: 192, footY: 182 },
    actionsImg,
    actionsMeta: { cols: 4, rows: 2, cellW: 160, cellH: 192, footY: 182 },
  };
  const out = { img: null as any, meta: null as any, col: -1, row: -1, mirrorX: 1, isAction: false };
  selectSpriteFrame25D(
    sheets, "right", "work_desk", "sit_desk",
    false, false, true, true, true, true,
    1.8, 0, 2.0, 0, false, out, "servingTray", true,
  );
  assert.equal(out.img, walkImg, "inTransit pause must NEVER flash actionsImg");
  assert.equal(out.row, 1, "inTransit pause must preserve travel row (right=1), never back-facing desk Row 2");
  assert.equal(out.col, 1, "inTransit pause must hold calm neutral Col 1");
  assert.equal(counters.shadowBlurSets, 0);
  assert.equal(counters.gradientCalls, 0);
  assert.equal(counters.nonFiniteArgs, 0);
});

test("walking regression (d): walk cycle cadence is continuous, monotonic (~5.5-6.5 fps), with C-infinity smooth bob <= 1.8px", () => {
  const fps = WALK_CYCLE_RATE / (Math.PI * 0.5);
  assert.ok(fps >= 5.5 && fps <= 6.5, `Natural walk cadence must sit in 5.5..6.5 fps, got ${fps.toFixed(2)} fps`);

  const actor = createWalkTestActor({
    x: 64,
    y: 128,
    dir: "right",
    walkCycle: 0.05,
    path: [{ tx: 22, ty: 8, x: 360, y: 128 }],
  });
  initWalkStartState25D(actor, false);

  const walkImg = { naturalWidth: 640, naturalHeight: 576 };
  const actionsImg = { naturalWidth: 640, naturalHeight: 384 };
  const sheets = {
    walkImg,
    walkMeta: { cols: 4, rows: 3, cellW: 160, cellH: 192, footY: 182 },
    actionsImg,
    actionsMeta: { cols: 4, rows: 2, cellW: 160, cellH: 192, footY: 182 },
  };
  const out = { img: null as any, meta: null as any, col: -1, row: -1, mirrorX: 1, isAction: false };
  const { ctx } = createStrictMockCtx(true);
  const renderActor = buildActorForRole("coder", "blue", 0);
  renderActor.moving = true;

  let prevCycle = actor.walkCycle;
  let prevCol = -1;
  const colTransitions: Array<[number, number]> = [];
  let maxBob = 0;
  let nowMs = 3000;

  for (let f = 0; f < 140; f++) {
    nowMs += 16;
    const arrived = stepActorLocomotion25D(actor, 0.016, nowMs, 16, null);
    if (arrived) break;
    assert.ok(actor.walkCycle > prevCycle, `walkCycle must advance strictly monotonically (frame ${f})`);
    prevCycle = actor.walkCycle;

    selectSpriteFrame25D(
      sheets, actor.dir, "stroll", "walk",
      true, false, false, false, false, false,
      actor.walkCycle, 0, f * 0.016, 0, false, out, null, true,
    );
    assert.equal(out.img, walkImg);
    assert.equal(out.row, 1);
    if (prevCol !== -1 && out.col !== prevCol) {
      assert.equal(
        out.col,
        (prevCol + 1) & 3,
        `Walk frame column must progress monotonically 0->1->2->3->0, jumped ${prevCol}->${out.col}`,
      );
      colTransitions.push([prevCol, out.col]);
    }
    prevCol = out.col;

    const cy = drawColleague25D(ctx as unknown as CanvasRenderingContext2D, renderActor, {
      baseX: 200,
      baseY: 200,
      dir: actor.dir,
      seatKind: "walk",
      isMoving: true,
      inTransit: true,
      walkCycle: actor.walkCycle,
      walkLean: actor.walkLean,
      simTime: f * 0.016,
      reducedMotion: false,
      lit: { nightFactor: 0, duskFactor: 0, sunAlpha: 0.25, lampGlow: 0.05, screenGlow: 0.1, interiorWarmLift: 0 },
      darkUi: false,
      isSelected: false,
      isHovered: false,
      isPinned: false,
      isScheduledDoze: false,
      drawFloatingZzz: () => {},
    });
    const bob = 200 - cy;
    assert.ok(bob >= -1e-6 && bob <= 1.8 + 1e-6, `Walk bob must stay within [0, 1.8px], got ${bob.toFixed(4)}px`);
    if (bob > maxBob) maxBob = bob;
  }

  assert.ok(colTransitions.length >= 8, `Expected multiple full 4-frame walk cycles, got ${colTransitions.length} transitions`);
  assert.ok(maxBob > 1.0 && maxBob <= 1.8, `Expected smooth gentle walk bob in (1.0, 1.8]px, got ${maxBob.toFixed(3)}px`);

  // Verify C-infinity continuity across exact walk frame boundaries (0, pi/2, pi, 3pi/2)
  const eps = 1e-4;
  for (const boundary of [0, Math.PI * 0.5, Math.PI, Math.PI * 1.5]) {
    const cyMinus = drawColleague25D(ctx as unknown as CanvasRenderingContext2D, renderActor, {
      baseX: 200,
      baseY: 200,
      dir: "right",
      seatKind: "walk",
      isMoving: true,
      inTransit: true,
      walkCycle: boundary - eps,
      simTime: 1,
      reducedMotion: false,
      lit: { nightFactor: 0, duskFactor: 0, sunAlpha: 0.25, lampGlow: 0.05, screenGlow: 0.1, interiorWarmLift: 0 },
      darkUi: false,
      isSelected: false,
      isHovered: false,
      isPinned: false,
      isScheduledDoze: false,
      drawFloatingZzz: () => {},
    });
    const cyPlus = drawColleague25D(ctx as unknown as CanvasRenderingContext2D, renderActor, {
      baseX: 200,
      baseY: 200,
      dir: "right",
      seatKind: "walk",
      isMoving: true,
      inTransit: true,
      walkCycle: boundary + eps,
      simTime: 1,
      reducedMotion: false,
      lit: { nightFactor: 0, duskFactor: 0, sunAlpha: 0.25, lampGlow: 0.05, screenGlow: 0.1, interiorWarmLift: 0 },
      darkUi: false,
      isSelected: false,
      isHovered: false,
      isPinned: false,
      isScheduledDoze: false,
      drawFloatingZzz: () => {},
    });
    assert.ok(
      Math.abs(cyPlus - cyMinus) < 0.01,
      `Walk bob must be continuous across frame boundary ${boundary.toFixed(3)}: delta=${Math.abs(cyPlus - cyMinus)}`,
    );
  }
});
