// Exact motion profile, beat, duration and storyboard data recovered from the delivered Picker.
// The HD sprite restoration is separate artwork; this module preserves the exact original motion profiles and 12-cell storyboard.
import { RECOVERED_AVATAR_SERIES } from "../../shared/employee-avatar-series-data";
import { fluidClip, makeChibiRole } from "./pixel-rig.js";

const BEATS = Object.freeze([0.23, 0.48, 0.74, 1]);
const CLIP_KEYS = ["work", "comfort", "think", "cheer", "goodbye"];
const ROLES = RECOVERED_AVATAR_SERIES.flatMap(series => series.roles);
const MOTION = {
  measured: { pace: 450, energy: 0.74, boards: [[3,4,5,9],[6,8,2,10],[0,1,4,2],[2,6,9,7],[3,2,11,0]] },
  curious: { pace: 0, energy: 0.9, boards: [[4,3,5,7],[6,8,1,2],[2,4,6,9],[10,9,2,7],[0,2,11,10]] },
  easygoing: { pace: 750, energy: 0.68, boards: [[1,4,5,9],[0,8,10,2],[6,3,4,1],[2,9,7,10],[1,2,11,0]] },
  spirited: { pace: -180, energy: 1.08, boards: [[3,5,6,7],[2,8,10,9],[1,4,3,9],[6,9,7,2],[0,2,7,11]] },
};

function profile(hairStyle, hairColor, coat, motion, firstFx, secondFx, skin = "fair") {
  return { spec: { skin, hairStyle, hairColor, coat }, ...MOTION[motion], fx: [firstFx, secondFx, "question", "confetti", "sparkles"] };
}

const PROFILES = {
  seedkeeper: profile("bob", "#804d37", "jacket", "measured", "leaves", "petals"),
  lastking: profile("long", "#e9d9ae", "robe", "curious", "glint", "hearts"),
  clockwork: profile("bob", "#dce2df", "overalls", "spirited", "zap", "glint"),
  houndbot: profile("short", "#dce3e4", "vest", "curious", "radar", "hearts"),
  songbird: profile("ponytail", "#443650", "robe", "measured", "notes", "hearts"),
  airwave: profile("twintails", "#72333c", "vest", "measured", "soundwave", "notes"),
  atlas: profile("sidepart", "#bda36d", "trench", "curious", "glint", "radar"),
  diver: profile("short", "#31548f", "jacket", "spirited", "bubbles", "hearts"),
  station: profile("sidepart", "#7d7a77", "jacket", "measured", "check", "steam"),
  medic: profile("ponytail", "#d59472", "labcoat", "measured", "halo", "hearts"),
  cinema: profile("wavy", "#332d32", "vest", "curious", "glint", "stars"),
  cloud: profile("short", "#b95e3d", "pilot", "spirited", "steam", "stars"),
  lantern: profile("short", "#e1dfd8", "jacket", "easygoing", "glint", "halo"),
  rain: profile("long", "#34465e", "trench", "measured", "bubbles", "foam"),
  bakerboy: profile("fluffy", "#764730", "apron", "easygoing", "steam", "hearts"),
  couriergirl: profile("short", "#41614b", "jacket", "spirited", "leaves", "hearts"),
  metal: profile("spiky", "#e3dfd5", "overalls", "curious", "zap", "glint"),
  astral: profile("wavy", "#493858", "robe", "measured", "stars", "halo"),
  ferry: profile("ponytail", "#332e31", "trench", "easygoing", "foam", "bubbles"),
  scribe: profile("bun", "#8b786b", "vest", "measured", "glint", "check"),
  capy: profile("short", "#976744", "labcoat", "easygoing", "glint", "bubbles", "warm"),
  slacker: profile("short", "#849fae", "vest", "easygoing", "code", "zzz"),
  boss: profile("short", "#d48e42", "jacket", "measured", "glint", "sparkles", "peach"),
  hammy: profile("fluffy", "#dba24c", "jacket", "spirited", "zap", "petals", "peach"),
  penguin: profile("short", "#373944", "vest", "easygoing", "check", "steam"),
  corgi: profile("fluffy", "#c78743", "hoodie", "spirited", "fire", "glint", "peach"),
  bun: profile("fluffy", "#f4e9e0", "jersey", "spirited", "glint", "leaves"),
  tortoise: profile("short", "#88925c", "robe", "easygoing", "steam", "petals"),
  raccoon: profile("short", "#776d72", "trench", "curious", "glint", "sparkles"),
  duck: profile("fluffy", "#edcc64", "hoodie", "easygoing", "code", "zzz"),
  frog: profile("short", "#8cb853", "jacket", "spirited", "glint", "halo"),
  panda: profile("fluffy", "#3b3742", "hoodie", "measured", "code", "leaves"),
  owl: profile("fluffy", "#92705d", "robe", "measured", "stars", "zzz", "warm"),
  shiba: profile("short", "#bb8a58", "vest", "measured", "soundwave", "check", "peach"),
  alpaca: profile("wavy", "#e7d9bd", "vest", "easygoing", "petals", "leaves"),
  shark: profile("short", "#7fa9c0", "vest", "spirited", "bubbles", "hearts"),
  otter: profile("fluffy", "#815942", "vest", "curious", "foam", "glint", "warm"),
  goose: profile("short", "#eceae1", "jacket", "spirited", "check", "glint"),
  mochi: profile("wavy", "#f1bfca", "vest", "curious", "bubbles", "hearts"),
  bat: profile("fluffy", "#61506a", "vest", "measured", "glint", "petals"),
  pocket: profile("spiky", "#2c2928", "vest", "spirited", "glint", "stars"),
  marbles: profile("short", "#322e2d", "overalls", "curious", "glint", "rainbow"),
  racer: profile("spiky", "#563e35", "jacket", "spirited", "zap", "glint"),
  yoyo: profile("sidepart", "#332a28", "jersey", "curious", "stars", "sparkles"),
  arcade: profile("fluffy", "#784734", "jacket", "spirited", "zap", "check"),
  beetle: profile("short", "#332e2a", "jacket", "curious", "leaves", "petals"),
  striker: profile("spiky", "#302c2a", "jersey", "spirited", "leaves", "stars"),
  paperwing: profile("sidepart", "#343e54", "jacket", "measured", "leaves", "halo"),
  swordkid: profile("bun", "#392e2d", "robe", "spirited", "glint", "stars"),
  netcafe: profile("short", "#312c2f", "jacket", "easygoing", "code", "steam"),
  rubberband: profile("twintails", "#553c34", "jersey", "spirited", "confetti", "rainbow"),
  collector: profile("bob", "#543c34", "overalls", "measured", "sparkles", "hearts"),
  stargirl: profile("bun", "#754c3d", "robe", "curious", "stars", "halo"),
  accordion: profile("twintails", "#342e2f", "jacket", "measured", "notes", "musicbars"),
  icepop: profile("bob", "#aa6748", "jacket", "easygoing", "bubbles", "hearts"),
  monitor: profile("ponytail", "#322c2c", "vest", "measured", "check", "stars"),
  crane: profile("long", "#302c32", "jacket", "measured", "petals", "halo"),
  neighbor: profile("bob", "#332b2c", "overalls", "easygoing", "glint", "hearts"),
  kite: profile("ponytail", "#82563c", "vest", "curious", "leaves", "stars"),
  homework: profile("bun", "#362f2c", "jacket", "spirited", "code", "check"),
};

const POSES = [
 {expr:"calm",yaw:0.08,y:-0.3,reach:8,vibe:""},
 {expr:"bliss",yaw:-0.1,y:0.45,reach:14,vibe:""},
 {expr:"happy",yaw:0.35,y:-0.6,reach:46,vibe:"wave"},
 {expr:"glint",yaw:-0.5,y:-0.4,reach:58,vibe:""},
 {expr:"calm",yaw:-0.2,y:1.3,reach:68,vibe:""},
 {expr:"glint",yaw:0.55,y:-1.6,reach:98,vibe:"type"},
 {expr:"shock",yaw:-0.5,y:-2.2,reach:106,vibe:"shake"},
 {expr:"happy",yaw:0.28,y:-1.9,reach:94,vibe:"bounce"},
 {expr:"heart",yaw:-0.7,y:0.55,reach:74,vibe:"wave"},
 {expr:"happy",yaw:0.48,y:-0.6,reach:80,vibe:"wave"},
 {expr:"heart",yaw:-0.3,y:0.8,reach:38,vibe:""},
 {expr:"happy",yaw:0.8,y:-0.8,reach:90,vibe:"wave"},
];
const ENVELOPES = [[0.08,0.45],[0.25,0.8],[0.44,1],[0.65,0.76],[0.9,0.54]];
const DURATIONS = [10800,10400,11200,10000,11000];

function clipId(roleId, index) { return roleId + "_" + CLIP_KEYS[index]; }

function buildClip(role, spec, board, index) {
  const { fx, pace, energy } = spec;
  const points = [{ t: 0 }];
  board.forEach((frame, beat) => {
    const from = beat === 0 ? 0 : BEATS[beat - 1];
    const span = BEATS[beat] - from;
    const { expr, yaw, y, reach, vibe } = POSES[frame];
    for (const [offset, strength] of ENVELOPES) {
      points.push({
        t: from + offset * span, expr, yaw: yaw * strength, y: y * strength * energy,
        lean: yaw * 8 * strength, headTilt: yaw * 11 * strength,
        armR: 14 + reach * strength * energy, armL: 14 + reach * strength * 0.55,
        eyeOpen: frame === 1 ? 0 : 1, vibe, vibeAmp: vibe ? strength * 0.7 : 0,
        fx: fx[index], fxIntensity: strength * (beat === 1 || beat === 2 ? 0.95 : 0.35), snap: strength * 0.65,
      });
    }
  });
  points.push({ t: 1, expr: "calm", fx: "", vibe: "" });
  return fluidClip(clipId(role.id, index), role.actions[index], points, { durationMs: DURATIONS[index] + pace });
}

export const SERIES_ROLE_IDS = ROLES.map(role => role.id);
export const SERIES_ROLE_FACTORIES = Object.fromEntries(ROLES.map(role => {
  const spec = PROFILES[role.id];
  return [role.id, () => makeChibiRole({ ...role, spec: spec.spec,
    buildAnimations: () => spec.boards.map((board, index) => buildClip(role, spec, board, index)),
  })];
}));
export const SERIES_CLIP_STORYBOARDS = Object.fromEntries(ROLES.flatMap(role =>
  PROFILES[role.id].boards.map((board, index) => [clipId(role.id, index), board])
));
