"""Cut an area's land into lidar tiles of 961 x 961 samples at 1, 2, 4 and 8 m (960 m to 7.68 km,
aligned to the 30 m patches) from LidarBC, NRCan HRDEM 1 m and the 30 m grid, best first, with land
and sea from the OSM coastline, into pilot/data/<area>/lidar/L<l>/<ix>_<iz>.u16z and index.json.

    mamba run -n geo_env python tools/tile_lidar.py coast [--blocks N | --block bx,bz] [--workers 3]
"""

import argparse
import json
import os
import time
from concurrent.futures import ProcessPoolExecutor

import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.features import rasterize
from rasterio.transform import from_origin
from rasterio.warp import reproject
from scipy import ndimage
from shapely.geometry import box, shape

from export_pilot import write_u16z
from fetch_lidar import RAW
from merge_dem import LAKE_BED_M, coastline_land, to_utm_geom
from pilot_area import AREAS, UTM

os.environ.setdefault("GDAL_DISABLE_READDIR_ON_OPEN", "EMPTY_DIR")
NRCAN_1M = "https://canelevation-dem.s3.ca-central-1.amazonaws.com/hrdem-mosaic-1m/{}-mosaic-1m-dtm.tif"
NRCAN_TILES = ["1_3", "1_4", "2_3", "2_4"]
CELLS = 960  # a 30 m patch
LEVELS = 4  # 1, 2, 4, 8 m
BLOCK = CELLS << (LEVELS - 1)  # one 8 m tile
MARGIN = 16  # for smoothing coarser levels
BLEND_M = 300  # fill bends to lidar within this
BLEND_PAD = 480  # read margin; neighbours bend alike


def load_context(area_name):
    area = AREAS[area_name]
    out = area.out
    meta = json.loads((out / "pilot_height.json").read_text())
    h30 = np.fromfile(out / "pilot_height.bin", dtype="<f4").reshape(meta["height"], meta["width"])
    sheets = []
    for scale, rank in (("2500", 0), ("20000", 1)):
        for f in json.loads((area.raw / "lidarbc" / f"index_{scale}.geojson").read_text())["features"]:
            p = f["properties"]
            path = RAW / p["s3Url"].rsplit("/", 1)[1]
            if path.exists():
                sheets.append({"path": str(path), "geom": shape(f["geometry"]), "rank": (rank, -p["year"])})
    sheets.sort(key=lambda s: s["rank"])
    lakes = []
    for f in json.loads((area.vectors / "lakes.geojson").read_text())["features"]:
        lakes.append((to_utm_geom(shape(f["geometry"])), f["properties"]["surface_m"]))
    return area, meta, h30, sheets, lakes


def warp_into(path, dst, transform):
    """Reproject band 1 of a local file or an https URL into dst (NaN where no data); False if the
    URL won't open. S3 reads sometimes come back short, so URLs get 4 tries, each with different
    /vsicurl options and so a fresh download cache."""
    tries = 4 if path.startswith("https://") else 1
    for k in range(tries):
        name = f"/vsicurl?max_retry={3 + k}&retry_delay=2&empty_dir=yes&url={path}" if tries > 1 else path
        try:
            src = rasterio.open(name)
        except rasterio.errors.RasterioIOError:
            if k + 1 == tries:
                return False
            time.sleep(5 * (k + 1))
            continue
        try:
            with src:
                reproject(rasterio.band(src, 1), dst, src_nodata=src.nodata, dst_transform=transform, dst_crs=UTM,
                          dst_nodata=np.nan, resampling=Resampling.bilinear)
            return True
        except (rasterio.errors.WarpOperationError, rasterio.errors.RasterioIOError):
            if k + 1 == tries:
                raise
            print(f"  retry {k + 1} reading {path}", flush=True)
            dst[:] = np.nan
            time.sleep(5 * (k + 1))
    return False


def base_30m(meta, h30, xs, zs):
    """The 30 m grid, bilinear, at world x (columns) and z (rows)."""
    fc = np.clip((xs - meta["minX"]) / meta["spacing"], 0, meta["width"] - 1.001)
    fr = np.clip((zs - meta["minZ"]) / meta["spacing"], 0, meta["height"] - 1.001)
    c0, r0 = fc.astype(int), fr.astype(int)
    tc, tr = fc - c0, fr - r0
    c0, r0, tc, tr = c0[None, :], r0[:, None], tc[None, :], tr[:, None]
    return ((h30[r0, c0] * (1 - tc) + h30[r0, c0 + 1] * tc) * (1 - tr)
            + (h30[r0 + 1, c0] * (1 - tc) + h30[r0 + 1, c0 + 1] * tc) * tr).astype("f4")


def bend_fill(h, base, land):
    """Offset for land without lidar so the 30 m fill meets the lidar: the lidar - 30 m difference at
    the nearest lidar edge, smoothed along the edge, fading to 0 over BLEND_M. Worked on 8 m cells
    (aligned between blocks as long as the read origin is), then bilinear back to 1 m."""
    k, n = 8, h.shape[0]
    c = -(-n // k)
    have = land & np.isfinite(h)
    fill = land & ~have

    def cells(a):
        p = np.zeros((c * k, c * k), "f4")
        p[:n, :n] = a
        return p.reshape(c, k, c, k).sum(axis=(1, 3), dtype="f8")

    cnt = cells(have)
    dsum = cells(np.where(have, h - base, 0))
    # Lidar cells next to the fill; their mean difference, smoothed along the edge (~16 m).
    near_fill = ndimage.distance_transform_edt(cells(fill) == 0) <= 2
    band = (cnt > 0) & near_fill
    if not band.any():
        return np.zeros((n, n), "f4")
    w = ndimage.gaussian_filter(np.where(band, cnt, 0), 2, truncate=3)
    edge = ndimage.gaussian_filter(np.where(band, dsum, 0), 2, truncate=3) / np.maximum(w, 1e-9)
    dist, (ir, ic) = ndimage.distance_transform_edt(~band, return_indices=True)
    dist *= k
    t = np.clip((dist - 2 * k) / (BLEND_M - 2 * k), 0, 1)
    off = edge[ir, ic] * (1 - t * t * (3 - 2 * t))
    # Nearest-edge lookup leaves creases where the nearest edge changes; soften them away from the edge.
    soft = ndimage.gaussian_filter(off, 4, truncate=3)
    off += (soft - off) * np.clip(dist / 64, 0, 1)

    def up(a, axis):
        f = np.clip((np.arange(n) - (k - 1) / 2) / k, 0, c - 1.001)
        i0 = f.astype(int)
        tt = (f - i0)[:, None] if axis == 0 else (f - i0)[None, :]
        lo, hi = np.take(a, i0, axis), np.take(a, i0 + 1, axis)
        return (lo * (1 - tt) + hi * tt).astype("f4")

    return np.where(fill, up(up(off, 0), 1), 0).astype("f4")


def block_1m(ctx, x0, z0, n, pad=BLEND_PAD):
    """n x n heights at 1 m from world (x0, z0) (row 0 = north), the land and lidar masks and
    counts; None if no land. Reads pad more on each side for the fill's bend (pad a multiple of 8)."""
    area, meta, h30, sheets, lakes = ctx
    x0, z0, n, inner = x0 - pad, z0 - pad, n + 2 * pad, n
    e0, n0 = meta["origin"]["E0"], meta["origin"]["N0"]
    transform = from_origin(e0 + x0 - 0.5, n0 - z0 + 0.5, 1.0, 1.0)
    footprint = box(e0 + x0 - 1, n0 - z0 - n, e0 + x0 + n, n0 - z0 + 1)
    land_faces, _ = coastline_land(area, footprint)
    land = rasterize(((f, 1) for f in land_faces), out_shape=(n, n), transform=transform, fill=0, dtype="uint8").astype(bool)
    if not land.any():
        return None, None, None, None
    h = np.full((n, n), np.nan, dtype="f4")
    for s in sheets:
        if not s["geom"].intersects(footprint) or not np.isnan(h[land]).any():
            continue
        tmp = np.full((n, n), np.nan, dtype="f4")
        warp_into(s["path"], tmp, transform)
        fill = np.isnan(h) & np.isfinite(tmp)
        h[fill] = tmp[fill]
    holes = land & np.isnan(h)
    if holes.any():
        for t in NRCAN_TILES:
            tmp = np.full((n, n), np.nan, dtype="f4")
            if not warp_into(NRCAN_1M.format(t), tmp, transform):
                continue
            fill = np.isnan(h) & np.isfinite(tmp)
            h[fill] = tmp[fill]
            if not np.isnan(h[land]).any():
                break
    xs = x0 + np.arange(n, dtype="f8")
    zs = z0 + np.arange(n, dtype="f8")
    base = base_30m(meta, h30, xs, zs)
    fill = base + bend_fill(h, base, land) if pad else base
    out = np.where(land, np.maximum(np.where(np.isnan(h), fill, h), 0.3), np.minimum(base, -0.5)).astype("f4")
    del fill, base
    cut = np.s_[pad:pad + inner, pad:pad + inner]
    out, land, h, holes = out[cut].copy(), land[cut].copy(), h[cut], holes[cut]
    n = inner
    x0, z0 = x0 + pad, z0 + pad
    transform = from_origin(e0 + x0 - 0.5, n0 - z0 + 0.5, 1.0, 1.0)
    footprint = box(e0 + x0 - 1, n0 - z0 - n, e0 + x0 + n, n0 - z0 + 1)
    for geom, surface in lakes:
        if geom.intersects(footprint):
            px = rasterize([(geom, 1)], out_shape=(n, n), transform=transform, fill=0, dtype="uint8").astype(bool)
            out[px] = np.minimum(out[px], surface - LAKE_BED_M)
    have = land & ~np.isnan(h)
    stats = {"lidar": int(have.sum()), "land": int(land.sum()), "holes": int(holes.sum())}
    return out, land, have, stats


def halve(a):
    """Smooth with 1-2-1 in both directions, then keep every second sample."""
    p = np.pad(a, 1, mode="edge")
    s = (p[:, :-2] + 2 * p[:, 1:-1] + p[:, 2:]) / 4
    s = (s[:-2] + 2 * s[1:-1] + s[2:]) / 4
    return s[::2, ::2].astype("f4")


def do_block(args):
    area_name, bx, bz = args
    done = AREAS[area_name].work / "tile_blocks" / f"{bx}_{bz}.json"
    if done.exists():
        return json.loads(done.read_text())
    res = cut_block(area_name, bx, bz)
    done.write_text(json.dumps(res))
    return res


def cut_block(area_name, bx, bz):
    ctx = load_context(area_name)
    area, meta = ctx[0], ctx[1]
    x0 = meta["minX"] + bx * BLOCK - MARGIN
    z0 = meta["minZ"] + bz * BLOCK - MARGIN
    n = BLOCK + 1 + 2 * MARGIN
    res = block_1m(ctx, x0, z0, n)
    if res[0] is None:
        return []
    h, land, have, stats = res
    root = area.out / "lidar"
    written = []
    level, m = h, MARGIN
    land_l, have_l = land, have
    for lv in range(LEVELS):
        tiles = (BLOCK >> lv) // CELLS
        for tz in range(tiles):
            for tx in range(tiles):
                r, c = m + tz * CELLS, m + tx * CELLS
                tile_land = land_l[r:r + CELLS + 1, c:c + CELLS + 1].sum()
                tile_lidar = have_l[r:r + CELLS + 1, c:c + CELLS + 1].sum()
                # Below L2, a tile without lidar would only be the 30 m grid resampled.
                if not tile_land or (lv < 2 and not tile_lidar):
                    continue
                tile = level[r:r + CELLS + 1, c:c + CELLS + 1]
                ix, iz = bx * tiles + tx, bz * tiles + tz
                (root / f"L{lv}").mkdir(parents=True, exist_ok=True)
                u16 = write_u16z(tile, root / f"L{lv}" / f"{ix}_{iz}.u16z")
                written.append([lv, ix, iz, u16["offset"], u16["scale"], float(tile.min()), float(tile.max()),
                                round(float(tile_lidar / tile_land), 3)])
        if lv + 1 < LEVELS:
            # Keep samples on even offsets from the block corner: the margin must stay even.
            level, m = halve(level), m // 2
            land_l, have_l = land_l[::2, ::2], have_l[::2, ::2]
    return [written, stats]


def main():
    parser = argparse.ArgumentParser(description="Cut an area's land into lidar tiles")
    parser.add_argument("area", nargs="?", default="coast", choices=sorted(AREAS))
    parser.add_argument("--blocks", type=int, default=0, help="only the first N blocks (a test)")
    parser.add_argument("--block", help="only block bx,bz (a test), e.g. 4,3 for Gibsons")
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--resume", action="store_true", help="reuse blocks finished by an interrupted run")
    a = parser.parse_args()
    area = AREAS[a.area]
    done = area.work / "tile_blocks"
    done.mkdir(parents=True, exist_ok=True)
    if not a.resume:
        for f in done.glob("*.json"):
            f.unlink()
    meta = json.loads((area.out / "pilot_height.json").read_text())
    span_x = (meta["width"] - 1) * meta["spacing"]
    span_z = (meta["height"] - 1) * meta["spacing"]
    jobs = [(a.area, bx, bz) for bz in range(int(np.ceil(span_z / BLOCK))) for bx in range(int(np.ceil(span_x / BLOCK)))]
    if a.block:
        bx, bz = (int(v) for v in a.block.split(","))
        jobs = [(a.area, bx, bz)]
    elif a.blocks:
        jobs = jobs[:a.blocks]
    print(f"{len(jobs)} blocks of {BLOCK / 1000:.2f} km, {a.workers} workers")
    t0, tiles, totals = time.time(), [], {"lidar": 0, "land": 0, "holes": 0}
    with ProcessPoolExecutor(a.workers) as pool:
        for i, res in enumerate(pool.map(do_block, jobs), 1):
            if res:
                tiles += res[0]
                for k in totals:
                    totals[k] += res[1][k]
            print(f"  block {i}/{len(jobs)}: {len(tiles)} tiles so far, {time.time() - t0:.0f} s", flush=True)
    index = {"cells": CELLS, "levels": [{"spacing": 1 << lv, "tile": CELLS << lv} for lv in range(LEVELS)],
             "minX": meta["minX"], "minZ": meta["minZ"],
             "tiles": sorted(tiles), "fields": "level, ix, iz, offset, scale, min, max, lidar share of the tile's land",
             "sources": "LidarBC 1 m DEM (OGL-BC); NRCan HRDEM 1 m mosaic; 30 m grid where neither"}
    (area.out / "lidar" / "index.json").write_text(json.dumps(index))
    size = sum(f.stat().st_size for f in (area.out / "lidar").rglob("*.u16z"))
    print(f"{len(tiles)} tiles, {size / 1e6:.0f} MB; land with lidar {totals['lidar'] / max(totals['land'], 1):.2%} "
          f"(NRCan filled holes on {totals['holes'] / max(totals['land'], 1):.2%})")


if __name__ == "__main__":
    main()
