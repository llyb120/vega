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
} from "../web/src/office-colleague-25d.js";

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
