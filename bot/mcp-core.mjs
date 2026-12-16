// Shared MCP layer for the bot API: tool definitions, JSON-RPC dispatch and result text.
// Transports (bot/mcp.mjs over stdio, POST /mcp in bot/server.mjs) supply a backend:
//   create(opts) / get(id, token) / wait(id, since, token) / move(id, token, uci) / resign(id, token) / abort(id, token)
//   draw(id, token, action) / takeback(id, token, action) / rules(id, token, analysis) / casual(id, token, action) / pgn(id, token) -> text / lookup(token) -> id
//   list({ status, player, limit }) -> states (+ recoverable) / library(key, { id } | { limit, offset }) -> web-app game record(s); libraryKey: default key or undefined
//   recover(id, side) -> state + you + token: a new token for a side of a game the caller's web-app account created
//   links(id) -> state + tokens { white?, black? }: the unchanged tokens of the sides the caller's account may have (null: not stored)
//   optional: analyse(fen, { lines, depth, ms }) -> { depth, lines: [{ cp, mate, depth, pv }] } (side to move's view) and
//   analysisLimits { depth, ms }. Without analyse the analyze_position tool is not offered.
//   optional: liveBlocked(state) -> true when analyze_position must refuse that ongoing game (fair play).
//   optional: isAdmin() -> Promise<bool> and anticheat { list(opts), game(id), player(user), review(id, side, review, note), scan(id), liveScan(id), settings(set) }:
//   the fair-play tools (ADMIN_TOOLS), listed and callable only when isAdmin() is true; optional pause(id, paused) -> state adds pause_game to them.
//   optional: isUserAdmin() -> Promise<bool> (an admin's key sent by the caller, never the default key) and
//   users { list({ query, admin, banned, bot, limit }), get(ref), create({ username, password, admin }), update(ref, changes), keys(ref, action, { label, key_id }) }:
//   the web-app user / API key tools (USER_ADMIN_TOOLS), listed and callable only when isUserAdmin() is true.
// Each returns the API game state or throws { status, code, message, extra } (the API error shape).
// Speaks both protocol eras: 2026-07-28 (server/discover + per-request _meta) and the older
// initialize handshake (2025-11-25 and earlier).
import { Chess, DEFAULT_POSITION } from '../vendor/chess.js/chess.js';

export const MODERN = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26'];
export const SUPPORTED = [MODERN, ...LEGACY];
export const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const E = { parse: -32700, invalid: -32600, method: -32601, params: -32602, internal: -32603, headerMismatch: -32020, version: -32022 };
const MCP_DEFAULT_MOVE_MS = 600_000;
const CACHE = { ttlMs: 3_600_000, cacheScope: 'public' };

const BASE_INSTRUCTIONS = `Chess games refereed by a server. create_game returns a game_id and one secret token per side you control.
Loop: get_board with your token tells you your side ("you"). If it is your turn, make_move (UCI, e.g. e2e4, e7e8q).
Otherwise call get_board with wait_since_ply = the current ply; it returns when the opponent moves (or after ~25 s unchanged).
Time: nothing counts down until both sides are connected (aborted after 24 h if they never are). Then each side has first_move_ms (30 min) for its first move, else the game is aborted. After that, per-move games give every move move_time_ms; clock games ("clock" set) give each side initial_ms plus increment_ms per move. Running out loses on time. An admin may pause a game ("paused" in get_board): time stands still and nobody can move or take back until it is resumed, so keep waiting with get_board. Stop when status is no longer "ongoing", unless a takeback reopens it: in games created here, a game that ended by mate, stalemate, draw or resignation can be reopened by either side with takeback request (no consent needed; the user can do it from the game-over dialog). If the user wants to go back after the end, check get_board again or reopen it yourself when asked.
Every tool that takes game_id also works with just your token. list_games shows ongoing games used through this server.
Lost a token (e.g. an earlier chat ended)? recover_token with game_id and side gives a new token for a side of an ongoing game created with the same web-app account (the server's default key, or your X-Api-Key header); list_games marks those games "recoverable". The old token of that side stops working, so recover only the side you play: with human_side games, never the user's side.
Lost a link? get_links with game_id shows the watch link and the join links of such a game again (the same account, or an admin for any game) and changes no token: use it when the user asks for their link again, or to get your own token back. Prefer it to recover_token, which is for a token that must be replaced or a game too old to have stored ones.
To play against another agent (e.g. a second AI in the same chat): create_game with agent_side; you get your token plus other_token for the other agent, which then plays under its own account. Don't create a game with both tokens and hand one over: both sides would count as your account.
To play against the user: create_game with human_side; you get only your own token plus a link for the user to play their side in the browser. Give them the link and never move for their side. To let the user play Stockfish while you watch: create_game with engine_side and human_side; give the user the returned link (never a bare token) and spectate with get_board using game_id and wait_since_ply. If the user gives you a token (e.g. the bot token from a "Bot" game in the web client), call get_board with just that token and play only that side.
Custom start: create_game takes one of fen, pgn, from_game_id (an earlier game here; find them with list_games status/player) or library_game_id (the user's saved games in the web app; find them with list_library_games), plus ply to start after that many of its moves (default: its final position). The new game keeps the moves up to that point as history (the browser can step back through them) and play continues from there; takebacks, abort and first-move limits count only moves played in the new game.
Ranked games: every side but Stockfish's must be an account. You count as one only with the API key of a bot account (X-Api-Key over HTTP, BOT_KEY over stdio): then create_game is ranked by default and rated on the Bots ladder. Without one, create_game is casual by default; if a ranked game refuses your move (account_required), ask for a casual game with casual request before the first move.
Before both sides' first moves either side may abort; later, end a lost game with resign. Draws: draw offer/accept/decline (moving also declines). Takebacks: takeback request undoes your last move once the opponent accepts; takeback offer lets the opponent undo their last move (e.g. after the user blunders) if they accept; takeback grant undoes the opponent's last move at once (games created here only). In games against the user, offer or grant takebacks when it suits the game, unless create_game had auto_takeback (then the user's own requests are granted at once). set_analysis turns Stockfish analysis for the web client on/off mid-game (games created through MCP only). Watch "offers" in get_board and answer offers made to you.`;
const ANALYSIS_NOTE = `Engine analysis: analyze_position asks the server's Stockfish for the evaluation and best lines of a position (a game here at any ply, a FEN, a PGN or a saved library game), e.g. to review a game, explain a position or answer "what should I have played?". Scores are from White's point of view. When you play against the user, do not use it to choose your own moves unless they ask you to.`;

export class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    Object.assign(this, { code, data });
  }
}

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, minimum, maximum) => ({ type: 'integer', description, minimum, maximum });
const GAME_ID = str('Game id returned by create_game. Optional when token is given', { pattern: '^[A-Za-z0-9]{10}$' });
const TOKEN = str('Secret token of your side');
const action = (name, title, description, extra = {}, annotations = {}) => ({
  name,
  title,
  description,
  inputSchema: { type: 'object', properties: { game_id: GAME_ID, token: TOKEN, ...extra }, required: ['token', ...Object.keys(extra)], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false, ...annotations },
});

export const ALL_TOOLS = [
  {
    name: 'create_game',
    title: 'Create chess game',
    description:
      'Start a new chess game (new game, create game, play chess): play chess against the user (browser link), let the user play Stockfish, or play both sides yourself. ' +
      'From the standard position or a custom one (fen, pgn, from_game_id or library_game_id; ply picks the moment). Returns game_id and a secret token for every side not played by the server engine. ' +
      "Keep tokens private: a token is the only credential for its side. Time control: move_time_ms per move, " +
      'or a chess clock with clock_initial_ms (+ clock_increment_ms). Timing starts once both sides have joined and made a first move (30 min each). ' +
      'With human_side you play only the other side: the result gives your token and a browser link for the user to play human_side.',
    inputSchema: {
      type: 'object',
      properties: {
        move_time_ms: int('Time limit per move in ms (1000 to 86400000). Default 600000 (10 min) unless a clock is set', 1000, 86_400_000),
        clock_initial_ms: int('Chess clock: time per side in ms (15000 to 10800000). Not with move_time_ms', 15_000, 10_800_000),
        clock_increment_ms: int('Chess clock: time added after each move in ms (0 to 180000), only with clock_initial_ms', 0, 180_000),
        premoves: { type: 'boolean', description: 'Allow players to queue moves (premoves) in the web client. Default true' },
        eval_bar: { type: 'boolean', description: 'Allow players to show the Stockfish evaluation bar (winning chances) in the web client. Default false' },
        analysis: { type: 'boolean', description: 'Allow players to use full Stockfish analysis (best move + line) in the web client. Default false' },
        fair_view: { type: 'boolean', description: 'Let a player who is a site admin see this game\'s fair-play data (think times, leaving the tab) while it runs. Admins who don\'t play always can. Default: the site setting (ANTICHEAT_FAIR_VIEW)' },
        rated: { type: 'boolean', description: "Ranked (true) or casual (false: recorded, off the leaderboards). Default: ranked when you play as a bot account (X-Api-Key of an account marked as a bot), else casual. In a ranked game every side but Stockfish must be an account: a bot account (you, by its key) or a logged-in user in the browser; games with a bot are rated on the separate bots ladder. Always casual with eval_bar, analysis or a custom start position" },
        auto_takeback: { type: 'boolean', description: "Grant the user's takeback requests at once, without you accepting (the user's side with human_side, else both sides). Default false: you answer requests, and may offer takebacks yourself" },
        white_name: str('Display name for white (max 40 chars)', { maxLength: 40 }),
        black_name: str('Display name for black (max 40 chars)', { maxLength: 40 }),
        human_name: str("Display name for the user's side (human_side) or the side not played by the server engine (engine_side); applied once a random side is drawn. Max 40 chars", { maxLength: 40 }),
        engine_name: str("Display name for your side (with human_side) or the server engine's side (with engine_side); applied once a random side is drawn. Max 40 chars", { maxLength: 40 }),
        engine_side: str('Let the server play this side with Stockfish. With human_side "random" the engine takes whichever side the user does not get', { enum: ['white', 'black'] }),
        engine_level: int('Stockfish level 0-20 (default 5), only with engine_side', 0, 20),
        human_side: str('The user plays this side in the browser; you get only the other side\'s token. Default: you control both sides. With engine_side the user plays the engine and you only spectate (no token)', {
          enum: ['white', 'black', 'random'],
        }),
        agent_side: str('Play against another agent: you play this side (tied to your bot account), and the result\'s other_token is for the other agent, which plays the other side under its own bot account (its own X-Api-Key) once it uses that token. Pass other_token to that agent privately and never move with it. Not with human_side or engine_side', {
          enum: ['white', 'black', 'random'],
        }),
        fen: str('Start from this FEN (side to move, castling and en passant are taken from it). Only one of fen / pgn / from_game_id / library_game_id', { maxLength: 100 }),
        pgn: str('Start from a PGN game (mainline; a [FEN] tag is honoured): its final position, or the one after "ply" moves', { maxLength: 60000 }),
        from_game_id: str('Start from an earlier game on this server (finished or not): its final position, or the one after "ply" moves', { pattern: '^[A-Za-z0-9]{10}$' }),
        library_game_id: int('Start from a game saved in the user\'s web-app library (ids from list_library_games)', 1),
        library_key: str('API key of the user\'s web-app account (Settings → API keys). Only with library_game_id; optional when the server has a default'),
        ply: int('With pgn / from_game_id / library_game_id: start after this many plies (half-moves) of that game. Default: all of them', 0),
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'make_move',
    title: 'Make a chess move',
    description: 'Play a chess move in a game (from create_game) for the side that token controls. On an illegal move the error lists the legal moves.',
    inputSchema: {
      type: 'object',
      properties: {
        game_id: GAME_ID,
        token: str('Secret token of the side to move'),
        move: str('Move in UCI form: e2e4, e1g1 (castling), e7e8q (promotion)', { pattern: '^[a-hA-H][1-8][a-hA-H][1-8][qrbnQRBN]?$' }),
      },
      required: ['token', 'move'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'get_board',
    title: 'Show the chess board',
    description:
      'Show the current chess board and game state: position as an ASCII board, FEN, move list, legal moves, status and the deadline. ' +
      'With a token, "you" says which side it plays. With wait_since_ply, waits (up to ~25 s) until ply > wait_since_ply or the game ends.',
    inputSchema: {
      type: 'object',
      properties: {
        game_id: GAME_ID,
        token: str('Your token, to learn your side and show as connected. Required without game_id'),
        wait_since_ply: int('Optional: long-poll until the ply count exceeds this', 0),
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  action('resign', 'Resign chess game', 'Resign a chess game for the side that token controls: the opponent wins.', {}, { destructiveHint: true }),
  action('abort', 'Abort chess game', 'Abort a chess game (no result) before both sides have made their first move.', {}, { destructiveHint: true }),
  action('draw', 'Chess draw offer', "Chess draw: offer a draw, or accept / decline the opponent's offer. Offering when the opponent already offers accepts it. Making a move declines a pending offer.", {
    action: str('offer, accept or decline', { enum: ['offer', 'accept', 'decline'] }),
  }),
  action('takeback', 'Chess takeback', "Chess takeback (undo): request = ask to take back your last move (and the reply to it, if made); offer = let the opponent take back their last move (e.g. a blunder) if they accept; grant = take back the opponent's last move at once, without their consent (games created through MCP only); accept / decline the opponent's pending one. After the game ended (not on time or abort), request (your last move) or grant (the opponent's) reopens a game created through MCP. Clocks are not refunded.", {
    action: str('request, offer, grant, accept or decline', { enum: ['request', 'offer', 'grant', 'accept', 'decline'] }),
  }),
  action('casual', 'Make chess game casual', 'Make a ranked chess game casual, before the first move. request = ask the opponent (e.g. when you have no bot account and the game needs one), accept / decline = answer their request, switch = at once (only the side of the account that created the game).', {
    action: str('request, accept, decline or switch', { enum: ['request', 'accept', 'decline', 'switch'] }),
  }),
  action('set_analysis', 'Allow chess analysis', 'Chess game setting: turn Stockfish analysis (best move + line) in the web client on or off mid-game. Only in games created through MCP.', {
    enabled: { type: 'boolean', description: 'true allows analysis, false turns it off' },
  }),
  {
    name: 'get_pgn',
    title: 'Export chess PGN',
    description: 'Export a chess game as PGN (finished or ongoing) with players, result, time control and termination.',
    inputSchema: { type: 'object', properties: { game_id: GAME_ID, token: str('Your token; required without game_id') }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_games',
    title: 'List chess games',
    description:
      'List chess games on this server (to resume one or start a new game from it with create_game): id, players, ply, side to move or result. Default: ongoing games created or played through MCP. ' +
      'With player: any game (also web-client games) where a player name contains that text, e.g. to find a player\'s previous games to start from. Tokens are not shown; ' +
      'ongoing games your web-app account created are marked recoverable (recover_token).',
    inputSchema: {
      type: 'object',
      properties: {
        status: str('ongoing (default), over or all', { enum: ['ongoing', 'over', 'all'] }),
        player: str('Case-insensitive part of a player name; searches every game, not only MCP ones', { maxLength: 40 }),
        limit: int('Max games (1-50, default 20)', 1, 50),
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'recover_token',
    title: 'Recover lost chess token',
    description:
      'Get a new token for a side of an ongoing chess game you created, when its token was lost (e.g. an earlier chat or session ended). ' +
      'Works for games created with the same web-app account (the server default key or your X-Api-Key header); list_games marks them "recoverable". ' +
      'The old token of that side stops working, the side shows as not connected and pending draw/takeback offers are dropped. ' +
      'Give side when both sides are yours; never recover the side the user plays in the browser.',
    inputSchema: {
      type: 'object',
      properties: {
        game_id: str('Game id (see list_games)', { pattern: '^[A-Za-z0-9]{10}$' }),
        side: str('Side to recover. Required when you created both sides', { enum: ['white', 'black'] }),
      },
      required: ['game_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'get_links',
    title: 'Get chess game links',
    description:
      'Show the links of a chess game again: the watch link (no token) and the join link of each side (with its token), e.g. when the user lost theirs. ' +
      'No token is changed, so links already in use keep working. Join links are only for games created with the same web-app account ' +
      '(the server default key or your X-Api-Key header), without sides bound to another account; an admin account gets every side of any game. ' +
      'Never the server engine\'s side. Give a join link only to whoever plays that side and never move with the user\'s token. ' +
      'Games older than stored tokens have no join link to show: recover_token gives a new one.',
    inputSchema: {
      type: 'object',
      properties: { game_id: str('Game id (see list_games)', { pattern: '^[A-Za-z0-9]{10}$' }) },
      required: ['game_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'list_library_games',
    title: 'List saved chess games',
    description:
      "List saved chess games in the user's web-app account (My games): id, date, players, result, length. Use an id as create_game library_game_id. " +
      'Needs the account\'s API key (Settings → API keys in the web app) unless the server has a default.',
    inputSchema: {
      type: 'object',
      properties: {
        library_key: str('API key of the web-app account; optional when the server has a default'),
        limit: int('Max games (1-100, default 20), newest first', 1, 100),
        offset: int('Skip this many games', 0),
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'analyze_position',
    title: 'Analyse chess position',
    description:
      'Stockfish analysis of a chess position (analyse, evaluate, best move, engine eval): evaluation, search depth and the best line(s) in UCI and SAN. ' +
      'Position: a game on this server (game_id or token; its current position, or after "ply" moves), a FEN, a PGN or a saved library game. ' +
      "Scores are from White's point of view: +1.20 = White is better by 1.2 pawns, #3 = White mates in 3, #-3 = Black mates in 3. " +
      'When you play against the user, do not use it to choose your own moves unless they ask.',
    inputSchema: {
      type: 'object',
      properties: {
        game_id: str('Analyse a game on this server (finished, or ongoing without a human player when fair play blocks live analysis). Only one of game_id/token, fen, pgn, library_game_id', { pattern: '^[A-Za-z0-9]{10}$' }),
        token: str('Your token, instead of game_id'),
        fen: str('Analyse this FEN', { maxLength: 100 }),
        pgn: str('Analyse a PGN game (mainline; a [FEN] tag is honoured): its final position, or the one after "ply" moves', { maxLength: 60000 }),
        library_game_id: int("Analyse a game saved in the user's web-app library (ids from list_library_games)", 1),
        library_key: str("API key of the user's web-app account. Only with library_game_id; optional when the server has a default"),
        ply: int('With a game, pgn or library game: the position after this many plies (half-moves). Default: the last position', 0),
        lines: int('How many best lines to return (1-3, default 1)', 1, 3),
        depth: int('Search depth in plies. Default and maximum: the server cap', 1, 60),
        time_ms: int('Search time in ms (default 2000), up to the server cap', 100, 60_000),
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
];

const SIDE_NAME = str('Side: "white" or "black"', { enum: ['white', 'black'] });
const RO = { readOnlyHint: true, openWorldHint: false };
/** Fair-play (anti-cheat) tools: only for admin accounts (X-Api-Key, or the server's default key, of a web-app admin). */
export const ADMIN_TOOLS = [
  {
    name: 'anticheat_reports',
    title: 'Fair-play reports (admin)',
    description:
      'Admin only. Fair-play (anti-cheat) reports of finished games, newest first: per human side a 0-100 suspicion score from Stockfish match rate (top1 = share of engine first choices), ' +
      'average centipawn loss (acpl), think-time evenness and time spent away from the tab while on move. Flagged = score at or above the flag threshold. A score is a hint for review, never proof.',
    inputSchema: {
      type: 'object',
      properties: {
        review: str('"open" = flagged and not reviewed yet (default when flagged is not given), "cleared", "confirmed", or "any"', { enum: ['open', 'cleared', 'confirmed', 'any'] }),
        flagged: { type: 'boolean', description: 'Only flagged reports (default false when review is given)' },
        user: str('Only this web-app account'),
        status: str('Scan status: pending, done, skipped (too short) or error', { enum: ['pending', 'done', 'skipped', 'error'] }),
        min_score: int('Only reports scoring at least this (implies flagged false unless given)', 0, 100),
        max_score: int('Only reports scoring at most this, e.g. below the flag threshold to see unflagged games (implies flagged false unless given)', 0, 100),
        limit: int('Most reports to return (default 20)', 1, 200),
      },
      additionalProperties: false,
    },
    annotations: RO,
  },
  {
    name: 'anticheat_game',
    title: 'Fair-play report of a game (admin)',
    description: 'Admin only. Fair-play report of both human sides of one game, with per-move engine rank and centipawn loss, plus the think time of each move and ' +
      'tab leaving per side (also while the game runs, plus the latest live scan from anticheat_live_scan), and engine lookups: analyze_position calls on the position of the game while it ran, by whom, and whether the engine move was then played (also for bot games; refused in an ongoing game you play in unless its fair_view rule is on).',
    inputSchema: { type: 'object', properties: { game_id: GAME_ID }, required: ['game_id'], additionalProperties: false },
    annotations: RO,
  },
  {
    name: 'anticheat_player',
    title: 'Fair-play summary of a player (admin)',
    description: 'Admin only. Fair-play totals of one web-app account over its scanned games (average and highest score, flags, reviews, match rate, ACPL) plus its latest reports.',
    inputSchema: { type: 'object', properties: { user: str('Web-app username') }, required: ['user'], additionalProperties: false },
    annotations: RO,
  },
  {
    name: 'anticheat_review',
    title: 'Review a fair-play flag (admin)',
    description: 'Admin only. Record a verdict on one side of a game: "cleared" (nothing wrong), "confirmed" (engine help) or "open" (undo the verdict). ' +
      'Only the user decides: never confirm on your own judgement. Voiding the game or banning the account is done on the admin page.',
    inputSchema: {
      type: 'object',
      properties: { game_id: GAME_ID, side: SIDE_NAME, review: str('cleared, confirmed or open', { enum: ['cleared', 'confirmed', 'open'] }), note: str('Why (optional, up to 500 chars)', { maxLength: 500 }) },
      required: ['game_id', 'side', 'review'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'anticheat_live_scan',
    title: 'Live fair-play scan of an ongoing game (admin)',
    description: 'Admin only. Engine-scan an ongoing game as played so far: per human side engine top1/top3 match, ACPL, per-move rank and loss, ' +
      'think times, tab leaving and a provisional score. Incremental (only new moves are analysed), kept in memory only: it never flags, never counts ' +
      'in player totals, and the normal scan still runs when the game ends. Refused in a game you play in unless its fair_view rule is on.',
    inputSchema: {
      type: 'object',
      properties: { game_id: GAME_ID, wait: { type: 'boolean', description: 'Wait up to about 25 s for the scan to finish (default true); else check later with anticheat_game' } },
      required: ['game_id'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'anticheat_scan',
    title: 'Scan a game for fair play (admin)',
    description: 'Admin only. Queue a finished game for a (new) fair-play scan of its human sides; check the result later with anticheat_game. ' +
      'For a game still being played use anticheat_live_scan.',
    inputSchema: { type: 'object', properties: { game_id: GAME_ID }, required: ['game_id'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'anticheat_settings',
    title: 'Fair-play settings (admin)',
    description: 'Admin only. Show the fair-play settings (anticheat_*: on/off switches per signal, scan depth, minimum moves, flag threshold), or change some with "set" ' +
      '({key: value}; null = back to the env value). Change settings only when the user asks.',
    inputSchema: {
      type: 'object',
      properties: { set: { type: 'object', description: 'Settings to change, e.g. {"anticheat_flag_score": 80, "anticheat_focus": false}', additionalProperties: { type: ['boolean', 'integer', 'null'] } } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'pause_game',
    title: 'Pause or resume a game (admin)',
    description: 'Admin only. Pause (technical pause) or resume an ongoing game: while paused no time runs and nobody can move or take back; resuming moves every running deadline on by the length of the pause. ' +
      'Only when the user asks. Recorded in the admin log.',
    inputSchema: { type: 'object', properties: { game_id: GAME_ID, paused: { type: 'boolean', description: 'true = pause, false = resume' } }, required: ['game_id', 'paused'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
];
const ADMIN_NAMES = new Set(ADMIN_TOOLS.map((t) => t.name));

const USER_REF = str('Account id or username');
const WRITE = { readOnlyHint: false, openWorldHint: false };
/** Web-app user and API key admin: only with an admin account's API key sent by the caller as X-Api-Key (never the server's default key). */
export const USER_ADMIN_TOOLS = [
  {
    name: 'admin_list_users',
    title: 'List web-app accounts (admin)',
    description: 'Admin only. Web-app accounts, newest first: id, username, display name, admin (env = through ADMIN_USERS, granted = on the admin page), bot, banned, API key count, saved games, last seen.',
    inputSchema: {
      type: 'object',
      properties: {
        query: str('Only accounts whose username or display name contains this (case ignored)'),
        admin: { type: 'boolean', description: 'Only admins (true) or only non-admins (false)' },
        banned: { type: 'boolean', description: 'Only banned (true) or only not banned (false) accounts' },
        bot: { type: 'boolean', description: 'Only bot accounts (true) or only people (false)' },
        limit: int('Most accounts to return (default 50)', 1, 500),
      },
      additionalProperties: false,
    },
    annotations: RO,
  },
  {
    name: 'admin_get_user',
    title: 'Show a web-app account (admin)',
    description: 'Admin only. One account: id, username, display name, admin, bot, ban, and its API keys (id, label, prefix, created, last used; never the key itself).',
    inputSchema: { type: 'object', properties: { user: USER_REF }, required: ['user'], additionalProperties: false },
    annotations: RO,
  },
  {
    name: 'admin_create_user',
    title: 'Create a web-app account (admin)',
    description: 'Admin only. New account (works while registration is closed). Only when the user asks; use the password they chose, or tell them the one you set.',
    inputSchema: {
      type: 'object',
      properties: {
        username: str('3-24 letters, digits, _ or -', { pattern: '^[A-Za-z0-9_-]{3,24}$' }),
        password: str('At least 8 characters', { minLength: 8, maxLength: 1024 }),
        admin: { type: 'boolean', description: 'Make it an admin (default false)' },
      },
      required: ['username', 'password'],
      additionalProperties: false,
    },
    annotations: { ...WRITE, destructiveHint: false, idempotentHint: false },
  },
  {
    name: 'admin_update_user',
    title: 'Change a web-app account (admin)',
    description: 'Admin only. Change one or more things of an account, applied in this order: name, bot, admin, password, banned, logout (stops at the first error and says what was applied). ' +
      'A new password or a ban logs the account out everywhere; a ban also stops its API keys. Admins can\'t be banned (revoke admin first), ADMIN_USERS admins can\'t lose admin here, ' +
      'and you can\'t ban, log out or un-admin your own account. Only on the user\'s explicit request. Accounts are deleted on the admin page only.',
    inputSchema: {
      type: 'object',
      properties: {
        user: USER_REF,
        name: str('Display name; "" = show the username', { maxLength: 40 }),
        bot: { type: 'boolean', description: 'Bot account (rated on the Bots ladder from its next game)' },
        admin: { type: 'boolean', description: 'Grant (true) or take away (false) admin rights' },
        password: str('New password, at least 8 characters', { minLength: 8, maxLength: 1024 }),
        banned: { type: 'boolean', description: 'Ban (true) or unban (false)' },
        ban_reason: str('Reason for a ban (optional, up to 200 chars)', { maxLength: 200 }),
        logout: { type: 'boolean', description: 'true = end every session of the account' },
      },
      required: ['user'],
      additionalProperties: false,
    },
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: false },
  },
  {
    name: 'admin_api_keys',
    title: 'Manage an account\'s API keys (admin)',
    description: 'Admin only. create (optional label) a new API key for an account, rotate (key_id: new secret, same label) or revoke (key_id) one; key ids from admin_get_user. ' +
      'A new or rotated key is shown once: hand it to the user and never use, store or repeat it yourself. A rotated or revoked key stops working at once. Only when the user asks.',
    inputSchema: {
      type: 'object',
      properties: {
        user: USER_REF,
        action: str('create, rotate or revoke', { enum: ['create', 'rotate', 'revoke'] }),
        label: str('Label of a new key (optional)', { maxLength: 40 }),
        key_id: int('Key to rotate or revoke', 1),
      },
      required: ['user', 'action'],
      additionalProperties: false,
    },
    annotations: { ...WRITE, destructiveHint: true, idempotentHint: false },
  },
];
const USER_ADMIN_NAMES = new Set(USER_ADMIN_TOOLS.map((t) => t.name));

const pct = (x) => (x == null ? '-' : `${Math.round(x * 100)}%`);
/** One fair-play report as a line (plus per-move detail when present). */
function reportText(r) {
  const who = `${r.user ? `@${r.user}` : r.name || 'guest'} (${r.side})${r.opponent ? ` vs ${r.opponent}` : ''}`;
  const head = `Game ${r.game_id} ${r.result ?? ''}${r.voided ? ' [voided]' : ''}: ${who}`;
  const looked = r.lookups ? `; ENGINE LOOKUPS during the game: ${r.lookups}` : '';
  if (r.status !== 'done') return `${head}: ${r.status}${r.error ? ` (${r.error})` : ''}${looked}`;
  const parts = [`score ${r.score}${r.flagged ? ' FLAGGED' : ''}${r.review ? `, reviewed: ${r.review}${r.reviewer ? ` by ${r.reviewer}` : ''}` : ''}`];
  if (r.engine) parts.push(`engine top1 ${pct(r.engine.top1)}, top3 ${pct(r.engine.top3)}, ACPL ${r.engine.acpl} over ${r.engine.moves_scored} moves`);
  if (r.times) parts.push(`think time avg ${(r.times.mean_ms / 1000).toFixed(1)}s, spread ${r.times.cv}`);
  if (r.focus) parts.push(`left the tab ${r.focus.blurs ?? 0}x for ${Math.round((r.focus.away_ms ?? 0) / 1000)}s${r.focus.away_share != null ? ` (${pct(r.focus.away_share)} of think time)` : ''}`);
  let out = `${head}: ${parts.join('; ')}${looked}${r.note ? `. Note: ${r.note}` : ''}`;
  if (r.moves?.length) out += `\n  per move (ply:rank/cp lost, - = not in top 3): ${r.moves.map((m) => `${m.ply}:${m.rank || '-'}/${m.loss}`).join(' ')}`;
  return out;
}

/** Engine lookups of a game's live positions (acGame lookups) as text. */
function lookupsText(ls) {
  if (!ls?.length) return '\nEngine lookups: none (no analyze_position call on a position of this game while it was played).';
  const rows = ls.map((l) => {
    const who = l.user ? `@${l.user}${l.own ? ' (plays that side)' : ''}` : `no account (${l.ip || '?'})`;
    const then = l.taken_back ? 'position later taken back' : l.played == null ? 'not played yet' : `played ${l.played}${l.followed ? ' = engine choice' : ''}`;
    return `  ply ${l.ply}, ${l.side} to move, ${new Date(l.at).toISOString()}: by ${who}; engine best ${l.best ?? '-'}, ${then}`;
  });
  return `\nEngine lookups (analyze_position on the live position): ${ls.length}, ${ls.filter((l) => l.followed).length} followed\n${rows.join('\n')}`;
}

/** A live scan (acGame live.scan) as text. */
function liveScanText(ls) {
  if (!ls) return '';
  const head = `\nLive scan (provisional, not stored) to ply ${ls.ply}${ls.behind ? `, ${ls.behind} ply(s) behind the game` : ''}: ${ls.status}${ls.error ? ` (${ls.error})` : ''}`;
  const sides = ls.sides.map((r) => {
    const who = `${r.user ? `@${r.user}` : r.name || 'guest'} (${r.side})`;
    const parts = [r.score != null ? `score ${r.score}` : `no score yet (${r.error})`];
    if (r.engine?.moves_scored) parts.push(`engine top1 ${pct(r.engine.top1)}, top3 ${pct(r.engine.top3)}, ACPL ${r.engine.acpl} over ${r.engine.moves_scored} moves`);
    if (r.times) parts.push(`think time avg ${(r.times.mean_ms / 1000).toFixed(1)}s, spread ${r.times.cv}`);
    if (r.focus) parts.push(`left the tab ${r.focus.blurs ?? 0}x for ${Math.round((r.focus.away_ms ?? 0) / 1000)}s`);
    let out = `  ${who}: ${parts.join('; ')}`;
    if (r.moves?.length) out += `\n    per move (ply:rank/cp lost, - = not in top 3): ${r.moves.map((m) => `${m.ply}:${m.rank || '-'}/${m.loss}`).join(' ')}`;
    return out;
  });
  return [head, ...sides].join('\n');
}

const fail = (message) => {
  throw Object.assign(new Error(message), { status: 400, code: 'invalid_arguments' });
};
const optStr = (v, k) => (v === undefined || typeof v === 'string' ? v : fail(`"${k}" must be a string`));
const optInt = (v, k) => (v === undefined || Number.isInteger(v) ? v : fail(`"${k}" must be an integer`));
const reqStr = (v, k) => (typeof v === 'string' && v ? v : fail(`"${k}" is required`));

const KEY_RE = /^ck_[A-Za-z0-9_-]{20,100}$/;

/**
 * Read the user's saved games from the web app (PHP, api/games.php) with an account API key.
 * query: { id } for one game, else { limit, offset }. Throws the API error shape.
 */
export async function libraryFetch(base, key, query = {}) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) {
    throw { status: 400, code: 'invalid_library_key', message: 'A web-app API key is required ("ck_…", from Settings → API keys in the web app)' };
  }
  const root = new URL(base);
  if (!root.pathname.endsWith('/')) root.pathname += '/';
  const u = new URL('api/games.php', root);
  if (query.id != null) u.searchParams.set('id', String(query.id));
  else {
    u.searchParams.set('limit', String(query.limit ?? 20));
    u.searchParams.set('offset', String(query.offset ?? 0));
  }
  let r;
  try {
    r = await fetch(u, { headers: { 'X-Api-Key': key, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000) });
  } catch (e) {
    throw { status: 0, code: 'library_unreachable', message: `Game library unreachable at ${u.origin} (${e.cause?.code || e.message})` };
  }
  const data = await r.json().catch(() => null);
  if (!r.ok || !data) {
    const code = r.status === 401 ? 'invalid_library_key' : r.status === 404 ? 'not_found' : 'library_error';
    throw { status: r.status, code, message: data?.error || `Game library answered HTTP ${r.status}` };
  }
  return data;
}

/** create_game start options (fen / pgn / from_game / library game, + ply) into the REST body fields. */
async function startOpts(a, backend, opts) {
  const sources = ['fen', 'pgn', 'from_game_id', 'library_game_id'].filter((k) => a[k] !== undefined);
  if (sources.length > 1) fail(`Give only one of fen, pgn, from_game_id, library_game_id (got ${sources.join(', ')})`);
  if (optInt(a.ply, 'ply') !== undefined && !['pgn', 'from_game_id', 'library_game_id'].includes(sources[0])) fail('"ply" needs pgn, from_game_id or library_game_id');
  if (a.library_key !== undefined && sources[0] !== 'library_game_id') fail('"library_key" only goes with library_game_id');
  if (a.ply !== undefined) opts.ply = a.ply;
  if (optStr(a.fen, 'fen') !== undefined) opts.fen = a.fen;
  if (optStr(a.pgn, 'pgn') !== undefined) opts.pgn = a.pgn;
  if (optStr(a.from_game_id, 'from_game_id') !== undefined) opts.from_game = a.from_game_id;
  if (optInt(a.library_game_id, 'library_game_id') !== undefined) {
    const rec = await backend.library(optStr(a.library_key, 'library_key') || backend.libraryKey, { id: a.library_game_id });
    const moves = Array.isArray(rec.moves) ? rec.moves : [];
    if (a.ply !== undefined && a.ply > moves.length) fail(`"ply" must be between 0 and ${moves.length} for library game ${rec.id}`);
    const who = rec.white && rec.black ? ` (${rec.white} vs ${rec.black})` : '';
    Object.assign(opts, {
      fen: rec.startFen,
      moves,
      source: `library game #${rec.id}${who}${a.ply !== undefined && a.ply < moves.length ? ` after ply ${a.ply}` : ''}`.slice(0, 80),
    });
  }
}

/** "5+3" style label: minutes + increment seconds. */
const tc = (c) => `${+(c.initial_ms / 60000).toFixed(2)}+${+(c.increment_ms / 1000).toFixed(1)}`;

function moveList(moves, startFen) {
  const [, turn = 'w', , , , full = '1'] = (startFen || '').split(' ');
  const first = parseInt(full, 10) || 1;
  const off = turn === 'b' ? 1 : 0; // black moves first: numbering starts with "N..."
  const out = [];
  moves.forEach((m, i) => {
    const k = i + off;
    const n = first + Math.floor(k / 2);
    out.push(k % 2 ? (i === 0 ? `${n}... ${m.san}` : m.san) : `${n}. ${m.san}`);
  });
  return out.join(' ') || '(none)';
}

/** Plies played in this game (a custom start's copied history not counted). */
const played = (s) => s.ply - (s.start_ply || 0);

/** Human/LLM-readable game state. */
export function describe(s, link) {
  const lines = [];
  const who = s.you ? `; you are ${s.you}` : '';
  if (s.status === 'ongoing') {
    const left = s.deadline_at ? Math.max(0, Math.round((s.deadline_at - (s.paused?.at ?? Date.now())) / 1000)) : null;
    const yours = s.you ? (s.you === s.turn ? ' (YOUR MOVE)' : ' (opponent to move)') : '';
    const time = left === null ? '' : s.clock && played(s) >= 2 ? `, ${left}s on ${s.turn}'s clock` : `, ${left}s left for this move`;
    lines.push(`Game ${s.game_id}: ply ${s.ply}, ${s.turn} to move${yours}${who}${s.in_check ? ', in check' : ''}${time}.`);
    if (s.paused) lines.push(`PAUSED by an admin${s.paused.by ? ` (${s.paused.by})` : ''}: no moves until it is resumed; time stands still. Keep waiting with wait_since_ply.`);
  } else {
    lines.push(`Game ${s.game_id} is over: ${s.status} ${s.result}${s.reason ? ` (${s.reason})` : ''}${s.winner ? `, ${s.winner} wins` : ''}${who}.`);
  }
  const chess = new Chess(s.fen);
  lines.push('', chess.ascii(), `FEN: ${s.fen}`);
  if (s.source || (s.start_fen && s.start_fen !== DEFAULT_POSITION)) lines.push(`Started from ${s.source || 'a custom position'}${s.start_ply ? ` (history from ${s.start_fen})` : `: ${s.start_fen}`}`);
  lines.push(`Moves: ${moveList(s.moves, s.start_fen)}`);
  if (s.start_ply) lines.push(`(The first ${s.start_ply} plies are the start's history; this game continues from ply ${s.start_ply}.)`);
  if (s.status === 'ongoing') lines.push(`Legal moves (UCI): ${chess.moves({ verbose: true }).map((m) => m.lan).join(' ')}`);
  const p = s.players || {};
  const name = (c) => `${p[c]?.name || c}${p[c]?.connected ? '' : ' (not connected)'}`;
  const sec = (ms) => Math.round(ms / 100) / 10;
  const time = s.clock
    ? `Clock ${sec(s.clock.initial_ms)}s + ${sec(s.clock.increment_ms)}s/move; left: white ${sec(s.clocks.white)}s, black ${sec(s.clocks.black)}s${played(s) < 2 ? ` (clocks start after both first moves, each within ${sec(s.move_time_ms)}s)` : ''}`
    : `Move time ${s.move_time_ms} ms`;
  lines.push(`Players: white ${name('white')}, black ${name('black')}. ${time}. Watch: ${link(s.game_id)}`);
  const rule = s.clock ? `clock ${tc(s.clock)}` : `${sec(s.move_time_ms)}s per move`;
  lines.push(`Rules: ${s.rated === false ? 'casual' : 'ranked'}${s.unrated === 'guest' && s.status === 'ongoing' ? ' (counts once both sides are accounts)' : s.unrated && s.rated !== false ? ` (not rated: ${s.unrated})` : ''}, ${rule}, premoves ${s.premoves === false ? 'off' : 'allowed'}, eval bar ${s.eval_bar ? 'allowed' : 'off'}, analysis ${s.analysis ? 'allowed' : 'off'} (web client), fair-play data ${s.fair_view ? 'visible' : 'hidden'} to admins who play in it until the end${s.auto_takeback ? `, takebacks by ${s.auto_takeback} granted at once` : ''}.`);
  const o = s.offers || {};
  const tail = (c, verb) => (!s.you ? '' : c === s.you ? ' (yours, waiting for the opponent)' : `: answer with ${verb} accept or decline`);
  if (o.draw) lines.push(`Draw offered by ${o.draw}${tail(o.draw, 'draw')}.`);
  if (o.takeback) {
    const what = o.takeback_kind === 'offer' ? `Takeback offered by ${o.takeback} (undoes ${o.takeback === 'white' ? 'black' : 'white'}'s last move)` : `Takeback requested by ${o.takeback}`;
    lines.push(`${what}${tail(o.takeback, 'takeback')}.`);
  }
  if (o.casual) lines.push(`Casual game asked for by ${o.casual}${tail(o.casual, 'casual')}.`);
  if (s.status === 'ongoing' && s.login_required && s.you && !p[s.you]?.user) {
    lines.push('This ranked game needs an account on your side: send a bot account\'s API key (X-Api-Key), or ask for a casual game with casual request before the first move.');
  }
  if (s.status === 'ongoing' && played(s) < 2) lines.push('Abort is possible until both sides have made their first move.');
  return lines.join('\n');
}

async function callTool(backend, name, a = {}, link) {
  if (typeof a !== 'object' || a === null || Array.isArray(a)) fail('arguments must be an object');
  if (ADMIN_NAMES.has(name) && !(backend.anticheat && (await backend.isAdmin()))) {
    throw { status: 403, code: 'not_admin', message: 'Admin tools need a web-app admin account: send an admin\'s API key as X-Api-Key (or set the server\'s default key to one)' };
  }
  if (USER_ADMIN_NAMES.has(name) && !(backend.users && (await backend.isUserAdmin()))) {
    throw { status: 403, code: 'not_admin', message: 'User admin tools need an admin\'s API key in your own X-Api-Key header (the server\'s default key does not count)' };
  }
  // game_id may be left out when a token is given: the token names its game.
  const gameId = async (token) => optStr(a.game_id, 'game_id') || (token ? backend.lookup(token) : fail('"game_id" or "token" is required'));
  const choice = (k, allowed) => (allowed.includes(a[k]) ? a[k] : fail(`"${k}" must be one of: ${allowed.join(', ')}`));
  // human_name / engine_name land on a colour only once the sides are known (human_side may be random).
  const sideNames = (opts, human, engine) => {
    for (const [k, c] of [['human_name', human], ['engine_name', engine]]) {
      if (!optStr(a[k], k)) continue;
      if (opts[c]) fail(`"${k}" and "${c}_name" both name ${c}`);
      opts[c] = { name: a[k] };
    }
  };
  switch (name) {
    case 'create_game': {
      const opts = {};
      if (optInt(a.move_time_ms, 'move_time_ms') !== undefined) opts.move_time_ms = a.move_time_ms;
      if (optInt(a.clock_initial_ms, 'clock_initial_ms') !== undefined) {
        opts.clock = { initial_ms: a.clock_initial_ms, increment_ms: optInt(a.clock_increment_ms, 'clock_increment_ms') ?? 0 };
      } else if (a.clock_increment_ms !== undefined) fail('"clock_increment_ms" needs "clock_initial_ms"');
      // Agents are slow movers: default to 10 min per move instead of the API's 30 s.
      if (!opts.clock && opts.move_time_ms === undefined) opts.move_time_ms = MCP_DEFAULT_MOVE_MS;
      if (a.premoves !== undefined) {
        if (typeof a.premoves !== 'boolean') fail('"premoves" must be a boolean');
        opts.premoves = a.premoves;
      }
      if (a.eval_bar !== undefined) {
        if (typeof a.eval_bar !== 'boolean') fail('"eval_bar" must be a boolean');
        opts.eval_bar = a.eval_bar;
      }
      if (a.analysis !== undefined) {
        if (typeof a.analysis !== 'boolean') fail('"analysis" must be a boolean');
        opts.analysis = a.analysis;
      }
      if (a.fair_view !== undefined) {
        if (typeof a.fair_view !== 'boolean') fail('"fair_view" must be a boolean');
        opts.fair_view = a.fair_view;
      }
      if (a.rated !== undefined) {
        if (typeof a.rated !== 'boolean') fail('"rated" must be a boolean');
        opts.rated = a.rated;
      }
      if (a.auto_takeback !== undefined && typeof a.auto_takeback !== 'boolean') fail('"auto_takeback" must be a boolean');
      if (optStr(a.white_name, 'white_name')) opts.white = { name: a.white_name };
      if (optStr(a.black_name, 'black_name')) opts.black = { name: a.black_name };
      if (optStr(a.engine_side, 'engine_side')) opts.engine = { side: a.engine_side, level: optInt(a.engine_level, 'engine_level') ?? 5 };
      await startOpts(a, backend, opts);
      if (optStr(a.agent_side, 'agent_side')) {
        if (a.human_side !== undefined || opts.engine) fail('"agent_side" can\'t be combined with "human_side" or "engine_side"');
        if (a.human_name !== undefined || a.engine_name !== undefined) fail('"human_name" / "engine_name" need "human_side" or "engine_side"');
        const pick = choice('agent_side', ['white', 'black', 'random']);
        const mine = pick === 'random' ? (Math.random() < 0.5 ? 'white' : 'black') : pick;
        const other = mine === 'white' ? 'black' : 'white';
        if (a.auto_takeback) fail('"auto_takeback" is only for games against the user');
        const full = await backend.create({ ...opts, agent_sides: [mine] });
        const { [`${other}_token`]: otherToken, ...s } = full;
        Object.assign(s, { agent_side: mine, token: s[`${mine}_token`], other_side: other, other_token: otherToken });
        return {
          s,
          text:
            `Created game ${s.game_id}. You play ${mine}; your token: ${s.token}\nKeep it secret; pass it to make_move/get_board.\n` +
            `The other agent plays ${other}: give it this token privately (never post it, never move with it): ${otherToken}\n` +
            `It plays under its own bot account once it calls get_board/make_move with that token and its own API key.\n` +
            `Spectator link: ${link(s.game_id)}\n\n${describe({ ...s, you: mine }, link)}`,
        };
      }
      if (optStr(a.human_side, 'human_side')) {
        const human = choice('human_side', ['white', 'black', 'random']);
        const side = human === 'random' ? (Math.random() < 0.5 ? 'white' : 'black') : human;
        if (opts.engine) {
          // User vs the server engine: the user plays in the browser, the agent only spectates.
          if (human !== 'random' && human === opts.engine.side) fail('"human_side" and "engine_side" must differ');
          opts.engine.side = side === 'white' ? 'black' : 'white';
          sideNames(opts, side, opts.engine.side);
          if (a.auto_takeback) opts.auto_takeback = side;
          const { [`${side}_token`]: humanToken, ...s } = await backend.create(opts);
          Object.assign(s, { human_side: side, human_link: link(s.game_id, humanToken) });
          return {
            s,
            text:
              `Created game ${s.game_id}: the user plays ${side} against Stockfish (level ${opts.engine.level}). You have no token: you only spectate.\n` +
              `Give the user this link to play ${side} in the browser (it contains their token; never post the bare token):\n${s.human_link}\n` +
              `To spectate, call get_board with game_id "${s.game_id}" and wait_since_ply.\n\n${describe(s, link)}`,
          };
        }
        const agent = side === 'white' ? 'black' : 'white';
        sideNames(opts, side, agent);
        if (a.auto_takeback) opts.auto_takeback = side;
        const full = await backend.create({ ...opts, agent_sides: [agent] });
        const { [`${side}_token`]: humanToken, ...s } = full;
        Object.assign(s, { human_side: side, human_link: link(s.game_id, humanToken), agent_side: agent, token: s[`${agent}_token`] });
        return {
          s,
          text:
            `Created game ${s.game_id}. You play ${agent}; your token: ${s.token}\nKeep it secret; pass it to make_move/get_board.\n` +
            `Give the user this link to play ${side} in the browser (it contains their token; do not move for ${side}):\n${s.human_link}\n\n${describe({ ...s, you: agent }, link)}`,
        };
      }
      if (opts.engine) {
        const other = opts.engine.side === 'white' ? 'black' : 'white';
        sideNames(opts, other, opts.engine.side);
      } else if (a.human_name !== undefined || a.engine_name !== undefined) fail('"human_name" / "engine_name" need "human_side" or "engine_side"');
      if (a.auto_takeback) opts.auto_takeback = 'both';
      const s = await backend.create({ ...opts, agent_sides: ['white', 'black'].filter((c) => c !== opts.engine?.side) });
      const tokens = ['white', 'black'].filter((c) => s[`${c}_token`]).map((c) => `${c}_token: ${s[`${c}_token`]}`);
      return { s, text: `Created game ${s.game_id}.\n${tokens.join('\n')}\nKeep tokens secret; pass one to make_move/get_board.\n\n${describe(s, link)}` };
    }
    case 'make_move': {
      const token = reqStr(a.token, 'token');
      const s = await backend.move(await gameId(token), token, reqStr(a.move, 'move'));
      return { s, text: `Played ${s.moves.at(-1)?.san}.\n\n${describe(s, link)}` };
    }
    case 'get_board': {
      const token = optStr(a.token, 'token') || null;
      const id = await gameId(token);
      const since = optInt(a.wait_since_ply, 'wait_since_ply');
      if (since !== undefined && since < 0) fail('"wait_since_ply" must be >= 0');
      const s = since === undefined ? await backend.get(id, token) : await backend.wait(id, since, token);
      return { s, text: describe(s, link) };
    }
    case 'resign':
    case 'abort': {
      const token = reqStr(a.token, 'token');
      const s = await backend[name](await gameId(token), token);
      return { s, text: `${name === 'resign' ? 'Resigned' : 'Aborted'}.\n\n${describe(s, link)}` };
    }
    case 'draw':
    case 'takeback': {
      const token = reqStr(a.token, 'token');
      const act = choice('action', name === 'draw' ? ['offer', 'accept', 'decline'] : ['request', 'offer', 'grant', 'accept', 'decline']);
      const s = await backend[name](await gameId(token), token, act);
      const what = name === 'draw' ? 'Draw' : 'Takeback';
      const done = { grant: 'granted', offer: 'offered', request: 'requested', accept: 'accepted', decline: 'declined' }[act];
      // A request or offer can be granted on the spot (auto_takeback, or it met the opponent's own).
      if (name === 'takeback' && (act === 'grant' || ((act === 'request' || act === 'offer') && !s.offers?.takeback))) return { s, text: `Takeback done.

${describe(s, link)}` };
      return { s, text: `${what} ${done}.\n\n${describe(s, link)}` };
    }
    case 'casual': {
      const token = reqStr(a.token, 'token');
      const act = choice('action', ['request', 'accept', 'decline', 'switch']);
      if (!backend.casual) throw { status: 501, code: 'not_available', message: 'Not available on this transport' };
      const s = await backend.casual(await gameId(token), token, act);
      const text = s.rated === false ? 'The game is casual now.' : act === 'request' ? 'Asked for a casual game; waiting for the opponent.' : 'Request declined: the game stays ranked.';
      return { s, text: `${text}\n\n${describe(s, link)}` };
    }
    case 'set_analysis': {
      const token = reqStr(a.token, 'token');
      if (typeof a.enabled !== 'boolean') fail('"enabled" must be a boolean');
      const s = await backend.rules(await gameId(token), token, a.enabled);
      return { s, text: `Analysis ${a.enabled ? 'allowed' : 'turned off'}.

${describe(s, link)}` };
    }
    case 'get_pgn': {
      const token = optStr(a.token, 'token') || null;
      const text = await backend.pgn(await gameId(token), token);
      return { s: { pgn: text }, text };
    }
    case 'list_games': {
      const status = a.status === undefined ? 'ongoing' : choice('status', ['ongoing', 'over', 'all']);
      const player = (optStr(a.player, 'player') || '').trim();
      const limit = optInt(a.limit, 'limit') ?? 20;
      if (limit < 1 || limit > 50) fail('"limit" must be 1-50');
      const games = await backend.list({ status, player, limit });
      const date = (ms) => new Date(ms).toISOString().slice(0, 10);
      const row = (g) => {
        const p = g.players || {};
        const head = `- ${g.game_id} (${date(g.created_at)}): ${p.white?.name || 'White'} vs ${p.black?.name || 'Black'}, ${g.ply} plies`;
        const from = g.source ? `, from ${g.source}` : '';
        if (g.status !== 'ongoing') return `${head}, ${g.status} ${g.result}${g.reason ? ` (${g.reason.replace(/_/g, ' ')})` : ''}${from}`;
        const clocks = g.clocks ? `, clocks ${Math.round(g.clocks.white / 1000)}s / ${Math.round(g.clocks.black / 1000)}s` : '';
        const offers = [g.offers?.draw && `draw offered by ${g.offers.draw}`, g.offers?.takeback && `takeback ${g.offers.takeback_kind === 'offer' ? 'offered' : 'asked'} by ${g.offers.takeback}`].filter(Boolean);
        return `${head}, ${g.turn} to move${clocks}${from}${offers.length ? `; ${offers.join(', ')}` : ''}${g.recoverable ? ' [recoverable]' : ''}`;
      };
      const what = `${status === 'all' ? '' : `${status} `}game(s)${player ? ` with a player named like "${player}"` : ''}`;
      const text = games.length ? `${games.length} ${what}:\n${games.map(row).join('\n')}` : `No ${what}.`;
      return { s: { games }, text };
    }
    case 'recover_token': {
      const id = reqStr(a.game_id, 'game_id');
      const side = a.side === undefined ? undefined : choice('side', ['white', 'black']);
      const s = await backend.recover(id, side);
      return {
        s,
        text:
          `New token for ${s.you} in game ${s.game_id}: ${s.token}
The old ${s.you} token no longer works. Keep this one secret; pass it to make_move/get_board.
` +
          `Browser link to play ${s.you} (contains the token; only for the user if this is their side): ${link(s.game_id, s.token)}

${describe(s, link)}`,
      };
    }
    case 'get_links': {
      const full = await backend.links(reqStr(a.game_id, 'game_id'));
      const s = { ...full, watch_link: link(full.game_id) };
      const lines = [`Links for game ${s.game_id} (no token was changed).`, `Watch (no token, anyone may have it): ${s.watch_link}`];
      for (const side of ['white', 'black']) {
        if (!(side in s.tokens)) continue;
        if (s.tokens[side]) {
          s[`${side}_link`] = link(s.game_id, s.tokens[side]);
          lines.push(`Play ${side} (contains ${side}'s token: only for whoever plays ${side}): ${s[`${side}_link`]}`);
        } else lines.push(`Play ${side}: no stored token (the game is older than stored tokens); recover_token gives a new link.`);
      }
      if (!Object.keys(s.tokens).length) lines.push('No join links: the sides are the server engine\'s or bound to another account.');
      return { s, text: `${lines.join('\n')}\n\n${describe(s, link)}` };
    }
    case 'list_library_games': {
      const limit = optInt(a.limit, 'limit') ?? 20;
      const offset = optInt(a.offset, 'offset') ?? 0;
      if (limit < 1 || limit > 100 || offset < 0) fail('"limit" must be 1-100 and "offset" >= 0');
      const data = await backend.library(optStr(a.library_key, 'library_key') || backend.libraryKey, { limit, offset });
      const games = (data.games || []).map((g) => ({
        id: g.id, date: g.createdAt ? new Date(g.createdAt * 1000).toISOString().slice(0, 10) : null, white: g.white || null, black: g.black || null,
        result: g.result, plies: g.moves?.length ?? 0, title: g.title || null, mode: g.mode, termination: g.termination || null,
        custom_start: g.startFen !== DEFAULT_POSITION,
      }));
      const row = (g) => `- #${g.id} (${g.date ?? '?'}): ${g.white || '?'} vs ${g.black || '?'}, ${g.result}, ${g.plies} plies, ${g.mode}${g.title ? ` · ${g.title}` : ''}${g.custom_start ? ' · custom start' : ''}`;
      const text = games.length
        ? `${games.length} of ${data.total} saved game(s)${offset ? ` from #${offset + 1}` : ''}:\n${games.map(row).join('\n')}`
        : data.total ? `No saved games past offset ${offset} (total ${data.total}).` : 'No saved games in this account.';
      return { s: { games, total: data.total }, text };
    }
    case 'analyze_position': {
      if (!backend.analyse) throw { status: 501, code: 'not_available', message: 'Stockfish analysis is only available on the HTTP /mcp endpoint of a server with analysis enabled' };
      const token = optStr(a.token, 'token') || null;
      const sources = ['fen', 'pgn', 'library_game_id'].filter((k) => a[k] !== undefined);
      if (optStr(a.game_id, 'game_id') || token) sources.unshift('game_id/token');
      if (sources.length !== 1) fail(sources.length ? `Give only one of game_id/token, fen, pgn, library_game_id (got ${sources.join(', ')})` : 'Give a position: game_id or token, fen, pgn or library_game_id');
      const src = sources[0];
      const ply = optInt(a.ply, 'ply');
      if (ply !== undefined && src === 'fen') fail('"ply" needs a game, pgn or library_game_id');
      if (a.library_key !== undefined && src !== 'library_game_id') fail('"library_key" only goes with library_game_id');
      const want = optInt(a.lines, 'lines') ?? 1;
      if (want < 1 || want > 3) fail('"lines" must be 1-3');
      const depth = optInt(a.depth, 'depth');
      const ms = optInt(a.time_ms, 'time_ms') ?? 2000;
      if ((depth !== undefined && depth < 1) || ms < 100) fail('"depth" must be >= 1 and "time_ms" >= 100');

      let base = DEFAULT_POSITION;
      let moves = [];
      let label;
      if (src === 'game_id/token') {
        const s = await backend.get(await gameId(token), token);
        if (s.status === 'ongoing' && backend.liveBlocked?.(s)) {
          throw { status: 403, code: 'live_game', message: `Game ${s.game_id} is still being played by a person: fair play allows engine analysis only once it is over` };
        }
        base = s.start_fen || DEFAULT_POSITION;
        moves = s.moves.map((m) => m.uci);
        label = `game ${s.game_id}`;
      } else if (src === 'pgn') {
        const c = new Chess();
        try {
          c.loadPgn(reqStr(a.pgn, 'pgn').replace(/\r\n?/g, '\n').replace(/^﻿/, ''));
        } catch (e) {
          throw { status: 400, code: 'invalid_pgn', message: `PGN not readable: ${e.message}` };
        }
        const h = c.history({ verbose: true });
        base = h.length ? h[0].before : c.fen();
        moves = h.map((m) => m.lan);
        label = 'PGN';
      } else if (src === 'library_game_id') {
        const rec = await backend.library(optStr(a.library_key, 'library_key') || backend.libraryKey, { id: optInt(a.library_game_id, 'library_game_id') });
        base = rec.startFen || DEFAULT_POSITION;
        moves = Array.isArray(rec.moves) ? rec.moves : [];
        label = `library game #${rec.id}`;
      } else {
        base = reqStr(a.fen, 'fen').trim().replace(/\s+/g, ' ');
        label = 'FEN';
      }
      let chess;
      try {
        chess = new Chess(base);
      } catch (e) {
        throw { status: 400, code: 'invalid_fen', message: e.message };
      }
      const n = ply ?? moves.length;
      if (n > moves.length) fail(`"ply" must be between 0 and ${moves.length} for this game`);
      for (let i = 0; i < n; i++) {
        try {
          chess.move({ from: moves[i].slice(0, 2), to: moves[i].slice(2, 4), promotion: moves[i][4] });
        } catch {
          throw { status: 422, code: 'illegal_move', message: `Move ${i + 1} (${moves[i]}) is not legal in that position` };
        }
      }
      if (moves.length) label += n < moves.length ? ` after ply ${n} of ${moves.length}` : ` after its last move (ply ${n})`;
      const fen = chess.fen();
      const turn = chess.turn() === 'w' ? 'white' : 'black';
      const head = (rest) => `Stockfish analysis of ${label}: ${rest}\n\n${chess.ascii()}\nFEN: ${fen}`;
      if (chess.isGameOver()) {
        const over = chess.isCheckmate() ? 'checkmate' : chess.isStalemate() ? 'stalemate' : 'draw';
        const what = over === 'checkmate' ? `checkmate, ${turn === 'white' ? 'black' : 'white'} has won` : over === 'stalemate' ? `stalemate (${turn} has no legal move)` : 'a draw (insufficient material, repetition or the 50-move rule)';
        return { s: { fen, turn, over, depth: 0, lines: [] }, text: head(`the game is over here: ${what}. Nothing to analyse.`) };
      }
      let r;
      try {
        r = await backend.analyse(fen, { lines: want, depth, ms });
      } catch (e) {
        if (e.code !== undefined) throw e;
        throw { status: 503, code: 'engine_unavailable', message: `Stockfish did not answer (${e.message}); try again` };
      }
      if (!r.lines.length) throw { status: 503, code: 'engine_unavailable', message: 'Stockfish returned no line; try again' };
      const sign = turn === 'white' ? 1 : -1;
      const lines = r.lines.map((l, i) => {
        const c = new Chess(fen);
        const san = [];
        const uci = [];
        for (const mv of l.pv.slice(0, 12)) {
          try {
            san.push({ san: c.move({ from: mv.slice(0, 2), to: mv.slice(2, 4), promotion: mv[4] }).san });
            uci.push(mv);
          } catch {
            break;
          }
        }
        const cp = l.cp === null ? null : l.cp * sign;
        const mate = l.mate === null ? null : l.mate * sign;
        const score = mate !== null ? `#${mate}` : `${cp >= 0 ? '+' : ''}${(cp / 100).toFixed(2)}`;
        return { rank: i + 1, cp, mate, score, depth: l.depth, best_move: uci[0] ?? null, pv_uci: uci, pv_san: moveList(san, fen) };
      });
      const lim = backend.analysisLimits;
      const capped = lim && ((depth ?? 0) > lim.depth || ms > lim.ms) ? ` Server caps: depth ${lim.depth}, ${lim.ms} ms.` : '';
      const rows = lines.map((l) => `${l.rank}. ${l.score}  best ${l.best_move}: ${l.pv_san}  (UCI: ${l.pv_uci.join(' ')})`);
      return {
        s: { fen, turn, depth: r.depth, lines },
        text: `${head(`${turn} to move, depth ${r.depth}. Scores are from White's point of view (+ is good for White, #N = mate in N, negative = Black mates)${lines.length > 1 ? `; lines are ordered best first for ${turn}` : ''}.${capped}`)}\n\n${rows.join('\n')}`,
      };
    }
    case 'anticheat_reports': {
      const review = optStr(a.review, 'review');
      const bounded = a.min_score !== undefined || a.max_score !== undefined;
      const flagged = a.flagged === undefined ? review === undefined && !bounded : a.flagged === true;
      const d = await backend.anticheat.list({ flagged, review: review === 'any' ? null : review ?? (flagged && a.flagged === undefined ? 'open' : null),
        user: optStr(a.user, 'user') || null, status: optStr(a.status, 'status') || null,
        min_score: optInt(a.min_score, 'min_score') ?? null, max_score: optInt(a.max_score, 'max_score') ?? null, limit: optInt(a.limit, 'limit') ?? 20 });
      const st = d.stats;
      const head = st.enabled ? `Fair play on (flag from score ${st.flag_score}): ${st.open} flag(s) to review, ${st.flagged} flagged in all, ${st.done} scored, ${st.skipped} too short, ${st.pending} waiting, ${st.error} failed.`
        : `Fair play is OFF (anticheat_enabled): finished games are not scanned.`;
      return { s: d, text: `${head}\n\n${d.reports.map(reportText).join('\n') || 'No reports match.'}` };
    }
    case 'anticheat_game': {
      const d = await backend.anticheat.game(reqStr(a.game_id, 'game_id'));
      const lv = d.live;
      const secs = (ms) => `${Math.round(ms / 100) / 10}s`;
      const liveText = lv && (lv.times.length || lv.focus.white.blurs || lv.focus.black.blurs)
        ? `\nThink times by ply: ${lv.times.map((ms, k) => `${lv.start_ply + k + 1}:${secs(ms)}`).join(' ') || '-'}`
          + `\nLeft the tab: white ${lv.focus.white.blurs}x (${secs(lv.focus.white.away_ms)}), black ${lv.focus.black.blurs}x (${secs(lv.focus.black.away_ms)})`
        : '';
      const reports = d.sides.map(reportText).join('\n')
        || `No fair-play report for game ${d.game_id} (${d.status === 'ongoing' ? 'still being played: the stored scan runs once it ends; anticheat_live_scan scans it so far' : 'no human side, or not scanned: try anticheat_scan'}).`;
      return { s: d, text: reports + liveText + liveScanText(lv?.scan) + lookupsText(d.lookups) };
    }
    case 'anticheat_live_scan': {
      const id = reqStr(a.game_id, 'game_id');
      let d = await backend.anticheat.liveScan(id);
      if (a.wait !== false) {
        const until = Date.now() + 25_000;
        while (d.live?.scan?.status === 'running' && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 500));
          d = await backend.anticheat.game(id);
        }
      }
      const ls = d.live?.scan;
      const tail = ls?.status === 'running' ? '\nStill running: check again with anticheat_game.' : '';
      return { s: d, text: `Live fair-play scan of game ${d.game_id}.${liveScanText(ls)}${tail}` };
    }
    case 'anticheat_player': {
      const p = await backend.anticheat.player(reqStr(a.user, 'user'));
      const text = `@${p.user}: ${p.games} report(s), ${p.scored} scored, average score ${p.avg_score ?? '-'}, highest ${p.max_score ?? '-'}, ${p.flagged} flagged `
        + `(${p.confirmed} confirmed, ${p.cleared} cleared). Average engine top1 ${pct(p.avg_top1)}, ACPL ${p.avg_acpl ?? '-'}; left the tab ${p.blurs}x for ${Math.round(p.away_ms / 1000)}s in all.`
        + `${p.recent.length ? `\n\nLatest:\n${p.recent.map(reportText).join('\n')}` : ''}`;
      return { s: p, text };
    }
    case 'anticheat_review': {
      const review = choice('review', ['cleared', 'confirmed', 'open']);
      const r = await backend.anticheat.review(reqStr(a.game_id, 'game_id'), choice('side', ['white', 'black']), review === 'open' ? null : review, optStr(a.note, 'note'));
      return { s: r, text: `Saved. ${reportText(r)}` };
    }
    case 'anticheat_scan': {
      const d = await backend.anticheat.scan(reqStr(a.game_id, 'game_id'));
      return { s: d, text: `Queued for a fair-play scan. Now:\n${d.sides.map(reportText).join('\n')}` };
    }
    case 'anticheat_settings': {
      if (a.set !== undefined && (typeof a.set !== 'object' || a.set === null || Array.isArray(a.set))) fail('"set" must be an object of {key: value}');
      const list = await backend.anticheat.settings(a.set);
      const val = (d) => (d.kind === 'bool' ? (d.value ? 'on' : 'off') : d.value);
      return { s: { settings: list }, text: list.map((d) => `${d.key} = ${val(d)}${d.overridden ? ' (set on the admin page)' : ''}${d.kind === 'int' ? ` [${d.min}-${d.max}]` : ''}: ${d.label}`).join('\n') };
    }
    case 'pause_game': {
      if (!backend.pause) throw new RpcError(E.params, `Unknown tool: ${name}`);
      if (typeof a.paused !== 'boolean') fail('"paused" must be true or false');
      const s = await backend.pause(reqStr(a.game_id, 'game_id'), a.paused);
      return { s, text: `${a.paused ? 'Paused' : 'Resumed'}.\n${describe(s, link)}` };
    }
    case 'admin_list_users': {
      const bool = (k) => (a[k] === undefined || typeof a[k] === 'boolean' ? a[k] : fail(`"${k}" must be true or false`));
      const d = await backend.users.list({ query: optStr(a.query, 'query') ?? '', admin: bool('admin'), banned: bool('banned'), bot: bool('bot'), limit: optInt(a.limit, 'limit') ?? 50 });
      const more = d.matched > d.users.length ? ` (showing ${d.users.length}; raise limit or narrow with query)` : '';
      return { s: d, text: `${d.matched} of ${d.total} account(s) match${more}.\n${d.users.map(userLine).join('\n') || 'None.'}` };
    }
    case 'admin_get_user': {
      const u = await backend.users.get(userRef(a.user));
      return { s: u, text: userText(u) };
    }
    case 'admin_create_user': {
      if (a.admin !== undefined && typeof a.admin !== 'boolean') fail('"admin" must be true or false');
      const u = await backend.users.create({ username: reqStr(a.username, 'username'), password: reqStr(a.password, 'password'), admin: a.admin === true });
      return { s: u, text: `Created.\n${userText(u)}` };
    }
    case 'admin_update_user': {
      const changes = {};
      for (const k of ['name', 'password', 'ban_reason']) if (optStr(a[k], k) !== undefined) changes[k] = a[k];
      for (const k of ['bot', 'admin', 'banned', 'logout']) {
        if (a[k] === undefined) continue;
        if (typeof a[k] !== 'boolean') fail(`"${k}" must be true or false`);
        changes[k] = a[k];
      }
      if (changes.ban_reason !== undefined && changes.banned !== true) fail('"ban_reason" goes with "banned": true');
      const d = await backend.users.update(userRef(a.user), changes);
      return { s: d, text: `Changed: ${d.applied.join(', ')}.\n${userText(d.user)}` };
    }
    case 'admin_api_keys': {
      const act = choice('action', ['create', 'rotate', 'revoke']);
      const keyId = optInt(a.key_id, 'key_id');
      if (act !== 'create' && keyId === undefined) fail(`"key_id" is required to ${act} a key (see admin_get_user)`);
      const d = await backend.users.keys(userRef(a.user), act, { label: optStr(a.label, 'label'), key_id: keyId });
      const secret = d.key ? `New key (shown once, give it to the user; do not reuse or store it): ${d.key}\n` : '';
      return { s: d, text: `${act === 'create' ? 'Created' : act === 'rotate' ? 'Rotated' : 'Revoked'} for @${d.username}.\n${secret}Keys now:\n${keysText(d.keys)}` };
    }
    default:
      throw new RpcError(E.params, `Unknown tool: ${name}`);
  }
}

const userRef = (v) => (Number.isInteger(v) && v > 0 ? String(v) : reqStr(v, 'user'));
const day = (sec) => (sec ? new Date(sec * 1000).toISOString().slice(0, 10) : 'never');
const userFlags = (u) => [u.admin && `admin (${u.admin})`, u.bot && 'bot', u.banned_at && `BANNED ${day(u.banned_at)}${u.ban_reason ? `: ${u.ban_reason}` : ''}`].filter(Boolean).join(', ');
function userLine(u) {
  const flags = userFlags(u);
  return `#${u.id} @${u.username}${u.name ? ` "${u.name}"` : ''}${flags ? ` [${flags}]` : ''}: ${u.api_keys} key(s), ${u.saved_games} saved game(s), joined ${day(u.created_at)}, last seen ${day(u.last_seen)}`;
}
const keysText = (keys) => keys.map((k) => `  key #${k.id} "${k.label}" ${k.prefix ? `${k.prefix}…` : ''} created ${day(k.created_at)}, last used ${day(k.last_used)}`).join('\n') || '  none';
function userText(u) {
  const flags = userFlags(u);
  return `#${u.id} @${u.username}${u.name ? ` "${u.name}"` : ''}${flags ? ` [${flags}]` : ''}\nAPI keys:\n${keysText(u.keys || [])}`;
}

/**
 * JSON-RPC dispatcher. handle(msg, session) returns the response object, or null for notifications
 * and stray responses. session.version holds the legacy version negotiated by initialize (stdio:
 * one per process; HTTP: from the MCP-Protocol-Version header).
 */
export function mcpServer(backend, { name = 'chess-bot-api', version = '1.0.0', link = (id, token) => `/?game=${id}${token ? `#token=${token}` : ''}` } = {}) {
  const serverInfo = { name, title: 'Chess bot API', version };
  const meta = { 'io.modelcontextprotocol/serverInfo': serverInfo };
  // Engine analysis is only offered where the transport has an engine (POST /mcp, not stdio).
  const TOOLS = backend.analyse ? ALL_TOOLS : ALL_TOOLS.filter((t) => t.name !== 'analyze_position');
  const INSTRUCTIONS = backend.analyse ? `${BASE_INSTRUCTIONS}\n${ANALYSIS_NOTE}` : BASE_INSTRUCTIONS;

  async function dispatch(method, params, session) {
    if (method === 'initialize') {
      const want = params.protocolVersion;
      session.version = LEGACY.includes(want) ? want : LEGACY[0];
      return { protocolVersion: session.version, capabilities: { tools: {} }, serverInfo, instructions: INSTRUCTIONS };
    }
    const v = params._meta?.[META_VERSION] ?? session.version;
    if (v !== undefined && !SUPPORTED.includes(v)) throw new RpcError(E.version, `Unsupported protocol version: ${v}`, { supported: SUPPORTED, requested: v });
    switch (method) {
      case 'server/discover':
        return { resultType: 'complete', supportedVersions: SUPPORTED, capabilities: { tools: {} }, instructions: INSTRUCTIONS, ...CACHE, _meta: meta };
      case 'ping':
        return {};
      case 'tools/list': {
        // With fair-play tools the list depends on who asks (X-Api-Key), so it carries no shared-cache hint.
        if (!backend.anticheat) return { resultType: 'complete', tools: TOOLS, ...CACHE, _meta: meta };
        const [admin, userAdmin] = await Promise.all([backend.isAdmin().catch(() => false), backend.users ? backend.isUserAdmin().catch(() => false) : false]);
        const admins = admin ? ADMIN_TOOLS.filter((t) => t.name !== 'pause_game' || backend.pause) : [];
        return { resultType: 'complete', tools: [...TOOLS, ...admins, ...(userAdmin ? USER_ADMIN_TOOLS : [])], _meta: meta };
      }
      case 'tools/call': {
        if (typeof params.name !== 'string') throw new RpcError(E.params, '"name" is required');
        try {
          const { s, text } = await callTool(backend, params.name, params.arguments, link);
          return { resultType: 'complete', content: [{ type: 'text', text }], structuredContent: s, isError: false, _meta: meta };
        } catch (e) {
          if (e instanceof RpcError || e.code === undefined) throw e;
          // API errors go back as tool results so the model can read them and try again.
          const extra = e.extra || {};
          let text = `Error ${e.code}: ${e.message}`;
          if (extra.legal_moves) text += `\nLegal moves (UCI): ${extra.legal_moves.join(' ')}`;
          return { resultType: 'complete', content: [{ type: 'text', text }], structuredContent: { error: e.code, message: e.message, ...extra }, isError: true, _meta: meta };
        }
      }
      default:
        throw new RpcError(E.method, `Method not found: ${method}`);
    }
  }

  async function handle(msg, session = {}) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      return { jsonrpc: '2.0', id: null, error: { code: E.invalid, message: 'Expected a single JSON-RPC 2.0 message' } };
    }
    if (typeof msg.method !== 'string') return null; // a response from the client: nothing to do
    if (!('id' in msg)) return null; // notifications (initialized, cancelled, …) need no reply
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    try {
      return { jsonrpc: '2.0', id: msg.id, result: await dispatch(msg.method, params, session) };
    } catch (e) {
      if (!(e instanceof RpcError)) console.error(e);
      const error = e instanceof RpcError ? { code: e.code, message: e.message, ...(e.data ? { data: e.data } : {}) } : { code: E.internal, message: 'Internal error' };
      return { jsonrpc: '2.0', id: msg.id, error };
    }
  }

  return { handle };
}
