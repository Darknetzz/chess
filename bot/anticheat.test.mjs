// Fair play (anti-cheat): scoring, move times, focus reports, scans, admin routes and the admin-only MCP tools.
// Run with `node --test bot/*.test.mjs`. Starts bot/server.mjs on a temp DATA_DIR against a stub of the web app's auth.php.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { scoreSide, timeStats } from './anticheat.mjs';
import { Chess } from '../vendor/chess.js/chess.js';

const SIDS = { alice: 'sidalice0123456789', bob: 'sidbob00123456789', boss: 'sidboss0123456789' };
const KEYS = { alice: `ck_${'a'.repeat(43)}`, boss: `ck_${'c'.repeat(43)}` };
const MCP_TOKEN = 'test-mcp-token-0123456789';
const SERVER = fileURLToPath(new URL('./server.mjs', import.meta.url));
// A legal 30-ply Ruy Lopez: 15 moves per side.
const RUY = 'e2e4 e7e5 g1f3 b8c6 f1b5 a7a6 b5a4 g8f6 e1g1 f8e7 f1e1 b7b5 a4b3 d7d6 c2c3 e8g8 h2h3 c6a5 b3c2 c7c5 d2d4 d8c7 b1d2 c5d4 c3d4 a5c6 d2b3 a6a5 c1e3 a5a4'.split(' ');

const webApp = http.createServer((req, res) => {
  const key = req.headers['x-api-key'];
  const sid = /chess_sid=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  let user = null;
  if (key) {
    user = Object.keys(KEYS).find((u) => KEYS[u] === key) || null;
    if (!user) return res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"Invalid API key"}');
  } else if (sid) user = Object.keys(SIDS).find((u) => SIDS[u] === sid) || null;
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ user: user && { username: user } }));
});

let dir, base, proc;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'chess-ac-'));
  await new Promise((r) => webApp.listen(0, '127.0.0.1', r));
  const port = 40000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dir, ADMIN_USERS: 'Boss', MCP_TOKEN, MCP_LIBRARY_KEY: '',
      LIBRARY_API_URL: `http://127.0.0.1:${webApp.address().port}`, BOT_ENGINE_MAX_PROCS: '1', BOT_ANALYSIS_MAX_PROCS: '1',
      // Scans wait until a test turns them on.
      ANTICHEAT_MAX_PROCS: '0', ANTICHEAT_MIN_MOVES: '5', ANTICHEAT_SKIP_OPENING: '0', ANTICHEAT_DEPTH: '6',
    },
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`${base}/healthz`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('bot server did not start');
});

after(async () => {
  const done = new Promise((r) => proc.once('exit', r));
  proc.kill('SIGTERM');
  await done;
  webApp.close();
  rmSync(dir, { recursive: true, force: true });
});

const as = (user) => (user ? { Cookie: `chess_sid=${SIDS[user]}`, 'X-Requested-With': 'chess' } : {});
const rest = (path, { method = 'GET', body, user } = {}) =>
  fetch(`${base}/api/games${path}`, { method, headers: { 'Content-Type': 'application/json', ...as(user) }, body: body && JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, data: await r.json() }));
let rpcId = 0;
const mcp = async (method, params, key) => {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MCP_TOKEN}`, 'MCP-Protocol-Version': '2025-06-18', ...(key ? { 'X-Api-Key': key } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  return (await r.json()).result;
};
const tool = (name, args, key) => mcp('tools/call', { name, arguments: args }, key);
const row = (sql, ...args) => {
  const db = new DatabaseSync(join(dir, 'bot.sqlite'), { readOnly: true });
  try {
    return db.prepare(sql).get(...args);
  } finally {
    db.close();
  }
};

/** Rated game alice (white) vs bob (black) with the given moves played; returns the create response. */
async function game(moves) {
  const { data: g } = await rest('', { method: 'POST', body: { me: 'white' }, user: 'alice' });
  await rest(`/${g.game_id}/claim`, { method: 'POST', body: { token: g.black_token }, user: 'bob' });
  for (const [i, move] of moves.entries()) {
    const r = await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: i % 2 ? g.black_token : g.white_token, move } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  return g;
}

const setting = (key, value) => rest('/admin/settings', { method: 'POST', body: { key, value }, user: 'boss' });

test('score: engine-like play scores high, human-like play low', () => {
  assert.equal(scoreSide({}), 0);
  assert.equal(scoreSide({ top1: 0.95, acpl: 5, cv: 0.1, awayShare: 0.6 }), 100);
  assert.ok(scoreSide({ top1: 0.45, acpl: 55, cv: 0.9, awayShare: 0 }) < 10);
  assert.ok(scoreSide({ top1: 0.9, acpl: 10 }) >= 75); // engine signals alone reach the default flag score
  const t = timeStats([1000, 1000, 1000]);
  assert.equal(t.mean, 1000);
  assert.equal(t.cv, 0);
});

test('bool settings round-trip through the admin page', async () => {
  const off = await setting('anticheat_focus', false);
  assert.equal(off.status, 200);
  assert.equal(off.data.settings.find((d) => d.key === 'anticheat_focus').value, false);
  assert.equal((await setting('anticheat_focus', 'maybe')).status, 400);
  const back = await setting('anticheat_focus', null);
  assert.equal(back.data.settings.find((d) => d.key === 'anticheat_focus').value, true);
});

test('move times follow the moves, also through takebacks', async () => {
  const g = await game(RUY.slice(0, 6));
  assert.equal(row('SELECT move_times FROM games WHERE id = ?', g.game_id).move_times.split(' ').length, 6);
  await rest(`/${g.game_id}/takeback`, { method: 'POST', body: { token: g.black_token, action: 'request' } });
  await rest(`/${g.game_id}/takeback`, { method: 'POST', body: { token: g.white_token, action: 'accept' } });
  const r = row('SELECT moves, move_times FROM games WHERE id = ?', g.game_id);
  assert.equal(r.moves.split(' ').length, 5);
  assert.equal(r.move_times.split(' ').length, 5);
});

test('focus reports add up per side and need the token', async () => {
  const g = await game(RUY.slice(0, 2));
  assert.equal((await rest(`/${g.game_id}/focus`, { method: 'POST', body: { token: 'nope', blurs: 1, away_ms: 10 } })).status, 401);
  const s = await rest(`/${g.game_id}/focus`, { method: 'POST', body: { token: g.white_token, blurs: 2, away_ms: 5000 } });
  assert.equal(s.status, 200);
  assert.equal(s.data.fair_play.focus, true);
  await rest(`/${g.game_id}/focus`, { method: 'POST', body: { token: g.white_token, blurs: 1, away_ms: 99_999_999 } });
  assert.deepEqual(JSON.parse(row('SELECT focus FROM games WHERE id = ?', g.game_id).focus), { w: { blurs: 3, away_ms: 3_605_000 } });
});

test('finished human games are queued, scanned and reviewed by admins only', { timeout: 120_000 }, async () => {
  const g = await game(RUY);
  await rest(`/${g.game_id}/resign`, { method: 'POST', body: { token: g.black_token } });
  const queued = await rest(`/admin/anticheat?status=pending`, { user: 'boss' });
  assert.deepEqual(queued.data.reports.filter((r) => r.game_id === g.game_id).map((r) => r.side).sort(), ['black', 'white']);
  assert.equal((await rest('/admin/anticheat', { user: 'alice' })).status, 403);

  await setting('anticheat_max_procs', 1);
  let sides;
  for (let i = 0; i < 200; i++) {
    sides = (await rest(`/admin/anticheat/${g.game_id}`, { user: 'boss' })).data.sides;
    if (sides.every((r) => r.status !== 'pending')) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  for (const r of sides) {
    assert.equal(r.status, 'done', JSON.stringify(r));
    assert.ok(r.engine.moves_scored >= 5);
    assert.ok(r.score >= 0 && r.score <= 100);
    assert.ok(r.moves.length === r.engine.moves_scored);
  }
  const s = sides[0].score;
  const ids = async (q) => (await rest(`/admin/anticheat?status=done&${q}`, { user: 'boss' })).data.reports.filter((r) => r.game_id === g.game_id && r.side === sides[0].side).length;
  assert.equal(await ids(`min_score=${s}&max_score=${s}`), 1);
  if (s < 100) assert.equal(await ids(`min_score=${s + 1}`), 0);
  if (s > 0) assert.equal(await ids(`max_score=${s - 1}`), 0);
  assert.equal((await rest('/admin/anticheat?max_score=101', { user: 'boss' })).status, 400);
  assert.equal((await rest('/admin/anticheat?min_score=x', { user: 'boss' })).status, 400);
  const rev = await rest(`/admin/anticheat/${g.game_id}/review`, { method: 'POST', body: { side: 'white', review: 'cleared', note: 'book line' }, user: 'boss' });
  assert.equal(rev.status, 200, JSON.stringify(rev.data));
  assert.equal(rev.data.review, 'cleared');
  assert.equal(rev.data.reviewer, 'boss');
  const p = await rest('/admin/anticheat/player/alice', { user: 'boss' });
  assert.equal(p.data.cleared, 1);
  const log = await rest('/admin/log', { user: 'boss' });
  assert.ok(log.data.entries.some((e) => e.action === 'fairplay.cleared' && e.target === g.game_id));
});

test('MCP: fair-play tools only for admins; live analysis is refused', async () => {
  const names = async (key) => (await mcp('tools/list', {}, key)).tools.map((t) => t.name);
  assert.ok(!(await names(KEYS.alice)).includes('anticheat_reports'));
  assert.ok(!(await names()).includes('anticheat_reports'));
  assert.ok((await names(KEYS.boss)).includes('anticheat_reports'));
  const denied = await tool('anticheat_reports', {}, KEYS.alice);
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.error, 'not_admin');
  const ok = await tool('anticheat_reports', { review: 'any' }, KEYS.boss);
  assert.equal(ok.isError, false, ok.content[0].text);
  assert.ok(ok.structuredContent.reports.length >= 2);
  const st = await tool('anticheat_settings', { set: { anticheat_flag_score: 80 } }, KEYS.boss);
  assert.equal(st.structuredContent.settings.find((d) => d.key === 'anticheat_flag_score').value, 80);
  const bad = await tool('anticheat_settings', { set: { mcp_token: 'x' } }, KEYS.boss);
  assert.equal(bad.structuredContent.error, 'unknown_setting');

  const g = await game(RUY.slice(0, 4));
  const live = await tool('analyze_position', { game_id: g.game_id }, KEYS.boss);
  assert.equal(live.structuredContent.error, 'live_game');
  await setting('anticheat_block_live_analysis', false);
  const open = await tool('analyze_position', { game_id: g.game_id, depth: 4, time_ms: 200 }, KEYS.boss);
  assert.equal(open.isError, false, open.content[0].text);
});

test('live scan of an ongoing game: admin only, incremental, not stored, gone once the game ends', { timeout: 120_000 }, async () => {
  await setting('anticheat_max_procs', 1);
  const g = await game(RUY.slice(0, 12));
  const id = g.game_id;
  assert.equal((await rest(`/admin/anticheat/${id}/live`, { method: 'POST', body: {}, user: 'alice' })).status, 403);
  const until = async () => {
    for (let i = 0; i < 200; i++) {
      const d = (await rest(`/admin/anticheat/${id}`, { user: 'boss' })).data;
      if (d.live.scan?.status !== 'running') return d;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('live scan did not finish');
  };
  const start = await rest(`/admin/anticheat/${id}/live`, { method: 'POST', body: {}, user: 'boss' });
  assert.equal(start.status, 202, JSON.stringify(start.data));
  const one = await until();
  assert.equal(one.live.scan.status, 'done', JSON.stringify(one.live.scan));
  assert.equal(one.live.scan.ply, 12);
  assert.equal(one.live.scan.behind, 0);
  assert.deepEqual(one.live.scan.sides.map((r) => r.side), ['white', 'black']);
  for (const r of one.live.scan.sides) {
    assert.equal(r.live, true);
    assert.equal(r.flagged, false);
    assert.equal(r.moves.length, r.engine.moves_scored);
  }
  assert.equal(one.sides.length, 0);
  assert.equal(row('SELECT COUNT(*) AS n FROM anticheat WHERE game_id = ?', id).n, 0);

  for (const [i, move] of RUY.slice(12, 16).entries()) {
    await rest(`/${id}/move`, { method: 'POST', body: { token: i % 2 ? g.black_token : g.white_token, move } });
  }
  assert.equal((await rest(`/admin/anticheat/${id}`, { user: 'boss' })).data.live.scan.behind, 4);
  await rest(`/admin/anticheat/${id}/live`, { method: 'POST', body: {}, user: 'boss' });
  const two = await until();
  assert.equal(two.live.scan.ply, 16);
  assert.equal(two.live.scan.behind, 0);
  for (const r of one.live.scan.sides) {
    const again = two.live.scan.sides.find((x) => x.side === r.side).moves.filter((m) => m.ply <= 12);
    assert.deepEqual(again, r.moves); // earlier plies kept, not scanned again
  }

  const mcpDenied = await tool('anticheat_live_scan', { game_id: id }, KEYS.alice);
  assert.equal(mcpDenied.structuredContent.error, 'not_admin');
  const viaMcp = await tool('anticheat_live_scan', { game_id: id }, KEYS.boss);
  assert.equal(viaMcp.isError, false, viaMcp.content[0].text);
  assert.match(viaMcp.content[0].text, /Live scan \(provisional, not stored\) to ply 16/);
  assert.match((await tool('anticheat_game', { game_id: id }, KEYS.boss)).content[0].text, /Live scan/);

  await rest(`/${id}/resign`, { method: 'POST', body: { token: g.black_token } });
  const over = (await rest(`/admin/anticheat/${id}`, { user: 'boss' })).data;
  assert.equal(over.live.scan, null);
  assert.equal(over.sides.length, 2); // the normal scan is queued as before
  const late = await rest(`/admin/anticheat/${id}/live`, { method: 'POST', body: {}, user: 'boss' });
  assert.equal(late.status, 409);
  assert.equal(late.data.error, 'not_ongoing');
});

test('engine lookups: analyze_position on a live position is recorded, also through a FEN', { timeout: 60_000 }, async () => {
  await setting('anticheat_block_live_analysis', true);
  const g = await game(RUY.slice(0, 9));
  const id = g.game_id;
  const c = new Chess();
  for (const m of RUY.slice(0, 9)) c.move({ from: m.slice(0, 2), to: m.slice(2, 4) });
  // The FEN gets past the live-game block, but not past the record.
  // …nor does a FEN with other castling rights and move counters.
  const fen = c.fen().split(' ').map((f, i) => [f, f, '-', '-', '0', '1'][i]).join(' ');
  const r = await tool('analyze_position', { fen, depth: 4, time_ms: 200 }, KEYS.alice);
  assert.equal(r.isError, false, r.content[0].text);
  await tool('analyze_position', { fen: new Chess().fen(), depth: 4, time_ms: 200 }, KEYS.alice); // no live game there
  let d = (await rest(`/admin/anticheat/${id}`, { user: 'boss' })).data;
  assert.equal(d.lookups.length, 1);
  assert.deepEqual({ ...d.lookups[0], at: 0 }, {
    ply: 9, side: 'black', user: 'alice', ip: d.lookups[0].ip, own: false, best: r.structuredContent.lines[0].best_move, played: null, followed: null, taken_back: false, at: 0,
  });
  await rest(`/${id}/move`, { method: 'POST', body: { token: g.black_token, move: RUY[9] } });
  d = (await rest(`/admin/anticheat/${id}`, { user: 'boss' })).data;
  assert.equal(d.lookups[0].played, RUY[9]);
  assert.equal(d.lookups[0].followed, RUY[9] === d.lookups[0].best);
  assert.match((await tool('anticheat_game', { game_id: id }, KEYS.boss)).content[0].text, /Engine lookups \(analyze_position on the live position\): 1/);
  // A takeback to before that position: the lookup stays on record, without a "played" move.
  await rest(`/${id}/takeback`, { method: 'POST', body: { token: g.white_token, action: 'request' } });
  const tb = await rest(`/${id}/takeback`, { method: 'POST', body: { token: g.black_token, action: 'accept' } });
  assert.equal(tb.status, 200, JSON.stringify(tb.data));
  await rest(`/${id}/move`, { method: 'POST', body: { token: g.white_token, move: 'd2d3' } });
  await rest(`/${id}/move`, { method: 'POST', body: { token: g.black_token, move: RUY[9] } });
  d = (await rest(`/admin/anticheat/${id}`, { user: 'boss' })).data;
  assert.deepEqual([d.lookups[0].taken_back, d.lookups[0].played, d.lookups[0].followed], [true, null, null]);
  await rest(`/${id}/resign`, { method: 'POST', body: { token: g.black_token } });
  const rep = (await rest(`/admin/anticheat/${id}`, { user: 'boss' })).data.sides.find((s) => s.side === 'black');
  assert.equal(rep.lookups, 1);
});
