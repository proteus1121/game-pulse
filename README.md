# Game Pulse

Live GA4 dashboard for my Firebase games: a static page on GitHub Pages and a
small server on Cloudflare Workers (`server/`, free plan). The page signs in with
Google once; the server reads the GA4 Data API and Admin API as the read-only
`ga4-reader` service account. Every GA4 property that account can read shows up
as a tab.

- "Почему удаляют": twice a day (by 12:00 and 19:00 Kyiv time) a free Workers AI model explains the removals of
  every game with at least 30 installs, or at once with the button. The text is about
  yesterday (removed on the day of the install, against the week before); a game with
  fewer than 100 installs that day gets 7 or 28 days. All percentages are computed by the
  server; a text with a number that isn't in the data is thrown away.
- Both kinds of tab open with who is playing now: a world map with day and
  night, switched between players by country and by time zone (`world.js`): vertical strips
  with the number of players in each, without countries. Countries with several
  time zones are split by the player's city (`cities.js`, data: GeoNames, CC BY 4.0);
  a player whose city GA4 doesn't tell is counted at the country's main city.
- "Все игры" (first tab): totals for the period (players per day, new, time in
  game, ads, purchases, review asks, removals) against the previous period, a
  table of games side by side (with day-1 / day-7 retention), players per day
  stacked by game and the top countries of all games together.
- A game tab: the same tiles, players per day (returning + new in one column),
  time in game per player, ads by type, purchases, reviews, the top countries,
  how fast players leave (days from install to removal, retention curve,
  dropped runs, crashes) and where they remove the game more often than usual:
  by game version, country, phone brand and Android version.
- The removal percentage everywhere is of new players: those who removed the
  game on the day of the install or the next one, out of those who installed on
  the same days (GA4 cohorts). The last two days are left out, they aren't over yet.
- Today's players, new players and time in game are compared with the same hours of
  yesterday, not with the whole day. GA4 needs about two hours to count an hour in full,
  so the last two are left out on both days (`ga4.js > LAG_HOURS`).
- Game tabs are ordered by players online right now.
- Own notes about games, with an optional reminder date (from that day on the note is
  shown at the top of the page), and an S / A / B / C / D rating table. Both are kept on
  the server (`server/src/mine.js`, D1), separately for every signed-in address.
- Periods: today, yesterday, 7 / 30 days, 3 / 6 months, a year. Longer than
  120 days is drawn by week (average per day).
- Only the events in `config.js > groups` are counted; `config.js > events`
  gives them (and a player's last actions) plain-words names.

### GA4 quota

GA4 gives each property about 14 000 tokens per hour for this Cloud project.
Every report here is small (one or two dimensions, day grain) and costs 1-2
tokens. Reports are kept in localStorage (`config.js > cache`: 10 min for
today / 7 days, 1 hour for older periods, 6 hours for retention), so a reload
or a tab switch asks GA4 nothing. Timers run only while the page is visible.
The header shows the tokens left; under 1 500 the page stops refreshing and
shows the saved copy, and on a 429 it shows the last saved data instead of an error.

Nothing in this repo is secret: the service account key, the session secret and
the list of allowed e-mails are secrets of the Worker.

## Setup

1. Google Cloud console, project `booma-balls`:
   - APIs: *Google Analytics Data API* and *Google Analytics Admin API* enabled.
   - *Credentials > OAuth client ID > Web application*. Authorized JavaScript
     origins: `https://<login>.github.io` and `http://localhost:8000`.
   - `ga4-reader` service account with Viewer access to the GA4 properties.
2. Server, in `server/`: `npx wrangler login`, `npx wrangler deploy`, then
   `npx wrangler secret put` for `GA_KEY` (the service account's JSON key),
   `SESSION_SECRET` (any long random string) and `ALLOWED_EMAILS` (comma
   separated). Client ID, allowed origins and the AI model are in `wrangler.toml`.
   Notes and ratings: `npx wrangler d1 create game-pulse`, its id goes to `wrangler.toml`,
   then `npx wrangler d1 execute game-pulse --remote --file schema.sql`.
   The server's address goes to `config.js > api`. Tests: `npm test`.
3. Repo settings > Pages > Deploy from branch `main`, folder `/ (root)`.

Local run: `python -m http.server 8000`, then open http://localhost:8000/.

## Notes

- Filters (developer's country, Play pre-launch robots) live in `config.js`.
- A game that starts sending a new ad / purchase / review event: add it to
  `config.js > groups`.
- A session lasts 180 days and is prolonged while the page is used. Removing an
  address from `ALLOWED_EMAILS` ends its sessions; changing `SESSION_SECRET` ends all.
- The free plan has no billing: over a daily limit Cloudflare answers with an
  error until midnight UTC. One AI text takes about 25 of the 10 000 daily neurons.
