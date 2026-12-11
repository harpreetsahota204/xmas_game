# Santa Sleigh Delivery — Game Design Doc

*Working title: TBD*

**Status:** v0.1 draft · 2026-12-09
**Platform:** browser, no install (web-native HTML5)

## One-line pitch

You're Santa — one reindeer, one sleigh, one list, one clock. Drift through a real snowy
town delivering gifts to the nice and coal to the naughty before the shift ends.

## Genre

**Open-world arcade delivery racer** — a score-attack game. Crazy Taxi's routing +
Paperboy's throwing + Subway Surfers' forgiveness.

## The fantasy

Santa and Rudolph, grounded on real streets, drifting corners and launching off jumps,
lobbing gifts at rooftops. The town is dressed for Christmas — snow, strung lights,
decorated trees, a skating rink in the square.

## Core loop

1. You're handed a delivery list: **14 houses** (raised from 8–12, 2026-12-11), the only ones that carry beacons.
2. Plan a route and drive the town freely.
3. Read each beacon, throw the right item:
   - Nice house + **gift** → points, Spirit up
   - Naughty house + **coal** → points, Spirit up
   - Wrong item → **stumble**, Spirit down
4. Correct deliveries add a few seconds to the clock and light the town.
   Every third correct delivery in a row (a **perfect streak**) adds 15 s more.
5. Clock hits zero → run ends, graded on **Score + Christmas Spirit %**.

## Controls

- **Driving:** W/S throttle, A/D steer, Space handbrake slide. The sleigh is
  articulated (Rudolph tows, the sleigh swings) on icy, low-grip runners.
- **Air:** Shift = hop; ramps launch; hold Shift in the air = Santa-magic glide
  (drains Christmas Spirit). Air control is strong — it's magic.
- **Throwing (decided 2026-12-10):** **J = gift, K = coal.** Separate inputs, so a
  wrong item is the player's mistake. **Light aim assist**: a throw leans toward the
  nearest beacon only if the player is roughly pointed at it; misses are possible at
  speed.
- **Camera:** 3D chase-cam, close and low (6.5–9 m back) with a wall-aware spring arm.

## Scoring

- **One combined score.**
- Each correct delivery = base points × combo multiplier.
- Consecutive correct deliveries build the multiplier; a miss or wrong item breaks it.
- **Perfect streak (2026-12-11):** every 3rd correct delivery in a row (combo 3, 6, 9 …)
  adds +15 s on top of the per-delivery +6 s. Anything that breaks the combo restarts it.
- Time left at the end folds in as a **time bonus**.
- **Tuning knob:** the size of the time bonus vs. delivery points decides whether it
  feels more "racer" or more "delivery."

## Naughty / nice

- Status rides with the **kid**, not the house. A naughty kid can live in a lovely house.
- **Beacon above each delivery house** — the single source of truth, readable at distance:
  - **Nice:** warm golden **star**, steady glow, slow twinkle.
  - **Naughty:** dark **puff / lump of coal** with a red glow, flickering.
  - Shape + motion carry the signal, *not colour alone* (colourblind-safe).
- The beacon does triple duty: **read** target, **aim** target, **progress** (goes dark
  after a correct delivery — remaining beacons are your checklist).
- The **kid in the window** is the charm and the payoff (overjoyed / crying / smug / grumpy).

### Outcome matrix

|         | Nice house                         | Naughty house                       |
|---------|------------------------------------|-------------------------------------|
| **Gift** | correct — points, Spirit up        | wrong — gift wasted, small Spirit dip |
| **Coal** | **the sin** — big Spirit hit, kid cries | correct — points, Spirit up     |

- Asymmetric on purpose: **coal-to-nice is the worst mistake** in the game.
- **Ammo:** unlimited gifts *and* coal (v1) — the risk is aim and speed, not scarcity.

## Christmas Spirit meter

- **One meter (decided 2026-12-10):** Christmas Spirit *is* the glide fuel — the
  former Magic bar is merged into it. Good play earns flight; mistakes cost air.
- Rises with correct deliveries and combos, and recharges while driving/sliding
  (the playtest-locked Magic recharge rates carry over); drops on stumbles and
  wrong throws; drains while gliding.
- **Floors at zero** — never fails the run on its own.
- Drives the **town's mood**: low = gray, dark, flat snow; high = windows glowing, lights on,
  sparkle, music swelling. Feedback and theme in one system.
- Acts as a **score multiplier**; the end-of-run grade reads **"Christmas Spirit: __%."**
- **Tuning knobs:** decay rate, multiplier curve, start value, grade cutoffs.

## Failure model

- **Soft failure** ("stumble") — never a game over on a mistake.
- Wrong delivery / bad hit = lose speed, break combo, drop Spirit, maybe lose a second or two.
- The **only** thing that ends a run is the clock.
- Feedback must be readable and juicy: instantly clear whether it was a hit, a miss, or a
  wrong item.

## Run structure

- Fixed list of **14 houses** per run (raised from 8–12, 2026-12-11); only those carry beacons.
- Fixed shift clock (**~2–3 min**); correct deliveries add a few seconds; ends at zero.
- Free navigation — the player plans the route (triage under time).

## Setting: Winnipeg

- **City:** Winnipeg, Manitoba — a genuinely snowy, cold winter city, a natural fit for a
  Christmas game.
- **Slice:** downtown / **Exchange District** around **The Forks** (confluence of the Red and
  Assiniboine rivers) — compact, historic, grid streets, a few hundred buildings.
- **Landmarks:** Exchange District brick warehouses, The Forks, Portage and Main.
- **Skating rink:** the **Assiniboine river trail** — a real, celebrated river skate — as the
  town's centerpiece rink.
- **Season:** deep winter, snow cover, night-time Christmas dressing.

## World & map

- **Real city slice from OpenStreetMap:** roads as a navigable graph, building footprints
  extruded to **real heights** (38% of buildings carry height/levels tags; the rest get
  type-based heuristics or City of Winnipeg open data).
- **Stylized from real data:** footprints, heights, and streets stay true to OSM; the look
  is a rendering layer on top (procedural façades, cel shading, ink, film grade).
- **Christmas dressing** (our art layer, on top of real geometry): snow cover, strung lights,
  wreaths, decorated trees, a **skating rink** in the town square/park.
- Bounded **playable zone**, chunked for fast browser load — a few hundred buildings.

## Art direction

**Direction: 1930s festive cartoon noir** ("festive rubber-hose noir") — decided 2026-12-09,
replacing the earlier *cozy stylized realism* target. Reference image:
`docs/art/cartoon-noir-reference.jpg`. We take its **rendering style only** — the game is
Santa and gifts, not gangsters.

- **Real streets, stylized.** The Exchange District is a district of brick warehouses,
  which is exactly the reference's world. OSM supplies the layout and heights; the style
  is applied by materials and post-processing, so it scales to every building for free.
- **Cel shading:** `MeshToonMaterial` with a 3-band gradient — flat colour bands, no
  smooth PBR falloff.
- **Hand-inked outlines:** screen-space edge detection on depth + normals; black ink on
  silhouettes and creases, fading with distance so the far city doesn't turn to noise.
- **Muted vintage Technicolor palette:** warm desaturated brick reds, greens, browns,
  cream stone, golden lamp glow — no modern neon.
- **Procedural façades:** inked window frames per storey, storefront glass at street
  level, warm lit windows, snow on every roof.
- **Film finish:** animated grain + vignette, like vintage celluloid.
- **Cozy contrast:** twilight blue sky, falling snow, string lights and wreaths (M3).
- **Stepped animation (later):** character animation at a 12 fps "on twos" cadence while
  the camera runs at full frame rate.
- **Guardrail:** the style must never hide the signals — beacons, kids, and roads stay
  readable at speed.

## End state & meta

- No win screen; run ends at the clock, graded on **Score + Christmas Spirit %**.
- **High score** saved locally (localStorage).
- **One town** for v1; more later.

## Open tunables (settle during playtesting)

- Spirit decay, multiplier curve, grade cutoffs.
- Stumble amounts (speed lost, seconds lost, combo break).
- Gift / coal point values; completion bonus size.
- Difficulty ramp and house count per run.
- Rudolph's role (pure charm, or a boost/glow at high Spirit).
- Hazards — traffic, ice patches, grumpy dogs.
- Working title.
- Exact slice boundary within Winnipeg (how much of downtown / the Exchange District to include).

## Out of scope (v1)

- Multi-town campaign
- Online leaderboards
- Co-op / multiplayer
- "Wolf in sheep's clothing" deceptive houses
- Mobile / touch controls (revisit later)

## Next: the vertical slice

- One small district of the chosen real town.
- Driving + drift + jump that feels good.
- 8–10 houses with beacons, gift/coal throwing, the outcome matrix.
- Spirit meter + clock + end-of-run grade.
- **Goal:** prove the coal bet feels tense, and the town looks lovely.
