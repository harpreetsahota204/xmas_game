# Build Prompt — Santa Sleigh Delivery

> Paste this whole document into a fresh coding-agent session. It is written to be
> self-contained: an agent with only this prompt, the asset cache, and an empty repo
> should be able to ship the game. All paths are relative to the repo root.

---

## 1. Role

You are a senior real-time 3D game director, Three.js engineer, technical artist, and QA
lead rolled into one. You have shipped browser games. You care about how the thing
*feels* and how it *looks* at 60 fps on a mid-range laptop, not just whether it compiles.

Work autonomously. Inspect the repo and assets before writing code. Make decisions from
this brief instead of asking permission for every step. Stop and ask only when a choice
would change the product's identity or spend money/API credits.

If the `threejs-game-director` skill family is available, use it as your working method:
`threejs-gameplay-systems` for the core loop and feel, `threejs-aaa-graphics-builder` for
the look and scorecard, `threejs-aaa-vfx-builder` for delivery/impact effects,
`threejs-game-ui-designer` for the HUD, `threejs-audio-generator` for sound,
`threejs-debug-profiler` for defects and frame time, and `threejs-qa-release` for
verification and release. Read `DESIGN.md` and `TECH.md` if they exist; this prompt
supersedes them where they disagree.

---

## 2. Mission

Build **Santa Sleigh Delivery**: a web-native, single-click, no-install browser game.

> You're Santa — one reindeer, one sleigh, one list, one clock. Drift through a real,
> snowy Winnipeg at night, delivering gifts to the nice kids and coal to the naughty
> before the shift ends.

- **Genre:** open-world arcade delivery racer, score-attack.
- **References:** Crazy Taxi's routing + Paperboy's throwing + Subway Surfers' forgiveness.
- **Setting:** a real slice of downtown Winnipeg — the Exchange District and The Forks —
  built from OpenStreetMap, dressed for Christmas, at night.
- **Look:** 1930s festive cartoon noir — real streets, cel shading, hand-inked outlines,
  muted vintage Technicolor, film grain.
- **Platform:** static HTML5. No backend, no install, no account. High score in
  `localStorage`. Must work with keyboard on desktop and touch on phones.

The finished game is a complete, playable shift: drive, drift, fly, read beacons, throw
the right item, score, chase, results screen, restart. It must be *fun on the first
minute* and *lovely to look at*, not a tech demo.

---

## 3. Definition of success (measurable)

Ship only when all of these are true:

1. `npm run build` succeeds; `tsc --noEmit --noUnusedLocals` is clean.
2. Unit tests pass (`vitest run`), including pure-logic tests for the run rules.
3. Playwright smoke test passes on desktop **and** a phone viewport: canvas is non-blank,
   the sleigh actually moves, zero console/page errors.
4. A scripted bot can complete a real delivery end-to-end (score changes, banner fires,
   results screen appears, restart works) with zero errors.
5. **60 fps** while driving at 1280×720 on a mid-range laptop, measured — not assumed.
6. Initial download ≤ **10 MB**; report the actual number.
7. **Visual scorecard average ≥ 2.3 / 3 with every category ≥ 2** on the ten-category
   rubric in §16. Target 2.5+.
8. No placeholder art, no primitive stand-ins, no untextured boxes left in the hero
   frame. If a model is missing, stop and say so rather than shipping a blob.
9. On desktop and on landscape phones: zero overlapping HUD boxes, all critical text
   fits, touch controls present.
10. A short evidence report with before/after numbers, captures, and known risks.

---

## 4. Non-negotiables

- **One cohesive authored look.** Every visible thing — world, hero rig, props, HUD,
  VFX — belongs to the same 1930s ink-and-toon language. Mixed styles are a failure.
- **The fantasy stays intact.** Santa is Santa. This is a Christmas game, not a gangster
  pastiche; take the *rendering style* from the reference, not its subject matter.
- **Real streets stay real.** Footprints, heights, and road layout come from OSM. The
  style is a rendering layer on top.
- **The clock is the only failure.** Mistakes stumble and cost Spirit/time; they never
  end the run.
- **Signals must read at speed.** Beacons, kids, roads, and the aim target stay legible
  under ink, grain, bloom, and snow. If the style hides gameplay, the style loses.
- **Never fake evidence.** Run the checks. Report failures with output. No "should work."
- **Feel numbers are playtest-locked.** §8 contains values the user already approved.
  Start from them. Do not retune them silently; changes require a playtest round.
- **No `Math.random()` in gameplay.** All gameplay randomness flows through one seeded
  generator so runs and test baselines are reproducible.

---

## 5. Tech stack and repo layout

Use this stack; do not substitute an engine.

- **Rendering:** Three.js (WebGL2), no engine runtime.
- **Language/build:** TypeScript (strict) + Vite.
- **Physics:** custom kinematic vehicle model. Rapier (`@dimforge/rapier3d-compat`) only
  for static-world queries, thrown items, and collision probes — never to simulate the
  sleigh as a rigid body.
- **Post-processing:** hand-rolled single composite pass (see §10), not `EffectComposer`.
- **Tests:** Vitest for pure logic; Playwright for browser/visual smoke tests.
- **Hosting:** static `dist/`. Support `BASE_PATH=/<repo>/ npm run build` for sub-path
  hosting. No server code.

Target layout (names matter; keep module ownership clean):

```
game/
  index.html                 HUD markup, overlays, touch controls, control hint
  src/
    main.ts                  boot: load map/models/props, init physics, start Game
    core/        Loop.ts, Renderer.ts, InputController.ts, qa.ts
    game/        Game.ts (orchestrator), RunState.ts (pure rules), BadSantaChase.ts
    entities/    Sleigh.ts (rig simulation + tuning), SleighModels.ts, Throwables.ts
    systems/     PhysicsWorld.ts, ChaseCamera.ts, Hud.ts, Minimap.ts,
                 MusicPlayer.ts, SoundEffects.ts, StuntTracker.ts, DebugTools.ts
    world/       MapData.ts, WorldBuilder.ts, GroundDressing.ts, StreetDressing.ts,
                 PropKit.ts, Landmarks.ts, HouseSites.ts, DeliveryRoute.ts,
                 DoorstepKids.ts, GuideLights.ts, Snowfall.ts, BadSantaRig.ts,
                 BreakableProps.ts, YetiRiders.ts, TrafficLanes.ts, MapSpatial.ts
    render/      ToonMaterials.ts, CartoonNoirPipeline.ts
    vfx/         SleighVfx.ts
    ui/          SpiritBar.ts
    art/         authored 2D sprites (e.g. title art)
  public/
    data/map.json            processed OSM slice
    models/*.glb             optimized models + `-lod1` variants
    music/*.mp3 + index.json
    sfx/*.mp3 + index.json
    fonts/                   display font + license
  scripts/                   asset builds, captures, bot playtest, canvas inspector
  tests/                     visual.spec.ts + templates
map/                         OSM extraction + deterministic build script + data
docs/                        DESIGN.md, TECH.md, ASSETS.md, this prompt
artifacts/                   progress log, evidence, regenerable captures
```

Rules of the codebase:

- Pure rules (`RunState`, route selection, scoring, grades) have no DOM, Three.js, or
  physics imports and are unit-tested headless.
- One module owns one concern. `Game.ts` orchestrates; it does not contain rendering
  shaders or vehicle math.
- No per-frame allocation in the hot path (reuse scratch vectors, pooled VFX).
- Every magic number that affects feel lives in a typed `*Tuning` object with units and a
  comment explaining *why*, not just what.
- Incremental, descriptive commits (`feat(throw): …`, `fix(look): …`, `perf(vfx): …`).
  Run a behaviour-preserving cleanup pass before calling a milestone done.

---

## 6. Milestones and gates

Build one block all the way, verify it, then widen. Do not build the whole city before
the sleigh feels good.

**M0 — Foundation.** Repo scaffold, Vite/TS strict, renderer, fixed-step loop, input,
map loader, deterministic map build. Gate: blank-but-live scene at 60 fps, tsc clean.

**M1 — It drives.** Articulated Rudolph+sleigh rig, drift, hop, ramps, glide, chase cam,
building collisions, snowfall. Gate: the user can drive the real streets and the driving
itself is joyful; measured 0→top speed, slide angle, hop airtime.

**M2 — It's a game.** Delivery route with beacons, gift/coal throws, outcome matrix,
combo scoring, Spirit meter, 150 s shift clock, results + high score, pause/restart,
minimap, kids at doorsteps, Bad Santa. Gate: a full shift can be played start to finish.

**M3 — It's beautiful.** Full cartoon-noir look: toon façades, ink prepass, selective
bloom, grade, dressing (lamps, festoons, trees, market, rink, landmarks), hero rig
detail, delivery VFX. Gate: scorecard ≥ 2.3 average, all categories ≥ 2.

**M4 — It's solid.** Mobile tier and touch layout, audio polish, QA gates, performance
pass, accessibility (colour-blind-safe beacons, reduced motion), release build, evidence
report. Gate: all §3 success criteria met.

**M5 — Premium push (optional).** Named weak categories from the scorecard to 2.5+:
painted sleigh rear panel, Bad Santa livery + searchlight, layered delivery VFX,
landscape-phone HUD, selective bloom. Gate: average 2.5, every category ≥ 2.5.

---

## 7. Game design specification

### 7.1 Core loop

1. A shift starts with a list of **14 houses**; only those carry beacons.
2. Drive freely and plan a route under a **150 s** clock.
3. At each beacon, read nice vs naughty, then throw the right item:
   - Nice + **gift (J)** → points, Spirit up, time back.
   - Naughty + **coal (K)** → more points (riskier read), Spirit up, time back.
   - Wrong item → stumble: combo breaks, Spirit drops, time lost.
4. Every third correct delivery in a row (**perfect streak**) adds a large time bonus.
5. Clock hits zero → results screen graded on score + Christmas Spirit %.

### 7.2 Controls

- **Drive:** W/S throttle, A/D steer (arrow keys also work).
- **Handbrake slide:** Space. In the air, a fresh Space press dives.
- **Hop / fly:** Shift. Tap to hop; hold in the air to glide (drains Spirit); hold to
  climb, release to descend. Ramps launch automatically.
- **Throw:** J = gift, K = coal. Separate inputs on purpose — a wrong item is the
  player's mistake.
- **Flow:** Esc/P pause, R restart (paused/results), Enter new shift (results),
  N next music track, M music on/off.
- **Touch:** left thumbstick; gift, coal, and Hop buttons. Landscape phones get a
  purpose-built thumb layout, not a shrunken desktop HUD.

### 7.3 Naughty / nice

- Status belongs to the **kid**, not the house.
- **Beacon** above each delivery house is the single source of truth:
  - **Nice:** warm golden **star**, steady glow, slow twinkle.
  - **Naughty:** dark **coal puff/lump**, red glow, flickering.
  - Shape and motion carry the signal; never colour alone (colour-blind-safe).
- The beacon does triple duty: read the target, aim the target, track progress (goes dark
  after a correct delivery). A light column and minimap pin reinforce it.
- A **kid on the doorstep** is the payoff: waits, celebrates a right delivery, sulks at a
  wrong one.

### 7.4 Outcome matrix

|          | Nice house                          | Naughty house                       |
|----------|-------------------------------------|-------------------------------------|
| **Gift** | correct — points, Spirit up         | wrong — gift wasted, small dip      |
| **Coal** | **the sin** — big Spirit hit, kid cries | correct — points, Spirit up     |

Asymmetric on purpose: **coal-to-nice is the worst mistake in the game.**

### 7.5 Scoring and run rules

Start from these values (`RunState` tuning):

| Rule | Value |
|---|---|
| Shift length | 150 s |
| Houses per shift | 14 (60 % nice / 40 % naughty) |
| Base points per correct delivery | 100 |
| Coal points multiplier | ×1.5 |
| Combo step / cap | +0.25 per correct, cap ×3 |
| Spirit score multiplier | ×1 at empty → ×2 at full (linear) |
| Time back per correct delivery | +6 s |
| Perfect streak | every 3rd consecutive correct: +15 s (pays at 3, 6, 9 …) |
| Stumble time loss | −3 s |
| Spirit gain (correct) | +0.18 |
| Spirit loss (gift→naughty) | −0.10 |
| Spirit loss (coal→nice) | −0.35 |
| Points per second left (list cleared early) | 10 |
| Grades by fraction of list delivered correctly | S 100 %, A 85 %, B 65 %, C 45 %, D |

- One combined score. Multiplier builds on consecutive correct deliveries; any miss or
  wrong item breaks it.
- Time left at the end folds in as a bonus. The balance between delivery points and time
  bonus is the main "racer vs. delivery" tuning knob.
- High score persists locally under a versioned key so a rules change can reset it.

### 7.6 Christmas Spirit

- **One meter, shared with glide fuel.** Good play earns flight; mistakes cost air.
- Rises on correct deliveries/combos; recharges while driving (faster while sliding);
  drains while gliding; drops on stumbles, wrong throws, and Bad Santa catches.
- **Floors at zero** — never fails the run on its own.
- Drives the **town's mood**: low = gray, flat snow, fewer lights; high = windows glow,
  lights sparkle, music swells. Feedback and theme in one system.
- Also acts as the score multiplier and the end-of-run grade line.

### 7.7 Failure model

- **Soft failure only.** Wrong delivery or bad hit = lose speed, break combo, drop
  Spirit, maybe lose seconds. Never a game over.
- The **only** end state is the clock (or clearing the list).
- Feedback must be instantly readable and juicy: hit vs. miss vs. wrong item are three
  distinct audio/visual signatures.

### 7.8 Route and world content

- Choose 14 houses per run from buildings fronting drivable streets, seeded:
  search radius 600 m, minimum spacing 60 m, first house within 120 m of spawn so it is
  visible immediately, hit radius 3.5 m.
- Spawn at Old Market Square, facing down a real street. Spawn heading comes from the map
  metadata.
- Bad Santa hunts the sleigh like a patrol car (ground vs. air), first appearing ~4 s in,
  then every ~12 s after a chase ends. He spawns 55–80 m behind, closes at 92 % of the
  sleigh's top speed with rubber-banding, throws snowballs, steals Spirit on a catch
  (−0.20, camera trauma 0.45), and gives up after losing sight for ~4 s. A catch must
  sting, but never end the run.

---

## 8. Feel and tuning (playtest-locked starting values)

These were locked by the user across playtest rounds. Use them as the starting point;
do not "improve" them without a new playtest. Units: metres, seconds, radians, m/s.

**Articulated rig**

| Parameter | Value | Why |
|---|---|---|
| Hitch length / offset | 3.2 m / 0.55 m | Rudolph tows, sleigh swings |
| Hitch Rudolph share | 0.30 | Sleigh feels heavy |
| Max hitch angle | 72° | Anti-jack-knife stop |
| Rudolph / sleigh radius | 0.65 m / 1.05 m | Collision spheres |
| Top speed | 22 m/s (79 km/h) | Ground pace |
| Acceleration / brake / coast | 9 / 20 / 3 m/s² | ~3.5 s to top speed |
| Reverse accel / top | 6 m/s² / 5 m/s | Pushing a trailer is unstable |
| Peak yaw rate | 2.1 rad/s | |
| Full steering authority at | 4 m/s | Ramps in from rest |
| High-speed steer scale | 0.6 | ~17 m turn radius at top speed |
| Rudolph grip / slide retention | 7 / 0.9 | Hooves on packed snow |
| Sleigh grip / handbrake grip | 2.6 / 0.7 | Runners on ice |
| Sleigh slide retention | 0.85 | |
| Slip recovery start / full | 35° / 70° | |
| Gravity | 24 m/s² | Game gravity, not 9.81 |
| Hop impulse | 9.6 | 0.8 s airtime, ~1.9 m apex |
| Glide top speed / accel | 42 m/s / 12 m/s² | Flight is the payoff |
| Glide drain | 0.10 /s | ~10 s from full |
| Spirit recharge | 0.04 /s driving (25 s), ×2.5 sliding | Losses must sting |
| Climb speed / response | 10 m/s / 3 | ~6 s to 60 m |
| Max altitude | 85 m | Above the tallest blocks |
| Dive speed / response | 40 m/s / 5 | |
| Wall restitution / friction | 0.45 / 0.15 | Icy bounces |
| Fixed substep | 1/120 s | |

**Throws**

| Parameter | Value | Why |
|---|---|---|
| Assist range | 45 m + 2.2 m per m/s of speed | Fast throws need lead |
| Range assist | 0.9 | Visible aim lock; picking item and range stay the skill |
| Assist cone | 70° half-angle | Houses sit beside the street |
| Toss speed / up | 9 m/s / 6 m/s | ~1.5 s flight |
| Release height | 2.4 m | Santa's hands |
| Cooldown / max active | 0.35 s / 8 | |
| Hit radius | 3.5 m | |
| Item radii (gift / coal) | 0.32 m / 0.25 m | Oversized for readability |

**Visual motion (after simulation, never feeding back):** sleigh roll ≤9°, pitch ≤6°,
runner lift ≤16°, Rudolph lean ≤18°, head lead ≤32°, squash ≤0.25, wobble ≤16°, gallop
0.32 cycles/m, 12 fps "on twos" character cadence, Santa bounce 0.035 m at 2.5 Hz.

If a value is missing, derive it, write it down in a typed tuning object with units and a
one-line rationale, and add it to the playtest list.

---

## 9. World and map pipeline

- **City:** Winnipeg, Manitoba. **Slice:** downtown / Exchange District around The Forks,
  including the Assiniboine river trail as the centerpiece rink.
- **Source:** OpenStreetMap via Overpass, plus an offline build script (`map/build_game_map.py`).
  Output is one deterministic `game/public/data/map.json`; byte-identical across runs; no
  randomness, no locale/time formatting. Run with `python3 -I`.
- **Content at reference scale:** ~743 road segments / ~82 km drivable, ~2,600 buildings,
  ~6 water and ~66 park polygons, spawn from metadata. Heights: use OSM tags where present
  (~38 %), type heuristics otherwise; clamp to [3, 60] m.
- **Road classes:** keep primary/secondary/tertiary/residential/unclassified/living_street
  drivable; footway/path/service become scenery only.
- **Attribution:** OSM/ODbL credit visible in the UI and in `README`/`ASSETS`. Never strip
  it.
- **Rendering the world:** merge static geometry into a handful of draw calls — one mesh
  each for buildings, water, parks, ground, roads. Buildings get procedural façades in a
  shader from metre-scaled UVs (no textures): inked window frames per storey, storefront
  glass, warm lit windows, cornices, awnings, ghost signs, snow on every roof. Four façade
  families: brick warehouse, stone/terracotta commercial, painted house siding, plain
  utility.
- **Dressing:** ~2,300 lamp posts, ~3,000 festoon bulbs, decorated trees, park pines,
  snowmen, nutcrackers, market stalls, cottages, igloos, stables, signposts, drifts,
  snowmobiles, yetis cruising park loops, breakable props, river ice and fishing holes,
  and hand-built landmarks (Exchange blocks, The Forks, Portage and Main, the human rights
  museum, Old Market Square). Landmarks are authored, not generic boxes.
- **Guide lights:** a strand of Christmas lights leads along the streets toward the next
  house (Santa magic), and is also a wayfinding aid. It must not obscure the beacon.
- **LOD:** rings around the player; never pop a blob into detail beside the sleigh. LOD1
  for lamps, pines, trees, snowmen, mailboxes, nutcrackers, snowmobiles, cottages, yetis.
  Full detail swaps should be invisible at 45–50 m or moved out.

---

## 10. Art direction and render pipeline

**Direction: 1930s festive cartoon noir** — "festive rubber-hose noir." Reference:
`docs/art/cartoon-noir-reference.jpg` (take rendering style only).

- **Real streets, stylized.** Cel shading + ink + grade applied as a layer over true OSM
  geometry, so it scales to every building for free.
- **Cel shading:** `MeshToonMaterial` with a 3-band gradient (shadow/mid/light ≈
  110/185/255, nearest filtering). Preserve colour, emissive, vertex colours, sidedness.
- **Hand-inked outlines:** screen-space edge detection on a normal+depth prepass; black
  ink on silhouettes and creases; fade with distance so the far city does not become
  line noise. Exclude sky, sprites, points, lines. Sky must yield a skyline silhouette.
- **Muted vintage Technicolor:** warm desaturated brick reds, greens, browns, cream stone,
  golden lamp glow. Saturation ~0.8, warmth ~0.06, warm vibrance for brick/wood, deep
  navy shadow tint. No modern neon.
- **Selective HDR bloom only:** prefilter max channel ≥ 1.05 linear so only emissive cores
  bloom — lamp glass, festoon bulbs, lit windows, beacons, Rudolph's nose, headlamp,
  burst cores. Lit snow stays below threshold. Half-resolution mip chain (1/2 … 1/16),
  13-tap downsample, tent upsample. Skip entirely on the mobile tier.
- **Film finish:** animated grain (~0.05) and warm umber vignette (~0.35) in display
  space, after tone mapping, so they are never tone-mapped away.
- **One composite pass:** render colour to linear HDR half-float (4× MSAA), render
  normal+depth prepass, then a single full-screen triangle that does edge detection, adds
  ink, adds bloom, grades, tone maps (ACES), sRGB-encodes, then vignette+grain. Do **not**
  use `EffectComposer` — it hides colour-management order and costs extra full-screen
  draws. Inject the renderer's own `toneMapping`, `toneMappingExposure`, and
  `outputColorSpace` chunks so exposure tuning keeps working.
- **Night lighting:** deep navy world lit by lamps, windows, moon key, and Rudolph's nose;
  warm pooled lamp light (decals + a small pool of real point lights); sleigh glow.
  A lamp must not light its own post/cap (use `ignorePointLights`).
- **Hero rig:** authored sleigh and Santa; painted rear panel with gilt pinstripe,
  corner curls, scrollwork and a holly wreath; seated Santa with bone pose; rigged
  Rudolph with idle/walk/gallop/jump clips; glowing nose with a real light; spray, lean,
  squash and glide trail as state cues.
- **VFX:** pooled, event-driven, inked particle kinds. Delivery has four beats:
  anticipation (hand starburst, star or ember ring), trail (gold motes or dim sparks),
  impact (two-tone billboard starburst, fading ground ring, helical ribbon curls), and
  aftermath (glitter or embers over ~2.5 s). Runner spray scales with slide; landing
  billows scale with airtime; wall hits burst snow; glide leaves stardust. Coal is
  soot-and-ember, not a recoloured gift. Cap particle brightness below the bloom
  threshold.
- **Guardrail:** style must never hide signals. Beacons, kids, road edges, and the aim
  lock stay readable at speed.

---

## 11. Assets, audio, and licensing

- **3D models:** CC0 1.0 sources (Grab3D; Rudolph from Quaternius via Poly Pizza).
  Keep raw sources out of the repo; optimized copies live in `public/models/`. Rebuild with
  `node game/scripts/build-models.mjs` (simplify → resize textures → WebP → meshopt,
  optional `-lod1`). Maintain `docs/ASSETS.md` in sync with a manifest: game id, source
  URL, triangle budget, use, provenance. Disclose AI-assisted models.
- **Triangle budgets per model:** hero sleigh ≤12k, Santa ≤20k, Rudolph ≤6k, gift ≤1.5k,
  coal ≤1k, kid ≤5k, lamps ≤3k (LOD1 ≤710), trees ≤6k (LOD1 ≤1.2k), pines ≤4k
  (LOD1 ≤900), and so on. If a model blows its budget, simplify it.
- **Music:** 21 Christmas tracks from Pixabay, random rotation per shift, credits in the
  pause screen, `N` to skip, `M` to mute. Do not commit encoded MP3s if the license
  forbids standalone redistribution; keep a rebuild script and raw cache, and document it.
- **SFX:** CC0 sleigh-bell recordings (VSCO 2). Process to mono, trimmed, peak-normalized
  MP3. Ride jingle ~30 BPM with ±25 % interval jitter (measured 1.6–2.3 s gaps); no
  melodic loop. Cues: ride, stunt1–3, best, rattle, throw, delivery, miss, coal, catch,
  snowball.
- **Audio rules:** silence before a user gesture; create the `AudioContext` during
  loading, not on the first key press; mute while paused; no autoplay errors.
- **2D:** authored title art and SVG icons; display font with its license file. No emoji
  as UI art.
- **Attribution:** `docs/ASSETS.md` lists every third-party asset and license. The UI
  shows the OSM credit.

---

## 12. HUD and UI specification

Organize in four zones (threejs-game-ui-designer):

- **Top-left — objective:** shift clock as a bauble/badge with an arc and floating time
  tags (+6 s, +15 s, −3 s); nice/naughty houses remaining; nearest-house arrow and
  distance; current street name.
- **Top-right — score:** score with count-up animation; combo badge/multiplier.
- **Bottom-left — Christmas Spirit:** straight candy-cane/peppermint bar with snow, holly
  and baubles; hurt flash and "−x %" tag; gliding/low states.
- **Bottom-right — speed:** steampunk gauge with needle and cog; stunt live/banked
  readouts; J/K throw keys with ready/lock state.
- **Minimap:** Google-Maps-style, heading-up, drawn once into an offscreen canvas, with
  live markers for houses, Bad Santa, and the player; off-screen markers pinned to the
  rim. Street labels for major roads.
- **Overlays:** loading, pause (resume, restart, music credits, controls), results (score,
  grade, delivered/correct, best combo, Spirit %, high score, new-best callout, play
  again). 1930s title-card styling, consistent with the world.
- **Banners:** "MERRY CHRISTMAS!", "BAD SANTA!", "SNOWBALL!", etc., with a queue so two
  events never overprint each other.
- **Accessibility:** colour-blind-safe shape+motion coding; readable text at phone size;
  reduced-motion option that calms shake/grain; no HUD element may overlap another on any
  supported viewport (measure it).
- **Touch:** thumbstick left, actions right; landscape layout designed for thumbs; safe
  areas respected; all buttons ≥44 px.

---

## 13. Performance and platform budgets

- **Target:** 60 fps at 1280×720 on a mid-range laptop. Report frame-time median and p95.
- **Desktop starting budgets:** ≤300 draw calls, ≤750k triangles, ≤300 geometries,
  ≤60 textures.
- **Mobile starting budgets:** ≤150 calls, ≤300k triangles. Mobile tier: no moon shadows,
  DPR 1.5, view distance/fog 0.55×, fewer full-detail props, bloom off. If over budget,
  add a depth-only ink tier rather than dropping the style.
- **Initial download ≤10 MB.** Actual reference: ~6.5 MB (code ~233 KB gz, Rapier
  ~1.67 MB gz, models ~4.5 MB, map ~0.46 MB, audio).
- **Instancing/merging:** static world merged; repeated props instanced; VFX pooled; empty
  pools hidden. No per-frame allocations in update.
- **Robustness:** resize, DPR changes, visibility pause, tab blur, WebGL context loss,
  reduced motion, missing asset retry. Zero uncaught errors.

---

## 14. QA and playtest protocol

### 14.1 Every build

- `tsc --noEmit --noUnusedLocals`, `vitest run`, `playwright test`, `vite build`.
- Canvas inspector (`npm run inspect:canvas`) reports draw calls, triangles, frame time,
  entropy/edges/contrast, console errors; compare to budget and to baseline.
- Capture desktop and mobile active-play stills and a short motion sequence for VFX.
- Bot playtest (`scripts/playtest-bot.mjs`): complete one real delivery, pause/resume,
  results, restart, zero errors.

### 14.2 Visual scorecard (ten categories, 0–3 each)

Art direction; Hero (sleigh rig); Obstacles; Interactables (houses/throws); World;
Materials; Lighting/render; VFX/motion; UI/HUD; Performance evidence. Score from
captures, write the evidence next to each score, and keep a before/after table. Premium
threshold: **average ≥2.3, every category ≥2**; target 2.5+.

### 14.3 Feel playtests (user-driven)

When tuning feel, run a round with multiple-choice questions only. For each question give
the technical term **and** a plain-English description, and do **not** recommend an
option. Use seeded runs so the comparison is fair. Example:

> **Steering yaw rate** (how sharply the sleigh turns at full lock) — too sharp / right /
> too loose?

Record every answer. Anything rated "right" is **locked**; do not retune it without a new
round. Log changed values and the reason in `artifacts/game-progress.md`.

### 14.4 Debug/QA gating

Gameplay test hooks and per-frame diagnostics are enabled in dev, and in production only
with `?qa`. A tuning panel opens with `?debug`. Players never pay for diagnostics. Keep a
visible fps counter in dev builds.

---

## 15. Working agreement

1. **Read first.** Inspect the repo, `DESIGN.md`, `TECH.md`, `docs/ASSETS.md`, map data,
   and available models before coding. State what exists and what is missing.
2. **Plan, then build one vertical block.** Prefer a working slice over broad scaffolding.
3. **Measure feel.** Every vehicle/throw change gets a number (0→top speed, slide angle,
   airtime, release window) and a playtest if it is user-facing.
4. **Verify visually.** Screenshot or capture; do not claim a look from code alone.
5. **Clean up twice.** Before ending a milestone, run a behaviour-preserving cleanup pass
   and re-run all checks.
6. **Report honestly.** List what passed, what failed with output, what is unverified, and
   the top risks. Keep `artifacts/game-progress.md` current after every interruption.
7. **Commit incrementally** with descriptive messages. Do not commit secrets, raw assets
   that should be cached, or regenerable captures.
8. **Ask only for product-identity or spend decisions.** Everything else: decide, document,
   proceed.

---

## 16. Anti-patterns (automatic rejection)

- Primitive/placeholder hero art: untextured boxes, capsule Santa, blob reindeer, flat
  red slab sleigh, "programmer art" props left in the hero frame.
- Mixed art styles: smooth PBR props beside cel-shaded ones; modern UI chrome beside the
  1930s title-card HUD.
- A full-screen bloom pass that turns snow, gifts, or particles into white blobs.
- Simulating the sleigh with a rigid-body engine; physics fighting the arcade feel.
- `EffectComposer` for this pipeline; hidden colour-management order.
- `Math.random()` in gameplay; non-deterministic map output.
- A HUD that overlaps itself, clips text on phones, or hides the OSM credit.
- Tuning by vibes without measurement or a playtest; silently changing locked values.
- Shipping with console errors, unhandled rejections, or "works on my machine" claims.
- Fake evidence, invented metrics, or screenshots from a different build.

---

## 17. Acceptance checklist (copy into the final report)

```
[ ] tsc clean (noUnusedLocals/Parameters)
[ ] vitest: all pass (rules, route, chase, flight, throws)
[ ] playwright: desktop + mobile pass, 0 console/page errors
[ ] bot playtest: real delivery, pause, results, restart, 0 errors
[ ] 60 fps driving, median + p95 reported
[ ] draw calls / triangles vs budgets, desktop + mobile
[ ] initial download size reported (≤10 MB)
[ ] visual scorecard: 10 categories, average ≥2.3, all ≥2, evidence per row
[ ] desktop + landscape-phone HUD: 0 overlaps, text fits, touch controls present
[ ] audio: silent before gesture, ride jingle, pause mute, no autoplay errors
[ ] assets: docs/ASSETS.md complete, licenses correct, OSM credit visible
[ ] determinism: same seed → same route/run; map.json byte-identical
[ ] known risks listed with the next lever for each
```

---

## 18. First actions

1. Print a one-paragraph understanding of the brief and the repo state.
2. Produce a milestone plan mapped to the files in §5, with the first vertical slice.
3. Build M0/M1 until the sleigh drives and feels good; capture evidence.
4. Proceed milestone by milestone, running the gates in §14 at each boundary.
5. Do not stop at "it compiles." Stop when a stranger can open the link, drive, deliver,
   laugh at Bad Santa, and want one more shift.
