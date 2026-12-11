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

## Physics pass (P1) — in flight

User decisions (2026-12-09): articulated rig (Rudolph tractor + sleigh trailer);
"the sleigh just slides — Santa magic" (low-grip free sliding, handbrake swings it
wider); weight transfer + lean; one jump button = tap hop + ramps + hold-to-glide
(drains a magic gauge, later the Christmas Spirit meter); icy wall bounces;
gameified meters (slide distance, airtime, bounces, session bests).
Rapier owns the static world for queries now and thrown gifts/coal in M2; the
sleigh stays a custom kinematic vehicle.

- [x] `entities/Sleigh.ts` articulated rig *(worker D)* — commit `1860c19`
- [x] `systems/PhysicsWorld.ts` Rapier queries *(worker E)* — commit `d2e70a5`
- [x] Integration, stunt meters, HUD, camera shake, Shift/handbrake input fix —
      commit `7f1f0e3`. Verified in-game: 16 m slide, 0.9 s air, 2 bounces, 60 fps.
- [x] Camera spring-arm occlusion in `ChaseCamera.ts` (uncommitted; one-line Game
      wiring pending the model worker).

## Hero models

- Tripo: key valid but **0 API credits**; the user's Studio task is not visible to
  the API key. Not used.
- Source: **Grab3D (CC0)**. santa (user's rigged download), sleigh (stylized),
  rudolph (low-poly stag), gift, coal. Pipeline: `game/scripts/build-models.mjs`
  (60 MB → 1.1 MB). Credits: `docs/ASSETS.md`. Commit `8486e8b`.
- [ ] Fit models onto the rig (seated Santa, nose, 12 fps stepped gallop)
      *(worker F, in flight)*.
- Coal model is a pile; a single throwable lump is needed for M2.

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

## Playtest log (feel locked by the user)

Format: each round asks multiple-choice feel questions (technical term +
plain English, no recommendation). Locked = user rated it right; do not
retune without a new playtest.

- **Round 1** — locked: steering (yaw rate), trailer slide, handbrake, wall
  restitution. Changed: hop, glide, camera distance, stunt meter juice.
- **Air follow-ups** — sleigh flies in line behind Rudolph (magic tow), air
  steering at full strength; Rudolph holds a flying pose (no gallop in air).
- **Round 2** — locked: air control, landing transition, camera framing,
  Rudolph air pose, Magic economy. Changed: hop (→ 9.6 impulse), glide
  (→ ~6.7 s), sounds (→ no melody; then real CC0 recordings), fewer notices.
- **Round 3** — locked: hop (0.8 s, ~1.9 m), glide (~6.7 s), bell timbre,
  notice frequency, audio mix. Changed: ride jingle 50 → ~30 BPM with ±25 %
  interval jitter (measured 32 BPM, gaps 1.6–2.3 s).

- **Round 5 (art pass, 2026-12-10)** — locked: rigged Rudolph gait (idle →
  walk → gallop), character caricature (Santa head/mittens, Rudolph
  head/nose), building-only collisions felt fine. Changed / requested:
  - Rudolph's legs keep galloping while flying (no static leap pose).
  - Grade "not enough": warmer/richer, **deep night** (dark navy world lit
    by lamps, windows and the nose); Rudolph's nose brighter.
  - Ground dressing too subtle: stronger ruts, kerbs, banks.
  - Props: cottages too samey (tint variety) and want MORE: trees,
    cottages, signposts, several yetis, igloos, snowmen, snowmobiles; yetis
    riding snowmobiles cruising streets — **just for fun** (harmless bounce).
  - Landmarks good, want more. **Cookie trail** lights the way to the next
    house (Santa's magic).
  - Small props (trees, posts, signs, snowmen) **breakable**: knock over /
    burst into snow with a small speed loss.
  - Frame pacing: **hitches** reported → profile.

## M2 — delivery loop (design artifacts per threejs-gameplay-systems)

**Core loop contract:** The player *drives and throws* (verbs: steer, slide, hop/glide,
throw gift J / coal K) to *deliver the right item to each beaconed house on the list*
while *the shift clock and their own speed* create risk (fast = misreads and missed
throws); success gives *points × combo × Spirit multiplier, time back, Spirit (glide
fuel)*; failure (wrong item, coal-to-nice worst) costs *combo, Spirit and seconds*,
never the run. The clock ending the shift is the only end state; restart is one key.

**Design brief (M2 slice):** promise — "Santa's night shift through real Winnipeg."
Repeats every 5–30 s: spot beacon → line up → throw → feedback. Across 1–5 min:
route planning across the list, Spirit rising/falling, clock pressure. Better
players chain combos, keep Spirit high for glide shortcuts, read beacons at speed.
Next decision is communicated by beacons (shape + colour + motion) and a HUD list
with direction hints. Non-goals: traffic, hazards, multiple towns, mobile throw UI.

**Level plan:** start at Old Market Square; 10 delivery houses chosen per run
(seeded) from buildings fronting drivable streets within ~600 m, mixed ~60 % nice /
40 % naughty; first house visible from spawn; escalation = clock pressure + distance
between remaining houses; recovery = time-back on hits; telegraph = beacon colour,
shape and flicker (colour-blind safe).

**Decisions (user, 2026-12-10):** one meter (Spirit = glide fuel), J/K throw keys,
light aim assist.

## Ideas parked for later

- **three-fenestra** (https://github.com/codedgar/three-fenestra, MIT, v0.3): interior-
  mapping shader that fakes rooms behind windows. Not city-wide (realistic pre-lit
  atlases clash with cel/ink; little payoff at driving speed; pre-1.0). Candidate for
  the 10 delivery houses only: custom cartoon atlas cells showing the kid in the window
  (happy by a tree = nice, grumpy = naughty), injected via its `glslCore`. Needs custom
  1930s-style room art first.
- **Round 4** — user feedback: "go faster", "flying should be faster (a Spirit
  benefit)", "real candy cane", "throwing too easy", "slide counter only on handbrake".
  Changed: glide boost to 34 m/s (gold magic zone on the gauge, boost FOV), carried
  into landings; realistic canvas candy cane; throws = momentum + fixed toss, assist
  only aims (30° cone), hit radius 3.5 m — release windows 21–27 m at 29 km/h,
  31–37 m at 54 km/h, 41–47 m at 79 km/h; slide stunts count only with handbrake.
  Ground handling unchanged (still locked).
- **Round 4 results** — locked: throw timing challenge (then widened, see below),
  miss feedback, handbrake-only slides, random music + skip (N), shift pacing (150 s /
  10 houses), wayfinding, nice/naughty beacon readability, delivery reward feel.
  Changed: glide boost 42 m/s (~151 km/h) with 2 m/s² carry (~10 s); aiming widened
  after "too hard" (assist range grows with speed, 0.5 range assist → 13 m windows,
  boosted throws possible); Spirit meter is now a straight peppermint bar with snow,
  holly and baubles. Art direction: user wants to discuss further.
