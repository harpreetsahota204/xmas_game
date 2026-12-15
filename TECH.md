# Tech Plan — Santa Sleigh Delivery

*Status: v0.1 · 2026-12-09 · companion to DESIGN.md*

## Stack

- **Rendering:** Three.js (WebGL2), no engine runtime. Post via EffectComposer
  (UnrealBloom + OutputPass, ACES tone mapping).
- **Language / build:** TypeScript + Vite.
- **Hosting:** static files (GitHub Pages / Netlify / Cloudflare Pages). No backend;
  high score in localStorage.
- **Physics:** custom kinematic model, not a physics engine — the sleigh drives on the
  road graph (arcade drift model + jump arc). Nothing here needs rigid-body simulation.

## Map pipeline (OSM → game assets)

One Node command, run at build time (never at runtime), turns any spot on the map into
a city pack (see `docs/CITY_PACKS.md`):

```
cd game
npm run new-city -- --slug halifax --name Halifax --region "Nova Scotia, Canada" --center 44.6476,-63.5728
```

It fetches OpenStreetMap from Overpass, builds `game/public/cities/<slug>/map.json`
(the `GameMap` schema in `src/world/MapData.ts`), writes a starter `city.json` if there
isn't one (`--force` replaces it), and prints a summary with next steps.
`npm run new-city -- --help` lists every option. The code lives in `game/scripts/city/`:

| File | Role |
| --- | --- |
| `new-city.mjs` | The command: files, cache, summary. |
| `cityArgs.mjs` | Argument validation with fix-it messages, size budget, starter `city.json`. |
| `overpass.mjs` | The Overpass query, sent to four public mirrors in turn with a timeout, one retry round and a generic User-Agent. |
| `mapPipeline.mjs` | Pure processing, no I/O (below). |
| `waterGeometry.mjs` | Pure geometry for lakes from relations and the sea from coastlines: stitching, clipping to the map, closing along its edge. |
| `pyCompat.mjs` | Python-identical rounding, `hypot` and JSON output (see "Parity"). |

Plain `node` runs them (JSDoc-typed ES modules with `// @ts-check`). `tsc` type-checks them
against the game's own `GameMap` and `CityPack` types, and `npm run test:unit` covers them.

**What is fetched.** One Overpass request per slice returns:

- every way tagged `building`, `highway`, `leisure`, `natural=water` or `waterway` (the
  original query);
- `natural=coastline` ways, from which the sea is built;
- water multipolygon relations (`natural=water`, `waterway=riverbank` or any `water=*`), the
  usual mapping for big lakes, harbours and wide rivers, with their member ways;
- every node of all of the above.

Relations arrive whole, so a slice that touches a big lake downloads its entire shore. Madison's
1 km² test slice was 2.4 MB, most of it the whole of Lake Monona. The pipeline clips the lake to
the slice, so `map.json` stays small (173 KB).

**Processing** (`mapPipeline.mjs`). Coordinates are projected to local metres around the bbox
centre (+x east, +z south) and snapped to a 0.1 m grid.

1. **Roads:** motorway…living_street plus `_link` ramps, with widths by class (links are
   1.5 m narrower). Footway, service and cycleway ways are not game roads. Each polyline is
   simplified at 3°. `name:en` is used over `name` when both exist.
2. **Buildings:** height from the `height` tag, else `building:levels` × 3.2 + 1.4, else by
   type. `building=yes` gets 10 m plus a −2…+4 m md5-of-id bump. Heights are clamped to
   3–60 m. Outlines are simplified at 5°, and slivers under 4 m² are dropped.
3. **Water and parks:** `natural=water` ways and the park-like `leisure` values.
4. **Lakes and river areas from relations:** each relation's member ways are stitched into
   closed rings. Members may be split into several ways or drawn backwards. Outer rings are
   turned so the water is on their right, and so are inner rings (islands), so the same clip
   as the sea (next) applies. An island that crosses the slice edge is cut out properly, and
   a slice standing on an island in a big lake or river stays dry. A relation whose outline
   won't close is left out with a printed note.
5. **Sea:** OSM has no sea polygons. It maps the shore as `natural=coastline` ways with land
   on the left and water on the right. The ways are joined head to tail and clipped to the
   slice. Each sea region is closed by walking clockwise along the slice edge from where the
   coastline leaves to where it next enters, which handles coastlines that cross the edge
   many times. A closed coastline ring is an island (land inside) or, rarely, a lagoon
   (water inside). If no coastline crosses the edge, the islands inside decide: an island
   means water all around, so the whole slice is sea. No coastline means no sea. If the data
   contradicts itself, the sea is left out with a printed note and the build carries on.
   Examples: a coastline that stops inside the slice, or two shores that put the water on
   opposite sides.
6. **Rivers (`--river "<name>"`):** rebuilds a river that OSM has only as a centre line, either
   because its banks were never mapped or because the dump predates the relation query
   (Winnipeg's does). The river is widened to ~128 m and pulled in around buildings and
   streets. Winnipeg uses it for the Red River. The summary names any river this applies to,
   after counting lakes and sea as water.
7. **Spawn:** the vertex nearest `--spawn` (default: the centre) on a named, non-motorway
   road, facing along that road. If no road qualifies, the nearest vertex on any road.

Output is deterministic: no randomness, clocks or locale. The same dump always gives the
same bytes.

**Islands wholly inside the slice are drawn as water.** A `GameMap` water area is a single
ring with no holes. An island that crosses the slice edge becomes part of the water outline,
but one entirely inside the slice cannot be cut out. That covers an island in a lake (a
relation's inner ring) and one in the sea (a closed coastline ring). The island's streets and buildings still appear, standing on the ice. Drawing
islands as `parks` was considered and rejected. The engine draws water just above parks (and
the minimap paints water over them), so an island park would be hidden anyway. Every park
also attracts park dressing (snowmen, yetis, igloos) that would end up on the ice. The build
prints how many islands of 100 m² or more this affects. Fixing it properly needs inner rings
in the schema and engine support for holes.

**Parity with the Python original.** The pipeline began as `map/build_game_map.py` plus
`map/verify_slice.py`, which are kept for reference but no longer maintained. The Node port
rebuilds the shipped Winnipeg map byte for byte, and a unit test (`mapPipeline.test.ts`)
holds it to that. Winnipeg's dump was fetched with the original ways-only query, so it
has no relations or coastline, and the lake and sea steps add nothing to it. To rebuild Winnipeg from its committed dump:

```
npm run new-city -- --slug winnipeg --name Winnipeg --region "Manitoba, Canada" \
  --bbox 49.883,-97.148,49.905,-97.118 --spawn 49.8994,-97.1382 --river "Red River" \
  --from-raw ../map/data/slice_overpass_raw.json
```

Byte parity needs Python's numerics, which `pyCompat.mjs` reproduces:

- round-half-even `round()`;
- CPython 3.9's `math.hypot`. The map was built with 3.9; Python 3.12 changed `sum()`, so a
  newer Python would no longer match its own old output;
- float text such as `12.0` and `1e-05`;
- `ensure_ascii` escapes.

`Math.cos`, `acos` and `atan2` differ from macOS libm in the last bit for about 2–20% of
inputs, but no Winnipeg value lands close enough to a rounding edge for that to matter.
V8's maths is the same on every OS, so the Node build is also more portable than the Python
one was.

**Raw downloads** are cached in `map/data/<slug>/` (`overpass_raw.json` plus `slice.json`
with the bbox and source). The cache sits outside `public/` so it never ships. Re-running the
same command reuses it, `--refetch` downloads again, and `--from-raw <file>` builds from any
dump offline. These folders are **gitignored**. A dump is several MB: Winnipeg's is 4.2 MB
against a 489 KB `map.json` (Halifax's 1 km² test slice was 1.0 MB against 74 KB). Every
re-fetch would add another copy to a public fork's history forever, while the committed
`map.json` is what the game needs. To pin a dump anyway, `git add -f` it.
Winnipeg's original dump stays tracked in `map/data/` as the parity fixture.

**Size budget.** The yardstick is the Winnipeg slice the game is tuned for:
2.15 × 2.45 km (5.3 km²), 2,604 buildings, 82 km of streets and a 489 KB `map.json`.

| `--size` (square side) | Verdict | Why |
| --- | --- | --- |
| 300 m minimum | refused below | nothing to drive around |
| **2000 m (default)** | ok | 4 km², about ¾ of Winnipeg's slice |
| over 3000 m | warns | 9 km², ~1.7× Winnipeg: loading and memory start to show |
| over 5000 m | refused unless `--force` | 25 km², ~5× Winnipeg: Overpass often times out on dense cities, and the game builds every building at boot |

After the build, the summary also warns if `map.json` or the building count is more than
twice Winnipeg's.

**Known gaps.** The query fetches only ways, so the sea (`natural=coastline`) and lakes or
riverbanks mapped as multipolygon relations don't appear. Halifax's harbour, for example,
renders as land.

## Vertical slice (M1–M2)

- **Area:** Exchange District + The Forks core (~1.5–2 km², ~700–1,000 buildings).
- **M1 — it drives:** accelerate / steer / drift / jump on real streets, chase cam.
- **M2 — it's a game:** 8–10 beacon houses, gift + coal throws, the outcome matrix,
  combo scoring, Spirit meter, clock with time-back, end grade, local high score.

## Look pass (M3)

Style rendering (1930s festive cartoon noir, see DESIGN.md) landed early, during M1:

- `src/render/ToonMaterials.ts` — 3-band cel shading for every material; one-draw-call
  procedural façades (inked windows, storefronts, lit windows, snowy roofs).
- `src/render/CartoonNoirPipeline.ts` — ink edges from a normal+depth prepass, muted
  Technicolor grade, tone mapping, vignette, film grain.

Remaining for M3:

- **Façade variety:** cornices, fire escapes, awnings, arched warehouse windows.
- **Christmas dressing:** strung lights, wreaths, decorated trees, rink on the river.
- **Stepped 12 fps character animation** (reindeer gallop, Santa) on a smooth camera.
- Quality toggle: ink/grain off for low-end GPUs.

## Performance budget

- Initial download ≤ ~10 MB; chunks stream after.
- **60 fps** on a mid-range laptop; fps counter visible in every dev build.
- Per-chunk draw-call and triangle budget; instancing keeps the cost flat as the town grows.

## Build workflow

Agent-assisted, following the researcher / builder / reviewer / QA pattern from
`recreate-city-view` (Sophia Yang's Paris pipeline): build one block all the way, verify
against references, then widen. Frame time measured on every build.

## Milestones

1. **M1** — playable drivable slice on real Winnipeg streets.
2. **M2** — full delivery loop: scoring, Spirit, clock.
3. **M3** — look pass: façades, dressing, grade.
4. **M4** — polish, QA, release build on static hosting.

## Open risks

- Façade repetition vs. variety → archetypes plus window/light variation.
- Height heuristics may misfire on downtown blocks → city open data later.
- Readability at speed under a brighter grade → beacons tuned to pop; playtest early.
