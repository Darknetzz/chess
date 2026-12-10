<?php
declare(strict_types=1);
require __DIR__ . '/_lib.php';

// Public profile of an account, and its picture.
//   GET  ?u=name            {username, name, createdAt, avatar, bot}  (name: display name or null; avatar: version number, 0 = none; bot: a bot account)
//   GET  ?u=name&avatar=1   the picture itself (204 when none)
//   POST {avatar: base64}   set your own picture (session)
//   DELETE                  remove it

function own_profile(int $uid): array
{
    $st = db()->prepare('SELECT username, created_at, avatar IS NOT NULL AS has_avatar, avatar_v, is_bot, settings FROM users WHERE id = ?');
    $st->execute([$uid]);
    return profile_out($st->fetch() ?: fail(404, 'No such player'));
}

function profile_out(array $r): array
{
    $s = json_decode((string)($r['settings'] ?? ''), true);
    $name = is_array($s) && is_string($s['playerName'] ?? null) ? trim($s['playerName']) : '';
    return ['username' => $r['username'], 'name' => $name !== '' ? $name : null, 'createdAt' => (int)$r['created_at'], 'avatar' => $r['has_avatar'] ? (int)$r['avatar_v'] : 0, 'bot' => (int)$r['is_bot'] === 1];
}

switch (method()) {
    case 'GET':
        $name = $_GET['u'] ?? '';
        if (!is_string($name) || !preg_match(USERNAME_RE, $name)) fail(400, 'Invalid username');
        if (isset($_GET['avatar'])) {
            $st = db()->prepare('SELECT avatar, avatar_type FROM users WHERE username = ? AND avatar IS NOT NULL');
            $st->execute([$name]);
            $st->bindColumn(1, $blob, PDO::PARAM_LOB);
            $st->bindColumn(2, $type);
            if (!$st->fetch(PDO::FETCH_BOUND)) {
                // No picture: an empty answer rather than a 404, so browsers fall back to the initials without logging an error.
                header('Cache-Control: public, max-age=300');
                header('Cross-Origin-Resource-Policy: same-origin');
                http_response_code(204);
                exit;
            }
            $bytes = is_resource($blob) ? stream_get_contents($blob) : (string)$blob;
            header('Content-Type: ' . (in_array($type, AVATAR_TYPES, true) ? $type : 'application/octet-stream'));
            // With ?v=<version> the URL changes whenever the picture does, so it can be cached for good.
            header('Cache-Control: ' . (isset($_GET['v']) ? 'public, max-age=31536000, immutable' : 'public, max-age=300'));
            header('Cross-Origin-Resource-Policy: same-origin');
            header('Content-Security-Policy: default-src \'none\'; sandbox');
            header('Content-Length: ' . strlen($bytes));
            echo $bytes;
            exit;
        }
        $st = db()->prepare('SELECT username, created_at, avatar IS NOT NULL AS has_avatar, avatar_v, is_bot, settings FROM users WHERE username = ?');
        $st->execute([$name]);
        respond(profile_out($st->fetch() ?: fail(404, 'No such player')));

    case 'POST':
        $uid = require_user();
        avatar_store($uid, body()['avatar'] ?? null);
        respond(own_profile($uid));

    case 'DELETE':
        $uid = require_user();
        avatar_clear($uid);
        respond(own_profile($uid));

    default:
        fail(405, 'Method not allowed');
}
