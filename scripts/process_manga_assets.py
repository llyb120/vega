#!/usr/bin/env python3
"""
Manga 2.5D Asset Post-Processing Pipeline for Vega Office Diorama.

Subcommands:
  spritesheet  Chroma-key + despill + segment grid + uniform scale & foot-baseline align -> transparent .webp + metadata + QA preview
  propsheet    Chroma-key + despill + extract individual props (grid or auto-cluster) -> trimmed .webp files + props-manifest.json + QA preview
  backdrop     Resize/fit illustrated backdrops & window vistas (with optional window cutout) -> optimized .webp + metadata
  manifest     Compile unified web/public/office-25d/manifest.json from generated asset metadata

Dependencies: Python 3.10+, Pillow (PIL), NumPy, SciPy (scipy.ndimage).
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage


# ---------------------------------------------------------------------------
# Color & Chroma-Key / Despill Helpers
# ---------------------------------------------------------------------------

def parse_hex_color(value: str) -> Tuple[int, int, int]:
    s = value.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) != 6:
        raise ValueError(f"Invalid hex color: {value!r}")
    return (int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16))


def detect_background(rgb: np.ndarray, bg_mode: str = "auto", bg_hex: Optional[str] = None) -> Tuple[str, np.ndarray]:
    """Detect dominant border background mode and exact RGB color."""
    if bg_hex:
        col = np.array(parse_hex_color(bg_hex), dtype=np.float32)
        mode = bg_mode
        if mode == "auto":
            r, g, b = col
            if r > 170 and b > 170 and g < 110:
                mode = "magenta"
            elif g > 170 and r < 110 and b < 110:
                mode = "green"
            elif min(r, g, b) > 235:
                mode = "white"
            else:
                mode = "color"
        return mode, col

    h, w, _ = rgb.shape
    band = max(2, min(14, h // 40, w // 40))
    # Skip 2px outer edge in case AI drew a subtle dark/white outer hairline border
    inset = min(3, max(0, min(h, w) // 100))
    top = rgb[inset : inset + band, inset : w - inset].reshape(-1, 3)
    bot = rgb[h - inset - band : h - inset, inset : w - inset].reshape(-1, 3)
    left = rgb[inset : h - inset, inset : inset + band].reshape(-1, 3)
    right = rgb[inset : h - inset, w - inset - band : w - inset].reshape(-1, 3)
    border = np.concatenate([top, bot, left, right], axis=0).astype(np.float32)

    med = np.median(border, axis=0)
    r, g, b = float(med[0]), float(med[1]), float(med[2])

    if bg_mode == "magenta" or (bg_mode == "auto" and r > 155 and b > 155 and g < 120 and min(r, b) - g > 65):
        # Refine exact magenta median using only clearly magenta border pixels
        mag_mask = (np.minimum(border[:, 0], border[:, 2]) - border[:, 1]) > 75
        col = np.median(border[mag_mask], axis=0) if np.any(mag_mask) else np.array([255.0, 0.0, 255.0], dtype=np.float32)
        return "magenta", col.astype(np.float32)

    if bg_mode == "green" or (bg_mode == "auto" and g > 155 and r < 120 and b < 120 and g - max(r, b) > 65):
        grn_mask = (border[:, 1] - np.maximum(border[:, 0], border[:, 2])) > 75
        col = np.median(border[grn_mask], axis=0) if np.any(grn_mask) else np.array([0.0, 255.0, 0.0], dtype=np.float32)
        return "green", col.astype(np.float32)

    if bg_mode == "white" or (bg_mode == "auto" and min(r, g, b) > 228 and (max(r, g, b) - min(r, g, b)) < 24):
        w_mask = (np.min(border, axis=1) > 225) & ((np.max(border, axis=1) - np.min(border, axis=1)) < 26)
        col = np.median(border[w_mask], axis=0) if np.any(w_mask) else np.array([255.0, 255.0, 255.0], dtype=np.float32)
        return "white", col.astype(np.float32)

    return "color", med.astype(np.float32)


def remove_background(
    img: Image.Image,
    bg_mode: str = "auto",
    bg_hex: Optional[str] = None,
    hard_tol: float = 78.0,
    soft_tol: float = 148.0,
    inner_hole_tol: float = 52.0,
    trim_border: int = 0,
    min_speck_px: int = 16,
    despill_strength: float = 1.0,
    aggressive_magenta: bool = False,
) -> Tuple[Image.Image, Dict[str, Any]]:
    """
    Border-seeded flood-fill + chroma-key with enclosed pure-chroma hole removal
    and color-unmixing edge despill so dark espresso ink outlines have ZERO pink/green halo.
    """
    rgba_in = img.convert("RGBA")
    if trim_border > 0 and rgba_in.width > trim_border * 2 + 8 and rgba_in.height > trim_border * 2 + 8:
        rgba_in = rgba_in.crop((trim_border, trim_border, rgba_in.width - trim_border, rgba_in.height - trim_border))

    arr = np.asarray(rgba_in, dtype=np.float32)
    rgb = arr[..., :3]
    in_alpha = arr[..., 3]
    h, w, _ = rgb.shape

    # If image is already mostly transparent, preserve its alpha and only clean stray specks
    if float(np.mean(in_alpha < 10.0)) > 0.20 and bg_mode == "auto" and not bg_hex:
        out_arr = arr.copy()
        fg = out_arr[..., 3] > 20.0
        labeled, n_comp = ndimage.label(fg)
        if n_comp > 0:
            counts = np.bincount(labeled.ravel())
            drop = counts < min_speck_px
            drop[0] = True
            out_arr[drop[labeled], 3] = 0.0
        return Image.fromarray(np.clip(out_arr, 0, 255).astype(np.uint8), "RGBA"), {
            "mode": "existing_alpha",
            "bgRgb": None,
        }

    mode, bg_rgb = detect_background(rgb, bg_mode=bg_mode, bg_hex=bg_hex)
    r = rgb[..., 0]
    g = rgb[..., 1]
    b = rgb[..., 2]

    diff = rgb - bg_rgb.reshape(1, 1, 3)
    d_rgb = np.sqrt(np.sum(diff * diff, axis=2))

    if mode == "magenta":
        m_ex = np.minimum(r, b) - g
        bg_m_ex = max(120.0, float(min(bg_rgb[0], bg_rgb[2]) - bg_rgb[1]))
        rb_bal = np.abs(r - b)
        hard_cand = (d_rgb < hard_tol) | ((m_ex > 72.0) & (g < 130.0) & (rb_bal < 88.0))
        # Enclosed magenta holes (leaf fenestrations, chair legs, glasses rim gaps, lamp arms)
        # Tiny 2-6px holes get JPEG-subsampled with neighboring ink/foliage, lowering m_ex to ~30-55.
        hole_m_thresh = 24.0 if aggressive_magenta else 34.0
        hole_rb_min = 88.0 if aggressive_magenta else 102.0
        pure_hole_cand = (
            ((d_rgb < inner_hole_tol) & (m_ex > 95.0))
            | ((m_ex > hole_m_thresh) & (r > hole_rb_min) & (b > hole_rb_min) & (g < 168.0) & (rb_bal < 76.0))
        )
    elif mode == "green":
        g_ex = g - np.maximum(r, b)
        bg_g_ex = max(120.0, float(bg_rgb[1] - max(bg_rgb[0], bg_rgb[2])))
        rb_bal = np.abs(r - b)
        hard_cand = (d_rgb < hard_tol) | ((g_ex > 72.0) & (r < 130.0) & (b < 130.0))
        pure_hole_cand = (
            ((d_rgb < inner_hole_tol) & (g_ex > 95.0))
            | ((g_ex > 58.0) & (g > 132.0) & (r < 145.0) & (b < 145.0) & (rb_bal < 82.0))
        )
    elif mode == "white":
        sat = np.max(rgb, axis=2) - np.min(rgb, axis=2)
        hard_cand = (d_rgb < min(hard_tol, 44.0)) & (sat < 26.0)
        pure_hole_cand = (d_rgb < min(inner_hole_tol, 26.0)) & (sat < 16.0)
    else:
        hard_cand = d_rgb < hard_tol
        pure_hole_cand = d_rgb < inner_hole_tol

    # 1. Border-seeded flood fill on hard background candidates (4-connected).
    # Allow seeding from 2px inset too in case of a 1px dark/white AI outer frame.
    labeled_bg, num_bg = ndimage.label(hard_cand)
    bg_mask = np.zeros((h, w), dtype=bool)
    if num_bg > 0:
        border_labels = set()
        for ring in (0, 1, 2):
            if ring >= min(h, w) // 2:
                break
            border_labels.update(np.unique(labeled_bg[ring, :]).tolist())
            border_labels.update(np.unique(labeled_bg[h - 1 - ring, :]).tolist())
            border_labels.update(np.unique(labeled_bg[:, ring]).tolist())
            border_labels.update(np.unique(labeled_bg[:, w - 1 - ring]).tolist())
        border_labels.discard(0)
        if border_labels:
            keep_lut = np.zeros(num_bg + 1, dtype=bool)
            for lbl in border_labels:
                keep_lut[lbl] = True
            bg_mask = keep_lut[labeled_bg]

    # 2. Enclosed pure-chroma holes (between legs, elbows, handles, chair legs)
    if mode in ("magenta", "green") or (mode == "white"):
        hole_cand = pure_hole_cand & (~bg_mask)
        hlbl, hnum = ndimage.label(hole_cand)
        if hnum > 0:
            # Verify each enclosed candidate region is genuinely background chroma
            if mode == "magenta":
                counts = np.bincount(hlbl.ravel())[1:]
                means_d = ndimage.mean(d_rgb, labels=hlbl, index=np.arange(1, hnum + 1))
                means_m = ndimage.mean(m_ex, labels=hlbl, index=np.arange(1, hnum + 1))
                means_r = ndimage.mean(r, labels=hlbl, index=np.arange(1, hnum + 1))
                means_b = ndimage.mean(b, labels=hlbl, index=np.arange(1, hnum + 1))
                means_rb = ndimage.mean(rb_bal, labels=hlbl, index=np.arange(1, hnum + 1))
                # Large enclosed holes must be clearly hot magenta; tiny <=450px holes (leaf slits,
                # glasses gaps, armpits) may be JPEG-blurred so allow softer m_ex with balanced R≈B!
                is_strong = (means_d < max(inner_hole_tol, 128.0)) & (means_m > 56.0) & (means_r > 125.0) & (means_b > 125.0)
                if aggressive_magenta:
                    is_small_slit = (counts <= 1200) & (means_m > 24.0) & (means_r > 88.0) & (means_b > 88.0) & (means_rb < 70.0)
                else:
                    is_small_slit = (counts <= 420) & (means_m > 34.0) & (means_r > 102.0) & (means_b > 102.0) & (means_rb < 62.0)
                valid_holes = is_strong | is_small_slit
            elif mode == "green":
                means_d = ndimage.mean(d_rgb, labels=hlbl, index=np.arange(1, hnum + 1))
                means_g = ndimage.mean(g_ex, labels=hlbl, index=np.arange(1, hnum + 1))
                valid_holes = (means_d < max(inner_hole_tol, 128.0)) & (means_g > 56.0)
            else:
                # For white background, only punch out enclosed white holes >= 30px that are ultra-bright
                counts = np.bincount(hlbl.ravel())[1:]
                means_d = ndimage.mean(d_rgb, labels=hlbl, index=np.arange(1, hnum + 1))
                valid_holes = (counts >= 30) & (means_d < 18.0)

            hole_lut = np.zeros(hnum + 1, dtype=bool)
            hole_lut[1:] = valid_holes
            bg_mask |= hole_lut[hlbl]

    # 3. Initial alpha + edge anti-aliasing unmix & aggressive despill in a 3px band adjacent to bg_mask
    alpha = np.where(bg_mask, 0.0, 1.0).astype(np.float32)
    out_rgb = rgb.copy()

    # Fringe band: foreground pixels within 3px of transparent background
    near_bg_1 = ndimage.binary_dilation(bg_mask, iterations=1) & (~bg_mask)
    near_bg_2 = ndimage.binary_dilation(bg_mask, iterations=2) & (~bg_mask)
    near_bg_3 = ndimage.binary_dilation(bg_mask, iterations=3) & (~bg_mask)

    if mode == "magenta" and despill_strength > 0:
        # Estimate background blend fraction from magenta excess along edge band
        m_ex = np.minimum(out_rgb[..., 0], out_rgb[..., 2]) - out_rgb[..., 1]
        rb_bal = np.abs(out_rgb[..., 0] - out_rgb[..., 2])
        is_magenta_fringe = near_bg_3 & (m_ex > 6.0) & (rb_bal < 115.0)

        # Stronger alpha taper right on the 1-2px contact rim where AA mixes ink + magenta
        bg_frac = np.clip((m_ex - 6.0) / max(110.0, bg_m_ex * 0.88), 0.0, 1.0)
        # Also factor direct distance to bg_rgb for soft feathering
        dist_alpha = np.clip((d_rgb - hard_tol * 0.72) / max(1.0, soft_tol - hard_tol * 0.72), 0.0, 1.0)

        # On 1px outer rim: use tighter of color-unmix alpha & distance alpha
        rim1 = near_bg_1 & is_magenta_fringe
        alpha_rim1 = np.minimum(1.0 - bg_frac * 0.98, np.where(d_rgb < soft_tol, dist_alpha, 1.0))
        alpha = np.where(rim1, np.clip(alpha_rim1, 0.0, 1.0), alpha)

        # On 2px rim: gentler alpha reduction only when strongly contaminated
        rim2 = (near_bg_2 & (~near_bg_1)) & is_magenta_fringe & (m_ex > 32.0)
        alpha_rim2 = np.clip(1.0 - (bg_frac - 0.12) * 0.85, 0.0, 1.0)
        alpha = np.where(rim2, np.minimum(alpha, alpha_rim2), alpha)

        # Color unmixing: recover true ink/foreground color by subtracting magenta bg contribution
        unmix_mask = is_magenta_fringe & (alpha > 0.04)
        eff_bg_frac = np.clip(1.0 - alpha, 0.0, 0.92)
        denom = np.maximum(1.0 - eff_bg_frac, 0.12)
        for c in range(3):
            unmixed = (out_rgb[..., c] - eff_bg_frac * bg_rgb[c]) / denom
            out_rgb[..., c] = np.where(unmix_mask, np.clip(unmixed, 0.0, 255.0), out_rgb[..., c])

        # Second-pass residual magenta despill on 3px fringe: clamp min(R, B) toward G + warm allowance
        r2, g2, b2 = out_rgb[..., 0], out_rgb[..., 1], out_rgb[..., 2]
        m2 = np.minimum(r2, b2) - g2
        spill_region = (near_bg_3 | (aggressive_magenta & (np.abs(r2 - b2) < 62.0) & (m2 > 18.0))) & (~bg_mask)
        spill_mask = spill_region & (m2 > 6.0)
        # Keep warm skin/red slightly warmer than blue, kill purple-magenta cast completely
        spill_amt = np.clip((m2 - 4.0) * despill_strength, 0.0, 255.0)
        # Weight stronger on 1px rim (1.0), 2px (0.85), 3px (0.60)
        w_ring = np.where(near_bg_1, 1.0, np.where(near_bg_2, 0.88, 0.65))
        corr = spill_amt * w_ring
        out_rgb[..., 0] = np.where(spill_mask, np.clip(r2 - corr * 0.85, 0.0, 255.0), r2)
        out_rgb[..., 2] = np.where(spill_mask, np.clip(b2 - corr * 0.98, 0.0, 255.0), b2)

        # Drop near-zero ghost pixels cleanly
        alpha = np.where(alpha < 0.08, 0.0, alpha)

    elif mode == "green" and despill_strength > 0:
        g_ex = out_rgb[..., 1] - np.maximum(out_rgb[..., 0], out_rgb[..., 2])
        is_green_fringe = near_bg_3 & (g_ex > 6.0)
        bg_frac = np.clip((g_ex - 6.0) / max(110.0, bg_g_ex * 0.88), 0.0, 1.0)
        rim1 = near_bg_1 & is_green_fringe
        alpha = np.where(rim1, np.clip(1.0 - bg_frac * 0.98, 0.0, 1.0), alpha)

        unmix_mask = is_green_fringe & (alpha > 0.04)
        eff_bg_frac = np.clip(1.0 - alpha, 0.0, 0.92)
        denom = np.maximum(1.0 - eff_bg_frac, 0.12)
        for c in range(3):
            unmixed = (out_rgb[..., c] - eff_bg_frac * bg_rgb[c]) / denom
            out_rgb[..., c] = np.where(unmix_mask, np.clip(unmixed, 0.0, 255.0), out_rgb[..., c])

        g2 = out_rgb[..., 1]
        rb_max = np.maximum(out_rgb[..., 0], out_rgb[..., 2])
        spill_mask = near_bg_3 & (g2 > rb_max + 4.0)
        w_ring = np.where(near_bg_1, 1.0, np.where(near_bg_2, 0.85, 0.55))
        out_rgb[..., 1] = np.where(spill_mask, g2 - (g2 - rb_max - 4.0) * despill_strength * w_ring, g2)
        alpha = np.where(alpha < 0.08, 0.0, alpha)

    elif mode == "white":
        sat = np.max(out_rgb, axis=2) - np.min(out_rgb, axis=2)
        rim1 = near_bg_1 & (d_rgb < 95.0) & (sat < 42.0)
        dist_alpha = np.clip((d_rgb - 24.0) / 70.0, 0.0, 1.0)
        alpha = np.where(rim1, np.minimum(alpha, dist_alpha), alpha)
        unmix_mask = rim1 & (alpha > 0.08)
        eff_bg_frac = np.clip(1.0 - alpha, 0.0, 0.88)
        denom = np.maximum(1.0 - eff_bg_frac, 0.15)
        for c in range(3):
            unmixed = (out_rgb[..., c] - eff_bg_frac * bg_rgb[c]) / denom
            out_rgb[..., c] = np.where(unmix_mask, np.clip(unmixed, 0.0, 255.0), out_rgb[..., c])
        alpha = np.where(alpha < 0.08, 0.0, alpha)

    # 4. Drop tiny isolated noise specks
    if min_speck_px > 1:
        fg_bin = alpha > 0.12
        lbl, ncomp = ndimage.label(fg_bin)
        if ncomp > 0:
            counts = np.bincount(lbl.ravel())
            drop = counts < min_speck_px
            drop[0] = True
            alpha[drop[lbl]] = 0.0

    # Zero RGB on fully transparent pixels for better WebP/PNG compression
    alpha_u8 = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)
    out_u8 = np.zeros((h, w, 4), dtype=np.uint8)
    vis = alpha_u8 > 0
    out_u8[vis, :3] = np.clip(np.round(out_rgb[vis]), 0, 255).astype(np.uint8)
    out_u8[..., 3] = alpha_u8

    info = {
        "mode": mode,
        "bgRgb": [round(float(x), 1) for x in bg_rgb.tolist()],
        "transparentRatio": round(float(np.mean(alpha_u8 == 0)), 4),
    }
    return Image.fromarray(out_u8, "RGBA"), info


# ---------------------------------------------------------------------------
# Grid Valley Finder & Connected-Component Cell Segmentation
# ---------------------------------------------------------------------------

def find_split_cuts(alpha_mask: np.ndarray, count: int, axis: int, max_shift_ratio: float = 0.18) -> List[int]:
    """
    Find optimal split coordinates along `axis` (0=rows/Y, 1=cols/X) near uniform intervals,
    snapping cleanly into low-alpha valleys so slightly off-center AI sprites aren't clipped.
    """
    length = alpha_mask.shape[axis]
    if count <= 1:
        return [0, length]

    # Sum alpha along the orthogonal axis to produce 1D density profile
    proj = np.sum(alpha_mask, axis=1 - axis).astype(np.float64)
    # Smooth slightly with 3px box kernel to avoid single-pixel noise notches
    if length >= 5:
        proj_smooth = ndimage.uniform_filter1d(proj, size=3)
    else:
        proj_smooth = proj

    cell_span = length / float(count)
    max_shift = max(2, int(round(cell_span * max_shift_ratio)))

    cuts = [0]
    for i in range(1, count):
        ideal = int(round(i * cell_span))
        lo = max(cuts[-1] + 4, ideal - max_shift)
        hi = min(length - 4, ideal + max_shift)
        if lo >= hi:
            cuts.append(ideal)
            continue
        window = proj_smooth[lo : hi + 1]
        # Prefer zero/minimum density; tie-break by proximity to ideal center
        min_val = float(np.min(window))
        thresh = min_val + max(1e-6, float(np.max(window)) * 0.005)
        idxs = np.where(window <= thresh)[0]
        if len(idxs) > 0:
            # Choose median of best zero/low band closest to ideal
            coords = lo + idxs
            best = int(coords[np.argmin(np.abs(coords - ideal))])
        else:
            best = int(lo + np.argmin(window))
        cuts.append(best)
    cuts.append(length)
    return cuts


def segment_grid_cells(
    rgba_img: Image.Image,
    cols: int,
    rows: int,
    min_comp_ratio: float = 0.0006,
    max_detach_px: int = 36,
) -> Tuple[List[List[Optional[Image.Image]]], Dict[str, Any]]:
    """
    Segment a transparent sprite/prop sheet into a `rows x cols` grid using valley-refined
    cuts AND whole-connected-component cell assignment (so outstretched hands/props never get sliced!).
    """
    arr = np.asarray(rgba_img, dtype=np.uint8)
    h, w, _ = arr.shape
    alpha = arr[..., 3]
    fg = alpha > 14

    x_cuts = find_split_cuts(fg, cols, axis=1)
    y_cuts = find_split_cuts(fg, rows, axis=0)

    # Label all 8-connected foreground islands across the entire sheet
    struct8 = np.ones((3, 3), dtype=int)
    labeled, ncomp = ndimage.label(fg, structure=struct8)
    slices = ndimage.find_objects(labeled)

    avg_cell_area = (w / max(1, cols)) * (h / max(1, rows))
    min_px = max(12, int(round(avg_cell_area * min_comp_ratio)))

    # Map each component to its owning (row, col) cell based on pixel overlap / centroid
    cell_comps: List[List[List[int]]] = [[[] for _ in range(cols)] for _ in range(rows)]
    comp_areas = np.bincount(labeled.ravel()) if ncomp > 0 else np.zeros(1, dtype=int)

    for cid in range(1, ncomp + 1):
        area = int(comp_areas[cid])
        if area < min_px:
            continue
        sl = slices[cid - 1]
        if sl is None:
            continue
        ys, xs = sl
        sub = labeled[ys, xs] == cid
        # Find centroid in sheet coordinates
        cy_local, cx_local = ndimage.center_of_mass(sub)
        cy = ys.start + float(cy_local)
        cx = xs.start + float(cx_local)

        # Pick cell containing centroid
        c_idx = min(cols - 1, max(0, int(np.searchsorted(x_cuts, cx, side="right") - 1)))
        r_idx = min(rows - 1, max(0, int(np.searchsorted(y_cuts, cy, side="right") - 1)))
        cell_comps[r_idx][c_idx].append(cid)

    # Extract each cell cleanly by keeping its main component + nearby satellite components
    # (drops stray artifacts near cell borders far from the subject)
    grid_imgs: List[List[Optional[Image.Image]]] = [[None for _ in range(cols)] for _ in range(rows)]
    occupied = 0

    for r in range(rows):
        for c in range(cols):
            cids = cell_comps[r][c]
            if not cids:
                # Fallback: check raw crop if everything was filtered
                rx0, rx1 = x_cuts[c], x_cuts[c + 1]
                ry0, ry1 = y_cuts[r], y_cuts[r + 1]
                sub_a = alpha[ry0:ry1, rx0:rx1]
                if int(np.sum(sub_a > 20)) < min_px:
                    continue
                ys_nz, xs_nz = np.where(sub_a > 12)
                crop = arr[ry0 + ys_nz.min() : ry0 + ys_nz.max() + 1, rx0 + xs_nz.min() : rx0 + xs_nz.max() + 1].copy()
                grid_imgs[r][c] = Image.fromarray(crop, "RGBA")
                occupied += 1
                continue

            # Identify primary (largest) component in this cell
            main_cid = max(cids, key=lambda k: int(comp_areas[k]))
            main_sl = slices[main_cid - 1]
            my0, my1 = main_sl[0].start, main_sl[0].stop
            mx0, mx1 = main_sl[1].start, main_sl[1].stop
            main_area = int(comp_areas[main_cid])

            kept = [main_cid]
            for cid in cids:
                if cid == main_cid:
                    continue
                sl = slices[cid - 1]
                y0, y1 = sl[0].start, sl[0].stop
                x0, x1 = sl[1].start, sl[1].stop
                # Keep if large (>= 6% of main body, e.g., detached tool/shadow/text) OR close to main body
                dx = max(0, x0 - mx1, mx0 - x1)
                dy = max(0, y0 - my1, my0 - y1)
                dist = math.hypot(dx, dy)
                if int(comp_areas[cid]) >= main_area * 0.06 or dist <= max_detach_px:
                    kept.append(cid)

            # Union bounding box of all kept components
            uy0 = min(slices[k - 1][0].start for k in kept)
            uy1 = max(slices[k - 1][0].stop for k in kept)
            ux0 = min(slices[k - 1][1].start for k in kept)
            ux1 = max(slices[k - 1][1].stop for k in kept)

            sub_lbl = labeled[uy0:uy1, ux0:ux1]
            keep_mask = np.isin(sub_lbl, kept)
            # Also retain 1px soft AA pixels directly adjacent to kept components
            keep_mask_aa = ndimage.binary_dilation(keep_mask, iterations=1)
            crop = arr[uy0:uy1, ux0:ux1].copy()
            crop[~keep_mask_aa, :] = 0

            # Tight-trim again on non-zero alpha
            nz_y, nz_x = np.where(crop[..., 3] > 8)
            if len(nz_y) == 0:
                continue
            crop = crop[nz_y.min() : nz_y.max() + 1, nz_x.min() : nz_x.max() + 1]
            grid_imgs[r][c] = Image.fromarray(crop, "RGBA")
            occupied += 1

    meta = {
        "xCuts": x_cuts,
        "yCuts": y_cuts,
        "occupiedCells": occupied,
        "totalCells": rows * cols,
    }
    return grid_imgs, meta


def segment_auto_clusters(
    rgba_img: Image.Image,
    merge_px: int = 12,
    min_area: int = 180,
) -> List[Image.Image]:
    """
    Auto-cluster disconnected prop islands on a sheet (useful when props aren't on a strict grid).
    Returns extracted tight-cropped RGBA images sorted top-to-bottom, left-to-right.
    """
    arr = np.asarray(rgba_img, dtype=np.uint8)
    fg = arr[..., 3] > 18
    merged = ndimage.binary_dilation(fg, iterations=max(1, merge_px)) if merge_px > 0 else fg
    labeled, ncomp = ndimage.label(merged)
    if ncomp == 0:
        return []
    slices = ndimage.find_objects(labeled)

    items: List[Tuple[int, int, int, int, Image.Image]] = []
    for cid in range(1, ncomp + 1):
        sl = slices[cid - 1]
        if sl is None:
            continue
        ys, xs = sl
        sub_mask = (labeled[ys, xs] == cid) & fg[ys, xs]
        area = int(np.sum(sub_mask))
        if area < min_area:
            continue
        keep_aa = ndimage.binary_dilation(sub_mask, iterations=1)
        crop = arr[ys, xs].copy()
        crop[~keep_aa, :] = 0
        nz_y, nz_x = np.where(crop[..., 3] > 8)
        if len(nz_y) == 0:
            continue
        y0 = ys.start + int(nz_y.min())
        x0 = xs.start + int(nz_x.min())
        crop = crop[nz_y.min() : nz_y.max() + 1, nz_x.min() : nz_x.max() + 1]
        items.append((y0, x0, crop.shape[0], crop.shape[1], Image.fromarray(crop, "RGBA")))

    # Group into approximate visual rows (tolerance = 40% median height), then sort left-to-right
    if not items:
        return []
    med_h = float(np.median([it[2] for it in items]))
    row_tol = max(24.0, med_h * 0.45)
    items.sort(key=lambda it: it[0])
    rows_grouped: List[List[Tuple[int, int, int, int, Image.Image]]] = []
    for it in items:
        if not rows_grouped or abs(it[0] - rows_grouped[-1][0][0]) > row_tol:
            rows_grouped.append([it])
        else:
            rows_grouped[-1].append(it)

    ordered: List[Image.Image] = []
    for grp in rows_grouped:
        grp.sort(key=lambda it: it[1])
        ordered.extend(it[4] for it in grp)
    return ordered


# ---------------------------------------------------------------------------
# QA Checkerboard Preview Helper
# ---------------------------------------------------------------------------

def make_checkerboard(w: int, h: int, sq: int = 12) -> Image.Image:
    ys = (np.arange(h) // sq)[:, None]
    xs = (np.arange(w) // sq)[None, :]
    odd = ((xs + ys) & 1).astype(np.uint8)
    c_light = np.array([232, 232, 238, 255], dtype=np.uint8)
    c_dark = np.array([196, 198, 208, 255], dtype=np.uint8)
    board = np.where(odd[..., None] == 0, c_light, c_dark)
    return Image.fromarray(board, "RGBA")


def save_webp_or_png(img: Image.Image, out_path: Path, quality: int = 92, lossless: bool = False) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    ext = out_path.suffix.lower()
    if ext == ".webp":
        img.save(out_path, format="WEBP", quality=quality, lossless=lossless, method=6)
    else:
        img.save(out_path, format="PNG", optimize=True)


# ---------------------------------------------------------------------------
# Subcommand 1: spritesheet
# ---------------------------------------------------------------------------

def cmd_spritesheet(args: argparse.Namespace) -> int:
    in_path = Path(args.input)
    out_path = Path(args.output)
    raw = Image.open(in_path)

    clean, bg_info = remove_background(
        raw,
        bg_mode=args.bg_mode,
        bg_hex=args.bg_hex,
        hard_tol=args.hard_tol,
        soft_tol=args.soft_tol,
        inner_hole_tol=args.inner_hole_tol,
        trim_border=args.trim_border,
        min_speck_px=args.min_speck_px,
        despill_strength=args.despill,
        aggressive_magenta=args.aggressive_magenta,
    )

    cols = args.cols
    rows = args.rows
    cell_w = args.cell_w
    cell_h = args.cell_h
    pad_x = args.pad_x
    pad_top = args.pad_top
    pad_bottom = args.pad_bottom

    grid, seg_meta = segment_grid_cells(clean, cols=cols, rows=rows, max_detach_px=args.max_detach_px)

    # Measure all occupied sprites to compute a uniform scale across the entire sheet
    dims: List[Tuple[int, int]] = []
    for r in range(rows):
        for c in range(cols):
            im = grid[r][c]
            if im is not None:
                dims.append((im.width, im.height))

    if not dims:
        print(f"ERROR: No sprites detected in {in_path}", file=sys.stderr)
        return 2

    max_w = max(d[0] for d in dims)
    max_h = max(d[1] for d in dims)
    med_h = float(np.median([d[1] for d in dims]))

    usable_w = max(8, cell_w - 2 * pad_x)
    usable_h = max(8, cell_h - pad_top - pad_bottom)

    if args.scale_mode == "uniform":
        # Shared scale so every frame keeps identical character head/body proportions!
        target_scale = min(
            (usable_h * args.fill_ratio) / max(1.0, med_h),
            usable_h / max(1.0, float(max_h)),
            usable_w / max(1.0, float(max_w)),
        )
    else:
        target_scale = None  # Per-frame fit (rarely needed)

    sheet = Image.new("RGBA", (cols * cell_w, rows * cell_h), (0, 0, 0, 0))
    frame_meta: List[Dict[str, Any]] = []

    for r in range(rows):
        for c in range(cols):
            im = grid[r][c]
            if im is None:
                frame_meta.append({"row": r, "col": c, "empty": True})
                continue

            if target_scale is not None:
                s = target_scale
            else:
                s = min(usable_w / max(1.0, im.width), usable_h / max(1.0, im.height))

            nw = max(1, int(round(im.width * s)))
            nh = max(1, int(round(im.height * s)))
            resized = im.resize((nw, nh), Image.Resampling.LANCZOS)

            # Weighted horizontal centering: blend bbox center & alpha mass center (lower 65% body)
            # so waving arms / held props don't pull the character's torso off-axis!
            ra = np.asarray(resized, dtype=np.float32)[..., 3]
            body_start = int(nh * 0.30)
            body_a = ra[body_start:, :]
            if float(np.sum(body_a)) > 1.0:
                xs = np.arange(nw, dtype=np.float32)[None, :]
                cx_mass = float(np.sum(body_a * xs) / np.sum(body_a))
            else:
                cx_mass = nw * 0.5
            cx_anchor = 0.55 * (nw * 0.5) + 0.45 * cx_mass

            paste_x = int(round(c * cell_w + (cell_w * 0.5) - cx_anchor))
            # Clamp cleanly within cell bounds
            paste_x = max(c * cell_w + 1, min((c + 1) * cell_w - nw - 1, paste_x))

            if args.align == "center":
                paste_y = int(round(r * cell_h + (cell_h - nh) * 0.5))
            else:
                # Default: lock feet cleanly onto baseline (cell_h - pad_bottom)
                paste_y = int(round(r * cell_h + (cell_h - pad_bottom) - nh))
                paste_y = max(r * cell_h + 1, min((r + 1) * cell_h - nh - 1, paste_y))

            sheet.alpha_composite(resized, (paste_x, paste_y))
            frame_meta.append({
                "row": r,
                "col": c,
                "empty": False,
                "srcW": im.width,
                "srcH": im.height,
                "dstW": nw,
                "dstH": nh,
                "offsetX": paste_x - c * cell_w,
                "offsetY": paste_y - r * cell_h,
            })

    save_webp_or_png(sheet, out_path, quality=args.quality, lossless=args.lossless)

    anchor_y = round((cell_h - pad_bottom) / float(cell_h), 4)
    meta = {
        "kind": "spritesheet",
        "file": out_path.name,
        "width": sheet.width,
        "height": sheet.height,
        "cols": cols,
        "rows": rows,
        "cellW": cell_w,
        "cellH": cell_h,
        "anchorX": 0.5,
        "anchorY": anchor_y,
        "padBottom": pad_bottom,
        "uniformScale": round(float(target_scale), 4) if target_scale is not None else None,
        "bg": bg_info,
        "segmentation": seg_meta,
        "frames": frame_meta,
    }

    if args.meta:
        meta_path = Path(args.meta)
        meta_path.parent.mkdir(parents=True, exist_ok=True)
        meta_path.write_text(json.dumps(meta, indent=2, ensure_ascii=False), encoding="utf-8")

    if args.preview:
        prev_path = Path(args.preview)
        prev_path.parent.mkdir(parents=True, exist_ok=True)
        board = make_checkerboard(sheet.width, sheet.height, sq=10)
        board.alpha_composite(sheet)
        draw = ImageDraw.Draw(board)
        for c in range(cols + 1):
            x = min(sheet.width - 1, c * cell_w)
            draw.line([(x, 0), (x, sheet.height)], fill=(0, 180, 255, 190), width=1)
        for r in range(rows + 1):
            y = min(sheet.height - 1, r * cell_h)
            draw.line([(0, y), (sheet.width, y)], fill=(0, 180, 255, 190), width=1)
        for r in range(rows):
            by = r * cell_h + (cell_h - pad_bottom)
            draw.line([(0, by), (sheet.width, by)], fill=(255, 48, 48, 220), width=1)
            for c in range(cols):
                cx = c * cell_w + cell_w // 2
                draw.line([(cx, by - 5), (cx, by + 5)], fill=(255, 48, 48, 220), width=1)
        board.save(prev_path, format="PNG")

    print(json.dumps({
        "ok": True,
        "output": str(out_path),
        "size": [sheet.width, sheet.height],
        "cell": [cell_w, cell_h],
        "occupied": seg_meta["occupiedCells"],
        "bgMode": bg_info["mode"],
        "bgRgb": bg_info["bgRgb"],
        "preview": args.preview or None,
    }, ensure_ascii=False))
    return 0


# ---------------------------------------------------------------------------
# Subcommand 2: propsheet
# ---------------------------------------------------------------------------

def cmd_propsheet(args: argparse.Namespace) -> int:
    in_path = Path(args.input)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)

    raw = Image.open(in_path)
    clean, bg_info = remove_background(
        raw,
        bg_mode=args.bg_mode,
        bg_hex=args.bg_hex,
        hard_tol=args.hard_tol,
        soft_tol=args.soft_tol,
        inner_hole_tol=args.inner_hole_tol,
        trim_border=args.trim_border,
        min_speck_px=args.min_speck_px,
        despill_strength=args.despill,
        aggressive_magenta=args.aggressive_magenta,
    )

    extracted: List[Image.Image] = []
    if args.auto_cluster:
        extracted = segment_auto_clusters(clean, merge_px=args.merge_px, min_area=args.min_area)
    else:
        grid, _ = segment_grid_cells(clean, cols=args.cols, rows=args.rows, max_detach_px=args.max_detach_px)
        for r in range(args.rows):
            for c in range(args.cols):
                if grid[r][c] is not None:
                    extracted.append(grid[r][c])

    if not extracted:
        print(f"ERROR: No props extracted from {in_path}", file=sys.stderr)
        return 2

    names = [n.strip() for n in args.names.split(",") if n.strip()] if args.names else []
    prefix = args.prefix or in_path.stem

    manifest_path = Path(args.manifest) if args.manifest else (out_dir / "props-manifest.json")
    manifest_data: Dict[str, Any] = {"props": {}}
    if manifest_path.exists() and not args.overwrite_manifest:
        try:
            existing = json.loads(manifest_path.read_text(encoding="utf-8"))
            if isinstance(existing, dict) and isinstance(existing.get("props"), dict):
                manifest_data = existing
        except Exception:
            pass

    results: List[Dict[str, Any]] = []
    preview_tiles: List[Tuple[str, Image.Image]] = []

    for idx, prop_im in enumerate(extracted):
        name = names[idx] if idx < len(names) else f"{prefix}_{idx + 1:02d}"

        # Optional resize while preserving aspect ratio
        if args.scale and args.scale != 1.0:
            nw = max(1, int(round(prop_im.width * args.scale)))
            nh = max(1, int(round(prop_im.height * args.scale)))
            prop_im = prop_im.resize((nw, nh), Image.Resampling.LANCZOS)
        elif args.max_dim and max(prop_im.width, prop_im.height) > args.max_dim:
            s = args.max_dim / float(max(prop_im.width, prop_im.height))
            nw = max(1, int(round(prop_im.width * s)))
            nh = max(1, int(round(prop_im.height * s)))
            prop_im = prop_im.resize((nw, nh), Image.Resampling.LANCZOS)

        # Add clean transparent margin padding
        pad = max(0, args.pad)
        if pad > 0:
            padded = Image.new("RGBA", (prop_im.width + pad * 2, prop_im.height + pad * 2), (0, 0, 0, 0))
            padded.alpha_composite(prop_im, (pad, pad))
            prop_im = padded

        ext = ".png" if args.format == "png" else ".webp"
        out_file = out_dir / f"{name}{ext}"
        save_webp_or_png(prop_im, out_file, quality=args.quality, lossless=args.lossless)

        anchor_y = round((prop_im.height - pad) / float(prop_im.height), 4)
        entry = {
            "id": name,
            "file": out_file.name,
            "width": prop_im.width,
            "height": prop_im.height,
            "anchorX": 0.5,
            "anchorY": anchor_y,
            "pad": pad,
        }
        manifest_data["props"][name] = entry
        results.append(entry)
        preview_tiles.append((name, prop_im))

    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest_data, indent=2, ensure_ascii=False), encoding="utf-8")

    if args.preview and preview_tiles:
        prev_path = Path(args.preview)
        prev_path.parent.mkdir(parents=True, exist_ok=True)
        p_cols = min(4, len(preview_tiles))
        p_rows = math.ceil(len(preview_tiles) / p_cols)
        tile_w = max(im.width for _, im in preview_tiles) + 28
        tile_h = max(im.height for _, im in preview_tiles) + 40
        board = make_checkerboard(p_cols * tile_w, p_rows * tile_h, sq=10)
        draw = ImageDraw.Draw(board)
        for i, (name, im) in enumerate(preview_tiles):
            rr = i // p_cols
            cc = i % p_cols
            ox = cc * tile_w + (tile_w - im.width) // 2
            oy = rr * tile_h + (tile_h - 22 - im.height)
            board.alpha_composite(im, (ox, oy))
            draw.rectangle(
                [cc * tile_w, rr * tile_h, (cc + 1) * tile_w - 1, (rr + 1) * tile_h - 1],
                outline=(0, 160, 240, 200),
                width=1,
            )
            by = oy + im.height - args.pad
            draw.line([(cc * tile_w + 4, by), ((cc + 1) * tile_w - 4, by)], fill=(255, 48, 48, 210), width=1)
            draw.text((cc * tile_w + 6, (rr + 1) * tile_h - 18), f"{name} ({im.width}x{im.height})", fill=(20, 20, 30, 255))
        board.save(prev_path, format="PNG")

    print(json.dumps({
        "ok": True,
        "count": len(results),
        "outDir": str(out_dir),
        "manifest": str(manifest_path),
        "bgMode": bg_info["mode"],
        "props": [r["id"] for r in results],
        "preview": args.preview or None,
    }, ensure_ascii=False))
    return 0


# ---------------------------------------------------------------------------
# Subcommand 3: backdrop
# ---------------------------------------------------------------------------

def cmd_backdrop(args: argparse.Namespace) -> int:
    in_path = Path(args.input)
    out_path = Path(args.output)
    raw = Image.open(in_path).convert("RGBA")

    tw, th = args.width, args.height
    sw, sh = raw.size

    if args.fit == "stretch":
        out = raw.resize((tw, th), Image.Resampling.LANCZOS)
    elif args.fit == "contain":
        s = min(tw / float(sw), th / float(sh))
        nw = max(1, int(round(sw * s)))
        nh = max(1, int(round(sh * s)))
        resized = raw.resize((nw, nh), Image.Resampling.LANCZOS)
        out = Image.new("RGBA", (tw, th), (0, 0, 0, 0))
        out.alpha_composite(resized, ((tw - nw) // 2, (th - nh) // 2))
    else:
        # cover (center-crop to exact aspect ratio)
        s = max(tw / float(sw), th / float(sh))
        nw = max(tw, int(round(sw * s)))
        nh = max(th, int(round(sh * s)))
        resized = raw.resize((nw, nh), Image.Resampling.LANCZOS)
        cx = (nw - tw) // 2
        cy = (nh - th) // 2
        out = resized.crop((cx, cy, cx + tw, cy + th))

    # Optional window cutout rectangles: "x,y,w,h" (supports multiple --cutout-rect)
    if args.cutout_rect:
        arr = np.asarray(out, dtype=np.uint8).copy()
        feather = max(0, args.cutout_feather)
        for spec in args.cutout_rect:
            parts = [int(v.strip()) for v in spec.split(",")]
            if len(parts) != 4:
                raise ValueError(f"Expected x,y,w,h for --cutout-rect, got: {spec!r}")
            rx, ry, rw, rh = parts
            x0, y0 = max(0, rx), max(0, ry)
            x1, y1 = min(tw, rx + rw), min(th, ry + rh)
            if x1 > x0 and y1 > y0:
                if feather <= 0:
                    arr[y0:y1, x0:x1, 3] = 0
                else:
                    yy, xx = np.ogrid[y0:y1, x0:x1]
                    dist = np.minimum(
                        np.minimum(xx - x0, (x1 - 1) - xx),
                        np.minimum(yy - y0, (y1 - 1) - yy),
                    )
                    keep_frac = np.clip(1.0 - (dist + 1.0) / float(feather + 1), 0.0, 1.0)
                    arr[y0:y1, x0:x1, 3] = np.minimum(
                        arr[y0:y1, x0:x1, 3],
                        np.round(keep_frac * 255.0).astype(np.uint8),
                    )
        out = Image.fromarray(arr, "RGBA")

    # Optional chroma window cutout (e.g. if backdrop generated with solid green window glass)
    if args.cutout_chroma:
        out, _ = remove_background(
            out,
            bg_mode="auto",
            bg_hex=args.cutout_chroma,
            hard_tol=65.0,
            soft_tol=120.0,
            inner_hole_tol=55.0,
            despill_strength=0.9,
        )

    # Save opaque RGB when no alpha cutout was applied (smaller WebP!)
    has_transparency = bool(np.any(np.asarray(out)[..., 3] < 250))
    save_img = out if has_transparency else out.convert("RGB")
    save_webp_or_png(save_img, out_path, quality=args.quality, lossless=args.lossless)

    if args.meta:
        meta_path = Path(args.meta)
        meta_path.parent.mkdir(parents=True, exist_ok=True)
        meta_path.write_text(
            json.dumps(
                {
                    "kind": "backdrop",
                    "file": out_path.name,
                    "width": tw,
                    "height": th,
                    "fit": args.fit,
                    "hasTransparency": has_transparency,
                    "srcSize": [sw, sh],
                },
                indent=2,
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )

    print(json.dumps({
        "ok": True,
        "output": str(out_path),
        "size": [tw, th],
        "hasTransparency": has_transparency,
    }, ensure_ascii=False))
    return 0


# ---------------------------------------------------------------------------
# Subcommand 4: blueprint (generate exact 2048x1152 3/4 layout guide image)
# ---------------------------------------------------------------------------

def cmd_blueprint(args: argparse.Namespace) -> int:
    """
    Generate a clean, text-free 2048x1152 architectural blueprint reference image matching
    the exact 3/4 room projection in office-outer-25d.js (#7 / #13):
      - Canvas: 2048x1152
      - North panoramic window wall: x=232..1528, y=168..338
      - Main studio open walkable floor: x=232..1528, y=338..916
      - South cutaway plinth lip: x=232..1528, y=916..964
      - East bedroom annex north wall: x=1528..1852, y=240..338 (window x=1636..1744)
      - East bedroom annex floor: x=1528..1852, y=338..610 (open doorway on west seam x=1528, y=440..508)
      - Outer perimeter bleed: warm rooftop terrace / garden / treetop framing
    Zero text is painted inside the image so AI image generators never hallucinate text onto floors!
    """
    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    w, h = 2048, 1152
    img = Image.new("RGB", (w, h), (194, 210, 178))  # Soft sunlit garden/terrace perimeter
    draw = ImageDraw.Draw(img)

    # Subtle outer rooftop terrace paving perimeter around the studio building
    draw.rectangle([140, 118, 1916, 1020], fill=(224, 216, 202), outline=(140, 128, 114), width=4)
    # Soft outer courtyard greenery bands along edges
    draw.rectangle([0, 0, w, 118], fill=(170, 200, 152))
    draw.rectangle([0, 1020, w, h], fill=(166, 196, 148))
    draw.rectangle([0, 118, 140, 1020], fill=(176, 204, 158))
    draw.rectangle([1916, 118, w, 1020], fill=(176, 204, 158))
    # South-east courtyard garden notch below east bedroom annex
    draw.rectangle([1546, 650, 1916, 1020], fill=(174, 204, 156))

    # Main studio back wall (x=232..1528, y=168..338)
    draw.rectangle([214, 150, 1546, 338], fill=(246, 240, 228), outline=(58, 44, 42), width=5)
    # Panoramic north window aperture (x=256..1504, y=184..326) with clean vertical mullions
    draw.rectangle([256, 184, 1504, 326], fill=(208, 236, 250), outline=(66, 56, 54), width=5)
    for mx in (464, 672, 880, 1088, 1296):
        draw.line([(mx, 184), (mx, 326)], fill=(76, 66, 62), width=6)
    # Horizontal window transom bar
    draw.line([(256, 224), (1504, 224)], fill=(76, 66, 62), width=4)

    # Main studio open walkable floor (x=232..1528, y=338..916)
    draw.rectangle([232, 338, 1528, 916], fill=(238, 220, 190), outline=(68, 52, 46), width=5)
    # Subtle horizontal wood floor plank lines (reinforces 0-degree orthographic 3/4 perspective!)
    for py in range(372, 916, 34):
        draw.line([(234, py), (1526, py)], fill=(220, 198, 166), width=2)
    # Baseboard line along north wall-floor seam
    draw.rectangle([232, 332, 1528, 344], fill=(186, 156, 118), outline=(72, 54, 46), width=2)

    # West architectural cutaway wall (x=214..232, y=150..964)
    draw.rectangle([214, 150, 232, 964], fill=(236, 228, 214), outline=(58, 44, 42), width=4)
    # South cutaway wall thickness / plinth lip (x=214..1546, y=916..964)
    draw.rectangle([214, 916, 1546, 964], fill=(214, 202, 186), outline=(58, 44, 42), width=5)
    draw.rectangle([214, 916, 1546, 932], fill=(238, 230, 216), outline=(58, 44, 42), width=3)

    # East-wing bedroom annex back wall (x=1528..1852, y=240..338)
    draw.rectangle([1528, 224, 1870, 338], fill=(244, 236, 222), outline=(58, 44, 42), width=5)
    # Bedroom north window (x=1636..1744, y=246..326)
    draw.rectangle([1636, 246, 1744, 326], fill=(208, 236, 250), outline=(66, 56, 54), width=5)
    draw.line([(1690, 246), (1690, 326)], fill=(76, 66, 62), width=4)

    # East-wing bedroom annex floor (x=1528..1852, y=338..610)
    draw.rectangle([1528, 338, 1852, 610], fill=(232, 214, 186), outline=(68, 52, 46), width=5)
    for py in range(372, 610, 34):
        draw.line([(1530, py), (1850, py)], fill=(214, 194, 164), width=2)
    draw.rectangle([1528, 332, 1852, 344], fill=(182, 154, 120), outline=(72, 54, 46), width=2)

    # East outer cutaway wall of bedroom (x=1852..1870, y=224..646)
    draw.rectangle([1852, 224, 1870, 646], fill=(236, 228, 214), outline=(58, 44, 42), width=4)
    # South cutaway plinth of bedroom (x=1528..1870, y=610..646)
    draw.rectangle([1528, 610, 1870, 646], fill=(214, 202, 186), outline=(58, 44, 42), width=5)

    # Shared East seam partition wall between main studio and bedroom annex (x=1522..1536)
    # WITH wide open doorway at y=440..508 (gy=8..9)!
    draw.rectangle([1522, 338, 1536, 440], fill=(238, 230, 216), outline=(58, 44, 42), width=4)
    draw.rectangle([1522, 508, 1536, 964], fill=(238, 230, 216), outline=(58, 44, 42), width=4)
    # Warm timber doorway threshold
    draw.rectangle([1520, 440, 1538, 508], fill=(208, 180, 144), outline=(92, 68, 52), width=2)

    img.save(out_path, format="PNG")
    print(json.dumps({"ok": True, "output": str(out_path), "size": [w, h]}))
    return 0


# ---------------------------------------------------------------------------
# Subcommand 5: manifest (compile unified office-25d/manifest.json matching #9)
# ---------------------------------------------------------------------------

def cmd_manifest(args: argparse.Namespace) -> int:
    root = Path(args.root)
    out_path = Path(args.output) if args.output else (root / "manifest.json")
    url_prefix = args.url_prefix.rstrip("/")

    manifest: Dict[str, Any] = {
        "version": 1,
        "projection": {
            "worldW": 2048,
            "worldH": 1152,
            "cellW": 36,
            "cellH": 34,
            "elevY": 38,
            "originX": 196,
            "originY": 168,
        },
        "backdrops": {},
        "vistas": {},
        "rugs": {},
        "props": {},
        "characters": {},
    }

    scenes_dir = root / "scenes"
    if scenes_dir.exists():
        for f in sorted(scenes_dir.iterdir()):
            if f.suffix.lower() not in (".webp", ".png"):
                continue
            with Image.open(f) as im:
                entry = {
                    "src": f"{url_prefix}/scenes/{f.name}",
                    "width": im.width,
                    "height": im.height,
                }
            stem = f.stem
            if stem.startswith("backdrop_"):
                manifest["backdrops"][stem[len("backdrop_"):]] = entry
            elif stem.startswith("vista_"):
                manifest["vistas"][stem[len("vista_"):]] = entry
            elif stem.startswith("rug_"):
                manifest["rugs"][stem[len("rug_"):]] = entry

    props_dir = root / "props"
    props_meta_file = props_dir / "props-manifest.json"
    saved_props: Dict[str, Any] = {}
    if props_meta_file.exists():
        try:
            saved_props = json.loads(props_meta_file.read_text(encoding="utf-8")).get("props", {})
        except Exception:
            saved_props = {}
    if props_dir.exists():
        for f in sorted(props_dir.iterdir()):
            if f.suffix.lower() not in (".webp", ".png"):
                continue
            saved = saved_props.get(f.stem, {})
            with Image.open(f) as im:
                w, h = im.width, im.height
            manifest["props"][f.stem] = {
                "src": f"{url_prefix}/props/{f.name}",
                "width": saved.get("width", w),
                "height": saved.get("height", h),
                "anchorX": saved.get("anchorX", 0.5),
                "anchorY": saved.get("anchorY", 0.96),
            }

    chars_dir = root / "characters"
    if chars_dir.exists():
        for f in sorted(chars_dir.iterdir()):
            if f.suffix.lower() not in (".webp", ".png"):
                continue
            stem = f.stem
            if stem.endswith("_walk"):
                cid, kind = stem[:-5], "walk"
                def_cols, def_rows = 4, 3
            elif stem.endswith("_actions"):
                cid, kind = stem[:-8], "actions"
                def_cols, def_rows = 4, 2
            else:
                continue
            rec = manifest["characters"].setdefault(cid, {})
            meta_json = f.with_suffix(".json")
            if meta_json.exists():
                info = json.loads(meta_json.read_text(encoding="utf-8"))
                cell_w = int(info.get("cellW", 160))
                cell_h = int(info.get("cellH", 192))
                pad_bottom = int(info.get("padBottom", 10))
                rec[kind] = {
                    "src": f"{url_prefix}/characters/{f.name}",
                    "cols": int(info.get("cols", def_cols)),
                    "rows": int(info.get("rows", def_rows)),
                    "cellW": cell_w,
                    "cellH": cell_h,
                    "footY": cell_h - pad_bottom,
                }
            else:
                with Image.open(f) as im:
                    cell_w = im.width // def_cols
                    cell_h = im.height // def_rows
                rec[kind] = {
                    "src": f"{url_prefix}/characters/{f.name}",
                    "cols": def_cols,
                    "rows": def_rows,
                    "cellW": cell_w,
                    "cellH": cell_h,
                    "footY": cell_h - 10,
                }

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    print(json.dumps({
        "ok": True,
        "output": str(out_path),
        "backdrops": len(manifest["backdrops"]),
        "vistas": len(manifest["vistas"]),
        "rugs": len(manifest["rugs"]),
        "props": len(manifest["props"]),
        "characters": len(manifest["characters"]),
    }, ensure_ascii=False))
    return 0


# ---------------------------------------------------------------------------
# CLI Argument Parser
# ---------------------------------------------------------------------------

def add_chroma_args(p: argparse.ArgumentParser) -> None:
    p.add_argument("--bg-mode", choices=["auto", "magenta", "green", "white", "color"], default="auto")
    p.add_argument("--bg-hex", default=None, help="Explicit background hex, e.g. #FF00FF")
    p.add_argument("--hard-tol", type=float, default=78.0, help="Hard RGB distance threshold for background")
    p.add_argument("--soft-tol", type=float, default=148.0, help="Soft RGB distance threshold for edge feathering")
    p.add_argument("--inner-hole-tol", type=float, default=52.0, help="Max RGB distance for enclosed chroma holes")
    p.add_argument("--trim-border", type=int, default=0, help="Trim N pixels from all 4 outer edges before keying")
    p.add_argument("--min-speck-px", type=int, default=16, help="Drop stray foreground islands smaller than N px")
    p.add_argument("--despill", type=float, default=1.0, help="Chroma edge despill strength (0..1.5)")
    p.add_argument("--aggressive-magenta", action="store_true", help="Extra-aggressive interior magenta hole removal for foliage/furniture")
    p.add_argument("--quality", type=int, default=92, help="WebP quality (1..100)")
    p.add_argument("--lossless", action="store_true", help="Encode WebP losslessly")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Manga 2.5D sprite, prop, and backdrop asset processor")
    sub = parser.add_subparsers(dest="command", required=True)

    # spritesheet
    ps = sub.add_parser("spritesheet", help="Chroma-key, segment, align, and pack a character sprite sheet")
    ps.add_argument("input", help="Input raw sprite sheet image")
    ps.add_argument("output", help="Output transparent .webp or .png path")
    ps.add_argument("--cols", type=int, required=True, help="Number of columns")
    ps.add_argument("--rows", type=int, required=True, help="Number of rows")
    ps.add_argument("--cell-w", type=int, default=160, help="Output cell width (px)")
    ps.add_argument("--cell-h", type=int, default=192, help="Output cell height (px)")
    ps.add_argument("--pad-x", type=int, default=10, help="Horizontal cell padding (px)")
    ps.add_argument("--pad-top", type=int, default=12, help="Top cell padding (px)")
    ps.add_argument("--pad-bottom", type=int, default=10, help="Foot baseline distance from cell bottom (px)")
    ps.add_argument("--fill-ratio", type=float, default=0.88, help="Target median height fill ratio of usable height")
    ps.add_argument("--scale-mode", choices=["uniform", "per-frame"], default="uniform")
    ps.add_argument("--align", choices=["bottom", "center"], default="bottom")
    ps.add_argument("--max-detach-px", type=int, default=36, help="Keep small detached details within N px of character")
    ps.add_argument("--meta", default=None, help="Optional JSON metadata output path")
    ps.add_argument("--preview", default=None, help="Optional checkerboard QA PNG output path")
    add_chroma_args(ps)
    ps.set_defaults(func=cmd_spritesheet)

    # propsheet
    pp = sub.add_parser("propsheet", help="Extract individual transparent props from a prop sheet")
    pp.add_argument("input", help="Input raw prop sheet image")
    pp.add_argument("out_dir", help="Output directory for individual .webp props")
    pp.add_argument("--cols", type=int, default=2, help="Grid columns (ignored with --auto-cluster)")
    pp.add_argument("--rows", type=int, default=2, help="Grid rows (ignored with --auto-cluster)")
    pp.add_argument("--auto-cluster", action="store_true", help="Auto-detect N prop islands instead of grid slicing")
    pp.add_argument("--merge-px", type=int, default=12, help="Dilation merge radius for --auto-cluster")
    pp.add_argument("--min-area", type=int, default=180, help="Min pixel area for --auto-cluster islands")
    pp.add_argument("--names", default="", help="Comma-separated output prop names (row-major order)")
    pp.add_argument("--prefix", default="", help="Fallback filename prefix when --names omitted")
    pp.add_argument("--pad", type=int, default=4, help="Transparent margin padding around each trimmed prop")
    pp.add_argument("--scale", type=float, default=1.0, help="Uniform scale multiplier")
    pp.add_argument("--max-dim", type=int, default=0, help="Downscale prop if max(w, h) > max-dim (0 = off)")
    pp.add_argument("--max-detach-px", type=int, default=44, help="Keep detached prop parts within N px")
    pp.add_argument("--format", choices=["webp", "png"], default="webp")
    pp.add_argument("--manifest", default=None, help="Path to props-manifest.json (defaults to <out_dir>/props-manifest.json)")
    pp.add_argument("--overwrite-manifest", action="store_true", help="Overwrite manifest instead of merging")
    pp.add_argument("--preview", default=None, help="Optional checkerboard contact-sheet PNG path")
    add_chroma_args(pp)
    pp.set_defaults(func=cmd_propsheet)

    # backdrop
    pb = sub.add_parser("backdrop", help="Resize, crop, and export manga scene backdrops & window vistas")
    pb.add_argument("input", help="Input raw backdrop/vista image")
    pb.add_argument("output", help="Output .webp or .png path")
    pb.add_argument("--width", type=int, default=2048, help="Target width (px)")
    pb.add_argument("--height", type=int, default=1152, help="Target height (px)")
    pb.add_argument("--fit", choices=["cover", "contain", "stretch"], default="cover")
    pb.add_argument("--cutout-rect", action="append", default=[], help="Cutout transparent rect x,y,w,h (repeatable)")
    pb.add_argument("--cutout-feather", type=int, default=2, help="Soft feather px for --cutout-rect")
    pb.add_argument("--cutout-chroma", default=None, help="Optional hex color to key out (e.g. #00FF00 windows)")
    pb.add_argument("--quality", type=int, default=90, help="WebP quality (1..100)")
    pb.add_argument("--lossless", action="store_true")
    pb.add_argument("--meta", default=None, help="Optional metadata JSON path")
    pb.set_defaults(func=cmd_backdrop)

    # blueprint
    pbl = sub.add_parser("blueprint", help="Generate exact 2048x1152 3/4 architectural layout guide image")
    pbl.add_argument("output", help="Output PNG path (e.g. .tmp/blueprint_25d_guide.png)")
    pbl.set_defaults(func=cmd_blueprint)

    # manifest
    pm = sub.add_parser("manifest", help="Compile unified office-25d/manifest.json")
    pm.add_argument("root", help="Asset root directory (e.g. web/public/office-25d)")
    pm.add_argument("--output", default=None, help="Output manifest.json path")
    pm.add_argument("--url-prefix", default="/office-25d", help="Public URL prefix for src paths")
    pm.set_defaults(func=cmd_manifest)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
