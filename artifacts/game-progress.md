# Game Progress — Build Log

*Living build notes. Read this after an interruption before doing anything else.
Maintained by the lead; workers report changes, the lead consolidates.*

## Current intent

**M1 — "it drives."** A playable drivable slice on real Winnipeg streets: arcade sleigh
(accelerate / steer / drift / jump), chase camera, the Exchange District + Forks world
built from OpenStreetMap data, cozy-stylized-realism night grade. No delivery gameplay
in M1 — that is M2.

Constraints (from DESIGN.md / TECH.md):

- Web-native: static hosting, no backend, ≤ ~10 MB initial load, 60 fps on a mid laptop.
- Cozy stylized realism: PBR structure, bright warm grade, soft shadows, moderate bloom.
- Professional repo: incremental descriptive commits, typed code, clear module ownership.
- Data: OSM slice already extracted and verified in `map/data/` (2,614 buildings,
  ~77 km core street network, 5.26 km²).

## M1 design brief (slice scope)

- **Player promise:** you are Santa, drifting a sleigh through a real snowy Winnipeg
  night, and the driving itself feels joyful.
- **Primary verb:** drive (steer + accelerate). **Secondary verbs:** drift, jump.
- **What repeats every 5–30 s:** corners to carve, straights to build speed, ramps to hit.
- **What changes across 1–5 min:** familiarity with the real street layout; speed
  confidence; drift chains.
- **M1 has no lose/retry** — it is a driving playground; pressure arrives in M2 (clock).
- **Non-goals for this slice:** deliveries, beacons, scoring, HUD menus, audio, mobile.

## Core loop contract (M2, for context — not implemented yet)

> Player drives to beaconed houses and throws gifts or coal; the clock creates pressure;
> correct deliveries score, build combo, and add time; wrong throws stumble and dim
> Christmas Spirit; the run ends at zero with a score and Spirit grade.

## Level plan (M1 slice)

- **Spatial format:** bounded open district (~5.26 km²), player spawns near The Forks.
- **Camera:** chase cam behind the sleigh; sees ~60 m of street; buildings on both sides.
- **Landmarks:** The Forks rink site, Exchange District blocks, the rivers.
- **Escalation:** none in M1 (playground); ramps placed near the rink for jump practice.
- **Telegraphing:** roads are drivable surface; everything else is visual only.

## Decisions

- 2026-12-09: art direction locked to **cozy stylized realism** (between the Stylized and
  Stylized Realism look-dev presets).
- 2026-12-09: Winnipeg slice verified against live OSM (see `map/data/slice_summary.json`).
- 2026-12-09: repo initialized; docs + tooling committed; work branch
  `feat/m1-drivable-slice`.

## Completed work

- [x] Design doc, tech plan, look-dev, OSM slice extraction + verification (`map/`).
- [x] **M1-1** Map pipeline (worker A, commit `feat(map): convert OSM slice to
      game-ready map data`): `map/build_game_map.py` → `game/public/data/map.json`
      (0.48 MB, deterministic). 743 roads / 82.2 km, 2,604 buildings with resolved
      heights, 6 water + 66 park polygons, spawn `[70.2, -27.6]`.
      Accepted deviation: no bbox clipping (Overpass returns whole ways), so some
      geometry extends past the slice edges — harmless for M1.
- [x] **M1-3 (lead, uncommitted pending integration)** world layer:
      `world/MapData.ts` (loader + schema), `world/WorldBuilder.ts` (sky dome, snow
      ground, merged road ribbons, merged building extrusions, ice/park flats, jump
      ramps, cozy-night lighting), `world/Snowfall.ts`, M1 HUD, night-themed page
      shell, input edge detection, soft shadows, async boot, Game orchestrator.

## In flight

- [ ] **M1-2** Vehicle controller + chase camera as isolated TS modules
      (`entities/Sleigh.ts`, `systems/ChaseCamera.ts`). *(worker B — files on disk,
      awaiting completion report)*
- [ ] Integration: typecheck, delete unused template modules (Player/Pickup/
      CollisionSystem/AudioSystem/CameraRig), build, dev-server canvas evidence.

## Remaining defects

- None recorded yet.

## Next actions

1. Scaffold `game/` via the gameplay-systems template; commit.
2. Launch M1-1 and M1-2 workers with file-ownership contracts.
3. Lead builds world + integration; typecheck; dev-server evidence pass.
