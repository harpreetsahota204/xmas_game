# Santa Sleigh Delivery — premium pass evidence

*Pass date 2026-12-10 · branch `feat/m1-drivable-slice` · production build (`npm run build` +
`npm run preview`) unless noted. Captures are regenerable and gitignored; paths are local.*

## Premium push — 2026-12-11 (branch `feat/premium-push`, from `7c3f5c2`)

Scored on active-play captures at desktop 1280×720 and phones (iPhone 13 portrait and
landscape, iPhone SE and Pixel 7 landscape), dev server, GPU-backed headless Chromium.
"Before" is `7c3f5c2` as captured for this pass: selective bloom had landed since the
2.25 scoring below, so Lighting starts at 2.5. **Result: average 2.25 → 2.5, every
category ≥ 2.5. Premium threshold met (all ≥ 2, average ≥ 2.3).** No automatic failures
stand: the landscape-phone HUD failure found in the baseline is fixed.

| Category | Before | After | Evidence (after) |
|---|---|---|---|
| Art direction | 2.5 | 2.5 | One 1930s ink/toon language across world, HUD and the new pieces: comic "POW" starbursts like the reference's muzzle flash, coach-painted sleigh, noir searchlight |
| Hero (sleigh rig) | 2.5 | 2.5 | The rear panel, centre of every frame, was a flat red slab; now an inked gilt pinstripe frame, corner curls, scrollwork and a holly wreath with bow, ray-cast onto the panel. Hand flash on every throw |
| Obstacles (Bad Santa, walls, drifts) | 2 | 2.5 | He rode the yetis' sky-blue sled with a soot tint. Now an oxblood livery (paint-only hue swap), a bezelled headlamp throwing a searchlight cone that shows where he's heading, HDR red eyes, snowball powder streaks |
| Interactables (houses, throws) | 2 | 2.5 | Star beacon and lock ring, plus a delivery you can read from 20 m: starburst, shock ring, ribbon curls, confetti, glitter. Coal has its own soot-and-ember version. Thrown gift no longer blooms into a white box |
| World | 2.5 | 2.5 | Unchanged: dense dressing, market, lamps, festoons, LOD rings |
| Materials | 2 | 2.5 | Procedural road (ruts with tread, slush rims, kerb ink, slab joints), drift contours and sparkle, façade kit, plus the painted sleigh panel and the livery shader. The largest flat surface on screen is gone |
| Lighting / render | 2.5 | 2.5 | Selective HDR bloom only on lamp glass, bulbs, beacons, eyes, headlamp and burst cores; brightness caps keep particles and thrown gifts under threshold; lamp pools, moon key, ACES, vignette |
| VFX / motion | 2 | 2.5 | A throw has three beats: anticipation (hand starburst, star or ember ring), a trail (gold motes or dim sparks), then impact (two-tone billboard starburst, fading ground ring, helical ribbon curls) and aftermath (glitter or embers settling over about 2.5 s). Four different shapes, all pooled |
| UI / HUD | 2 (landscape auto-fail) | 2.5 | Landscape phones had no touch controls and the key hint overprinted the OSM credit. Now a thumb layout with 0 overlapping HUD boxes on 3 devices (measured). Phone clock text fits its bauble |
| Performance evidence | 2.5 | 2.5 | Before/after probe, frame times and inspector below; empty particle pools hidden to pay for the new ones |
| **Average** | **2.25** | **2.5** | |

**Measured (same machine, before `7c3f5c2` on :5198 vs after on :5199, separate deps caches):**

| Probe | Before | After |
|---|---|---|
| 160-spot budget: calls median / p90 / max | 245 / 321 / 375 | 242 / 317 / 375 |
| 160-spot budget: triangles median / p90 / max | 874k / 1,060k / 1,243k | 853k / 1,037k / 1,221k |
| Frame time at the 3 heavy spots, median / p95 (ms) | 16.7 / 18.0–18.3 | 16.7 / 18.2 |
| Bad Santa close, chasing: median / p95 (ms), calls | 16.7 / 18.0, 272 | 16.7 / 18.0, 272 |
| 2 s after a gift delivery: median / p95 (ms), calls | 16.7 / 18.4, 278 | 16.7 / 18.2, 276 |
| Inspector desktop active-play (entropy / edges / contrast) | 6.65 / 0.497 / 191, tris 922k | 6.65 / 0.502 / 191, tris 899k |
| Inspector mobile active-play | 6.40 / 0.382 / 175, tris 491k | 6.45 / 0.400 / 175, tris 468k |

Triangles are over the starting budgets (750k desktop, 300k mobile) both before and after.
That overrun predates this pass: the street dressing got denser after the 565k peak
recorded below. This pass adds no triangles. The next lever is the existing note's
one-pass depth-only ink tier for phones.

Checks: `tsc --noEmit --noUnusedLocals` clean, `vitest run` 80/80, `playwright test` 2/2,
`vite build` OK.

**Still weak / next pass:** Hero and VFX could reach 3 with depth-softened contact on the
impact ring and a short Santa throwing-arm pose before release (needs an arm pose on the
seated rig, so it touches gameplay timing). When "BAD SANTA!" arrives during a delivery,
its banner stacks on "MERRY CHRISTMAS!" (Game/Hud announce queue, not changed here).

---

*Earlier pass (2026-12-10), kept for history:*

## Result

The game is a complete, playable delivery shift on real Winnipeg streets in the 1930s
festive cartoon-noir style, verified on the production build at desktop and mobile
viewports. **Scorecard average 2.25 / 3, every category ≥ 2** — just under the 2.3
premium threshold; the next pass that closes the gap is named below. No automatic
failures remain.

## Visual scorecard (threejs-aaa-graphics-builder rubric)

| Category | Before | After | Evidence |
|---|---|---|---|
| Art direction | 2 | 2.5 | Ink, toon bands, Technicolor grade, aurora sky, Christmas HUD and dressing all share one 1930s language |
| Hero (sleigh rig) | 2 | 2.5 | CC0 hero models; seated, bone-posed Santa; glowing nose; lean, squash, 12 fps gallop; spray and glide trail as state cues |
| Obstacles (walls, drifts) | 1 | 2 | Exchange District façades; wall bounces with shake, thud, snow burst; kerb drifts |
| Interactables (houses, throws) | 1 | 2 | Shape-coded beacons (star / coal) with light columns, minimap pins, delivery banners, count-up score, SFX, confetti/soot/poof VFX |
| World | 1 | 2.5 | 2,273 lamps, 3,071 festoon bulbs, market set piece, rink, pines, drifts; 4 façade styles with cornices, awnings, ghost signs |
| Materials | 1.5 | 2 | One cohesive procedural façade language (sills, lintels, arches, signage, grime); toon-converted CC0 props |
| Lighting / render | 1 | 2 | Warm lamp pools (decals + 6 pooled lights), lit windows and storefronts, moon key, ACES grade, vignette, grain |
| VFX / motion | 0.5 | 2 | Event-driven, pooled, inked particle kinds: runner spray ∝ slide, landing billows ∝ airtime, wall burst, delivery impacts, glide stardust |
| UI / HUD | 1 | 2.5 | Bauble clock, candy-cane Spirit, steampunk speed gauge, Google-style minimap + street name, J/K keys; loading, pause and results states; phone layout |
| Performance evidence | 2 | 2.5 | Inspector reports, budgets, baseline→post, mobile tier and documented tradeoff below |
| **Average** | **1.3** | **2.25** | |

**Next pass to clear 2.3:** (1) selective HDR bloom on lamp glass, bulbs and beacons
(Lighting → 2.5); (2) a moving snow-plow hazard on main streets (Obstacles → 2.5);
(3) layered delivery VFX with anticipation at Santa's hand (VFX → 2.5).

## Measured evidence (canvas inspector, `premium-pass-5`)

| Capture | Result | Entropy | Edges | Contrast | Budget |
|---|---|---|---|---|---|
| desktop · active-play | PASS | 6.42 | 0.51 | 212 | ok |
| mobile · active-play | PASS | 6.14 | 0.36 | 207 | triangles 415k > 300k |
| desktop · results | PASS | 4.81 | 0.30 | 222 | ok |
| mobile · results | PASS | 3.74 | 0.25 | 219 | triangles 415k > 300k |

Reports and screenshots: `game/artifacts/premium-pass-5/`.

**Mobile triangle tradeoff:** the ink look renders scene geometry twice (colour plus the
normal/depth prepass). The fixed core per pass (merged buildings 62k, Santa 20k, sleigh 12k)
is about 94k, so the 300k starting budget leaves little for the street. The mobile tier
cut 498k → 415k (−17%): no moon shadows, DPR 1.5, view distance and fog at 0.55×, fewer
full-detail props. If older phones struggle, the next step is a low tier that draws
ink from depth only (one pass). Desktop is within budget at every capture (peak seen
186 calls / 565k tris; budget 300 / 750k).

## Release checks (production build)

| Check | Result |
|---|---|
| Typecheck `tsc --noEmit --noUnusedLocals` | clean |
| Unit tests `npm run test:unit` | 15/15 |
| Playwright `npm test` (desktop + mobile) | 2/2 pass |
| Cold loads | 12/12, 0 texture errors (the earlier race was dev-server HMR only; retry guard stays) |
| QA gating | no hooks / diagnostics / debug panel without flags; `?debug` opens tuning; `?qa` enables hooks |
| Audio | silent before a gesture; ~30 BPM ride jingle; silent while paused |
| Bot playtest `scripts/playtest-bot.mjs` | real delivery scored ("Merry Christmas! +200"), pause/resume/results/restart all work, 0 errors |
| Initial download | ~6.5 MB (code 233 KB gz, Rapier 1.67 MB gz, models 4.5 MB, data, sfx) |
| Frame rate | 60 fps driving (GPU-backed headless Chromium, 1280×720) |

## Motion evidence

`scripts/capture-vfx.mjs` → `artifacts/captures/vfx/` (100 ms frame sequences): runner
spray builds through a handbrake slide; landing billows; delivery registered with banner
and score count-up. **Not verified on screen:** the gift confetti burst, because the
house was behind the camera at impact in this capture.

## Deploy

`cd game && npm ci && npm run build` → static `dist/`. For sub-path hosting (e.g. GitHub
Pages): `BASE_PATH=/<repo>/ npm run build`. No backend.

## Known risks

- Mobile triangle count (above); real-device testing not done (headless emulation only).
- Gift confetti not yet seen on screen in motion capture.
- Props have no collision; the Red River is missing from the water data, so lamps
  stand on its bridges.
- Visible full-detail swap on lamps and pines at ~45–50 m.
