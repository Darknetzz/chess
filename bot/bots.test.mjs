// Bot accounts, the bots ladder, the ranked-game login gate and casual requests: run with `node --test bot/*.test.mjs`.
// Starts bot/server.mjs on a temp DATA_DIR against a stub of the web app's auth.php (API key or session cookie -> account).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEYS = { robo: `ck_${'r'.repeat(43)}`, robo2: `ck_${'q'.repeat(43)}`, alice: `ck_${'a'.repeat(43)}`, down: `ck_${'d'.repeat(43)}` }; // down: the web app fails to look it up
const SIDS = { alice: 'sidalice0123456789', bob: 'sidbob00123456789', carol: 'sidcarol123456789' };
const BOTS = new Set(['robo', 'robo2']);
const MCP_TOKEN = 'test-mcp-token';
const SERVER = fileURLToPath(new URL('./server.mjs', import.meta.url));

const webApp = http.createServer((req, res) => {
  const key = req.headers['x-api-key'];
  const sid = /chess_sid=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  let user = null;
  if (key === KEYS.down) return res.writeHead(500).end();
  if (key) {
    user = Object.keys(KEYS).find((u) => KEYS[u] === key) || null;
    if (!user) return res.writeHead(401, { 'Content-Type': 'application/json' }).end('{"error":"Invalid API key"}');
  } else if (sid) user = Object.keys(SIDS).find((u) => SIDS[u] === sid) || null;
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ user: user && { username: user, bot: BOTS.has(user) } }));
});

let dir, base, proc;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'chess-bots-'));
  await new Promise((r) => webApp.listen(0, '127.0.0.1', r));
  const port = 40000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dir, MCP_TOKEN, MCP_LIBRARY_KEY: '', BOT_CREATE_PER_HOUR: '200',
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

/** REST call as a browser session (user), a key holder (key) or a guest. */
const rest = (path, { method = 'GET', body, user, key, token } = {}) =>
  fetch(`${base}/api/games${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(user ? { Cookie: `chess_sid=${SIDS[user]}`, 'X-Requested-With': 'chess' } : {}),
      ...(key ? { 'X-Api-Key': KEYS[key] } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body && JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, data: await r.json() }));

let rpcId = 0;
async function tool(name, args, key) {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MCP_TOKEN}`, 'MCP-Protocol-Version': '2025-06-18', ...(key ? { 'X-Api-Key': KEYS[key] } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await r.json();
  assert.ok(body.result, `no result: ${JSON.stringify(body)}`);
  return { s: body.result.structuredContent, isError: body.result.isError, text: body.result.content[0].text };
}

const MATE = ['f2f3', 'e7e5', 'g2g4', 'd8h4']; // fool's mate: black wins
async function play(id, tokens, moves = MATE, opts = {}) {
  for (const [i, move] of moves.entries()) {
    const r = await rest(`/${id}/move`, { method: 'POST', body: { token: i % 2 ? tokens.b : tokens.w, move }, ...(opts[i % 2 ? 'b' : 'w'] || {}) });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
}
const ladder = async (kind) => (await rest(`/leaderboard?kind=${kind}`)).data.players;

test('a ranked game needs accounts: a guest is refused until it logs in; guests cannot create ranked games', async () => {
  const { data: g } = await rest('', { method: 'POST', body: { me: 'white', rated: true }, user: 'alice' });
  assert.equal(g.login_required, true);
  assert.equal(g.host, 'white');
  await play(g.game_id, { w: g.white_token }, ['e2e4']);
  const refused = await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: g.black_token, move: 'e7e5' } });
  assert.equal(refused.status, 403);
  assert.equal(refused.data.error, 'account_required');
  await rest(`/${g.game_id}/claim`, { method: 'POST', body: { token: g.black_token }, user: 'bob' });
  assert.equal((await rest(`/${g.game_id}/move`, { method: 'POST', body: { token: g.black_token, move: 'e7e5' } })).status, 200);

  const guest = await rest('', { method: 'POST', body: { me: 'white', rated: true } });
  assert.equal(guest.data.error, 'account_required');
  const casualDefault = await rest('', { method: 'POST', body: { me: 'white' } });
  assert.equal(casualDefault.data.rated, false);
});

test('casual requests: the guest asks, the host declines (no second ask) or accepts; the host may switch; not after the first move', async () => {
  const mk = async () => (await rest('', { method: 'POST', body: { me: 'white', rated: true }, user: 'alice' })).data;
  const g = await mk();
  const req1 = await rest(`/${g.game_id}/casual`, { method: 'POST', body: { token: g.black_token, action: 'request' } });
  assert.equal(req1.data.offers.casual, 'black');
  const dec = await rest(`/${g.game_id}/casual`, { method: 'POST', body: { token: g.white_token, action: 'decline' } });
  assert.equal(dec.data.offers.casual, null);
  assert.equal(dec.data.rated, true);
  assert.equal((await rest(`/${g.game_id}/casual`, { method: 'POST', body: { token: g.black_token, action: 'request' } })).data.error, 'declined');

  const h = await mk();
  await rest(`/${h.game_id}/casual`, { method: 'POST', body: { token: h.black_token, action: 'request' } });
  const acc = await rest(`/${h.game_id}/casual`, { method: 'POST', body: { token: h.white_token, action: 'accept' } });
  assert.deepEqual([acc.data.rated, acc.data.unrated, acc.data.login_required], [false, 'casual', false]);
  await play(h.game_id, { w: h.white_token, b: h.black_token }); // the guest plays now

  const k = await mk();
  assert.equal((await rest(`/${k.game_id}/casual`, { method: 'POST', body: { token: k.black_token, action: 'switch' } })).data.error, 'not_host');
  assert.equal((await rest(`/${k.game_id}/casual`, { method: 'POST', body: { token: k.white_token, action: 'switch' } })).data.rated, false);

  const m = await mk();
  await play(m.game_id, { w: m.white_token }, ['e2e4']);
  assert.equal((await rest(`/${m.game_id}/casual`, { method: 'POST', body: { token: m.white_token, action: 'switch' } })).data.error, 'already_started');
});

test('a bot account plays by API key: rated on the bots ladder only; a human key is refused', async () => {
  const { data: g } = await rest('', { method: 'POST', body: { me: 'white', rated: true }, user: 'carol' });
  // The bot's first request with its key ties black to it.
  const seen = await rest(`/${g.game_id}`, { token: g.black_token, key: 'robo' });
  assert.deepEqual([seen.data.players.black.user, seen.data.players.black.bot, seen.data.unrated], ['robo', true, null]);
  await play(g.game_id, { w: g.white_token, b: g.black_token }, MATE, { b: { key: 'robo' } });

  const bots = await ladder('bots');
  assert.deepEqual(bots.map((p) => [p.user, p.rating, p.bot]), [['robo', 1216, true], ['carol', 1184, false]]);
  assert.equal((await ladder('overall')).some((p) => p.user === 'carol' || p.user === 'robo'), false);
  const carol = (await rest('/stats?user=carol')).data;
  assert.equal(carol.bots.losses, 1);
  assert.equal(carol.recent[0].opponent.bot, true);
  assert.equal(carol.ratings.bots.rating, 1184);
  assert.equal((await rest('/stats?user=robo')).data.bot, true);
  // The full game list: every finished game, from the account's side.
  const hist = (await rest('/history?user=carol')).data;
  assert.equal(hist.total, carol.total.games);
  assert.equal(hist.games.length, hist.total);
  assert.deepEqual(hist.games[0], carol.recent[0]);
  assert.deepEqual([hist.games[0].color, hist.games[0].outcome, hist.games[0].kind, hist.games[0].ply], ['white', 'loss', 'bots', MATE.length]);
  assert.equal((await rest('/history?user=no%20such')).data.error, 'invalid_user');

  const { data: h } = await rest('', { method: 'POST', body: { me: 'white', rated: true }, user: 'carol' });
  const human = await rest(`/${h.game_id}/claim`, { method: 'POST', body: { token: h.black_token }, key: 'alice' });
  assert.equal(human.data.error, 'not_a_bot');
});

test('MCP: an agent with a bot key plays ranked as the bot; without one it gets casual games or asks for one', async () => {
  const c = await tool('create_game', { human_side: 'white' }, 'robo');
  assert.equal(c.isError, false, c.text);
  assert.deepEqual([c.s.rated, c.s.players.black.user, c.s.players.black.bot], [true, 'robo', true]);

  const plain = await tool('create_game', { human_side: 'white' });
  assert.equal(plain.s.rated, false);
  const ranked = await tool('create_game', { human_side: 'white', rated: true }); // the agent's own side would have no account
  assert.equal(ranked.isError, true);
  assert.match(ranked.text, /account_required/);

  // A user's ranked game, joined by a keyless agent: refused, so it asks for casual; the user accepts.
  const { data: g } = await rest('', { method: 'POST', body: { me: 'white', rated: true }, user: 'alice' });
  await play(g.game_id, { w: g.white_token }, ['e2e4']);
  const no = await tool('make_move', { token: g.black_token, move: 'e7e5' });
  assert.equal(no.isError, true);
  assert.match(no.text, /account_required/);
  const { data: g2 } = await rest('', { method: 'POST', body: { me: 'white', rated: true }, user: 'alice' });
  const ask = await tool('casual', { token: g2.black_token, action: 'request' });
  assert.equal(ask.s.offers.casual, 'black');
  await rest(`/${g2.game_id}/casual`, { method: 'POST', body: { token: g2.white_token, action: 'accept' } });
  await play(g2.game_id, { w: g2.white_token }, ['e2e4']);
  assert.equal((await tool('make_move', { token: g2.black_token, move: 'e7e5' })).isError, false);
});

test('MCP agent_side: two agents, each under its own bot account', async () => {
  const c = await tool('create_game', { agent_side: 'white', white_name: 'Claude', black_name: 'GPT' }, 'robo');
  assert.equal(c.isError, false, c.text);
  assert.deepEqual([c.s.agent_side, c.s.other_side, c.s.white_token, c.s.black_token], ['white', 'black', c.s.token, undefined]);
  assert.deepEqual([c.s.players.white.user, c.s.players.black.user, c.s.rated], ['robo', null, true]);
  const b = await tool('get_board', { token: c.s.other_token }, 'robo2');
  assert.deepEqual([b.s.you, b.s.players.black.user, b.s.players.black.bot, b.s.players.black.name], ['black', 'robo2', true, 'GPT']);
  assert.equal((await tool('create_game', { agent_side: 'white', human_side: 'black' }, 'robo')).isError, true);
});

test("MCP: a person's API key still works (no binding, no error)", async () => {
  const c = await tool('create_game', { human_side: 'white' }, 'alice');
  assert.equal(c.isError, false, c.text);
  assert.deepEqual([c.s.rated, c.s.players.black.user], [false, null]);
  const b = await tool('get_board', { token: c.s.token }, 'alice');
  assert.equal(b.isError, false, b.text);
  assert.equal(b.s.players.black.user, null);
});

test('a key the web app cannot look up is a 503 auth_unavailable, not account_required; casual games still play', async () => {
  const rest503 = await rest('', { method: 'POST', body: { me: 'white', rated: true }, key: 'down' });
  assert.deepEqual([rest503.status, rest503.data.error], [503, 'auth_unavailable']);
  const mcp = await tool('create_game', { human_side: 'white', rated: true }, 'down');
  assert.equal(mcp.isError, true);
  assert.match(mcp.text, /auth_unavailable/);

  const { data: g } = await rest('', { method: 'POST', body: { me: 'white' } });
  await play(g.game_id, { w: g.white_token }, ['e2e4']);
  const moved = await tool('make_move', { token: g.black_token, move: 'e7e5' }, 'down');
  assert.equal(moved.isError, false, moved.text);
  await play(g.game_id, { w: g.white_token, b: g.black_token }, ['g1f3', 'b8c6'], { b: { key: 'down' } });
});
