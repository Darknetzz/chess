<?php
declare(strict_types=1);
require __DIR__ . '/_lib.php';

// Admin page backend for web-app accounts: list, create, ban and delete users, passwords, admin rights, pictures, API keys,
// site settings and the audit log. Admins only (ADMIN_USERS or users.is_admin): the session cookie, or an admin account's
// API key (X-Api-Key; the bot service's MCP admin tools forward the caller's key). Keys can't delete accounts or touch prefs.
// Online games and the bot service's settings are on the bot service (/api/games/admin/*).

$viaKey = api_key_header() !== null;
$uid = $viaKey ? api_key_owner() : require_user();
$st = db()->prepare('SELECT username FROM users WHERE id = ?');
$st->execute([$uid]);
$adminName = (string)$st->fetchColumn();
if (!is_admin($adminName)) fail(403, 'Not an admin');
$admin = $viaKey ? "$adminName (API key)" : $adminName; // audit label

$action = $_GET['a'] ?? '';
if ($viaKey && in_array($action, ['prefs', 'delete'], true)) fail(403, 'Not with an API key: use the admin page');
$pdo = db();

/** Target account of a write: {id} in the body. Admins can't remove or lock out themselves here. */
function target(array $in, int $self, bool $notSelf = false): array
{
    $id = $in['id'] ?? null;
    if (!is_int($id)) fail(400, 'Invalid id');
    $st = db()->prepare('SELECT id, username FROM users WHERE id = ?');
    $st->execute([$id]);
    $row = $st->fetch() ?: fail(404, 'No such user');
    if ($notSelf && $id === $self) fail(409, 'Not on your own account');
    return $row;
}

function settings_view(): array
{
    $override = site_setting('registration');
    $granted = db()->query('SELECT username FROM users WHERE is_admin = 1 AND banned_at IS NULL ORDER BY username')->fetchAll(PDO::FETCH_COLUMN);
    return [
        'registration' => registration_open(),
        'registration_env' => env_flag('REGISTRATION_OPEN', true),
        'registration_override' => $override === null ? null : $override === '1',
        'admins_env' => admin_users(),
        'admins_granted' => $granted,
    ];
}

/** Account as the Edit dialog shows it (admin, banned_at, ban_reason: for its Account actions). */
function user_view(array $r): array
{
    $settings = json_decode((string)$r['settings'], true);
    $name = is_array($settings) && is_string($settings['playerName'] ?? null) && trim($settings['playerName']) !== '' ? trim($settings['playerName']) : null;
    return ['id' => (int)$r['id'], 'username' => $r['username'], 'name' => $name, 'avatar' => $r['has_avatar'] ? (int)$r['avatar_v'] : 0,
        'bot' => (int)$r['is_bot'] === 1, 'keys' => api_keys((int)$r['id']),
        'admin' => in_array(strtolower($r['username']), admin_users(), true) ? 'env' : ((int)$r['is_admin'] === 1 ? 'granted' : null),
        'banned_at' => $r['banned_at'] === null ? null : (int)$r['banned_at'], 'ban_reason' => $r['ban_reason']];
}

function password_field(array $in): string
{
    $pw = $in['password'] ?? null;
    if (!is_string($pw) || strlen($pw) < 8 || strlen($pw) > 1024) fail(400, 'Password must be at least 8 characters');
    return $pw;
}

if (method() === 'GET') {
    switch ($action) {
        case 'users':
            $rows = $pdo->query('SELECT u.id, u.username, CASE WHEN json_valid(u.settings) THEN json_extract(u.settings, \'$.playerName\') END AS display_name, u.created_at, u.last_seen, (SELECT COUNT(*) FROM api_keys k WHERE k.user_id = u.id) AS api_keys, u.avatar IS NOT NULL AS has_avatar, u.avatar_v,
                u.is_admin, u.is_bot, u.banned_at, u.ban_reason,
                (SELECT COUNT(*) FROM games g WHERE g.user_id = u.id) AS saved_games, (SELECT MAX(updated_at) FROM games g WHERE g.user_id = u.id) AS last_saved
                FROM users u ORDER BY u.created_at DESC')->fetchAll();
            respond(['admin' => $adminName, 'users' => array_map(fn($r) => [
                'id' => (int)$r['id'], 'username' => $r['username'],
                'name' => is_string($r['display_name']) && trim($r['display_name']) !== '' ? trim($r['display_name']) : null, 'created_at' => (int)$r['created_at'],
                'last_seen' => $r['last_seen'] === null ? null : (int)$r['last_seen'], 'api_keys' => (int)$r['api_keys'],
                'avatar' => $r['has_avatar'] ? (int)$r['avatar_v'] : 0, 'saved_games' => (int)$r['saved_games'],
                'last_saved' => $r['last_saved'] === null ? null : (int)$r['last_saved'],
                'admin' => in_array(strtolower($r['username']), admin_users(), true) ? 'env' : ((int)$r['is_admin'] === 1 ? 'granted' : null),
                'banned_at' => $r['banned_at'] === null ? null : (int)$r['banned_at'], 'ban_reason' => $r['ban_reason'], 'bot' => (int)$r['is_bot'] === 1,
            ], $rows)]);
        // Audit log, newest first: ?before=<id> pages back, ?limit (max 500).
        case 'log':
            $limit = min(500, max(1, (int)($_GET['limit'] ?? 200)));
            $before = (int)($_GET['before'] ?? 0);
            $st = $pdo->prepare('SELECT id, ts, admin, action, target, detail FROM audit_log' . ($before > 0 ? ' WHERE id < :before' : '') . ' ORDER BY id DESC LIMIT ' . $limit);
            if ($before > 0) $st->bindValue(':before', $before, PDO::PARAM_INT);
            $st->execute();
            respond(['entries' => array_map(fn($r) => ['id' => (int)$r['id'], 'ts' => (int)$r['ts']] + $r, $st->fetchAll())]);
        // One account for the Edit dialog (display name, picture, bot flag, API keys).
        case 'user':
            // ?id=<id> or ?u=<username>
            $byName = isset($_GET['u']);
            $id = $byName ? (string)$_GET['u'] : filter_var($_GET['id'] ?? null, FILTER_VALIDATE_INT);
            if ($id === false || ($byName && !preg_match(USERNAME_RE, $id))) fail(400, 'Invalid id');
            $st = $pdo->prepare('SELECT id, username, settings, avatar IS NOT NULL AS has_avatar, avatar_v, is_bot, is_admin, banned_at, ban_reason FROM users WHERE ' . ($byName ? 'username' : 'id') . ' = ?');
            $st->execute([$id]);
            $r = $st->fetch() ?: fail(404, 'No such user');
            respond(user_view($r));
        case 'settings':
            respond(settings_view());
        // This admin's view preferences (filters, page lengths, sort orders); the page owns the schema.
        case 'prefs':
            $st = $pdo->prepare('SELECT admin_prefs FROM users WHERE id = ?');
            $st->execute([$uid]);
            respond(json_decode((string)$st->fetchColumn(), true) ?: new stdClass());
        default:
            fail(404, 'Unknown action');
    }
}
if (method() !== 'POST') fail(405, 'Method not allowed');
$in = body();

switch ($action) {
    // New password; every session of that account is logged out.
    case 'password':
        $u = target($in, $uid);
        $pw = password_field($in);
        $pdo->prepare('UPDATE users SET pass_hash = ?, sess_v = sess_v + 1 WHERE id = ?')->execute([hash_password($pw), $u['id']]);
        if ((int)$u['id'] === $uid && !$viaKey) login_session($uid); // keep the admin's own session
        audit($admin, 'user.password', $u['username']);
        respond(['ok' => true]);

    // New account {username, password, admin?}; works while registration is closed. A deleted name may be reused here on purpose.
    case 'create':
        $username = str_field($in, 'username', 24);
        if (!preg_match(USERNAME_RE, $username)) fail(400, 'Username: 3–24 letters, digits, _ or -');
        $pw = password_field($in);
        $makeAdmin = ($in['admin'] ?? false) === true;
        $pdo->exec('BEGIN IMMEDIATE');
        $st = $pdo->prepare('INSERT INTO users (username, pass_hash, created_at, is_admin) VALUES (?, ?, ?, ?) ON CONFLICT(username) DO NOTHING');
        $st->execute([$username, hash_password($pw), time(), $makeAdmin ? 1 : 0]);
        if ($st->rowCount() === 0) {
            $pdo->exec('ROLLBACK');
            fail(409, 'Username is taken');
        }
        $id = (int)$pdo->lastInsertId();
        $pdo->prepare('DELETE FROM deleted_users WHERE username = ?')->execute([$username]);
        $pdo->exec('COMMIT');
        audit($admin, 'user.create', $username, $makeAdmin ? 'admin' : '');
        respond(['ok' => true, 'id' => $id]);

    // {id, admin: bool}: grant or take back admin rights (not for ADMIN_USERS accounts, which always are admins).
    case 'admin':
        $u = target($in, $uid, true);
        $on = $in['admin'] ?? null;
        if (!is_bool($on)) fail(400, 'admin must be true or false');
        if (in_array(strtolower($u['username']), admin_users(), true)) fail(409, 'Admin through ADMIN_USERS: change it in the env');
        $pdo->prepare('UPDATE users SET is_admin = ? WHERE id = ?')->execute([$on ? 1 : 0, $u['id']]);
        audit($admin, $on ? 'user.admin_grant' : 'user.admin_revoke', $u['username']);
        respond(['ok' => true]);

    // {id, bot: bool}: mark or unmark a bot account (rated on the bots ladder from its next game).
    case 'bot':
        $u = target($in, $uid);
        $on = $in['bot'] ?? null;
        if (!is_bool($on)) fail(400, 'bot must be true or false');
        $pdo->prepare('UPDATE users SET is_bot = ? WHERE id = ?')->execute([$on ? 1 : 0, $u['id']]);
        audit($admin, $on ? 'user.bot' : 'user.unbot', $u['username']);
        respond(['ok' => true]);

    // {id, banned: bool, reason?}: a banned account can't log in, its sessions end and its API key stops working.
    case 'ban':
        $u = target($in, $uid, true);
        $on = $in['banned'] ?? null;
        if (!is_bool($on)) fail(400, 'banned must be true or false');
        if ($on && is_admin($u['username'])) fail(409, 'Take away admin rights before banning');
        $reason = $on ? str_field($in, 'reason', 200) : '';
        $pdo->prepare('UPDATE users SET banned_at = ?, ban_reason = ?, sess_v = sess_v + ? WHERE id = ?')
            ->execute([$on ? time() : null, $on && $reason !== '' ? $reason : null, $on ? 1 : 0, $u['id']]);
        audit($admin, $on ? 'user.ban' : 'user.unban', $u['username'], $reason);
        respond(['ok' => true]);

    case 'logout':
        $u = target($in, $uid, true);
        $pdo->prepare('UPDATE users SET sess_v = sess_v + 1 WHERE id = ?')->execute([$u['id']]);
        audit($admin, 'user.logout', $u['username']);
        respond(['ok' => true]);

    // Delete the account, its settings, picture and saved games. Its online games stay (the opponents played them);
    // the username can't be registered again.
    case 'delete':
        $u = target($in, $uid, true);
        $pdo->exec('BEGIN IMMEDIATE');
        $pdo->prepare('INSERT INTO deleted_users (username, deleted_at) VALUES (?, ?) ON CONFLICT(username) DO NOTHING')->execute([$u['username'], time()]);
        $pdo->prepare('DELETE FROM users WHERE id = ?')->execute([$u['id']]);
        $pdo->exec('COMMIT');
        audit($admin, 'user.delete', $u['username']);
        respond(['ok' => true]);

    // {id, name}: set the account's display name (settings.playerName); '' = show the username. Applies to games started from now on.
    case 'name':
        $u = target($in, $uid);
        $name = display_name($in['name'] ?? null);
        display_name_set((int)$u['id'], $name);
        audit($admin, 'user.name', $u['username'], $name === '' ? '(cleared)' : $name);
        respond(['ok' => true, 'name' => $name === '' ? null : $name]);

    // {id, avatar?: base64}: set the picture (shrunk in the browser first), or remove it without avatar.
    case 'avatar':
        $u = target($in, $uid);
        if (array_key_exists('avatar', $in)) {
            avatar_store((int)$u['id'], $in['avatar']);
            audit($admin, 'user.avatar_set', $u['username']);
        } else {
            avatar_clear((int)$u['id']);
            audit($admin, 'user.avatar_remove', $u['username']);
        }
        $st = $pdo->prepare('SELECT avatar_v, avatar IS NOT NULL AS has_avatar FROM users WHERE id = ?');
        $st->execute([$u['id']]);
        $a = $st->fetch();
        respond(['ok' => true, 'avatar' => $a['has_avatar'] ? (int)$a['avatar_v'] : 0]);

    // API keys of an account: {id, label?} new, {id, key_id} rotate / revoke. A new or rotated key is returned once as {key}.
    case 'key_create':
        $u = target($in, $uid);
        $label = api_key_label($in['label'] ?? null);
        $key = api_key_create((int)$u['id'], $label);
        audit($admin, 'user.apikey_create', $u['username'], $label);
        respond(['key' => $key, 'keys' => api_keys((int)$u['id'])]);
    case 'key_rotate':
        $u = target($in, $uid);
        [$key, $label] = api_key_rotate((int)$u['id'], key_id($in));
        audit($admin, 'user.apikey_rotate', $u['username'], $label);
        respond(['key' => $key, 'keys' => api_keys((int)$u['id'])]);
    case 'key_revoke':
        $u = target($in, $uid);
        $label = api_key_revoke((int)$u['id'], key_id($in));
        audit($admin, 'user.apikey_revoke', $u['username'], $label);
        respond(['keys' => api_keys((int)$u['id'])]);

    // {registration: true | false | null}; null = follow REGISTRATION_OPEN again.
    case 'settings':
        if (array_key_exists('registration', $in)) {
            $v = $in['registration'];
            if ($v === null) $pdo->prepare('DELETE FROM site_settings WHERE key = ?')->execute(['registration']);
            elseif (is_bool($v)) $pdo->prepare('INSERT INTO site_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
                ->execute(['registration', $v ? '1' : '0']);
            else fail(400, 'registration must be true, false or null');
            audit($admin, 'setting', 'REGISTRATION_OPEN', $v === null ? 'env' : ($v ? 'open' : 'closed'));
        }
        respond(settings_view());

    // Replaces this admin's view preferences: a flat object of short scalars. Not audited (personal view state).
    case 'prefs':
        if (count($in) > 64) fail(400, 'Too many preferences');
        $clean = [];
        foreach ($in as $k => $v) {
            if (!is_string($k) || !preg_match('/^[a-z][A-Za-z0-9.-]{0,39}$/', $k)) fail(400, 'Invalid preference key');
            if (!is_scalar($v) && $v !== null) fail(400, "Preference $k must be a scalar");
            if (is_string($v) && strlen($v) > 64) fail(400, "Preference $k too long");
            $clean[$k] = $v;
        }
        $pdo->prepare('UPDATE users SET admin_prefs = ? WHERE id = ?')->execute([json_encode((object)$clean), $uid]);
        respond((object)$clean);

    default:
        fail(404, 'Unknown action');
}
