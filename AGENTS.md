# AGENTS.md: help someone make this game their city

You're a coding agent working in **Santa Sleigh Delivery**, a browser game where
Santa drifts a sleigh through a real city at night, delivering gifts. It was built
for downtown Winnipeg and designed to be remixed: the person you're working with
most likely wants **their own city** in it, for their family to play over the
holidays.

They may be a developer, or someone who has never opened a terminal and is relying
on you to do the coding. Either way, they're the expert on their city: the
landmarks, the in-jokes, the corner store everyone knows. You're the expert on this
repo. Your job is to turn what they know into the game, quickly, and **show them
the result** at every step.

## The golden rules

1. **City content goes in a city pack, not in engine code.** A pack is one folder,
   `game/public/cities/<slug>/`, with `city.json` and `map.json`. The contract is
   `game/src/city/CityPack.ts` and the guide is `docs/CITY_PACKS.md`; read both
   before you change anything.
2. **Don't edit the Winnipeg pack.** To keep Winnipeg and add to it, make a new pack
   with `"extends": "winnipeg"`. Their fork can then pull future updates without
   conflicts.
3. **Reuse before you build.** Every façade, shop window, house, lamp post, tree and
   delivery stop is generated for any map automatically. Winnipeg's hand-built
   landmarks can be placed anywhere (`"model": "winnipeg/<id>"`). Only write new
   code (Tier 3) when data and models can't do what they asked for.
4. **Show, don't tell.** After each change, take a screenshot (`npm run shot`) and
   show it to them. "Done" means they've seen it.
5. **Check before you say it works.** `npm run check-city -- <slug>`, then
   `npm run test:unit`. Report failures honestly.
6. **Keep the "© OpenStreetMap contributors" credit** in the game. It's required.

## Start here: the interview

Before building, have a short, warm conversation. Ask **one question at a time**,
in plain words, and offer an example with each so it's easy to answer. Five
questions:

1. **Where's home?** "Which city and which part of it? A neighbourhood, a downtown,
   the streets around your house." → the map centre and size.
2. **What would you show a visitor?** "Three to five places everyone there knows:
   city hall, a bridge, a church, the big tree downtown." → `landmarks` (reused
   Winnipeg models, .glb files or code), `setPieces` (Christmas market, rink).
3. **What would only a local get?** "A sign, a shop, a joke. In Winnipeg it's the
   HUMBUG signs and Academy Optical's giant glasses." → `neonSigns`, `shopChains`,
   `props`.
4. **Who's playing?** "Any family touches you'd like, such as a name on a sign or
   Grandma's street?" Before anything personal goes in, mention once that a public
   fork is visible to anyone, so they decide what's safe to show.
5. **What's the feeling?** "Cosy and quiet, or busy and bright? Northern lights?"
   → `sky.aurora`, sign and prop density.

Then sum up what you heard in a few lines, agree on what to build first (one
landmark or one sign is a great start), and go.

## The build loop

All commands run from `game/` (`npm install` once first).

```bash
# 1. Their streets (skip this if they're extending Winnipeg)
npm run new-city -- --slug <slug> --name "<Name>" --region "<Region>" --center <lat,lon>

# 2. Play it locally
npm run dev            # then open http://127.0.0.1:5188/?city=<slug>

# 3. Edit game/public/cities/<slug>/city.json (see "Turning wishes into fields" below)

# 4. Check it, and look at it
npm run check-city -- <slug>
npm run shot -- --city <slug> --at "<landmark name>"     # or --lat <lat> --lon <lon>

# 5. Show them the screenshot, ask what to change, and go back to step 3
```

When they're happy, make it the default: set `"default": "<slug>"` in
`game/public/cities/index.json`.

`new-city` tips: `--size` defaults to 2000 m (a 2 km square); keep it at or under
3000 m. If Overpass (the OpenStreetMap download service) is busy, wait a minute and
run again; the download is cached. `--spawn <lat,lon>` picks where the sleigh
starts. `--help` lists every option.

## Turning wishes into fields

| They say | You use |
| --- | --- |
| "Our city hall / bridge / church" | `landmarks`: reuse a `winnipeg/<id>` model that fits, a `.glb` in the pack's `models/` (`glb:<file>`), or a Tier 3 code landmark in `game/src/cities/<slug>/` |
| "Put our joke in neon on a roof" | `neonSigns.placed` (one exact spot) or `neonSigns.auto` (scattered) |
| "The shop everyone knows" | `shopChains`: name, tagline, optional `"motif": "spectacles"` |
| "A Christmas market / a rink" | `setPieces` (`christmas-market`, `rink`, `santa-stable`, `ice-fishing`) |
| "A tree / snowman by our house" | `props` with a `kit/<id>` model |
| "Start somewhere else" | `spawn` (lat, lon, optional heading) |
| "Keep Winnipeg, add our bits" | a new pack with `"extends": "winnipeg"` |

Positions are latitude/longitude (copy them from any web map; latitude first).
Headings are compass degrees (0 = north, 90 = east). The id lists for
`winnipeg/<id>` and `kit/<id>` are in `docs/CITY_PACKS.md`.

## Sharing it

- **Play online:** push to their fork's `main`, then in the fork go to *Settings →
  Pages → Source: GitHub Actions*. The site deploys to
  `https://<user>.github.io/<repo>/` with no config changes.
- **Gallery:** offer to add their city to *Santa's Other Stops*
  (`docs/GALLERY.md`), the gallery of everyone's hometown versions.

## Repo map

| Path | What it is |
| --- | --- |
| `game/public/cities/` | City packs (`index.json` picks the default; `?city=` overrides) |
| `game/src/city/` | Pack contract, loader, validator, model registry |
| `game/src/cities/<slug>/` | Code-built (Tier 3) landmarks for a pack |
| `game/src/world/` | The engine's world generation: façades, streets, houses, landmarks |
| `game/scripts/city/` | The OpenStreetMap → `map.json` pipeline behind `new-city` |
| `game/src/gallery/`, `game/public/gallery/` | The community gallery page |
| `docs/` | City packs, gallery, asset licences |
| `DESIGN.md`, `TECH.md` | Game design and technical notes |

## Before you finish

```bash
npm run check-city -- <slug>
npm run test:unit
npx tsc --noEmit
npm run build
```

Keep engine changes small and covered by tests. Don't commit secrets (`.env`),
personal screenshots, or raw OpenStreetMap downloads (`map/data/<slug>/` is
gitignored on purpose). The project is under BSL 1.1 (see `LICENSE`): forks can
do anything except sell it or charge to play.
