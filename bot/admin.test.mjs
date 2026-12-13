// Admin endpoints (/api/games/admin/*): run with `node --test bot/*.test.mjs`.
// Starts bot/server.mjs on a temp DATA_DIR against a stub of the web app's auth.php (session cookie -> username).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDS = { alice: 'sidalice0123456789', bob: 'sidbob00123456789', boss: 'sidboss0123456789', helper: 'sidhelper123456789' };
const WEB_ADMINS = new Set(['helper']); // admins added on the admin page: the web app reports them in auth.php?a=me
const SERVER = fileURLToPath(new URL('./server.mjs', import.meta.url));

const webApp = http.createServer((req, res) => {
  const sid = /chess_sid=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  const user = (sid && Object.keys(SIDS).find((u) => SIDS[u] === sid)) || null;
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ user: user && { username: user, admin: WEB_ADMINS.has(user) } }));
});

let dir, base, proc;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'chess-admin-'));
  await new Promise((r) => webApp.listen(0, '127.0.0.1', r));
  const port = 40000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dir, ADMIN_USERS: 'Boss', MCP_TOKEN: '', BOT_CREATE_PER_HOUR: '77',
      LIBRARY_API_URL: `http://127.0.0.1:${webApp.address().port}`, BOT_ENGINE_MAX_PROCS: '1', BOT_ANALYSIS_MAX_PROCS: '0',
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

/** A rated game alice (white) vs bob (black) that black wins by fool's mate. */
async function foolsMate() {
  const { data: g } = await rest('', { method: 'POST', body: { me: 'white' }, user: 'alice' });
  await rest(`/${g.game_id}/claim`, { method: 'POST', body: { token: g.black_token }, user: 'bob' });
  for (const [move, token] of [['f2f3', g.white_token], ['e7e5', g.black_token], ['g2g4', g.white_token], ['d8h4', g.black_token]]) {
    const r = await rest(`/${g.game_id}/move`, { method: 'POST', body: { token, move } });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  return g;
}

const rating = async (user) => (await rest('/leaderboard?kind=overall')).data.players.find((p) => p.user === user)?.rating ?? null;

test('only admins get in; writes need the CSRF header', async () => {
  assert.equal((await rest('/admin/overview')).status, 401);
  assert.equal((await rest('/admin/overview', { user: 'alice' })).data.error, 'not_admin');
  const ok = await rest('/admin/overview', { user: 'boss' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.admin, 'boss');
  assert.deepEqual(ok.data.config.admins, ['boss']);

  const { data: g } = await rest('', { method: 'POST', body: {} });
  const noCsrf = await fetch(`${base}/api/games/admin/games/${g.game_id}/abort`, { method: 'POST', headers: { Cookie: `chess_sid=${SIDS.boss}` }, body: '{}' });
  assert.equal(noCsrf.status, 403);
  assert.equal((await rest(`/admin/games/${g.game_id}`, { method: 'POST', user: 'boss' })).status, 405);
});

test('voiding a game undoes its rating change and hides it from stats; restoring brings it back', async () => {
  const g = await foolsMate();
  assert.equal(await rating('bob'), 1216);
  assert.equal(await rating('alice'), 1184);

  const row = (await rest(`/admin/games?search=${g.game_id}`, { user: 'boss' })).data.data[0];
  assert.equal(row.white.delta, -16);
  assert.equal(row.black.delta, 16);

  const v = await rest(`/admin/games/${g.game_id}/void`, { method: 'POST', body: { voided: true }, user: 'boss' });
  assert.equal(v.data.voided, true);
  assert.equal(v.data.black.delta, null);
  assert.equal(await rating('bob'), null);
  assert.equal((await rest('/stats?user=bob')).data.total.games, 0);
  assert.equal((await rest('/recent')).data.games.some((x) => x.game_id === g.game_id), false);
  assert.equal((await rest(`/${g.game_id}`)).data.voided, true);
  assert.equal((await rest('/admin/games?status=voided', { user: 'boss' })).data.recordsFiltered, 1);
  const n = async (q) => (await rest(`/admin/games?search=${g.game_id}&${q}`, { user: 'boss' })).data.recordsFiltered;
  assert.equal(await n('voided=only'), 1);
  assert.equal(await n('voided=hide'), 0);
  assert.equal(await n('type=rated'), 1);
  assert.equal(await n('type=casual'), 0);
  assert.equal(await n('outcome=black'), 1);
  assert.equal(await n('outcome=draw'), 0);
  assert.equal(await n('user=bob&outcome=win'), 1);
  assert.equal(await n('user=bob&outcome=loss'), 0);
  assert.equal(await n('user=alice&outcome=loss'), 1);

  await rest(`/admin/games/${g.game_id}/void`, { method: 'POST', body: { voided: false }, user: 'boss' });
  assert.equal(await rating('bob'), 1216);
  assert.equal((await rest('/stats?user=bob')).data.total.wins, 1);
});

test('"unrated" says why a game does not count: a guest side until it logs in, casual by choice', async () => {
  const { data: g } = await rest('', { method: 'POST', body: { me: 'white' }, user: 'alice' });
  assert.equal((await rest(`/${g.game_id}`)).data.unrated, 'guest');
  const c = await rest(`/${g.game_id}/claim`, { method: 'POST', body: { token: g.black_token }, user: 'bob' });
  assert.equal(c.data.unrated, null);
  const { data: casual } = await rest('', { method: 'POST', body: { me: 'white', rated: false }, user: 'alice' });
  assert.equal(casual.unrated, 'casual');

});

test('pause freezes the deadline and blocks moves until resumed; resume shifts the deadline by the pause', async () => {
  const { data: g } = await rest('', { method: 'POST', body: { move_time_ms: 5000 } });
  await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: g.white_token, move: 'e2e4' } });
  const m = await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: g.black_token, move: 'e7e5' } });
  assert.equal((await rest(`/admin/games/${g.game_id}/pause`, { method: 'POST', body: { paused: true }, user: 'alice' })).status, 403);
  const p = await rest(`/admin/games/${g.game_id}/pause`, { method: 'POST', body: { paused: true }, user: 'boss' });
  assert.equal(p.status, 200);
  assert.equal(p.data.paused.by, 'boss');
  assert.equal((await rest(`/admin/games/${g.game_id}/pause`, { method: 'POST', body: { paused: true }, user: 'boss' })).data.error, 'already_paused');
  const s = (await rest(`/${g.game_id}`)).data;
  assert.equal(s.paused.by, 'boss');
  const mv = await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: g.white_token, move: 'g1f3' } });
  assert.equal(mv.data.error, 'paused');
  const tb = await rest(`/${g.game_id}/takeback`, { method: 'POST', body: { token: g.black_token, action: 'request' } });
  assert.equal(tb.data.error, 'paused');
  await new Promise((r) => setTimeout(r, 6000)); // past the 5 s move limit: no timeout while paused
  assert.equal((await rest(`/${g.game_id}`)).data.status, 'ongoing');
  const r = await rest(`/admin/games/${g.game_id}/pause`, { method: 'POST', body: { paused: false }, user: 'boss' });
  assert.equal(r.data.paused, null);
  const after = (await rest(`/${g.game_id}`)).data;
  assert.ok(after.deadline_at - after.server_now > 3000, 'the move limit left before the pause is kept');
  assert.equal((await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: g.white_token, move: 'g1f3' } })).data.ply, 3);
  assert.ok(m.data.deadline_at < after.deadline_at);
  const log = (await rest('/admin/log', { user: 'boss' })).data.entries.map((e) => e.action);
  assert.ok(log.includes('game.pause') && log.includes('game.resume'));
});

test('abort ends an ongoing game at any point; delete removes finished games only', async () => {
  const { data: g } = await rest('', { method: 'POST', body: {} });
  await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: g.white_token, move: 'e2e4' } });
  await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: g.black_token, move: 'e7e5' } });
  assert.equal((await rest(`/admin/games/${g.game_id}`, { method: 'DELETE', user: 'boss' })).data.error, 'ongoing');

  const a = await rest(`/admin/games/${g.game_id}/abort`, { method: 'POST', user: 'boss' });
  assert.equal(a.data.status, 'aborted');
  assert.equal(a.data.reason, 'admin');
  assert.equal((await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: g.white_token, move: 'g1f3' } })).status, 409);

  const d = await rest(`/admin/games/${g.game_id}`, { method: 'DELETE', user: 'boss' });
  assert.equal(d.data.deleted, true);
  assert.equal((await rest(`/${g.game_id}`)).status, 404);

  const r0 = await rating('bob');
  const f = await foolsMate();
  assert.notEqual(await rating('bob'), r0);
  await rest(`/admin/games/${f.game_id}`, { method: 'DELETE', user: 'boss' });
  assert.equal(await rating('bob'), r0); // recomputed without it
  assert.equal((await rest(`/admin/games?search=${f.game_id}`, { user: 'boss' })).data.recordsFiltered, 0);
});

test('games list filters and pages; players and ratings list accounts; admin issues tokens', async () => {
  const all = (await rest('/admin/games?length=1&status=all', { user: 'boss' })).data;
  assert.equal(all.data.length, 1);
  assert.ok(all.recordsTotal >= 2);
  const bobs = (await rest('/admin/games?user=BOB&status=finished', { user: 'boss' })).data;
  assert.ok(bobs.data.every((r) => r.black.user === 'bob' || r.white.user === 'bob'));

  const players = (await rest('/admin/players', { user: 'boss' })).data.players;
  const alice = players.find((p) => p.user === 'alice');
  assert.ok(alice.finished >= 1 && alice.created >= 1 && alice.ratings.overall);
  const ratings = (await rest('/admin/ratings', { user: 'boss' })).data;
  assert.equal(ratings.start, 1200);
  assert.ok(ratings.players.some((p) => p.user === 'bob'));

  const { data: g } = await rest('', { method: 'POST', body: {} });
  const t = await rest(`/admin/games/${g.game_id}/token`, { method: 'POST', body: { side: 'black' }, user: 'boss' });
  assert.equal(t.data.you, 'black');
  assert.ok(t.data.token && t.data.token !== g.black_token);
});

test('settings: env value, override, reset; secrets are write-only and take effect at once', async () => {
  const get = async () => Object.fromEntries((await rest('/admin/settings', { user: 'boss' })).data.settings.map((x) => [x.key, x]));
  let s = await get();
  assert.equal(s.create_per_hour.env_value, 77);
  assert.equal(s.create_per_hour.value, 77);
  assert.equal(s.create_per_hour.override, null);
  assert.equal(s.mcp_token.active, false);
  assert.equal((await rest('/admin/settings', { user: 'alice' })).status, 403);

  const bad = await rest('/admin/settings', { method: 'POST', body: { key: 'create_per_hour', value: 0 }, user: 'boss' });
  assert.equal(bad.data.error, 'invalid_setting');
  assert.equal((await rest('/admin/settings', { method: 'POST', body: { key: 'nope', value: 1 }, user: 'boss' })).data.error, 'unknown_setting');

  await rest('/admin/settings', { method: 'POST', body: { key: 'create_per_hour', value: '5' }, user: 'boss' });
  s = await get();
  assert.equal(s.create_per_hour.value, 5);
  assert.equal(s.create_per_hour.override, 5);

  const token = 'y'.repeat(20);
  const mcp = () => fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: '{}' });
  assert.equal((await mcp()).status, 404);
  assert.equal((await rest('/admin/settings', { method: 'POST', body: { key: 'mcp_token', value: 'short' }, user: 'boss' })).data.error, 'invalid_setting');
  const set = await rest('/admin/settings', { method: 'POST', body: { key: 'mcp_token', value: token }, user: 'boss' });
  assert.equal(JSON.stringify(set.data).includes(token), false);
  assert.equal(set.data.settings.find((x) => x.key === 'mcp_token').override, 'set');
  assert.notEqual((await mcp()).status, 404);
  await rest('/admin/settings', { method: 'POST', body: { key: 'mcp_token', value: '' }, user: 'boss' });
  assert.equal((await mcp()).status, 404);

  await rest('/admin/settings', { method: 'POST', body: { key: 'create_per_hour', value: null }, user: 'boss' });
  assert.equal((await get()).create_per_hour.value, 77);
});

test('an admin added in the web app (not in ADMIN_USERS) gets in', async () => {
  assert.equal((await rest('/admin/overview', { user: 'helper' })).status, 200);
  WEB_ADMINS.delete('helper');
});

test('admin actions land in the audit log; the server log is readable', async () => {
  const { data: g } = await rest('', { method: 'POST', body: {} });
  await rest(`/admin/games/${g.game_id}/abort`, { method: 'POST', user: 'boss' });
  const log = (await rest('/admin/log?limit=50', { user: 'boss' })).data;
  const e = log.entries.find((x) => x.target === g.game_id);
  assert.equal(e.action, 'game.abort');
  assert.equal(e.admin, 'boss');
  assert.ok(log.entries.some((x) => x.action === 'setting' && x.target === 'MCP_TOKEN' && x.detail === 'off'));
  assert.ok(log.server.some((l) => l.text.includes('bot api on')));
  assert.equal((await rest('/admin/log', { user: 'alice' })).status, 403);
});

test('fair play in the game view: live think times and tab leaving; an admin who plays sees them only with the fair_view rule', async () => {
  WEB_ADMINS.add('helper'); // an admin who doesn't play (an earlier test takes the rights away)
  assert.deepEqual((await rest('/defaults')).data, { fair_view: false });
  // boss (admin) plays white against alice; the rule is off by default.
  const { data: g } = await rest('', { method: 'POST', body: { me: 'white' }, user: 'boss' });
  assert.equal(g.fair_view, false);
  await rest(`/${g.game_id}/claim`, { method: 'POST', body: { token: g.black_token }, user: 'alice' });
  await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: g.white_token, move: 'e2e4' } });
  await rest(`/${g.game_id}/focus`, { method: 'POST', body: { token: g.black_token, blurs: 2, away_ms: 3000 } });
  await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: g.black_token, move: 'e7e5' } });
  assert.equal((await rest(`/admin/anticheat/${g.game_id}`, { user: 'boss' })).data.error, 'fair_view_off');
  assert.equal((await rest(`/admin/anticheat/${g.game_id}`, { user: 'alice' })).status, 403);
  const seen = (await rest(`/admin/anticheat/${g.game_id}`, { user: 'helper' })).data;
  assert.equal(seen.status, 'ongoing');
  assert.equal(seen.live.times.length, 2);
  assert.deepEqual(seen.live.focus.black, { blurs: 2, away_ms: 3000 });
  assert.deepEqual(seen.live.focus.white, { blurs: 0, away_ms: 0 });
  // Once it ends the player who is an admin sees it too.
  await rest(`/${g.game_id}/resign`, { method: 'POST', body: { token: g.white_token } });
  assert.equal((await rest(`/admin/anticheat/${g.game_id}`, { user: 'boss' })).status, 200);
  // With the rule on (asked for, or the site default), during play as well.
  const { data: h } = await rest('', { method: 'POST', body: { me: 'black', fair_view: true }, user: 'boss' });
  assert.equal(h.fair_view, true);
  assert.equal((await rest(`/admin/anticheat/${h.game_id}`, { user: 'boss' })).status, 200);
  assert.equal((await rest('', { method: 'POST', body: { fair_view: 'yes' } })).data.error, 'invalid_fair_view');
  await rest('/admin/settings', { method: 'POST', body: { key: 'anticheat_fair_view', value: true }, user: 'boss' });
  assert.deepEqual((await rest('/defaults')).data, { fair_view: true });
  assert.equal((await rest('', { method: 'POST', body: { me: 'white' }, user: 'boss' })).data.fair_view, true);
  await rest('/admin/settings', { method: 'POST', body: { key: 'anticheat_fair_view', value: null }, user: 'boss' });
  WEB_ADMINS.delete('helper');
});

test('an account can keep its games out of the recent feed; guest games stay in', async () => {
  const g = await foolsMate();
  const { data: guest } = await rest('', { method: 'POST', body: {} });
  for (const [move, token] of [['f2f3', guest.white_token], ['e7e5', guest.black_token]]) await rest(`/${guest.game_id}/move`, { method: 'POST', body: { token, move } });
  await rest(`/${guest.game_id}/resign`, { method: 'POST', body: { token: guest.white_token } });
  const recent = async () => (await rest('/recent?limit=50')).data.games.map((x) => x.game_id);
  assert.ok((await recent()).includes(g.game_id));

  assert.equal((await rest('/privacy')).status, 401);
  assert.equal((await rest('/privacy', { user: 'bob' })).data.hidden, false);
  const noCsrf = await fetch(`${base}/api/games/privacy`, { method: 'POST', headers: { Cookie: `chess_sid=${SIDS.bob}` }, body: '{"hidden":true}' });
  assert.equal(noCsrf.status, 403);
  assert.equal((await rest('/privacy', { method: 'POST', body: { hidden: true }, user: 'bob' })).data.hidden, true);
  assert.equal((await rest('/privacy', { user: 'bob' })).data.hidden, true);
  const hidden = await recent();
  assert.ok(!hidden.includes(g.game_id));
  assert.ok(hidden.includes(guest.game_id));

  await rest('/privacy', { method: 'POST', body: { hidden: false }, user: 'bob' });
  assert.ok((await recent()).includes(g.game_id));
});
