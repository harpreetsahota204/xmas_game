#!/usr/bin/env python3
"""Verify the proposed Winnipeg game slice against real OpenStreetMap data.

SUPERSEDED: the supported way to fetch OpenStreetMap for a map is now the
Node command ``npm run new-city`` (game/scripts/city/, the Overpass client
in overpass.mjs, which sends this script's exact query). This file is kept
for reference only; see TECH.md, "Map pipeline".

Queries the Overpass API for buildings, roads, parks and water inside a bounding
box covering downtown / Exchange District / The Forks, then reports counts,
road length, park/water area, and a rough low-poly asset size estimate.
"""
import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request

# south, west, north, east -- downtown / Exchange District / The Forks
BBOX = (49.8830, -97.1480, 49.9050, -97.1180)

ENDPOINTS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]

DRIVABLE = {
    "motorway", "trunk", "primary", "secondary", "tertiary", "unclassified",
    "residential", "living_street", "service", "motorway_link", "trunk_link",
    "primary_link", "secondary_link", "tertiary_link",
}


def haversine(lat1, lon1, lat2, lon2):
    """Great-circle distance in metres between two lat/lon points."""
    radius = 6371000.0
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlam = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2) ** 2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlam / 2) ** 2
    return 2 * radius * math.asin(math.sqrt(a))


def build_query(bbox):
    """Overpass QL: fetch buildings, highways, leisure, water + their node geometry."""
    south, west, north, east = bbox
    bb = "{},{},{},{}".format(south, west, north, east)
    return (
        "[out:json][timeout:180];\n"
        "(\n"
        '  way["building"]({bb});\n'
        '  way["highway"]({bb});\n'
        '  way["leisure"]({bb});\n'
        '  way["natural"="water"]({bb});\n'
        '  way["waterway"]({bb});\n'
        ");\n"
        "out body;\n"
        ">;\n"
        "out skel qt;\n"
    ).format(bb=bb)


def fetch(query):
    """POST the query to Overpass, trying each endpoint in turn."""
    payload = urllib.parse.urlencode({"data": query}).encode()
    last_err = None
    for url in ENDPOINTS:
        try:
            req = urllib.request.Request(
                url, data=payload,
                headers={"User-Agent": "xmas-game-slice-verify/0.1"},
            )
            with urllib.request.urlopen(req, timeout=200) as resp:
                return json.loads(resp.read().decode())
        except Exception as ex:  # noqa: BLE001 - report whatever the endpoint gave us
            last_err = ex
            print("endpoint failed: {} -> {}".format(url, ex), file=sys.stderr)
            time.sleep(2)
    raise RuntimeError("all Overpass endpoints failed: {}".format(last_err))


def project(lat, lon, lat0, lon0):
    """Local flat projection to metres around a reference point."""
    x = (lon - lon0) * 111320.0 * math.cos(math.radians(lat0))
    y = (lat - lat0) * 110540.0
    return x, y


def polygon_area_m2(coords):
    """Approximate planar area (m^2) of a lat/lon ring via the shoelace formula."""
    if len(coords) < 3:
        return 0.0
    lat0 = sum(c[0] for c in coords) / len(coords)
    lon0 = sum(c[1] for c in coords) / len(coords)
    pts = [project(la, lo, lat0, lon0) for la, lo in coords]
    total = 0.0
    for i in range(len(pts)):
        x1, y1 = pts[i]
        x2, y2 = pts[(i + 1) % len(pts)]
        total += x1 * y2 - x2 * y1
    return abs(total) / 2.0


def main():
    print("Querying Overpass...", file=sys.stderr)
    data = fetch(build_query(BBOX))

    nodes = {}
    ways = []
    for el in data.get("elements", []):
        if el["type"] == "node":
            nodes[el["id"]] = (el["lat"], el["lon"])
        elif el["type"] == "way":
            ways.append(el)
    print("Got {} nodes, {} ways".format(len(nodes), len(ways)), file=sys.stderr)

    buildings = 0
    building_area = 0.0
    road_len_by_class = {}
    road_km = 0.0
    drivable_km = 0.0
    parks = 0
    park_area = 0.0
    water_polys = 0
    water_area = 0.0
    waterways = 0

    for way in ways:
        tags = way.get("tags", {})
        coords = [nodes[n] for n in way.get("nodes", []) if n in nodes]

        if "building" in tags:
            buildings += 1
            building_area += polygon_area_m2(coords)

        if "highway" in tags:
            hw = tags["highway"]
            length = 0.0
            for a, b in zip(coords, coords[1:]):
                length += haversine(a[0], a[1], b[0], b[1])
            road_len_by_class[hw] = road_len_by_class.get(hw, 0.0) + length
            road_km += length / 1000.0
            if hw in DRIVABLE:
                drivable_km += length / 1000.0

        if tags.get("leisure") in ("park", "garden", "pitch", "playground", "nature_reserve"):
            parks += 1
            park_area += polygon_area_m2(coords)

        if tags.get("natural") == "water":
            water_polys += 1
            water_area += polygon_area_m2(coords)
        elif tags.get("waterway") in ("river", "canal", "stream"):
            waterways += 1

    south, west, north, east = BBOX
    height_m = haversine(south, west, north, west)
    width_m = haversine(south, west, south, east)

    summary = {
        "bbox": {"south": south, "west": west, "north": north, "east": east},
        "dimensions_km": {
            "height": round(height_m / 1000, 2),
            "width": round(width_m / 1000, 2),
            "area_km2": round((height_m * width_m) / 1e6, 2),
        },
        "buildings": buildings,
        "building_footprint_m2": round(building_area),
        "roads_total_km": round(road_km, 2),
        "roads_drivable_km": round(drivable_km, 2),
        "roads_by_class_km": {
            k: round(v / 1000, 2)
            for k, v in sorted(road_len_by_class.items(), key=lambda kv: -kv[1])
        },
        "parks": parks,
        "park_area_m2": round(park_area),
        "water_polygons": water_polys,
        "water_area_m2": round(water_area),
        "waterways": waterways,
        "est_lowpoly_mb": {
            "low": round(buildings * 80 / 1e6, 2),
            "high": round(buildings * 160 / 1e6, 2),
        },
    }

    out_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
    os.makedirs(out_dir, exist_ok=True)
    with open(os.path.join(out_dir, "slice_summary.json"), "w") as fh:
        json.dump(summary, fh, indent=2)
    with open(os.path.join(out_dir, "slice_overpass_raw.json"), "w") as fh:
        json.dump(data, fh)

    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
