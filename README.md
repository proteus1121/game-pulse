# Game Pulse

Live GA4 dashboard for my Firebase games, hosted on GitHub Pages. No backend:
the page signs in with Google (read-only `analytics.readonly`) and queries
the GA4 Data API and Admin API straight from the browser. Every GA4 property
the signed-in account can read shows up as a tab.

- "Все игры" (first tab): who is playing now in every game, totals for the
  period (players per day, new, time in game, ads, purchases, review asks,
  removals) against the previous period, a table of games side by side
  (with day-1 / day-7 retention), players per day stacked by game and the
  top countries of all games together.
- A game tab: playing now (by minute), the same tiles, players per day (with
  the previous period dashed), time in game per player, the top countries
  (players, new, time, removals), ads by type, purchases,
  reviews, how fast players leave (days from install to removal, retention
  curve, dropped runs, crashes) and why: the last 40 players who removed the
  game, with their play time, ads seen and the last things they did.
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

Nothing in this repo is secret. The numbers are only visible to a Google
account that has access to the GA4 properties.

## Setup

1. Google Cloud console, project `booma-balls`:
   - APIs: *Google Analytics Data API* and *Google Analytics Admin API* enabled.
   - *OAuth consent screen*: External, Testing; add yourself under Test users.
   - *Credentials > Create credentials > OAuth client ID > Web application*.
     Authorized JavaScript origins: `https://<login>.github.io` and, for local
     testing, `http://localhost:8000`.
2. Put the client ID into `config.js`.
3. Repo settings > Pages > Deploy from branch `main`, folder `/ (root)`.

Local run: `python -m http.server 8000`, then open http://localhost:8000/.

## Notes

- Filters (developer's country, Play pre-launch robots) live in `config.js`.
- A game that starts sending a new ad / purchase / review event: add it to
  `config.js > groups`.
- A Google token lasts an hour; after that the page shows "Войти снова".
  With the consent screen in Testing mode Google may also ask to sign in
  again after 7 days.
