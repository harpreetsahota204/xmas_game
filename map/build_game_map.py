"""Offline map pipeline for Santa Sleigh Delivery.

SUPERSEDED: the supported map pipeline is now the Node command
``npm run new-city`` (game/scripts/city/, processing in mapPipeline.mjs),
which reproduces this script's Winnipeg output byte for byte and works for
any city. This file is kept for reference only; see TECH.md, "Map pipeline".

Converts the raw OpenStreetMap extract of the downtown-Winnipeg game slice
(``map/data/slice_overpass_raw.json``) into the compact ``map.json`` world
file consumed by the game's TypeScript loader (``game/public/data/map.json``).

Place in the system: this is a build-time tool, run by hand or by a build
script -- never at runtime. It reads the Overpass dump plus the bbox summary
produced by the slice-extract step, projects everything into local metres
around the bbox centre (the convention the Three.js ground plane uses), and
writes one deterministic JSON file. Nothing in the game calls into this
module; it calls out to nothing but the standard library.

Entry point: ``main()`` (run as ``python3 -I map/build_game_map.py`` from the
repo root, or from anywhere -- paths are resolved relative to this file).
The output must be byte-identical across runs, so no randomness and no
time/locale-dependent formatting is allowed anywhere below.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple, TypedDict

# ---------------------------------------------------------------------------
# Paths (resolved from this file so the script works from any cwd)
# ---------------------------------------------------------------------------

REPO_ROOT: Path = Path(__file__).resolve().parent.parent
OVERPASS_PATH: Path = REPO_ROOT / "map" / "data" / "slice_overpass_raw.json"
SUMMARY_PATH: Path = REPO_ROOT / "map" / "data" / "slice_summary.json"
OUTPUT_PATH: Path = REPO_ROOT / "game" / "public" / "data" / "map.json"

# ---------------------------------------------------------------------------
# Output schema records (TypedDicts mirroring the TS loader's expectations)
# ---------------------------------------------------------------------------

Point = List[float]  # [x, z] in local metres, snapped to the 0.1 m grid
PointList = List[Point]

# Functional syntax because "class" is a Python keyword and cannot appear as
# a class-body field name.
# `name` is the OSM street name ("" for unnamed ramps/links); the HUD shows
# it as "the street you're on" and the minimap labels major streets with it.
RoadRecord = TypedDict(
    "RoadRecord", {"class": str, "width": float, "name": str, "points": PointList}
)


class BuildingRecord(TypedDict):
    """One building: extruded footprint with a resolved height.

    Attributes:
        height: metres, clamped to [3, 60] and snapped to 0.1 m.
        type: raw OSM ``building`` tag value (renderer picks materials).
        footprint: open ring of [x, z] points in local metres.
    """

    height: float
    type: str
    footprint: PointList


class AreaRecord(TypedDict):
    """A filled ground polygon (water body or park).

    Attributes:
        points: open ring of [x, z] points in local metres.
    """

    points: PointList


class MetaRecord(TypedDict):
    """Map metadata: projection origin, bbox, spawn point, attribution.

    Attributes:
        originLat, originLon: projection origin in degrees (bbox centre).
        south, west, north, east: extract bbox in degrees.
        spawn: [x, z] spawn point in local metres.
        spawnHeading: spawn facing in radians, aligned with the spawn road
            (0 = north / -z, clockwise positive -- the game's convention).
        attribution: required OSM credit line.
    """

    originLat: float
    originLon: float
    south: float
    west: float
    north: float
    east: float
    spawn: Point
    spawnHeading: float
    attribution: str


class GameMap(TypedDict):
    """The whole map.json document: meta plus the four geometry layers."""

    meta: MetaRecord
    roads: List[RoadRecord]
    buildings: List[BuildingRecord]
    water: List[AreaRecord]
    parks: List[AreaRecord]


# ---------------------------------------------------------------------------
# Tunables and magic numbers (all distances in metres unless noted)
# ---------------------------------------------------------------------------

# Arc-length approximations for the equirectangular projection at this
# latitude: ~110540 m per degree of latitude, ~111320 m per degree of
# longitude before the cos(lat) shrink. Accurate to well under a metre
# across a 2.5 km slice, which is finer than our 0.1 m output rounding.
METERS_PER_DEG_LAT: float = 110540.0
METERS_PER_DEG_LON: float = 111320.0

# Every emitted coordinate is snapped to a 10 cm grid: plenty for a racer,
# keeps the JSON small and the numbers short.
COORD_STEP: float = 0.1

# Lane-count-derived roadway widths (approx. 3.5 m per traffic lane plus
# shoulders on the bigger classes); the renderer inflates polylines by these.
ROAD_WIDTHS: Dict[str, float] = {
    "motorway": 12.0,
    "trunk": 11.0,
    "primary": 10.0,
    "secondary": 8.5,
    "tertiary": 7.5,
    "residential": 6.5,
    "unclassified": 6.0,
    "living_street": 6.0,
}
# Ramp/link roads are narrower than their parent class by one lane-ish.
LINK_WIDTH_PENALTY: float = 1.5

# Simplification: drop an interior vertex when the direction change through
# it is under this angle. 3 degrees for roads (they must stay drivably
# smooth), 5 degrees for area outlines (walls/riverbanks tolerate more).
ROAD_TURN_THRESHOLD_DEG: float = 3.0
AREA_TURN_THRESHOLD_DEG: float = 5.0

# Storey geometry for buildings without an explicit height: ~3.2 m floors
# plus ~1.4 m of parapet/mechanical/roof pitch.
METERS_PER_LEVEL: float = 3.2
LEVEL_ROOF_ALLOWANCE: float = 1.4

# Heuristic heights by building type when neither height nor levels are
# tagged -- Winnipeg housing stock is low-rise, the core is mid-rise.
TYPE_HEIGHTS: Dict[str, float] = {
    "house": 4.5,
    "detached": 4.5,
    "garage": 4.5,
    "shed": 4.5,
    "hut": 4.5,
    "bungalow": 4.5,
    "apartments": 12.0,
    "terrace": 12.0,
    "semidetached_house": 12.0,
    "office": 18.0,
    "commercial": 18.0,
    "retail": 18.0,
    "hotel": 18.0,
    "church": 15.0,
    "cathedral": 15.0,
}
# Fallback for tagged types the brief's table does not cover (roof,
# warehouse, industrial, school, ...): a flat, unremarkable mid-height.
DEFAULT_TYPE_HEIGHT: float = 8.0
# ``building=yes`` covers the big unlabelled downtown blocks: base height
# plus a deterministic per-building variation of -2..+4 m (7 buckets) from a
# stable md5 of the way id, so the skyline varies but reruns are identical.
YES_BASE_HEIGHT: float = 10.0
YES_VARIATION_MIN: int = -2
YES_VARIATION_BUCKETS: int = 7

# Height clamp: the game's collision/render assumptions top out at 60 m
# (anything taller in OSM is a tower the slice barely has), and nothing
# usable is under a garden shed's 3 m.
MIN_HEIGHT: float = 3.0
MAX_HEIGHT: float = 60.0

# Footprints under 4 m^2 are kiosks/switch boxes/smoothing artefacts -- not
# buildings the player can see or deliver to.
MIN_FOOTPRINT_AREA_M2: float = 4.0

# leisure values rendered as parkland.
PARK_LEISURE_VALUES = frozenset(
    {"park", "garden", "pitch", "playground", "nature_reserve"}
)

ATTRIBUTION: str = (
    "Map data (c) OpenStreetMap contributors, available under the ODbL"
)

# Spawn anchor: Old Market Square in the Exchange District (degrees). The
# spawn snaps to the nearest kept road vertex, so this only needs to be close.
SPAWN_ANCHOR_LAT: float = 49.8994
SPAWN_ANCHOR_LON: float = -97.1382

# Matches a leading decimal number, tolerating units and whitespace
# ("15", "19.9 m", "12m").
_HEIGHT_RE = re.compile(r"^\s*([0-9]+(?:\.[0-9]+)?)")

# Raw Overpass way element shape (kept loosely typed: it is external data
# whose tags vary freely, so Any is the honest annotation for the tag dict).
OverpassWay = Dict[str, Any]  # {'type': 'way', 'id': int, 'nodes': [int], 'tags': {...}}
LatLon = Tuple[float, float]


# ---------------------------------------------------------------------------
# Projection
# ---------------------------------------------------------------------------


class LocalProjection:
    """Projects WGS84 lat/lon into local metres around a fixed origin.

    The origin is the bbox centre of the extracted slice. The local frame
    matches the game's Three.js ground plane: +x = east, +z = south (so
    north is -z). Uses an equirectangular approximation scaled by
    cos(lat0), which is exact enough at city-slice scale.

    Attributes:
        lat0: origin latitude in degrees (bbox centre).
        lon0: origin longitude in degrees (bbox centre).
        meters_per_deg_lon: longitude scale after the cos(lat0) shrink.
    """

    def __init__(self, lat0: float, lon0: float) -> None:
        """Stores the origin and precomputes the longitude metre scale.

        Args:
            lat0: origin latitude in degrees.
            lon0: origin longitude in degrees.
        """
        self.lat0: float = lat0
        self.lon0: float = lon0
        # cos(radians(lat0)) shrinks the east-west scale; precompute once.
        self.meters_per_deg_lon: float = (
            METERS_PER_DEG_LON * math.cos(math.radians(lat0))
        )

    def to_local(self, lat: float, lon: float) -> Point:
        """Converts one lat/lon pair to local metres, snapped to 0.1 m.

        Args:
            lat: latitude in degrees.
            lon: longitude in degrees.

        Returns:
            [x, z] in metres relative to the origin (x east, z south).
        """
        x = (lon - self.lon0) * self.meters_per_deg_lon
        z = -(lat - self.lat0) * METERS_PER_DEG_LAT
        return [snap(x), snap(z)]


def snap(value: float) -> float:
    """Rounds a metre coordinate to the 0.1 m output grid.

    Args:
        value: coordinate in metres.

    Returns:
        The value rounded to one decimal place, with -0.0 normalised to 0.0
        so the JSON bytes stay clean and diffable.
    """
    # round() uses banker's rounding, which is fine: it is deterministic,
    # and a 5 cm tie cannot be seen in-game. -0.0 + 0.0 == 0.0 in IEEE 754.
    return round(value, 1) + 0.0


# ---------------------------------------------------------------------------
# Geometry helpers
# ---------------------------------------------------------------------------


def dedupe_consecutive(points: PointList) -> PointList:
    """Drops consecutive duplicate points (identical after 0.1 m snapping).

    Rounding to the output grid can collapse two distinct OSM nodes onto the
    same coordinate; zero-length segments would otherwise poison the turn
    angle calculation and waste loader memory.

    Args:
        points: polyline or ring points.

    Returns:
        Points with consecutive duplicates removed; first point always kept.
    """
    result: PointList = []
    for pt in points:
        if not result or pt != result[-1]:
            result.append(pt)
    return result


def turn_angle_deg(a: Point, b: Point, c: Point) -> Optional[float]:
    """Computes the direction change at vertex ``b`` of the polyline a-b-c.

    Args:
        a: previous point.
        b: vertex where the turn is measured.
        c: next point.

    Returns:
        Absolute turn angle in degrees, or None when a neighbouring segment
        is degenerate (zero length), which the caller treats as "no turn".
    """
    ab = (b[0] - a[0], b[1] - a[1])
    bc = (c[0] - b[0], c[1] - b[1])
    len_ab = math.hypot(ab[0], ab[1])
    len_bc = math.hypot(bc[0], bc[1])
    if len_ab == 0.0 or len_bc == 0.0:
        return None
    # cos of the angle between the incoming and outgoing headings, clamped
    # against floating-point drift just outside [-1, 1].
    cos_angle = (ab[0] * bc[0] + ab[1] * bc[1]) / (len_ab * len_bc)
    cos_angle = max(-1.0, min(1.0, cos_angle))
    return math.degrees(math.acos(cos_angle))


def simplify_polyline(points: PointList, threshold_deg: float) -> PointList:
    """Simplifies a polyline by dropping low-angle interior vertices.

    An interior point survives only when the direction change through it is
    at least ``threshold_deg``; the first and last points are always kept
    (the ends anchor the geometry -- dropping them would move intersections
    and shoreline corners).

    Args:
        points: input polyline (or open ring) in local metres.
        threshold_deg: minimum turn angle in degrees for a vertex to keep.

    Returns:
        The simplified polyline.
    """
    if len(points) <= 2:
        return list(points)
    kept: PointList = [points[0]]
    # Angles are measured against the original neighbours, per the brief's
    # "interior points whose direction change is < threshold" rule -- a
    # single pass, no iterative re-measurement.
    for i in range(1, len(points) - 1):
        angle = turn_angle_deg(points[i - 1], points[i], points[i + 1])
        if angle is None or angle >= threshold_deg:
            kept.append(points[i])
    kept.append(points[-1])
    return kept


def open_ring(points: PointList) -> PointList:
    """Strips the duplicate closing point of a polygon ring.

    The loader closes rings itself, so shipping the repeated last vertex
    would just duplicate coordinates on every water/park/building outline.

    Args:
        points: ring points, possibly with first == last.

    Returns:
        The ring without its closing duplicate.
    """
    if len(points) > 1 and points[0] == points[-1]:
        return points[:-1]
    return points


def shoelace_area(points: PointList) -> float:
    """Computes the absolute area of a polygon via the shoelace formula.

    Args:
        points: ring points (open or closed both work) in local metres.

    Returns:
        Area in square metres.
    """
    n = len(points)
    if n < 3:
        return 0.0
    total = 0.0
    # Sum cross products of consecutive vertices; the closing wraparound
    # (i -> i+1 mod n) makes the formula work for open rings too.
    for i in range(n):
        x1, z1 = points[i][0], points[i][1]
        x2, z2 = points[(i + 1) % n][0], points[(i + 1) % n][1]
        total += x1 * z2 - x2 * z1
    return abs(total) / 2.0


def polyline_length_km(points: PointList) -> float:
    """Sums segment lengths of a polyline.

    Args:
        points: polyline in local metres.

    Returns:
        Length in kilometres.
    """
    total = 0.0
    for i in range(len(points) - 1):
        total += math.hypot(
            points[i + 1][0] - points[i][0],
            points[i + 1][1] - points[i][1],
        )
    return total / 1000.0


# ---------------------------------------------------------------------------
# Input loading
# ---------------------------------------------------------------------------


def load_bbox(summary_path: Path) -> Dict[str, float]:
    """Reads the extract bbox (south/west/north/east) from the summary.

    Args:
        summary_path: path to slice_summary.json.

    Returns:
        Dict with keys 'south', 'west', 'north', 'east' in degrees.
    """
    with open(summary_path, "r", encoding="utf-8") as fh:
        summary = json.load(fh)
    return summary["bbox"]


def load_overpass(raw_path: Path) -> Tuple[Dict[int, LatLon], List[OverpassWay]]:
    """Loads the Overpass dump into a node-id lookup plus a way list.

    Args:
        raw_path: path to slice_overpass_raw.json.

    Returns:
        (nodes, ways): nodes maps node id -> (lat, lon); ways is the list of
        way elements in file order (order is preserved so output stays
        deterministic).
    """
    with open(raw_path, "r", encoding="utf-8") as fh:
        dump = json.load(fh)
    nodes: Dict[int, LatLon] = {}
    ways: List[OverpassWay] = []
    for element in dump["elements"]:
        if element["type"] == "node":
            nodes[element["id"]] = (element["lat"], element["lon"])
        elif element["type"] == "way":
            ways.append(element)
        # Relations are ignored: this slice's water and parks are all
        # single-way polygons (verified against the extract), and the game
        # loader has no multipolygon support.
    return nodes, ways


def way_to_points(
    way: OverpassWay, nodes: Dict[int, LatLon], proj: LocalProjection
) -> Optional[PointList]:
    """Projects a way's node references into local-metre points.

    Args:
        way: Overpass way element.
        nodes: node id -> (lat, lon) lookup.
        proj: the slice's projection.

    Returns:
        Snapped, deduplicated points, or None when the way references a
        node missing from the dump (unresolvable geometry is skipped rather
        than emitted with a hole).
    """
    points: PointList = []
    for ref in way.get("nodes", []):
        latlon = nodes.get(ref)
        if latlon is None:
            return None
        points.append(proj.to_local(latlon[0], latlon[1]))
    return dedupe_consecutive(points)


# ---------------------------------------------------------------------------
# Layer extraction
# ---------------------------------------------------------------------------


def road_width(highway_class: str) -> Optional[float]:
    """Resolves the render width for an OSM highway class.

    Args:
        highway_class: raw value of the ``highway`` tag (may be a ``_link``).

    Returns:
        Width in metres, or None when the class is not drivable game data
        (footways, service roads, cycleways, steps, ... are excluded by the
        brief's class allowlist).
    """
    if highway_class in ROAD_WIDTHS:
        return ROAD_WIDTHS[highway_class]
    if highway_class.endswith("_link"):
        parent = highway_class[: -len("_link")]
        if parent in ROAD_WIDTHS:
            return ROAD_WIDTHS[parent] - LINK_WIDTH_PENALTY
    return None


def street_name(tags: Dict[str, str]) -> str:
    """Returns the display name for a street.

    Winnipeg's bilingual (St. Boniface) streets store a combined
    ``name`` such as "Rue Notre Dame Street"; the clean English form lives
    in ``name:en`` ("Notre Dame Street"), so prefer it when present.

    Args:
        tags: the way's OSM tags.

    Returns:
        The street name, or "" for unnamed ways (e.g. ramps).
    """
    return tags.get("name:en") or tags.get("name", "")


def extract_roads(
    ways: List[OverpassWay],
    nodes: Dict[int, LatLon],
    proj: LocalProjection,
) -> Tuple[List[RoadRecord], float]:
    """Builds the road layer from drivable highway ways.

    Stage: filter by the class allowlist, project, simplify at 3 degrees,
    and total the kept kilometres (reported back to the caller for the build
    log).

    Args:
        ways: all Overpass ways.
        nodes: node lookup.
        proj: the slice's projection.

    Returns:
        (roads, total_km): road records and total kept road length in km.
    """
    roads: List[RoadRecord] = []
    total_km = 0.0
    for way in ways:
        tags = way.get("tags", {})
        highway_class = tags.get("highway")
        if highway_class is None:
            continue
        width = road_width(highway_class)
        if width is None:
            continue  # Not in the allowlist (footway/service/cycleway/...).
        points = way_to_points(way, nodes, proj)
        if points is None or len(points) < 2:
            continue
        points = simplify_polyline(points, ROAD_TURN_THRESHOLD_DEG)
        total_km += polyline_length_km(points)
        roads.append(
            {"class": highway_class, "width": width, "name": street_name(tags), "points": points}
        )
    return roads, total_km


def parse_height_tag(value: str) -> Optional[float]:
    """Parses an OSM ``height`` tag value into metres.

    Args:
        value: raw tag text, e.g. "15", "19.9 m", "12m".

    Returns:
        Height in metres, or None when the value does not start with a
        usable decimal number (caller falls through to the next rule).
    """
    match = _HEIGHT_RE.match(value)
    if match is None:
        return None
    return float(match.group(1))


def parse_levels_tag(value: str) -> Optional[float]:
    """Parses an OSM ``building:levels`` tag value into a level count.

    Args:
        value: raw tag text; OSM allows multi-part values like "2;3" where
        only the first part matters, and junk like "many".

    Returns:
        Number of levels, or None when unparseable.
    """
    # Take the first semicolon-separated part, then reuse the height regex
    # (a level count is just a plain decimal number).
    first_part = value.split(";")[0]
    match = _HEIGHT_RE.match(first_part)
    if match is None:
        return None
    return float(match.group(1))


def stable_height_variation(way_id: int) -> float:
    """Derives a deterministic -2..+4 m height bump from the way id.

    md5 of the id string bucketed into 7 values; identical on every run and
    every machine, unlike any RNG (which the brief forbids outright).

    Args:
        way_id: OSM way id of the building.

    Returns:
        Offset in metres within [-2, +4].
    """
    digest = hashlib.md5(str(way_id).encode("utf-8")).hexdigest()
    bucket = int(digest, 16) % YES_VARIATION_BUCKETS
    return float(YES_VARIATION_MIN + bucket)


def resolve_height(way: OverpassWay) -> float:
    """Resolves one building's height by the brief's precedence chain.

    Order: (1) explicit ``height`` tag, (2) ``building:levels`` x 3.2 + 1.4,
    (3) type heuristics, with ``building=yes`` getting the hashed skyline
    variation. The result is clamped to [3, 60] m and rounded to 0.1 m.

    Args:
        way: the building's Overpass way (tags carry the inputs; the id
            feeds the deterministic variation).

    Returns:
        Height in metres, clamped and snapped.
    """
    tags = way.get("tags", {})
    height: Optional[float] = None

    # Rule 1: surveyed/measured height wins when present and parseable.
    if "height" in tags:
        height = parse_height_tag(tags["height"])

    # Rule 2: storeys x floor height + roof allowance.
    if height is None and "building:levels" in tags:
        levels = parse_levels_tag(tags["building:levels"])
        if levels is not None:
            height = levels * METERS_PER_LEVEL + LEVEL_ROOF_ALLOWANCE

    # Rule 3: type table, with the hashed variation for untyped downtown
    # blocks so the "yes" mass doesn't render as one flat slab.
    if height is None:
        building_type = tags.get("building", "yes")
        if building_type == "yes":
            height = YES_BASE_HEIGHT + stable_height_variation(way["id"])
        else:
            height = TYPE_HEIGHTS.get(building_type, DEFAULT_TYPE_HEIGHT)

    # Clamp to the game's renderable band (also caps survey outliers like
    # the 124 m tower tags present in the dump at 60 m).
    height = max(MIN_HEIGHT, min(MAX_HEIGHT, height))
    return snap(height)


def extract_buildings(
    ways: List[OverpassWay],
    nodes: Dict[int, LatLon],
    proj: LocalProjection,
) -> Tuple[List[BuildingRecord], int]:
    """Builds the building layer from ways carrying a ``building`` tag.

    Stage: resolve height, project the footprint, open the ring, simplify
    at the area threshold, and drop slivers under 4 m^2.

    Args:
        ways: all Overpass ways.
        nodes: node lookup.
        proj: the slice's projection.

    Returns:
        (buildings, dropped_count): building records and how many were
        dropped for being under the minimum footprint area.
    """
    buildings: List[BuildingRecord] = []
    dropped = 0
    for way in ways:
        tags = way.get("tags", {})
        if "building" not in tags:
            continue
        points = way_to_points(way, nodes, proj)
        if points is None:
            continue
        points = open_ring(points)
        # A footprint needs at least a triangle after ring-opening; a
        # non-closed way or degenerate outline cannot be extruded.
        if len(points) < 3:
            dropped += 1
            continue
        # Simplify before the area test: a sub-4 m^2 sliver stays a sliver
        # after 5-degree simplification, so the order is safe and we test
        # exactly what the loader will receive.
        points = simplify_polyline(points, AREA_TURN_THRESHOLD_DEG)
        if shoelace_area(points) < MIN_FOOTPRINT_AREA_M2:
            dropped += 1
            continue
        buildings.append(
            {
                "height": resolve_height(way),
                "type": tags["building"],
                "footprint": points,
            }
        )
    return buildings, dropped


def extract_areas(
    ways: List[OverpassWay],
    nodes: Dict[int, LatLon],
    proj: LocalProjection,
    tag_key: str,
    tag_values: Callable[[str], bool],
) -> List[AreaRecord]:
    """Builds a filled-polygon layer (water or parks) from tagged ways.

    Stage: filter ways whose ``tag_key`` value passes ``tag_values``,
    project, open the ring, simplify at the 5-degree area threshold.

    Args:
        ways: all Overpass ways.
        nodes: node lookup.
        proj: the slice's projection.
        tag_key: tag to filter on ("natural" for water, "leisure" for parks).
        tag_values: predicate over the tag's value.

    Returns:
        Area records with open-ring outlines.
    """
    areas: List[AreaRecord] = []
    for way in ways:
        tags = way.get("tags", {})
        value = tags.get(tag_key)
        if value is None or not tag_values(value):
            continue
        points = way_to_points(way, nodes, proj)
        if points is None:
            continue
        points = open_ring(points)
        if len(points) < 3:
            continue  # Not a usable polygon (line-like tagging noise).
        points = simplify_polyline(points, AREA_TURN_THRESHOLD_DEG)
        areas.append({"points": points})
    return areas


# ---------------------------------------------------------------------------
# Rivers drawn only as a centre line
# ---------------------------------------------------------------------------

# The Red River's riverbank is an OSM multipolygon relation, which the dump
# (ways only) does not carry; only its waterway=river centre line is there.
# Without a polygon the Esplanade Riel and Provencher bridges stand over dry
# land, so the river is rebuilt from its centre line: widened to a typical
# bank width, pulled in wherever buildings or streets come close.
SYNTH_RIVER_NAMES = frozenset({"Red River"})
# Half-width of the open river (m): the Red River is ~120-140 m wide at The Forks.
RIVER_HALF_WIDTH: float = 64.0
# Narrowest half-width (m) and the gap (m) the bank keeps to buildings and streets.
RIVER_MIN_HALF_WIDTH: float = 28.0
RIVER_BANK_MARGIN: float = 8.0
# Centre-line resampling step (m) and the probe step (m) out to each bank.
RIVER_SAMPLE_STEP: float = 15.0
RIVER_PROBE_STEP: float = 2.0
# Smoothing windows (samples): erode, then average, so the bank never pokes into a street.
RIVER_ERODE: int = 2
RIVER_SMOOTH: int = 3
# Only the reach within this distance (m) of the slice is rebuilt.
RIVER_REACH_MARGIN: float = 300.0
# Buildings and streets this close (m) to the centre line are on the water
# (bridge pods, the bridges themselves) and do not narrow it.
RIVER_ON_WATER: float = 15.0
# A river-water polygon whose nearest edge lies within this distance (m) of the
# centre line is a tributary mouth (the Assiniboine at The Forks) and is joined to it.
RIVER_MOUTH_JOIN: float = 160.0
# Path classes that may run on the bank (riverwalks): they never narrow the river.
RIVER_IGNORED_ROADS = frozenset({"footway", "path", "cycleway", "steps", "pedestrian", "track", "bridleway"})


def _resample(points: PointList, step: float) -> PointList:
    """Resamples a polyline at roughly even `step` spacing (keeps both ends)."""
    out: PointList = [points[0]]
    for a, b in zip(points, points[1:]):
        length = math.dist(a, b)
        count = max(1, int(math.ceil(length / step)))
        for k in range(1, count + 1):
            t = k / count
            out.append([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t])
    return out


def _point_in_ring(x: float, z: float, ring: PointList) -> bool:
    """Even-odd point-in-polygon test."""
    inside = False
    j = len(ring) - 1
    for i in range(len(ring)):
        xi, zi = ring[i]
        xj, zj = ring[j]
        if (zi > z) != (zj > z) and x < (xj - xi) * (z - zi) / (zj - zi) + xi:
            inside = not inside
        j = i
    return inside


def _segment_distance(x: float, z: float, a: Point, b: Point) -> float:
    """Distance from (x, z) to segment a-b."""
    dx, dz = b[0] - a[0], b[1] - a[1]
    length2 = dx * dx + dz * dz
    t = 0.0 if length2 == 0 else max(0.0, min(1.0, ((x - a[0]) * dx + (z - a[1]) * dz) / length2))
    return math.hypot(x - a[0] - dx * t, z - a[1] - dz * t)


def _polyline_distance(x: float, z: float, points: PointList) -> float:
    """Distance from (x, z) to a polyline."""
    return min(_segment_distance(x, z, a, b) for a, b in zip(points, points[1:]))


class _ObstacleGrid:
    """Buildings and street segments in 50 m cells, for the bank probes."""

    CELL = 50.0

    def __init__(self) -> None:
        self.cells: Dict[Tuple[int, int], List[Tuple[str, object]]] = {}

    def _insert(self, min_x: float, min_z: float, max_x: float, max_z: float, item: Tuple[str, object]) -> None:
        for cx in range(int(math.floor(min_x / self.CELL)), int(math.floor(max_x / self.CELL)) + 1):
            for cz in range(int(math.floor(min_z / self.CELL)), int(math.floor(max_z / self.CELL)) + 1):
                self.cells.setdefault((cx, cz), []).append(item)

    def add_ring(self, ring: PointList) -> None:
        xs = [p[0] for p in ring]
        zs = [p[1] for p in ring]
        self._insert(min(xs), min(zs), max(xs), max(zs), ("ring", ring))

    def add_segment(self, a: Point, b: Point, half_width: float) -> None:
        pad = half_width
        self._insert(min(a[0], b[0]) - pad, min(a[1], b[1]) - pad, max(a[0], b[0]) + pad, max(a[1], b[1]) + pad, ("seg", (a, b, half_width)))

    def hit(self, x: float, z: float) -> bool:
        for kind, item in self.cells.get((int(math.floor(x / self.CELL)), int(math.floor(z / self.CELL))), []):
            if kind == "ring":
                if _point_in_ring(x, z, item):  # type: ignore[arg-type]
                    return True
            else:
                a, b, half = item  # type: ignore[misc]
                if _segment_distance(x, z, a, b) <= half:
                    return True
        return False


def synthesize_rivers(
    ways: List[OverpassWay],
    nodes: Dict[int, LatLon],
    proj: LocalProjection,
    roads: List[RoadRecord],
    buildings: List[BuildingRecord],
    bbox_local: Tuple[float, float, float, float],
) -> List[AreaRecord]:
    """Rebuilds riverbank polygons for rivers the dump has only as centre lines.

    Stage: join the river's centre-line ways, keep the reach near the slice,
    resample it, probe out to each bank (stopping short of buildings and
    streets that are not on the water), smooth the half-widths, and emit the
    bank ring. Tributary mouths (river-water polygons ending near the centre
    line) get a connector polygon so the confluence is continuous.

    Args:
        ways: all Overpass ways.
        nodes: node lookup.
        proj: the slice's projection.
        roads: extracted roads (street clearance).
        buildings: extracted buildings (building clearance).
        bbox_local: slice bounds in local metres (min_x, min_z, max_x, max_z).

    Returns:
        New water polygons (river body plus any mouth connectors).
    """
    areas: List[AreaRecord] = []
    min_x, min_z, max_x, max_z = bbox_local
    margin = RIVER_REACH_MARGIN
    near = lambda p: min_x - margin <= p[0] <= max_x + margin and min_z - margin <= p[1] <= max_z + margin  # noqa: E731
    river_polys = [
        way_to_points(way, nodes, proj)
        for way in ways
        if way.get("tags", {}).get("natural") == "water" and way.get("tags", {}).get("water") == "river"
    ]
    for way in ways:
        tags = way.get("tags", {})
        if tags.get("waterway") != "river" or tags.get("name") not in SYNTH_RIVER_NAMES:
            continue
        line = way_to_points(way, nodes, proj)
        if line is None:
            continue
        keep = [i for i, p in enumerate(line) if near(p)]
        if len(keep) < 2:
            continue
        centre = _resample(line[keep[0] : keep[-1] + 1], RIVER_SAMPLE_STEP)

        # Obstacles: buildings and streets that are not on the water.
        grid = _ObstacleGrid()
        for building in buildings:
            ring = building["footprint"]
            if min(_polyline_distance(p[0], p[1], centre) for p in ring) > RIVER_ON_WATER:
                grid.add_ring(ring)
        for road in roads:
            if road["class"] in RIVER_IGNORED_ROADS:
                continue
            pts = road["points"]
            # A bridge crosses the centre line: none of its segments near the water count.
            bridge = any(_crosses(a, b, centre) for a, b in zip(pts, pts[1:]))
            for a, b in zip(pts, pts[1:]):
                if bridge and min(_polyline_distance(p[0], p[1], centre) for p in (a, b)) < RIVER_HALF_WIDTH + 2 * RIVER_BANK_MARGIN:
                    continue
                grid.add_segment(a, b, road["width"] / 2)

        # Probe each bank.
        widths: List[List[float]] = [[], []]
        normals: PointList = []
        for i, c in enumerate(centre):
            a = centre[max(0, i - 1)]
            b = centre[min(len(centre) - 1, i + 1)]
            tx, tz = b[0] - a[0], b[1] - a[1]
            length = math.hypot(tx, tz) or 1.0
            nx, nz = -tz / length, tx / length
            normals.append([nx, nz])
            for side_index, side in enumerate((1.0, -1.0)):
                reach = RIVER_HALF_WIDTH + RIVER_BANK_MARGIN
                d = RIVER_ON_WATER
                while d <= RIVER_HALF_WIDTH + RIVER_BANK_MARGIN:
                    if grid.hit(c[0] + nx * side * d, c[1] + nz * side * d):
                        reach = d
                        break
                    d += RIVER_PROBE_STEP
                widths[side_index].append(max(RIVER_MIN_HALF_WIDTH, min(RIVER_HALF_WIDTH, reach - RIVER_BANK_MARGIN)))
        for side_index in (0, 1):
            w = widths[side_index]
            eroded = [min(w[max(0, i - RIVER_ERODE) : i + RIVER_ERODE + 1]) for i in range(len(w))]
            widths[side_index] = [
                sum(eroded[max(0, i - RIVER_SMOOTH) : i + RIVER_SMOOTH + 1]) / len(eroded[max(0, i - RIVER_SMOOTH) : i + RIVER_SMOOTH + 1])
                for i in range(len(eroded))
            ]
        left = [[c[0] + n[0] * w, c[1] + n[1] * w] for c, n, w in zip(centre, normals, widths[0])]
        right = [[c[0] - n[0] * w, c[1] - n[1] * w] for c, n, w in zip(centre, normals, widths[1])]
        ring = [[snap(p[0]), snap(p[1])] for p in left + right[::-1]]
        ring = simplify_polyline(dedupe_consecutive(ring), AREA_TURN_THRESHOLD_DEG)
        areas.append({"points": ring})

        # Tributary mouths: join each nearby river-water polygon's closest edge to the centre line.
        for poly in river_polys:
            if poly is None:
                continue
            poly = open_ring(poly)
            best: Optional[Tuple[float, Point, Point]] = None
            for a, b in zip(poly, poly[1:] + poly[:1]):
                mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
                d = _polyline_distance(mid[0], mid[1], centre)
                if math.dist(a, b) > 20 and (best is None or d < best[0]):
                    best = (d, a, b)
            if best is None or best[0] > RIVER_MOUTH_JOIN:
                continue
            _, a, b = best
            pa, pb = _closest_on(a, centre), _closest_on(b, centre)
            mouth = [[snap(p[0]), snap(p[1])] for p in (a, b, pb, pa)]
            areas.append({"points": mouth})
    return areas


def _crosses(a: Point, b: Point, line: PointList) -> bool:
    """True if segment a-b intersects the polyline."""

    def orient(p: Point, q: Point, r: Point) -> float:
        return (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])

    for c, d in zip(line, line[1:]):
        if orient(a, b, c) * orient(a, b, d) < 0 and orient(c, d, a) * orient(c, d, b) < 0:
            return True
    return False


def _closest_on(p: Point, line: PointList) -> Point:
    """The point of the polyline closest to p."""
    best: Optional[Tuple[float, Point]] = None
    for a, b in zip(line, line[1:]):
        dx, dz = b[0] - a[0], b[1] - a[1]
        length2 = dx * dx + dz * dz
        t = 0.0 if length2 == 0 else max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dz) / length2))
        q = [a[0] + dx * t, a[1] + dz * t]
        d = math.dist(p, q)
        if best is None or d < best[0]:
            best = (d, q)
    assert best is not None
    return best[1]


def choose_spawn(roads: List[RoadRecord], anchor: Point) -> Tuple[Point, float]:
    """Picks the spawn: the road vertex closest to an anchor, facing along its road.

    The anchor is a named landmark (Old Market Square) rather than the bbox
    centre: the bbox centre sits on The Forks' open riverbank, so the opening
    camera saw the city only as a distant skyline. Spawning inside the
    Exchange District puts brick blocks on both sides of the first street.
    Deterministic tie-break: the first such vertex in road order.

    Args:
        roads: the extracted road records.
        anchor: [x, z] target point in local metres.

    Returns:
        ([x, z] spawn in local metres, heading in radians). The heading
        follows the road towards its next vertex (or from its previous one,
        at a polyline end), in the game's convention: 0 = north (-z),
        clockwise positive. Falls back to the anchor facing north if there
        are no roads.
    """
    best: Point = anchor
    best_heading = 0.0
    best_dist_sq = float("inf")
    for road in roads:
        points = road["points"]
        for index, pt in enumerate(points):
            dist_sq = (pt[0] - anchor[0]) ** 2 + (pt[1] - anchor[1]) ** 2
            if dist_sq >= best_dist_sq:
                continue
            best_dist_sq = dist_sq
            best = pt
            # Face along the road: towards the next vertex, or away from the
            # previous one when the vertex ends the polyline.
            if index + 1 < len(points):
                dx = points[index + 1][0] - pt[0]
                dz = points[index + 1][1] - pt[1]
            else:
                dx = pt[0] - points[index - 1][0]
                dz = pt[1] - points[index - 1][1]
            # heading 0 faces -z; rotating clockwise towards +x.
            best_heading = round(math.atan2(dx, -dz), 4)
    return best, best_heading


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------


def main() -> None:
    """Runs the full pipeline: load, project, extract, write, report.

    Reads the Overpass dump and bbox summary, builds the four geometry
    layers, writes map.json, and prints the build statistics the brief's
    acceptance step asks for (counts, road km, drops, file size).
    """
    # Stage 1: inputs. The origin is the bbox centre, so every layer shares
    # one projection and the loader's [0, 0] means "middle of the slice".
    bbox = load_bbox(SUMMARY_PATH)
    nodes, ways = load_overpass(OVERPASS_PATH)
    lat0 = (bbox["south"] + bbox["north"]) / 2.0
    lon0 = (bbox["west"] + bbox["east"]) / 2.0
    proj = LocalProjection(lat0, lon0)

    # Stage 2: extract each layer independently -- they do not interact.
    roads, total_road_km = extract_roads(ways, nodes, proj)
    buildings, buildings_dropped = extract_buildings(ways, nodes, proj)
    # Water: closed ways tagged natural=water (rivers, ponds, the Red/Assiniboine banks).
    water = extract_areas(
        ways, nodes, proj, "natural", lambda v: v == "water"
    )
    # Rivers the dump only has as centre lines (the Red River), appended so
    # earlier water indices are unchanged.
    sw = proj.to_local(bbox["south"], bbox["west"])
    ne = proj.to_local(bbox["north"], bbox["east"])
    water.extend(
        synthesize_rivers(
            ways, nodes, proj, roads, buildings,
            (min(sw[0], ne[0]), min(sw[1], ne[1]), max(sw[0], ne[0]), max(sw[1], ne[1])),
        )
    )
    # Parks: the leisure allowlist from the brief.
    parks = extract_areas(
        ways, nodes, proj, "leisure", lambda v: v in PARK_LEISURE_VALUES
    )

    # Spawn inside the Exchange District at Old Market Square, facing down
    # the nearest street.
    spawn, spawn_heading = choose_spawn(
        roads, proj.to_local(SPAWN_ANCHOR_LAT, SPAWN_ANCHOR_LON)
    )

    # Stage 3: assemble the document. Keys go in loader-read order; dict
    # insertion order is what json.dump emits, keeping runs byte-identical.
    game_map: GameMap = {
        "meta": {
            "originLat": round(lat0, 6),
            "originLon": round(lon0, 6),
            "south": round(bbox["south"], 6),
            "west": round(bbox["west"], 6),
            "north": round(bbox["north"], 6),
            "east": round(bbox["east"], 6),
            "spawn": spawn,
            "spawnHeading": spawn_heading,
            "attribution": ATTRIBUTION,
        },
        "roads": roads,
        "buildings": buildings,
        "water": water,
        "parks": parks,
    }

    # Stage 4: write. Compact separators keep the payload small for the
    # browser; create the directory on first run of a fresh checkout.
    OUTPUT_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(OUTPUT_PATH, "w", encoding="utf-8") as fh:
        json.dump(game_map, fh, separators=(",", ":"))
        fh.write("\n")

    # Stage 5: build report.
    size_mb = OUTPUT_PATH.stat().st_size / (1024.0 * 1024.0)
    print(f"wrote {OUTPUT_PATH}")
    print(f"roads:     {len(roads)} polylines, {total_road_km:.2f} km kept")
    print(f"buildings: {len(buildings)} kept, {buildings_dropped} dropped (< {MIN_FOOTPRINT_AREA_M2} m^2)")
    print(f"water:     {len(water)} polygons")
    print(f"parks:     {len(parks)} polygons")
    print(f"spawn:     {spawn} heading {spawn_heading} rad")
    print(f"size:      {size_mb:.2f} MB")


if __name__ == "__main__":
    main()
