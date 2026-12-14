# Santa Sleigh Delivery

*Working title — a browser game, no install, one click to play.*

You're Santa — one reindeer, one sleigh, one list, one clock. Drift through a snowy
Winnipeg at night, delivering gifts to the nice kids and coal to the naughty before
the shift ends.

- **Genre:** open-world arcade delivery racer (score-attack). Crazy Taxi's routing +
  Paperboy's throwing + Subway Surfers' forgiveness.
- **Platform:** web-native HTML5. Static hosting, no backend, no install.
- **Setting:** a real slice of downtown Winnipeg — the Exchange District and The Forks —
  built from OpenStreetMap data and dressed for Christmas.
- **Look:** 1930s festive cartoon noir — real streets rendered with cel shading, hand-inked
  outlines, a muted vintage Technicolor palette, and film grain.

## Status

**M1 in progress — "it drives":** a playable drivable slice on real Winnipeg streets
(accelerate / steer / drift / jump, chase cam). Delivery gameplay (beacons, gift/coal
throws, scoring, Christmas Spirit) arrives in M2. See `TECH.md` for the milestone plan.

## Make it your city

Santa Sleigh Delivery is meant to be remixed. Fork it, point your coding agent at it, and
swap in your own streets, landmarks and the little things only locals know. Then add your
city to **[Santa's Other Stops](https://harpreetsahota204.github.io/xmas_game/gallery.html)**,
the gallery of hometown versions. [docs/GALLERY.md](docs/GALLERY.md) explains how.

## Repository layout

```
game/       The Three.js game (Vite + TypeScript)
map/        Raw OpenStreetMap downloads (map/data/) and the original Python map scripts
lookdev/    Art-direction comparison page (Three.js style presets)
artifacts/  Build progress notes and QA evidence
DESIGN.md   Game design document
TECH.md     Technical plan
```

## Development

```bash
cd game
npm install
npm run dev        # local dev server
npm run build      # production build
```

Requires Node.js 18+.

## Data attribution

Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright),
available under the [Open Data Commons Open Database License](https://opendatacommons.org/licenses/odbl/).
The playable district is derived from OpenStreetMap and reproduced under the same terms.

## License

Santa Sleigh Delivery is source-available under the
[Business Source License 1.1](LICENSE), and **becomes open source under Apache 2.0 on
2029-12-14**.

In plain English, until then:

- **Yes:** fork it, remake it for your city, change anything, host it publicly, share it,
  and use it at home, at school, at a community event or at your company's holiday party.
- **No:** selling the game or your version of it, or charging people to play it, without
  the author's permission.

The 3D models, sound effects, music, font and map data aren't covered by this license.
They keep their own licenses, listed in [docs/ASSETS.md](docs/ASSETS.md), which also
says what forks may do with each. Contributions (gallery entries, fixes) are accepted
under the same license as the project.
