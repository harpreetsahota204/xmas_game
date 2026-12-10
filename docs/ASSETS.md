# Third-party assets

Every third-party asset in the game, where it came from, and its license. Keep
this file in sync with `game/assets/models.manifest.json`.

## 3D models

All models come from [Grab3D](https://grab3d.com) under **CC0 1.0** (public
domain): free to use, modify, and redistribute, no attribution required. We
credit them anyway.

Optimized copies live in `game/public/models/` and are regenerated with
`node game/scripts/build-models.mjs` (simplify → resize textures → WebP →
meshopt). Raw sources are cached in `game/assets/.cache/` (gitignored).

| Game id | Source model | Triangles (source → game) | Origin |
|---|---|---|---|
| `santa` | [Santa Claus (rigged)](https://grab3d.com/models/santa-claus/) | 300,000 → 20,000 | AI-assisted (Meshy image-to-3D + Meshy Auto-Rig, cleaned in Blender) |
| `sleigh` | [Sleigh](https://grab3d.com/models/sleigh/) | 24,992 → 12,005 | Procedural |
| `rudolph` | [Low-poly Deer](https://grab3d.com/models/low-poly-deer/) | 2,996 → 2,996 | AI-assisted |
| `gift` | [Gift Box](https://grab3d.com/models/gift-box/) | 4,394 → 1,628 | Procedural |
| `coal` | [Coal Pile](https://grab3d.com/models/coal-pile/) | 2,956 → 2,266 | Procedural |

### AI-content disclosure

Grab3D publishes provenance for each model. `santa` and `rudolph` are marked as
AI-assisted content. Store fronts that require AI disclosure (e.g. Steam) need
this noted.

## Map data

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright),
available under the [ODbL](https://opendatacommons.org/licenses/odbl/). The
attribution is shown in-game.
