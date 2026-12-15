# City packs: make the game your city

> **Status: in progress.** This is the design contract the implementation is
> being built against (`game/src/city/CityPack.ts` is the source of truth for
> field names). Sections marked *(planned)* aren't wired up yet.

Everything that makes Santa Sleigh Delivery *Winnipeg* lives in a **city pack**:
one folder of data. Swap the pack and you have your own city, without touching
engine code. The Winnipeg pack is the worked example, and all of its hand-built
landmarks are a library you can reuse.

## Three ways to remix

| You want | What you do | Map work |
| --- | --- | --- |
| **Keep Winnipeg, add your spin.** Your own neon signs, props, landmarks, shop names. | New pack with `"extends": "winnipeg"`, list only your additions. | None |
| **Your streets, my buildings.** Your neighbourhood, reusing every façade, prop, set piece, and any Winnipeg landmark you like. | `npm run new-city`, then place set pieces and `winnipeg/…` landmarks where they fit. | One command |
| **Your streets, your landmarks.** Your city hall, your favourite diner, built your way. | As above, plus Tier 2 (.glb) or Tier 3 (code) landmarks. | One command |

The engine generates façades, shop windows, houses, lamp posts, trees, snow,
traffic and delivery stops from *any* OpenStreetMap slice. A pack only lists
what's specific to its city.

## Folder layout

```
game/public/cities/
  index.json            { "default": "winnipeg" }   ← a fork changes this line
  winnipeg/
    city.json           identity, spawn, landmarks, set pieces, signs (CityPack)
    map.json            processed OSM slice (built by npm run new-city)
    models/             optional .glb files
  <your-slug>/
    city.json
    map.json
game/src/cities/<slug>/ optional code-built (Tier 3) landmarks, registered by id
```

`?city=<slug>` in the URL overrides the default, so you can flip between packs in dev.

## Adding things, from easiest to hardest

- **Tier 0: signs (just data).** `neonSigns` puts your word in red neon on the
  rooftops (Winnipeg's are the HUMBUG signs), scattered or at exact spots.
  `shopChains` gives a local chain its own painted fascia, optionally with the
  giant spectacles over the door (Winnipeg's is Academy Optical).
- **Tier 1: kit props and set pieces (just data).** `props` places anything
  from the shared kit (`kit/christmas-tree`, …). `setPieces` drops in a
  Christmas market, a rink, Santa's stable or ice fishing.
- **Tier 1½: reuse a Winnipeg landmark (just data).** `landmarks` with
  `"model": "winnipeg/union-bank-tower"` stands the Union Bank Tower on any lot.
- **Tier 2: your own model.** Put a `.glb` in `models/` and reference it as `glb:<file>`.
- **Tier 3: code.** Build a landmark procedurally in `game/src/cities/<slug>/`
  the way `winnipeg/*` are built, register it, then place it as `<slug>/<id>`.

All positions are latitude/longitude, copied from any web map. Headings are
compass degrees (0 = north, 90 = east).

## Tools

- `npm run new-city -- --slug halifax --name Halifax --region "Nova Scotia, Canada" --center 44.6476,-63.5728`
  (run from `game/`) fetches OpenStreetMap for a square around the centre
  (`--size`, default 2000 m), builds `map.json` (streets, buildings, parks, and water
  including lakes and the sea), picks a spawn on the named
  street nearest the centre (or `--spawn <lat,lon>`), writes a starter
  `city.json` if there isn't one, and prints what to do next. `--from-raw`
  builds offline from a saved download. `--help` lists every option, and
  TECH.md ("Map pipeline") explains the size budget and the rules.
- *(planned)* `npm run check-city -- halifax` checks the pack: valid fields, everything
  inside the map, spawn on a road, models exist, map within the size budget,
  and the game boots with it.
- *(planned)* `npm run shot -- --city halifax --at "City Hall"` screenshots the game at a
  named landmark (or `--lat/--lon`) so you, or your agent, can see the result.
