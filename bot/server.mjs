// Bot API referee: authoritative game state, every move validated by chess.js.
// Zero dependencies: node:http + node:sqlite + node:crypto.
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomInt, createHash, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess, DEFAULT_POSITION, validateFen } from '../vendor/chess.js/chess.js';
import { enginePool } from './engine.mjs';
import { scanMoves, timeStats, scoreSide } from './anticheat.mjs';
import { mcpServer, libraryFetch, SUPPORTED, META_VERSION, E as RPC } from './mcp-core.mjs';

// Recent console output, for the admin page's Log tab (docker logs has the rest).
const LOG_LINES = 1000;
const serverLog = [];
for (const level of ['log', 'warn', 'error']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    serverLog.push({ ts: Date.now(), level, text: args.map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ') });
    if (serverLog.length > LOG_LINES) serverLog.splice(0, serverLog.length - LOG_LINES);
    orig(...args);
  };
}
const envInt = (k, d) => (Number.isInteger(+process.env[k]) && +process.env[k] > 0 ? +process.env[k] : d);
const PORT = envInt('PORT', 3000);
const DATA_DIR = process.env.DATA_DIR || fileURLToPath(new URL('../data', import.meta.url));
const MIN_MOVE_MS = 1_000;
const MAX_MOVE_MS = 86_400_000;
const CLOCK_MIN_MS = 15_000;
const CLOCK_MAX_MS = 10_800_000;
const INCREMENT_MAX_MS = 180_000;
const FIRST_MOVE_MS = 1_800_000; // limit for each side's first move, counted from when both sides have joined
const JOIN_MS = 86_400_000; // games where both sides never connected are aborted this long after creation
const MAX_BODY = 65_536; // room for a PGN to start from
const PGN_MAX = 60_000;
const START_MOVES_MAX = 1_000;
const SOURCE_MAX = 80;
const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const ID_RE = /^[A-Za-z0-9]{10}$/;
const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const SIDE = { w: 'white', b: 'black' };
const SIDE_CODE = { white: 'w', black: 'b' };
const NAME_MAX = 40;
const PRESENCE_MS = 40_000; // a side counts as connected while it has an open /wait or made a request this recently
const LIVE_IDLE_MS = 1_800_000; // Playing now keeps a game with both seats taken this long after its last activity, even with nobody connected

// ---------- storage ----------
mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(join(DATA_DIR, 'bot.sqlite'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS games (
    id TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    moves TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ongoing',
    result TEXT NOT NULL DEFAULT '*',
    reason TEXT,
    white_hash TEXT NOT NULL,
    black_hash TEXT NOT NULL,
    move_time_ms INTEGER NOT NULL,
    last_move_at INTEGER,
    deadline_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS games_status ON games(status);
`);
if (db.prepare('PRAGMA user_version').get().user_version < 1) {
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN white_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE games ADD COLUMN black_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE games ADD COLUMN engine_side TEXT;
    ALTER TABLE games ADD COLUMN engine_level INTEGER;
    PRAGMA user_version = 1;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 2) {
  // Chess clock: clock_ms/increment_ms NULL = per-move game; white_ms/black_ms = time left as of last_move_at.
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN clock_ms INTEGER;
    ALTER TABLE games ADD COLUMN increment_ms INTEGER;
    ALTER TABLE games ADD COLUMN white_ms INTEGER;
    ALTER TABLE games ADD COLUMN black_ms INTEGER;
    PRAGMA user_version = 2;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 3) {
  // Game rule set by the host: may players queue moves (premoves) in the web client?
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN premoves INTEGER NOT NULL DEFAULT 1;
    PRAGMA user_version = 3;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 4) {
  // Game rule set by the host: may players see the evaluation bar in the web client?
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN eval_bar INTEGER NOT NULL DEFAULT 0;
    PRAGMA user_version = 4;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 5) {
  // When both sides were first connected; no time counts down before that. Existing games count as joined.
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN joined_at INTEGER;
    UPDATE games SET joined_at = created_at;
    PRAGMA user_version = 5;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 6) {
  // Pending draw offer / takeback request ('w'|'b' = who asked); mcp = 1 once the game was used through /mcp.
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN draw_offer TEXT;
    ALTER TABLE games ADD COLUMN takeback_offer TEXT;
    ALTER TABLE games ADD COLUMN mcp INTEGER NOT NULL DEFAULT 0;
    CREATE INDEX IF NOT EXISTS games_white_hash ON games(white_hash);
    CREATE INDEX IF NOT EXISTS games_black_hash ON games(black_hash);
    PRAGMA user_version = 6;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 7) {
  // Game rule set by the host: may players use full Stockfish analysis (best move + line) in the web client?
  // agent = 1 for games created by an MCP agent: only those let a player change the rules mid-game.
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN analysis INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE games ADD COLUMN agent INTEGER NOT NULL DEFAULT 0;
    PRAGMA user_version = 7;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 8) {
  // Games may start from a custom position: start_fen NULL = standard start; source = where it came from (shown to players).
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN start_fen TEXT;
    ALTER TABLE games ADD COLUMN source TEXT;
    PRAGMA user_version = 8;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 9) {
  // takeback_kind: 'request' (initiator undoes its own move) or 'offer' (initiator lets the opponent undo theirs).
  // auto_takeback: 'w' | 'b' | 'both' = takeback requests from that side are granted at once (host rule).
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN takeback_kind TEXT;
    ALTER TABLE games ADD COLUMN auto_takeback TEXT;
    PRAGMA user_version = 9;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 10) {
  // Web-app account (username) playing each side, verified through the web app's session; NULL = guest, bot or agent.
  // client_engine_side: the side a browser's own Stockfish plays (told by the creator; only sorts the game in profile stats).
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN white_user TEXT COLLATE NOCASE;
    ALTER TABLE games ADD COLUMN black_user TEXT COLLATE NOCASE;
    ALTER TABLE games ADD COLUMN client_engine_side TEXT;
    CREATE INDEX IF NOT EXISTS games_white_user ON games(white_user);
    CREATE INDEX IF NOT EXISTS games_black_user ON games(black_user);
    PRAGMA user_version = 10;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 11) {
  // rated: 1 = ranked (counts toward Elo), 0 = casual. Stockfish help or a custom start position makes a game casual.
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN rated INTEGER NOT NULL DEFAULT 1;
    UPDATE games SET rated = 0 WHERE analysis = 1 OR eval_bar = 1 OR start_fen IS NOT NULL;
    PRAGMA user_version = 11;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 12) {
  // start_ply: how many of "moves" were copied from the source of a custom start (history to scroll back through, not played here).
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN start_ply INTEGER NOT NULL DEFAULT 0;
    PRAGMA user_version = 12;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 13) {
  // creator: web-app account (username) that created the game (session cookie or API key); it may get new tokens with recover_token.
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN creator TEXT COLLATE NOCASE;
    PRAGMA user_version = 13;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 14) {
  // voided: 1 = set aside by an admin: kept for the record but left out of ratings, profile stats and recent results.
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN voided INTEGER NOT NULL DEFAULT 0;
    PRAGMA user_version = 14;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 15) {
  // white_bot / black_bot: 1 = that side's account is a bot account (bound with its API key): rated on the bots ladder.
  // login_required: 1 = ranked game where a side must be an account (or Stockfish) to move; older games stay as they were.
  // casual_offer: side that asked to make the ranked game casual (before the first move), or NULL.
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN white_bot INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE games ADD COLUMN black_bot INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE games ADD COLUMN login_required INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE games ADD COLUMN casual_offer TEXT;
    PRAGMA user_version = 15;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 16) {
  // Fair play. move_times: ms each played ply took (space-separated, custom start history not included).
  // focus: {"w":{"blurs":n,"away_ms":n},"b":…} = how often / how long a side left the tab while on move (reported by the browser).
  // anticheat: one row per human side of a finished game, scored after the game (see bot/anticheat.mjs).
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN move_times TEXT NOT NULL DEFAULT '';
    ALTER TABLE games ADD COLUMN focus TEXT NOT NULL DEFAULT '{}';
    CREATE TABLE anticheat (
      game_id TEXT NOT NULL, side TEXT NOT NULL, user TEXT COLLATE NOCASE, name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending', error TEXT,
      moves_scored INTEGER, top1 REAL, top3 REAL, acpl REAL, t_n INTEGER, t_mean_ms REAL, t_cv REAL, blurs INTEGER, away_ms INTEGER, away_share REAL,
      score INTEGER, flagged INTEGER NOT NULL DEFAULT 0, detail TEXT,
      review TEXT, reviewer TEXT, note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY (game_id, side)
    );
    CREATE INDEX anticheat_status ON anticheat(status);
    CREATE INDEX anticheat_user ON anticheat(user);
    PRAGMA user_version = 16;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 17) {
  // Game rule set by the creator: may an admin who plays in this game see its fair-play data (think times, tab leaving) during play?
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN fair_view INTEGER NOT NULL DEFAULT 0;
    PRAGMA user_version = 17;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 18) {
  // Fair play: MCP analyze_position calls whose position was the current position of an ongoing game (ply = moves played, side = to move).
  // user: the caller's account (X-Api-Key), ip: its address; best: the engine's first move (null if the analysis failed).
  db.exec(`
    BEGIN;
    CREATE TABLE engine_lookups (
      id INTEGER PRIMARY KEY, game_id TEXT NOT NULL, ply INTEGER NOT NULL, side TEXT NOT NULL, user TEXT COLLATE NOCASE, ip TEXT, best TEXT, ts INTEGER NOT NULL
    );
    CREATE INDEX engine_lookups_game ON engine_lookups(game_id);
    PRAGMA user_version = 18;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 19) {
  // pos: the looked-up position (posKey), to tell later whether the game still went through it (takebacks).
  db.exec(`
    BEGIN;
    ALTER TABLE engine_lookups ADD COLUMN pos TEXT;
    PRAGMA user_version = 19;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 20) {
  // Admin pause (technical pause): while paused_at is set no time runs and nobody can move; resuming shifts deadline_at/last_move_at by the pause.
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN paused_at INTEGER;
    ALTER TABLE games ADD COLUMN paused_by TEXT;
    PRAGMA user_version = 20;
    COMMIT;
  `);
}
if (db.prepare('PRAGMA user_version').get().user_version < 21) {
  // white_token / black_token: the side's token itself, next to its hash, so the creator or an admin can be shown the join
  // link again without replacing the token (get_links). NULL: the engine's side, or a game older than this.
  db.exec(`
    BEGIN;
    ALTER TABLE games ADD COLUMN white_token TEXT;
    ALTER TABLE games ADD COLUMN black_token TEXT;
    PRAGMA user_version = 21;
    COMMIT;
  `);
}
// Accounts that keep their games out of the public feeds (live games, recent results): Settings → API keys & account.
db.exec('CREATE TABLE IF NOT EXISTS feed_hidden (user TEXT PRIMARY KEY COLLATE NOCASE)');
const feedHidden = new Set(db.prepare('SELECT user FROM feed_hidden').all().map((r) => r.user.toLowerCase()));
const qFeed = { add: db.prepare('INSERT OR IGNORE INTO feed_hidden (user) VALUES (?)'), del: db.prepare('DELETE FROM feed_hidden WHERE user = ?') };
const inFeed = (r) => ![r.white_user, r.black_user].some((u) => u && feedHidden.has(u.toLowerCase()));
// ---------- settings ----------
// Every runtime setting comes from its env var, unless the admin page stored an override in the settings table.
// Secrets (MCP_TOKEN, MCP_LIBRARY_KEY) are never sent back; an empty override turns them off.
db.exec(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS audit_log (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, admin TEXT NOT NULL, action TEXT NOT NULL,
    target TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '');`);
const qAudit = {
  add: db.prepare('INSERT INTO audit_log (ts, admin, action, target, detail) VALUES (?, ?, ?, ?, ?)'),
  list: db.prepare('SELECT * FROM audit_log WHERE (:before = 0 OR id < :before) ORDER BY id DESC LIMIT :limit'),
};
/** Record an admin action (admin page → Log). */
const audit = (admin, action, target = '', detail = '') => qAudit.add.run(Date.now(), admin, action, target, String(detail).slice(0, 500));
const SETTINGS = [
  { key: 'move_time_ms', group: 'API games', env: 'BOT_MOVE_TIME_MS', kind: 'int', min: MIN_MOVE_MS, max: MAX_MOVE_MS, def: 30_000, label: 'Default time per move (ms) for API games created without one' },
  { key: 'create_per_hour', group: 'API games', env: 'BOT_CREATE_PER_HOUR', kind: 'int', min: 1, max: 100_000, def: 30, label: 'Games one IP may create per hour' },
  { key: 'proxy_hops', group: 'API games', env: 'BOT_PROXY_HOPS', kind: 'int', min: 0, max: 10, def: 1, label: 'Reverse proxies that append to X-Forwarded-For (wrong = shared rate limit)' },
  { key: 'wait_ms', group: 'API games', env: 'BOT_WAIT_MS', kind: 'int', min: 1_000, max: 120_000, def: 30_000, label: 'Long-poll timeout of /wait (ms); MCP waits at most 25000' },
  { key: 'engine_max_procs', group: 'Engine games', env: 'BOT_ENGINE_MAX_PROCS', kind: 'int', min: 1, max: 32, def: 2, label: 'Stockfish processes for headless games' },
  { key: 'engine_max_depth', group: 'Engine games', env: 'BOT_ENGINE_MAX_DEPTH', kind: 'int', min: 1, max: 60, def: 30, label: 'Search depth cap for headless games' },
  { key: 'engine_max_ms', group: 'Engine games', env: 'BOT_ENGINE_MAX_MS', kind: 'int', min: 50, max: 60_000, def: 2_000, label: 'Time per engine move (ms)' },
  { key: 'analysis_max_procs', group: 'Analysis', env: 'BOT_ANALYSIS_MAX_PROCS', kind: 'int', min: 0, max: 32, def: 1, label: 'Stockfish processes for MCP analyze_position (0 = tool off)' },
  { key: 'analysis_max_depth', group: 'Analysis', env: 'BOT_ANALYSIS_MAX_DEPTH', kind: 'int', min: 1, max: 60, def: 22, label: 'Search depth cap for analysis' },
  { key: 'analysis_max_ms', group: 'Analysis', env: 'BOT_ANALYSIS_MAX_MS', kind: 'int', min: 100, max: 60_000, def: 5_000, label: 'Time per analysis (ms)' },
  { key: 'anticheat_enabled', group: 'Fair play', env: 'ANTICHEAT_ENABLED', kind: 'bool', def: true, label: 'Fair play: scan finished human games and flag suspicious ones for review' },
  { key: 'anticheat_engine', group: 'Fair play', env: 'ANTICHEAT_ENGINE', kind: 'bool', def: true, label: 'Fair play: compare moves with Stockfish (match rate, centipawn loss)' },
  { key: 'anticheat_move_times', group: 'Fair play', env: 'ANTICHEAT_MOVE_TIMES', kind: 'bool', def: true, label: 'Fair play: count suspiciously even think times' },
  { key: 'anticheat_focus', group: 'Fair play', env: 'ANTICHEAT_FOCUS', kind: 'bool', def: true, label: 'Fair play: browsers report leaving the tab while on move' },
  { key: 'anticheat_block_live_analysis', group: 'Fair play', env: 'ANTICHEAT_BLOCK_LIVE_ANALYSIS', kind: 'bool', def: true, label: 'Fair play: MCP analyze_position refuses ongoing games with a human side' },
  { key: 'anticheat_fair_view', group: 'Fair play', env: 'ANTICHEAT_FAIR_VIEW', kind: 'bool', def: false, label: 'Fair play: new games let admins who play in them see fair-play data during play (default of the game rule)' },
  { key: 'anticheat_max_procs', group: 'Fair play', env: 'ANTICHEAT_MAX_PROCS', kind: 'int', min: 0, max: 8, def: 1, label: 'Stockfish processes for fair-play scans (0 = scans wait)' },
  { key: 'anticheat_depth', group: 'Fair play', env: 'ANTICHEAT_DEPTH', kind: 'int', min: 6, max: 30, def: 14, label: 'Search depth of fair-play scans' },
  { key: 'anticheat_min_moves', group: 'Fair play', env: 'ANTICHEAT_MIN_MOVES', kind: 'int', min: 5, max: 100, def: 10, label: 'Fair play: own moves (after the opening) a side needs to be scored' },
  { key: 'anticheat_skip_opening', group: 'Fair play', env: 'ANTICHEAT_SKIP_OPENING', kind: 'int', min: 0, max: 60, def: 16, label: 'Fair play: opening plies left out of the scan' },
  { key: 'anticheat_flag_score', group: 'Fair play', env: 'ANTICHEAT_FLAG_SCORE', kind: 'int', min: 1, max: 100, def: 75, label: 'Fair play: score (0-100) from which a side is flagged for review' },
  { key: 'mcp_allowed_origins', group: 'MCP', env: 'MCP_ALLOWED_ORIGINS', kind: 'list', def: '', label: 'Browser origins allowed to call /mcp (comma-separated)' },
  { key: 'mcp_token', group: 'MCP', env: 'MCP_TOKEN', kind: 'secret', min: 16, def: '', label: 'Bearer token for /mcp (off = /mcp is 404)' },
  { key: 'mcp_library_key', group: 'MCP', env: 'MCP_LIBRARY_KEY', kind: 'secret', pattern: /^ck_[A-Za-z0-9_-]{43}$/, def: '', label: 'Default web-app API key for the MCP library tools (ck_…)' },
];
const SETTING = Object.fromEntries(SETTINGS.map((d) => [d.key, d]));
const qs = {
  all: db.prepare('SELECT key, value FROM settings'),
  set: db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'),
  del: db.prepare('DELETE FROM settings WHERE key = ?'),
};
/** Parse a value for a setting; throws a 400 when it doesn't fit (env values fall back to the default instead). */
function parseSetting(d, raw) {
  const bad = (why) => err(400, 'invalid_setting', `${d.env}: ${why}`);
  if (d.kind === 'int') {
    const n = typeof raw === 'number' ? raw : /^\s*-?\d+\s*$/.test(String(raw)) ? Number.parseInt(raw, 10) : NaN;
    if (!Number.isInteger(n) || n < d.min || n > d.max) throw bad(`a whole number from ${d.min} to ${d.max}`);
    return n;
  }
  if (d.kind === 'bool') {
    const v = typeof raw === 'boolean' ? raw : { true: true, false: false, 1: true, 0: false, on: true, off: false, yes: true, no: false }[String(raw).trim().toLowerCase()];
    if (v === undefined) throw bad('true or false');
    return v;
  }
  if (typeof raw !== 'string' || raw.length > 2000) throw bad('text expected');
  const v = raw.trim();
  if (d.kind === 'list') return v.split(',').map((x) => x.trim()).filter(Boolean).join(',');
  if (v && d.min && v.length < d.min) throw bad(`at least ${d.min} characters`);
  if (v && d.pattern && !d.pattern.test(v)) throw bad('wrong format');
  if (/\s/.test(v)) throw bad('no spaces');
  return v;
}
const envSetting = (d) => {
  const raw = process.env[d.env];
  if (raw === undefined || raw === '') return undefined;
  if (d.kind === 'secret') return raw.trim(); // as configured: the length/format checks are for values set on the admin page
  try {
    return parseSetting(d, raw);
  } catch {
    if (d.kind === 'int' && Number.isInteger(+raw)) return Math.min(d.max, Math.max(d.min, +raw)); // out of range: clamp
    console.error(`ignoring ${d.env}: invalid value`);
    return undefined;
  }
};
const stored = (d, v) => (d.kind === 'int' ? +v : d.kind === 'bool' ? v === 'true' : v);
const overrides = new Map(qs.all.all().filter((r) => SETTING[r.key]).map((r) => [r.key, stored(SETTING[r.key], r.value)]));
/** Effective settings: override, else env, else default. Read through cfg everywhere; applySettings() pushes changes to the pools. */
const cfg = {};
function computeSettings() {
  for (const d of SETTINGS) cfg[d.key] = overrides.has(d.key) ? overrides.get(d.key) : (envSetting(d) ?? d.def);
  cfg.origins = new Set(cfg.mcp_allowed_origins ? cfg.mcp_allowed_origins.split(',') : []);
}
computeSettings();

/** Settings for the admin page: env value, override and effective value of each (secrets only as set / not set). */
function settingsView() {
  return {
    settings: SETTINGS.map((d) => {
      const env = envSetting(d);
      const o = overrides.has(d.key) ? overrides.get(d.key) : null;
      const base = { key: d.key, group: d.group, env: d.env, kind: d.kind, label: d.label, min: d.min ?? null, max: d.max ?? null, default: d.kind === 'secret' ? null : d.def };
      if (d.kind === 'secret') return { ...base, env_set: !!env, override: o === null ? null : o ? 'set' : 'off', active: !!cfg[d.key] };
      return { ...base, env_value: env ?? null, override: o, value: cfg[d.key] };
    }),
    // Not changeable here: needed before the database opens, or the admin check itself depends on them.
    readonly: [
      { env: 'LIBRARY_API_URL', value: LIBRARY_API_URL, why: 'The admin login is checked through it: a wrong value would lock the admin page.' },
      { env: 'ADMIN_USERS', value: [...ADMINS].join(', '), why: 'Admins from the env always stay admins; make more under Users.' },
      { env: 'PORT', value: String(PORT), why: 'Needed before settings load.' },
      { env: 'DATA_DIR', value: DATA_DIR, why: 'Holds the database the overrides live in.' },
    ],
  };
}

/** Store (value) or drop (null: back to the env value) one override, then apply it. */
function setSetting(key, value) {
  const d = SETTING[key];
  if (!d) throw err(400, 'unknown_setting', `Unknown setting "${key}"`);
  if (value === null) {
    overrides.delete(key);
    qs.del.run(key);
  } else {
    const v = parseSetting(d, value);
    overrides.set(key, v);
    qs.set.run(key, String(v));
  }
  computeSettings();
  applySettings();
}

const engines = enginePool({ maxProcs: cfg.engine_max_procs, maxDepth: cfg.engine_max_depth, maxMs: cfg.engine_max_ms });
// Engines for the MCP analyze_position tool: a pool of their own, so analysis never delays engine moves in live games.
// analysis_max_procs 0 turns the tool off.
const analysers = enginePool({ maxProcs: cfg.analysis_max_procs, maxDepth: cfg.analysis_max_depth, maxMs: cfg.analysis_max_ms, hash: 64 });
// Engines for fair-play scans of finished games: their own pool too, so scans never slow live games or analysis.
const SCAN_MS = 1000;
const scanners = enginePool({ maxProcs: cfg.anticheat_max_procs, maxDepth: cfg.anticheat_depth, maxMs: SCAN_MS, hash: 32 });
function applySettings() {
  engines.configure({ maxProcs: cfg.engine_max_procs, maxDepth: cfg.engine_max_depth, maxMs: cfg.engine_max_ms });
  analysers.configure({ maxProcs: cfg.analysis_max_procs, maxDepth: cfg.analysis_max_depth, maxMs: cfg.analysis_max_ms });
  scanners.configure({ maxProcs: cfg.anticheat_max_procs, maxDepth: cfg.anticheat_depth, maxMs: SCAN_MS });
  server.requestTimeout = cfg.wait_ms + 30_000;
  scanPump();
}

const q = {
  insert: db.prepare(`INSERT INTO games (id, created_at, white_hash, black_hash, move_time_ms, deadline_at, white_name, black_name, engine_side, engine_level,
    clock_ms, increment_ms, white_ms, black_ms, premoves, eval_bar, analysis, agent, start_fen, source, auto_takeback, white_user, black_user, client_engine_side, rated,
    moves, start_ply, creator, white_bot, black_bot, login_required, fair_view, white_token, black_token)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
  get: db.prepare('SELECT * FROM games WHERE id = ?'),
  ongoing: db.prepare(`SELECT * FROM games WHERE status = 'ongoing'`),
  save: db.prepare(`UPDATE games SET moves = ?, status = ?, result = ?, reason = ?, last_move_at = ?, deadline_at = ?, white_ms = ?, black_ms = ?, joined_at = ?,
    draw_offer = ?, takeback_offer = ?, takeback_kind = ?, casual_offer = ?, rated = ?, move_times = ?, paused_at = ?, paused_by = ? WHERE id = ?`),
  focus: db.prepare('UPDATE games SET focus = ? WHERE id = ?'),
  byHash: db.prepare('SELECT id FROM games WHERE white_hash = ? OR black_hash = ? LIMIT 1'),
  setAnalysis: db.prepare('UPDATE games SET analysis = ?, rated = ? WHERE id = ?'),
  markMcp: db.prepare('UPDATE games SET mcp = 1 WHERE id = ? AND mcp = 0'),
  // Game history for MCP list_games: status 'ongoing' | 'over' | 'all'; player = case-insensitive name substring ('' = MCP games only).
  history: db.prepare(`SELECT id FROM games WHERE (:status = 'all' OR (:status = 'ongoing') = (status = 'ongoing'))
    AND (CASE WHEN :player = '' THEN mcp = 1 ELSE instr(lower(white_name), lower(:player)) > 0 OR instr(lower(black_name), lower(:player)) > 0 END)
    ORDER BY created_at DESC LIMIT :limit`),
  restart: db.prepare('UPDATE games SET deadline_at = ?, last_move_at = ?, joined_at = ? WHERE id = ?'),
  name: { w: db.prepare('UPDATE games SET white_name = ? WHERE id = ?'), b: db.prepare('UPDATE games SET black_name = ? WHERE id = ?') },
  user: { w: db.prepare('UPDATE games SET white_user = ?, white_bot = ? WHERE id = ?'), b: db.prepare('UPDATE games SET black_user = ?, black_bot = ? WHERE id = ?') },
  token: {
    w: db.prepare('UPDATE games SET white_hash = ?, white_token = ? WHERE id = ?'),
    b: db.prepare('UPDATE games SET black_hash = ?, black_token = ? WHERE id = ?'),
  },
  // Finished games of an account, newest first (profile stats). Aborted games and games against oneself don't count.
  byUser: db.prepare(`SELECT id, created_at, last_move_at, status, reason, result, white_name, black_name, white_user, black_user, engine_side, client_engine_side, rated,
    analysis, eval_bar, start_fen, voided, white_bot, black_bot, CASE WHEN moves = '' THEN 0 ELSE length(moves) - length(replace(moves, ' ', '')) + 1 - coalesce(start_ply, 0) END AS ply
    FROM games WHERE (white_user = :user OR black_user = :user) AND status NOT IN ('ongoing', 'aborted')
    AND voided = 0 AND (white_user IS NULL OR black_user IS NULL OR white_user <> black_user) ORDER BY created_at DESC`),
  // Rated games (leaderboard), oldest first: ranked, decisive or drawn, an account on at least one side, not against oneself, no Stockfish help.
  rated: db.prepare(`SELECT id, result, white_name, black_name, white_user, black_user, engine_side, engine_level, client_engine_side, white_bot, black_bot
    FROM games WHERE status NOT IN ('ongoing', 'aborted') AND result IN ('1-0', '0-1', '1/2-1/2')
    AND (white_user IS NOT NULL OR black_user IS NOT NULL) AND (white_user IS NULL OR black_user IS NULL OR white_user <> black_user)
    AND rated = 1 AND analysis = 0 AND eval_bar = 0 AND voided = 0 ORDER BY COALESCE(last_move_at, created_at), created_at`),
  // Latest finished games with at least one move per side (menu: recent results).
  recent: db.prepare(`SELECT * FROM games WHERE status NOT IN ('ongoing', 'aborted') AND voided = 0 AND instr(moves, ' ') > 0
    AND COALESCE(white_user, '') NOT IN (SELECT user FROM feed_hidden) AND COALESCE(black_user, '') NOT IN (SELECT user FROM feed_hidden)
    ORDER BY COALESCE(last_move_at, created_at) DESC LIMIT ?`),
};

const hash = (t) => createHash('sha256').update(t).digest('hex');
const newId = () => Array.from({ length: 10 }, () => B62[randomInt(62)]).join('');

/** Live games in memory: id -> { row, chess, waiters:Set, timer }. Finished games are read from the DB on demand. */
const live = new Map();

function replay(row) {
  const chess = new Chess(row.start_fen || DEFAULT_POSITION);
  for (const uci of row.moves ? row.moves.split(' ') : []) chess.move(fromUci(uci));
  return chess;
}

function fromUci(uci) {
  return { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] };
}

function load(id) {
  if (live.has(id)) return live.get(id);
  const row = q.get.get(id);
  if (!row) return null;
  const g = {
    row, chess: replay(row), waiters: new Set(), timer: null, seen: { w: 0, b: 0 }, open: { w: 0, b: 0 }, presence: '',
    gen: 0, // bumped on every move and takeback; async engine work checks it to drop stale results
    epoch: { w: 0, b: 0 }, // bumped when a side gets a new token: long-polls of the old token no longer count as connected
    asked: { draw: { w: -1, b: -1 }, takeback: { w: -1, b: -1 } }, // g.gen of each side's last offer: one per position
    casualDeclined: { w: false, b: false }, // a side whose casual request was declined may not ask again
  };
  if (row.status === 'ongoing') {
    live.set(id, g);
    schedule(g);
    checkJoined(g);
    engineTurn(g);
    engineAnswer(g);
  }
  return g;
}

/** If the server plays the side to move, ask the engine pool and play its reply. */
function engineTurn(g, attempt = 0) {
  const r = g.row;
  if (r.status !== 'ongoing' || r.paused_at != null || r.engine_side !== g.chess.turn() || g.thinking) return;
  g.thinking = true;
  const gen = g.gen;
  // On a clock, think at most ~1/40 of the time left so the engine doesn't flag.
  const left = clockRunning(g) ? timeLeft(g, r.engine_side) : null;
  engines
    .bestMove(g.chess.fen(), r.engine_level, left === null ? undefined : Math.max(50, Math.floor(left / 40)))
    .then((uci) => {
      g.thinking = false;
      if (r.status !== 'ongoing' || r.paused_at != null) return; // paused meanwhile: resuming thinks again
      if (g.gen !== gen) return engineTurn(g); // position changed (takeback) while thinking: start over
      if (!uci) throw new Error('engine returned no move');
      if (g.evaluating) {
        g.held = { uci, gen }; // a draw offer is being judged: moving now would decline it
        return;
      }
      applyMove(g, uci);
    })
    .catch((e) => {
      g.thinking = false;
      console.error(`engine failed in ${r.id} (attempt ${attempt + 1}):`, e.message);
      // Retry a few times; if the engine keeps failing, the engine side loses on time like any client.
      if (attempt < 3) setTimeout(() => engineTurn(g, attempt + 1), 1000).unref();
    });
}

/**
 * The server engine answers offers made to it: takeback requests are always granted, offers to undo its own move declined; a draw is accepted
 * when its own eval is at most +0.5 (or it is getting mated), else declined.
 */
function engineAnswer(g) {
  const r = g.row;
  const me = r.engine_side;
  if (!me || r.status !== 'ongoing') return;
  const them = me === 'w' ? 'b' : 'w';
  if (r.takeback_offer === them) {
    if (r.takeback_kind === 'offer') r.takeback_offer = null;
    else undo(g, plyToUndo(g, them));
    persist(g);
    wake(g);
    engineTurn(g);
  }
  if (r.draw_offer !== them || g.evaluating) return;
  g.evaluating = true;
  const gen = g.gen;
  const fen = g.chess.fen();
  // Afterwards, play a move found while judging (if still current), else think again.
  const resume = () => {
    const held = g.held;
    g.held = null;
    if (r.status !== 'ongoing' || r.paused_at != null) return;
    if (held && held.gen === g.gen) {
      try {
        applyMove(g, held.uci);
      } catch (e) {
        console.error(`held engine move failed in ${r.id}:`, e.message);
      }
    } else engineTurn(g);
  };
  engines
    .evaluate(fen)
    .then((sc) => {
      g.evaluating = false;
      if (r.status === 'ongoing' && r.draw_offer === them) {
        if (g.gen !== gen) return engineAnswer(g);
        // Score is for the side to move; flip it to the engine's point of view.
        const sign = g.chess.turn() === me ? 1 : -1;
        const accept = sc.mate != null ? sign * sc.mate < 0 : sign * sc.cp <= 50;
        if (accept) finish(g, 'draw', '1/2-1/2', 'agreement');
        else r.draw_offer = null;
        persist(g);
        wake(g);
      }
      resume();
    })
    .catch((e) => {
      g.evaluating = false;
      console.error(`engine eval failed in ${r.id}:`, e.message);
      if (r.status === 'ongoing' && r.draw_offer === them) {
        r.draw_offer = null;
        persist(g);
        wake(g);
      }
      resume();
    });
}

function persist(g) {
  const r = g.row;
  q.save.run(r.moves, r.status, r.result, r.reason, r.last_move_at, r.deadline_at, r.white_ms, r.black_ms, r.joined_at, r.draw_offer, r.takeback_offer, r.takeback_offer ? r.takeback_kind : null, r.casual_offer, r.rated, r.move_times, r.paused_at, r.paused_by, r.id);
}

function finish(g, status, result, reason) {
  const turn = g.chess.turn();
  if (clockRunning(g)) g.row[`${SIDE[turn]}_ms`] = timeLeft(g, turn); // freeze the running clock
  Object.assign(g.row, { status, result, reason, deadline_at: null, draw_offer: null, takeback_offer: null, casual_offer: null, paused_at: null, paused_by: null });
  clearTimeout(g.timer);
  live.delete(g.row.id);
  liveScans.delete(g.row.id);
  ratingsCache = null; // the ladders change with it
  queueScan(g.row);
}

/** Outcome after a move, or null if the game goes on. */
function outcome(chess) {
  const mover = chess.turn() === 'w' ? '0-1' : '1-0';
  if (chess.isCheckmate()) return ['checkmate', mover, null];
  if (chess.isStalemate()) return ['stalemate', '1/2-1/2', null];
  if (chess.isInsufficientMaterial()) return ['draw', '1/2-1/2', 'insufficient_material'];
  if (chess.isThreefoldRepetition()) return ['draw', '1/2-1/2', 'threefold'];
  if (chess.isDrawByFiftyMoves()) return ['draw', '1/2-1/2', 'fifty_move'];
  return null;
}

// ---------- clocks ----------
const isClock = (r) => r.clock_ms != null;
/** Clock games: both clocks run only once each side has made its first move. */
/** Plies played in this game (a custom start's copied history not counted). */
const played = (g) => g.chess.history().length - (g.row.start_ply || 0);
const clockRunning = (g) => isClock(g.row) && g.row.status === 'ongoing' && played(g) >= 2;
/** All games: each side's first move has its own limit (FIRST_MOVE_MS once both joined), whatever the time control. */
const firstMovePhase = (g) => played(g) < 2;
const firstDeadline = (r, now) => (r.joined_at == null ? r.created_at + JOIN_MS : now + FIRST_MOVE_MS);
/** Clock time left for side c right now (ms), or null for per-move games. */
function timeLeft(g, c, now = Date.now()) {
  const r = g.row;
  if (!isClock(r)) return null;
  const banked = r[`${SIDE[c]}_ms`];
  if (r.paused_at != null) now = r.paused_at; // a paused clock stands still
  return clockRunning(g) && c === g.chess.turn() ? Math.max(0, banked - (now - r.last_move_at)) : banked;
}
function schedule(g) {
  clearTimeout(g.timer);
  if (g.row.status !== 'ongoing' || g.row.paused_at != null) return;
  g.timer = setTimeout(() => onDeadline(g), Math.max(0, g.row.deadline_at - Date.now()));
  g.timer.unref();
}

function onDeadline(g) {
  if (g.row.paused_at != null) return;
  if (g.row.status !== 'ongoing' || Date.now() < g.row.deadline_at) return schedule(g);
  const loser = g.chess.turn();
  if (firstMovePhase(g)) finish(g, 'aborted', '*', g.row.joined_at == null ? 'not_joined' : `${SIDE[loser]}_no_first_move`);
  else finish(g, 'timeout', loser === 'w' ? '0-1' : '1-0', `${SIDE[loser]}_timeout`);
  persist(g);
  wake(g);
}

// ---------- long-poll ----------
function wake(g) {
  g.presence = presenceSig(g);
  const s = state(g);
  for (const w of g.waiters) w(s);
  g.waiters.clear();
}

// ---------- presence ----------
const connected = (g, c) => g.row.engine_side === c || g.open[c] > 0 || Date.now() - g.seen[c] < PRESENCE_MS;
const presenceSig = (g) => `${+connected(g, 'w')}${+connected(g, 'b')}`;

/** Record activity by a side; wake waiters if someone's connected state changed. */
function touch(g, side) {
  g.seen[side] = Date.now();
  if (checkJoined(g)) return;
  if (g.row.status === 'ongoing' && presenceSig(g) !== g.presence) wake(g);
}
/** Latch joined_at once both sides are connected; that starts the first-move window. True if it just latched. */
function checkJoined(g) {
  const r = g.row;
  if (r.joined_at != null || r.status !== 'ongoing' || !connected(g, 'w') || !connected(g, 'b')) return false;
  const now = Date.now();
  r.joined_at = now;
  if (firstMovePhase(g)) {
    r.deadline_at = now + FIRST_MOVE_MS;
    schedule(g);
  }
  persist(g);
  wake(g);
  return true;
}
setInterval(() => {
  for (const g of live.values()) if (!checkJoined(g) && presenceSig(g) !== g.presence) wake(g);
}, 5_000).unref();

// ---------- views ----------
function state(g) {
  const r = g.row;
  const history = g.chess.history({ verbose: true });
  const winner = r.result === '1-0' ? 'white' : r.result === '0-1' ? 'black' : null;
  return {
    game_id: r.id,
    status: r.status,
    result: r.result,
    winner,
    reason: r.reason,
    fen: g.chess.fen(),
    start_fen: r.start_fen || DEFAULT_POSITION,
    start_ply: r.start_ply || 0, // the first start_ply moves are the custom start's history (copied, not played here)
    source: r.source || null,
    turn: SIDE[g.chess.turn()],
    ply: history.length,
    moves: history.map((m) => ({ san: m.san, uci: m.lan })),
    in_check: g.chess.isCheck(),
    players: Object.fromEntries(
      ['w', 'b'].map((c) => [
        SIDE[c],
        {
          name: r[`${SIDE[c]}_name`] || null,
          user: r[`${SIDE[c]}_user`] || null, // web-app account playing this side
          bot: r[`${SIDE[c]}_bot`] === 1, // that account is a bot account
          engine: r.engine_side === c ? { level: r.engine_level } : null,
          browser_engine: r.client_engine_side === c,
          connected: connected(g, c),
        },
      ]),
    ),
    move_time_ms: r.move_time_ms,
    first_move_ms: FIRST_MOVE_MS,
    clock: isClock(r) ? { initial_ms: r.clock_ms, increment_ms: r.increment_ms } : null,
    clocks: isClock(r) ? { white: timeLeft(g, 'w'), black: timeLeft(g, 'b') } : null,
    // takeback_kind: 'request' = the side in "takeback" asks to undo its own move; 'offer' = it lets the opponent undo theirs.
    offers: { draw: SIDE[r.draw_offer] ?? null, takeback: SIDE[r.takeback_offer] ?? null, takeback_kind: r.takeback_offer ? (r.takeback_kind || 'request') : null, casual: SIDE[r.casual_offer] ?? null },
    auto_takeback: AUTO_TB[r.auto_takeback] ?? null,
    premoves: r.premoves !== 0,
    eval_bar: r.eval_bar === 1,
    analysis: r.analysis === 1,
    fair_view: r.fair_view === 1, // an admin who plays in this game may see its fair-play data during play (others always may)
    voided: r.voided === 1, // set aside by an admin: no rating, stats or recent results
    rated: r.rated === 1, // ranked: counts toward Elo (when both sides are accounts, or an account vs Stockfish)
    unrated: unrated(r), // why it doesn't (or, while on, wouldn't yet) count: see unrated(); null = counts
    login_required: needsLogin(r), // ranked: a side that is neither an account nor Stockfish can't move (see gate())
    host: SIDE[hostSide(r)] ?? null, // side of the account that created the game: it may make the game casual (casual())
    rules_changeable: r.agent === 1,
    fair_play: { focus: cfg.anticheat_enabled && cfg.anticheat_focus }, // browsers report leaving the tab while on move (POST …/focus)
    agent: r.agent === 1, // created by an MCP agent: a finished game (not on time/abort) can be reopened by a takeback request
    server_now: Date.now(),
    created_at: r.created_at,
    last_move_at: r.last_move_at,
    joined_at: r.joined_at,
    deadline_at: r.deadline_at,
    // Paused by an admin: no moves or takebacks, no time runs (deadline_at and the clocks stand still) until resumed.
    paused: r.paused_at != null ? { at: r.paused_at, by: r.paused_by || null } : null,
  };
}

// ---------- HTTP ----------
class ApiError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    Object.assign(this, { status, code, extra });
  }
}
const err = (status, code, message, extra) => new ApiError(status, code, message, extra);

function send(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(JSON.stringify(body));
}

async function readBody(req, max) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > max) throw err(413, 'body_too_large', `Request body exceeds ${max} bytes`);
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}
async function readJson(req) {
  const raw = await readBody(req, MAX_BODY);
  if (!raw) return {};
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw err(400, 'invalid_json', 'Request body is not valid JSON');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw err(400, 'invalid_json', 'Request body must be a JSON object');
  return data;
}

function clientIp(req) {
  const xff = (req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  // Each trusted proxy appends one entry; the client's address is proxy_hops from the end.
  return (cfg.proxy_hops > 0 && xff.length >= cfg.proxy_hops ? xff[xff.length - cfg.proxy_hops] : null) || req.socket.remoteAddress || '?';
}

const createLog = new Map(); // ip -> [timestamps]
function rateLimit(ip) {
  const now = Date.now();
  const recent = (createLog.get(ip) || []).filter((t) => now - t < 3_600_000);
  if (recent.length >= cfg.create_per_hour) {
    const retry = Math.ceil((recent[0] + 3_600_000 - now) / 1000);
    throw err(429, 'rate_limited', `Too many games created; try again in ${retry}s`, { retry_after_s: retry });
  }
  recent.push(now);
  createLog.set(ip, recent);
}
setInterval(() => {
  const now = Date.now();
  for (const [ip, ts] of createLog) if (!ts.some((t) => now - t < 3_600_000)) createLog.delete(ip);
}, 600_000).unref();

/** Which side a token belongs to ('w'/'b'), or throws. */
function authSide(g, token) {
  if (typeof token !== 'string' || !token) throw err(400, 'missing_token', 'Body must include "token"');
  const h = Buffer.from(hash(token), 'hex');
  for (const [side, stored] of [['w', g.row.white_hash], ['b', g.row.black_hash]]) {
    if (timingSafeEqual(h, Buffer.from(stored, 'hex'))) return side;
  }
  throw err(401, 'invalid_token', 'Token does not match either side of this game');
}

function needGame(id) {
  const g = ID_RE.test(id) ? load(id) : null;
  if (!g) throw err(404, 'not_found', `No game with id "${id}"`);
  return g;
}

function needOngoing(g) {
  if (g.row.status !== 'ongoing') throw err(409, 'game_over', `Game is over (${g.row.status}, ${g.row.result})`);
}
/** Moves and takebacks wait while an admin has the game paused. */
function needUnpaused(g) {
  if (g.row.paused_at != null) throw err(409, 'paused', 'The game is paused by an admin: no moves until it is resumed');
}

// ---------- custom start positions ----------
const CASTLE = { K: ['e1', 'h1', 'w'], Q: ['e1', 'a1', 'w'], k: ['e8', 'h8', 'b'], q: ['e8', 'a8', 'b'] };

/** Checked, normalised FEN: castling rights the pieces can't back up are dropped; the side not to move must not be in check. */
function cleanFen(fen) {
  if (typeof fen !== 'string' || fen.length > 100) throw err(400, 'invalid_fen', '"fen" must be a FEN string');
  const v = validateFen(fen.trim().replace(/\s+/g, ' '));
  if (!v.ok) throw err(400, 'invalid_fen', v.error);
  const c = new Chess(fen.trim().replace(/\s+/g, ' '));
  const at = (sq, type, color) => {
    const p = c.get(sq);
    return p && p.type === type && p.color === color;
  };
  const parts = c.fen().split(' ');
  parts[2] = [...parts[2]].filter((f) => CASTLE[f] && at(CASTLE[f][0], 'k', CASTLE[f][2]) && at(CASTLE[f][1], 'r', CASTLE[f][2])).join('') || '-';
  const out = parts.join(' ');
  const other = [...parts];
  other[1] = parts[1] === 'w' ? 'b' : 'w';
  other[3] = '-';
  if (new Chess(other.join(' ')).isCheck()) throw err(400, 'invalid_fen', `Illegal position: ${SIDE[other[1]]} is in check but it is ${SIDE[parts[1]]}'s move`);
  return out;
}

/**
 * Start position of a new game, from at most one of:
 *   fen (+ moves: UCI list played from it) | pgn (mainline; [FEN] header honoured) | from_game (id of an earlier game here)
 * plus ply: how many of those moves to play before the new game starts (default: all).
 * Returns { fen, moves, source }: fen = the position the history starts from (null for the standard start),
 * moves = the first "ply" moves as history (UCI), played from fen; the new game continues after them.
 */
function startPosition(body) {
  const given = ['fen', 'pgn', 'from_game'].filter((k) => body[k] != null);
  if (given.length > 1) throw err(400, 'invalid_start', `Give only one of "fen", "pgn", "from_game" (got ${given.join(', ')})`);
  if (body.moves != null && !given.includes('fen') && given.length) throw err(400, 'invalid_start', '"moves" goes with "fen" (or alone, from the standard start)');
  if (body.ply != null && !Number.isInteger(body.ply)) throw err(400, 'invalid_ply', '"ply" must be a non-negative integer');
  if (body.source != null && (typeof body.source !== 'string' || body.source.length > SOURCE_MAX)) throw err(400, 'invalid_source', `"source" must be a string up to ${SOURCE_MAX} chars`);
  let base = DEFAULT_POSITION;
  let moves = [];
  let source = null;
  if (body.from_game != null) {
    const id = body.from_game;
    const row = typeof id === 'string' && ID_RE.test(id) ? q.get.get(id) : null;
    if (!row) throw err(404, 'not_found', `No game with id "${id}" to start from`);
    base = row.start_fen || DEFAULT_POSITION;
    moves = row.moves ? row.moves.split(' ') : [];
    source = `game ${row.id}`;
  } else if (body.pgn != null) {
    if (typeof body.pgn !== 'string' || !body.pgn.trim() || body.pgn.length > PGN_MAX) throw err(400, 'invalid_pgn', `"pgn" must be a PGN string up to ${PGN_MAX} chars`);
    const c = new Chess();
    try {
      c.loadPgn(body.pgn.replace(/\r\n?/g, '\n').replace(/^\uFEFF/, ''));
    } catch (e) {
      throw err(400, 'invalid_pgn', `PGN not readable: ${e.message}`);
    }
    const h = c.history({ verbose: true });
    base = h.length ? h[0].before : c.fen();
    if (base !== DEFAULT_POSITION) base = cleanFen(base);
    moves = h.map((m) => m.lan);
    const tags = c.getHeaders();
    const who = [tags.White, tags.Black].every((n) => n && n !== '?') ? `${tags.White} vs ${tags.Black}` : '';
    source = who ? `PGN (${who})` : 'PGN';
  } else {
    if (body.fen != null) {
      base = cleanFen(body.fen);
      source = 'FEN';
    }
    if (body.moves != null) {
      if (!Array.isArray(body.moves) || body.moves.length > START_MOVES_MAX || !body.moves.every((m) => typeof m === 'string' && UCI_RE.test(m.trim().toLowerCase()))) {
        throw err(400, 'invalid_moves', `"moves" must be a list of up to ${START_MOVES_MAX} UCI moves`);
      }
      moves = body.moves.map((m) => m.trim().toLowerCase());
      source ||= 'moves';
    }
  }
  const ply = body.ply ?? moves.length;
  if (ply < 0 || ply > moves.length) throw err(400, 'invalid_ply', `"ply" must be between 0 and ${moves.length}`);
  const c = new Chess(base);
  for (let i = 0; i < ply; i++) {
    try {
      c.move(fromUci(moves[i]));
    } catch {
      throw err(422, 'illegal_move', `Move ${i + 1} (${moves[i]}) is not legal in that position`);
    }
  }
  const end = outcome(c);
  if (end) throw err(409, 'start_is_over', `That position is already decided (${[end[0], end[2]].filter(Boolean).join(', ').replace(/_/g, ' ')})`);
  if (base === DEFAULT_POSITION && ply === 0) return { fen: null, moves: [], source: null };
  if (body.source) source = cleanName(body.source) || source;
  else if (ply !== moves.length) source += ` after ply ${ply}`;
  // Moves as chess.js plays them (normalised UCI), so replay() rebuilds the same game.
  return { fen: base === DEFAULT_POSITION ? null : base, moves: c.history({ verbose: true }).map((m) => m.lan), source };
}

// ---------- accounts (web app) ----------
const USER_RE = /^[A-Za-z0-9_-]{3,24}$/;
const WHO_TTL_MS = 60_000;
const whoCache = new Map(); // session id -> { user, at }

/**
 * Username of the web-app account the request's session cookie belongs to, or null (guest, or the web app is unreachable).
 * The browser's cookie reaches us through the same-origin proxy; the web app is asked who it is.
 */
async function whoami(req, fresh = false) {
  const sid = /(?:^|;\s*)chess_sid=([A-Za-z0-9,-]{16,256})/.exec(req.headers.cookie || '')?.[1];
  if (!sid) return null;
  const hit = whoCache.get(sid);
  if (!fresh && hit && Date.now() - hit.at < WHO_TTL_MS) return hit.user;
  let user = null;
  try {
    const r = await fetch(`${LIBRARY_API_URL.replace(/\/+$/, '')}/api/auth.php?a=me`, { headers: { Cookie: `chess_sid=${sid}` }, signal: AbortSignal.timeout(2000) });
    const u = r.ok ? (await r.json())?.user : null;
    if (typeof u?.username === 'string' && USER_RE.test(u.username)) user = noteAdmin(u);
  } catch {
    return null; // not cached: try again next time
  }
  if (whoCache.size > 5000) whoCache.clear();
  whoCache.set(sid, { user, at: Date.now() });
  return user;
}

const keyCache = new Map(); // sha256(API key) -> { user, at }

/**
 * Username of the web-app account an API key ("ck_…") belongs to. Throws 401 for a key the web app rejects,
 * 503 auth_unavailable when the web app can't be asked (so a caller who sent a key never mistakes an outage for "no account").
 */
const keyLookups = new Map(); // sha256(API key) -> lookup in flight: concurrent callers share one web-app request

async function keyUser(key) {
  if (!/^ck_[A-Za-z0-9_-]{20,100}$/.test(key)) throw err(401, 'invalid_api_key', 'Invalid API key (expected "ck_…" from Settings → API keys in the web app)');
  const k = hash(key);
  const hit = keyCache.get(k);
  if (hit && Date.now() - hit.at < WHO_TTL_MS) return hit.user;
  let p = keyLookups.get(k);
  if (!p) {
    p = lookupKey(key, k).finally(() => keyLookups.delete(k));
    keyLookups.set(k, p);
  }
  return p;
}

async function lookupKey(key, k) {
  let r;
  try {
    r = await fetch(`${LIBRARY_API_URL.replace(/\/+$/, '')}/api/auth.php?a=me`, { headers: { 'X-Api-Key': key }, signal: AbortSignal.timeout(2000) });
  } catch {
    throw authUnavailable();
  }
  if (r.status === 401) throw err(401, 'invalid_api_key', 'The web app does not know this API key');
  if (!r.ok) throw authUnavailable();
  const u = (await r.json().catch(() => null))?.user;
  if (typeof u?.username !== 'string' || !USER_RE.test(u.username)) throw authUnavailable();
  const name = noteAdmin(u);
  if (keyCache.size > 5000) keyCache.clear();
  keyCache.set(k, { user: name, at: Date.now() });
  return name;
}

const authUnavailable = () => err(503, 'auth_unavailable', 'Could not check the API key: the web app did not answer. Try again shortly');

const WEB_ERR = { 400: 'invalid', 401: 'invalid_api_key', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 413: 'too_large' };

/**
 * Web app's admin API (api/admin.php?a=<action>&<query>) with an admin's API key: GET without body, else POST of the JSON body.
 * The web app checks the key and admin rights itself and writes its audit log. Its errors come back as ApiErrors.
 */
async function webAdminCall(key, action, body, query = {}) {
  const url = `${LIBRARY_API_URL.replace(/\/+$/, '')}/api/admin.php?${new URLSearchParams({ a: action, ...query })}`;
  let r;
  try {
    r = await fetch(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'X-Api-Key': key, 'X-Requested-With': 'chess', ...(body !== undefined && { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
  } catch {
    throw err(503, 'web_app_unavailable', 'The web app did not answer. Try again shortly');
  }
  const data = await r.json().catch(() => null);
  if (!r.ok) throw err(r.status >= 500 ? 502 : r.status, WEB_ERR[r.status] || 'web_app_error', `Web app: ${data?.error || `HTTP ${r.status}`}`);
  if (data === null) throw err(502, 'web_app_error', 'Web app: invalid answer');
  // Rights, bans, sessions and keys may have changed: look accounts up again from now on.
  if (body !== undefined) {
    keyCache.clear();
    whoCache.clear();
  }
  return data;
}

/**
 * Account to tie to a side when the key lookup may fail: in a casual game an outage just leaves the side unbound;
 * a ranked game needs the account (gate() would refuse the side anyway), so the 503 stands.
 */
const bindable = (g, lookup) => lookup.catch((e) => {
  if (e.code === 'auth_unavailable' && !needsLogin(g.row)) return null;
  throw e;
});

/** Account of a REST request: the "X-Api-Key" header, else the session cookie; null for guests. */
const caller = (req) => (req.headers['x-api-key'] ? keyUser(String(req.headers['x-api-key']).trim()) : whoami(req));

// ---------- token recovery ----------
// Accounts (web-app usernames) that may get a new token for any side of any ongoing game.
const ADMINS = new Set((process.env.ADMIN_USERS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
// Admins added on the admin page live in the web app, which says so in auth.php?a=me ("admin"); remembered per account.
const webAdmins = new Map(); // lower-case username -> admin flag from the last lookup
// Bot accounts (marked in the web app: a program plays them with the API key); the web app says so in auth.php?a=me ("bot").
const webBots = new Map(); // lower-case username -> bot flag from the last lookup
function noteAdmin(u) {
  webAdmins.set(u.username.toLowerCase(), u.admin === true);
  webBots.set(u.username.toLowerCase(), u.bot === true);
  return u.username;
}
const isAdmin = (user) => !!user && (ADMINS.has(user.toLowerCase()) || webAdmins.get(user.toLowerCase()) === true);
const isBot = (user) => !!user && webBots.get(user.toLowerCase()) === true;
const same = (a, b) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/**
 * Sides of an ongoing game the account may get a new token for: an admin any side, the creator the sides not bound to
 * another account. Never the server engine's side.
 */
function recoverableSides(g, user) {
  const r = g.row;
  if (!user || r.status !== 'ongoing') return [];
  const admin = isAdmin(user);
  if (!admin && !same(r.creator, user)) return [];
  return ['w', 'b'].filter((c) => r.engine_side !== c && (admin || !r[`${SIDE[c]}_user`] || same(r[`${SIDE[c]}_user`], user)));
}

/**
 * New token for a side (sideName: 'white' | 'black', optional when only one side can be recovered). The stored hash is
 * replaced, so the old token stops working; the side shows as not connected and pending offers are dropped, so nothing
 * from the lost session carries over. Returns the state plus "you" and "token".
 */
function reissue(g, user, sideName) {
  const r = g.row;
  if (!user) throw err(401, 'no_account', 'Recovering a token needs the web-app account that created the game: sign in, or send its API key as "X-Api-Key: ck_…"');
  needOngoing(g);
  if (!isAdmin(user) && !same(r.creator, user)) throw err(403, 'not_creator', `Game ${r.id} was not created by ${user}`);
  const sides = recoverableSides(g, user);
  if (!sides.length) throw err(403, 'not_recoverable', 'No side of this game can be recovered (engine sides, or sides bound to another account)');
  let side = SIDE_CODE[sideName];
  if (sideName == null) {
    if (sides.length > 1) {
      throw err(400, 'side_required', 'Both sides can be recovered: give "side" ("white" or "black"). The old token of that side stops working', { sides: sides.map((c) => SIDE[c]) });
    }
    side = sides[0];
  } else if (!side) throw err(400, 'invalid_side', '"side" must be "white" or "black"');
  else if (!sides.includes(side)) throw err(403, 'not_recoverable', `${SIDE[side]} can't be recovered (engine side, or bound to another account)`);
  const token = randomBytes(32).toString('base64url');
  r[`${SIDE[side]}_hash`] = hash(token);
  r[`${SIDE[side]}_token`] = token;
  q.token[side].run(r[`${SIDE[side]}_hash`], token, r.id);
  g.epoch[side]++;
  g.open[side] = 0;
  g.seen[side] = 0;
  r.draw_offer = null;
  r.takeback_offer = null;
  r.takeback_kind = null;
  persist(g);
  wake(g);
  return { ...state(g), you: SIDE[side], token };
}

/**
 * The game state plus "tokens": the stored token of every side the account may have, unchanged (unlike reissue). An admin
 * gets every side, the creator the sides not bound to another account; never the server engine's. A side's token is null
 * when the game is older than stored tokens: then only reissue gives a join link.
 */
function sideTokens(g, user) {
  const r = g.row;
  if (!user) throw err(401, 'no_account', 'Join links need the web-app account that created the game: sign in, or send its API key as "X-Api-Key: ck_…"');
  const admin = isAdmin(user);
  if (!admin && !same(r.creator, user)) throw err(403, 'not_creator', `Game ${r.id} was not created by ${user}`);
  const tokens = {};
  for (const c of ['w', 'b']) {
    if (r.engine_side === c || !(admin || !r[`${SIDE[c]}_user`] || same(r[`${SIDE[c]}_user`], user))) continue;
    tokens[SIDE[c]] = r[`${SIDE[c]}_token`] ?? null;
  }
  return { ...state(g), tokens };
}

/** Tie an account to a side (once, while the game is on; never an engine side). Returns whether it changed anything. */
function bind(g, side, user) {
  const r = g.row;
  const col = `${SIDE[side]}_user`;
  if (!user || r[col] || r.status !== 'ongoing' || r.engine_side === side || r.client_engine_side === side) return false;
  r[col] = user;
  r[`${SIDE[side]}_bot`] = isBot(user) ? 1 : 0;
  q.user[side].run(user, r[`${SIDE[side]}_bot`], r.id);
  if (!r[`${SIDE[side]}_name`]) {
    r[`${SIDE[side]}_name`] = user; // no name chosen yet: play under the account's
    q.name[side].run(user, r.id);
  }
  // Both players are accounts now: a pending request to make the game casual is moot.
  if (r.casual_offer && r.white_user && r.black_user) r.casual_offer = null;
  persist(g);
  wake(g);
  return true;
}

const notBot = (user) => err(403, 'not_a_bot', `${user} is not a bot account: API keys only tie bot accounts to a side. Mark the account as a bot (Settings → Bot account) or log in in the browser`);

/**
 * Account a request may tie to a side: the session cookie's (any account), or with "X-Api-Key" a bot account's
 * (a human account's key is refused: it plays in the browser). null for guests.
 */
async function binder(req) {
  if (!req.headers['x-api-key']) return whoami(req);
  const user = await keyUser(String(req.headers['x-api-key']).trim());
  if (user && !isBot(user)) throw notBot(user);
  return user;
}

/** Bind the logged-in account (or bot account, by API key) to the token's side. Guests and engine sides are left alone. */
function claim(g, body, user) {
  const side = authSide(g, body.token);
  touch(g, side);
  bind(g, side, user);
  return state(g);
}

/** Side bound to the account that created the game (the host), or null. */
const hostSide = (r) => (r.creator ? ['w', 'b'].find((c) => same(r[`${SIDE[c]}_user`], r.creator)) ?? null : null);

/** Ranked game that needs every playing side to be an account (or Stockfish): see gate(). */
const needsLogin = (r) => r.login_required === 1 && r.rated === 1 && r.analysis !== 1 && r.eval_bar !== 1 && r.start_fen == null;

/** In a ranked game, a side that is neither an account nor Stockfish may not move: it logs in, or asks for a casual game. */
function gate(g, side) {
  const r = g.row;
  if (!needsLogin(r) || r[`${SIDE[side]}_user`] || r.engine_side === side || r.client_engine_side === side) return;
  throw err(403, 'account_required', 'This is a ranked game: only accounts can play it. Log in (a program: send a bot account’s API key as X-Api-Key), '
    + 'or ask for a casual game (casual, action "request") before the first move');
}

/**
 * Make a ranked game casual, before the first move: request (any side; a side whose request was declined can't ask
 * again), accept / decline (the other side, an account), switch (the host, at once).
 */
function casual(g, body) {
  const side = actor(g, body);
  const r = g.row;
  const act = body.action;
  if (!['request', 'accept', 'decline', 'switch'].includes(act)) throw err(400, 'invalid_action', '"action" must be one of: request, accept, decline, switch');
  if (r.rated !== 1) throw err(409, 'already_casual', 'This game is already casual');
  if (played(g) > 0) throw err(409, 'already_started', 'A game can only be made casual before the first move');
  const other = side === 'w' ? 'b' : 'w';
  const toCasual = () => {
    r.rated = 0;
    r.casual_offer = null;
  };
  if (act === 'switch') {
    if (hostSide(r) !== side) throw err(403, 'not_host', 'Only the player who created the game can make it casual directly; ask with "request"');
    toCasual();
  } else if (act === 'request') {
    if (r.casual_offer === side) throw err(409, 'already_offered', 'You already asked for a casual game');
    if (g.casualDeclined[side]) throw err(409, 'declined', 'Your opponent wants a ranked game: log in to play it');
    if (r.casual_offer === other) toCasual(); // both asked
    else r.casual_offer = side;
  } else {
    if (r.casual_offer !== other) throw err(409, 'no_offer', 'Your opponent has not asked for a casual game');
    if (!r[`${SIDE[side]}_user`]) throw err(403, 'account_required', 'Log in to answer');
    if (act === 'accept') toCasual();
    else {
      r.casual_offer = null;
      g.casualDeclined[other] = true;
    }
  }
  return commit(g);
}

/** One finished game of an account (lower-case username), from its side: for profile stats and the full game list. */
function playedGame(r, lower) {
  const me = (r.white_user || '').toLowerCase() === lower ? 'w' : 'b';
  const opp = me === 'w' ? 'b' : 'w';
  const oppUser = r[`${SIDE[opp]}_user`];
  const kind = r.engine_side === opp || r.client_engine_side === opp ? 'stockfish' : r[`${SIDE[opp]}_bot`] === 1 ? 'bots' : oppUser ? 'players' : 'others';
  const res = r.result === '1/2-1/2' ? 'draws' : (r.result === '1-0') === (me === 'w') ? 'wins' : 'losses';
  // Ranked = counted on a ladder (see ratings()): a ranked game against Stockfish or another account.
  const why = unrated(r);
  return {
    res,
    game: {
      game_id: r.id, at: r.last_move_at || r.created_at, color: SIDE[me], outcome: { wins: 'win', draws: 'draw', losses: 'loss' }[res], status: r.status, reason: r.reason, result: r.result, kind, rated: !why, unrated: why, ply: r.ply ?? null,
      opponent: { name: r[`${SIDE[opp]}_name`] || null, user: oppUser || null, bot: r[`${SIDE[opp]}_bot`] === 1 },
    },
  };
}

const checkUser = (user) => {
  if (typeof user !== 'string' || !USER_RE.test(user)) throw err(400, 'invalid_user', '"user" must be an account username');
};

/** Public profile stats of an account: W/D/L by opponent kind and by colour, and its latest games. */
function stats(user) {
  checkUser(user);
  const blank = () => ({ games: 0, wins: 0, draws: 0, losses: 0 });
  const out = { user, total: blank(), ranked: blank(), casual: blank(), players: blank(), bots: blank(), stockfish: blank(), others: blank(), white: blank(), black: blank(), recent: [] };
  const lower = user.toLowerCase();
  for (const r of q.byUser.all({ user })) {
    const { res, game } = playedGame(r, lower);
    for (const k of ['total', game.rated ? 'ranked' : 'casual', game.kind, game.color]) {
      out[k].games++;
      out[k][res]++;
    }
    if (out.recent.length < 10) out.recent.push(game);
  }
  const r = ratings();
  out.ratings = Object.fromEntries(LADDERS.map((k) => {
    const e = r[k].find((x) => x.user.toLowerCase() === lower);
    return [k, e ? { rating: e.rating, peak: e.peak, rank: e.rank, of: r[k].length, games: e.games } : null];
  }));
  out.bot = isBot(user) || r.bots.some((x) => x.bot && x.user.toLowerCase() === lower);
  return out;
}

const HISTORY_MAX = 5000;
/** Every finished game of an account (as in stats().recent), newest first, up to HISTORY_MAX: the full-page profile. */
function playedHistory(user) {
  checkUser(user);
  const lower = user.toLowerCase();
  const rows = q.byUser.all({ user });
  return { user, total: rows.length, games: rows.slice(0, HISTORY_MAX).map((r) => playedGame(r, lower).game) };
}

// ---------- ratings & menu lists ----------
// Elo per account, recomputed from the game history (cached briefly). Four ladders:
//   players   = games between two (human) accounts (both ratings move);
//   stockfish = games of a human account against Stockfish, which has a fixed rating per level;
//   overall   = both of those together;
//   bots      = every game with a bot account on a side (bot vs human, bot vs bot, bot vs Stockfish), kept apart from the rest.
// Games against guests and unregistered bots are not rated (anyone can play themselves in a second browser), nor are
// casual games (chosen at creation, or forced by Stockfish help or a custom start position).
const ELO_START = 1200;
const ELO_K = 32;
const RATINGS_TTL_MS = 15_000;
const LADDERS = ['overall', 'players', 'stockfish', 'bots'];
/** Fixed rating of Stockfish at a skill level (0-20): a rough guide, 1000 at level 0 to 3000 at level 20. */
const stockfishElo = (level) => 1000 + 100 * Math.min(20, Math.max(0, level));
let ratingsCache = null;

function ratings() {
  if (ratingsCache && Date.now() - ratingsCache.at < RATINGS_TTL_MS) return ratingsCache;
  const ladders = Object.fromEntries(LADDERS.map((k) => [k, new Map()])); // lower-case username -> entry
  const entry = (ladder, user) => {
    const key = user.toLowerCase();
    let e = ladders[ladder].get(key);
    if (!e) ladders[ladder].set(key, (e = { user, bot: false, rating: ELO_START, peak: ELO_START, games: 0, wins: 0, draws: 0, losses: 0 }));
    e.user = user; // latest spelling
    return e;
  };
  const score = (result, c) => (result === '1/2-1/2' ? 0.5 : (result === '1-0') === (c === 'w') ? 1 : 0);
  const tally = (e, s) => {
    e.games++;
    e[s === 1 ? 'wins' : s === 0 ? 'losses' : 'draws']++;
    e.peak = Math.max(e.peak, e.rating);
  };
  const expect = (r, opp) => 1 / (1 + 10 ** ((opp - r) / 400));
  const deltas = new Map(); // game id -> { w, b }: rating change on the overall ladder (admin page)
  for (const g of q.rated.all()) {
    const engineSide = g.engine_side || g.client_engine_side;
    const users = { w: g.white_user, b: g.black_user };
    const bot = g.white_bot === 1 || g.black_bot === 1;
    // The admin page shows the change on the game's first ladder: overall, or bots.
    const named = (ladder, user, c) => {
      const e = entry(ladder, user);
      if (g[`${SIDE[c]}_bot`] === 1) e.bot = true;
      return e;
    };
    if (engineSide) {
      const c = engineSide === 'w' ? 'b' : 'w';
      if (!users[c]) continue;
      // Browser Stockfish games only keep the level in the engine's name.
      const level = g.engine_side ? g.engine_level : Number(/level (\d+)/.exec(g[`${SIDE[engineSide]}_name`] || '')?.[1] ?? 5);
      const sf = stockfishElo(level);
      const s = score(g.result, c);
      const list = bot ? ['bots'] : ['overall', 'stockfish'];
      for (const ladder of list) {
        const e = named(ladder, users[c], c);
        const d = ELO_K * (s - expect(e.rating, sf));
        e.rating += d;
        tally(e, s);
        if (ladder === list[0]) deltas.set(g.id, { [c]: d });
      }
    } else if (users.w && users.b) {
      const s = score(g.result, 'w');
      const list = bot ? ['bots'] : ['overall', 'players'];
      for (const ladder of list) {
        const w = named(ladder, users.w, 'w');
        const b = named(ladder, users.b, 'b');
        const ew = expect(w.rating, b.rating);
        const dw = ELO_K * (s - ew);
        w.rating += dw;
        b.rating -= dw;
        if (ladder === list[0]) deltas.set(g.id, { w: dw, b: -dw });
        tally(w, s);
        tally(b, 1 - s);
      }
    }
  }
  const out = { at: Date.now(), deltas };
  for (const k of LADDERS) {
    const list = [...ladders[k].values()]
      .map((e) => ({ ...e, rating: Math.round(e.rating), peak: Math.round(e.peak) }))
      .sort((a, b) => b.rating - a.rating || b.games - a.games || a.user.localeCompare(b.user));
    list.forEach((e, i) => (e.rank = i + 1));
    out[k] = list;
  }
  ratingsCache = out;
  return out;
}

/** Leaderboard of one ladder: the top players, best first. */
function leaderboard(kind, limit) {
  if (!LADDERS.includes(kind)) throw err(400, 'invalid_kind', `"kind" must be one of ${LADDERS.join(', ')}`);
  const n = Math.min(200, Math.max(1, Number.parseInt(limit, 10) || 50));
  const r = ratings();
  return { kind, total: r[kind].length, start: ELO_START, players: r[kind].slice(0, n) };
}

/**
 * Why a game does not count toward a rating, or null when it does (for an ongoing game: would, with the accounts bound
 * so far). Mirrors q.rated and ratings(): 'voided', 'assisted' (Stockfish help), 'custom' (custom start), 'casual'
 * (chosen), 'self' (the same account on both sides), 'guest' (a side that is neither an account nor Stockfish:
 * a guest, bot or agent; with both sides unbound too).
 */
function unrated(r) {
  if (r.voided === 1) return 'voided';
  if (r.analysis === 1 || r.eval_bar === 1) return 'assisted';
  if (r.start_fen != null) return 'custom';
  if (r.rated !== 1) return 'casual';
  if (same(r.white_user, r.black_user)) return 'self';
  const engine = r.engine_side || r.client_engine_side;
  const ok = (c) => !!r[`${SIDE[c]}_user`] || engine === c;
  return ok('w') && ok('b') && (r.white_user || r.black_user) ? null : 'guest';
}

/** A game in a few fields, for lists (menu: live, recent, your games). */
function brief(row, chess = null) {
  const ply = chess ? chess.history().length : row.moves ? row.moves.split(' ').length : 0;
  return {
    game_id: row.id,
    status: row.status,
    result: row.result,
    reason: row.reason,
    ply,
    turn: chess ? SIDE[chess.turn()] : null,
    players: Object.fromEntries(['w', 'b'].map((c) => [SIDE[c], {
      name: row[`${SIDE[c]}_name`] || null,
      user: row[`${SIDE[c]}_user`] || null,
      bot: row[`${SIDE[c]}_bot`] === 1,
      engine: row.engine_side === c || row.client_engine_side === c,
    }])),
    clock: isClock(row) ? { initial_ms: row.clock_ms, increment_ms: row.increment_ms } : null,
    move_time_ms: row.move_time_ms,
    rated: row.rated === 1,
    unrated: unrated(row),
    created_at: row.created_at,
    last_move_at: row.last_move_at,
  };
}

/** A side has a player: named, bound to an account, Stockfish, or seen on the server. */
const seated = (g, c) => !!(g.row[`${SIDE[c]}_name`] || g.row[`${SIDE[c]}_user`] || g.row.engine_side === c || g.seen[c]);
const lastActive = (g) => Math.max(g.row.last_move_at || 0, g.row.joined_at || 0, g.row.created_at || 0, g.seen.w, g.seen.b);

/**
 * Games being played right now, newest activity first: both sides connected, or both seats taken and some
 * activity in the last LIVE_IDLE_MS (e.g. agents that set up a game and wait). Each carries who is connected.
 */
function liveGames(limit) {
  const n = Math.min(50, Math.max(1, Number.parseInt(limit, 10) || 20));
  const now = Date.now();
  return {
    games: [...live.values()]
      .filter((g) => g.row.status === 'ongoing' && inFeed(g.row) && ((connected(g, 'w') && connected(g, 'b'))
        || (seated(g, 'w') && seated(g, 'b') && now - lastActive(g) < LIVE_IDLE_MS)))
      .sort((a, b) => lastActive(b) - lastActive(a))
      .slice(0, n)
      .map((g) => ({ ...brief(g.row, g.chess), joined: g.row.joined_at != null, connected: { white: connected(g, 'w'), black: connected(g, 'b') } })),
  };
}

/** GET / POST { hidden }: whether the signed-in account keeps its games out of the public feeds. */
async function feedPrivacy(req) {
  const user = await caller(req);
  if (!user) throw err(401, 'no_account', 'Sign in to change this');
  if (req.method === 'POST') {
    if (!req.headers['x-api-key'] && req.headers['x-requested-with'] !== 'chess') throw err(403, 'csrf', 'Missing "X-Requested-With: chess" header');
    const { hidden } = await readJson(req);
    if (typeof hidden !== 'boolean') throw err(400, 'invalid_hidden', '"hidden" must be true or false');
    (hidden ? qFeed.add : qFeed.del).run(user);
    if (hidden) feedHidden.add(user.toLowerCase());
    else feedHidden.delete(user.toLowerCase());
  }
  return { user, hidden: feedHidden.has(user.toLowerCase()) };
}

function recentGames(limit) {
  const n = Math.min(50, Math.max(1, Number.parseInt(limit, 10) || 20));
  return { games: q.recent.all(n).map((r) => brief(r)) };
}

/** The ongoing games of the given player tokens (a browser's stored tokens), with the side each token plays. */
function mine(body) {
  const tokens = body?.tokens;
  if (!Array.isArray(tokens) || tokens.length > 100 || tokens.some((t) => typeof t !== 'string' || t.length > 200)) {
    throw err(400, 'invalid_tokens', '"tokens" must be a list of up to 100 tokens');
  }
  const games = [];
  for (const t of new Set(tokens)) {
    const h = hash(t);
    const row = q.byHash.get(h, h);
    const g = row && live.get(row.id);
    if (!g || g.row.status !== 'ongoing') continue;
    const side = g.row.white_hash === h ? 'w' : 'b';
    games.push({ ...brief(g.row, g.chess), you: SIDE[side], token: t });
  }
  games.sort((a, b) => (b.last_move_at || b.created_at) - (a.last_move_at || a.created_at));
  return { games };
}

/**
 * New game. user: account tied at once to the sides in bindSides (default: body.me), so it plays them under its name and
 * rating; creator: account that created it (the host: may recover tokens and make the game casual).
 */
function create(body, req, user = null, creator = null, bindSides = null) {
  let clock = null;
  if (body.clock != null) {
    const c = body.clock;
    const inc = c?.increment_ms ?? 0;
    if (body.move_time_ms != null) throw err(400, 'invalid_clock', 'Give either "clock" or "move_time_ms", not both');
    if (typeof c !== 'object' || !Number.isInteger(c.initial_ms) || c.initial_ms < CLOCK_MIN_MS || c.initial_ms > CLOCK_MAX_MS
      || !Number.isInteger(inc) || inc < 0 || inc > INCREMENT_MAX_MS) {
      throw err(400, 'invalid_clock', `"clock" must be {initial_ms: ${CLOCK_MIN_MS}-${CLOCK_MAX_MS}, increment_ms?: 0-${INCREMENT_MAX_MS}}`);
    }
    clock = { initial: c.initial_ms, inc };
  }
  // Clock games: move_time_ms is the limit for each side's first move.
  let ms = clock ? FIRST_MOVE_MS : (body.move_time_ms ?? cfg.move_time_ms);
  if (!Number.isInteger(ms) || ms < MIN_MOVE_MS || ms > MAX_MOVE_MS) {
    throw err(400, 'invalid_move_time', `move_time_ms must be an integer between ${MIN_MOVE_MS} and ${MAX_MOVE_MS}`);
  }
  const names = {};
  for (const side of ['white', 'black']) {
    const p = body[side] ?? {};
    const name = p && typeof p === 'object' ? (p.name ?? '') : null;
    if (typeof name !== 'string' || name.length > NAME_MAX) throw err(400, 'invalid_player', `"${side}" must be {name} with name up to ${NAME_MAX} chars`);
    names[side] = cleanName(name);
  }
  let engine = null;
  if (body.engine != null) {
    const { side, level = 5 } = body.engine;
    if (!SIDE_CODE[side] || !Number.isInteger(level) || level < 0 || level > 20) {
      throw err(400, 'invalid_engine', '"engine" must be {side: "white"|"black", level: 0-20}');
    }
    engine = { side: SIDE_CODE[side], level };
    names[side] ||= `Stockfish (level ${level})`;
  }
  if (body.premoves != null && typeof body.premoves !== 'boolean') throw err(400, 'invalid_premoves', '"premoves" must be true or false');
  if (body.eval_bar != null && typeof body.eval_bar !== 'boolean') throw err(400, 'invalid_eval_bar', '"eval_bar" must be true or false');
  if (body.analysis != null && typeof body.analysis !== 'boolean') throw err(400, 'invalid_analysis', '"analysis" must be true or false');
  if (body.fair_view != null && typeof body.fair_view !== 'boolean') throw err(400, 'invalid_fair_view', '"fair_view" must be true or false');
  if (body.agent != null && typeof body.agent !== 'boolean') throw err(400, 'invalid_agent', '"agent" must be true or false');
  if (body.rated != null && typeof body.rated !== 'boolean') throw err(400, 'invalid_rated', '"rated" must be true (ranked) or false (casual)');
  const autoTb = body.auto_takeback == null ? null : { white: 'w', black: 'b', both: 'both' }[body.auto_takeback];
  if (body.auto_takeback != null && !autoTb) throw err(400, 'invalid_auto_takeback', '"auto_takeback" must be "white", "black" or "both"');
  // Browser games: "me" = the side the creator plays (bound to their account when logged in), "client_engine_side" = their browser's Stockfish.
  if (body.me != null && !SIDE_CODE[body.me]) throw err(400, 'invalid_me', '"me" must be "white" or "black"');
  if (body.client_engine_side != null && (!SIDE_CODE[body.client_engine_side] || body.client_engine_side === body.me || SIDE_CODE[body.client_engine_side] === engine?.side)) {
    throw err(400, 'invalid_client_engine_side', '"client_engine_side" must be the "white" or "black" side nobody else plays');
  }
  const own = (bindSides ?? (body.me ? [body.me] : [])).map((c) => SIDE_CODE[c]).filter((c) => c && c !== engine?.side && c !== SIDE_CODE[body.client_engine_side]);
  const users = { w: null, b: null };
  if (user) for (const c of own) users[c] = user;
  const start = startPosition(body);
  // Ranked when asked, or by default when the creator plays as an account; Stockfish help or a custom start always make it casual.
  // A ranked game needs accounts on every side but Stockfish's (gate()): the creator's own sides must be accounts from the start.
  if (body.rated === true && own.length && !user) {
    throw err(400, 'account_required', 'A ranked game needs an account: log in (a program: send a bot account’s API key as X-Api-Key), or create a casual game');
  }
  const rated = (body.rated ?? (own.length > 0 && !!user)) && body.eval_bar !== true && body.analysis !== true && start.fen == null && !start.moves.length;
  const bots = { w: users.w && isBot(users.w) ? 1 : 0, b: users.b && isBot(users.b) ? 1 : 0 };
  rateLimit(clientIp(req));
  const tokens = { white: randomBytes(32).toString('base64url'), black: randomBytes(32).toString('base64url') };
  const now = Date.now();
  let id;
  do id = newId(); while (q.get.get(id));
  q.insert.run(id, now, hash(tokens.white), hash(tokens.black), ms, now + JOIN_MS, names.white, names.black, engine?.side ?? null, engine?.level ?? null,
    clock?.initial ?? null, clock?.inc ?? null, clock?.initial ?? null, clock?.initial ?? null, body.premoves === false ? 0 : 1, body.eval_bar === true ? 1 : 0, body.analysis === true ? 1 : 0, body.agent === true ? 1 : 0,
    start.fen, start.source, autoTb, users.w, users.b, SIDE_CODE[body.client_engine_side] ?? null, rated ? 1 : 0,
    start.moves.join(' '), start.moves.length, creator, bots.w, bots.b, rated ? 1 : 0, (body.fair_view ?? cfg.anticheat_fair_view) ? 1 : 0,
    engine?.side === 'w' ? null : tokens.white, engine?.side === 'b' ? null : tokens.black);
  const g = load(id);
  const out = { ...state(g) };
  // The server plays the engine side, so its token is never handed out.
  for (const c of ['w', 'b']) if (engine?.side !== c) out[`${SIDE[c]}_token`] = tokens[SIDE[c]];
  return out;
}

function move(g, body) {
  const side = authSide(g, body.token);
  touch(g, side);
  needOngoing(g);
  if (side !== g.chess.turn()) throw err(409, 'not_your_turn', `Not your turn: ${SIDE[g.chess.turn()]} to move`);
  gate(g, side);
  const uci = typeof body.move === 'string' ? body.move.trim().toLowerCase() : '';
  if (!UCI_RE.test(uci)) throw err(400, 'invalid_move_format', 'Body must include "move" in UCI form, e.g. "e2e4" or "e7e8q"');
  return applyMove(g, uci);
}

/** Validate and play a UCI move for the side to move; shared by clients and the server engine. */
function applyMove(g, uci) {
  const legal = g.chess.moves({ verbose: true }).map((m) => m.lan);
  if (!legal.includes(uci)) {
    const needsPromo = legal.some((l) => l.length === 5 && l.startsWith(uci));
    throw err(422, 'illegal_move', needsPromo ? `${uci} needs a promotion piece, e.g. ${uci}q` : `${uci} is not legal in this position`, {
      legal_moves: legal,
    });
  }
  needUnpaused(g);
  const now = Date.now();
  const r = g.row;
  if (now >= r.deadline_at) {
    // The flag fell before the timer fired: the move comes too late.
    onDeadline(g);
    throw err(409, 'game_over', `Game is over (${r.status}, ${r.result})`);
  }
  const mover = g.chess.turn();
  const thought = now - (r.last_move_at ?? r.joined_at ?? r.created_at);
  if (clockRunning(g)) r[`${SIDE[mover]}_ms`] = timeLeft(g, mover, now) + r.increment_ms;
  g.chess.move(fromUci(uci));
  g.gen++;
  // Moving declines the opponent's draw offer; any takeback request is void. The mover's own draw offer stands.
  if (r.draw_offer && r.draw_offer !== mover) r.draw_offer = null;
  r.takeback_offer = null;
  r.casual_offer = null; // the game has started: it stays as it is
  r.moves = r.moves ? `${r.moves} ${uci}` : uci;
  r.move_times = r.move_times ? `${r.move_times} ${thought}` : String(thought);
  r.last_move_at = now;
  r.deadline_at = clockRunning(g) ? now + r[`${SIDE[g.chess.turn()]}_ms`] : firstMovePhase(g) ? firstDeadline(r, now) : now + r.move_time_ms;
  const end = outcome(g.chess);
  if (end) finish(g, ...end);
  else schedule(g);
  persist(g);
  wake(g);
  engineTurn(g);
  engineAnswer(g); // a draw offered together with the player's move
  return state(g);
}

/** Plies to take back so it is `side`'s turn again before its last move; 0 if it has not moved. */
function plyToUndo(g, side) {
  const ply = played(g); // a custom start's copied history can't be taken back
  const n = g.chess.turn() === side ? 2 : 1;
  // White's first move is ply 1, black's is ply 2: undoing n plies needs at least n plies played.
  return ply >= n ? n : 0;
}

/** Take back n plies. Clocks are not refunded: each side keeps the time it has now. */
function undo(g, n) {
  const r = g.row;
  const now = Date.now();
  const turn = g.chess.turn();
  if (clockRunning(g)) r[`${SIDE[turn]}_ms`] = timeLeft(g, turn, now);
  const moves = r.moves.split(' ');
  r.moves = moves.slice(0, moves.length - n).join(' ');
  g.chess = replay(r);
  r.move_times = r.move_times.split(' ').filter(Boolean).slice(0, played(g)).join(' ');
  g.gen++;
  r.draw_offer = null;
  r.takeback_offer = null;
  r.last_move_at = played(g) ? now : null;
  r.deadline_at = clockRunning(g) ? now + r[`${SIDE[g.chess.turn()]}_ms`] : firstMovePhase(g) ? firstDeadline(r, now) : now + r.move_time_ms;
  schedule(g);
}

const ACTIONS = { draw: ['offer', 'accept', 'decline'], takeback: ['request', 'offer', 'accept', 'decline', 'grant'] };
const AUTO_TB = { w: 'white', b: 'black', both: 'both' };

/** Common start of a player action: the token's side, game must be on. */
function actor(g, body) {
  const side = authSide(g, body.token);
  touch(g, side);
  needOngoing(g);
  return side;
}

/** Commit a state change made by a player action and let the engine react. */
function commit(g) {
  persist(g);
  wake(g);
  engineAnswer(g);
  engineTurn(g);
  return state(g);
}

function abort(g, body) {
  const side = actor(g, body);
  if (!firstMovePhase(g)) throw err(409, 'cannot_abort', 'A game can only be aborted before both sides have made their first move');
  finish(g, 'aborted', '*', `${SIDE[side]}_aborted`);
  return commit(g);
}

function needAction(kind, action) {
  if (!ACTIONS[kind].includes(action)) throw err(400, 'invalid_action', `"action" must be one of: ${ACTIONS[kind].join(', ')}`);
}

/** Draw offers: offer (accepts if the opponent offered already), accept, decline. */
function draw(g, body) {
  const side = actor(g, body);
  needAction('draw', body.action);
  const r = g.row;
  const theirs = r.draw_offer && r.draw_offer !== side;
  if (body.action === 'offer' && !theirs) {
    if (r.draw_offer === side) throw err(409, 'already_offered', 'You already offered a draw');
    if (g.asked.draw[side] === g.gen) throw err(409, 'already_offered', 'You already offered a draw in this position; make a move first');
    g.asked.draw[side] = g.gen;
    r.draw_offer = side;
  } else if (body.action === 'decline') {
    if (!theirs) throw err(409, 'no_offer', 'Your opponent has not offered a draw');
    r.draw_offer = null;
  } else {
    if (!theirs) throw err(409, 'no_offer', 'Your opponent has not offered a draw');
    finish(g, 'draw', '1/2-1/2', 'agreement');
  }
  return commit(g);
}

/**
 * Takeback after the game ended (mate, stalemate, draw, resignation; not timeouts/aborts): reopens it.
 * Needs no consent when the opponent is an engine (the server's own, or a browser one whose token is sent as opponent_token),
 * or in games an MCP agent created (agent = 1): there either side may reopen, also with grant (undoing the opponent's last move).
 */
function reopen(g, body) {
  const r = g.row;
  const side = authSide(g, body.token);
  const grant = body.action === 'grant' && r.agent === 1;
  if (body.action !== 'request' && !grant) throw err(409, 'game_over', `Game is over (${r.status}, ${r.result})`);
  if (!['checkmate', 'stalemate', 'draw', 'resigned'].includes(r.status)) throw err(409, 'game_over', `Game is over (${r.status}, ${r.result})`);
  const other = side === 'w' ? 'b' : 'w';
  const engineOpp = r.engine_side === other || (typeof body.opponent_token === 'string' && authSide(g, body.opponent_token) === other);
  if (!engineOpp && r.agent !== 1) throw err(409, 'game_over', 'Only games against an engine or an MCP agent can be reopened');
  const n = plyToUndo(g, grant ? other : side);
  if (!n) throw err(409, 'nothing_to_take_back', grant ? 'Your opponent has not made a move yet' : 'You have not made a move yet');
  const now = Date.now();
  Object.assign(r, { status: 'ongoing', result: '*', reason: null, last_move_at: now });
  live.set(r.id, g);
  g.thinking = false;
  undo(g, n);
  return commit(g);
}

/**
 * Takebacks: request (undo the requester's last move once the opponent accepts; at once with auto_takeback for that side),
 * offer (let the opponent undo their last move if they accept), accept, decline,
 * grant (games an MCP agent created only: undo the opponent's last move at once, no consent).
 * A request meeting the opponent's offer (or an offer meeting their request) accepts it.
 */
function takeback(g, body) {
  if (g.row.status !== 'ongoing') return reopen(g, body);
  const side = actor(g, body);
  needUnpaused(g);
  needAction('takeback', body.action);
  const r = g.row;
  const other = side === 'w' ? 'b' : 'w';
  if (body.action === 'grant') {
    if (r.agent !== 1) throw err(409, 'grant_not_allowed', 'grant only works in games created by an MCP agent; use offer');
    const n = plyToUndo(g, other);
    if (!n) throw err(409, 'nothing_to_take_back', 'Your opponent has not made a move yet');
    undo(g, n);
    return commit(g);
  }
  const theirs = r.takeback_offer && r.takeback_offer !== side ? r.takeback_kind || 'request' : null;
  // Whose move a pending takeback undoes: the requester's, or the one offered it.
  const undoFor = () => (theirs === 'offer' ? side : other);
  const act = body.action;
  if (act === 'request' && theirs !== 'request') {
    if (theirs === 'offer') undo(g, plyToUndo(g, side));
    else {
      if (r.takeback_offer === side) throw err(409, 'already_offered', 'You already have a takeback pending');
      if (!plyToUndo(g, side)) throw err(409, 'nothing_to_take_back', 'You have not made a move yet');
      if ([side, 'both'].includes(r.auto_takeback)) undo(g, plyToUndo(g, side));
      else {
        if (g.asked.takeback[side] === g.gen) throw err(409, 'already_offered', 'You already asked for a takeback in this position');
        g.asked.takeback[side] = g.gen;
        Object.assign(r, { takeback_offer: side, takeback_kind: 'request' });
      }
    }
  } else if (act === 'offer' && theirs !== 'offer') {
    if (theirs === 'request') undo(g, plyToUndo(g, other));
    else {
      if (r.takeback_offer === side) throw err(409, 'already_offered', 'You already have a takeback pending');
      if (!plyToUndo(g, other)) throw err(409, 'nothing_to_take_back', 'Your opponent has not made a move yet');
      if (g.asked.takeback[side] === g.gen) throw err(409, 'already_offered', 'You already offered a takeback in this position');
      g.asked.takeback[side] = g.gen;
      Object.assign(r, { takeback_offer: side, takeback_kind: 'offer' });
    }
  } else if (act === 'decline') {
    if (!theirs) throw err(409, 'no_offer', 'Your opponent has no takeback pending');
    r.takeback_offer = null;
  } else {
    // accept; a request meeting their request accepts it too (as before). Two offers cross: answer theirs first.
    if (!theirs) throw err(409, 'no_offer', 'Your opponent has no takeback pending');
    if (act === 'offer') throw err(409, 'offer_pending', `Your opponent ${theirs === 'offer' ? 'offers you' : 'asks for'} a takeback: accept or decline it first`);
    undo(g, plyToUndo(g, undoFor()));
  }
  return commit(g);
}

/** PGN of the game so far (finished or ongoing). */
function pgn(g, site) {
  const r = g.row;
  const c = replay(r); // a custom start adds the SetUp/FEN tags
  const d = new Date(r.created_at);
  const date = `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${String(d.getUTCDate()).padStart(2, '0')}`;
  const term = r.status === 'ongoing' ? 'unterminated' : r.status === 'timeout' ? 'time forfeit' : r.status === 'aborted' ? 'abandoned'
    : [r.status, r.reason].filter(Boolean).join(' ').replace(/_/g, ' ');
  const headers = [
    ['Event', `${r.rated === 1 ? 'Rated' : 'Casual'} online game ${r.id}`],
    ['Site', site],
    ['Date', date],
    ['White', r.white_name || 'White'],
    ['Black', r.black_name || 'Black'],
    ['Result', r.result],
    ['TimeControl', isClock(r) ? `${r.clock_ms / 1000}+${r.increment_ms / 1000}` : '-'],
    ['Termination', term],
    ...(r.source ? [['Origin', r.source]] : []),
  ];
  for (const [k, v] of headers) c.setHeader(k, v);
  return `${c.pgn()}\n`;
}

const cleanName = (name) => name.replace(/[\u0000-\u001f\u007f]/g, '').trim();

/** Set the display name of the token's side (while the game is on). */
function rename(g, body) {
  const side = authSide(g, body.token);
  touch(g, side);
  needOngoing(g);
  if (typeof body.name !== 'string' || body.name.length > NAME_MAX) throw err(400, 'invalid_name', `"name" must be a string of up to ${NAME_MAX} chars`);
  g.row[`${SIDE[side]}_name`] = cleanName(body.name);
  q.name[side].run(g.row[`${SIDE[side]}_name`], g.row.id);
  wake(g);
  return state(g);
}

/** Change game rules mid-game (analysis on/off). Only in games an MCP agent created, never human vs human. */
function rules(g, body) {
  actor(g, body);
  if (g.row.agent !== 1) throw err(409, 'rules_locked', 'Rules can only be changed in games created by an MCP agent');
  if (typeof body.analysis !== 'boolean') throw err(400, 'invalid_analysis', '"analysis" must be true or false');
  g.row.analysis = body.analysis ? 1 : 0;
  if (g.row.analysis) g.row.rated = 0; // Stockfish help makes the game casual for good
  q.setAnalysis.run(g.row.analysis, g.row.rated, g.row.id);
  wake(g);
  return state(g);
}

function resign(g, body) {
  const side = authSide(g, body.token);
  touch(g, side);
  needOngoing(g);
  finish(g, 'resigned', side === 'w' ? '0-1' : '1-0', `${SIDE[side]}_resigned`);
  persist(g);
  wake(g);
  return state(g);
}

/** Long-poll. A waiter also wakes when either side connects or disconnects (same ply, new `players`). */
function wait(g, url, res, side) {
  const raw = url.searchParams.get('since');
  const since = raw === null ? state(g).ply : Number(raw);
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  return waitFor(g, since, side, ac.signal, cfg.wait_ms);
}
// Resolves with the state once ply > since, the game ends, presence changes or `ms` pass; null if aborted.
function waitFor(g, since, side, signal, ms) {
  if (!Number.isInteger(since) || since < 0) throw err(400, 'invalid_since', '"since" must be a non-negative integer ply count');
  const s = state(g);
  if (s.ply !== since || s.status !== 'ongoing') return s; // != so a takeback below `since` returns at once
  const epoch = side && g.epoch[side];
  if (side) {
    g.open[side]++;
    if (!checkJoined(g) && presenceSig(g) !== g.presence) wake(g); // tell the others before we start waiting ourselves
  }
  return new Promise((resolve) => {
    let closed = false;
    const done = (st) => {
      if (closed) return;
      closed = true;
      clearTimeout(t);
      g.waiters.delete(done);
      if (side && g.epoch[side] === epoch) {
        g.open[side]--;
        g.seen[side] = Date.now();
      }
      resolve(st);
    };
    const t = setTimeout(() => done(state(g)), ms);
    g.waiters.add(done);
    if (signal.aborted) done(null);
    else signal.addEventListener('abort', () => done(null), { once: true });
  });
}

// ---------- fair play (anti-cheat) ----------
// Finished games get one row per human side in "anticheat"; a worker scans them one by one through the scanners pool.
// Scores only flag games for an admin to review (admin page → Fair play, or the admin MCP tools); nothing happens on its own.
const AC_REVIEW = ['cleared', 'confirmed'];
const qac = {
  queue: db.prepare(`INSERT INTO anticheat (game_id, side, user, name, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)
    ON CONFLICT(game_id, side) DO UPDATE SET user = excluded.user, name = excluded.name, status = 'pending', error = NULL, updated_at = excluded.updated_at`),
  next: db.prepare(`SELECT * FROM anticheat WHERE status = 'pending' ORDER BY updated_at LIMIT 40`),
  pending: db.prepare(`SELECT COUNT(*) AS n FROM anticheat WHERE status = 'pending'`),
  done: db.prepare(`UPDATE anticheat SET status = ?, error = ?, moves_scored = ?, top1 = ?, top3 = ?, acpl = ?, t_n = ?, t_mean_ms = ?, t_cv = ?, blurs = ?, away_ms = ?,
    away_share = ?, score = ?, flagged = ?, detail = ?, updated_at = ? WHERE game_id = ? AND side = ? AND status = 'pending'`),
  get: db.prepare('SELECT * FROM anticheat WHERE game_id = ? ORDER BY side DESC'),
  one: db.prepare('SELECT * FROM anticheat WHERE game_id = ? AND side = ?'),
  review: db.prepare('UPDATE anticheat SET review = ?, reviewer = ?, note = ?, updated_at = ? WHERE game_id = ? AND side = ?'),
  lookup: db.prepare('INSERT INTO engine_lookups (game_id, ply, side, user, ip, best, ts, pos) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  lookups: db.prepare('SELECT ply, side, user, ip, best, ts, pos FROM engine_lookups WHERE game_id = ? ORDER BY id'),
  lookupCount: db.prepare('SELECT COUNT(*) AS n FROM engine_lookups WHERE game_id = ? AND side = ?'),
  player: db.prepare(`SELECT COUNT(*) AS games, SUM(status = 'done') AS scored, AVG(CASE WHEN status = 'done' THEN score END) AS avg_score,
    MAX(score) AS max_score, SUM(flagged) AS flagged, SUM(review = 'confirmed') AS confirmed, SUM(review = 'cleared') AS cleared,
    AVG(top1) AS top1, AVG(acpl) AS acpl, SUM(blurs) AS blurs, SUM(away_ms) AS away_ms FROM anticheat WHERE user = ?`),
  stats: db.prepare(`SELECT COUNT(*) AS total, SUM(status = 'pending') AS pending, SUM(status = 'done') AS done, SUM(status = 'skipped') AS skipped,
    SUM(status = 'error') AS error, SUM(flagged = 1) AS flagged, SUM(flagged = 1 AND review IS NULL) AS open FROM anticheat`),
};

/** Sides of a game worth scanning: played by a person (not Stockfish, a bot account or an MCP agent's unbound side). */
function humanSides(r) {
  return ['w', 'b'].filter((c) => r.engine_side !== c && r.client_engine_side !== c && r[`${SIDE[c]}_bot`] !== 1 && (r.agent !== 1 || r[`${SIDE[c]}_user`]));
}

/** After a game ends (finish()): queue its human sides. Aborted, voided and engine-assisted games are left out. */
function queueScan(r, force = false) {
  if (!force && (!cfg.anticheat_enabled || r.status === 'aborted' || r.voided === 1 || r.analysis === 1 || r.eval_bar === 1)) return 0;
  const sides = humanSides(r);
  const now = Date.now();
  for (const c of sides) qac.queue.run(r.id, c, r[`${SIDE[c]}_user`] || null, r[`${SIDE[c]}_name`] || '', now, now);
  if (sides.length) setImmediate(scanPump);
  return sides.length;
}

const busy = new Set(); // "game_id:side" being scanned now
let scanning = 0;
/** Start scans while there are pending rows and scanner processes free (anticheat_max_procs at a time). */
function scanPump() {
  if (!cfg.anticheat_enabled) return;
  while (scanning < cfg.anticheat_max_procs) {
    const row = qac.next.all().find((a) => !busy.has(`${a.game_id}:${a.side}`));
    if (!row) return;
    const key = `${row.game_id}:${row.side}`;
    busy.add(key);
    scanning++;
    scanSide(row)
      .catch((e) => {
        console.error(`fair-play scan of ${row.game_id} ${SIDE[row.side]} failed:`, e.message);
        qac.done.run('error', String(e.message).slice(0, 200), null, null, null, null, null, null, null, null, null, null, null, 0, null, Date.now(), row.game_id, row.side);
      })
      .finally(() => {
        busy.delete(key);
        scanning--;
        scanPump();
      });
  }
}

/** Moves of a game and the own plies (0-based index into moves) of one side from the end of the opening on. */
function ownPlies(r, side) {
  const moves = r.moves ? r.moves.split(' ') : [];
  const startPly = r.start_ply || 0;
  const from = startPly + cfg.anticheat_skip_opening;
  // Who moves at ply i depends on the start position's side to move.
  const first = (r.start_fen || DEFAULT_POSITION).split(' ')[1] === 'b' ? 'b' : 'w';
  const mine = (i) => ((i % 2 === 0) === (first === side));
  return { moves, startPly, from, own: moves.map((_, i) => i).filter((i) => i >= from && mine(i)) };
}

const round = (x, n = 3) => (x == null ? null : Math.round(x * 10 ** n) / 10 ** n);

/** Think time, tab leaving and score of one side, given its own plies and engine numbers (scanMoves). */
function sideNumbers(r, side, { startPly, own }, eng) {
  // move_times[k] = time of ply startPly + k; the first move of each side (waiting for the opponent to join) is not counted.
  const mt = r.move_times ? r.move_times.split(' ').map(Number) : [];
  const times = own.filter((i) => i - startPly >= 2 && i - startPly < mt.length).map((i) => mt[i - startPly]);
  const t = timeStats(times);
  const useTimes = cfg.anticheat_move_times && t.n >= cfg.anticheat_min_moves;
  let focus = {};
  try {
    focus = JSON.parse(r.focus || '{}')[side] || {};
  } catch { /* old or broken value: no focus data */ }
  const blurs = focus.blurs ?? null;
  const away = focus.away_ms ?? null;
  const ownMs = own.filter((i) => i - startPly < mt.length).reduce((s, i) => s + mt[i - startPly], 0);
  const awayShare = cfg.anticheat_focus && away != null && ownMs > 0 ? Math.min(1, away / ownMs) : null;
  const score = scoreSide({ top1: eng.top1, acpl: eng.acpl, cv: useTimes ? t.cv : null, awayShare });
  return { t, blurs, away, awayShare, score };
}

/** Scan one side of a finished game and store its numbers. */
async function scanSide(a) {
  const r = q.get.get(a.game_id);
  const end = (status, error = null) => qac.done.run(status, error, null, null, null, null, null, null, null, null, null, null, null, 0, null, Date.now(), a.game_id, a.side);
  if (!r) return end('error', 'game deleted');
  const plies = ownPlies(r, a.side);
  const { moves, from, own } = plies;
  if (own.length < cfg.anticheat_min_moves) return end('skipped', `${own.length} own moves after the opening (needs ${cfg.anticheat_min_moves})`);
  const eng = cfg.anticheat_engine
    ? await scanMoves(scanners, { startFen: r.start_fen || DEFAULT_POSITION, moves, side: a.side, from, depth: cfg.anticheat_depth, ms: SCAN_MS })
    : { scored: 0, top1: null, top3: null, acpl: null, detail: [] };
  if (cfg.anticheat_engine && eng.scored < cfg.anticheat_min_moves) return end('skipped', `${eng.scored} moves in balanced positions (needs ${cfg.anticheat_min_moves})`);
  const { t, blurs, away, awayShare, score } = sideNumbers(r, a.side, plies, eng);
  qac.done.run('done', null, eng.scored, round(eng.top1), round(eng.top3), round(eng.acpl, 1), t.n, round(t.mean, 0), round(t.cv), blurs, away, round(awayShare),
    score, score >= cfg.anticheat_flag_score ? 1 : 0, JSON.stringify(eng.detail), Date.now(), a.game_id, a.side);
  if (score >= cfg.anticheat_flag_score) console.log(`fair play: flagged ${a.game_id} ${SIDE[a.side]} (${a.user || a.name || 'guest'}), score ${score}`);
}

// Live scans: an admin can engine-scan an ongoing game so far. Results stay in memory (never in "anticheat"), so they
// flag no one, count in no totals and don't touch the scan that runs when the game ends. Each scan only adds the plies
// played since the last one; moves changed by a takeback are scanned again.
const liveScans = new Map(); // game_id -> { status, error, moves (scanned), by, started_at, updated_at, sides: { w|b: { detail, view } } }

const commonPrefix = (a, b) => {
  let k = 0;
  while (k < a.length && k < b.length && a[k] === b[k]) k++;
  return k;
};

/** Engine totals from detail rows [ply, rank, loss]. */
function engTotals(detail) {
  const n = detail.length;
  const sum = (f) => detail.reduce((s, d) => s + f(d), 0);
  return { scored: n, top1: n ? sum((d) => d[1] === 1) / n : null, top3: n ? sum((d) => d[1] > 0) / n : null, acpl: n ? sum((d) => d[2]) / n : null, detail };
}

/** Start (or return the running) live scan of an ongoing game. admin: label for the audit log; user: the asking account (fair_view gate). */
function acLiveScan(admin, user, id) {
  const row = (ID_RE.test(id || '') && (live.get(id)?.row ?? q.get.get(id))) || null;
  if (!row) throw err(404, 'not_found', `No game with id "${id}"`);
  if (row.status !== 'ongoing' || !live.has(id)) throw err(409, 'not_ongoing', 'The game is over: use the normal fair-play scan (anticheat_scan)');
  fairGate(row, user);
  const sides = humanSides(row);
  if (!sides.length) throw err(409, 'no_human_side', 'No side of this game is played by a person');
  if (!cfg.anticheat_engine) throw err(409, 'engine_off', 'The engine comparison is off in the fair-play settings (anticheat_engine)');
  if (cfg.anticheat_max_procs < 1) throw err(409, 'no_scanners', 'No scanner processes: set anticheat_max_procs to 1 or more');
  const prev = liveScans.get(id);
  if (prev?.status === 'running') return acGame(id, user);
  const s = { status: 'running', error: null, moves: prev?.moves ?? [], by: admin, started_at: Date.now(), updated_at: Date.now(), sides: prev?.sides ?? {} };
  liveScans.set(id, s);
  audit(admin, 'fairplay.live_scan', id);
  runLiveScan(id, row, sides, s).catch((e) => {
    console.error(`live fair-play scan of ${id} failed:`, e.message);
    Object.assign(s, { status: 'error', error: String(e.message).slice(0, 200), updated_at: Date.now() });
  });
  return acGame(id, user);
}

async function runLiveScan(id, row, sides, s) {
  const r = { ...row }; // this position: later moves wait for the next scan
  const keep = commonPrefix(s.moves, r.moves ? r.moves.split(' ') : []); // plies 1..keep are still valid
  for (const c of sides) {
    const plies = ownPlies(r, c);
    const old = (s.sides[c]?.detail ?? []).filter((d) => d[0] <= keep);
    const add = await scanMoves(scanners, {
      startFen: r.start_fen || DEFAULT_POSITION, moves: plies.moves, side: c, from: Math.max(plies.from, keep), depth: cfg.anticheat_depth, ms: SCAN_MS,
    });
    const eng = engTotals([...old, ...add.detail]);
    const { t, blurs, away, awayShare, score } = sideNumbers(r, c, plies, eng);
    const enough = eng.scored >= cfg.anticheat_min_moves;
    s.sides[c] = {
      detail: eng.detail,
      view: {
        side: SIDE[c], user: r[`${SIDE[c]}_user`] || null, name: r[`${SIDE[c]}_name`] || null, live: true,
        status: enough ? 'done' : 'skipped', error: enough ? null : `${eng.scored} moves in balanced positions so far (needs ${cfg.anticheat_min_moves} to score)`,
        score: enough ? score : null, flagged: false,
        engine: { moves_scored: eng.scored, top1: round(eng.top1), top3: round(eng.top3), acpl: round(eng.acpl, 1) },
        times: t.n ? { moves: t.n, mean_ms: round(t.mean, 0), cv: round(t.cv) } : null,
        focus: blurs == null && away == null ? null : { blurs, away_ms: away, away_share: round(awayShare) },
        moves: eng.detail.map(([ply, rank, loss]) => ({ ply, rank, loss })),
      },
    };
  }
  for (const c of Object.keys(s.sides)) if (!sides.includes(c)) delete s.sides[c];
  Object.assign(s, { status: 'done', moves: r.moves ? r.moves.split(' ') : [], updated_at: Date.now() });
}

/** The live scan of an ongoing game for acGame, or null. */
function liveScanView(id, row) {
  const s = liveScans.get(id);
  if (!s || row.status !== 'ongoing') return null;
  const now = row.moves ? row.moves.split(' ') : [];
  return {
    status: s.status, error: s.error, ply: s.moves.length, behind: now.length - commonPrefix(s.moves, now), by: s.by, started_at: s.started_at, updated_at: s.updated_at,
    sides: ['w', 'b'].filter((c) => s.sides[c]).map((c) => s.sides[c].view),
  };
}

/** POST /api/games/<id>/focus {token, blurs, away_ms}: the browser reports time spent away from the tab while it was on move. */
function reportFocus(g, body) {
  const side = authSide(g, body.token);
  if (!cfg.anticheat_enabled || !cfg.anticheat_focus) return state(g);
  const r = g.row;
  // Reports may come right after the game ended (pagehide); not much later.
  if (r.status !== 'ongoing' && Date.now() - (r.last_move_at ?? r.created_at) > 120_000) return state(g);
  const blurs = Number.isInteger(body.blurs) ? Math.min(50, Math.max(0, body.blurs)) : 0;
  const away = Number.isInteger(body.away_ms) ? Math.min(3_600_000, Math.max(0, body.away_ms)) : 0;
  if (!blurs && !away) return state(g);
  let f;
  try {
    f = JSON.parse(r.focus || '{}');
  } catch {
    f = {};
  }
  const cur = f[side] || { blurs: 0, away_ms: 0 };
  f[side] = { blurs: cur.blurs + blurs, away_ms: cur.away_ms + away };
  r.focus = JSON.stringify(f);
  q.focus.run(r.focus, r.id);
  return state(g);
}

/**
 * Position key for matching: placement and side to move only, so a FEN with other castling rights, en passant square or
 * move counters (which barely change the engine's answer) still matches.
 */
const posKey = (fen) => fen.split(' ').slice(0, 2).join(' ');
const START_KEY = posKey(DEFAULT_POSITION);

/**
 * Ongoing games whose current position is this FEN: [{ g, ply, side, pos }]. Called when analyze_position starts.
 * The standard start position is left out: it would match every game nobody has moved in yet.
 */
function liveMatches(fen) {
  const pos = posKey(fen);
  const out = [];
  if (pos === START_KEY) return out;
  for (const g of live.values()) {
    if (g.row.status === 'ongoing' && posKey(g.chess.fen()) === pos) out.push({ g, ply: g.chess.history().length, side: g.chess.turn(), pos });
  }
  return out;
}

/** Record engine lookups of live positions (best: the engine's first move, or null). Never throws: the analysis goes on. */
function recordLookups(matches, user, ip, best) {
  const now = Date.now();
  for (const m of matches) {
    try {
      qac.lookup.run(m.g.row.id, m.ply, m.side, user || null, ip || null, best || null, now, m.pos);
      console.log(`fair play: engine lookup of ${m.g.row.id} ply ${m.ply} (${SIDE[m.side]} to move) by ${user || ip || 'unknown'}`);
    } catch (e) {
      console.error(`fair play: engine lookup of ${m.g.row.id} not recorded:`, e.message);
    }
  }
}

/**
 * Engine lookups of a game's live positions. own: the caller's account plays the side to move;
 * played: the move that side then made (null while it hasn't), followed: it was the engine's first choice.
 * taken_back: the game no longer goes through that position (a takeback changed the moves before it), so there is no "played".
 */
function lookupsView(row) {
  const rows = qac.lookups.all(row.id);
  if (!rows.length) return [];
  const moves = row.moves ? row.moves.split(' ') : [];
  // Position key after each ply, as far as the lookups need it.
  const keys = [];
  const chess = new Chess(row.start_fen || DEFAULT_POSITION);
  const last = Math.min(moves.length, Math.max(...rows.map((l) => l.ply)));
  for (let i = 0; i <= last; i++) {
    keys.push(posKey(chess.fen()));
    if (i < last) chess.move(fromUci(moves[i]));
  }
  return rows.map((l) => {
    const gone = l.pos != null && keys[l.ply] !== l.pos;
    const played = gone ? null : moves[l.ply] ?? null;
    return {
      ply: l.ply, side: SIDE[l.side], user: l.user, ip: l.ip, own: same(l.user, row[`${SIDE[l.side]}_user`]), best: l.best, played,
      followed: played != null && l.best != null ? played === l.best : null, taken_back: gone, at: l.ts,
    };
  });
}

/** One anticheat row for admins (REST and MCP). detail: include the per-move list. */
function acView(a, detail = false) {
  const g = q.get.get(a.game_id);
  return {
    game_id: a.game_id, side: SIDE[a.side], user: a.user || null, name: a.name || null,
    opponent: g ? (g[`${SIDE[a.side === 'w' ? 'b' : 'w']}_user`] || g[`${SIDE[a.side === 'w' ? 'b' : 'w']}_name`] || null) : null,
    result: g?.result ?? null, game_status: g?.status ?? null, rated: g ? g.rated === 1 && g.voided === 0 : null, voided: g ? g.voided === 1 : null,
    status: a.status, error: a.error, score: a.score, flagged: a.flagged === 1,
    engine: a.moves_scored == null ? null : { moves_scored: a.moves_scored, top1: a.top1, top3: a.top3, acpl: a.acpl },
    times: a.t_n ? { moves: a.t_n, mean_ms: a.t_mean_ms, cv: a.t_cv } : null,
    focus: a.blurs == null && a.away_ms == null ? null : { blurs: a.blurs, away_ms: a.away_ms, away_share: a.away_share },
    review: a.review, reviewer: a.reviewer, note: a.note,
    lookups: qac.lookupCount.get(a.game_id, a.side).n, // engine lookups of this side's positions while the game ran
    created_at: a.created_at, updated_at: a.updated_at,
    ...(detail && a.detail ? { moves: JSON.parse(a.detail).map(([ply, rank, loss]) => ({ ply, rank, loss })) } : {}),
  };
}

/** Reports, newest first. flagged: only flagged; review: 'open' (flagged, not reviewed) | 'cleared' | 'confirmed'; user; status; min_score / max_score (0-100). */
function acList({ flagged = false, review = null, user = null, status = null, min_score = null, max_score = null, before = 0, limit = 50 } = {}) {
  const where = ['1'];
  const args = { limit: Math.min(500, Math.max(1, limit | 0 || 50)) };
  if (before | 0) args.before = before | 0;
  if (flagged) where.push('flagged = 1');
  if (review === 'open') where.push('flagged = 1 AND review IS NULL');
  else if (review) {
    if (!AC_REVIEW.includes(review)) throw err(400, 'invalid_review', '"review" must be open, cleared or confirmed');
    where.push('review = :review');
    args.review = review;
  }
  if (user) {
    where.push('user = :user');
    args.user = String(user);
  }
  if (status) {
    if (!['pending', 'done', 'skipped', 'error'].includes(status)) throw err(400, 'invalid_status', '"status" must be pending, done, skipped or error');
    where.push('status = :status');
    args.status = status;
  }
  for (const [key, op] of [['min_score', '>='], ['max_score', '<=']]) {
    const v = { min_score, max_score }[key];
    if (v == null || v === '') continue;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 100) throw err(400, 'invalid_score', `"${key}" must be a whole number from 0 to 100`);
    where.push(`score ${op} :${key}`);
    args[key] = n;
  }
  if (args.before) where.push('updated_at < :before'); // node:sqlite refuses named parameters the statement doesn't use
  const rows = db.prepare(`SELECT * FROM anticheat WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT :limit`).all(args);
  return { stats: acStats(), reports: rows.map((a) => acView(a)) };
}

function acStats() {
  const s = qac.stats.get();
  return { ...Object.fromEntries(Object.entries(s).map(([k, v]) => [k, v ?? 0])), scanning, enabled: cfg.anticheat_enabled, flag_score: cfg.anticheat_flag_score };
}

/** Both sides of one game, with per-move detail. */
/**
 * Fair-play data of one game: the scan reports of its sides, plus what the server records while it runs (live):
 * think time per played ply and how often / how long each side left the tab.
 * admin: the asking account. An admin who plays in an ongoing game sees nothing unless the game's fair_view rule is on.
 */
function fairGate(row, admin) {
  if (admin && row.status === 'ongoing' && row.fair_view !== 1 && [row.white_user, row.black_user].some((u) => same(u, admin))) {
    throw err(403, 'fair_view_off', 'You play in this game and its rules don’t let players who are admins see fair-play data before it ends');
  }
}

function acGame(id, admin = null) {
  const row = (ID_RE.test(id || '') && (live.get(id)?.row ?? q.get.get(id))) || null;
  if (!row) throw err(404, 'not_found', `No game with id "${id}"`);
  fairGate(row, admin);
  let focus = {};
  try {
    focus = JSON.parse(row.focus || '{}');
  } catch { /* old or broken value */ }
  const away = (c) => (focus[c] ? { blurs: focus[c].blurs ?? 0, away_ms: focus[c].away_ms ?? 0 } : { blurs: 0, away_ms: 0 });
  return {
    game_id: id,
    status: row.status,
    sides: qac.get.all(id).map((a) => acView(a, true)),
    // times[k] = ms ply start_ply + k + 1 took (a side's first move includes waiting for the opponent to join).
    live: {
      start_ply: row.start_ply || 0, times: row.move_times ? row.move_times.split(' ').map(Number) : [], focus: { white: away('w'), black: away('b') },
      scan: liveScanView(id, row),
    },
    // MCP analyze_position calls on this game's position while it was being played (any source: game id, FEN, PGN).
    lookups: lookupsView(row),
  };
}

/** Totals for one account over its scanned games, plus its latest reports. */
function acPlayer(user) {
  if (!USER_RE.test(user || '')) throw err(400, 'invalid_user', '"user" must be a username');
  const p = qac.player.get(user);
  const round = (x, n = 3) => (x == null ? null : Math.round(x * 10 ** n) / 10 ** n);
  return {
    user, games: p.games, scored: p.scored ?? 0, avg_score: round(p.avg_score, 1), max_score: p.max_score, flagged: p.flagged ?? 0,
    confirmed: p.confirmed ?? 0, cleared: p.cleared ?? 0, avg_top1: round(p.top1), avg_acpl: round(p.acpl, 1), blurs: p.blurs ?? 0, away_ms: p.away_ms ?? 0,
    recent: acList({ user, limit: 20 }).reports,
  };
}

/** Admin verdict on one side: 'cleared', 'confirmed' or null (open again). */
function acReview(admin, id, sideName, review, note) {
  const side = SIDE_CODE[sideName];
  if (!side) throw err(400, 'invalid_side', '"side" must be "white" or "black"');
  if (review !== null && !AC_REVIEW.includes(review)) throw err(400, 'invalid_review', '"review" must be cleared, confirmed or null');
  if (note != null && (typeof note !== 'string' || note.length > 500)) throw err(400, 'invalid_note', '"note" must be text up to 500 chars');
  if (!qac.one.get(id, side)) throw err(404, 'not_found', `No fair-play report for ${sideName} in game ${id}`);
  qac.review.run(review, review ? admin : null, note ?? null, Date.now(), id, side);
  audit(admin, `fairplay.${review ?? 'reopen'}`, id, `${sideName}${note ? `: ${note}` : ''}`);
  return acView(qac.one.get(id, side), true);
}

/** Scan a game again (or for the first time), whatever the settings say about queueing. */
function acRescan(admin, id) {
  const r = ID_RE.test(id || '') ? q.get.get(id) : null;
  if (!r) throw err(404, 'not_found', `No game with id "${id}"`);
  if (r.status === 'ongoing') throw err(409, 'ongoing', 'The game is still on: it is scanned when it ends (a live scan of it so far: anticheat_live_scan)');
  if (!queueScan(r, true)) throw err(409, 'no_human_side', 'No side of this game is played by a person');
  audit(admin, 'fairplay.scan', id);
  return acGame(id);
}

/** Fair-play settings (anticheat_*), for the admin MCP tool. */
const acSettings = () => SETTINGS.filter((d) => d.key.startsWith('anticheat_')).map((d) => ({ key: d.key, env: d.env, kind: d.kind, label: d.label, min: d.min ?? null, max: d.max ?? null, value: cfg[d.key], overridden: overrides.has(d.key) }));

// ---------- MCP over Streamable HTTP (POST /mcp), same tools as bot/mcp.mjs, game logic in-process ----------
const MCP_WAIT_MAX_MS = 25_000; // stay under common proxy read timeouts
const MCP_MAX_BODY = 80_000; // create_game may carry a PGN
// Web app (PHP) the library tools read from with a user's API key; in Docker the "chess" service.
const LIBRARY_API_URL = process.env.LIBRARY_API_URL || 'http://chess';
// Optional default library key for /mcp (cfg.mcp_library_key; /mcp is already owner-only behind the token), so agents needn't be given one.
const digest = (s) => createHash('sha256').update(s).digest();
const withYou = (s, side) => (side ? { ...s, you: SIDE[side] } : s);
const rpcError = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });

/** Remember that a game was used through /mcp, for list_games. */
function markMcp(g) {
  if (g.row.mcp) return;
  g.row.mcp = 1;
  q.markMcp.run(g.row.id);
}

function mcpBackend(req, signal) {
  // Caller's web-app account: the "X-Api-Key" header, else the server's default key (MCP_LIBRARY_KEY). Looked up once, when needed.
  let account;
  const me = () => {
    const key = req.headers['x-api-key'] ? String(req.headers['x-api-key']).trim() : cfg.mcp_library_key;
    account ??= key ? keyUser(key) : Promise.resolve(null);
    return account;
  };
  const sentKey = req.headers['x-api-key'] ? String(req.headers['x-api-key']).trim() : null;
  // The agent's own account when it sent a bot account's key (X-Api-Key, never the server default): it plays as that bot.
  // A person's key (for recover_token or the library) ties no side here, and is no error either.
  let botAccount;
  const bot = () => {
    if (!req.headers['x-api-key']) return Promise.resolve(null);
    botAccount ??= keyUser(String(req.headers['x-api-key']).trim()).then((u) => (isBot(u) ? u : null));
    return botAccount;
  };
  const join = async (id, token) => {
    const g = needGame(id);
    const side = token ? authSide(g, token) : null;
    if (side) {
      touch(g, side);
      markMcp(g);
      if (g.row.status === 'ongoing' && !g.row[`${SIDE[side]}_user`]) bind(g, side, await bindable(g, bot()));
    }
    return [g, side];
  };
  // Token-authenticated action: fn(g, body) returns the state; adds "you".
  const act = (fn) => async (id, token, extra = {}) => {
    const [g, side] = await join(id, token);
    return withYou(fn(g, { ...extra, token }), side);
  };
  return {
    create: async (opts) => {
      // A stale server default key must not break game creation (the game is then just not recoverable); a key the client sent must be right.
      const who = await me().catch((e) => {
        if (req.headers['x-api-key']) throw e;
        return null;
      });
      // agent_sides: the sides the agent plays (mcp-core); tied to its bot account when it sent one's key.
      const { agent_sides: sides = [], ...rest } = opts;
      const s = create({ ...rest, agent: true }, req, await bot(), who, sides);
      markMcp(load(s.game_id));
      return s;
    },
    recover: async (id, side) => {
      const g = needGame(id);
      const s = reissue(g, await me(), side);
      markMcp(g);
      return s;
    },
    links: async (id) => sideTokens(needGame(id), await me()),
    get: async (id, token) => {
      const [g, side] = await join(id, token);
      return withYou(state(g), side);
    },
    wait: async (id, since, token) => {
      const [g, side] = await join(id, token);
      const s = await waitFor(g, since, side, signal, Math.min(cfg.wait_ms, MCP_WAIT_MAX_MS));
      if (!s) throw err(499, 'aborted', 'Request closed');
      return withYou(s, side);
    },
    move: (id, token, uci) => act(move)(id, token, { move: uci }),
    resign: (id, token) => act(resign)(id, token),
    abort: (id, token) => act(abort)(id, token),
    draw: (id, token, action) => act(draw)(id, token, { action }),
    takeback: (id, token, action) => act(takeback)(id, token, { action }),
    rules: (id, token, analysis) => act(rules)(id, token, { analysis }),
    casual: (id, token, action) => act(casual)(id, token, { action }),
    pgn: async (id, token) => {
      const [g] = await join(id, token);
      return pgn(g, siteLink(req, g.row.id));
    },
    lookup: (token) => findByToken(token),
    list: async ({ status = 'ongoing', player = '', limit = 50 } = {}) => {
      const user = await me().catch(() => null);
      return q.history.all({ status, player, limit }).map(({ id }) => load(id)).filter(Boolean)
        .map((g) => (recoverableSides(g, user).length ? { ...state(g), recoverable: true } : state(g)));
    },
    library: (key, query) => libraryFetch(LIBRARY_API_URL, key, query),
    libraryKey: cfg.mcp_library_key || undefined,
    ...(cfg.analysis_max_procs > 0 && {
      analyse: async (fen, opts) => {
        const clean = cleanFen(fen);
        const hits = liveMatches(clean); // matched now: the position may change while the engine thinks
        if (!hits.length) return analysers.analyse(clean, opts);
        // Only a key the caller sent names it (the server's default key would name the owner for everyone).
        const who = req.headers['x-api-key'] ? await me().catch(() => null) : null;
        let r;
        try {
          r = await analysers.analyse(clean, opts);
        } finally {
          recordLookups(hits, who, clientIp(req), r?.lines?.[0]?.pv?.[0]);
        }
        return r;
      },
      analysisLimits: { depth: cfg.analysis_max_depth, ms: cfg.analysis_max_ms },
    }),
    // Fair play: no engine analysis of an ongoing game a person plays in (unless its rules allow analysis).
    liveBlocked: (s) => cfg.anticheat_enabled && cfg.anticheat_block_live_analysis && !s.analysis
      && Object.values(s.players).some((p) => !p.engine && !p.browser_engine && !p.bot),
    isAdmin: async () => isAdmin(await me().catch(() => null)),
    // User admin needs an admin's key in the caller's own X-Api-Key header (never the server default key).
    isUserAdmin: async () => !!sentKey && isAdmin(await keyUser(sentKey).catch(() => null)),
    pause: async (id, paused) => {
      const admin = await mcpAdmin();
      const g = needGame(id);
      adminPause(g, paused, admin);
      audit(admin, paused ? 'game.pause' : 'game.resume', id, `${g.row.white_user || g.row.white_name || '?'} vs ${g.row.black_user || g.row.black_name || '?'}`);
      return state(g);
    },
    users: {
      list: async ({ query = '', admin, banned, bot, limit = 50 } = {}) => {
        const { users } = await web('users');
        const q = String(query).toLowerCase();
        const hits = users.filter((u) => (!q || u.username.toLowerCase().includes(q) || (u.name || '').toLowerCase().includes(q))
          && (admin === undefined || !!u.admin === admin) && (banned === undefined || (u.banned_at != null) === banned) && (bot === undefined || u.bot === bot));
        return { total: users.length, matched: hits.length, users: hits.slice(0, limit) };
      },
      get: async (ref) => web('user', undefined, ref),
      create: async ({ username, password, admin = false }) => {
        const { id } = await web('create', { username, password, admin });
        return web('user', undefined, id);
      },
      // Changes in a fixed order, one web-app call each; stops at the first error and says which were applied.
      update: async (ref, changes) => {
        const u = await web('user', undefined, ref);
        const steps = [
          ['name', 'name', () => ({ name: changes.name })],
          ['bot', 'bot', () => ({ bot: changes.bot })],
          ['admin', 'admin', () => ({ admin: changes.admin })],
          ['password', 'password', () => ({ password: changes.password })],
          ['banned', 'ban', () => ({ banned: changes.banned, ...(changes.ban_reason != null && { reason: changes.ban_reason }) })],
          ['logout', 'logout', () => ({})],
        ].filter(([k]) => (k === 'logout' ? changes.logout === true : changes[k] !== undefined));
        if (!steps.length) throw err(400, 'nothing_to_change', 'Nothing to change: give at least one of name, bot, admin, password, banned, logout');
        const applied = [];
        for (const [k, action, body] of steps) {
          try {
            await web(action, { id: u.id, ...body() });
          } catch (e) {
            e.message = `${e.message} (while changing "${k}"; ${applied.length ? `already applied: ${applied.join(', ')}` : 'nothing was changed'})`;
            throw e;
          }
          applied.push(k);
        }
        return { applied, user: await web('user', undefined, u.id) };
      },
      keys: async (ref, action, { label, key_id: keyId } = {}) => {
        const u = await web('user', undefined, ref);
        const body = action === 'create' ? { id: u.id, ...(label != null && { label }) } : { id: u.id, key_id: keyId };
        return { username: u.username, ...(await web(`key_${action}`, body)) };
      },
    },
    anticheat: {
      list: async (opts) => (await mcpAdmin(), acList(opts)),
      game: async (id) => (await mcpAdmin(), acGame(id, await me())),
      player: async (user) => (await mcpAdmin(), acPlayer(user)),
      review: async (id, side, review, note) => acReview(await mcpAdmin(), id, side, review, note),
      scan: async (id) => acRescan(await mcpAdmin(), id),
      liveScan: async (id) => acLiveScan(await mcpAdmin(), await me(), id),
      settings: async (set) => {
        const admin = await mcpAdmin();
        for (const [key, value] of Object.entries(set ?? {})) {
          if (!key.startsWith('anticheat_') || !SETTING[key]) throw err(400, 'unknown_setting', `Only fair-play settings (anticheat_*) can be changed here, not "${key}"`);
          setSetting(key, value);
          audit(admin, 'setting', SETTING[key].env, value === null ? 'env' : String(cfg[key]));
          console.log(`setting ${SETTING[key].env} ${value === null ? 'reset to env' : 'changed'} by ${admin}`);
        }
        return acSettings();
      },
    },
  };
  /**
   * Web app admin call with the caller's own key; ref (id or username) adds "?id=" / "?u=" to a GET.
   * The web app re-checks the key and admin rights on every call.
   */
  async function web(action, body, ref) {
    if (!sentKey || !isAdmin(await keyUser(sentKey).catch(() => null))) {
      throw err(403, 'not_admin', 'User admin tools need an admin\'s API key in your own X-Api-Key header (the server\'s default key does not count)');
    }
    let query;
    if (ref !== undefined) {
      const s = String(ref).trim();
      if (/^\d+$/.test(s)) query = { id: s };
      else if (USER_RE.test(s)) query = { u: s };
      else throw err(400, 'invalid_user', '"user" must be an account id or a username');
    }
    return webAdminCall(sentKey, action, body, query);
  }
  /** The caller's account when it is an admin (label for the audit log), else 403. */
  async function mcpAdmin() {
    const user = await me().catch(() => null);
    if (!isAdmin(user)) throw err(403, 'not_admin', 'Admin tools need a web-app admin account');
    return `${user} (MCP)`;
  }
}

/** Game id the token belongs to, or throws. */
function findByToken(token) {
  if (typeof token !== 'string' || !token) throw err(400, 'missing_token', 'A token is required');
  const h = hash(token);
  const row = q.byHash.get(h, h);
  if (!row) throw err(404, 'not_found', 'No game for this token');
  return row.id;
}

/** Watch link for PGN "Site" (no scheme: proxies don't reliably forward it), from the forwarded host when present. */
function siteLink(req, id) {
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return host ? `${host}/?game=${id}` : `?game=${id}`;
}

/**
 * Absolute game link for MCP results, optionally with a play-as token in the fragment.
 * Scheme: X-Forwarded-Proto when sent, else http for local/IP hosts and https for named hosts (usually behind TLS).
 */
function mcpLink(req) {
  const first = (h) => (req.headers[h] || '').split(',')[0].trim();
  const host = first('x-forwarded-host') || first('host');
  const local = /^(localhost|127\.|\[::1\]|\d+\.\d+\.\d+\.\d+)(:|$)/.test(host);
  const proto = first('x-forwarded-proto') || (local ? 'http' : 'https');
  return (id, token) => `${host ? `${proto}://${host}` : ''}/?game=${id}${token ? `#token=${token}` : ''}`;
}

async function handleMcp(req, res) {
  if (!cfg.mcp_token) throw err(404, 'not_found', 'Unknown endpoint');
  // DNS-rebinding guard: browsers always send Origin; MCP clients normally don't.
  const origin = req.headers.origin;
  if (origin !== undefined && !cfg.origins.has(origin)) return send(res, 403, rpcError(null, RPC.invalid, `Origin not allowed: ${origin}`));
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    throw err(405, 'method_not_allowed', 'Use POST for /mcp (no SSE stream is offered)');
  }
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1] || '';
  if (!timingSafeEqual(digest(bearer), digest(cfg.mcp_token))) {
    res.setHeader('WWW-Authenticate', 'Bearer');
    throw err(401, 'unauthorized', 'Missing or invalid MCP bearer token');
  }
  let msg;
  try {
    msg = JSON.parse(await readBody(req, MCP_MAX_BODY));
  } catch (e) {
    if (e instanceof ApiError) throw e;
    return send(res, 400, rpcError(null, RPC.parse, 'Parse error'));
  }
  if (Array.isArray(msg)) return send(res, 400, rpcError(null, RPC.invalid, 'Batching is not supported; send one JSON-RPC message per request'));
  const id = msg?.id ?? null;
  const header = req.headers['mcp-protocol-version'];
  if (header !== undefined && !SUPPORTED.includes(header)) {
    return send(res, 400, rpcError(id, RPC.version, `Unsupported protocol version: ${header}`, { supported: SUPPORTED, requested: header }));
  }
  const bodyVersion = msg?.params?._meta?.[META_VERSION];
  if (bodyVersion !== undefined && bodyVersion !== header) {
    return send(res, 400, rpcError(id, RPC.headerMismatch, 'MCP-Protocol-Version header must match _meta protocolVersion'));
  }
  // Stateless: legacy clients without the header are treated as 2025-03-26, as the spec allows.
  const session = { version: header ?? (bodyVersion === undefined ? '2025-03-26' : undefined) };
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  const reply = await mcpServer(mcpBackend(req, ac.signal), { link: mcpLink(req) }).handle(msg, session);
  if (!reply) {
    res.writeHead(202, { 'Cache-Control': 'no-store' });
    return res.end();
  }
  const code = reply.error?.code;
  return send(res, code === RPC.version || code === RPC.headerMismatch || code === RPC.invalid ? 400 : 200, reply);
}

// ---------- admin (/api/games/admin/*) ----------
// For the web app's admin page: accounts in ADMIN_USERS, identified by their web-app session cookie (never an API key).
const ADMIN_STATUS = {
  all: '1',
  ongoing: "status = 'ongoing'",
  finished: "status NOT IN ('ongoing', 'aborted')",
  aborted: "status = 'aborted'",
  voided: 'voided = 1',
  rated: "rated = 1 AND analysis = 0 AND eval_bar = 0 AND voided = 0 AND status NOT IN ('ongoing', 'aborted')",
};
// Same rule as the "rated" badge on the admin page: a rated game without engine help or a custom start position.
const ADMIN_RATED = 'rated = 1 AND analysis = 0 AND eval_bar = 0 AND start_fen IS NULL AND COALESCE(start_ply, 0) = 0';
const ADMIN_TYPE = { rated: ADMIN_RATED, casual: `NOT (${ADMIN_RATED})` };
const ADMIN_VOIDED = { hide: 'voided = 0', only: 'voided = 1' };
// Outcome of finished games; win / loss are from the side of the `user` filter and need it.
const ADMIN_OUTCOME = {
  white: "result = '1-0'",
  black: "result = '0-1'",
  draw: "result = '1/2-1/2'",
  win: "((white_user = :user AND result = '1-0') OR (black_user = :user AND result = '0-1'))",
  loss: "((white_user = :user AND result = '0-1') OR (black_user = :user AND result = '1-0'))",
};
const ADMIN_ORDER = { created: 'created_at', last: 'COALESCE(last_move_at, created_at)', ply: "length(moves) - length(replace(moves, ' ', ''))" };
const qa = {
  count: db.prepare('SELECT COUNT(*) AS n FROM games'),
  del: db.prepare('DELETE FROM games WHERE id = ?'),
  void: db.prepare('UPDATE games SET voided = ? WHERE id = ?'),
  overview: db.prepare(`SELECT COUNT(*) AS total, SUM(status = 'ongoing') AS ongoing, SUM(status = 'aborted') AS aborted, SUM(voided = 1) AS voided,
    SUM(status NOT IN ('ongoing', 'aborted')) AS finished, SUM(created_at >= :day) AS day, SUM(created_at >= :week) AS week,
    SUM(engine_side IS NOT NULL OR client_engine_side IS NOT NULL) AS stockfish, SUM(mcp = 1) AS mcp FROM games`),
  // Per account: finished (not aborted) games, ongoing games, games created, last activity.
  players: db.prepare(`SELECT user, SUM(status NOT IN ('ongoing', 'aborted')) AS finished, SUM(status = 'ongoing') AS ongoing, MAX(at) AS last
    FROM (SELECT white_user AS user, status, COALESCE(last_move_at, created_at) AS at FROM games WHERE white_user IS NOT NULL
      UNION ALL SELECT black_user, status, COALESCE(last_move_at, created_at) FROM games WHERE black_user IS NOT NULL AND (white_user IS NULL OR black_user <> white_user))
    GROUP BY lower(user)`),
  created: db.prepare('SELECT lower(creator) AS user, COUNT(*) AS n FROM games WHERE creator IS NOT NULL GROUP BY lower(creator)'),
};

async function needAdmin(req) {
  const user = await whoami(req, true); // no cache: admin rights and bans take effect at once
  if (!user) throw err(401, 'no_account', 'Sign in with an admin account');
  if (!isAdmin(user)) throw err(403, 'not_admin', `${user} is not an admin`);
  if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'chess') throw err(403, 'csrf', 'Missing "X-Requested-With: chess" header');
  return user;
}

/** One game as a row of the admin games table. */
function adminRow(row, deltas) {
  const g = live.get(row.id);
  const r = g ? g.row : row;
  const d = deltas.get(r.id);
  const side = (c) => ({
    name: r[`${SIDE[c]}_name`] || null,
    user: r[`${SIDE[c]}_user`] || null,
    engine: r.engine_side === c ? { level: r.engine_level } : r.client_engine_side === c ? { browser: true } : null,
    delta: d && d[c] != null ? Math.round(d[c] * 10) / 10 : null,
  });
  return {
    game_id: r.id, status: r.status, result: r.result, reason: r.reason,
    ply: r.moves ? r.moves.split(' ').length - (r.start_ply || 0) : 0,
    white: side('w'), black: side('b'),
    rated: r.rated === 1, voided: r.voided === 1, assisted: r.analysis === 1 || r.eval_bar === 1,
    custom_start: r.start_fen != null || (r.start_ply || 0) > 0,
    clock: isClock(r) ? { initial_ms: r.clock_ms, increment_ms: r.increment_ms } : null,
    move_time_ms: r.move_time_ms,
    creator: r.creator || null, mcp: r.mcp === 1, agent: r.agent === 1,
    connected: g ? { white: connected(g, 'w'), black: connected(g, 'b') } : null,
    paused: r.paused_at != null ? { at: r.paused_at, by: r.paused_by || null } : null,
    created_at: r.created_at, last_move_at: r.last_move_at,
  };
}

/**
 * Games table for the admin page, in DataTables' server-side format: draw, start, length, search (id, names, accounts),
 * status (ADMIN_STATUS), type (ADMIN_TYPE), voided (ADMIN_VOIDED), outcome (ADMIN_OUTCOME), user (an account on either side),
 * order (ADMIN_ORDER), dir.
 */
function adminGames(p) {
  const where = [ADMIN_STATUS[p.get('status')] ?? '1'];
  const args = {};
  const user = (p.get('user') || '').trim();
  if (user) {
    where.push('(white_user = :user OR black_user = :user)');
    args.user = user;
  }
  if (ADMIN_TYPE[p.get('type')]) where.push(ADMIN_TYPE[p.get('type')]);
  if (ADMIN_VOIDED[p.get('voided')]) where.push(ADMIN_VOIDED[p.get('voided')]);
  const outcome = p.get('outcome');
  if (ADMIN_OUTCOME[outcome] && (user || !['win', 'loss'].includes(outcome))) where.push(ADMIN_OUTCOME[outcome]);
  const search = (p.get('search') || '').trim().toLowerCase().slice(0, 60);
  if (search) {
    where.push(`(instr(lower(id), :s) > 0 OR instr(lower(white_name), :s) > 0 OR instr(lower(black_name), :s) > 0
      OR instr(lower(COALESCE(white_user, '')), :s) > 0 OR instr(lower(COALESCE(black_user, '')), :s) > 0 OR instr(lower(COALESCE(creator, '')), :s) > 0)`);
    args.s = search;
  }
  const order = ADMIN_ORDER[p.get('order')] ?? ADMIN_ORDER.created;
  const dir = p.get('dir') === 'asc' ? 'ASC' : 'DESC';
  const start = Math.max(0, Number.parseInt(p.get('start'), 10) || 0);
  const length = Math.min(500, Math.max(1, Number.parseInt(p.get('length'), 10) || 50));
  const cond = where.join(' AND ');
  const filtered = db.prepare(`SELECT COUNT(*) AS n FROM games WHERE ${cond}`).get(args).n;
  const rows = db.prepare(`SELECT * FROM games WHERE ${cond} ORDER BY ${order} ${dir}, id LIMIT ${length} OFFSET ${start}`).all(args);
  const { deltas } = ratings();
  return {
    draw: Number.parseInt(p.get('draw'), 10) || 0,
    recordsTotal: qa.count.get().n,
    recordsFiltered: filtered,
    data: rows.map((r) => adminRow(r, deltas)),
  };
}

function adminOverview(admin) {
  const now = Date.now();
  const c = qa.overview.get({ day: now - 86_400_000, week: now - 7 * 86_400_000 });
  const r = ratings();
  return {
    admin,
    games: Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v ?? 0])),
    live: liveGames(50).games.length,
    in_memory: live.size,
    rated_players: Object.fromEntries(LADDERS.map((k) => [k, r[k].length])),
    engines: engines.stats(),
    analysis: cfg.analysis_max_procs > 0 ? analysers.stats() : null,
    scans: cfg.anticheat_enabled && cfg.anticheat_max_procs > 0 ? scanners.stats() : null,
    fair_play: acStats(),
    config: {
      default_move_time_ms: cfg.move_time_ms, create_per_hour: cfg.create_per_hour, proxy_hops: cfg.proxy_hops, wait_ms: cfg.wait_ms,
      mcp: !!cfg.mcp_token, mcp_library_key: !!cfg.mcp_library_key, admins: [...ADMINS], elo: { start: ELO_START, k: ELO_K },
    },
    uptime_s: Math.round(process.uptime()),
  };
}

/** Accounts seen in games, with game counts and ratings (joined with the web app's user list on the admin page). */
function adminPlayers() {
  const r = ratings();
  const out = new Map();
  const get = (user) => {
    const k = user.toLowerCase();
    if (!out.has(k)) out.set(k, { user, finished: 0, ongoing: 0, created: 0, last: null, ratings: {} });
    return out.get(k);
  };
  for (const p of qa.players.all()) Object.assign(get(p.user), { finished: p.finished ?? 0, ongoing: p.ongoing ?? 0, last: p.last });
  for (const c of qa.created.all()) get(c.user).created = c.n;
  for (const k of LADDERS) for (const e of r[k]) get(e.user).ratings[k] = { rating: e.rating, peak: e.peak, rank: e.rank, games: e.games, wins: e.wins, draws: e.draws, losses: e.losses };
  return { players: [...out.values()] };
}

/** Abort an ongoing game at any point: no result, nobody's rating moves. */
function adminAbort(g) {
  needOngoing(g);
  finish(g, 'aborted', '*', 'admin');
  persist(g);
  wake(g);
}

/** Pause (technical pause) or resume an ongoing game. Resuming moves every running deadline on by the length of the pause. */
function adminPause(g, paused, admin) {
  if (typeof paused !== 'boolean') throw err(400, 'invalid_paused', '"paused" must be true or false');
  needOngoing(g);
  const r = g.row;
  if (paused === (r.paused_at != null)) throw err(409, paused ? 'already_paused' : 'not_paused', paused ? 'The game is already paused' : 'The game is not paused');
  const now = Date.now();
  if (paused) {
    Object.assign(r, { paused_at: now, paused_by: admin });
    clearTimeout(g.timer);
  } else {
    const d = now - r.paused_at;
    if (r.deadline_at != null) r.deadline_at += d;
    if (r.last_move_at != null) r.last_move_at += d; // clocks and think times leave the pause out
    Object.assign(r, { paused_at: null, paused_by: null });
    schedule(g);
  }
  persist(g);
  wake(g);
  if (!paused) {
    engineTurn(g);
    engineAnswer(g);
  }
}

/** Delete a finished game for good (an ongoing one must be aborted first). */
function adminDelete(g) {
  if (g.row.status === 'ongoing') throw err(409, 'ongoing', 'Abort the game before deleting it');
  qa.del.run(g.row.id);
  ratingsCache = null;
}

/** Void (or restore) a game: it stays on record, but no longer counts for ratings, profile stats or recent results. */
function adminVoid(g, voided) {
  if (typeof voided !== 'boolean') throw err(400, 'invalid_voided', '"voided" must be true or false');
  g.row.voided = voided ? 1 : 0;
  qa.void.run(g.row.voided, g.row.id);
  ratingsCache = null;
  if (g.row.status === 'ongoing') wake(g);
}

const ADMIN_ROUTE = /^\/api\/games\/admin\/(?:(overview|games|players|ratings|settings|log)|games\/([A-Za-z0-9]{10})(?:\/(void|abort|token|pause))?)\/?$/;

// Fair play: GET anticheat (list), GET anticheat/<game>, POST anticheat/<game>/scan, POST anticheat/<game>/review {side, review, note},
// POST anticheat/<game>/live (engine scan of an ongoing game so far), GET anticheat/player/<user>.
const AC_ROUTE = /^\/api\/games\/admin\/anticheat(?:\/(?:player\/([A-Za-z0-9_-]{3,24})|([A-Za-z0-9]{10})(?:\/(scan|review|live))?))?\/?$/;

async function handleAnticheatAdmin(req, res, m, url) {
  const [, user, id, action] = m;
  const want = action ? 'POST' : 'GET';
  if (req.method !== want) {
    res.setHeader('Allow', want);
    throw err(405, 'method_not_allowed', `Use ${want} for this endpoint`);
  }
  const admin = await needAdmin(req);
  if (user) return send(res, 200, acPlayer(user));
  if (!id) {
    const p = url.searchParams;
    return send(res, 200, acList({ flagged: p.get('flagged') === '1', review: p.get('review') || null, user: p.get('user') || null, status: p.get('status') || null,
      min_score: p.get('min_score'), max_score: p.get('max_score'), before: Number.parseInt(p.get('before'), 10) || 0, limit: Number.parseInt(p.get('limit'), 10) || 100 }));
  }
  if (!action) return send(res, 200, acGame(id, admin));
  if (action === 'scan') return send(res, 200, acRescan(admin, id));
  if (action === 'live') return send(res, 202, acLiveScan(admin, admin, id));
  const body = await readJson(req);
  return send(res, 200, acReview(admin, id, body.side, body.review ?? null, body.note));
}

async function handleAdmin(req, res, url) {
  const ac = AC_ROUTE.exec(url.pathname);
  if (ac) return handleAnticheatAdmin(req, res, ac, url);
  const m = ADMIN_ROUTE.exec(url.pathname);
  if (!m) throw err(404, 'not_found', 'Unknown endpoint');
  const [, list, id, action] = m;
  const want = list === 'settings' ? req.method : list ? 'GET' : action ? 'POST' : 'DELETE';
  if (list === 'settings' && want !== 'GET' && want !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    throw err(405, 'method_not_allowed', 'Use GET or POST for this endpoint');
  }
  if (req.method !== want) {
    res.setHeader('Allow', want);
    throw err(405, 'method_not_allowed', `Use ${want} for this endpoint`);
  }
  const admin = await needAdmin(req);
  if (list === 'overview') return send(res, 200, adminOverview(admin));
  if (list === 'games') return send(res, 200, adminGames(url.searchParams));
  if (list === 'players') return send(res, 200, adminPlayers());
  if (list === 'log') {
    const limit = Math.min(500, Math.max(1, Number.parseInt(url.searchParams.get('limit'), 10) || 200));
    const before = Number.parseInt(url.searchParams.get('before'), 10) || 0;
    return send(res, 200, { entries: qAudit.list.all({ before, limit }), server: serverLog.slice(-limit) });
  }
  if (list === 'settings') {
    if (req.method === 'POST') {
      const body = await readJson(req);
      if (body.value === undefined) throw err(400, 'invalid_setting', 'Give "key" and "value" (null = back to the env value)');
      setSetting(body.key, body.value);
      const d = SETTING[body.key];
      audit(admin, 'setting', d.env, body.value === null ? 'env' : d.kind === 'secret' ? (body.value ? 'set' : 'off') : String(cfg[body.key]));
      console.log(`setting ${d.env} ${body.value === null ? 'reset to env' : 'changed'} by ${admin}`);
    }
    return send(res, 200, settingsView());
  }
  if (list === 'ratings') {
    const r = ratings();
    return send(res, 200, { start: ELO_START, ...Object.fromEntries(LADDERS.map((k) => [k, r[k]])) });
  }
  const g = needGame(id);
  const who = (r) => `${r.white_user || r.white_name || '?'} vs ${r.black_user || r.black_name || '?'}`;
  if (!action) {
    const desc = `${who(g.row)}, ${g.row.result} ${g.row.status}`;
    adminDelete(g);
    audit(admin, 'game.delete', id, desc);
    return send(res, 200, { game_id: id, deleted: true });
  }
  const body = await readJson(req);
  if (action === 'token') {
    const s = reissue(g, admin, body.side);
    audit(admin, 'game.token', id, s.you);
    return send(res, 200, s);
  }
  if (action === 'abort') {
    adminAbort(g);
    audit(admin, 'game.abort', id, who(g.row));
  } else if (action === 'pause') {
    adminPause(g, body.paused, admin);
    audit(admin, body.paused ? 'game.pause' : 'game.resume', id, who(g.row));
  } else {
    adminVoid(g, body.voided);
    audit(admin, body.voided ? 'game.void' : 'game.unvoid', id, `${who(g.row)}, ${g.row.result}`);
  }
  return send(res, 200, adminRow(g.row, ratings().deltas));
}

const ROUTE = /^\/api\/games(?:\/([^/]+)(?:\/(move|resign|wait|name|claim|abort|draw|takeback|rules|casual|pgn|recover|links|focus))?)?\/?$/;
const POST_ACTIONS = { move, name: rename, resign, abort, draw, takeback, rules, casual, focus: reportFocus };

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz') return send(res, 200, { ok: true });
  if (url.pathname === '/mcp') return handleMcp(req, res);
  if (url.pathname === '/api/games/admin' || url.pathname.startsWith('/api/games/admin/')) return handleAdmin(req, res, url);
  const lists = {
    stats: () => stats(url.searchParams.get('user')),
    history: () => playedHistory(url.searchParams.get('user')),
    leaderboard: () => leaderboard(url.searchParams.get('kind') || 'overall', url.searchParams.get('limit')),
    live: () => liveGames(url.searchParams.get('limit')),
    recent: () => recentGames(url.searchParams.get('limit')),
    defaults: () => ({ fair_view: cfg.anticheat_fair_view }), // prefills the web client's New game dialog
  };
  if (url.pathname === '/api/games/privacy') {
    if (req.method !== 'GET' && req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      throw err(405, 'method_not_allowed', 'Use GET or POST for this endpoint');
    }
    return send(res, 200, await feedPrivacy(req));
  }
  const named = /^\/api\/games\/(stats|history|leaderboard|live|recent|mine|defaults)\/?$/.exec(url.pathname)?.[1];
  if (named) {
    const want = named === 'mine' ? 'POST' : 'GET';
    if (req.method !== want) {
      res.setHeader('Allow', want);
      throw err(405, 'method_not_allowed', `Use ${want} for this endpoint`);
    }
    return send(res, 200, named === 'mine' ? mine(await readJson(req)) : lists[named]());
  }
  const m = url.pathname.match(ROUTE);
  if (!m) throw err(404, 'not_found', 'Unknown endpoint');
  const [, id, action] = m;
  if (action === 'recover' && id !== 'by-token') return handleRecover(req, res, id);
  if (action === 'links' && id !== 'by-token') {
    // The stored tokens of the sides the caller (session cookie or X-Api-Key) may have: see sideTokens.
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      throw err(405, 'method_not_allowed', 'Use GET for this endpoint');
    }
    return send(res, 200, sideTokens(needGame(id), await caller(req)));
  }
  const want = !id ? 'POST' : !action || action === 'wait' || action === 'pgn' || id === 'by-token' ? 'GET' : 'POST';
  if (req.method !== want) {
    res.setHeader('Allow', want);
    throw err(405, 'method_not_allowed', `Use ${want} for this endpoint`);
  }
  if (!id) {
    const body = await readJson(req);
    const who = await caller(req);
    // The creator's own side ("me") is tied to the session's account, or to a bot account by API key.
    const player = who && req.headers['x-api-key'] && !isBot(who) ? null : who;
    if (body.me && who && !player && body.rated === true) throw notBot(who);
    return send(res, 201, create(body, req, player, who));
  }
  // Optional "Authorization: Bearer <token>" adds "you": the side that token plays.
  const bearer = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '')?.[1];
  if (id === 'by-token') {
    if (action) throw err(404, 'not_found', 'Unknown endpoint');
    if (!bearer) throw err(400, 'missing_token', 'Send the token as "Authorization: Bearer <token>"');
  }
  const g = needGame(id === 'by-token' ? findByToken(bearer) : id);
  // A bot playing with its account's API key: its side is tied to the bot account on first use.
  const keyBind = async (token) => {
    if (req.headers['x-api-key'] && g.row.status === 'ongoing') bind(g, authSide(g, token), await bindable(g, binder(req)));
  };
  if (want === 'GET') {
    const side = bearer ? authSide(g, bearer) : null;
    if (side) touch(g, side);
    if (side) await keyBind(bearer);
    if (action === 'pgn') {
      res.writeHead(200, { 'Content-Type': 'application/x-chess-pgn; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': `inline; filename="game-${g.row.id}.pgn"` });
      return res.end(pgn(g, siteLink(req, g.row.id)));
    }
    const s = action === 'wait' ? await wait(g, url, res, side) : state(g);
    return s && send(res, 200, side ? { ...s, you: SIDE[side] } : s);
  }
  const body = await readJson(req);
  if (action !== 'claim') await keyBind(body.token);
  const s = action === 'claim' ? claim(g, body, await binder(req)) : POST_ACTIONS[action](g, body);
  return send(res, 200, { ...s, you: SIDE[authSide(g, body.token)] });
}

/**
 * GET /api/games/<id>/recover: { sides } the caller (session cookie or X-Api-Key) may get a new token for.
 * POST with { side? }: a new token for that side (see reissue). The token is only ever in the response body.
 */
async function handleRecover(req, res, id) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    throw err(405, 'method_not_allowed', 'Use GET or POST for this endpoint');
  }
  const g = needGame(id);
  const user = await caller(req);
  if (req.method === 'GET') return send(res, 200, { game_id: g.row.id, user, sides: recoverableSides(g, user).map((c) => SIDE[c]) });
  // A session cookie rides along with any request from the browser: insist on the web app's custom header (no cross-site forms).
  if (!req.headers['x-api-key'] && req.headers['x-requested-with'] !== 'chess') throw err(403, 'csrf', 'Missing "X-Requested-With: chess" header');
  const body = await readJson(req);
  return send(res, 200, reissue(g, user, body.side));
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (e instanceof ApiError) return send(res, e.status, { error: e.code, message: e.message, ...e.extra });
    console.error(e);
    send(res, 500, { error: 'server_error', message: 'Internal error' });
  });
});
server.requestTimeout = cfg.wait_ms + 30_000;

// ---------- startup: restore live games; don't punish bots for our downtime ----------
const now = Date.now();
for (const row of q.ongoing.all()) {
  if (row.paused_at == null && row.deadline_at < now) {
    // Clock games: the side to move keeps the time it had at its last move; first moves get a fresh limit.
    const chess = replay(row);
    const ply = chess.history().length - (row.start_ply || 0);
    const side = SIDE[chess.turn()];
    if (ply < 2) row.deadline_at = Math.max(firstDeadline(row, now), now + FIRST_MOVE_MS);
    else row.deadline_at = now + (row.clock_ms != null ? row[`${side}_ms`] : row.move_time_ms);
    if (row.clock_ms != null && row.last_move_at !== null) row.last_move_at = now;
    q.restart.run(row.deadline_at, row.last_move_at, row.joined_at, row.id);
  }
  load(row.id);
}

scanPump(); // scans left pending by a restart

server.listen(PORT, () => console.log(`bot api on :${PORT}, ${live.size} live game(s), data ${DATA_DIR}, MCP ${cfg.mcp_token ? 'on /mcp' : 'off (no MCP_TOKEN)'}`));

for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => {
    server.close();
    server.closeAllConnections();
    engines.close();
    analysers.close();
    scanners.close();
    db.close();
    process.exit(0);
  });
}
