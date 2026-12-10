# Santa Sleigh Delivery — premium pass evidence

*Pass date 2026-12-10 · branch `feat/m1-drivable-slice` · production build (`npm run build` +
`npm run preview`) unless noted. Captures are regenerable and gitignored; paths are local.*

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
