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
import hashlib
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
            if stem.endswith("_walk_mask") or stem.endswith("_actions_mask"):
                continue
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
            # Attach optional garment recolor mask if present alongside sheet
            mask_file = chars_dir / f"{stem}_mask.webp"
            if mask_file.exists():
                rec[f"{kind}Mask"] = f"{url_prefix}/characters/{mask_file.name}"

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
# Color-Space, Cyan-Key Recolor Mask, & 3-Stop Anime Cel-Ramp Helpers
# ---------------------------------------------------------------------------

PIXEL_AVATAR_COLORS: List[Tuple[str, str]] = [
    ("black", "#1d1d21"),
    ("brown", "#94603d"),
    ("red", "#f2374a"),
    ("orange", "#ff6b25"),
    ("amber", "#ffa424"),
    ("green", "#1cc46f"),
    ("teal", "#0fb4a3"),
    ("blue", "#3878fb"),
    ("purple", "#9b4ff0"),
    ("pink", "#f2389d"),
    ("gray", "#7c7c84"),
    ("sky", "#30b4f0"),
]

CANONICAL_AVATAR_ROLES: List[str] = [
    "coder", "doctor", "chef", "artist", "scientist",
    "astronaut", "barista", "detective", "musician", "firefighter",
    "teacher", "gardener", "photographer", "courier", "wizard",
    "athlete", "pilot", "mechanic", "baker", "ninja",
]


def rgb_to_hsv_np(rgb01: np.ndarray) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """Vectorized RGB [0..1] -> (H in [0,360), S in [0,1], V in [0,1], C=max-min in [0,1])."""
    r = rgb01[..., 0]
    g = rgb01[..., 1]
    b = rgb01[..., 2]
    mx = np.max(rgb01, axis=-1)
    mn = np.min(rgb01, axis=-1)
    df = mx - mn
    h = np.zeros_like(mx)
    nz = df > 1e-6
    rm = nz & (mx == r)
    gm = nz & (mx == g) & (~rm)
    bm = nz & (~rm) & (~gm)
    h[rm] = (60.0 * ((g[rm] - b[rm]) / df[rm]) + 360.0) % 360.0
    h[gm] = (60.0 * ((b[gm] - r[gm]) / df[gm]) + 120.0) % 360.0
    h[bm] = (60.0 * ((r[bm] - g[bm]) / df[bm]) + 240.0) % 360.0
    s = np.where(mx > 1e-6, df / np.maximum(mx, 1e-6), 0.0)
    return h, s, mx, df


def smoothstep(edge0: float, edge1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - edge0) / max(1e-6, edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def hue_band_weight(h: np.ndarray, lo: float, hi: float, soft: float = 12.0) -> np.ndarray:
    """
    Smooth circular hue-band weight in [0, 1].
    Supports wrap-around bands where lo > hi (e.g. lo=342, hi=18 for crimson red).
    """
    lo = lo % 360.0
    hi = hi % 360.0
    if lo <= hi:
        inside = (h >= lo) & (h <= hi)
        d_lo = (lo - h) % 360.0
        d_hi = (h - hi) % 360.0
    else:
        inside = (h >= lo) | (h <= hi)
        d_lo = (lo - h) % 360.0
        d_hi = (h - hi) % 360.0
    dist = np.where(inside, 0.0, np.minimum(d_lo, d_hi))
    if soft <= 1e-5:
        return np.where(inside, 1.0, 0.0).astype(np.float32)
    t = np.clip(1.0 - dist / soft, 0.0, 1.0)
    return (t * t * (3.0 - 2.0 * t)).astype(np.float32)


def build_anime_color_ramp(hex_color: str) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """
    Exact 3-stop anime cel-shading ramp matching web/src/avatar-recolor.js:
      - Near-black (#1d1d21): lifted to slate-charcoal (#222433 / #363a4c / #565d78)
        so cel folds stay crisp above #2d2226 espresso ink.
      - Standard/vivid colors: cool plum-slate shadow mix(#442e48, 0.34),
        warm NW cream highlight mix(#fff9ee, 0.32).
    """
    rgb = np.array(parse_hex_color(hex_color), dtype=np.float32)
    lum = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255.0
    sat = (float(np.max(rgb)) - float(np.min(rgb))) / max(1.0, float(np.max(rgb)))
    if lum < 0.16 and sat < 0.18:
        shadow = np.array([0x22, 0x24, 0x33], dtype=np.float32)
        mid = np.array([0x36, 0x3A, 0x4C], dtype=np.float32)
        hi = np.array([0x56, 0x5D, 0x78], dtype=np.float32)
        return shadow, mid, hi
    plum = np.array([0x44, 0x2E, 0x48], dtype=np.float32)
    cream = np.array([0xFF, 0xF9, 0xEE], dtype=np.float32)
    shadow = rgb * (1.0 - 0.34) + plum * 0.34
    hi = rgb * (1.0 - 0.32) + cream * 0.32
    return shadow, rgb, hi


def recolor_rgba_with_mask_np(
    base_rgba: np.ndarray,
    mask_u8: np.ndarray,
    hex_color: str,
    l_shadow: float = 0.28,
    l_mid: float = 0.62,
    l_hi: float = 0.86,
) -> np.ndarray:
    """
    Apply 3-stop anime cel-ramp recoloring using grayscale mask (0..255).
    Unmasked pixels (mask == 0) and alpha are preserved bit-exact.
    """
    out = base_rgba.astype(np.float32).copy()
    m = (mask_u8.astype(np.float32) / 255.0)[..., None]
    active = mask_u8 > 0
    if not np.any(active):
        return base_rgba.copy()

    shadow, mid, hi = build_anime_color_ramp(hex_color)
    rgb = out[..., :3]
    lum = (0.299 * rgb[..., 0] + 0.587 * rgb[..., 1] + 0.114 * rgb[..., 2]) / 255.0

    t_lo = np.clip((lum - l_shadow) / max(1e-5, l_mid - l_shadow), 0.0, 1.0)[..., None]
    t_hi = np.clip((lum - l_mid) / max(1e-5, l_hi - l_mid), 0.0, 1.0)[..., None]
    recol_lo = shadow * (1.0 - t_lo) + mid * t_lo
    recol_hi = mid * (1.0 - t_hi) + hi * t_hi
    recol = np.where((lum <= l_mid)[..., None], recol_lo, recol_hi)

    blended = rgb * (1.0 - m) + recol * m
    out[..., :3] = np.where(active[..., None], blended, rgb)
    return np.clip(np.round(out), 0, 255).astype(np.uint8)


def calibrate_and_neutralize_masked_fabric(
    rgba_u8: np.ndarray,
    mask_f: np.ndarray,
    target_mid: float = 0.62,
    despill_hue_range: Optional[Tuple[float, float]] = (150.0, 226.0),
    neutralize: bool = True,
) -> Tuple[np.ndarray, Dict[str, Any]]:
    """
    Calibrate luminance of masked fabric so core median sits cleanly at `target_mid` (0.62)
    while preserving hand-drawn cel shadow folds & highlights, and strip key-hue chroma
    (plus 2px edge despill right outside the mask boundary so zero cyan/key fringes leak!).
    """
    arr = rgba_u8.astype(np.float32)
    rgb01 = arr[..., :3] / 255.0
    alpha = arr[..., 3]
    lum = 0.299 * rgb01[..., 0] + 0.587 * rgb01[..., 1] + 0.114 * rgb01[..., 2]

    core = (mask_f >= 0.78) & (alpha >= 180.0)
    if not np.any(core):
        core = (mask_f >= 0.40) & (alpha >= 120.0)

    if np.any(core):
        l_core = lum[core]
        ref_mid = float(np.percentile(l_core, 60))
        p10 = float(np.percentile(l_core, 10))
        p90 = float(np.percentile(l_core, 90))
        spread = max(0.06, p90 - p10)
    else:
        ref_mid, p10, p90, spread = target_mid, 0.40, 0.75, 0.35

    if not neutralize:
        return rgba_u8.copy(), {
            "neutralized": False,
            "refMid": round(ref_mid, 4),
            "p10": round(p10, 4),
            "p90": round(p90, 4),
        }

    # Preserve cel fold contrast while mapping ref_mid -> target_mid (0.62)
    gain = float(np.clip(0.24 / spread, 0.85, 1.55))
    # When ref_mid is already near target_mid (e.g. cyan key ~0.58..0.64), keep gain close to 1.0
    if abs(ref_mid - target_mid) < 0.08:
        gain = min(gain, 1.12)
    l_cal = np.clip(target_mid + (lum - ref_mid) * gain, 0.24, 0.92)

    m = np.clip(mask_f, 0.0, 1.0)[..., None]
    gray = np.repeat(l_cal[..., None], 3, axis=-1)
    out_rgb01 = rgb01 * (1.0 - m) + gray * m

    # 2px boundary despill to kill JPEG 4:2:0 key-hue chroma bleed onto adjacent ink/white/skin
    if despill_hue_range is not None and np.any(mask_f > 0.30):
        lo_h, hi_h = despill_hue_range
        edge_ring = ndimage.binary_dilation(mask_f > 0.30, iterations=2) & (mask_f < 0.88) & (alpha > 8.0)
        if np.any(edge_ring):
            h_e, s_e, _, c_e = rgb_to_hsv_np(out_rgb01)
            hw = hue_band_weight(h_e, lo_h, hi_h, soft=14.0)
            cast_strength = np.where(edge_ring, hw * smoothstep(0.05, 0.22, s_e) * smoothstep(0.02, 0.12, c_e), 0.0)
            # Desaturate only the residual key-hue cast toward pixel's own luminance
            lum_e = 0.299 * out_rgb01[..., 0] + 0.587 * out_rgb01[..., 1] + 0.114 * out_rgb01[..., 2]
            gray_e = np.repeat(lum_e[..., None], 3, axis=-1)
            w = np.clip(cast_strength * 0.92, 0.0, 1.0)[..., None]
            out_rgb01 = out_rgb01 * (1.0 - w) + gray_e * w

    out_u8 = rgba_u8.copy()
    vis = alpha > 0.0
    out_u8[vis, :3] = np.clip(np.round(out_rgb01[vis] * 255.0), 0, 255).astype(np.uint8)
    out_u8[~vis, :3] = 0
    return out_u8, {
        "neutralized": True,
        "refMid": round(ref_mid, 4),
        "p10": round(p10, 4),
        "p90": round(p90, 4),
        "gain": round(gain, 3),
    }


def extract_cyan_mask(
    rgba_u8: np.ndarray,
    hue_lo: float = 166.0,
    hue_hi: float = 210.0,
    hue_soft: float = 12.0,
    sat_lo: float = 0.22,
    sat_hi: float = 0.40,
    chroma_lo: float = 0.11,
    chroma_hi: float = 0.22,
    lum_lo: float = 0.20,
    lum_hi: float = 0.31,
    min_area: int = 28,
) -> np.ndarray:
    """
    High-precision cyan-key garment mask extraction (float32 0..1):
      - Isolates vivid turquoise-cyan fabric pixels around #00C8E0
      - Excludes #2d2226 dark ink outlines via smooth Rec.709 luminance ramp (L709 > 0.20)
        and absolute chroma threshold (prevents dark shadow noise false positives)
      - Drops tiny isolated stray specks via 8-connected component area filter
    """
    rgb01 = rgba_u8[..., :3].astype(np.float32) / 255.0
    alpha = rgba_u8[..., 3].astype(np.float32)

    h, s, _, c = rgb_to_hsv_np(rgb01)
    l709 = 0.2126 * rgb01[..., 0] + 0.7152 * rgb01[..., 1] + 0.0722 * rgb01[..., 2]

    w_hue = hue_band_weight(h, hue_lo, hue_hi, soft=hue_soft)
    w_sat = smoothstep(sat_lo, sat_hi, s)
    w_chr = smoothstep(chroma_lo, chroma_hi, c)
    w_ink = smoothstep(lum_lo, lum_hi, l709)
    w_alp = smoothstep(10.0, 40.0, alpha)

    m = (w_hue * w_sat * w_chr * w_ink * w_alp).astype(np.float32)

    # Morphological speck removal on core mask while preserving 2px AA rim of valid regions
    core = m > 0.35
    if min_area > 1 and np.any(core):
        struct8 = np.ones((3, 3), dtype=int)
        lbl, ncomp = ndimage.label(core, structure=struct8)
        if ncomp > 0:
            counts = np.bincount(lbl.ravel())
            keep = counts >= min_area
            keep[0] = False
            kept_core = keep[lbl]
            keep_zone = ndimage.binary_dilation(kept_core, iterations=2)
            m = np.where(keep_zone, m, 0.0).astype(np.float32)

    return m


def segment_grid_cells_paired(
    rgba_img: Image.Image,
    mask_u8: np.ndarray,
    cols: int,
    rows: int,
    min_comp_ratio: float = 0.0005,
    max_detach_px: int = 96,
) -> Tuple[List[List[Optional[Tuple[Image.Image, Image.Image]]]], Dict[str, Any]]:
    """
    Segment a transparent sprite/avatar sheet AND its pixel-aligned grayscale mask
    into a `rows x cols` grid using valley-refined cuts and whole-component grouping.
    Guarantees 100% identical crop coordinates for base RGBA and mask.
    """
    arr = np.asarray(rgba_img, dtype=np.uint8)
    h, w, _ = arr.shape
    alpha = arr[..., 3]
    fg = alpha > 14

    x_cuts = find_split_cuts(fg, cols, axis=1)
    y_cuts = find_split_cuts(fg, rows, axis=0)

    struct8 = np.ones((3, 3), dtype=int)
    labeled, ncomp = ndimage.label(fg, structure=struct8)
    slices = ndimage.find_objects(labeled)

    avg_cell_area = (w / max(1, cols)) * (h / max(1, rows))
    min_px = max(12, int(round(avg_cell_area * min_comp_ratio)))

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
        cy_local, cx_local = ndimage.center_of_mass(sub)
        cy = ys.start + float(cy_local)
        cx = xs.start + float(cx_local)

        c_idx = min(cols - 1, max(0, int(np.searchsorted(x_cuts, cx, side="right") - 1)))
        r_idx = min(rows - 1, max(0, int(np.searchsorted(y_cuts, cy, side="right") - 1)))
        cell_comps[r_idx][c_idx].append(cid)

    grid: List[List[Optional[Tuple[Image.Image, Image.Image]]]] = [[None for _ in range(cols)] for _ in range(rows)]
    occupied = 0

    for r in range(rows):
        for c in range(cols):
            cids = cell_comps[r][c]
            if not cids:
                rx0, rx1 = x_cuts[c], x_cuts[c + 1]
                ry0, ry1 = y_cuts[r], y_cuts[r + 1]
                sub_a = alpha[ry0:ry1, rx0:rx1]
                if int(np.sum(sub_a > 20)) < min_px:
                    continue
                ys_nz, xs_nz = np.where(sub_a > 12)
                y0, y1 = ry0 + int(ys_nz.min()), ry0 + int(ys_nz.max()) + 1
                x0, x1 = rx0 + int(xs_nz.min()), rx0 + int(xs_nz.max()) + 1
                crop_rgba = arr[y0:y1, x0:x1].copy()
                crop_mask = mask_u8[y0:y1, x0:x1].copy()
                grid[r][c] = (Image.fromarray(crop_rgba, "RGBA"), Image.fromarray(crop_mask, "L"))
                occupied += 1
                continue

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
                dx = max(0, x0 - mx1, mx0 - x1)
                dy = max(0, y0 - my1, my0 - y1)
                dist = math.hypot(dx, dy)
                if int(comp_areas[cid]) >= main_area * 0.05 or dist <= max_detach_px:
                    kept.append(cid)

            uy0 = min(slices[k - 1][0].start for k in kept)
            uy1 = max(slices[k - 1][0].stop for k in kept)
            ux0 = min(slices[k - 1][1].start for k in kept)
            ux1 = max(slices[k - 1][1].stop for k in kept)

            sub_lbl = labeled[uy0:uy1, ux0:ux1]
            keep_mask = np.isin(sub_lbl, kept)
            keep_mask_aa = ndimage.binary_dilation(keep_mask, iterations=1)

            crop_rgba = arr[uy0:uy1, ux0:ux1].copy()
            crop_rgba[~keep_mask_aa, :] = 0
            crop_mask = mask_u8[uy0:uy1, ux0:ux1].copy()
            crop_mask[~keep_mask_aa] = 0

            nz_y, nz_x = np.where(crop_rgba[..., 3] > 8)
            if len(nz_y) == 0:
                continue
            y0, y1 = int(nz_y.min()), int(nz_y.max()) + 1
            x0, x1 = int(nz_x.min()), int(nz_x.max()) + 1
            crop_rgba = crop_rgba[y0:y1, x0:x1]
            crop_mask = crop_mask[y0:y1, x0:x1]
            grid[r][c] = (Image.fromarray(crop_rgba, "RGBA"), Image.fromarray(crop_mask, "L"))
            occupied += 1

    meta = {
        "xCuts": x_cuts,
        "yCuts": y_cuts,
        "occupiedCells": occupied,
        "totalCells": rows * cols,
    }
    return grid, meta


def save_mask_webp(mask_u8: np.ndarray, out_path: Path, lossless: bool = True, quality: int = 96) -> None:
    """Save grayscale mask as crisp RGB-grayscale WebP (lossless by default: tiny + zero ringing)."""
    rgb_mask = np.repeat(mask_u8[..., None], 3, axis=-1)
    im = Image.fromarray(rgb_mask, "RGB")
    save_webp_or_png(im, out_path, quality=quality, lossless=lossless)


def render_12color_qa_strip(
    orig_cell_rgba: Optional[Image.Image],
    base_rgba: Image.Image,
    mask_u8: np.ndarray,
    label: str,
    tile_size: int = 160,
) -> Image.Image:
    """
    Build a labeled visual QA contact strip showing:
      [Raw] [Mask] [Neutral] + all 12 PIXEL_AVATAR_COLORS cel-ramp recolored on soft pastel badge!
    """
    base_fit = base_rgba.resize((tile_size, tile_size), Image.Resampling.LANCZOS)
    mask_fit = np.asarray(Image.fromarray(mask_u8, "L").resize((tile_size, tile_size), Image.Resampling.LANCZOS), dtype=np.uint8)
    base_arr = np.asarray(base_fit, dtype=np.uint8)

    tiles: List[Tuple[str, Image.Image]] = []
    if orig_cell_rgba is not None:
        raw_fit = orig_cell_rgba.copy()
        raw_fit.thumbnail((tile_size, tile_size), Image.Resampling.LANCZOS)
        raw_bg = make_checkerboard(tile_size, tile_size, sq=8)
        raw_bg.alpha_composite(raw_fit, ((tile_size - raw_fit.width) // 2, tile_size - raw_fit.height))
        tiles.append(("raw", raw_bg))

    mask_rgb = Image.fromarray(np.repeat(mask_fit[..., None], 3, axis=-1), "RGB").convert("RGBA")
    tiles.append(("mask", mask_rgb))

    neut_bg = make_checkerboard(tile_size, tile_size, sq=8)
    neut_bg.alpha_composite(base_fit)
    tiles.append(("neutral", neut_bg))

    for cid, hex_col in PIXEL_AVATAR_COLORS:
        rec = recolor_rgba_with_mask_np(base_arr, mask_fit, hex_col)
        # Soft light-theme pastel backdrop matching PixelAvatar.vue (shadeHex 0.87)
        r, g, b = parse_hex_color(hex_col)
        bg_r = int(round(r * 0.13 + 255 * 0.87))
        bg_g = int(round(g * 0.13 + 255 * 0.87))
        bg_b = int(round(b * 0.13 + 255 * 0.87))
        card = Image.new("RGBA", (tile_size, tile_size), (bg_r, bg_g, bg_b, 255))
        card.alpha_composite(Image.fromarray(rec, "RGBA"))
        tiles.append((f"{cid} {hex_col}", card))

    cols = 5
    rows = math.ceil(len(tiles) / cols)
    pad = 8
    lbl_h = 22
    cw = tile_size + pad * 2
    ch = tile_size + pad * 2 + lbl_h
    sheet = Image.new("RGBA", (cols * cw, rows * ch + 28), (242, 243, 248, 255))
    draw = ImageDraw.Draw(sheet)
    draw.text((10, 6), f"QA 12-Color Cel-Ramp Strip: {label}", fill=(30, 30, 42, 255))

    for idx, (tname, tim) in enumerate(tiles):
        rr, cc = divmod(idx, cols)
        ox = cc * cw + pad
        oy = 28 + rr * ch + pad
        sheet.alpha_composite(tim, (ox, oy))
        draw.rectangle([ox - 1, oy - 1, ox + tile_size, oy + tile_size], outline=(180, 184, 198, 255), width=1)
        draw.text((ox + 2, oy + tile_size + 4), tname, fill=(32, 32, 44, 255))
    return sheet


# ---------------------------------------------------------------------------
# Subcommand 6: avatar (4x3 cyan-key manga avatar -> portrait + anim + masks)
# ---------------------------------------------------------------------------

def cmd_avatar(args: argparse.Namespace) -> int:
    in_path = Path(args.input)
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    role = args.role.strip()

    raw = Image.open(in_path)
    clean_rgba, bg_info = remove_background(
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

    clean_arr = np.asarray(clean_rgba, dtype=np.uint8)
    raw_h, raw_w = clean_arr.shape[:2]
    area_scale = (raw_h * raw_w) / float(1344 * 756)
    min_mask_area = max(10, int(round(args.min_mask_area * area_scale)))

    # 1. Extract high-precision cyan-key garment mask at full raw resolution
    mask_f = extract_cyan_mask(
        clean_arr,
        hue_lo=args.hue_lo,
        hue_hi=args.hue_hi,
        hue_soft=args.hue_soft,
        sat_lo=args.sat_lo,
        sat_hi=args.sat_hi,
        lum_lo=args.lum_lo,
        lum_hi=args.lum_hi,
        min_area=min_mask_area,
    )
    mask_full_u8 = np.clip(np.round(mask_f * 255.0), 0, 255).astype(np.uint8)

    # 2. Neutralize masked fabric pixels + calibrate luminance around L_mid = 0.62 + 2px cyan despill
    neut_arr, cal_info = calibrate_and_neutralize_masked_fabric(
        clean_arr,
        mask_f,
        target_mid=args.target_l_mid,
        despill_hue_range=(args.hue_lo - 16.0, args.hue_hi + 16.0),
        neutralize=True,
    )
    neut_img = Image.fromarray(neut_arr, "RGBA")

    # 3. Segment all cells keeping exact pixel alignment between base & mask
    cols, rows = args.cols, args.rows
    cell_size = args.cell_size
    portrait_size = args.portrait_size
    pad_x = args.pad_x
    pad_top = args.pad_top
    pad_bottom = args.pad_bottom

    grid, seg_meta = segment_grid_cells_paired(
        neut_img,
        mask_full_u8,
        cols=cols,
        rows=rows,
        max_detach_px=args.max_detach_px,
    )
    # Also grab raw un-neutralized cell [0,0] for optional QA strip comparison
    raw_grid_00 = None
    if args.qa_strip:
        raw_grid, _ = segment_grid_cells_paired(clean_rgba, mask_full_u8, cols=cols, rows=rows, max_detach_px=args.max_detach_px)
        if raw_grid[0][0] is not None:
            raw_grid_00 = raw_grid[0][0][0]

    dims: List[Tuple[int, int]] = []
    for r in range(rows):
        for c in range(cols):
            if grid[r][c] is not None:
                im_c = grid[r][c][0]
                dims.append((im_c.width, im_c.height))
    if not dims:
        print(f"ERROR: No avatar cells detected in {in_path}", file=sys.stderr)
        return 2

    max_w = max(d[0] for d in dims)
    max_h = max(d[1] for d in dims)
    med_h = float(np.median([d[1] for d in dims]))

    usable_w = max(8, cell_size - 2 * pad_x)
    usable_h = max(8, cell_size - pad_top - pad_bottom)
    target_scale = min(
        (usable_h * args.fill_ratio) / max(1.0, med_h),
        usable_h / max(1.0, float(max_h)),
        usable_w / max(1.0, float(max_w)),
    )

    anim_sheet = Image.new("RGBA", (cols * cell_size, rows * cell_size), (0, 0, 0, 0))
    anim_mask_sheet = np.zeros((rows * cell_size, cols * cell_size), dtype=np.uint8)

    def place_bust_cell(
        base_cell: Image.Image,
        mask_cell: Image.Image,
        tw: int,
        th: int,
        scale: float,
        px_pad: int,
        pb_pad: int,
    ) -> Tuple[Image.Image, np.ndarray]:
        nw = max(1, int(round(base_cell.width * scale)))
        nh = max(1, int(round(base_cell.height * scale)))
        r_base = base_cell.resize((nw, nh), Image.Resampling.LANCZOS)
        r_mask = mask_cell.resize((nw, nh), Image.Resampling.LANCZOS)

        # Center horizontally on the upper head mass (top 52%) so waving hands/props don't jerk the face!
        ra = np.asarray(r_base, dtype=np.float32)[..., 3]
        head_end = max(1, int(round(nh * 0.52)))
        head_a = ra[:head_end, :]
        if float(np.sum(head_a)) > 1.0:
            xs = np.arange(nw, dtype=np.float32)[None, :]
            cx_head = float(np.sum(head_a * xs) / np.sum(head_a))
        else:
            cx_head = nw * 0.5
        cx_anchor = 0.68 * cx_head + 0.32 * (nw * 0.5)
        paste_x = int(round((tw * 0.5) - cx_anchor))
        paste_x = max(px_pad, min(tw - nw - px_pad, paste_x))

        # Lock bust baseline flush to bottom of cell (zero floating torso cutoff!)
        paste_y = int(round((th - pb_pad) - nh))
        paste_y = max(1, min(th - nh, paste_y))

        out_rgba = Image.new("RGBA", (tw, th), (0, 0, 0, 0))
        out_rgba.alpha_composite(r_base, (paste_x, paste_y))

        out_m = np.zeros((th, tw), dtype=np.uint8)
        rm_arr = np.asarray(r_mask, dtype=np.uint8)
        # Zero mask on transparent pixels after Lanczos resampling
        rb_a = np.asarray(r_base, dtype=np.uint8)[..., 3]
        rm_clean = np.where(rb_a >= 12, rm_arr, 0).astype(np.uint8)
        out_m[paste_y : paste_y + nh, paste_x : paste_x + nw] = rm_clean
        return out_rgba, out_m

    for r in range(rows):
        for c in range(cols):
            pair = grid[r][c]
            if pair is None:
                continue
            c_rgba, c_mask = place_bust_cell(
                pair[0], pair[1], cell_size, cell_size, target_scale, pad_x, pad_bottom
            )
            anim_sheet.alpha_composite(c_rgba, (c * cell_size, r * cell_size))
            anim_mask_sheet[r * cell_size : (r + 1) * cell_size, c * cell_size : (c + 1) * cell_size] = c_mask

    # 4. Extract crisp high-res 256x256 portrait directly from full-res cell [0, 0]
    pair00 = grid[0][0]
    if pair00 is None:
        print(f"ERROR: Cell [0,0] empty in {in_path}", file=sys.stderr)
        return 2
    p00_base, p00_mask = pair00
    p_pad_x = max(4, int(round(portrait_size * 0.03)))
    p_pad_top = max(6, int(round(portrait_size * 0.045)))
    p_scale = min(
        (portrait_size - 2 * p_pad_x) / max(1.0, float(p00_base.width)),
        (portrait_size - p_pad_top - pad_bottom) / max(1.0, float(p00_base.height)),
    )
    portrait_img, portrait_mask_u8 = place_bust_cell(
        p00_base, p00_mask, portrait_size, portrait_size, p_scale, p_pad_x, pad_bottom
    )

    # Save all 4 WebP deliverables
    p_path = out_dir / f"{role}_portrait.webp"
    pm_path = out_dir / f"{role}_portrait_mask.webp"
    a_path = out_dir / f"{role}_anim.webp"
    am_path = out_dir / f"{role}_anim_mask.webp"

    save_webp_or_png(portrait_img, p_path, quality=args.quality, lossless=args.lossless)
    save_mask_webp(portrait_mask_u8, pm_path, lossless=True)
    save_webp_or_png(anim_sheet, a_path, quality=args.quality, lossless=args.lossless)
    save_mask_webp(anim_mask_sheet, am_path, lossless=True)

    # Compute mask & ink sanity metrics
    p_arr = np.asarray(portrait_img, dtype=np.uint8)
    p_opaque = p_arr[..., 3] >= 180
    p_masked = p_opaque & (portrait_mask_u8 >= 128)
    p_l709 = (0.2126 * p_arr[..., 0] + 0.7152 * p_arr[..., 1] + 0.0722 * p_arr[..., 2]) / 255.0
    p_ink = p_opaque & (p_l709 < 0.16)
    p_ink_masked = p_ink & (portrait_mask_u8 >= 160)

    if args.qa_strip:
        qa_path = Path(args.qa_strip)
        qa_path.parent.mkdir(parents=True, exist_ok=True)
        strip = render_12color_qa_strip(raw_grid_00, portrait_img, portrait_mask_u8, label=role, tile_size=160)
        strip.save(qa_path, format="PNG")

    if args.preview:
        prev_path = Path(args.preview)
        prev_path.parent.mkdir(parents=True, exist_ok=True)
        board = make_checkerboard(anim_sheet.width, anim_sheet.height, sq=10)
        board.alpha_composite(anim_sheet)
        draw = ImageDraw.Draw(board)
        for c in range(cols + 1):
            x = min(anim_sheet.width - 1, c * cell_size)
            draw.line([(x, 0), (x, anim_sheet.height)], fill=(0, 180, 255, 190), width=1)
        for r in range(rows + 1):
            y = min(anim_sheet.height - 1, r * cell_size)
            draw.line([(0, y), (anim_sheet.width, y)], fill=(0, 180, 255, 190), width=1)
        board.save(prev_path, format="PNG")

    print(json.dumps({
        "ok": True,
        "role": role,
        "occupied": seg_meta["occupiedCells"],
        "portrait": str(p_path),
        "portraitMask": str(pm_path),
        "anim": str(a_path),
        "animMask": str(am_path),
        "maskCoveragePct": round(100.0 * float(np.sum(p_masked)) / max(1, int(np.sum(p_opaque))), 2),
        "darkInkLeakPct": round(100.0 * float(np.sum(p_ink_masked)) / max(1, int(np.sum(p_ink))), 2),
        "calibration": cal_info,
        "bg": bg_info,
        "sizesKB": {
            "portrait": round(p_path.stat().st_size / 1024.0, 1),
            "portraitMask": round(pm_path.stat().st_size / 1024.0, 1),
            "anim": round(a_path.stat().st_size / 1024.0, 1),
            "animMask": round(am_path.stat().st_size / 1024.0, 1),
        },
        "qaStrip": args.qa_strip or None,
    }, ensure_ascii=False))
    return 0


# ---------------------------------------------------------------------------
# Subcommand 7: avatar-manifest (compile web/public/avatars/manga/manifest.json)
# ---------------------------------------------------------------------------

def cmd_avatar_manifest(args: argparse.Namespace) -> int:
    root = Path(args.root)
    out_path = Path(args.output) if args.output else (root / "manifest.json")
    url_prefix = args.url_prefix.rstrip("/")

    roles_map: Dict[str, Any] = {}
    asset_hash = hashlib.sha256()
    role_ids: List[str] = []
    if root.exists():
        found = set()
        for f in sorted(root.iterdir()):
            if f.name.endswith("_portrait.webp"):
                found.add(f.name[: -len("_portrait.webp")])
        # Emit canonical roles in canonical order first, then any extras sorted
        for r in CANONICAL_AVATAR_ROLES:
            if r in found:
                role_ids.append(r)
        for r in sorted(found):
            if r not in role_ids:
                role_ids.append(r)

    for role in role_ids:
        p = root / f"{role}_portrait.webp"
        pm = root / f"{role}_portrait_mask.webp"
        a = root / f"{role}_anim.webp"
        am = root / f"{role}_anim_mask.webp"
        if p.exists() and pm.exists() and a.exists() and am.exists():
            # Version each release as a unit so cached illustrations never use mismatched masks.
            for asset in (p, pm, a, am):
                asset_hash.update(asset.name.encode("utf-8") + b"\0")
                asset_hash.update(asset.read_bytes())
            roles_map[role] = {
                "portrait": f"{url_prefix}/{p.name}",
                "portraitMask": f"{url_prefix}/{pm.name}",
                "anim": f"{url_prefix}/{a.name}",
                "animMask": f"{url_prefix}/{am.name}",
            }

    manifest = {
        "version": 1,
        "assetVersion": asset_hash.hexdigest()[:8],
        "portraitSize": args.portrait_size,
        "animCols": args.anim_cols,
        "animRows": args.anim_rows,
        "cellSize": args.cell_size,
        "roles": roles_map,
    }
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    missing = [r for r in CANONICAL_AVATAR_ROLES if r not in roles_map]
    print(json.dumps({
        "ok": True,
        "output": str(out_path),
        "rolesCount": len(roles_map),
        "missingCanonical": missing,
    }, ensure_ascii=False))
    return 0


# ---------------------------------------------------------------------------
# Subcommand 8: office-masks (12 existing 2.5D employee character garment masks)
# ---------------------------------------------------------------------------

# Per-character garment extraction profiles tuned directly to the 12 illustrated 2.5D sheets.
# Each profile specifies one or more HSV+L+vertical-zone rules (in normalized cell Y [0..1])
# so skin, hair, eyes, dark espresso ink, shoes, and unrelated garments stay 100% excluded.
OFFICE_25D_GARMENT_PROFILES: Dict[str, Dict[str, Any]] = {
    "coder_m": {
        # Navy blue hoodie (torso + sleeves; excludes gray pants & dark hair)
        "neutralize": True,
        "despillHue": (195.0, 245.0),
        "rules": [
            {"h": (195.0, 242.0), "hSoft": 12.0, "s": (0.20, 0.34), "c": (0.07, 0.14), "l": (0.18, 0.25), "lMax": 0.72, "y": (0.48, 0.80)},
        ],
    },
    "designer_f": {
        # Terracotta studio apron (torso+hem; strictly below chestnut hair y>0.52 and above boots y<0.85)
        "neutralize": True,
        "despillHue": (350.0, 32.0),
        "rules": [
            {"h": (356.0, 28.0), "hSoft": 10.0, "s": (0.34, 0.48), "c": (0.16, 0.28), "l": (0.28, 0.38), "lMax": 0.72, "y": (0.52, 0.85)},
        ],
    },
    "scientist_f": {
        # Mint-teal turtleneck inside white lab coat (torso center)
        "neutralize": True,
        "despillHue": (145.0, 205.0),
        "rules": [
            {"h": (150.0, 200.0), "hSoft": 12.0, "s": (0.15, 0.26), "c": (0.08, 0.16), "l": (0.30, 0.40), "lMax": 0.86, "y": (0.48, 0.78)},
        ],
    },
    "strategist_m": {
        # Camel trench coat + burgundy tie (below chin y>0.50, above boots y<0.85; hands are higher V>0.82 peach)
        "neutralize": True,
        "despillHue": (12.0, 48.0),
        "rules": [
            # Camel trench coat fabric (solid warm tan; exclude bright peach hands via lMax=0.76 + lower hue bound 20 deg)
            {"h": (20.0, 48.0), "hSoft": 8.0, "s": (0.18, 0.30), "c": (0.10, 0.18), "l": (0.28, 0.38), "lMax": 0.76, "y": (0.50, 0.85)},
            # Burgundy necktie
            {"h": (338.0, 12.0), "hSoft": 10.0, "s": (0.28, 0.42), "c": (0.10, 0.18), "l": (0.20, 0.28), "lMax": 0.56, "y": (0.50, 0.70)},
        ],
    },
    "musician_f": {
        # Mustard-amber cropped varsity jacket torso (excludes cream sleeves, charcoal skirt, purple hair)
        "neutralize": True,
        "despillHue": (16.0, 52.0),
        "rules": [
            {"h": (18.0, 48.0), "hSoft": 10.0, "s": (0.34, 0.48), "c": (0.18, 0.30), "l": (0.36, 0.46), "lMax": 0.82, "y": (0.51, 0.74), "excludeSkin": True},
        ],
    },
    "mentor_f": {
        # Sage green knit vest (completely distinct from brown hair & tan skirt)
        "neutralize": True,
        "despillHue": (58.0, 145.0),
        "rules": [
            {"h": (62.0, 138.0), "hSoft": 12.0, "s": (0.16, 0.28), "c": (0.08, 0.16), "l": (0.26, 0.36), "lMax": 0.80, "y": (0.48, 0.78)},
        ],
    },
    "maker_m": {
        # Indigo denim overalls (torso + legs; excludes terracotta shirt & brown hair/boots)
        "neutralize": True,
        "despillHue": (190.0, 245.0),
        "rules": [
            {"h": (192.0, 240.0), "hSoft": 12.0, "s": (0.22, 0.36), "c": (0.09, 0.18), "l": (0.19, 0.28), "lMax": 0.72, "y": (0.48, 0.90)},
        ],
    },
    "runner_m": {
        # Crimson red sport jacket shoulders/sleeves/hem (excludes reddish-brown hair y<0.50 & shoes y>0.83)
        "neutralize": True,
        "despillHue": (338.0, 18.0),
        "rules": [
            {"h": (340.0, 14.0), "hSoft": 10.0, "s": (0.40, 0.56), "c": (0.20, 0.32), "l": (0.22, 0.32), "lMax": 0.68, "y": (0.50, 0.80)},
        ],
    },
    "barista_m": {
        # Warm café apron (torso+upper legs; strictly below chin/mustache y>0.52 & above dark shoes y<0.86)
        # Keep original warm brown intact so untinted resident:tavern_keeper retains his signature brown apron!
        "neutralize": False,
        "despillHue": None,
        "minArea": 36,
        "rules": [
            {"h": (10.0, 36.0), "hSoft": 8.0, "s": (0.30, 0.42), "c": (0.13, 0.22), "l": (0.22, 0.30), "lMax": 0.54, "y": (0.52, 0.86), "excludeSkin": True},
        ],
    },
    "barista_f": {
        # Forest green cafe apron + green cafe cap!
        "neutralize": True,
        "despillHue": (60.0, 155.0),
        "rules": [
            {"h": (65.0, 150.0), "hSoft": 14.0, "s": (0.18, 0.30), "c": (0.07, 0.14), "l": (0.20, 0.28), "lMax": 0.72, "y": (0.04, 0.34)},
            {"h": (65.0, 150.0), "hSoft": 14.0, "s": (0.18, 0.30), "c": (0.07, 0.14), "l": (0.20, 0.28), "lMax": 0.72, "y": (0.50, 0.86)},
        ],
    },
    "explorer_f": {
        # Cognac leather aviator jacket (torso+sleeves y=0.50..0.77; excludes blonde hair & brown boots y>0.82!)
        "neutralize": True,
        "despillHue": (4.0, 36.0),
        "rules": [
            {"h": (6.0, 32.0), "hSoft": 10.0, "s": (0.36, 0.50), "c": (0.16, 0.26), "l": (0.22, 0.30), "lMax": 0.64, "y": (0.50, 0.78), "excludeSkin": True},
        ],
    },
    "tech_m": {
        # Vivid cyan techwear hood collar lining, sleeve trim, and sneaker accents
        "neutralize": True,
        "despillHue": (165.0, 215.0),
        "rules": [
            {"h": (168.0, 210.0), "hSoft": 12.0, "s": (0.26, 0.42), "c": (0.10, 0.20), "l": (0.22, 0.32), "lMax": 0.84, "y": (0.46, 0.96)},
        ],
    },
}


def extract_office_garment_mask(
    rgba_u8: np.ndarray,
    profile: Dict[str, Any],
    cols: int,
    rows: int,
    min_area: int = 10,
) -> np.ndarray:
    """Extract per-cell garment mask (float32 0..1) from an existing 2.5D office character sheet."""
    h_img, w_img = rgba_u8.shape[:2]
    cell_h = h_img / float(rows)
    rgb01 = rgba_u8[..., :3].astype(np.float32) / 255.0
    alpha = rgba_u8[..., 3].astype(np.float32)

    h, s, v, c = rgb_to_hsv_np(rgb01)
    l709 = 0.2126 * rgb01[..., 0] + 0.7152 * rgb01[..., 1] + 0.0722 * rgb01[..., 2]
    w_alp = smoothstep(16.0, 50.0, alpha)

    # Normalized local Y inside each sprite grid cell (0=cell top, 1=cell bottom)
    ys = np.arange(h_img, dtype=np.float32)
    y_norm = ((ys % cell_h) / cell_h)[:, None]

    # Soft peach-skin exclusion mask for warm-colored garments (trench coat, mustard jacket, apron, cognac jacket)
    # Anime skin in these sheets sits at H=[12..34], high V (>0.74), moderate-low S (<0.36)
    is_skin = (
        hue_band_weight(h, 10.0, 36.0, soft=8.0)
        * smoothstep(0.71, 0.80, v)
        * (1.0 - smoothstep(0.28, 0.42, s))
    )

    combined = np.zeros((h_img, w_img), dtype=np.float32)
    for rule in profile["rules"]:
        h0, h1 = rule["h"]
        s0, s1 = rule["s"]
        c0, c1 = rule["c"]
        l0, l1 = rule["l"]
        l_max = float(rule.get("lMax", 0.90))
        y0, y1 = rule["y"]

        w_h = hue_band_weight(h, h0, h1, soft=float(rule.get("hSoft", 12.0)))
        w_s = smoothstep(s0, s1, s)
        w_c = smoothstep(c0, c1, c)
        w_l = smoothstep(l0, l1, l709) * (1.0 - smoothstep(l_max, l_max + 0.08, l709))
        w_y = smoothstep(y0 - 0.02, y0 + 0.015, y_norm) * (1.0 - smoothstep(y1 - 0.015, y1 + 0.02, y_norm))
        w_rule = w_h * w_s * w_c * w_l * w_y * w_alp
        if rule.get("excludeSkin"):
            w_rule = w_rule * (1.0 - is_skin)
        combined = np.maximum(combined, w_rule)

    # Clean isolated tiny specks while retaining 1-2px AA boundary of real garment components
    core = combined > 0.35
    if min_area > 1 and np.any(core):
        struct8 = np.ones((3, 3), dtype=int)
        lbl, ncomp = ndimage.label(core, structure=struct8)
        if ncomp > 0:
            counts = np.bincount(lbl.ravel())
            keep = counts >= min_area
            keep[0] = False
            kept = keep[lbl]
            keep_zone = ndimage.binary_dilation(kept, iterations=2)
            combined = np.where(keep_zone, combined, 0.0).astype(np.float32)

    return combined


def cmd_office_masks(args: argparse.Namespace) -> int:
    root = Path(args.root)
    chars_dir = root / "characters"
    backup_dir = Path(args.backup_dir) if args.backup_dir else None
    qa_dir = Path(args.qa_dir) if args.qa_dir else None
    if qa_dir:
        qa_dir.mkdir(parents=True, exist_ok=True)
    if backup_dir:
        backup_dir.mkdir(parents=True, exist_ok=True)

    target_ids = (
        [c.strip() for c in args.chars.split(",") if c.strip()]
        if args.chars
        else list(OFFICE_25D_GARMENT_PROFILES.keys())
    )

    summary: List[Dict[str, Any]] = []
    for cid in target_ids:
        if cid not in OFFICE_25D_GARMENT_PROFILES:
            print(f"WARNING: Unknown character profile {cid}, skipping", file=sys.stderr)
            continue
        profile = OFFICE_25D_GARMENT_PROFILES[cid]
        do_neutralize = bool(profile.get("neutralize", True)) and (not args.no_neutralize)

        char_stats: Dict[str, Any] = {"id": cid, "neutralized": do_neutralize}
        for kind, cols, rows in (("walk", 4, 3), ("actions", 4, 2)):
            sheet_path = chars_dir / f"{cid}_{kind}.webp"
            mask_path = chars_dir / f"{cid}_{kind}_mask.webp"
            if not sheet_path.exists():
                print(f"ERROR: Missing {sheet_path}", file=sys.stderr)
                return 2

            # Always read from pristine backup if present so re-runs are 100% idempotent!
            src_path = sheet_path
            if backup_dir:
                bak_path = backup_dir / f"{cid}_{kind}.webp"
                if bak_path.exists():
                    src_path = bak_path
                else:
                    bak_path.write_bytes(sheet_path.read_bytes())

            orig_im = Image.open(src_path).convert("RGBA")
            orig_arr = np.asarray(orig_im, dtype=np.uint8)

            mask_f = extract_office_garment_mask(orig_arr, profile, cols=cols, rows=rows, min_area=int(profile.get("minArea", 10)))
            mask_u8 = np.clip(np.round(mask_f * 255.0), 0, 255).astype(np.uint8)

            out_arr, cal_info = calibrate_and_neutralize_masked_fabric(
                orig_arr,
                mask_f,
                target_mid=0.62,
                despill_hue_range=profile.get("despillHue"),
                neutralize=do_neutralize,
            )

            save_mask_webp(mask_u8, mask_path, lossless=True)
            if do_neutralize:
                save_webp_or_png(Image.fromarray(out_arr, "RGBA"), sheet_path, quality=args.quality, lossless=False)
            elif src_path != sheet_path:
                # Restore pristine original if --no-neutralize or profile['neutralize']=False
                sheet_path.write_bytes(src_path.read_bytes())

            opaque = orig_arr[..., 3] >= 128
            masked = opaque & (mask_u8 >= 96)
            cov_pct = round(100.0 * float(np.sum(masked)) / max(1, int(np.sum(opaque))), 2)
            char_stats[kind] = {
                "coveragePct": cov_pct,
                "maskKB": round(mask_path.stat().st_size / 1024.0, 1),
                "cal": cal_info,
            }

            if qa_dir and kind == "walk":
                cell_orig = orig_im.crop((0, 0, orig_im.width // cols, orig_im.height // rows))
                cell_base = Image.fromarray(out_arr[: orig_im.height // rows, : orig_im.width // cols], "RGBA")
                cell_mask = mask_u8[: orig_im.height // rows, : orig_im.width // cols]
                # Pad 160x192 cell into square 192x192 for clean QA strip
                def to_sq(im_in: Image.Image) -> Image.Image:
                    sq = Image.new("RGBA", (192, 192), (0, 0, 0, 0))
                    sq.alpha_composite(im_in, ((192 - im_in.width) // 2, 192 - im_in.height))
                    return sq
                sq_mask = np.zeros((192, 192), dtype=np.uint8)
                ox = (192 - cell_mask.shape[1]) // 2
                oy = 192 - cell_mask.shape[0]
                sq_mask[oy : oy + cell_mask.shape[0], ox : ox + cell_mask.shape[1]] = cell_mask
                strip = render_12color_qa_strip(to_sq(cell_orig), to_sq(cell_base), sq_mask, label=f"2.5D {cid}", tile_size=144)
                strip.save(qa_dir / f"qa_office_{cid}.png", format="PNG")

        summary.append(char_stats)

    # Recompile office-25d/manifest.json automatically with walkMask/actionsMask
    if not args.skip_manifest:
        m_args = argparse.Namespace(root=str(root), output=str(root / "manifest.json"), url_prefix="/office-25d")
        cmd_manifest(m_args)

    print(json.dumps({"ok": True, "count": len(summary), "characters": summary}, indent=2, ensure_ascii=False))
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

    # avatar
    pa = sub.add_parser("avatar", help="Process 4x3 cyan-key manga avatar sheet -> portrait + anim + masks")
    pa.add_argument("input", help="Input raw 4x3 manga avatar sheet (.jpg/.png)")
    pa.add_argument("out_dir", help="Output directory (e.g. web/public/avatars/manga)")
    pa.add_argument("--role", required=True, help="Canonical role ID (e.g. coder, doctor, artist)")
    pa.add_argument("--cols", type=int, default=4, help="Grid columns (default: 4)")
    pa.add_argument("--rows", type=int, default=3, help="Grid rows (default: 3)")
    pa.add_argument("--cell-size", type=int, default=192, help="Output anim cell size (default: 192 -> 768x576)")
    pa.add_argument("--portrait-size", type=int, default=256, help="Output portrait size (default: 256)")
    pa.add_argument("--pad-x", type=int, default=4, help="Horizontal cell padding (px)")
    pa.add_argument("--pad-top", type=int, default=8, help="Top cell padding (px)")
    pa.add_argument("--pad-bottom", type=int, default=0, help="Bottom bust baseline padding (px)")
    pa.add_argument("--fill-ratio", type=float, default=0.95, help="Target median height fill ratio")
    pa.add_argument("--max-detach-px", type=int, default=96, help="Keep detached sparkles/props within N px")
    pa.add_argument("--hue-lo", type=float, default=166.0, help="Cyan key lower hue bound (deg)")
    pa.add_argument("--hue-hi", type=float, default=210.0, help="Cyan key upper hue bound (deg)")
    pa.add_argument("--hue-soft", type=float, default=12.0, help="Hue edge feather width (deg)")
    pa.add_argument("--sat-lo", type=float, default=0.22, help="Lower saturation ramp bound")
    pa.add_argument("--sat-hi", type=float, default=0.40, help="Upper saturation ramp bound")
    pa.add_argument("--lum-lo", type=float, default=0.20, help="Dark ink exclusion lower luminance (Rec.709)")
    pa.add_argument("--lum-hi", type=float, default=0.31, help="Dark ink exclusion upper luminance (Rec.709)")
    pa.add_argument("--target-l-mid", type=float, default=0.62, help="Calibrated neutralized midtone luminance")
    pa.add_argument("--min-mask-area", type=int, default=28, help="Min cyan component area at 1344x756")
    pa.add_argument("--qa-strip", default=None, help="Optional 12-color cel-ramp QA preview PNG path")
    pa.add_argument("--preview", default=None, help="Optional checkerboard 4x3 anim QA preview PNG path")
    add_chroma_args(pa)
    pa.set_defaults(func=cmd_avatar)

    # avatar-manifest
    pam = sub.add_parser("avatar-manifest", help="Compile web/public/avatars/manga/manifest.json")
    pam.add_argument("root", help="Avatar output directory (e.g. web/public/avatars/manga)")
    pam.add_argument("--output", default=None, help="Output manifest.json path")
    pam.add_argument("--url-prefix", default="/avatars/manga", help="Public URL prefix")
    pam.add_argument("--portrait-size", type=int, default=256)
    pam.add_argument("--anim-cols", type=int, default=4)
    pam.add_argument("--anim-rows", type=int, default=3)
    pam.add_argument("--cell-size", type=int, default=192)
    pam.set_defaults(func=cmd_avatar_manifest)

    # office-masks
    po = sub.add_parser("office-masks", help="Extract & neutralize 12 employee 2.5D office garment masks + update manifest")
    po.add_argument("root", nargs="?", default="web/public/office-25d", help="Office 2.5D root dir")
    po.add_argument("--chars", default="", help="Optional comma-separated character IDs subset")
    po.add_argument("--backup-dir", default=None, help="Pristine original WebP backup directory for idempotent reruns")
    po.add_argument("--qa-dir", default=None, help="Optional directory to emit 12-color QA strips per character")
    po.add_argument("--quality", type=int, default=92, help="WebP quality for neutralized base sheets")
    po.add_argument("--no-neutralize", action="store_true", help="Keep base sheets untouched, emit masks only")
    po.add_argument("--skip-manifest", action="store_true", help="Skip recompiling office-25d/manifest.json")
    po.set_defaults(func=cmd_office_masks)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    raise SystemExit(main())
