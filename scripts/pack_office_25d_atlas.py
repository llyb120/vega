#!/usr/bin/env python3
"""Option A zero-visual-loss asset packer, WebP optimizer, cleanup, and JS manifest generator
for Vega 2.5D Office (`web/public/office-25d/`) and Manga Avatars (`web/public/avatars/manga/`).

What this script does (100% deterministic & reproducible):
1. Packs all 34 props (downscaled with LANCZOS to Retina 2.0x of max drawn world size, never upscaling)
   + all 4 used zone rugs (`cafe`, `lounge`, `meeting`, `workspace`) at 1.0x native resolution
   into a single RGBA WebP atlas `web/public/office-25d/atlas/props_rugs.webp` with a strict 4px
   transparent gutter around every packed rectangle (`quality=82, method=4, alpha_quality=100`).
2. Resizes all 4 exterior vistas (`scenes/vista_*.webp`) from 1600x560 to 1248x437 (exact aspect
   ratio, 1:1 with `NORTH_VISTA_RECT` width = 1248px) using LANCZOS and encodes lossy WebP
   (`quality=82, method=4`).
3. Re-encodes all 4 theme backdrops (`scenes/backdrop_*.webp`) at full 2048x1152 (0% downscale)
   as lossy WebP (`quality=80, method=4`).
4. Removes unused `scenes/rug_bedroom.webp`, all 29 unreferenced build-time sidecar `.json` files
   (`props/props-manifest.json` + 28 `characters/*_{walk,actions}.json`), and the superseded
   individual `props/*.webp` and `scenes/rug_*.webp` files (plus empty `props/` directory).
5. Computes an 8-char SHA-256 `assetVersion` digest across all shipped `.webp` assets in
   `web/public/office-25d/`, updates `web/public/office-25d/manifest.json`, and generates
   bundled zero-RTT ES modules:
     - `web/src/office-25d-manifest.js` (`export const OFFICE_25D_MANIFEST = Object.freeze(...)`)
     - `web/src/manga-avatar-manifest.js` (`export const MANGA_AVATAR_MANIFEST = Object.freeze(...)`)
6. Verifies all post-pack invariants (gutter transparency == 0, non-overlap, exact dimensions,
   zero pure-magenta chroma leaks, and non-empty sprite regions).

Usage:
  python scripts/pack_office_25d_atlas.py
  python scripts/pack_office_25d_atlas.py --source-dir path/to/original/office-25d
  python scripts/pack_office_25d_atlas.py --sync-manifests-only
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from PIL import Image

REPO_ROOT = Path(__file__).resolve().parent.parent
OFFICE_DIR = REPO_ROOT / "web" / "public" / "office-25d"
MANGA_AVATAR_MANIFEST_JSON = REPO_ROOT / "web" / "public" / "avatars" / "manga" / "manifest.json"
OFFICE_MANIFEST_JS = REPO_ROOT / "web" / "src" / "office-25d-manifest.js"
MANGA_AVATAR_MANIFEST_JS = REPO_ROOT / "web" / "src" / "manga-avatar-manifest.js"

ATLAS_REL_FILE = "atlas/props_rugs.webp"
ATLAS_SRC_URL = "/office-25d/atlas/props_rugs.webp"
ATLAS_GUTTER_PX = 4
RETINA_SCALE = 2.0

ATLAS_WEBP_QUALITY = 82
ATLAS_WEBP_METHOD = 4
ATLAS_ALPHA_QUALITY = 100

VISTA_TARGET_SIZE = (1248, 437)
VISTA_WEBP_QUALITY = 82
VISTA_WEBP_METHOD = 4

BACKDROP_WEBP_QUALITY = 80
BACKDROP_WEBP_METHOD = 4

# Exact 4 rugs referenced by web/src/office-scene-25d.js (`rug_bedroom` is unused and deleted).
USED_RUG_IDS = ("cafe", "lounge", "meeting", "workspace")
UNUSED_RUG_IDS = ("bedroom",)

# Maximum drawn world dimensions verified directly from web/src/office-scene-25d.js
# (`drawSpriteProp`, `buildStaticPropsForLayout`, `buildArchetypeAccentProps`) and
# web/src/office-outer-25d.js (`drawHangingPendantLamp`, L2879-2906).
# Each tuple: (targetW, targetH, maxH, extraScaleMul)
# Note: plants clamp `pl.scale` to [0.82, 1.2], so max targetH = round(76 * 1.2) = 91, maxH = 106.
# Note: `pendant_lamp` crops top 15% and draws bottom 85% at drawH=38 -> full sprite height = 38 / 0.85 = 44.71.
# Note: `studio_cat_sleep` breathes +-3.2% (`scaleMul = 1.032`); `studio_cat_sit` bobs +-1.8% (`scaleMul = 1.018`).
PROP_WORLD_SPECS: dict[str, tuple[float, float, float, float]] = {
    "bar_stool_a": (36.0, 0.0, 54.0, 1.0),
    "bar_stool_b": (36.0, 0.0, 54.0, 1.0),
    "bed_duvet": (60.0, 0.0, 54.0, 1.0),
    "bed_frame": (60.0, 0.0, 84.0, 1.0),
    "bistro_table": (84.0, 0.0, 82.0, 1.0),
    "bookshelf_tall": (76.0, 94.0, 96.0, 1.0),
    "chair_swivel_back": (42.0, 0.0, 58.0, 1.0),
    "chair_swivel_seat": (44.0, 0.0, 56.0, 1.0),
    "coat_parcel_rack": (64.0, 0.0, 88.0, 1.0),
    "coffee_counter": (170.0, 0.0, 124.0, 1.0),
    "coffee_table": (94.0, 0.0, 48.0, 1.0),
    "desk_coder": (104.0, 0.0, 84.0, 1.0),
    "desk_cozy": (104.0, 0.0, 84.0, 1.0),
    "desk_designer": (104.0, 0.0, 84.0, 1.0),
    "filing_cabinet": (40.0, 0.0, 68.0, 1.0),
    "floor_lamp": (84.0, 0.0, 98.0, 1.0),
    "meeting_chair": (44.0, 0.0, 56.0, 1.0),
    "meeting_table": (154.0, 0.0, 92.0, 1.0),
    "nightstand": (38.0, 0.0, 50.0, 1.0),
    "pendant_lamp": (0.0, 38.0 / 0.85, 0.0, 1.0),
    "plant_bamboo": (70.0, 91.0, 106.0, 1.0),
    "plant_fiddle": (70.0, 91.0, 106.0, 1.0),
    "plant_monstera": (70.0, 91.0, 106.0, 1.0),
    "plant_olive": (70.0, 91.0, 106.0, 1.0),
    "pouf_a": (44.0, 0.0, 38.0, 1.0),
    "pouf_b": (44.0, 0.0, 38.0, 1.0),
    "snack_credenza": (164.0, 0.0, 118.0, 1.0),
    "sofa_plush_a": (164.0, 0.0, 88.0, 1.0),
    "sofa_plush_b": (164.0, 0.0, 88.0, 1.0),
    "sprint_board": (76.0, 0.0, 80.0, 1.0),
    "studio_cat_sit": (32.0, 0.0, 42.0, 1.018),
    "studio_cat_sleep": (44.0, 0.0, 30.0, 1.032),
    "trophy_shelf": (94.0, 94.0, 96.0, 1.0),
    "whiteboard": (92.0, 0.0, 94.0, 1.0),
}


@dataclass(frozen=True)
class Rect:
    x: int
    y: int
    w: int
    h: int


@dataclass
class PackItem:
    kind: str  # "rug" | "prop"
    item_id: str
    image: Image.Image
    orig_w: int
    orig_h: int
    packed_w: int
    packed_h: int
    meta: dict[str, Any]


def compute_max_drawn_world_size(
    prop_id: str,
    native_w: int,
    native_h: int,
) -> tuple[float, float]:
    """Replicate `drawSpriteProp` sizing math from `web/src/office-scene-25d.js`."""
    if prop_id not in PROP_WORLD_SPECS:
        raise KeyError(f"Prop '{prop_id}' missing from PROP_WORLD_SPECS — verify drawn size in office-scene-25d.js")
    target_w, target_h, max_h, scale_mul = PROP_WORLD_SPECS[prop_id]
    nat_aspect = native_w / max(1, native_h)

    if target_h > 0:
        draw_h = target_h
        draw_w = draw_h * nat_aspect
        if max_h > 0 and draw_h > max_h:
            draw_h = max_h
            draw_w = draw_h * nat_aspect
    else:
        draw_w = target_w if target_w > 0 else 64.0
        draw_h = draw_w / nat_aspect
        if max_h > 0 and draw_h > max_h:
            draw_h = max_h
            draw_w = draw_h * nat_aspect

    return draw_w * scale_mul, draw_h * scale_mul


def compute_retina_prop_size(prop_id: str, native_w: int, native_h: int) -> tuple[int, int, float]:
    """Scale prop to `min(1.0, 2.0 * maxDrawnWorldDim / nativeDim)` preserving aspect ratio."""
    max_w, max_h = compute_max_drawn_world_size(prop_id, native_w, native_h)
    scale = min(1.0, (RETINA_SCALE * max_w) / native_w, (RETINA_SCALE * max_h) / native_h)
    if scale >= 0.9999:
        return native_w, native_h, 1.0
    new_w = max(16, int(round(native_w * scale)))
    new_h = max(16, int(round(native_h * scale)))
    return min(new_w, native_w), min(new_h, native_h), scale


class MaxRectsBinPacker:
    """Deterministic MaxRects (Best Short Side Fit) 2D rectangle packer."""

    def __init__(self, width: int, height: int) -> None:
        self.width = width
        self.height = height
        self.free_rects: list[Rect] = [Rect(0, 0, width, height)]

    def insert(self, w: int, h: int) -> Rect | None:
        best_node: Rect | None = None
        best_short_side = 10**9
        best_long_side = 10**9

        for fr in self.free_rects:
            if fr.w >= w and fr.h >= h:
                leftover_h = abs(fr.w - w)
                leftover_v = abs(fr.h - h)
                short_side = min(leftover_h, leftover_v)
                long_side = max(leftover_h, leftover_v)
                if (
                    short_side < best_short_side
                    or (short_side == best_short_side and long_side < best_long_side)
                    or (
                        short_side == best_short_side
                        and long_side == best_long_side
                        and best_node is not None
                        and (fr.y, fr.x) < (best_node.y, best_node.x)
                    )
                ):
                    best_node = Rect(fr.x, fr.y, w, h)
                    best_short_side = short_side
                    best_long_side = long_side

        if best_node is None:
            return None

        self._place_rect(best_node)
        return best_node

    def _place_rect(self, used: Rect) -> None:
        next_free: list[Rect] = []
        for fr in self.free_rects:
            if not self._intersects(fr, used):
                next_free.append(fr)
                continue
            if used.x > fr.x and used.x < fr.x + fr.w:
                next_free.append(Rect(fr.x, fr.y, used.x - fr.x, fr.h))
            if used.x + used.w < fr.x + fr.w:
                next_free.append(Rect(used.x + used.w, fr.y, (fr.x + fr.w) - (used.x + used.w), fr.h))
            if used.y > fr.y and used.y < fr.y + fr.h:
                next_free.append(Rect(fr.x, fr.y, fr.w, used.y - fr.y))
            if used.y + used.h < fr.y + fr.h:
                next_free.append(Rect(fr.x, used.y + used.h, fr.w, (fr.y + fr.h) - (used.y + used.h)))
        self.free_rects = self._prune(next_free)

    @staticmethod
    def _intersects(a: Rect, b: Rect) -> bool:
        return not (
            a.x >= b.x + b.w
            or a.x + a.w <= b.x
            or a.y >= b.y + b.h
            or a.y + a.h <= b.y
        )

    @staticmethod
    def _contains(outer: Rect, inner: Rect) -> bool:
        return (
            inner.x >= outer.x
            and inner.y >= outer.y
            and inner.x + inner.w <= outer.x + outer.w
            and inner.y + inner.h <= outer.y + outer.h
        )

    def _prune(self, rects: list[Rect]) -> list[Rect]:
        kept: list[Rect] = []
        n = len(rects)
        for i in range(n):
            ri = rects[i]
            contained = False
            for j in range(n):
                if i != j and self._contains(rects[j], ri):
                    # If identical rects, keep the earlier one only
                    if rects[j] != ri or j < i:
                        contained = True
                        break
            if not contained:
                kept.append(ri)
        return kept


def pack_atlas_items(
    items: list[PackItem],
    gutter: int = ATLAS_GUTTER_PX,
) -> tuple[int, int, dict[str, Rect]]:
    """Find the tightest <= 2048x2048 atlas layout with strict `gutter` padding on all 4 sides."""
    ordered = sorted(
        items,
        key=lambda it: (-max(it.packed_w, it.packed_h), -(it.packed_w * it.packed_h), it.kind, it.item_id),
    )

    candidate_widths = [1024, 1152, 1216, 1280, 1344, 1408, 1472, 1536, 1600, 1664, 1792, 2048]
    best_result: tuple[int, int, int, dict[str, Rect]] | None = None

    for atlas_w in candidate_widths:
        inner_w = atlas_w - gutter
        packer = MaxRectsBinPacker(inner_w, 4096)
        placements: dict[str, Rect] = {}
        ok = True
        max_y = 0

        for it in ordered:
            slot = packer.insert(it.packed_w + gutter, it.packed_h + gutter)
            if slot is None:
                ok = False
                break
            x = slot.x + gutter
            y = slot.y + gutter
            placements[f"{it.kind}:{it.item_id}"] = Rect(x, y, it.packed_w, it.packed_h)
            max_y = max(max_y, y + it.packed_h + gutter)

        if not ok:
            continue

        # Round height up to multiple of 8 for clean WebP macroblock alignment
        atlas_h = int(math.ceil(max_y / 8.0) * 8)
        if atlas_h > 2048:
            continue
        area = atlas_w * atlas_h
        if best_result is None or area < best_result[0] or (
            area == best_result[0] and max(atlas_w, atlas_h) < max(best_result[1], best_result[2])
        ):
            best_result = (area, atlas_w, atlas_h, placements)

    if best_result is None:
        raise RuntimeError("Failed to pack props + rugs into a <= 2048x2048 atlas!")

    _, best_w, best_h, best_placements = best_result
    return best_w, best_h, best_placements


def verify_rects_and_gutter(
    atlas_img: Image.Image,
    placements: dict[str, Rect],
    gutter: int = ATLAS_GUTTER_PX,
) -> None:
    """Assert zero overlap, >= gutter spacing, zero alpha in 4px gutters, and zero magenta leaks."""
    atlas_w, atlas_h = atlas_img.size
    rect_list = list(placements.items())

    for key, r in rect_list:
        assert r.x >= gutter, f"{key}: left margin {r.x} < {gutter}"
        assert r.y >= gutter, f"{key}: top margin {r.y} < {gutter}"
        assert r.x + r.w <= atlas_w - gutter, f"{key}: right edge {r.x + r.w} exceeds {atlas_w - gutter}"
        assert r.y + r.h <= atlas_h - gutter, f"{key}: bottom edge {r.y + r.h} exceeds {atlas_h - gutter}"

    for i in range(len(rect_list)):
        ki, a = rect_list[i]
        for j in range(i + 1, len(rect_list)):
            kj, b = rect_list[j]
            sep_x = max(b.x - (a.x + a.w), a.x - (b.x + b.w))
            sep_y = max(b.y - (a.y + a.h), a.y - (b.y + b.h))
            assert max(sep_x, sep_y) >= gutter, (
                f"Gutter violation between {ki} ({a}) and {kj} ({b}): sep=({sep_x}, {sep_y}) < {gutter}"
            )

    rgba = atlas_img.convert("RGBA")
    alpha = rgba.getchannel("A")

    # Verify every 4px gutter ring around every sprite is strictly alpha == 0
    for key, r in rect_list:
        strips = [
            alpha.crop((r.x - gutter, r.y - gutter, r.x + r.w + gutter, r.y)),  # top
            alpha.crop((r.x - gutter, r.y + r.h, r.x + r.w + gutter, r.y + r.h + gutter)),  # bottom
            alpha.crop((r.x - gutter, r.y, r.x, r.y + r.h)),  # left
            alpha.crop((r.x + r.w, r.y, r.x + r.w + gutter, r.y + r.h)),  # right
        ]
        for s_idx, strip in enumerate(strips):
            lo, hi = strip.getextrema()
            assert hi == 0, f"{key}: non-zero alpha ({hi}) detected in 4px gutter strip #{s_idx}"

        # Verify sprite region has real opaque content
        sub_alpha = alpha.crop((r.x, r.y, r.x + r.w, r.y + r.h))
        opaque = sum(1 for v in sub_alpha.tobytes() if v >= 180)
        assert opaque > (r.w * r.h) * 0.02, f"{key}: sprite appears empty ({opaque} opaque pixels)"

    check_no_magenta_leaks(rgba, "atlas/props_rugs.webp")


def check_no_magenta_leaks(img: Image.Image, label: str) -> None:
    """Match tests/office-assets-25d.test.ts pure-magenta (#FF00FF) chroma-key check."""
    rgba = img.convert("RGBA")
    buf = rgba.tobytes()
    opaque = 0
    magenta = 0
    for idx in range(0, len(buf), 4):
        a = buf[idx + 3]
        if a >= 180:
            opaque += 1
            if buf[idx] >= 225 and buf[idx + 1] <= 45 and buf[idx + 2] >= 225:
                magenta += 1
    ratio = magenta / max(1, opaque)
    assert magenta <= 16 or ratio < 0.001, (
        f"{label}: detected {magenta} pure-magenta pixels ({ratio * 100:.3f}%)"
    )


def compute_asset_version(office_dir: Path) -> str:
    """Deterministic 8-char SHA-256 digest of all shipped WebP assets in web/public/office-25d."""
    hasher = hashlib.sha256()
    webp_files = sorted(
        (p for p in office_dir.rglob("*.webp") if p.is_file()),
        key=lambda p: p.relative_to(office_dir).as_posix(),
    )
    for p in webp_files:
        rel = p.relative_to(office_dir).as_posix().encode("utf-8")
        hasher.update(rel)
        hasher.update(b"\0")
        hasher.update(p.read_bytes())
        hasher.update(b"\n")
    return hasher.hexdigest()[:8]


def write_js_manifest(out_path: Path, export_name: str, source_label: str, data: dict[str, Any]) -> None:
    """Emit an ES module exporting `Object.freeze(...)` with exact parsed JSON contents."""
    json_body = json.dumps(data, indent=2, ensure_ascii=False)
    content = (
        f"// Auto-generated by scripts/pack_office_25d_atlas.py — do not edit manually.\n"
        f"// Exact parsed contents of {source_label} bundled inline for zero-RTT startup.\n\n"
        f"export const {export_name} = Object.freeze({json_body});\n"
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(content, encoding="utf-8", newline="\n")


def sync_js_manifests(office_dir: Path, update_version: bool = False) -> str:
    office_manifest_path = office_dir / "manifest.json"
    office_manifest = json.loads(office_manifest_path.read_text(encoding="utf-8"))
    if update_version:
        asset_version = compute_asset_version(office_dir)
        office_manifest["assetVersion"] = asset_version
        office_manifest_path.write_text(
            json.dumps(office_manifest, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
            newline="\n",
        )
    else:
        asset_version = str(office_manifest.get("assetVersion") or "")

    write_js_manifest(
        OFFICE_MANIFEST_JS,
        "OFFICE_25D_MANIFEST",
        "web/public/office-25d/manifest.json",
        office_manifest,
    )

    manga_manifest = json.loads(MANGA_AVATAR_MANIFEST_JSON.read_text(encoding="utf-8"))
    write_js_manifest(
        MANGA_AVATAR_MANIFEST_JS,
        "MANGA_AVATAR_MANIFEST",
        "web/public/avatars/manga/manifest.json",
        manga_manifest,
    )
    return asset_version


def pack_all(source_dir: Path, target_dir: Path, dry_run: bool = False) -> None:
    manifest_src_path = source_dir / "manifest.json"
    if not manifest_src_path.is_file():
        raise FileNotFoundError(f"Missing source manifest: {manifest_src_path}")

    manifest = json.loads(manifest_src_path.read_text(encoding="utf-8"))

    # Snapshot BEFORE byte sizes from target_dir (or source_dir)
    before_props_bytes = sum(p.stat().st_size for p in (source_dir / "props").glob("*.webp")) if (source_dir / "props").is_dir() else 0
    before_rugs_bytes = sum((source_dir / "scenes" / f"rug_{rid}.webp").stat().st_size for rid in (*USED_RUG_IDS, *UNUSED_RUG_IDS) if (source_dir / "scenes" / f"rug_{rid}.webp").is_file())
    before_vistas_bytes = sum(p.stat().st_size for p in (source_dir / "scenes").glob("vista_*.webp"))
    before_backdrops_bytes = sum(p.stat().st_size for p in (source_dir / "scenes").glob("backdrop_*.webp"))
    before_sidecars = sorted(
        p for p in target_dir.rglob("*.json") if p.is_file() and p != (target_dir / "manifest.json")
    )
    before_sidecar_bytes = sum(p.stat().st_size for p in before_sidecars)

    # 1. Load & prepare 4 used rugs (1.0x native) + 34 props (2.0x Retina max drawn world size, never upscale)
    pack_items: list[PackItem] = []

    for rug_id in USED_RUG_IDS:
        rug_path = source_dir / "scenes" / f"rug_{rug_id}.webp"
        if not rug_path.is_file():
            raise FileNotFoundError(f"Missing rug asset: {rug_path}")
        with Image.open(rug_path) as im:
            rgba = im.convert("RGBA")
            w, h = rgba.size
        existing_meta = dict(manifest.get("rugs", {}).get(rug_id, {}))
        pack_items.append(
            PackItem(
                kind="rug",
                item_id=rug_id,
                image=rgba,
                orig_w=w,
                orig_h=h,
                packed_w=w,
                packed_h=h,
                meta=existing_meta,
            )
        )

    prop_entries: dict[str, Any] = manifest.get("props", {})
    if len(prop_entries) != len(PROP_WORLD_SPECS):
        raise RuntimeError(
            f"Prop count mismatch: manifest has {len(prop_entries)}, PROP_WORLD_SPECS has {len(PROP_WORLD_SPECS)}"
        )

    for prop_id in sorted(prop_entries.keys()):
        prop_path = source_dir / "props" / f"{prop_id}.webp"
        if not prop_path.is_file():
            raise FileNotFoundError(f"Missing prop asset: {prop_path}")
        with Image.open(prop_path) as im:
            rgba = im.convert("RGBA")
            orig_w, orig_h = rgba.size
        new_w, new_h, scale = compute_retina_prop_size(prop_id, orig_w, orig_h)
        if (new_w, new_h) != (orig_w, orig_h):
            resized = rgba.resize((new_w, new_h), Image.Resampling.LANCZOS)
        else:
            resized = rgba
        pack_items.append(
            PackItem(
                kind="prop",
                item_id=prop_id,
                image=resized,
                orig_w=orig_w,
                orig_h=orig_h,
                packed_w=new_w,
                packed_h=new_h,
                meta=dict(prop_entries[prop_id]),
            )
        )

    # 2. Pack into single RGBA atlas with 4px transparent gutter
    atlas_w, atlas_h, placements = pack_atlas_items(pack_items, gutter=ATLAS_GUTTER_PX)
    atlas_canvas = Image.new("RGBA", (atlas_w, atlas_h), (0, 0, 0, 0))
    for it in pack_items:
        r = placements[f"{it.kind}:{it.item_id}"]
        atlas_canvas.paste(it.image, (r.x, r.y))

    atlas_out_path = target_dir / ATLAS_REL_FILE
    if not dry_run:
        atlas_out_path.parent.mkdir(parents=True, exist_ok=True)
        atlas_canvas.save(
            atlas_out_path,
            format="WEBP",
            quality=ATLAS_WEBP_QUALITY,
            method=ATLAS_WEBP_METHOD,
            alpha_quality=ATLAS_ALPHA_QUALITY,
            exact=False,
        )
        # Re-open encoded WebP to verify post-codec gutters, alpha, and zero magenta leaks
        with Image.open(atlas_out_path) as decoded_atlas:
            assert decoded_atlas.size == (atlas_w, atlas_h), "Decoded atlas size mismatch"
            assert "A" in decoded_atlas.getbands(), "Decoded atlas lost alpha channel"
            verify_rects_and_gutter(decoded_atlas, placements, gutter=ATLAS_GUTTER_PX)
        after_atlas_bytes = atlas_out_path.stat().st_size
    else:
        verify_rects_and_gutter(atlas_canvas, placements, gutter=ATLAS_GUTTER_PX)
        after_atlas_bytes = 0

    # 3. Resize & re-encode all 4 vistas (1600x560 -> 1248x437, LANCZOS, WebP q=82, m=4)
    after_vistas_bytes = 0
    new_vistas: dict[str, Any] = {}
    for vista_id in sorted(manifest.get("vistas", {}).keys()):
        src_vista = source_dir / "scenes" / f"vista_{vista_id}.webp"
        dst_vista = target_dir / "scenes" / f"vista_{vista_id}.webp"
        if not src_vista.is_file():
            raise FileNotFoundError(f"Missing vista asset: {src_vista}")
        with Image.open(src_vista) as im:
            rgb = im.convert("RGB")
            resized_vista = rgb.resize(VISTA_TARGET_SIZE, Image.Resampling.LANCZOS)
        if not dry_run:
            dst_vista.parent.mkdir(parents=True, exist_ok=True)
            resized_vista.save(
                dst_vista,
                format="WEBP",
                quality=VISTA_WEBP_QUALITY,
                method=VISTA_WEBP_METHOD,
            )
            with Image.open(dst_vista) as chk:
                assert chk.size == VISTA_TARGET_SIZE, f"Vista {vista_id} size mismatch: {chk.size}"
                check_no_magenta_leaks(chk, f"scenes/vista_{vista_id}.webp")
            after_vistas_bytes += dst_vista.stat().st_size
        entry = dict(manifest["vistas"][vista_id])
        entry["src"] = f"/office-25d/scenes/vista_{vista_id}.webp"
        entry["width"] = VISTA_TARGET_SIZE[0]
        entry["height"] = VISTA_TARGET_SIZE[1]
        new_vistas[vista_id] = entry

    # 4. Re-encode all 4 backdrops at full 2048x1152 (0% downscale, WebP q=80, m=4)
    after_backdrops_bytes = 0
    new_backdrops: dict[str, Any] = {}
    for theme_id in sorted(manifest.get("backdrops", {}).keys()):
        src_bd = source_dir / "scenes" / f"backdrop_{theme_id}.webp"
        dst_bd = target_dir / "scenes" / f"backdrop_{theme_id}.webp"
        if not src_bd.is_file():
            raise FileNotFoundError(f"Missing backdrop asset: {src_bd}")
        with Image.open(src_bd) as im:
            rgb = im.convert("RGB")
            bw, bh = rgb.size
            assert (bw, bh) == (2048, 1152), f"Backdrop {theme_id} unexpected size: {(bw, bh)}"
        if not dry_run:
            dst_bd.parent.mkdir(parents=True, exist_ok=True)
            rgb.save(
                dst_bd,
                format="WEBP",
                quality=BACKDROP_WEBP_QUALITY,
                method=BACKDROP_WEBP_METHOD,
            )
            with Image.open(dst_bd) as chk:
                assert chk.size == (2048, 1152), f"Backdrop {theme_id} size mismatch: {chk.size}"
                check_no_magenta_leaks(chk, f"scenes/backdrop_{theme_id}.webp")
            after_backdrops_bytes += dst_bd.stat().st_size
        entry = dict(manifest["backdrops"][theme_id])
        entry["src"] = f"/office-25d/scenes/backdrop_{theme_id}.webp"
        entry["width"] = 2048
        entry["height"] = 1152
        new_backdrops[theme_id] = entry

    # 5. Clean up unused & superseded files in target_dir
    deleted_files: list[str] = []
    if not dry_run:
        # Delete unused rug_bedroom.webp + superseded individual rug_*.webp
        for rid in (*UNUSED_RUG_IDS, *USED_RUG_IDS):
            p = target_dir / "scenes" / f"rug_{rid}.webp"
            if p.is_file():
                p.unlink()
                deleted_files.append(p.relative_to(REPO_ROOT).as_posix())

        # Delete superseded individual props/*.webp
        props_dir = target_dir / "props"
        if props_dir.is_dir():
            for p in sorted(props_dir.glob("*.webp")):
                p.unlink()
                deleted_files.append(p.relative_to(REPO_ROOT).as_posix())

        # Delete all 29 unreferenced build-time sidecar .json files
        for p in before_sidecars:
            if p.is_file():
                p.unlink()
                deleted_files.append(p.relative_to(REPO_ROOT).as_posix())

        # Remove now-empty props/ (and rugs/ if any) directories
        for maybe_empty in (target_dir / "props", target_dir / "rugs"):
            if maybe_empty.is_dir() and not any(maybe_empty.iterdir()):
                shutil.rmtree(maybe_empty)

    # 6. Build updated manifest.json (remove `src`/`file` from individual props & rugs, drop `bedroom`)
    new_rugs: dict[str, Any] = {}
    new_props: dict[str, Any] = {}
    items_by_key = {f"{it.kind}:{it.item_id}": it for it in pack_items}

    for rug_id in USED_RUG_IDS:
        it = items_by_key[f"rug:{rug_id}"]
        r = placements[f"rug:{rug_id}"]
        entry = {k: v for k, v in it.meta.items() if k not in ("src", "file")}
        entry["atlas"] = "propsRugs"
        entry["rect"] = {"x": r.x, "y": r.y, "w": r.w, "h": r.h}
        entry["width"] = r.w
        entry["height"] = r.h
        entry["origWidth"] = it.orig_w
        entry["origHeight"] = it.orig_h
        new_rugs[rug_id] = entry

    for prop_id in sorted(prop_entries.keys()):
        it = items_by_key[f"prop:{prop_id}"]
        r = placements[f"prop:{prop_id}"]
        entry = {k: v for k, v in it.meta.items() if k not in ("src", "file")}
        entry["atlas"] = "propsRugs"
        entry["rect"] = {"x": r.x, "y": r.y, "w": r.w, "h": r.h}
        entry["width"] = r.w
        entry["height"] = r.h
        entry["origWidth"] = it.orig_w
        entry["origHeight"] = it.orig_h
        new_props[prop_id] = entry

    asset_version = compute_asset_version(target_dir) if not dry_run else "00000000"

    updated_manifest: dict[str, Any] = {
        "version": manifest.get("version", 1),
        "assetVersion": asset_version,
        "projection": manifest["projection"],
        "atlas": {
            "propsRugs": {
                "file": ATLAS_REL_FILE,
                "src": ATLAS_SRC_URL,
                "width": atlas_w,
                "height": atlas_h,
                "padding": ATLAS_GUTTER_PX,
            }
        },
        "backdrops": new_backdrops,
        "vistas": new_vistas,
        "rugs": new_rugs,
        "props": new_props,
        "characters": manifest["characters"],
    }

    if not dry_run:
        (target_dir / "manifest.json").write_text(
            json.dumps(updated_manifest, indent=2, ensure_ascii=False) + "\n",
            encoding="utf-8",
            newline="\n",
        )
        sync_js_manifests(target_dir, update_version=False)

    # 7. Print summary report
    before_props_rugs = before_props_bytes + before_rugs_bytes
    before_total = before_props_rugs + before_vistas_bytes + before_backdrops_bytes + before_sidecar_bytes
    after_total = after_atlas_bytes + after_vistas_bytes + after_backdrops_bytes

    print(f"Atlas: {ATLAS_REL_FILE} -> {atlas_w}x{atlas_h} (padding={ATLAS_GUTTER_PX}px, 38 items: 34 props + 4 rugs)")
    print(f"assetVersion: {asset_version}")
    print(f"Props+Rugs : {before_props_rugs / 1024:7.1f} KiB (39 files) -> {after_atlas_bytes / 1024:7.1f} KiB (1 file)  [{(1 - after_atlas_bytes / max(1, before_props_rugs)) * 100:5.1f}% saved]")
    print(f"Vistas (4) : {before_vistas_bytes / 1024:7.1f} KiB (1600x560) -> {after_vistas_bytes / 1024:7.1f} KiB (1248x437) [{(1 - after_vistas_bytes / max(1, before_vistas_bytes)) * 100:5.1f}% saved]")
    print(f"Backdrops  : {before_backdrops_bytes / 1024:7.1f} KiB (2048x1152)-> {after_backdrops_bytes / 1024:7.1f} KiB (2048x1152)[{(1 - after_backdrops_bytes / max(1, before_backdrops_bytes)) * 100:5.1f}% saved]")
    print(f"Sidecars   : {before_sidecar_bytes / 1024:7.1f} KiB ({len(before_sidecars)} json)  ->     0.0 KiB (0 files)  [100.0% saved]")
    print(f"TOTAL      : {before_total / 1024:7.1f} KiB            -> {after_total / 1024:7.1f} KiB            [{(1 - after_total / max(1, before_total)) * 100:5.1f}% saved]")
    print(f"Deleted {len(deleted_files)} unused/superseded files.")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Pack Vega 2.5D Office props/rugs atlas & generate bundled JS manifests.")
    parser.add_argument(
        "--source-dir",
        type=Path,
        default=OFFICE_DIR,
        help="Source office-25d directory containing original props/ and scenes/ files (default: web/public/office-25d).",
    )
    parser.add_argument(
        "--target-dir",
        type=Path,
        default=OFFICE_DIR,
        help="Target office-25d output directory (default: web/public/office-25d).",
    )
    parser.add_argument(
        "--sync-manifests-only",
        action="store_true",
        help="Only recompute assetVersion and regenerate web/src/office-25d-manifest.js & web/src/manga-avatar-manifest.js.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Verify packing and gutter math without writing or deleting files.",
    )
    args = parser.parse_args(argv)

    if args.sync_manifests_only:
        ver = sync_js_manifests(args.target_dir, update_version=True)
        print(f"Synced JS manifests (assetVersion={ver}).")
        return 0

    pack_all(args.source_dir, args.target_dir, dry_run=args.dry_run)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
