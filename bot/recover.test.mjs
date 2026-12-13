// Token recovery (recover_token / POST /api/games/{id}/recover): run with `node --test bot/*.test.mjs`.
// Starts bot/server.mjs on a temp DATA_DIR against a stub of the web app's auth.php, and restarts it to check persistence.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEYS = { alice: `ck_${'a'.repeat(43)}`, bob: `ck_${'b'.repeat(43)}`, boss: `ck_${'c'.repeat(43)}` };
const SIDS = { alice: 'sidalice0123456789' };
const MCP_TOKEN = 'test-mcp-token';
const SERVER = fileURLToPath(new URL('./server.mjs', import.meta.url));

// Stub web app: GET /api/auth.php?a=me answers by X-Api-Key or chess_sid cookie.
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

let dir, port, base, proc;

async function startBot() {
  port = 40000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dir, MCP_TOKEN, MCP_LIBRARY_KEY: KEYS.alice, ADMIN_USERS: 'Boss',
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
}

async function stopBot() {
  const done = new Promise((r) => proc.once('exit', r));
  proc.kill('SIGTERM');
  await done;
}

let rpcId = 0;
/** tools/call over /mcp; key = X-Api-Key header (default: none, i.e. the server's MCP_LIBRARY_KEY). */
async function tool(name, args, key) {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MCP_TOKEN}`, 'MCP-Protocol-Version': '2025-06-18', ...(key ? { 'X-Api-Key': key } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await r.json();
  assert.ok(body.result, `no result: ${JSON.stringify(body)}`);
  return { s: body.result.structuredContent, isError: body.result.isError, text: body.result.content[0].text };
}

const rest = (path, { method = 'GET', body, headers = {} } = {}) =>
  fetch(`${base}/api/games${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, data: await r.json() }));

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'chess-recover-'));
  await new Promise((r) => webApp.listen(0, '127.0.0.1', r));
  await startBot();
});

after(async () => {
  await stopBot();
  webApp.close();
  rmSync(dir, { recursive: true, force: true });
});

test('creator recovers a token over MCP; the old token stops working, offers are dropped', async () => {
  const { s: game } = await tool('create_game', { human_side: 'white' }); // agent plays black, account = server default key (alice)
  const id = game.game_id;
  const oldToken = game.token;
  assert.equal((await tool('draw', { token: oldToken, action: 'offer' })).s.offers.draw, 'black');

  const list = await tool('list_games', {});
  assert.equal(list.s.games.find((g) => g.game_id === id)?.recoverable, true);

  const both = await tool('recover_token', { game_id: id });
  assert.equal(both.isError, true);
  assert.equal(both.s.error, 'side_required');

  const rec = await tool('recover_token', { game_id: id, side: 'black' });
  assert.equal(rec.isError, false, rec.text);
  assert.equal(rec.s.you, 'black');
  assert.ok(rec.s.token && rec.s.token !== oldToken);
  assert.equal(rec.s.offers?.draw ?? null, null);
  assert.equal(rec.s.players.black.connected, false);

  assert.equal((await tool('get_board', { game_id: id, token: oldToken })).s.error, 'invalid_token');
  const board = await tool('get_board', { game_id: id, token: rec.s.token });
  assert.equal(board.s.you, 'black');
});

test('non-creator is refused; admin may recover; finished games are refused', async () => {
  const { s: game } = await tool('create_game', {}); // alice controls both sides
  const id = game.game_id;

  const bob = await tool('recover_token', { game_id: id, side: 'white' }, KEYS.bob);
  assert.equal(bob.isError, true);
  assert.equal(bob.s.error, 'not_creator');
  assert.notEqual((await tool('list_games', {}, KEYS.bob)).s.games.find((g) => g.game_id === id)?.recoverable, true);

  const bad = await tool('recover_token', { game_id: id, side: 'white' }, `ck_${'z'.repeat(43)}`);
  assert.equal(bad.s.error, 'invalid_api_key');

  const boss = await tool('recover_token', { game_id: id, side: 'white' }, KEYS.boss);
  assert.equal(boss.isError, false, boss.text);

  await tool('resign', { token: game.black_token });
  const over = await tool('recover_token', { game_id: id, side: 'black' });
  assert.equal(over.s.error, 'game_over');
});

test('REST: cookie creator sees and recovers its side; guests and CSRF-less posts are refused', async () => {
  const cookie = { Cookie: `chess_sid=${SIDS.alice}` };
  const { data: game } = await rest('', { method: 'POST', body: { me: 'white' }, headers: cookie });
  const id = game.game_id;

  assert.deepEqual((await rest(`/${id}/recover`, { headers: cookie })).data.sides, ['white', 'black']);
  assert.deepEqual((await rest(`/${id}/recover`)).data.sides, []);
  assert.equal((await rest(`/${id}/recover`, { method: 'POST', body: { side: 'black' } })).status, 403); // no CSRF header
  assert.equal((await rest(`/${id}/recover`, { method: 'POST', body: { side: 'black' }, headers: { 'X-Requested-With': 'chess' } })).data.error, 'no_account');

  const r = await rest(`/${id}/recover`, { method: 'POST', body: { side: 'black' }, headers: { ...cookie, 'X-Requested-With': 'chess' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.you, 'black');
  assert.equal((await rest(`/${id}/move`, { method: 'POST', body: { token: game.black_token, move: 'e7e5' } })).status, 401);
});

test('creator survives a restart', async () => {
  const { s: game } = await tool('create_game', { human_side: 'black' });
  await stopBot();
  await startBot();
  const rec = await tool('recover_token', { game_id: game.game_id, side: 'white' });
  assert.equal(rec.isError, false, rec.text);
  assert.equal((await tool('make_move', { token: rec.s.token, move: 'e2e4' })).isError, false);
});

test('get_links: creator and admin get the unchanged join links, others are refused', async () => {
  const { s: game } = await tool('create_game', { human_side: 'white' }); // alice (default key) created it, agent plays black
  const id = game.game_id;
  const humanToken = new URL(game.human_link).hash.replace('#token=', '');

  const mine = await tool('get_links', { game_id: id });
  assert.equal(mine.isError, false, mine.text);
  assert.deepEqual(mine.s.tokens, { white: humanToken, black: game.token });
  assert.equal(mine.s.white_link, game.human_link);
  assert.ok(mine.s.watch_link.endsWith(`/?game=${id}`));
  assert.ok(mine.text.includes(game.human_link));
  // Nothing was replaced: both tokens still play, and the sides stay as they were.
  assert.equal((await tool('make_move', { token: humanToken, move: 'e2e4' })).isError, false);
  assert.equal((await tool('get_board', { token: game.token })).s.you, 'black');

  assert.equal((await tool('get_links', { game_id: id }, KEYS.bob)).s.error, 'not_creator');
  assert.deepEqual((await tool('get_links', { game_id: id }, KEYS.boss)).s.tokens, { white: humanToken, black: game.token });

  // A recovered token is the one shown afterwards.
  const rec = await tool('recover_token', { game_id: id, side: 'black' });
  assert.equal((await tool('get_links', { game_id: id })).s.tokens.black, rec.s.token);

  // REST: needs the account; the state alone never carries tokens.
  assert.equal((await rest(`/${id}/links`)).status, 401);
  assert.equal((await rest(`/${id}/links`, { headers: { 'X-Api-Key': KEYS.bob } })).status, 403);
  assert.equal((await rest(`/${id}/links`, { headers: { 'X-Api-Key': KEYS.alice } })).data.tokens.white, humanToken);
  assert.equal((await rest(`/${id}/links`, { method: 'POST', body: {} })).status, 405);
  assert.equal(JSON.stringify((await rest(`/${id}`)).data).includes(humanToken), false);
});

test('get_links: never the engine side; browser-created games too; survives a restart', async () => {
  const { s: eng } = await tool('create_game', { human_side: 'white', engine_side: 'black' });
  assert.deepEqual(Object.keys((await tool('get_links', { game_id: eng.game_id })).s.tokens), ['white']);

  const cookie = { Cookie: `chess_sid=${SIDS.alice}` };
  const { data: game } = await rest('', { method: 'POST', body: { me: 'white' }, headers: cookie });
  assert.deepEqual((await rest(`/${game.game_id}/links`, { headers: cookie })).data.tokens, { white: game.white_token, black: game.black_token });

  await stopBot();
  await startBot();
  assert.deepEqual((await tool('get_links', { game_id: game.game_id })).s.tokens, { white: game.white_token, black: game.black_token });
});

test('Playing now: a set-up game nobody is connected to is listed as waiting; a seat nobody took is not', async () => {
  const { s: both } = await tool('create_game', { white_name: 'Claude', black_name: 'GPT' });
  const { s: open } = await tool('create_game', { human_side: 'black' }); // black: an unnamed invite nobody opened
  const { data } = await rest('/live?limit=50');
  const g = data.games.find((x) => x.game_id === both.game_id);
  assert.ok(g, 'set-up game listed');
  assert.equal(g.joined, false);
  assert.deepEqual(Object.keys(g.connected).sort(), ['black', 'white']);
  assert.equal(data.games.some((x) => x.game_id === open.game_id), false);
});
