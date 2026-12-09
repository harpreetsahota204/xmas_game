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
- 2026-12-09: art direction changed to **1930s festive cartoon noir** (supersedes cozy
  stylized realism). Real OSM geometry stays; style = materials + post-processing.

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

- [x] **M1-2** Sleigh vehicle + chase camera (worker B). Kinematic arcade model,
      measured: 0→max 3.48 s, drift slip ~23°, airtime 0.63 s (quick hop; ramps give
      long air), 35-mesh procedural model.
- [x] **M1-3** Integration committed; template modules removed; tsc clean; build
      passes; visual.spec passes; frames captured (`artifacts/captures/`).
- [x] Spawn moved from The Forks riverbank to Old Market Square (Exchange
      District), facing down the street; ramps placed along the real spawn street;
      inverted ramp geometry fixed.
- [x] **Art direction change (user, mid-M1):** 1930s festive cartoon noir. Reference:
      `docs/art/cartoon-noir-reference.jpg`. Materials half done (`render/ToonMaterials.ts`:
      cel shading + procedural brick/window façades + snowy roofs).

- [x] `render/CartoonNoirPipeline.ts` (worker C) — ink edges + film grade; integrated
      into Game (render path, resize, sky excluded from ink, per-frame stats).

## M1 status: DONE (with style pass)

Verified on `836dd64`: tsc clean (incl. noUnusedLocals/Parameters), production build
(165 kB gz JS + 0.46 MB map), visual.spec passes, zero console errors, 118 draw calls /
206k tris per frame, 60 fps driving in GPU-backed headless Chromium at 1280×720.
Evidence frames: `artifacts/captures/noir-full/` (gitignored, regenerate with
`node game/scripts/capture-drive.mjs`).

## Known limitations / next

- Key-jump is a 0.63 s hop; long air comes from ramps. Tune if it feels short.
- No collision with buildings yet — the sleigh can drive through them (M2 candidate).
- Façades are uniform grids; M3 adds cornices, fire escapes, awnings, arched windows.
- No Christmas dressing yet (lights, wreaths, trees, rink) — M3.
- Mobile not verified this pass (desktop-chrome project only).

## Unowned files in the working tree

- `game/src/art/santa-sprites.ts`, `game/public/art/title-santa-sleigh.svg` appeared
  at ~18:31–18:36 during worker C's run; not created by the lead or briefed to any
  worker. Left untouched and uncommitted pending the user's confirmation.

## Remaining defects

- None recorded yet.

## Next actions

1. Scaffold `game/` via the gameplay-systems template; commit.
2. Launch M1-1 and M1-2 workers with file-ownership contracts.
3. Lead builds world + integration; typecheck; dev-server evidence pass.
