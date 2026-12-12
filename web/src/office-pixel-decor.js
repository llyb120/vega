// Static artwork, painted only when the room or the sky cache changes.
import { createSeededRng } from "../../shared/office-layout";

// Horizontal runs, from the sunlit top of a cloud to its shaded base.
const CLOUD = [
  [22, 30], [19, 33], [18, 35], [16, 36], [16, 37], [10, 48], [8, 52],
  [5, 57], [0, 62], [6, 53], [14, 45],
];

function paintCloud(ctx, x, y, scale, flip, opacity) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(flip ? -scale : scale, scale);
  ctx.globalAlpha = opacity;
  ctx.fillStyle = "#fffdf3";
  for (let i = 0; i < CLOUD.length; i++) {
    const [left, right] = CLOUD[i];
    ctx.fillRect(left, i * 2, right - left, 2);
  }
  ctx.fillRect(10, 6, 5, 2);
  ctx.fillRect(8, 8, 8, 2);
  ctx.fillRect(38, 4, 7, 2);
  ctx.fillRect(36, 6, 11, 2);
  ctx.fillRect(37, 8, 12, 2);
  ctx.fillRect(65, 16, 6, 1);
  ctx.fillRect(-9, 19, 12, 1);
  ctx.fillStyle = "#a7d5ed";
  ctx.globalAlpha = opacity * 0.56;
  ctx.fillRect(14, 20, 31, 2);
  ctx.fillRect(7, 18, 45, 2);
  ctx.fillRect(28, 16, 21, 2);
  ctx.fillRect(33, 14, 10, 2);
  ctx.fillRect(17, 15, 5, 1);
  ctx.restore();
}

export function paintSkyline(ctx, width, height, seed, dark) {
  const random = createSeededRng(seed);
  ctx.save();
  // Leave the middle quiet even when the user zooms all the way out.
  ctx.fillStyle = dark ? "#fff4c9" : "#ffffff";
  for (let i = 0; i < width * height / (dark ? 1000 : 4500); i++) {
    const x = Math.floor(random() * width);
    const y = Math.floor(random() * height * 0.84);
    ctx.globalAlpha = 0.36 + random() * 0.55;
    if (i % 5 === 0) {
      ctx.fillRect(x - 1, y, 3, 1);
      ctx.fillRect(x, y - 2, 1, 5);
    } else {
      ctx.fillRect(x, y, 1, 1);
    }
  }
  const opacity = dark ? 0.12 : 0.78;
  paintCloud(ctx, -17, Math.round(height * 0.16), 2, false, opacity);
  paintCloud(ctx, width + 14, Math.round(height * 0.09), 2, true, opacity * 0.92);
  paintCloud(ctx, Math.round(width * 0.38), Math.round(height * 0.08), 1, true, opacity * 0.76);
  paintCloud(ctx, width - 96, Math.round(height * 0.64), 1, false, opacity);
  paintCloud(ctx, 32, Math.round(height * 0.7), 1, true, opacity * 0.84);

  // Two layers of distant rooftops. Keep their silhouettes fixed through dusk.
  for (const near of [false, true]) {
    const rng = createSeededRng(seed ^ (near ? 0x20bf : 0xa68c));
    for (let x = -6; x < width;) {
      const w = 10 + Math.floor(rng() * 20);
      const edge = Math.abs((x + w / 2) / width - 0.5) * 2;
      const h = Math.round(Math.min(height * 0.28, 100) * (0.4 + rng() * 0.6)
        * (0.5 + edge ** 4) * (near ? 0.67 : 1));
      const roof = height - h;
      ctx.globalAlpha = near ? 0.58 : 0.32;
      ctx.fillStyle = dark ? (near ? "#111d3a" : "#364875") : (near ? "#78abbf" : "#8db5cf");
      ctx.fillRect(x, roof, w, h);
      ctx.fillRect(x + 3, roof - 3, w >> 1, 3);
      if (rng() < 0.27) ctx.fillRect(x + 5, roof - 10, 1, 7);
      if (near) {
        ctx.fillStyle = dark ? "#ffdc99" : "#fffbe8";
        ctx.globalAlpha = dark ? 0.58 : 0.38;
        for (let y = roof + 3; y < height; y += 5) {
          for (let col = 2; col < w - 2; col += 5) {
            if (rng() > 0.53) ctx.fillRect(x + col, y, 2, 2);
          }
        }
      }
      x += w + Math.floor(rng() * 3);
    }
  }
  ctx.restore();
}

export function paintHangingPlant(ctx, x, top, longSide, ink) {
  ctx.save();
  ctx.translate(x, top);
  ctx.scale(longSide, 1);
  ctx.fillStyle = ink;
  ctx.fillRect(-1, 0, 3, 2);
  for (let i = 0; i < 6; i++) {
    ctx.fillRect(-i, 2 * i + 2, 1, 2);
    ctx.fillRect(i, 2 * i + 2, 1, 2);
  }
  ctx.fillRect(-7, 14, 15, 5);
  ctx.fillRect(-5, 19, 11, 2);
  ctx.fillStyle = "#c76b49";
  ctx.fillRect(-6, 15, 13, 3);
  ctx.fillRect(-4, 18, 9, 2);
  ctx.fillStyle = "#ffbc78";
  ctx.fillRect(-4, 16, 7, 2);
  ctx.fillStyle = "#315449";
  ctx.fillRect(-8, 11, 16, 5);
  ctx.fillRect(-5, 9, 9, 2);
  for (const side of [-1, 1]) {
    const length = side > 0 ? 6 : 4;
    for (let i = 0; i < length; i++) {
      const lx = side * (8 + (i % 2));
      const ly = 12 + i * 3;
      ctx.fillStyle = "#26473f";
      ctx.fillRect(lx - 2, ly, 5, 4);
      ctx.fillStyle = i % 2 ? "#4c9760" : "#78b960";
      ctx.fillRect(lx - 1, ly, 3, 3);
    }
  }
  for (const [lx, ly] of [[-8, 11], [-5, 9], [-3, 12], [0, 10], [4, 12]]) {
    ctx.fillStyle = "#579854";
    ctx.fillRect(lx, ly, 5, 3);
    ctx.fillStyle = "#b9dc6e";
    ctx.fillRect(lx, ly, 3, 1);
  }
  ctx.restore();
}

// A sunken water garden in the 128 × 146 recess of the east wing. Painted
// into the static room cache so the foliage is free during camera movement.
export function paintRoofGarden(ctx, left, top, right, bottom, colors, ink) {
  ctx.save();
  ctx.translate(left, top);
  const w = right - left;
  const h = bottom - top;
  const rect = (x, y, width, height, color) => {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, width, height);
  };
  const oval = (x, y, rx, ry, color) => {
    for (let row = -ry; row <= ry; row++) {
      const dx = Math.round(rx * Math.sqrt(1 - (row / (ry + 0.4)) ** 2));
      rect(x - dx, y + row, dx * 2 + 1, 1, color);
    }
  };
  rect(-4, h, w, 10, "rgba(26,30,44,.14)");
  rect(-8, h + 10, w, 4, "rgba(26,30,44,.08)");
  rect(0, 0, w, h, ink);
  rect(0, h - 15, w - 2, 13, colors.plinthFront);
  rect(0, h - 11, w - 2, 1, ink);
  rect(0, h - 10, w - 2, 7, colors.plinthDeep);
  rect(0, 0, w - 2, h - 16, colors.plinthTop);
  rect(0, 0, w - 7, h - 21, "#675f51");
  rect(0, 0, w - 8, h - 22, "#c1ba95");
  for (let i = 0; i < 120; i += 16) {
    rect(i, h - 21, 1, 5, "#938776");
    rect(w - 7, i, 5, 1, "#938776");
  }

  // Stones, grass and the irregular bank of the koi pond.
  const rand = createSeededRng(471);
  for (let i = 0; i < 150; i++) {
    const x = Math.floor(rand() * 116), y = Math.floor(rand() * 120);
    rect(x, y, 3, 1, i % 3 ? "#d6cead" : "#ada986");
  }
  const water = [[64, 42, 38, 26], [49, 62, 33, 30], [78, 74, 31, 29], [63, 89, 19, 16]];
  for (const [r, tint] of [[7, "#95a667"], [4, "#738261"], [2, "#526455"],
    [0, "#a1d8c9"], [-2, "#6db5b1"], [-7, "#579ba6"], [-10, "#508c9a"]]) {
    for (const [x, y, rx, ry] of water) oval(x, y, rx + r, ry + r, tint);
  }
  const stone = (x, y, r) => {
    oval(x, y + 2, r, 4, "#58695e");
    oval(x, y, r, 4, "#878a80");
    oval(x, y - 2, r - 1, 3, "#cac4ae");
    rect(x - 2, y - 4, r - 2, 1, "#f7ebc8");
  };
  for (const [x, y] of [[13,76], [23,84], [31,92], [44,99], [52,109], [67,113], [81,108],
    [105,47], [95,38], [91,27], [79,20], [31,41]]) stone(x, y, 5 + Math.floor(rand() * 4));
  for (let i = 0; i < 26; i++) {
    const x = 35 + Math.floor(rand() * 49), y = 36 + Math.floor(rand() * 49);
    rect(x, y, 2 + Math.floor(rand() * 7), 1, i % 2 ? "#86c4c3" : "#70afb1");
  }
  for (const [x, y, dir] of [[53, 47, 1], [73, 67, -1], [52, 77, 1]]) {
    oval(x, y + 3, 6, 2, "#477e86");
    rect(x - dir * 9, y - 2, 2, 5, "#f5c07c");
    rect(x - dir * 7, y, 5, 2, "#fff1d0");
    oval(x, y, 5, 2, "#fff1d0");
    rect(x - 3, y - 1, 4, 4, "#e77945");
    rect(x + dir * 2, y - 2, 2, 3, "#f59154");
    rect(x + dir * 4, y, 1, 1, ink);
  }
  for (const [x, y] of [[42,58], [35,64], [73,32], [80,38], [87,84], [80,90]]) {
    oval(x, y + 1, 5, 3, "#396858");
    oval(x, y, 5, 3, "#91be72");
    rect(x, y, 5, 1, "#559490");
  }
  // Overlapping shrubs with sunlit leaves and small clusters of flowers.
  const shrub = (x, y, r) => {
    oval(x, y + 3, r + 1, r - 2, "#344f47");
    oval(x, y, r, r - 2, "#477861");
    oval(x - 1, y - 3, r - 2, r - 4, "#6ba06c");
    for (let i = 0; i < r; i++) {
      const dx = Math.floor((rand() - 0.5) * r * 1.35);
      const dy = Math.floor((rand() - 0.7) * r);
      rect(x + dx, y + dy, 3, 2, dy > 0 ? "#548958" : "#98c577");
    }
  };
  for (const [x, y, r] of [[15,17,13], [34,13,12], [52,9,8], [10,37,9], [110,16,9],
    [107,30,11], [111,59,7], [18,106,14], [34,113,9], [103,107,15], [112,89,7]]) {
    shrub(x, y, r);
  }
  for (const [x, y] of [[38,10], [31,14], [9,34], [103,30], [111,26], [87,82],
    [42,56], [11,105], [17,99], [22,106], [30,112], [104,104], [110,110]]) {
    const petal = x % 2 ? "#fff5da" : "#ffa6a2";
    rect(x - 2, y, 5, 2, petal);
    rect(x - 1, y - 2, 2, 5, petal);
    rect(x - 1, y, 2, 1, "#f8ba4b");
  }
  rect(0, 0, w - 2, 6, "rgba(30,34,48,.14)");
  rect(0, 0, 3, h - 22, "rgba(30,34,48,.12)");
  ctx.restore();
}
