<?php
declare(strict_types=1);
require __DIR__ . '/_lib.php';

// Public profile of an account, and its picture.
//   GET  ?u=name            {username, createdAt, avatar, bot}  (avatar: version number, 0 = none; bot: a bot account)
//   GET  ?u=name&avatar=1   the picture itself (204 when none)
//   POST {avatar: base64}   set your own picture (session)
//   DELETE                  remove it

const AVATAR_MAX_BYTES = 65_536;
const AVATAR_MAX_PX = 256;
const AVATAR_TYPES = [IMAGETYPE_WEBP => 'image/webp', IMAGETYPE_JPEG => 'image/jpeg', IMAGETYPE_PNG => 'image/png'];

function own_profile(int $uid): array
{
    $st = db()->prepare('SELECT username, created_at, avatar IS NOT NULL AS has_avatar, avatar_v, is_bot FROM users WHERE id = ?');
    $st->execute([$uid]);
    return profile_out($st->fetch() ?: fail(404, 'No such player'));
}

function profile_out(array $r): array
{
    return ['username' => $r['username'], 'createdAt' => (int)$r['created_at'], 'avatar' => $r['has_avatar'] ? (int)$r['avatar_v'] : 0, 'bot' => (int)$r['is_bot'] === 1];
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
        $st = db()->prepare('SELECT username, created_at, avatar IS NOT NULL AS has_avatar, avatar_v, is_bot FROM users WHERE username = ?');
        $st->execute([$name]);
        respond(profile_out($st->fetch() ?: fail(404, 'No such player')));

    case 'POST':
        $uid = require_user();
        $b64 = body()['avatar'] ?? null;
        if (!is_string($b64) || $b64 === '') fail(400, 'Missing picture');
        if (strlen($b64) > AVATAR_MAX_BYTES * 2) fail(413, 'Picture too large');
        $bytes = base64_decode($b64, true);
        if ($bytes === false || $bytes === '') fail(400, 'Invalid picture');
        if (strlen($bytes) > AVATAR_MAX_BYTES) fail(413, 'Picture too large');
        $info = @getimagesizefromstring($bytes);
        if (!$info || !isset(AVATAR_TYPES[$info[2]])) fail(400, 'Picture must be WebP, JPEG or PNG');
        if ($info[0] < 1 || $info[1] < 1 || $info[0] > AVATAR_MAX_PX || $info[1] > AVATAR_MAX_PX) fail(400, 'Picture must be at most ' . AVATAR_MAX_PX . ' px');
        $st = db()->prepare('UPDATE users SET avatar = ?, avatar_type = ?, avatar_v = avatar_v + 1 WHERE id = ?');
        $st->bindValue(1, $bytes, PDO::PARAM_LOB);
        $st->bindValue(2, AVATAR_TYPES[$info[2]]);
        $st->bindValue(3, $uid, PDO::PARAM_INT);
        $st->execute();
        respond(own_profile($uid));

    case 'DELETE':
        $uid = require_user();
        db()->prepare('UPDATE users SET avatar = NULL, avatar_type = NULL, avatar_v = avatar_v + 1 WHERE id = ?')->execute([$uid]);
        respond(own_profile($uid));

    default:
        fail(405, 'Method not allowed');
}
