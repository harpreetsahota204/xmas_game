# City packs: make the game your city

> **Status:** the pack format, the loader, the Winnipeg pack and the tools
> (`new-city`, `check-city`, `shot`) are live; the game boots from
> `game/public/cities/`. `game/src/city/CityPack.ts` is the source of truth
> for field names.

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
  from the shared kit (`kit/xmas-tree`, …). `setPieces` drops in a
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
- `npm run check-city -- halifax` checks the pack with the engine's own code:
  valid fields (including the pack it `extends`), `map.json` within the size
  budget, everything placed inside the map, known model ids, `glb:` files
  present, real .glb and under 5 MB, and the spawn within 30 m of a road. Then
  it boots the game with the pack in a headless browser and reports any console
  error or warning. It prints a ✅/⚠️/❌ list with a plain-words fix for each
  problem and exits 1 if anything is ❌. `--no-boot` skips the browser; `--json`
  prints the report as JSON (`{ slug, ok, counts, boot, items }`, each item
  `{ status, check, message, fix }`).
- `npm run shot -- --city halifax --at "City Hall"` saves a screenshot (HUD
  hidden) framing a landmark, matched by any part of its name in any case,
  inherited ones included. `--lat <lat> --lon <lon>` frames a spot instead and
  `--spawn` the start. `--view aerial` (the default for landmarks) is up high and
  pulled back; `--view street` (the default otherwise) is at eye height behind
  the sleigh. It prints the path: `game/artifacts/shots/<slug>-<target>.png`
  (gitignored) unless `--out <file.png>` says otherwise. Exits 1 if it couldn't
  take the shot.

  Both start their own copy of the game on a free port, so they work whether or
  not `npm run dev` is running. If the headless browser is missing, run
  `npx playwright install chromium` once.

## What the game does with your pack

- Anything placed outside the map (landmarks, props, set pieces, signs,
  pinned shops) is skipped with a console warning, never a crash. So is an
  unknown model.
- The spawn snaps to the nearest road point within 30 m. With no `heading`
  the sleigh faces along that road.
- A landmark with no `replaces` takes out the generic buildings whose
  footprint holds its lat/lon. New infill homes keep clear of landmarks and
  set pieces.
- A pinned neon sign stands on the roof of the building at its spot, or on
  posts on open ground. With no `heading` it faces out of the nearest wall
  (on a roof) or towards the nearest road.
- A pinned shop takes the painted storefront nearest its spot (within 30 m).
  The first chain gets the shop in the opening shot. Later chains keep off
  buildings an earlier chain took. Up to 5 chains.
- `?city=<slug>` naming a pack that doesn't exist shows the reason on the
  loading screen.

## Model ids

### `winnipeg/<id>`: Winnipeg's hand-built landmarks

Each is built in code (`game/src/world/Landmarks.ts`, registered by
`game/src/cities/winnipeg/`). Scale 1 is real size. The Hotel Fort Garry and
the Legislature bring festival grounds (market stalls, rinks, trees) with
them wherever you put them.

| id | Landmark |
| --- | --- |
| `cmhr` | Canadian Museum for Human Rights |
| `esplanade-riel` | Esplanade Riel |
| `union-bank-tower` | Union Bank Tower |
| `ashdown-warehouse` | J. H. Ashdown Warehouse |
| `pantages-playhouse` | Pantages Playhouse Theatre |
| `richardson-building` | Richardson Building |
| `bank-of-montreal` | Bank of Montreal (335 Main) |
| `union-station` | Winnipeg Union Station |
| `electric-railway-chambers` | Winnipeg Electric Railway Chambers |
| `confederation-building` | Confederation Building (457 Main) |
| `hotel-fort-garry` | Hotel Fort Garry |
| `manitoba-legislature` | Manitoba Legislative Building |
| `forks-market` | The Forks Market |
| `johnston-terminal` | Johnston Terminal |
| `st-boniface-cathedral` | Saint-Boniface Cathedral |

### `kit/<id>`: the shared prop kit

Scale 1 is the size the game already draws each prop at on its own streets
(a lamp post is about 3 m tall, whatever size the source model is).

`lamp-post`, `xmas-tree`, `pine`, `snowman`, `mailbox`, `market-stall`,
`snow-drift`, `ice-star`, `rink`, `elf-cottage`, `igloo-house`,
`reindeer-stable`, `north-pole-signpost`, `ice-block`,
`ice-fishing-hole-kit`, `nutcracker`, `realistic-snowman`, `display-sleigh`,
`snowmobile`, `hay-bale`, `snow-plow`, `sack`, `hex-tile`

### `glb:<file>`: your own models

Put the file in your pack's `models/` folder. Model it in metres, +Y up,
with its front facing +Z (glTF's forward). The game centres its footprint on
your lat/lon, stands its lowest point on the ground, and gives it a box
collider. Meshopt-compressed files load too. A file that fails to load is
skipped with a console warning.
