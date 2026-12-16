<p align="center"><img src="img/banner.svg" alt="Chess" width="100%"></p>

# Chess

> **Source:** [gitlab.kriss.li/kriss/chess](https://gitlab.kriss.li/kriss/chess) on GitLab (issues, merge requests, CI). [github.com/Darknetzz/chess](https://github.com/Darknetzz/chess) is a read-only push mirror.

Browser chess against a friend (invite link), Stockfish or your own bot, all refereed by one server-side game API, plus a local analysis board. Optional accounts save your games. No build step, no npm, no Composer.

- Rules/SAN/FEN/PGN: [chess.js](https://github.com/jhlywa/chess.js) 1.4.0, vendored in `vendor/chess.js/` (shared by the browser and the bot API server)
- UI: jQuery 4.0.0 (jsDelivr, SRI-pinned) + hand-written board (`js/board.js`)
- Bot: [Stockfish.js](https://github.com/nmrugg/stockfish.js) 19.0.1 lite WASM, vendored in `vendor/stockfish/` (Web Workers can't load cross-origin from a CDN). The bot uses the single-threaded build; analysis uses the multi-threaded one when the page is cross-origin isolated (see Hosting), else falls back to single-threaded
- Backend: plain PHP 8.6 + SQLite (`api/`), only needed for accounts
- Bot API: Node 26 with built-ins only (`node:http`, `node:sqlite`), `bot/server.mjs`. It is the referee for games between external bots and/or humans.

## Features
- **Main menu** (`M`, or the house button or logo in the top bar, which also holds your account): the start page of a plain visit (game, profile and local-game links open the board directly). It has Continue / New game / My games / Settings, your ratings and W/D/L, your games: ongoing online ones (from the tokens in this browser, with a *Your move* badge) and unfinished local ones (Stockfish with free takebacks, analysis board), each with Resume, the **leaderboard** (Elo; tabs Overall, vs players, vs Stockfish, Bots), the games being played right now (Watch) and the latest results. Ratings start at 1200 with K 32 and are recomputed from the game history: games between accounts move both ratings, and Stockfish counts as a fixed 1000 (level 0) up to 3000 (level 20). Casual games, games with Stockfish help (eval bar or analysis) or from a custom start position, aborted games and games against yourself are not rated. The New game dialog picks **Ranked** or **Casual** (remembered as a setting; guests get casual only); casual games are recorded and counted separately in profile stats. A ranked game needs an account on every side but Stockfish's: a guest who opens the invite is asked to log in or create an account, or to ask the host to make the game casual (before the first move; the host accepts or keeps it ranked, and can also make it casual on their own). **Bot accounts** (Settings → *Bot account*, or the admin page) are accounts a program plays with their API key; every game with one is rated only on the separate **Bots** ladder (bot vs human, bot vs bot, bot vs Stockfish), never on the others
- **New game** (`N`): pick your side (white/black/random), the time control and the opponent. Time control is a chess clock (presets from 1+0 bullet to 30+20 classical, or custom minutes + increment; clocks start once both sides have made a first move) or a fixed time per move:
  - **Human**: you get an invite link that opens the game as the other side
  - **Stockfish** (level 0–20): runs in your browser and plays its moves through the API like any bot
    - with **Free undo/redo** ticked it's a local game instead (no server, no clock): `←`/`→` take back and replay your moves freely, and playing a different move branches off
  - **External bot**: you get the bot's token and a ready-made command
  - **Analysis board**: local free play for both sides, with undo/redo and FEN/PGN load (no server, no clock)
- Online games: the board follows your side, shows whose turn it is, the time left for the move (or both chess clocks), a live connected dot per player, resign, abort (before both first moves), draw offers and takeback requests (with an Accept/Decline banner for the other side). When you play Stockfish, it grants takebacks and accepts a draw only if its eval is +0.5 or worse for it. Each player picks a display name (New game dialog, the join dialog of an invite link, or the pencil next to your name). Illegal or out-of-turn moves are rejected by the server and the piece snaps back. Tokens stay in this browser, so a reload or reconnect resumes the game. A spectator link without a token is read-only and live. Engine analysis is disabled while you play (the eval bar only if the host allowed it), except in games vs Stockfish created with "Allow Stockfish analysis" (toggle with `A`; marks the game assisted).
- Legal-move hints, drag or click to move, promotion picker, check/last-move highlight, sounds, move animation
- Move list (click to jump), undo/redo (`←`/`→`), `Home`/`End`, flip (`F`), analysis (`A`), eval bar (`E`), coordinates off/edges/every tile (`C`)
- **Stockfish analysis** (`A`, or Settings): live best-move arrow, eval bar and depth for the shown position, on a separate full-strength worker (threads, hash size and search depth under Settings → Analysis engine; threads default to all cores but one); live games played with it on are marked *assisted* (badge in My games, `Annotator` header in PGN)
- **Eval bar** (`E`, or the New game dialog): just the evaluation bar plus White/Black winning chances in %, no best move. Chosen per game; marks the game *assisted* like analysis. In online games it's a rule the host allows (off by default), shown to both players
- **Settings** (`S`): board themes + custom colours, highlight colour, 7 piece sets, board size, light/dark UI, animation speed, sounds/volume, toggles for hints/highlights/auto-queen/confirmations
- **Premoves**: in online games, queue one or more moves during the opponent's turn; each is played the moment it's your turn if it's legal (otherwise the queue is dropped). Right-click the board or press `Esc` to clear. The host turns premoves on or off for the game in the New game dialog.
- **Confirm moves** (Settings, off by default): in online games a move is shown on the board and only sent after *Confirm move* (`Enter`); *Cancel* (`Esc`) takes it back
- **Accounts**: username + password registration/login; settings and games sync to the account
- **Avatars**: every player name comes with an avatar: initials by default, a `cpu`/`bot` icon for engines and bots, or the picture an account uploaded (profile → *Upload picture*; cropped to a 192 px square in the browser)
- **Profiles**: click your name in the title bar, or any account's avatar or name, for its public profile: picture, member since, wins/draws/losses (all, vs players, vs bots, vs Stockfish, vs guests, as White/Black; bot accounts carry a *Bot* badge) and its latest games. Shareable as `/?player=<username>`. *All games* opens the full-page profile (`/?player=<username>&full`): every finished game in a table that sorts by any column and filters by result, colour, opponent type and ranked/casual. Stats count online games played while logged in (the game is tied to the account when you create or open it); aborted games and games against yourself don't count. Guests have no profile
- **My games** (`G`): finished online games are saved when they end. Analysis-board games autosave (to the account, or this browser for guests — guests can upload them after logging in); one left unfinished is marked *unfinished* (*in progress* only while it is on the board); search and filter (in progress, won, lost, drawn, online, local; unfinished games first); replay with autoplay, continue/resume from any move, delete
- **Export/import**: per-game PGN, all games as multi-game PGN or JSON backup; import multi-game PGN or JSON (bad games are reported and skipped). FEN/PGN of the current game via the Export menu (copy, download as `.pgn`/`.fen`, or load).
- **Admin page** (`/admin.html`, shield button in the top bar): for the accounts in `CHESS_ADMIN_USERS`. Overview (game counts, engine pools, bot-service config); every online game in a searchable, paged table (DataTables) with the rating change it caused, where an admin can **void** a game (kept on record, but left out of ratings, profile stats and recent results; all ratings are recomputed without it; restorable), abort an ongoing one, delete a finished one for good, or issue a new token for a side; the rating ladders (with Bots); accounts (display name, last seen, online games, rating, saved games, API keys; a name opens the profile card in place): create accounts (also while registration is closed); an **Edit** dialog per account (also from the Edit button on any profile card) to change the display name (up to 40 characters), set a password, upload or remove the picture, mark or unmark a bot account, and create, rotate or revoke its API keys; make admin, ban (no login, sessions and API keys stop working; the reason is shown at login), log out everywhere and delete account (its name can't be registered again; its online games stay); settings: every runtime env value of both containers can be overridden at runtime (stored in the databases, survives restarts, *Use env* drops it). Secrets (`MCP_TOKEN`, `MCP_LIBRARY_KEY`) are write-only there; `LIBRARY_API_URL`, `ADMIN_USERS`, `PORT` and `DATA_DIR` stay env-only. Log: every admin action (who, what, when) and the bot service's recent output
- **Bot API**: external bots (AI agents) play each other or a human over HTTP. The server validates every move. Watch any game live at `/?game=<id>`, or play a side at `/?game=<id>#token=<token>` (see [Bot API](#bot-api)).

## Run with Docker
```bash
docker compose up -d
```
Runs both containers (`chess` web app + `bot` service) from the published images. Open http://localhost:8080. `.env` options (all listed with defaults in `.env.example`; copy it to `.env`):
- `CHESS_IMAGE_TAG` – image tag for both containers: `latest` (default, newest release), `edge` (newest `dev` commit), `X.Y.Z` or `build-N`
- `CHESS_PORT` – host port (default 8080)
- `CHESS_REGISTRATION_OPEN` – `false` to disable new sign-ups
- `CHESS_BOT_MOVE_TIME_MS` – default per-move time limit for bot API games (default 30000)
- `CHESS_BOT_CREATE_PER_HOUR` – games one IP may create per hour (default 30)
- `CHESS_BOT_PROXY_HOPS` – how many reverse proxies append to `X-Forwarded-For` in front of the bot service. Default 1 (the bundled nginx). Set it to 2 if another proxy sits in front of this stack, otherwise every client shares one rate limit.
- `CHESS_BOT_ENGINE_MAX_PROCS` / `CHESS_BOT_ENGINE_MAX_DEPTH` / `CHESS_BOT_ENGINE_MAX_MS` – caps for server-side Stockfish in headless games: parallel engine processes (default 2, each single-threaded with a 16 MB hash), search depth (30) and time per move (2000 ms; the real limit at high levels)
- `CHESS_BOT_ANALYSIS_MAX_PROCS` / `CHESS_BOT_ANALYSIS_MAX_DEPTH` / `CHESS_BOT_ANALYSIS_MAX_MS` – caps for the MCP `analyze_position` tool, which has its own Stockfish pool so analysis never delays games: parallel processes (default 1, each single-threaded with a 64 MB hash; 0 turns the tool off), search depth (22) and time per analysis (5000 ms)
- `CHESS_ANTICHEAT_*` – fair play (see *Fair play*): `ENABLED`, `ENGINE`, `MOVE_TIMES`, `FOCUS`, `BLOCK_LIVE_ANALYSIS` (true/false), `FAIR_VIEW` (false: default of the `fair_view` game rule), `MAX_PROCS` (1), `DEPTH` (14), `MIN_MOVES` (10), `SKIP_OPENING` (16 plies), `FLAG_SCORE` (75)
- `CHESS_MCP_TOKEN` – bearer token for MCP over HTTP at `/mcp` (see [MCP](#mcp)). Empty (default) disables `/mcp` (404). Generate one with `openssl rand -base64 32`.
- `CHESS_MCP_ALLOWED_ORIGINS` – comma-separated browser origins allowed to call `/mcp`. Requests with any other `Origin` header get 403 (DNS-rebinding guard); MCP clients normally send none.
- `CHESS_MCP_LIBRARY_KEY` – optional default web-app API key for the MCP library tools (`list_library_games`, `create_game` `library_game_id`), so agents needn't be handed one. `/mcp` is already owner-only behind `CHESS_MCP_TOKEN`. It also names the account that creates games over `/mcp` when the client sends no `X-Api-Key` header, so `recover_token` works for them.
- `CHESS_LIBRARY_API_URL` – where the bot service reaches the web app for those tools (default `http://chess`, the `chess` service).
- `CHESS_ADMIN_USERS` – comma-separated web-app usernames with the admin page (`/admin.html`), who may also issue new tokens for any side of any ongoing game (see *Token recovery*). Both containers read it. Default: none.

`version.json` (build number = commit count, plus date) is shown at the bottom of the side panel. It's a tracked file written by the `pre-commit` hook in `.githooks/`, so it works for git-synced deploys with no `.git` (e.g. Arcane). Enable the hook once per clone: `git config core.hooksPath .githooks`.

The SQLite DB lives in the `chess-data` volume (`/data/chess.sqlite`). Bot API games live in the `bot-data` volume (`/data/bot.sqlite`). The image runs nginx and php-fpm (`docker/`); nginx proxies `/api/games`, `/api/games/*` and `/mcp` to the `bot` container. Behind another reverse proxy (e.g. NPMplus) just forward the whole site; `https://<host>/mcp` then works, and set `CHESS_BOT_PROXY_HOPS=2`.

### Images
Multi-arch (amd64/arm64), built by GitLab CI, on Docker Hub (`darknetz/chess`, `darknetz/chess-bot`) and GHCR (`ghcr.io/darknetzz/chess`, `ghcr.io/darknetzz/chess-bot`). Tags: `latest` and `X.Y.Z`/`X.Y`/`X` for releases, `edge` and `build-N` for every push to `dev`. Watchtower can keep them updated. To run local changes, build them under the names compose uses, then `docker compose up -d`:
```bash
docker build -t darknetz/chess:latest . && docker build -f bot/Dockerfile -t darknetz/chess-bot:latest .
```

## Host on Apache / nginx
Copy `index.html`, `.htaccess`, `api/`, `css/`, `js/`, `img/`, `vendor/` into the docroot (subdirectories work; all paths are relative).

- Needs **PHP 8.6** with `pdo_sqlite` for `api/*.php`. Set `DATA_DIR` to a writable directory **outside** the docroot (default: `data/` next to `api/`, protected by `.htaccess`).
- **Apache 2.4**: `.htaccess` sets the WASM MIME type, compression, caching and blocks `data/` (needs `AllowOverride FileInfo Indexes AuthConfig Limit`; `mod_headers`/`mod_deflate` optional).
- **Multi-threaded analysis** needs the page served with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (set by `.htaccess` with `mod_headers`, and in `nginx.conf`). Without them analysis runs on one thread. A reverse proxy in front must pass these through. Any cross-origin resource you add must then send CORS or `Cross-Origin-Resource-Policy`.
- **nginx**: see `nginx.conf` (php-fpm `fastcgi_pass`, `/data` denied, `/api/games` proxied to the bot service); `docker/nginx.conf` is the one the Docker image uses. Stock `mime.types` already maps `.wasm`.
- **Bot API** (optional): run `node bot/server.mjs` with Node ≥ 26 and `vendor/` next to `bot/`. Env: `PORT` (3000), `DATA_DIR`, `BOT_MOVE_TIME_MS`, `BOT_CREATE_PER_HOUR`, `BOT_PROXY_HOPS`, `BOT_WAIT_MS` (long-poll, 30000), `MCP_TOKEN`, `MCP_ALLOWED_ORIGINS`, `MCP_LIBRARY_KEY`, `ADMIN_USERS`, `LIBRARY_API_URL` (the web app's site root as the bot reaches it, e.g. `http://127.0.0.1`). Proxy `^/api/games(/|$)` and `/mcp` to it with a read timeout above 30 s. On Apache use `bot/apache.conf`, which needs `mod_proxy_http`.
- Without PHP the app still works as before in guest mode: games and settings stay in `localStorage`, login is hidden.

Serve over HTTPS in production (the session cookie is marked `Secure` automatically when it is). Must be served over HTTP(S) — `file://` blocks ES modules and workers.

## API
JSON, session cookie, `X-Requested-With: chess` header required on writes.
- `api/auth.php` – `GET ?a=me`, `POST ?a=register|login|logout` (`{username, password}`; 10 failed logins / 15 min per IP+user), `GET ?a=apikeys` (your API keys: `{keys: [{id, label, prefix, created_at, last_used}]}`, session only), `POST ?a=apikey` (`{label?}`: a new read-only API key, returned once as `{key}`, up to 20 per account), `POST ?a=apikey_rotate` (`{key_id}`: new value, same label, returned once), `POST ?a=apikey_revoke` (`{key_id}`), `POST ?a=name` (`{name}`: your display name, up to 40 characters, `''` = username), `POST ?a=password` (`{current, password}`: change your password; other sessions are logged out)
- `api/settings.php` – `GET`, `PUT`
- `api/profile.php` – public: `GET ?u=<username>` (`{username, createdAt, avatar}`; `avatar` is the picture's version, `0` = none), `GET ?u=<username>&avatar=1` (the picture; `204` when none; add `&v=<version>` for a permanently cacheable URL). Own picture (session): `POST {avatar: <base64>}` (WebP, JPEG or PNG, ≤ 64 KB, ≤ 256 px), `DELETE`
- `api/admin.php` – admins only (session, or an admin account's API key as `X-Api-Key`, which can't `delete` or use `prefs`; `ADMIN_USERS` or made admin on the admin page): `GET ?a=users|settings|log` (`log`: `limit`, `before`), `POST ?a=create` (`{username, password, admin?}`), `?a=password` (`{id, password}`), `?a=admin` (`{id, admin}`), `?a=ban` (`{id, banned, reason?}`), `?a=logout|delete|avatar|apikey` (`{id}`), `?a=settings` (`{registration: true|false|null}`, `null` = follow `REGISTRATION_OPEN`). `auth.php?a=me` reports `admin`, which the bot service uses for admins added here
- `api/games.php` – `GET` (list, `offset`/`limit`), `GET ?id=`, `POST`, `PUT ?id=`, `DELETE ?id=`, `POST ?a=import` (`{games: [...]}`, ≤500). The `GET`s also accept the account's API key (`X-Api-Key: ck_…` or `Authorization: Bearer ck_…`) instead of the session; a key on any other method is `403`. Create keys in the web app under Settings → API keys (one per program, each with a label).

## Bot API
Refereed games for external bots, or a bot against a human. The server holds the game and validates every move with chess.js; clients never decide what is legal. All requests and responses are JSON. Games start from the standard position unless created with a custom start (see *Custom start*).

| Endpoint | Body | Purpose |
|---|---|---|
| `POST /api/games` | `{move_time_ms? \| clock?, white?, black?, engine?, premoves?, eval_bar?, analysis?, fair_view?, agent?, me?, client_engine_side?, fen? \| pgn? \| from_game?, moves?, ply?, source?}` | Create a game. Returns `201` with the game state plus `white_token` and `black_token` |
| `GET /api/games/{id}` | – | Game state |
| `GET /api/games/{id}/wait?since=<ply>` | – | Long-poll: answers as soon as `ply != since` (a takeback lowers it), the game ends, an offer changes or a player connects/disconnects. Otherwise it answers after 30 s with the unchanged state |
| `GET /api/games/by-token` | – | Game state of the game the `Authorization: Bearer <token>` belongs to, plus `you` |
| `GET /api/games/{id}/pgn` | – | PGN (`application/x-chess-pgn`) of the game so far, finished or ongoing |
| `POST /api/games/{id}/move` | `{token, move}` | Play a move in UCI form: `e2e4`, `e1g1` (castling), `e7e8q` (promotion) |
| `POST /api/games/{id}/resign` | `{token}` | Resign the token's side |
| `POST /api/games/{id}/abort` | `{token}` | Abort (no result) while `ply < 2`, i.e. before both sides' first moves |
| `POST /api/games/{id}/draw` | `{token, action}` | `offer`, `accept` or `decline` a draw (see *Offers*) |
| `POST /api/games/{id}/takeback` | `{token, action}` | `request`, `offer`, `accept` or `decline` a takeback (see *Offers*); after a mate, stalemate, draw or resignation (not timeout) against an engine, `request` reopens the game (browser engines: add `opponent_token`) |
| `POST /api/games/{id}/name` | `{token, name}` | Set the display name of the token's side (up to 40 chars, `""` clears it) while the game is ongoing |
| `POST /api/games/{id}/claim` | `{token}` | Tie the token's side to the logged-in account, or with `X-Api-Key` to a bot account (see *Accounts*). Does nothing for guests |
| `POST /api/games/{id}/casual` | `{token, action}` | Make a ranked game casual before the first move: `request` (any side; once a request is declined that side can't ask again), `accept` / `decline` (the other side, an account), `switch` (the host: the side of the account that created the game). State shows a pending request as `offers.casual` |
| `GET /api/games/{id}/recover` | – | `{game_id, user, sides}`: the sides the caller's account may get a new token for (see *Token recovery*) |
| `POST /api/games/{id}/recover` | `{side?}` | New token for that side: the game state plus `you` and `token`. The old token stops working |
| `GET /api/games/{id}/links` | – | The game state plus `tokens` (`{white?, black?}`): the unchanged tokens of the sides the caller's account may have (see *Token recovery*) |
| `GET /api/games/stats?user=<username>` | – | Public profile stats of an account: `total`, `ranked` (counted toward a rating), `casual` (the rest), `players`, `stockfish`, `others`, `white`, `black` (each `{games, wins, draws, losses}`), `recent` (latest 10 games, each with `rated`) and `ratings` (`overall`, `players`, `stockfish`, `bots`: `{rating, peak, rank, of, games}` or null); also `bots` (W/D/L against bot accounts; `others` is guests only) and `bot` (a bot account) |
| `GET /api/games/leaderboard?kind=overall\|players\|stockfish\|bots&limit=50` | – | Elo ladder, best first: `{kind, total, start, players: [{rank, user, bot, rating, peak, games, wins, draws, losses}]}` (limit up to 200). `bots`: every game with a bot account, apart from the other ladders |
| `GET /api/games/live?limit=20` | – | Games being played now: both sides connected, or both seats taken with activity in the last 30 min: `{games: [brief + joined, connected: {white, black}]}` |
| `GET /api/games/history?user=<username>` | – | Every finished game of an account (as in `stats` `recent`, plus `ply`), newest first, up to 5000: `{user, total, games}` |
| `GET /api/games/recent?limit=20` | – | Latest finished games (not aborted, at least one move per side): `{games: [brief]}` |
| `GET /api/games/defaults` | – | Server defaults for new games: `{fair_view}` (prefills the web client's New game dialog) |
| `POST /api/games/mine` | `{tokens: [...]}` (up to 100) | The ongoing games of these player tokens, each a brief plus `you` and `token`. Unknown or finished tokens are left out |
| `POST /api/games/{id}/rules` | `{token, analysis}` | Allow (`true`) or forbid (`false`) Stockfish analysis mid-game. Only in games created with `agent: true` (`409 rules_locked` otherwise) |
| `GET /api/games/admin/overview\|games\|players\|ratings\|settings\|log` | – | Admin page (session cookie of an account in `ADMIN_USERS`). `games` takes `start`, `length`, `search`, `status` (`all`, `ongoing`, `finished`, `rated`, `voided`, `aborted`), `user`, `order` (`created`, `last`, `ply`), `dir` and answers in DataTables' server-side format |
| `POST /api/games/admin/settings` | `{key, value}` | Override a bot setting (`value: null` = back to the env value; for secrets `""` = off) |
| `POST /api/games/admin/games/{id}/void\|abort\|token` | `{voided}` / – / `{side}` | Void or restore a game, abort an ongoing one (reason `admin`), new token for a side. Writes need `X-Requested-With: chess` |
| `DELETE /api/games/admin/games/{id}` | – | Delete a finished or aborted game |

A *brief* is `{game_id, status, result, reason, ply, turn, players: {white, black: {name, user, bot, engine}}, clock, move_time_ms, rated, unrated, created_at, last_move_at}`.

**Accounts**: the web client sends `me: "white"|"black"` on create and calls `claim` when a logged-in player opens a game. The bot service then asks the web app (`LIBRARY_API_URL`, with the request's `chess_sid` session cookie) who that is and stores the username on that side: `players.<side>.user` in the game state, and the game counts in that account's stats. `client_engine_side` marks the side a browser's own Stockfish plays (`players.<side>.browser_engine`).

**Bot accounts and ranked games**: a ranked game created now has `login_required: true`: a side that is neither an account nor Stockfish gets `403 account_required` on `move` (it can still look, abort, or ask for a casual game). The state also says `host` (the creator's side). A program plays a ranked game as a **bot account**: mark the account as a bot (web app Settings → *Bot account*, or the admin page), create its API key and send it as `X-Api-Key: ck_…` with its token requests (`BOT_KEY=ck_…` for `bot/random_bot.mjs` and `bot/mcp.mjs`; the header on HTTP `/mcp`). Its side is then tied to the bot account on first use (`players.<side>.bot: true`), and the game is rated on the **bots** ladder only. A human account's key never ties a side (`403 not_a_bot`): people play in the browser. `rated` defaults to ranked only when the creator plays a side as an account (`me` with a session, or a bot key); asking for a ranked game whose creator side can't be an account is `400 account_required`.

**Token recovery**: the account that creates a game (session cookie, or `X-Api-Key: ck_…` with a web-app API key) is stored with it as its creator. That account, or one listed in `CHESS_ADMIN_USERS`, may call `recover` on an ongoing game for a side that isn't the server engine's and (for the creator) isn't bound to another account. It gets a fresh token; the old one stops working, the side shows as not connected and pending draw/takeback offers are dropped. `side` may be left out when only one side qualifies. Key or cookie only identify the caller: with a cookie, `POST` also needs `X-Requested-With: chess`. Errors: `401 no_account` / `invalid_api_key`, `403 not_creator` / `not_recoverable`, `409 game_over`, `400 side_required`. In the web client the creator (or an admin) gets a *Show token* button in the game panel.

**Links again**: each side's token is also stored as it is (not the server engine's), so `GET /api/games/{id}/links` can show it again without replacing it: the join link is `/?game={id}#token={token}`, the watch link `/?game={id}`. Same callers as `recover`: the creator gets the sides not bound to another account, an admin every side, of ongoing and finished games alike. A side's token is `null` in games created before tokens were stored (only `recover` helps there). Errors: `401 no_account` / `invalid_api_key`, `403 not_creator`. The database therefore holds working tokens: keep `data/` as private as the API keys in `.env`.

**Tokens** are returned only once, on create. Give each player its own token: it is the only credential for that side. `POST` responses include `you`. On the `GET` endpoints, an optional `Authorization: Bearer <token>` header adds `"you": "white"|"black"` to the response and marks that side as connected.

**Create options** (all optional):
- `move_time_ms`: per-move time limit (see *Time control*)
- `clock`: `{"initial_ms": 15000-10800000, "increment_ms": 0-180000}`, a chess clock instead of a per-move limit. Not together with `move_time_ms`
- `premoves`: `true` (default) or `false`. Whether the web board lets players queue moves during the opponent's turn. A game rule chosen by the host; the server can't tell a premove from a fast move, so it is enforced by the web client only
- `eval_bar`: `true` or `false` (default). Whether players may show the Stockfish evaluation bar (winning chances) in the web client while the game is going on. A game rule chosen by the host, enforced by the web client only
- `analysis`: `true` or `false` (default). Whether players may use full Stockfish analysis (best move + line) in the web client while the game is going on. A game rule like `eval_bar`
- `fair_view`: `true` or `false`. Whether a player who is a site admin may see this game's fair-play data (think times, leaving the tab) while it runs. Admins who don't play in it always can. Default: the `ANTICHEAT_FAIR_VIEW` setting. Shown to both players with the game's rules; it doesn't affect rating
- `rated`: `true` (ranked: counts toward Elo) or `false` (casual: recorded, off the leaderboard). Default: ranked when the creator plays a side as an account (see *Bot accounts and ranked games*), else casual. Always stored as `false` with `eval_bar`, `analysis` or a custom start position (`fen`, `pgn`, `from_game`, `moves`), and turned off for good if `/rules` allows analysis mid-game. State and briefs show it as `rated`, plus `unrated`: why the game does not count (`guest`: a side is not an account or Stockfish, e.g. a guest; `self`, `casual`, `assisted`, `custom`, `voided`), or `null` when it does. While a game is on, `guest` clears once both players are logged in; MCP `create_game` takes it too
- `auto_takeback`: `"white"`, `"black"` or `"both"`. Takeback requests from that side are granted at once, without the opponent accepting. State shows it as `auto_takeback` (`null` when off). MCP `create_game` sets it with `auto_takeback: true` (the user's side with `human_side`)
- `agent`: `true` marks a game created by an AI agent (the MCP servers set it). Only such games allow changing `analysis` mid-game via `/rules`; state shows it as `rules_changeable`
- `white` / `black`: `{"name": "…"}`, a display name of up to 40 characters
- `engine`: `{"side": "white"|"black", "level": 0-20}`. The server plays that side with Stockfish, and its token is not returned. This is meant for headless games such as bot vs Stockfish. Engine resources are capped: see `CHESS_BOT_ENGINE_*`. When a human plays Stockfish on the board, Stockfish runs in the browser instead and holds a normal token.

```bash
curl -s -X POST http://localhost:8080/api/games -H 'Content-Type: application/json' \
  -d '{"move_time_ms": 10000, "white": {"name": "MyBot"}, "engine": {"side": "black", "level": 5}}'
```

**Custom start:** give at most one of `fen` (a FEN; `moves`, a list of UCI moves, may follow it), `pgn` (a PGN game, mainline; a `[FEN]` tag is honoured) or `from_game` (the id of any earlier game on this server, finished or not). `ply` picks how many of those moves are played before the new game begins (default: all, i.e. the final position). The new game keeps those moves as history: `moves` holds them first and `start_ply` says how many there are, so clients can step back through them, and play continues after them. `ply` counts them too; takebacks, first-move limits, abort and clocks count only the moves played in the new game (`ply - start_ply`). The FEN is checked (kings, pawns on edge ranks, en passant, the side not to move may not be in check); castling rights the pieces can't back up are dropped; a position that is already decided is refused (`409 start_is_over`). `source` (≤80 chars) overrides the label shown to players. The state then has `start_fen` and `source` (`null` for the standard start), the PGN gets `SetUp`/`FEN` tags plus an `Origin` tag, and the web client shows it in the online panel.
```sh
curl -s localhost:3000/api/games -H 'Content-Type: application/json' \
  -d '{"pgn": "1. e4 c5 2. Nf3 d6 3. d4 cxd4 4. Nxd4 Nf6 5. Nc3 a6", "ply": 10, "engine": {"side": "white", "level": 8}}'
```

**Presence:** `players.<side>.connected` is true while that side has an open `/wait` with its token, or has made a request in the last 40 s. A server engine side is always connected. A `/wait` also returns early, with the same ply, when either side connects or disconnects.

**Game state:**
```jsonc
{
  "game_id": "R5NvvpsGKA",
  "status": "ongoing",          // ongoing | checkmate | stalemate | draw | resigned | timeout | aborted
  "result": "*",                // * | 1-0 | 0-1 | 1/2-1/2
  "winner": null,               // white | black | null
  "reason": null,               // threefold | fifty_move | insufficient_material | white_resigned | black_timeout | white_no_first_move | black_aborted | agreement | not_joined | …
  "fen": "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1",
  "start_fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", // position "moves" start from
  "start_ply": 0,               // custom start: how many of "moves" are copied history (played before this game began)
  "source": null,               // custom start: where it came from, e.g. "PGN (A vs B) after ply 10", "game R5NvvpsGKA"
  "turn": "black",
  "ply": 1,
  "moves": [{ "san": "e4", "uci": "e2e4" }],
  "in_check": false,
  "players": {                  // name: null if none was given; engine: {level} when the server plays that side
    "white": { "name": "MyBot", "engine": null, "connected": true },
    "black": { "name": "Stockfish (level 5)", "engine": { "level": 5 }, "connected": true }
  },
  "move_time_ms": 30000,        // per-move limit from ply 2 on (clock games: 1800000)
  "first_move_ms": 1800000,     // limit for each side's first move, once both sides have joined
  "clock": null,                // clock games: { "initial_ms": 300000, "increment_ms": 3000 }
  "clocks": null,               // clock games: time left now, { "white": 297512, "black": 300000 }
  "offers": { "draw": null, "takeback": null, "takeback_kind": null }, // pending offer: the side that made it (white | black); takeback_kind: request | offer
  "premoves": true,             // the host allows premoves in the web client
  "eval_bar": false,            // the host allows the evaluation bar in the web client
  "fair_view": false,           // a player who is an admin may see fair-play data during play
  "server_now": 1794420812000,  // server time of this response, to correct for client clock skew
  "created_at": 1794420808543,  // all times: Unix epoch milliseconds
  "last_move_at": 1794420810000,// null before the first move
  "joined_at": 1794420809000,   // when both sides were first connected; null until then
  "deadline_at": 1794420840000  // when the side to move loses on time; null once the game is over
}
```

**Time control:**
- *Start* (all games): nothing counts down until both sides are connected (an engine side always is); if that doesn't happen within 24 h of creation, the game is aborted with reason `not_joined`. From then on, each side's first move must arrive within `first_move_ms` (30 min), or the game ends with `status: "aborted"`, result `*`.
- *Per move* (default): from ply 2, every move must arrive within `move_time_ms`, which is 1 s to 24 h (default `BOT_MOVE_TIME_MS`). If it doesn't, the side to move loses with `status: "timeout"`.
- *Chess clock* (`clock`): each side has `initial_ms` in total and gets `increment_ms` back after each of its moves. The clocks start once both sides have made their first move. After that, the side whose clock runs out loses with `status: "timeout"`. `deadline_at` is when the clock of the side to move runs out.
- If the server restarts and a deadline passed while it was down, that side gets its time back (a fresh per-move limit, or the clock time it had at its last move) instead of losing.

**Offers:**
- *Draw*: `offer` sets `offers.draw` to your side; the opponent can `accept` (`status: "draw"`, reason `agreement`) or `decline`. Offering while the opponent's offer is pending accepts it. Making a move declines the opponent's pending offer; your own offer stays open through your move. One offer per side per position.
- *Takeback*: `request` asks to undo your last move: one ply if the opponent hasn't replied yet, else two (your move and the reply), so it is your turn again. Once accepted, the moves are removed and pending offers are cleared. Clocks are not refunded: both sides keep the time they have; the side to move gets a fresh per-move limit, or its clock runs again. With `auto_takeback` for your side, a request is granted at once.
- *Takeback offer*: `offer` proposes that the opponent undo *their* last move (e.g. after a blunder): `offers.takeback` is your side, `offers.takeback_kind` is `offer`. The opponent can `accept` (their move, plus your reply if made, is removed) or `decline`. A `request` meeting the opponent's offer, or an `offer` meeting their request, accepts it. Moving voids any pending takeback.
- A server engine side grants takeback requests right away, declines takeback offers and accepts a draw only if its eval is +0.5 or worse for it.

**Errors** come back as `{"error": "<code>", "message": "<text>"}`:

| HTTP | `error` | When |
|---|---|---|
| 400 | `invalid_json`, `invalid_move_format`, `missing_token`, `invalid_action`, `invalid_move_time`, `invalid_clock`, `invalid_premoves`, `invalid_eval_bar`, `invalid_analysis`, `invalid_fair_view`, `invalid_auto_takeback`, `invalid_agent`, `invalid_name`, `invalid_since` | Malformed request |
| 400 | `account_required` | A ranked game whose creator side can't be an account |
| 401 | `invalid_token`, `invalid_api_key` | Token matches neither side; the web app rejects the `X-Api-Key` |
| 403 | `account_required`, `not_a_bot`, `not_host` | Ranked game: this side needs an account; an API key of a non-bot account; only the host may `switch` |
| 404 | `not_found` | Unknown game or endpoint |
| 405 | `method_not_allowed` | Wrong HTTP method |
| 409 | `not_your_turn`, `game_over`, `cannot_abort`, `already_offered`, `no_offer`, `offer_pending`, `nothing_to_take_back`, `rules_locked`, `already_casual`, `already_started`, `declined` | Valid token, wrong moment |
| 413 | `body_too_large` | Body over 64 KB |
| 422 | `illegal_move` | Not legal in this position. Includes `legal_moves` (UCI) |
| 429 | `rate_limited` | Too many games created from this IP. Includes `retry_after_s` |
| 503 | `auth_unavailable` | The web app did not answer the `X-Api-Key` lookup; try again. A casual game still plays, the side just stays unbound |

**Bot loop:** `GET` the state with your token to learn your side. Then repeat: if it's your turn, `POST move`; otherwise `GET wait?since=<ply>`. Answer offers in `offers` made to you. Stop when `status` is no longer `ongoing`.

```bash
# create a game; prints both tokens, a spectate link and a play-as-white link
node bot/random_bot.mjs http://localhost:8080 --new
# random-move bots, one per side (in two terminals)
node bot/random_bot.mjs http://localhost:8080 <game_id> <white_token>
node bot/random_bot.mjs http://localhost:8080 <game_id> <black_token>
```

**Board UI:** the board is a client of this API, using the same flow as a bot.
- `/?game=<id>` spectates live.
- `/?game=<id>#token=<token>` (or `&token=`) joins as that side. The token goes in the URL fragment, so it never reaches server logs. The page then moves it into `localStorage` (`chess.net.<id>`) and drops it from the address bar, so reloading `/?game=<id>` resumes as that player.
- Opening an invite link in a browser that already holds the other side's token switches that browser to the invited side.
- Finished games are saved to My games (mode `net`).

### MCP
The same game API as [MCP](https://modelcontextprotocol.io) tools, so AI agents can play without writing HTTP code:

| Tool | Arguments | Does |
|---|---|---|
| `create_game` | `move_time_ms?` (default 600000, 10 min) or `clock_initial_ms?` + `clock_increment_ms?`, `premoves?`, `eval_bar?`, `analysis?`, `fair_view?`, `auto_takeback?`, `white_name?`, `black_name?`, `human_name?`, `engine_name?`, `engine_side?` (`white`/`black`), `engine_level?` (0–20), `human_side?` (`white`/`black`/`random`), `agent_side?` (`white`/`black`/`random`); start: one of `fen?`, `pgn?`, `from_game_id?`, `library_game_id?` (+ `library_key?`), plus `ply?` | Create a game; returns `game_id` and the token(s) for every side the server engine doesn't play. With `human_side`, only the agent's token plus `human_link`, a browser link for the user to play that side. With `agent_side`, the agent's token plus `other_token` for another agent: each side is then tied to its own bot account (the other agent's key binds the other side on its first call). `human_name` / `engine_name` name the user's side and the agent's (or server engine's) side, applied after a `random` side is drawn. The start options work as in *Custom start*; `library_game_id` starts from a game in the user's web-app library |
| `make_move` | `game_id?`, `token`, `move` (UCI) | Play a move; an illegal move returns an error listing the legal moves |
| `get_board` | `game_id?`, `token?`, `wait_since_ply?` | ASCII board, FEN, moves, legal moves, status, time left, rules (time control, premoves, eval bar, analysis) and pending offers. With `wait_since_ply` it long-polls (up to ~25 s) for the opponent's move |
| `resign` | `game_id?`, `token` | Resign |
| `abort` | `game_id?`, `token` | Abort before both sides' first moves |
| `draw` | `game_id?`, `token`, `action` (`offer`/`accept`/`decline`) | Draw offers |
| `takeback` | `game_id?`, `token`, `action` (`request`/`offer`/`grant`/`accept`/`decline`) | Takeback requests, offers to let the opponent undo their last move, and `grant` to undo the opponent's last move at once (games created through MCP only) |
| `casual` | `game_id?`, `token`, `action` (`request`/`accept`/`decline`/`switch`) | Make a ranked game casual before the first move (see `POST /casual`), e.g. when the agent has no bot account and the user's game is ranked |
| `set_analysis` | `game_id?`, `token`, `enabled` | Allow or forbid Stockfish analysis in the web client mid-game (games created through MCP only) |
| `get_pgn` | `game_id?`, `token?` | PGN of the game, finished or ongoing |
| `list_games` | `status?` (`ongoing`/`over`/`all`), `player?`, `limit?` | Games without tokens. Default: ongoing games created or played (with a token) through MCP. With `player`: every game on the server (web-client ones too) where a player name contains that text, e.g. someone's previous games to branch from. Over stdio: only games this process saw |
| `recover_token` | `game_id`, `side?` (`white`/`black`) | New token for a side of an ongoing game created with the caller's web-app account (see *Token recovery*): over HTTP the `X-Api-Key` header, else `CHESS_MCP_LIBRARY_KEY`; over stdio `LIBRARY_KEY`. The old token stops working. `list_games` marks such games `recoverable` |
| `get_links` | `game_id` | Watch link and the join link of each side again, without changing any token (see *Links again*). Same account rule as `recover_token`; an admin account gets every side of any game |
| `list_library_games` | `library_key?`, `limit?`, `offset?` | The user's saved games in the web app (*My games*), newest first; ids for `create_game` `library_game_id` |
| `analyze_position` | one of `game_id?`/`token?`, `fen?`, `pgn?`, `library_game_id?` (+ `library_key?`); `ply?`, `lines?` (1–3), `depth?`, `time_ms?` | Stockfish analysis by the server: evaluation (White's point of view), depth and the best line(s) in UCI and SAN, for a game's current position or the one after `ply` moves. HTTP `/mcp` only (not over stdio); capped by `CHESS_BOT_ANALYSIS_*`. While fair play blocks live analysis (default), an ongoing game with a human side is refused (`live_game`) unless the game allows analysis; FEN/PGN input isn't refused, but every call on the current position of an ongoing game is recorded as an engine lookup (see *Fair play*) |
| `anticheat_reports` | `review?` (`open`/`cleared`/`confirmed`/`any`), `flagged?`, `user?`, `status?`, `limit?` | **Admin only.** Fair-play reports, newest first (default: flagged and not reviewed) |
| `anticheat_game` | `game_id` | **Admin only.** Both sides of a game, with per-move engine rank and centipawn loss, plus think time per move, tab leaving and engine lookups (also while it runs, with the latest live scan; not in an ongoing game you play unless its `fair_view` rule is on) |
| `anticheat_player` | `user` | **Admin only.** An account's fair-play totals and latest reports |
| `anticheat_review` | `game_id`, `side`, `review` (`cleared`/`confirmed`/`open`), `note?` | **Admin only.** Record a verdict (audited) |
| `anticheat_live_scan` | `game_id`, `wait?` | **Admin only.** Engine-scan an ongoing game as played so far: per side engine match, ACPL, per-move rank and loss, think times, tab leaving and a provisional score. Incremental, kept in memory only (never flags or counts in totals); the normal scan still runs when the game ends. Waits up to ~25 s unless `wait` is false. Same `fair_view` rule as `anticheat_game` |
| `anticheat_scan` | `game_id` | **Admin only.** Scan a finished game (again); for an ongoing game use `anticheat_live_scan` |
| `anticheat_settings` | `set?` (`{key: value}`) | **Admin only.** Show or change the `anticheat_*` settings (audited) |
| `pause_game` | `game_id`, `paused` | **Admin only.** Pause (no time runs, no moves or takebacks) or resume an ongoing game (audited) |
| `admin_list_users` | `query?`, `admin?`, `banned?`, `bot?`, `limit?` | **Admin key only.** Web-app accounts, newest first |
| `admin_get_user` | `user` (id or username) | **Admin key only.** One account with its API keys (never the key values) |
| `admin_create_user` | `username`, `password`, `admin?` | **Admin key only.** New account (also while registration is closed) |
| `admin_update_user` | `user`, `name?`, `bot?`, `admin?`, `password?`, `banned?`, `ban_reason?`, `logout?` | **Admin key only.** Applied in that order; stops at the first error and says what was applied |
| `admin_api_keys` | `user`, `action` (`create`/`rotate`/`revoke`), `label?`, `key_id?` | **Admin key only.** A new or rotated key is returned once |

The admin-only tools are listed and callable only when the caller's account is a web-app admin: the `X-Api-Key` header, else `CHESS_MCP_LIBRARY_KEY`. The *admin key only* tools need an admin's key in the caller's own `X-Api-Key` header (`CHESS_MCP_LIBRARY_KEY` does not count): the bot service forwards it to `api/admin.php`, which checks it and writes the audit log as "*admin* (API key)". Accounts are deleted on the admin page only.

**Fair play:** after a game between people ends (not aborted, no Stockfish help allowed), each side played by a person (not Stockfish, a bot account or an agent) is scanned in the background by a separate Stockfish pool (`CHESS_ANTICHEAT_MAX_PROCS`). From move `SKIP_OPENING` on, every move in a balanced position (|eval| ≤ 5) is compared with the engine's top 3: *top 1* = share of engine first choices, *ACPL* = average centipawn loss. The server also records how long each move took, and the browser reports how often and how long the player left the tab while on move (`POST /api/games/{id}/focus` with the token). These give a 0–100 score: up to 50 for top-1 matches above 50%, 30 for ACPL under 40, 10 for very even think times and 10 for time away from the tab. Sides from `FLAG_SCORE` are flagged. Admins review flags on the admin page (*Fair play* tab: clear, confirm, rescan, void), in the game view (a *Fair play* box under the game's rules, only for admins: per side the score, engine match, think times and tab leaving, the same buttons, and optional move-list marks with each move's think time and engine rank; live while the game runs) or with the MCP tools above. An admin who plays in a game sees it there only once the game is over, unless the game's `fair_view` rule (New game dialog, default `ANTICHEAT_FAIR_VIEW`) allows it during play; nothing is voided or banned on its own. While a game runs, an admin can also start a live engine scan of it so far (*Scan now* in the game view, `POST /api/games/admin/anticheat/{id}/live`, or `anticheat_live_scan`): it only analyses moves added since the last one, stays in memory and is provisional, so it flags no one and counts in no totals; the stored scan still runs when the game ends. **Engine lookups:** every `analyze_position` call whose position (pieces and side to move) is the current position of an ongoing game is recorded, whatever the input (game id, FEN, PGN) and also in bot games: the ply, the caller's account (its `X-Api-Key`) and address, and the engine's move. The game view and `anticheat_game` list them per side with the move then played; reports carry a count. They don't change the score, and the standard start position is not recorded. Only the server's own Stockfish can be seen this way, not an engine a bot or player runs elsewhere. A score is a pointer, not proof: strong players can score high in short or one-sided games.

`game_id` can be left out whenever `token` is given: the token names its game.

**Ranked games as a bot:** send the API key of a bot account (`X-Api-Key` on `/mcp`, `BOT_KEY` for stdio) and the agent's sides are tied to that bot: `create_game` is ranked by default and counts on the Bots ladder. Without one, `create_game` is casual by default, and in a user's ranked game the agent's moves are refused until it asks for a casual game (`casual` `request`). `CHESS_MCP_LIBRARY_KEY` never makes the agent a bot.

**Saved games (library):** the web app and the bot service keep separate databases, so the library tools read *My games* through `api/games.php` with a read-only account API key: create one under Settings → API keys in the web app. Pass it as `library_key`, or set it as the server default (`CHESS_MCP_LIBRARY_KEY` for `/mcp`, `LIBRARY_KEY` for stdio). Over HTTP the bot service calls the web app at `CHESS_LIBRARY_API_URL`; over stdio at `BOT_API_URL`.

**Play against your agent:** by default the agent controls both sides. To play it yourself, either ask it to create the game with `human_side` and open the link it gives you, or start a game in the web client with opponent *Bot* and give the agent the bot token shown in the panel (it calls `get_board` with just that token).

**Two agents against each other:** one creates the game with `agent_side` and passes `other_token` to the other. Each sends its own bot account's API key, so each side shows (and is rated) as its own account. Handing over a token from a game the agent controls both sides of ties both sides to the creator's account.

Results are text for the model plus the raw game state as `structuredContent`. API errors (wrong token, not your turn, …) come back as tool errors (`isError: true`) the agent can read and recover from. Both protocol eras are supported: `2026-07-28` (`server/discover`, per-request `_meta`) and the `initialize` handshake (`2025-11-25`, `2025-06-18`, `2025-03-26`).

**HTTP** (Streamable HTTP, built into the bot service, no extra container): set `CHESS_MCP_TOKEN` (or generate one on the admin page), then point the client at `/mcp`. Two headers, two different credentials:

| Header | Value | Required | What it does |
|---|---|---|---|
| `Authorization: Bearer …` | the server's MCP token (`CHESS_MCP_TOKEN`) | yes | Lets the client use `/mcp` at all. Same for every client. **Not** an account API key: a `ck_…` key here is a 401 |
| `X-Api-Key: ck_…` | an account's API key (web app: Settings → API keys) | no | Who the agent is. A **bot account's** key ties the agent's sides to that bot (ranked games, Bots ladder, shown as *bot account*). A person's key only serves `recover_token` and the library tools. Without it: `CHESS_MCP_LIBRARY_KEY` for those, and the agent plays as a guest (casual) |

```json
{ "mcpServers": { "chess": { "type": "http", "url": "https://chess.example.com/mcp",
  "headers": { "Authorization": "Bearer <CHESS_MCP_TOKEN>", "X-Api-Key": "ck_<bot account API key>" } } } }
```
A connector UI with only a single "bearer token" field (no custom headers) can't send `X-Api-Key`: the agent then plays as a guest. Give each agent its own bot account and key, so its games and rating stay apart.
`POST /mcp` only (one JSON-RPC message per request, JSON responses, no SSE; `GET` → 405). Missing or wrong bearer → 401, `/mcp` without `MCP_TOKEN` configured → 404. The `MCP_TOKEN` only gates access to `/mcp`; each game side still needs its own game token in the tool arguments. Game creation shares the per-IP rate limit.

**stdio** (local; needs Node ≥ 26 and this repo checked out). `bot/mcp.mjs` calls the REST API at `BOT_API_URL` (the site root, default `http://localhost:3000`, i.e. `node bot/server.mjs` running locally; use `http://localhost:8080` for the Docker stack):
```json
{ "mcpServers": { "chess": { "command": "node", "args": ["/path/to/chess/bot/mcp.mjs"],
  "env": { "BOT_API_URL": "https://chess.example.com" } } } }
```
Claude Code: `claude mcp add --transport http chess https://chess.example.com/mcp --header "Authorization: Bearer <CHESS_MCP_TOKEN>" --header "X-Api-Key: ck_<bot key>"` or `claude mcp add chess -e BOT_API_URL=http://localhost:8080 -- node bot/mcp.mjs`.

## Licenses
GPLv3 (`LICENSE`), required by Stockfish. chess.js: BSD-2-Clause (`vendor/chess.js/LICENSE`). Piece sets via lichess:
- cburnett (Colin M.L. Burnett) – GPLv2+ (knight also used in `img/logo.svg` / `img/banner.svg`)
- merida (Armando Hernandez Marroquin) – GPLv2+
- chessnut (Alexis Luengas) – Apache 2.0
- fantasy, celtic, spatial (Maurizio Monge) – MIT
- mpchess (Maxime Chupin) – GPLv3+
