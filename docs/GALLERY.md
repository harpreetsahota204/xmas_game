# Santa's Other Stops: add your city to the gallery

**[Open the gallery →](https://harpreetsahota204.github.io/xmas_game/gallery.html)**

Santa Sleigh Delivery started as a snowy night in downtown Winnipeg, with the
HUMBUG signs, Academy Optical and the Forks all lit up for Christmas. The
gallery collects copies of the game that other people rebuilt for their own
hometowns. Each card links to a game the maker hosts themselves, so adding your
city costs nobody anything and you keep full control of your version.

## Before you add your city

1. **Your game is playable on the web.** Fork this repo, then in your fork go
   to *Settings → Pages* and set *Source* to **GitHub Actions**. Every push to
   `main` deploys to `https://<your-username>.github.io/<repo-name>/`. The
   workflow works out the sub-path from your repo name, so you don't need to
   change any config.
2. **It's your city.** You swapped in your own streets, landmarks or local
   touches. It can be small. One familiar corner done with love counts.
3. **It's ready for anyone to see.** A public fork can be seen by anyone, and
   so can the game it deploys. Keep private family details out of it: no
   children's names on real houses and no home address. Put those touches in a
   private copy just for your family.

## Option A: open a pull request (best if you or your coding agent use git)

1. Take a screenshot of your game: a moment that shows off your city, with the
   sleigh in frame. Save it as a **16:9 image, about 960×540, under 300 KB**,
   in `.jpg`, `.png` or `.webp`.
2. Start a fresh branch from **this repo's latest `main`**, not from your
   city's changes, so the pull request contains only your gallery card. Add
   the image as `game/public/gallery/<slug>.jpg` (or `.png` / `.webp`).
3. Add your entry to the end of `game/public/gallery/cities.json`:

   ```json
   {
     "slug": "st-johns",
     "city": "St. John's",
     "region": "Newfoundland, Canada",
     "madeBy": "The Pike family",
     "playUrl": "https://your-username.github.io/xmas_game/",
     "repoUrl": "https://github.com/your-username/xmas_game",
     "lookFor": ["Jellybean Row", "The view from Signal Hill"],
     "image": "st-johns.jpg"
   }
   ```

   | Field | What goes in it |
   | --- | --- |
   | `slug` | Lowercase letters, digits and hyphens. Unique, and your image's base name. |
   | `city`, `region` | How locals say it. 40 characters max each. |
   | `madeBy` | How you'd like to be credited: a name, a family or a handle. 40 max. |
   | `playUrl` | Your game's https link. |
   | `repoUrl` | Your fork's https link. |
   | `lookFor` | 1–3 things only a local would recognise, 60 characters max each. This is the best part of the card. |
   | `image` | The file name from step 2, without a folder. |

   Leave out `original`; it marks the Winnipeg game.

4. Check it: `cd game && npm install && npm run test:unit`. The gallery test
   lists anything that needs fixing. The same check runs on your pull request.
5. Open a pull request titled `gallery: add <your city>`.

### Doing this with a coding agent

Open your fork in your agent and paste:

> Add my city to the Santa's Other Stops gallery by following docs/GALLERY.md
> (Option A). Work on a new branch made from the upstream repo's `main`
> (github.com/harpreetsahota204/xmas_game), not from my city changes. My game is at `<playUrl>` and its source is at `<repoUrl>`.
> The screenshot is at `<path>`. Credit me as `<name>`. The local things to
> spot are: `<one>`, `<two>`, `<three>`. Resize the screenshot to fit the rules,
> run the unit tests, and open the pull request.

## Option B: fill in a form (no git needed)

1. [Open an "Add my city" issue](https://github.com/harpreetsahota204/xmas_game/issues/new?template=add-your-city.yml),
   fill in the fields and drag your screenshot into the Screenshot box. Any
   size is fine; the bot crops it to the card's 16:9 shape for you.
2. Within a few minutes a bot replies on your issue:
   - **Ready:** it links the pull request that adds your card. A maintainer
     checks that your link plays and merges it, and your issue closes by
     itself.
   - **Something to fix:** it lists what's missing or too long, in the
     form's own words.
3. To fix something or change your card, open the **···** menu at the top of
   your issue, choose **Edit**, and save. Every save runs the bot again: it
   updates its comment and the pull request, so there's no need to open a new
   issue.

The bot only accepts a screenshot uploaded into the issue itself, not a link
to an image on another site.

## What gets added

Cities are added if the link plays, the city is recognisably yours, and it's
family-friendly. December is busy, so please be patient. Cards appear the next
time the site deploys. To update or remove your card, open a pull request or
an issue.
