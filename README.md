# Santa Sleigh Delivery

**[▶ Play it in your browser](https://harpreetsahota204.github.io/xmas_game/)**: no install, works on desktop and touch screens.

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

Playable: the full delivery loop (gift and coal throws, combos, the Christmas Spirit
meter, the shift clock and an end-of-shift grade) on real Winnipeg streets. See `TECH.md`
for the milestone plan.

Curious how it was built? [docs/BUILD_PROMPT.md](docs/BUILD_PROMPT.md) is the
self-contained brief a coding agent can follow to build the whole game from an empty repo.

## Make it your city

Santa Sleigh Delivery is meant to be remixed. Fork it, point your coding agent at it, and
swap in your own streets, landmarks and the little things only locals know. Then add your
city to **[Santa's Other Stops](https://harpreetsahota204.github.io/xmas_game/gallery.html)**,
the gallery of hometown versions. [docs/GALLERY.md](docs/GALLERY.md) explains how.

Using a coding agent? Point it at this repo: [AGENTS.md](AGENTS.md) walks it through
interviewing you about your city and building it with you. The details are in
[docs/CITY_PACKS.md](docs/CITY_PACKS.md).

## Repository layout

```
game/       The Three.js game (Vite + TypeScript)
map/        Raw OpenStreetMap downloads (map/data/) and the original Python map scripts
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

Requires Node.js 22+.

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
