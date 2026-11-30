"""Download the LidarBC 1 m DEM sheets (1:2,500 and 1:20,000; OGL-BC) that touch an area's land
into LIDAR_RAW (default ~/.cache/sunshine-coast/lidarbc, outside the synced project), skipping
finished ones; the sheet index is cached in data/raw/<area>/lidarbc/.

    mamba run -n geo_env python tools/fetch_lidar.py coast
"""

import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import rasterio
import requests
from rasterio.features import rasterize
from shapely.geometry import shape

from fetch_pilot import HEADERS, MARGIN_DEG
from pilot_area import area_from_args

INDEX = "https://services6.arcgis.com/ubm4tcTYICKBpist/arcgis/rest/services/LiDAR_BC_S3_Public/FeatureServer"
LAYERS = {"2500": 5, "20000": 6}
RAW = Path(os.environ.get("LIDAR_RAW", Path.home() / ".cache" / "sunshine-coast" / "lidarbc"))


def index(area, scale):
    """The area's DEM sheets at one scale as GeoJSON features in UTM 10N (cached)."""
    cache = area.raw / "lidarbc" / f"index_{scale}.geojson"
    if not cache.exists():
        west, south, east, north = area.bounds
        params = {"where": "1=1", "geometryType": "esriGeometryEnvelope", "inSR": 4326,
                  "geometry": f"{west - MARGIN_DEG},{south - MARGIN_DEG},{east + MARGIN_DEG},{north + MARGIN_DEG}",
                  "spatialRel": "esriSpatialRelIntersects", "outSR": 26910, "f": "geojson",
                  "outFields": "filename,maptile,year,spacing,oper_name,s3Url"}
        r = requests.get(f"{INDEX}/{LAYERS[scale]}/query", params=params, headers=HEADERS, timeout=120)
        r.raise_for_status()
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(r.text)
    return json.loads(cache.read_text())["features"]


def on_land(area, features):
    """The sheets that touch the area's land (data/work/<area>/land_mask.tif)."""
    with rasterio.open(area.work / "land_mask.tif") as src:
        land, transform = src.read(1).astype(bool), src.transform
    keep = []
    for f in features:
        px = rasterize([(shape(f["geometry"]), 1)], out_shape=land.shape, transform=transform,
                       fill=0, dtype="uint8", all_touched=True).astype(bool)
        if (px & land).any():
            keep.append(f)
    return keep


def download(url):
    out = RAW / url.rsplit("/", 1)[1]
    size = int(requests.head(url, headers=HEADERS, timeout=60).headers.get("Content-Length", -1))
    if out.exists() and out.stat().st_size == size:
        return out, 0
    part = out.with_suffix(".part")
    with requests.get(url, headers=HEADERS, stream=True, timeout=300) as r:
        r.raise_for_status()
        with open(part, "wb") as f:
            for chunk in r.iter_content(1 << 20):
                f.write(chunk)
    if part.stat().st_size != size:
        raise RuntimeError(f"{out.name}: got {part.stat().st_size} bytes, expected {size}")
    part.rename(out)
    return out, size


def main():
    area = area_from_args("Download the LidarBC DEM sheets for an area's land")
    RAW.mkdir(parents=True, exist_ok=True)
    sheets = []
    for scale in LAYERS:
        found = on_land(area, index(area, scale))
        print(f"1:{scale}: {len(found)} sheets on land")
        sheets += found
    urls = sorted({f["properties"]["s3Url"] for f in sheets})
    got = 0
    with ThreadPoolExecutor(4) as pool:
        for i, (path, size) in enumerate(pool.map(download, urls), 1):
            got += size
            if size:
                print(f"  {i}/{len(urls)} {path.name} ({size / 1e6:.0f} MB)")
    total = sum((RAW / u.rsplit("/", 1)[1]).stat().st_size for u in urls)
    print(f"{len(urls)} sheets in {RAW} ({total / 1e9:.1f} GB, {got / 1e9:.1f} GB downloaded now)")


if __name__ == "__main__":
    main()
