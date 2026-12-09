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

1. You're handed a delivery list: **8–12 houses**, the only ones that carry beacons.
2. Plan a route and drive the town freely.
3. Read each beacon, throw the right item:
   - Nice house + **gift** → points, Spirit up
   - Naughty house + **coal** → points, Spirit up
   - Wrong item → **stumble**, Spirit down
4. Correct deliveries add a few seconds to the clock and light the town.
5. Clock hits zero → run ends, graded on **Score + Christmas Spirit %**.

## Controls

- **Driving:** momentum-based — accelerate, steer, drift (powerslide), jump.
- **Throwing:** gift on one input, coal on a *distinct* input. Light forward-cone aim
  assist toward the nearest beacon — not full auto-aim.
- **Camera:** 3D chase-cam.

## Scoring

- **One combined score.**
- Each correct delivery = base points × combo multiplier.
- Consecutive correct deliveries build the multiplier; a miss or wrong item breaks it.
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

- Rises with correct deliveries and combos; drops on stumbles and wrong throws; decays slowly.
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

- Fixed list of **8–12 houses** per run; only those carry beacons.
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
- **Realism-leaning night scene:** PBR materials, a small façade kit modeled on the
  Exchange District's brick style, warm windows, snowfall.
- **Christmas dressing** (our art layer, on top of real geometry): snow cover, strung lights,
  decorated trees, a **skating rink** in the town square/park.
- Bounded **playable zone**, chunked for fast browser load — a few hundred buildings.

## Art direction

- 3D chase-cam, cozy Christmas-night palette, silhouette-readable.
- Aesthetic bar: **"looks really nice"** — warm, inviting, festive.
- **Direction: cozy stylized realism** — look-dev verdict landed *between* the Stylized and
  Stylized Realism presets. Real PBR structure (materials, soft shadows, tone mapping,
  reflections) at a brighter, warmer, friendlier grade than the moody "Realistic" end:
  generous fill light, moderate bloom, saturated palette.
- Reference point: *Le Canal de Mémoire* — a real Paris street in plain Three.js, built
  from OSM + LiDAR heights + photo-informed façades. Realism here is a **content effort**,
  not a rendering trick.
- Why we can afford it: **night + snow + speed.** Darkness hides texture detail, snow
  covers surfaces, and the player passes buildings at speed instead of walking into them.
  No interiors in v1. A façade kit of ~10–20 archetypes (Exchange District brick,
  storefronts, houses) replaces hundreds of unique shops.
- Stylized remains the fallback performance mode on weak hardware.
- **Guardrail:** the mood must never hide the signals — beacons, kids, and roads stay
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
