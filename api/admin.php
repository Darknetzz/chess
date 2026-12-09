<?php
declare(strict_types=1);
require __DIR__ . '/_lib.php';

// Admin page backend for web-app accounts: list users, reset passwords, delete accounts, remove pictures, revoke API keys,
// site settings. Only accounts in ADMIN_USERS (session cookie; API keys are refused). Online games are on the bot service.

if (api_key_header() !== null) fail(403, 'Use the web-app session, not an API key');
$uid = require_user();
$st = db()->prepare('SELECT username FROM users WHERE id = ?');
$st->execute([$uid]);
$admin = (string)$st->fetchColumn();
if (!is_admin($admin)) fail(403, 'Not an admin');

$action = $_GET['a'] ?? '';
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
    return [
        'registration' => registration_open(),
        'registration_env' => env_flag('REGISTRATION_OPEN', true),
        'registration_override' => $override === null ? null : $override === '1',
        'admins' => admin_users(),
    ];
}

if (method() === 'GET') {
    switch ($action) {
        case 'users':
            $rows = $pdo->query('SELECT u.id, u.username, u.created_at, u.api_key_hash IS NOT NULL AS api_key, u.avatar IS NOT NULL AS has_avatar, u.avatar_v,
                (SELECT COUNT(*) FROM games g WHERE g.user_id = u.id) AS saved_games, (SELECT MAX(updated_at) FROM games g WHERE g.user_id = u.id) AS last_saved
                FROM users u ORDER BY u.created_at DESC')->fetchAll();
            respond(['admin' => $admin, 'users' => array_map(fn($r) => [
                'id' => (int)$r['id'], 'username' => $r['username'], 'created_at' => (int)$r['created_at'], 'api_key' => (bool)$r['api_key'],
                'avatar' => $r['has_avatar'] ? (int)$r['avatar_v'] : 0, 'saved_games' => (int)$r['saved_games'],
                'last_saved' => $r['last_saved'] === null ? null : (int)$r['last_saved'], 'admin' => is_admin($r['username']),
            ], $rows)]);
        case 'settings':
            respond(settings_view());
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
        $pw = $in['password'] ?? null;
        if (!is_string($pw) || strlen($pw) < 8 || strlen($pw) > 1024) fail(400, 'Password must be at least 8 characters');
        $pdo->prepare('UPDATE users SET pass_hash = ?, sess_v = sess_v + 1 WHERE id = ?')->execute([hash_password($pw), $u['id']]);
        if ((int)$u['id'] === $uid) login_session($uid); // keep the admin's own session
        respond(['ok' => true]);

    case 'logout':
        $u = target($in, $uid, true);
        $pdo->prepare('UPDATE users SET sess_v = sess_v + 1 WHERE id = ?')->execute([$u['id']]);
        respond(['ok' => true]);

    // Delete the account, its settings, picture and saved games. Its online games stay (the opponents played them);
    // the username can't be registered again.
    case 'delete':
        $u = target($in, $uid, true);
        $pdo->exec('BEGIN IMMEDIATE');
        $pdo->prepare('INSERT INTO deleted_users (username, deleted_at) VALUES (?, ?) ON CONFLICT(username) DO NOTHING')->execute([$u['username'], time()]);
        $pdo->prepare('DELETE FROM users WHERE id = ?')->execute([$u['id']]);
        $pdo->exec('COMMIT');
        respond(['ok' => true]);

    case 'avatar':
        $u = target($in, $uid);
        $pdo->prepare('UPDATE users SET avatar = NULL, avatar_type = NULL, avatar_v = avatar_v + 1 WHERE id = ?')->execute([$u['id']]);
        respond(['ok' => true]);

    case 'apikey':
        $u = target($in, $uid);
        $pdo->prepare('UPDATE users SET api_key_hash = NULL WHERE id = ?')->execute([$u['id']]);
        respond(['ok' => true]);

    // {registration: true | false | null}; null = follow REGISTRATION_OPEN again.
    case 'settings':
        if (array_key_exists('registration', $in)) {
            $v = $in['registration'];
            if ($v === null) $pdo->prepare('DELETE FROM site_settings WHERE key = ?')->execute(['registration']);
            elseif (is_bool($v)) $pdo->prepare('INSERT INTO site_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
                ->execute(['registration', $v ? '1' : '0']);
            else fail(400, 'registration must be true, false or null');
        }
        respond(settings_view());

    default:
        fail(404, 'Unknown action');
}
