#!/usr/bin/env python3
"""Render a night-themed SVG preview of the Winnipeg slice from the Overpass dump.

Draws parks, water, buildings, footpaths and drivable roads so the district can be
eyeballed before any real mapping work.
"""
import json
import math
import os

HERE = os.path.dirname(os.path.abspath(__file__))
RAW = os.path.join(HERE, "data", "slice_overpass_raw.json")
SUMMARY = os.path.join(HERE, "data", "slice_summary.json")
OUT = os.path.join(HERE, "slice_preview.svg")

DRIVABLE_WIDTH = {
    "motorway": 3.2, "trunk": 3.2, "primary": 3.0, "secondary": 2.4,
    "tertiary": 2.0, "residential": 1.4, "unclassified": 1.4,
    "living_street": 1.2, "service": 0.8, "motorway_link": 1.6,
    "trunk_link": 1.6, "primary_link": 1.6, "secondary_link": 1.4,
    "tertiary_link": 1.2, "busway": 1.4,
}
FOOT = {"footway", "path", "pedestrian", "cycleway", "corridor", "steps"}


def main():
    with open(SUMMARY) as fh:
        bbox = json.load(fh)["bbox"]
    with open(RAW) as fh:
        data = json.load(fh)

    s, w, n, e = bbox["south"], bbox["west"], bbox["north"], bbox["east"]
    nodes = {el["id"]: (el["lat"], el["lon"]) for el in data["elements"] if el["type"] == "node"}
    ways = [el for el in data["elements"] if el["type"] == "way"]

    width_px = 1400.0
    world_w = (e - w) * math.cos(math.radians((s + n) / 2.0))
    world_h = (n - s)
    height_px = width_px * (world_h / world_w)

    def xy(lat, lon):
        return ((lon - w) / (e - w) * width_px, (n - lat) / (n - s) * height_px)

    def ring(coords, fill):
        pts = " ".join("{:.1f},{:.1f}".format(*xy(la, lo)) for la, lo in coords)
        return '<polygon points="{}" fill="{}"/>'.format(pts, fill)

    def line(coords, stroke, sw):
        pts = " ".join("{:.1f},{:.1f}".format(*xy(la, lo)) for la, lo in coords)
        return ('<polyline points="{}" fill="none" stroke="{}" stroke-width="{}" '
                'stroke-linecap="round" stroke-linejoin="round"/>').format(pts, stroke, sw)

    parks, water, buildings, footways, roads, waterlines = [], [], [], [], [], []

    for way in ways:
        tags = way.get("tags", {})
        coords = [nodes[nid] for nid in way.get("nodes", []) if nid in nodes]
        if len(coords) < 2:
            continue
        if tags.get("leisure") in ("park", "garden", "pitch", "playground", "nature_reserve"):
            parks.append(ring(coords, "#1d3b2a"))
        if tags.get("natural") == "water":
            water.append(ring(coords, "#16324f"))
        if tags.get("waterway") in ("river", "canal", "stream"):
            waterlines.append(line(coords, "#16324f", 6))
        if "building" in tags:
            buildings.append(ring(coords, "#39404f"))
        if "highway" in tags:
            hw = tags["highway"]
            if hw in DRIVABLE_WIDTH:
                roads.append(line(coords, "#e6c15e", DRIVABLE_WIDTH[hw]))
            elif hw in FOOT:
                footways.append(line(coords, "#2b3140", 0.8))

    parts = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="{:.0f}" height="{:.0f}" '
        'viewBox="0 0 {:.0f} {:.0f}">'.format(width_px, height_px, width_px, height_px),
        '<rect width="100%" height="100%" fill="#0e1320"/>',
    ]
    parts += parks + water + waterlines + buildings + footways + roads
    parts.append("</svg>")

    with open(OUT, "w") as fh:
        fh.write("\n".join(parts))
    print("wrote", OUT, "(%.0f x %.0f px)" % (width_px, height_px))


if __name__ == "__main__":
    main()
