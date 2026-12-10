# Changelog

Releases are `vX.Y.Z` tags (see `AGENTS.md`). Every push to `dev` also publishes `edge` and `build-N` images.

## [v1.3.0] - 2026-12-10

- Admin page (`admin.html`): overview, all online games (void, abort, delete, new token), rating ladders, users (create, ban, make admin, edit, last seen), bot-service settings that override the env and save as you change them, audit log and server output
- Fair play: finished human games are scanned with Stockfish after they end (engine match, ACPL, move times, tab focus) and suspicious sides are flagged for admin review; admins can see fair-play data during their own games (`fair_view` game rule); admin-only MCP tools `anticheat_*`
- Ranked games need accounts: casual requests, bot accounts and a Bots ladder; unrated games say why (e.g. "Unrated (guest)")
- Named API keys (create, rotate, revoke) under Settings
- Recover lost game tokens for the game's creator (MCP `recover_token`)
- Shared top navbar (Play / Stats / Admin, account menu); wider Settings dialog with two tiles per row
- Profiles: edit button, won/lost tints, green Won and red Lost columns; display names up to 40 characters, changeable by admins
- Game settings shown as chips in the game panel; king icons in the player list
- Custom start keeps the source game's moves as history; switching local games no longer asks to abandon them
- Clicking outside a dialog closes it; password managers stay off non-login fields
- Fix: My games requests over 100 tokens in batches (was a 400 error)

## [v1.2.0] - 2026-12-08

- Main menu: a landing screen with your rating, your ongoing games, the leaderboard (overall / vs players / vs Stockfish), live games and recent results
- Top bar with the menu button and your account, always visible
- Avatars and public player profiles (`?player=<name>`); choose the cut-out of a profile picture (drag, zoom) before saving
- Ranked or casual games
- Unfinished local games: badge in My games, Resume from the menu
- Recent results and profiles show how a game ended (checkmate, resignation, time…)
- Opening the main menu from an online game shows the plain home URL, so a reload stays on the menu
- "You play" dropdown: king piece previews
- MCP: `analyze_position` (Stockfish analysis); `create_game` defaults to 10 min per move instead of 30 s

## [v1.1.3] - 2026-12-07

- Offer draw in local Stockfish games (free undo/redo): Stockfish accepts when it rates its side at +0.5 or worse, like in online games

## [v1.1.2] - 2026-12-07

- New game dialog: New / Import / Join tabs instead of collapsible sections; an import uses the same game options, and the Start button joins on the Join tab

## [v1.1.1] - 2026-12-05

- Confirm and alert prompts use an in-page dialog instead of the browser's native popups
- Fix the promotion picker closing straight away on touch devices

## [v1.1.0] - 2026-12-03

- Takeback offers: let the opponent undo their last move (accept/decline dialog), plus an `auto_takeback` game rule that grants a side's requests at once
- Reopen a finished game (mate, stalemate, draw, resignation) by a takeback from the game-over dialog in games against an MCP agent, not just engines
- MCP: `takeback` `grant` undoes the opponent's last move without consent (agent-created games), also after the game ended
- MCP: keyword-first tool titles and descriptions for tool search
- Compose runs the published images (`CHESS_IMAGE_TAG`, default `latest`); releases go through the GitLab push mirror

## [v1.0.0] - 2026-11-22

First tagged release.

- Online games vs friends (invite link), Stockfish or external bots, refereed by the bot API server
- Local analysis board, multi-threaded Stockfish analysis, eval bar
- Accounts with synced settings and saved games; PGN/FEN/JSON import and export
- Bot API and MCP server (HTTP and stdio), including user vs Stockfish with Claude spectating
- Multi-arch Docker images on Docker Hub (`darknetz/chess`, `darknetz/chess-bot`) and GHCR (`ghcr.io/darknetzz/chess`, `ghcr.io/darknetzz/chess-bot`), built by GitLab CI
