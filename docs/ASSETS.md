# Third-party assets

Every third-party asset in the game, where it came from, and its license. Keep
this file in sync with `game/assets/models.manifest.json`.

These assets are **not** covered by the project's [LICENSE](../LICENSE) (BSL 1.1);
each keeps its own license below.

## What a fork can reuse

| Asset group | License | In your own city version |
| --- | --- | --- |
| Code, game design, hand-built landmarks, shop-interior atlas | BSL 1.1 → Apache 2.0 on 2029-12-14 ([LICENSE](../LICENSE)) | Reuse and change freely; don't sell it or charge to play. |
| 3D models (`game/public/models/`) | CC0 1.0 | Reuse freely. Crediting is kind, not required. |
| Bell sound effects (`game/public/sfx/`) | CC0 1.0 | Reuse freely. |
| Font, Mountains of Christmas (`game/public/fonts/`) | Apache-2.0 | Reuse; keep its license file next to it. |
| Music (`game/public/music/`) | Pixabay Content License | Fine to keep playing in your fork. Don't pull the tracks out and redistribute them as music on their own. |
| Map data (every `map.json`) | ODbL, © OpenStreetMap contributors | Keep the in-game "© OpenStreetMap contributors" credit. Map data built from your own OSM slice is under ODbL too. |

## 3D models

All models are **CC0 1.0** (public domain): free to use, modify, and
redistribute, no attribution required. We credit them anyway. Most come from
[Grab3D](https://grab3d.com); Rudolph is Quaternius's rigged, animated Stag
(via [Poly Pizza](https://poly.pizza)), because no Grab3D deer is rigged.

Optimized copies live in `game/public/models/` and are regenerated with
`node game/scripts/build-models.mjs` (simplify → resize textures → WebP →
meshopt). Raw sources are cached in `game/assets/.cache/` (gitignored); a
pre-seeded copy there (e.g. from the repo-root `glbs/` folder) is used instead
of downloading. Per-model manifest options: `simplifyError` (meshopt error
budget), `simplifyFlags` (`Permissive`/`Prune`: UV-weighted simplification
that can cross texture seams), `simplifyKeepNodes` (nodes left unsimplified,
e.g. the cottage's window panels), `dropNodes` (strip interior/glass nodes) and
`lods` (extra `<id>-<suffix>.glb` levels of detail).

| Game id | Source model | Game triangles | Use | Origin |
|---|---|---|---|---|
| `sleigh` | [Sleigh](https://grab3d.com/models/vehicles/sleigh/) | ≤ 12,000 | Hero: sleigh | Procedural |
| `rudolph` | [Stag](https://poly.pizza/m/tQdzbZ1Cmw) by Quaternius (Ultimate Animated Animal Pack) | ≤ 6,000 | Hero: Rudolph (Gallop, Gallop_Jump, Walk, Idle clips) | Hand-modelled, rigged |
| `santa` | [Santa Claus](https://grab3d.com/models/characters/santa-claus/) | ≤ 20,000 | Hero: Santa | AI-assisted |
| `gift` | [Gift Box](https://grab3d.com/models/props/gift-box/) | ≤ 1,500 | Throwable (M2) | Procedural |
| `coal` | [Coal Pile](https://grab3d.com/models/props/coal-pile/) | ≤ 1,000 | Throwable (M2) | Procedural |
| `rink` | [Ice Skating Rink](https://grab3d.com/models/sports/ice-skating-rink/) | ≤ 15,000 | The Forks river-rink centrepiece | Procedural |
| `kid` | [Kid In Snowsuit](https://grab3d.com/models/characters/kid-in-snowsuit/) | ≤ 5,000 | A kid on each delivery doorstep (walk/run clips): waits, celebrates a right delivery, sulks at a wrong one | AI-assisted (Meshy auto-rig) |
| `lamp-post` (+ `lamp-post-lod1`) | [Christmas Lamp Post](https://grab3d.com/models/city/christmas-lamp-post/) | ≤ 3,000 (LOD1 ≤ 710) | Street lamps (instanced) | Procedural |
| `string-lights` | [Christmas Lights](https://grab3d.com/models/furniture/christmas-lights/) | ≤ 2,000 | Lights strung across streets | Procedural |
| `xmas-tree` (+ `xmas-tree-lod1`) | [Christmas Tree](https://grab3d.com/models/nature/christmas-tree/) | ≤ 6,000 (LOD1 ≤ 1,200) | Decorated trees in squares | Procedural |
| `pine` (+ `pine-lod1`) | [Snowy Pine Tree](https://grab3d.com/models/nature/snowy-pine-tree/) | ≤ 4,000 (LOD1 ≤ 900) | Park and street-verge pines (instanced; LOD1 is the mid ring) | Procedural |
| `snowman` (+ `snowman-lod1`) | [Snowman](https://grab3d.com/models/props/snowman/) | ≤ 4,000 (LOD1 ≤ 800) | Yard and park dressing | Procedural |
| `mailbox` (+ `mailbox-lod1`) | [Christmas Mailbox](https://grab3d.com/models/props/christmas-mailbox/) | ≤ 3,000 (LOD1 ≤ 600) | Street furniture / possible delivery target | Procedural |
| `market-stall` | [Christmas Market Stall](https://grab3d.com/models/buildings/christmas-market-stall/) | ≤ 8,000 | Old Market Square Christmas market | Procedural |
| `snow-drift` | [Snow Drift](https://grab3d.com/models/nature/snow-drift/) | ≤ 2,000 | Bounceable obstacles and dressing | Procedural |
| `snow-plow` | [Snow Plow](https://grab3d.com/models/vehicles/snow-plow/) | ≤ 6,000 | Parked plows at residential kerbs (moving hazard later) | Procedural |
| `ice-star` | [Ice Sculpture Star](https://grab3d.com/models/props/ice-sculpture-star/) | ≤ 3,000 | Landmark ice sculpture | Procedural |
| `sack` | [Santa Sack Presents](https://grab3d.com/models/props/santa-sack-presents/) | ≤ 2,000 | Gift sacks at the stables and market clusters (instanced; breakable: bursts into gifts) | AI-assisted |
| `elf-cottage` (+ `elf-cottage-lod1`) | [Elf Cottage](https://grab3d.com/models/buildings/elf-cottage/) | ≤ 4,800 (LOD1 ≤ 1,500) | Houses on small OSM residential lots and infill homes on open frontage (per-house wall paint, lit windows) | Procedural |
| `igloo-house` | [Igloo House](https://grab3d.com/models/buildings/igloo-house/) | ≤ 3,200 | Park igloos | Procedural |
| `reindeer-stable` | [Reindeer Stable](https://grab3d.com/models/buildings/reindeer-stable/) | ≤ 7,400 | Santa's stable corner at The Forks | Procedural |
| `north-pole-signpost` | [North Pole Signpost](https://grab3d.com/models/props/north-pole-signpost/) | ≤ 2,500 | Signpost on the spawn street | Procedural |
| `ice-block` | [Ice Block](https://grab3d.com/models/nature/ice-block/) | ≤ 500 | Cut ice beside the river fishing holes | Procedural |
| `ice-fishing-hole-kit` | [Ice Fishing Hole Kit](https://grab3d.com/models/sports/ice-fishing-hole-kit/) | ≤ 1,500 | Ice-fishing spots on the frozen river | Procedural |
| `hay-bale` | [Snowy Hay Bale](https://grab3d.com/models/props/snowy-hay-bale/) | ≤ 1,500 | Hay at the reindeer stable | Procedural |
| `snowmobile` (+ `snowmobile-lod1`) | [Snowmobile](https://grab3d.com/models/vehicles/snowmobile/) | ≤ 2,700 (LOD1 ≤ 600) | Parked at residential kerbs | Procedural |
| `nutcracker` (+ `nutcracker-lod1`) | [Realistic Nutcracker](https://grab3d.com/models/toys/realistic-nutcracker/) | ≤ 6,000 (LOD1 ≤ 1,000) | Guards flanking the Old Market Square tree | AI-assisted |
| `realistic-snowman` (+ `realistic-snowman-lod1`) | [Realistic Snowman](https://grab3d.com/models/props/realistic-snowman/) | ≤ 5,000 (LOD1 ≤ 1,600) | Park snowmen | AI-assisted |
| `display-sleigh` | [Realistic Santa Sleigh](https://grab3d.com/models/vehicles/realistic-santa-sleigh/) | ≤ 10,000 | Display sleigh at the stable | AI-assisted |
| `yeti` (+ `yeti-lod1`) | [Yeti (rigged)](https://grab3d.com/models/creatures/yeti/) | ≤ 10,000 (LOD1 ≤ 4,000) | Yetis walking park loops (walk clip); LOD1 is posed and baked at load into the snowmobile riders | AI-assisted (Meshy auto-rig) |
| `workshop-santa` | [Santa Claus Workshop (rigged)](https://grab3d.com/dl/santa-claus-workshop-rigged/santa-claus-workshop-rigged.glb) | ≤ 8,000 | Mall Santa strolling round the Old Market Square tree (walk clip); also posed and baked at load onto a snowmobile, sooted, as Bad Santa | AI-assisted (Meshy image-to-3D + auto-rig) |
| `hex-tile` | [Hex Tile Snow](https://grab3d.com/dl/hex-tile-snow/hex-tile-snow.glb) | ≤ 300 | Snow-crusted ice patches on the rivers round The Forks (instanced, flattened at load) | Procedural |

### AI-content disclosure

Grab3D publishes provenance for each model. Models marked AI-assisted in the
table above are flagged as AI-generated content by Grab3D. Store fronts that require AI disclosure (e.g. Steam) need
this noted.

## Sound effects

All bell sounds are studio recordings from **[VSCO 2: Community Edition](https://github.com/sgossner/VSCO-2-CE)**
by Versilian Studios, **CC0 1.0** (public domain). Processed copies live in
`game/public/sfx/` and are regenerated with `node game/scripts/build-sounds.mjs`
(requires ffmpeg): trim lead-in silence → cap length with a fade → mono →
peak-normalize → MP3. Sources are cached in `game/assets/.cache/audio/`
(gitignored). Cue ↔ take mapping lives in `game/assets/sounds.manifest.json`.

| Cue | Use | Source takes (VSCO-2-CE `Miscellania Raw/Misc 2/`) |
|---|---|---|
| `ride` | Harness bells while driving (~30 BPM) | `sleighbell1_hit_1`, `_hit_2`, `_hit_3`, `_hit_quiet` |
| `stunt1` | Nice stunt | `sleighbell2_hit_1`, `sleighbell2_hit_2` |
| `stunt2` | Great stunt | `sleighbell2_hit_loud`, `sleighbell1_hit_loud_1` |
| `stunt3` | Santa-stic stunt | `sleighbell1_shake1` |
| `best` | Notable new best | `sleighbell2_shake1` |
| `rattle` | Hard wall hit | `sleighbell1_hit_loud_2` |

The wall-hit thud is synthesized at runtime (Web Audio), not a recording.

## Music

18 Christmas tracks from **[Pixabay](https://pixabay.com/music/)** under the
[Pixabay Content License](https://pixabay.com/service/license-summary/): free to use,
including commercially, no attribution required — credited in-game anyway ("Now playing"
card and the pause screen's Music credits). One track is picked at random per shift.

- Raw downloads live in the repo-root `music/` folder (gitignored);
  `node game/scripts/build-music.mjs` re-encodes them to 112 kbps in `game/public/music/`.
- Credits (title, artist, Pixabay id) are in `game/assets/music.manifest.json`; titles and
  artists were derived from Pixabay's `artist-title-ID.mp3` file names and corrected by hand.
- **The encoded MP3s are committed** (`game/public/music/*.mp3`) so the GitHub Pages
  build ships the soundtrack; the repo owner confirmed on 2026-12-14 that they are clear
  to redistribute here.

## Textures

| Texture | Files | Origin | Licence | Use |
|---|---|---|---|---|
| Shop interiors atlas (16 rooms, 4×4) | `game/public/textures/shops/shop-interiors-{2048,1024}.webp` | Our own renders (no image generation): baked in-engine on 2026-12-11 by `node game/scripts/bake-shop-interiors.mjs <dev-server-url>` (rooms in `game/src/tools/shopBake/`, rendered through the game's toon materials and `CartoonNoirPipeline` ink pass, dressed with the CC0 `gift`, `xmas-tree`, `nutcracker`, `pine` and `ice-star` models above; `nutcracker` is one of the AI-assisted models flagged in the disclosure below), packed by `game/scripts/build-shop-atlas.mjs` (`game/assets/shop-interiors.manifest.json`). The 4096² source sheet stays in `game/assets/.cache/shops/` (gitignored). | Project-owned | Interior-mapped shop windows on one-storey shopfronts, drawn by [three-fenestra](https://www.npmjs.com/package/three-fenestra) (MIT) |

## Fonts

| Font | Files | Licence | Use |
|---|---|---|---|
| [Mountains of Christmas](https://fonts.google.com/specimen/Mountains+of+Christmas) by Tyler Finck (Sideshow) | `game/public/fonts/mountains-of-christmas-{400,700}.woff2` (Google Fonts latin subset, self-hosted) | Apache-2.0 (`game/public/fonts/LICENSE-mountains-of-christmas.txt`) | Display lettering: titles, results, banners, HUD labels, landmark signs. Numbers and small text stay on the system UI face for legibility. |

## Map data

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright),
available under the [ODbL](https://opendatacommons.org/licenses/odbl/). The
attribution is shown in-game.
