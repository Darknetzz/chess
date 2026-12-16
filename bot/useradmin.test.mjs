// MCP admin tools: web-app user / API key admin (forwarded to a stub of api/admin.php with the caller's key) and pause_game.
// Run with `node --test bot/*.test.mjs`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const KEYS = { alice: `ck_${'a'.repeat(43)}`, boss: `ck_${'c'.repeat(43)}` };
const MCP_TOKEN = 'test-mcp-token-0123456789';
const SERVER = fileURLToPath(new URL('./server.mjs', import.meta.url));
const USER_TOOLS = ['admin_list_users', 'admin_get_user', 'admin_create_user', 'admin_update_user', 'admin_api_keys'];

// Stub web app: auth.php?a=me by key, and admin.php for boss's key only (as the real one: admin accounts only).
const users = [
  { id: 1, username: 'boss', name: null, admin: 'env', bot: false, banned_at: null, ban_reason: null, keys: [{ id: 1, label: 'Key', prefix: 'ck_cccc', created_at: 1, last_used: null }] },
  { id: 2, username: 'alice', name: 'Alice', admin: null, bot: false, banned_at: null, ban_reason: null, keys: [] },
];
const calls = []; // [action, body, headers]
let nextKey = 10;
const json = (res, status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
const view = (u) => ({ ...u, avatar: 0 });

const webApp = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const key = req.headers['x-api-key'];
  const who = key ? Object.keys(KEYS).find((u) => KEYS[u] === key) : null;
  if (key && !who) return json(res, 401, { error: 'Invalid API key' });
  if (url.pathname === '/api/auth.php') return json(res, 200, { user: who && { username: who, admin: who === 'boss' } });
  if (url.pathname !== '/api/admin.php') return json(res, 404, { error: 'nope' });
  if (who !== 'boss') return json(res, 403, { error: 'Not an admin' });
  let raw = '';
  for await (const c of req) raw += c;
  const body = raw ? JSON.parse(raw) : undefined;
  const a = url.searchParams.get('a');
  calls.push([a, body, req.headers]);
  if (req.method === 'POST' && req.headers['x-requested-with'] !== 'chess') return json(res, 403, { error: 'Missing CSRF header' });
  const target = () => users.find((u) => u.id === body.id);
  switch (a) {
    case 'users':
      return json(res, 200, { admin: 'boss', users: users.map((u) => ({ ...view(u), keys: undefined, api_keys: u.keys.length, saved_games: 0, created_at: 1, last_seen: null })) });
    case 'user': {
      const u = users.find((x) => String(x.id) === url.searchParams.get('id') || x.username === url.searchParams.get('u'));
      return u ? json(res, 200, view(u)) : json(res, 404, { error: 'No such user' });
    }
    case 'create': {
      const u = { id: users.length + 1, username: body.username, name: null, admin: body.admin ? 'granted' : null, bot: false, banned_at: null, ban_reason: null, keys: [] };
      users.push(u);
      return json(res, 200, { ok: true, id: u.id });
    }
    case 'name': target().name = body.name || null; return json(res, 200, { ok: true });
    case 'bot': target().bot = body.bot; return json(res, 200, { ok: true });
    case 'admin': target().admin = body.admin ? 'granted' : null; return json(res, 200, { ok: true });
    case 'password': case 'logout': return json(res, 200, { ok: true });
    case 'ban':
      if (body.banned && target().admin) return json(res, 409, { error: 'Take away admin rights before banning' });
      Object.assign(target(), { banned_at: body.banned ? 1700000000 : null, ban_reason: body.reason ?? null });
      return json(res, 200, { ok: true });
    case 'key_create': {
      const k = { id: nextKey++, label: body.label || 'Key', prefix: 'ck_new', created_at: 2, last_used: null };
      target().keys.push(k);
      return json(res, 200, { key: `ck_${'n'.repeat(43)}`, keys: target().keys });
    }
    case 'key_rotate': return json(res, 200, { key: `ck_${'r'.repeat(43)}`, keys: target().keys });
    case 'key_revoke':
      target().keys = target().keys.filter((k) => k.id !== body.key_id);
      return json(res, 200, { keys: target().keys });
    default:
      return json(res, 404, { error: 'Unknown action' });
  }
});

let dir, base, proc;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'chess-uadmin-'));
  await new Promise((r) => webApp.listen(0, '127.0.0.1', r));
  const port = 40000 + Math.floor(Math.random() * 20000);
  base = `http://127.0.0.1:${port}`;
  proc = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, PORT: String(port), DATA_DIR: dir, ADMIN_USERS: 'Boss', MCP_TOKEN, MCP_LIBRARY_KEY: KEYS.boss, // the default key is an admin's
      LIBRARY_API_URL: `http://127.0.0.1:${webApp.address().port}`, BOT_ENGINE_MAX_PROCS: '1', BOT_ANALYSIS_MAX_PROCS: '0', ANTICHEAT_MAX_PROCS: '0',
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

let rpcId = 0;
const mcp = async (method, params, key) => {
  const r = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${MCP_TOKEN}`, 'MCP-Protocol-Version': '2025-06-18', ...(key ? { 'X-Api-Key': key } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
  return (await r.json()).result;
};
const names = async (key) => (await mcp('tools/list', {}, key)).tools.map((t) => t.name);
const tool = async (name, args, key) => {
  const r = await mcp('tools/call', { name, arguments: args }, key);
  return { s: r.structuredContent, isError: r.isError, text: r.content[0].text };
};

test('user admin tools need an admin key sent by the caller; the default key is not enough', async () => {
  const dflt = await names();
  assert.ok(dflt.includes('pause_game')); // the default key is an admin's: game admin tools are there
  for (const t of USER_TOOLS) assert.ok(!dflt.includes(t), t);
  assert.ok(!(await names(KEYS.alice)).includes('admin_list_users'));
  assert.ok(!(await names(KEYS.alice)).includes('pause_game'));
  for (const t of USER_TOOLS) assert.ok((await names(KEYS.boss)).includes(t), t);

  const before = calls.length;
  for (const key of [undefined, KEYS.alice]) {
    const r = await tool('admin_list_users', {}, key);
    assert.equal(r.isError, true);
    assert.equal(r.s.error, 'not_admin');
  }
  assert.equal(calls.length, before, 'nothing reached the web app');
});

test('list, get and create users through the web app with the caller\'s key', async () => {
  const list = await tool('admin_list_users', { query: 'ali' }, KEYS.boss);
  assert.equal(list.isError, false, list.text);
  assert.deepEqual(list.s.users.map((u) => u.username), ['alice']);
  assert.equal((await tool('admin_list_users', { admin: true }, KEYS.boss)).s.users[0].username, 'boss');

  const [, , headers] = calls.at(-1);
  assert.equal(headers['x-api-key'], KEYS.boss);

  const got = await tool('admin_get_user', { user: 'boss' }, KEYS.boss);
  assert.match(got.text, /key #1 "Key"/);
  assert.equal((await tool('admin_get_user', { user: 2 }, KEYS.boss)).s.username, 'alice');
  assert.equal((await tool('admin_get_user', { user: 'nobody' }, KEYS.boss)).s.error, 'not_found');

  const made = await tool('admin_create_user', { username: 'carol', password: 'longenough' }, KEYS.boss);
  assert.equal(made.isError, false, made.text);
  assert.equal(made.s.username, 'carol');
  const create = calls.findLast(([a]) => a === 'create');
  assert.deepEqual(create[1], { username: 'carol', password: 'longenough', admin: false });
  assert.equal(create[2]['x-requested-with'], 'chess');
});

test('update applies changes in order and reports what was applied on an error', async () => {
  const ok = await tool('admin_update_user', { user: 'carol', name: 'Carol', bot: true, logout: true }, KEYS.boss);
  assert.equal(ok.isError, false, ok.text);
  assert.deepEqual(ok.s.applied, ['name', 'bot', 'logout']);
  assert.equal(ok.s.user.name, 'Carol');

  // admin is granted, then the ban is refused (admins can't be banned): the grant stays and the error says so.
  const bad = await tool('admin_update_user', { user: 'carol', admin: true, banned: true, ban_reason: 'x' }, KEYS.boss);
  assert.equal(bad.isError, true);
  assert.equal(bad.s.error, 'conflict');
  assert.match(bad.text, /while changing "banned"; already applied: admin/);

  assert.equal((await tool('admin_update_user', { user: 'carol' }, KEYS.boss)).s.error, 'nothing_to_change');
  assert.equal((await tool('admin_update_user', { user: 'carol', ban_reason: 'x' }, KEYS.boss)).isError, true);

  const ban = await tool('admin_update_user', { user: 'alice', banned: true, ban_reason: 'spam' }, KEYS.boss);
  assert.equal(ban.isError, false, ban.text);
  assert.deepEqual(calls.findLast(([a]) => a === 'ban')[1], { id: 2, banned: true, reason: 'spam' });
  assert.match(ban.text, /BANNED .*: spam/);
  await tool('admin_update_user', { user: 'alice', banned: false }, KEYS.boss);
});

test('API keys: create shows the key once, rotate and revoke need key_id', async () => {
  const c = await tool('admin_api_keys', { user: 'carol', action: 'create', label: 'Bot' }, KEYS.boss);
  assert.equal(c.isError, false, c.text);
  assert.equal(c.s.key, `ck_${'n'.repeat(43)}`);
  assert.match(c.text, /shown once/);
  const id = c.s.keys[0].id;
  assert.equal((await tool('admin_api_keys', { user: 'carol', action: 'rotate' }, KEYS.boss)).isError, true);
  assert.equal((await tool('admin_api_keys', { user: 'carol', action: 'rotate', key_id: id }, KEYS.boss)).s.key, `ck_${'r'.repeat(43)}`);
  const r = await tool('admin_api_keys', { user: 'carol', action: 'revoke', key_id: id }, KEYS.boss);
  assert.deepEqual(r.s.keys, []);
  assert.equal(r.s.key, undefined);
});

test('pause_game pauses and resumes a game; moves wait meanwhile', async () => {
  const { s: g } = await tool('create_game', { human_side: 'black' }); // agent plays white
  await tool('make_move', { token: g.token, move: 'e2e4' }); // not both connected yet: still fine to move first
  assert.equal((await tool('pause_game', { game_id: g.game_id, paused: true }, KEYS.alice)).s.error, 'not_admin');

  const p = await tool('pause_game', { game_id: g.game_id, paused: true }, KEYS.boss);
  assert.equal(p.isError, false, p.text);
  assert.equal(p.s.paused.by, 'boss (MCP)');
  assert.match(p.text, /PAUSED/);
  assert.equal((await tool('pause_game', { game_id: g.game_id, paused: true }, KEYS.boss)).s.error, 'already_paused');
  assert.equal((await tool('takeback', { token: g.token, action: 'request' })).s.error, 'paused');

  const r = await tool('pause_game', { game_id: g.game_id, paused: false }, KEYS.boss);
  assert.equal(r.isError, false, r.text);
  assert.equal(r.s.paused, null);
});
