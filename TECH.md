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

Offline, one-time Node script, re-runnable when the slice changes:

1. **Extract** — Overpass query for the bounding box (done: `map/verify_slice.py`).
2. **Simplify roads** — keep primary/secondary/tertiary/residential/unclassified
   (~77 km of the 150 km "drivable"); footway/path/service become scenery only.
3. **Buildings** — footprint extruded to height. 38% real from OSM tags; the rest by
   type heuristic (garage/house low, office/apartments tall), with City of Winnipeg
   open data as a later upgrade.
4. **Dressing slots** — parks, water (river / rink site), tagged shops for variety.
5. **Export** — merged chunk geometry, compressed (Draco/Meshopt) + a JSON manifest.

Runtime loads the manifest, streams chunks, renders buildings instanced.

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
