<?php
declare(strict_types=1);

// Shared bootstrap for the JSON API: SQLite, sessions, CSRF, helpers.

const MAX_BODY = 2_000_000;
const MOVE_RE = '/^[a-h][1-8][a-h][1-8][qrbn]?$/';

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');

set_exception_handler(function (Throwable $e): void {
    error_log('chess api: ' . $e);
    if (!headers_sent()) http_response_code(500);
    echo json_encode(['error' => 'Server error']);
});

function fail(int $code, string $msg): never
{
    http_response_code($code);
    echo json_encode(['error' => $msg]);
    exit;
}

function respond(mixed $data): never
{
    echo json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

function method(): string
{
    return $_SERVER['REQUEST_METHOD'] ?? 'GET';
}

/** Persistent storage (the /data volume in Docker); created on demand. */
function data_dir(string $sub = ''): string
{
    $dir = (getenv('DATA_DIR') ?: dirname(__DIR__) . '/data') . ($sub === '' ? '' : "/$sub");
    if (!is_dir($dir) && !mkdir($dir, 0770, true) && !is_dir($dir)) {
        throw new RuntimeException("Cannot create data dir $dir");
    }
    return $dir;
}

function db(): PDO
{
    static $pdo = null;
    if ($pdo) return $pdo;
    $pdo = new PDO('sqlite:' . data_dir() . '/chess.sqlite', null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
    $pdo->exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    migrate($pdo);
    return $pdo;
}

const SCHEMA_VERSION = 10;
const USERNAME_RE = '/^[A-Za-z0-9_-]{3,24}$/';
const DISPLAY_NAME_MAX = 40; // same cap as the bot service's player names (NAME_MAX)

/** Display name (settings.playerName): control characters removed, trimmed, at most DISPLAY_NAME_MAX characters. '' = the username. */
function display_name($v): string
{
    if (!is_string($v)) fail(400, 'Display name must be a string');
    $v = trim((string)preg_replace('/[\x00-\x1f\x7f]/u', '', $v));
    if (mb_strlen($v) > DISPLAY_NAME_MAX) fail(400, 'Display name: at most ' . DISPLAY_NAME_MAX . ' characters');
    return $v;
}

function migrate(PDO $pdo): void
{
    if ((int)$pdo->query('PRAGMA user_version')->fetchColumn() >= SCHEMA_VERSION) return;
    // Serialise concurrent first requests; re-read the version under the write lock.
    $pdo->exec('BEGIN IMMEDIATE');
    $version = (int)$pdo->query('PRAGMA user_version')->fetchColumn();
    if ($version < 1) $pdo->exec(<<<SQL
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY,
            username TEXT NOT NULL UNIQUE COLLATE NOCASE,
            pass_hash TEXT NOT NULL,
            settings TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS games (
            id INTEGER PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            start_fen TEXT NOT NULL,
            moves TEXT NOT NULL DEFAULT '',
            result TEXT NOT NULL DEFAULT '*',
            termination TEXT NOT NULL DEFAULT '',
            mode TEXT NOT NULL DEFAULT 'free',
            human_color TEXT NOT NULL DEFAULT 'w',
            bot_level INTEGER,
            white TEXT NOT NULL DEFAULT '',
            black TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS games_user ON games(user_id, updated_at DESC);
        CREATE TABLE IF NOT EXISTS login_attempts (
            key TEXT NOT NULL,
            ts INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS login_attempts_key ON login_attempts(key, ts);
        PRAGMA user_version = 1;
        SQL);
    if ($version < 2) $pdo->exec(<<<SQL
        ALTER TABLE games ADD COLUMN assisted INTEGER NOT NULL DEFAULT 0;
        PRAGMA user_version = 2;
        SQL);
    // Read-only API key per user (sha256 of it), for the chess MCP server reading the user's saved games.
    if ($version < 3) $pdo->exec(<<<SQL
        ALTER TABLE users ADD COLUMN api_key_hash TEXT;
        CREATE UNIQUE INDEX IF NOT EXISTS users_api_key ON users(api_key_hash);
        PRAGMA user_version = 3;
        SQL);
    // Profile picture (small, resized by the browser); avatar_v counts changes, 0 = none. Saved games remember the accounts that played.
    if ($version < 4) $pdo->exec(<<<SQL
        ALTER TABLE users ADD COLUMN avatar BLOB;
        ALTER TABLE users ADD COLUMN avatar_type TEXT;
        ALTER TABLE users ADD COLUMN avatar_v INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE games ADD COLUMN white_user TEXT NOT NULL DEFAULT '';
        ALTER TABLE games ADD COLUMN black_user TEXT NOT NULL DEFAULT '';
        PRAGMA user_version = 4;
        SQL);
    // Admin page: runtime site settings (override env defaults), deleted usernames (can't be registered again, so nobody
    // inherits the old account's online games and rating), and a per-user session version (bumped to log out everywhere).
    if ($version < 5) $pdo->exec(<<<SQL
        CREATE TABLE IF NOT EXISTS site_settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS deleted_users (
            username TEXT PRIMARY KEY COLLATE NOCASE,
            deleted_at INTEGER NOT NULL
        );
        ALTER TABLE users ADD COLUMN sess_v INTEGER NOT NULL DEFAULT 0;
        PRAGMA user_version = 5;
        SQL);
    // Admin page: admins granted per account (on top of ADMIN_USERS), bans, and an audit log of admin actions.
    if ($version < 6) $pdo->exec(<<<SQL
        ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE users ADD COLUMN banned_at INTEGER;
        ALTER TABLE users ADD COLUMN ban_reason TEXT;
        CREATE TABLE IF NOT EXISTS audit_log (
            id INTEGER PRIMARY KEY,
            ts INTEGER NOT NULL,
            admin TEXT NOT NULL,
            action TEXT NOT NULL,
            target TEXT NOT NULL DEFAULT '',
            detail TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS audit_log_ts ON audit_log(ts);
        PRAGMA user_version = 6;
        SQL);
    // Bot accounts: played by a program through the account's API key. Rated on their own ladder (bot service), shown with a Bot badge.
    if ($version < 7) $pdo->exec(<<<SQL
        ALTER TABLE users ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0;
        PRAGMA user_version = 7;
        SQL);
    // Last time the account used the site (session or API key), unix seconds; written at most once a minute (touch_user).
    if ($version < 8) $pdo->exec(<<<SQL
        ALTER TABLE users ADD COLUMN last_seen INTEGER;
        PRAGMA user_version = 8;
        SQL);
    // Several named API keys per account (was one, users.api_key_hash, which is no longer used). prefix: start of the key, to tell keys apart.
    if ($version < 9) $pdo->exec(<<<SQL
        CREATE TABLE IF NOT EXISTS api_keys (
            id INTEGER PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            label TEXT NOT NULL DEFAULT '',
            key_hash TEXT NOT NULL UNIQUE,
            prefix TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL,
            last_used INTEGER
        );
        CREATE INDEX IF NOT EXISTS api_keys_user ON api_keys(user_id);
        INSERT INTO api_keys (user_id, label, key_hash, created_at) SELECT id, 'Key', api_key_hash, created_at FROM users WHERE api_key_hash IS NOT NULL;
        UPDATE users SET api_key_hash = NULL;
        PRAGMA user_version = 9;
        SQL);
    // Admin page view preferences of this admin (filters, page lengths, sort orders): a flat JSON object, see admin.php?a=prefs.
    if ($version < 10) $pdo->exec(<<<SQL
        ALTER TABLE users ADD COLUMN admin_prefs TEXT NOT NULL DEFAULT '{}';
        PRAGMA user_version = 10;
        SQL);
    $pdo->exec('COMMIT');
}

function start_session(): void
{
    if (session_status() === PHP_SESSION_ACTIVE) return;
    $https = ($_SERVER['HTTPS'] ?? '') === 'on' || ($_SERVER['HTTP_X_FORWARDED_PROTO'] ?? '') === 'https';
    session_name('chess_sid');
    session_set_cookie_params([
        'lifetime' => 60 * 60 * 24 * 30,
        'path' => '/',
        'secure' => $https,
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
    // Keep sessions on the data volume so logins survive container rebuilds.
    session_save_path(data_dir('sessions'));
    ini_set('session.use_strict_mode', '1');
    ini_set('session.gc_maxlifetime', (string)(60 * 60 * 24 * 30));
    session_start();
}

/** State-changing requests must carry the custom header and a JSON body (blocks cross-site form posts). */
function check_csrf(): void
{
    if (method() === 'GET') return;
    if (($_SERVER['HTTP_X_REQUESTED_WITH'] ?? '') !== 'chess') fail(403, 'Missing CSRF header');
    $ct = $_SERVER['CONTENT_TYPE'] ?? '';
    if ($ct !== '' && !str_starts_with($ct, 'application/json')) fail(415, 'JSON required');
}

function body(): array
{
    $raw = file_get_contents('php://input', false, null, 0, MAX_BODY + 1);
    if ($raw === false || $raw === '') return [];
    if (strlen($raw) > MAX_BODY) fail(413, 'Request too large');
    $data = json_decode($raw, true);
    if (!is_array($data)) fail(400, 'Invalid JSON');
    return $data;
}

function user_id(): ?int
{
    static $checked = null;
    start_session();
    if (!isset($_SESSION['uid'])) return null;
    $uid = (int)$_SESSION['uid'];
    if ($checked === $uid) return $uid;
    // An admin can log a user out everywhere (password reset, ban, account deleted): the session's version must still match.
    $st = db()->prepare('SELECT sess_v, banned_at FROM users WHERE id = ?');
    $st->execute([$uid]);
    $row = $st->fetch();
    $st->closeCursor(); // end the read before touch_user() writes (WAL: a stale read can't become a write, "database is locked")
    if (!$row || $row['banned_at'] !== null || (int)$row['sess_v'] !== (int)($_SESSION['v'] ?? 0)) {
        $_SESSION = [];
        session_destroy();
        return null;
    }
    touch_user($uid);
    return $checked = $uid;
}

/** Record that the account is active (users.last_seen), at most one write a minute per account. */
function touch_user(int $uid): void
{
    $now = time();
    db()->prepare('UPDATE users SET last_seen = ? WHERE id = ? AND (last_seen IS NULL OR last_seen < ?)')->execute([$now, $uid, $now - 60]);
}

/** Start a logged-in session for the user (new session id, current session version). */
function login_session(int $uid): void
{
    start_session();
    session_regenerate_id(true);
    $st = db()->prepare('SELECT sess_v FROM users WHERE id = ?');
    $st->execute([$uid]);
    $_SESSION['uid'] = $uid;
    $_SESSION['v'] = (int)$st->fetchColumn();
    touch_user($uid);
}

function hash_password(string $pw): string
{
    return password_hash($pw, defined('PASSWORD_ARGON2ID') ? PASSWORD_ARGON2ID : PASSWORD_DEFAULT);
}

/** Runtime site setting from the admin page, or null when unset (then the env default applies). */
function site_setting(string $key): ?string
{
    $st = db()->prepare('SELECT value FROM site_settings WHERE key = ?');
    $st->execute([$key]);
    $v = $st->fetchColumn();
    return $v === false ? null : (string)$v;
}

function env_flag(string $name, bool $default): bool
{
    $v = getenv($name);
    if ($v === false || $v === '') return $default;
    return !in_array(strtolower($v), ['0', 'false', 'no', 'off'], true);
}

/** New sign-ups allowed: the admin page's setting, else REGISTRATION_OPEN (default true). */
function registration_open(): bool
{
    $v = site_setting('registration');
    return $v === null ? env_flag('REGISTRATION_OPEN', true) : $v === '1';
}

/** Lower-case usernames in ADMIN_USERS (comma-separated), the same list the bot service uses. */
function admin_users(): array
{
    return array_values(array_filter(array_map(fn($u) => strtolower(trim($u)), explode(',', getenv('ADMIN_USERS') ?: ''))));
}

/** Admin: listed in ADMIN_USERS, or made admin on the admin page (users.is_admin). */
function is_admin(string $username): bool
{
    if (in_array(strtolower($username), admin_users(), true)) return true;
    $st = db()->prepare('SELECT is_admin FROM users WHERE username = ? AND banned_at IS NULL');
    $st->execute([$username]);
    return (int)$st->fetchColumn() === 1;
}

/** Record an admin action (admin page → Log). */
function audit(string $admin, string $action, string $target = '', string $detail = ''): void
{
    db()->prepare('INSERT INTO audit_log (ts, admin, action, target, detail) VALUES (?, ?, ?, ?, ?)')
        ->execute([(int)(microtime(true) * 1000), $admin, $action, $target, mb_substr($detail, 0, 500)]);
}

function require_user(): int
{
    return user_id() ?? fail(401, 'Not logged in');
}

const API_KEY_RE = '/^ck_[A-Za-z0-9_-]{43}$/';

/** API key sent as "X-Api-Key: ck_…" or "Authorization: Bearer ck_…", or null. */
function api_key_header(): ?string
{
    $h = $_SERVER['HTTP_X_API_KEY'] ?? null;
    if ($h === null) {
        $auth = $_SERVER['HTTP_AUTHORIZATION'] ?? (function_exists('getallheaders') ? (array_change_key_case(getallheaders())['authorization'] ?? '') : '');
        if (preg_match('/^Bearer\s+(ck_\S+)$/i', $auth, $m)) $h = $m[1];
    }
    return $h === null ? null : trim($h);
}

/**
 * User of a read-only API key (GET requests only; never a session), or null when no key was sent.
 * A wrong key is a 401, not a fallback to the session.
 */
function api_key_user(): ?int
{
    if (api_key_header() === null) return null;
    if (method() !== 'GET') fail(403, 'API keys are read-only');
    return api_key_owner();
}

/**
 * Account of the API key the request sent, for any method, or null when none was sent. A wrong key (or a banned account's) is a 401.
 * Only admin.php uses it for writes, and only for admin accounts.
 */
function api_key_owner(): ?int
{
    $key = api_key_header();
    if ($key === null) return null;
    if (!preg_match(API_KEY_RE, $key)) fail(401, 'Invalid API key');
    $st = db()->prepare('SELECT k.id, k.user_id, k.last_used FROM api_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ? AND u.banned_at IS NULL');
    $st->execute([hash('sha256', $key)]);
    $row = $st->fetch();
    $st->closeCursor(); // end the read before the writes below (WAL: a stale read can't become a write, "database is locked")
    if (!$row) fail(401, 'Invalid API key');
    $now = time();
    if ($row['last_used'] === null || (int)$row['last_used'] < $now - 60) db()->prepare('UPDATE api_keys SET last_used = ? WHERE id = ?')->execute([$now, $row['id']]);
    touch_user((int)$row['user_id']);
    return (int)$row['user_id'];
}

function new_api_key(): string
{
    return 'ck_' . rtrim(strtr(base64_encode(random_bytes(32)), '+/', '-_'), '=');
}

const API_KEYS_MAX = 20; // per account
const API_KEY_LABEL_MAX = 40;

/** An account's API keys, oldest first: {id, label, prefix, created_at, last_used}. The keys themselves are never stored. */
function api_keys(int $uid): array
{
    $st = db()->prepare('SELECT id, label, prefix, created_at, last_used FROM api_keys WHERE user_id = ? ORDER BY id');
    $st->execute([$uid]);
    return array_map(fn($r) => ['id' => (int)$r['id'], 'label' => $r['label'], 'prefix' => $r['prefix'], 'created_at' => (int)$r['created_at'],
        'last_used' => $r['last_used'] === null ? null : (int)$r['last_used']], $st->fetchAll());
}

function api_key_label($v): string
{
    if ($v === null) return '';
    if (!is_string($v)) fail(400, 'Invalid label');
    $v = trim((string)preg_replace('/[\x00-\x1f\x7f]/u', '', $v));
    if (mb_strlen($v) > API_KEY_LABEL_MAX) fail(400, 'Label: at most ' . API_KEY_LABEL_MAX . ' characters');
    return $v;
}

/** New key for the account; returns the plain key (shown once). */
function api_key_create(int $uid, string $label): string
{
    $pdo = db();
    $pdo->exec('BEGIN IMMEDIATE');
    $st = $pdo->prepare('SELECT COUNT(*) FROM api_keys WHERE user_id = ?');
    $st->execute([$uid]);
    if ((int)$st->fetchColumn() >= API_KEYS_MAX) {
        $pdo->exec('ROLLBACK');
        fail(409, 'At most ' . API_KEYS_MAX . ' API keys per account');
    }
    $key = new_api_key();
    $pdo->prepare('INSERT INTO api_keys (user_id, label, key_hash, prefix, created_at) VALUES (?, ?, ?, ?, ?)')
        ->execute([$uid, $label === '' ? 'Key' : $label, hash('sha256', $key), substr($key, 0, 7), time()]);
    $pdo->exec('COMMIT');
    return $key;
}

/** Replace a key of the account with a new one (same label); the old one stops working. Returns the plain key and the label. */
function api_key_rotate(int $uid, int $keyId): array
{
    $st = db()->prepare('SELECT label FROM api_keys WHERE id = ? AND user_id = ?');
    $st->execute([$keyId, $uid]);
    $label = $st->fetchColumn();
    if ($label === false) fail(404, 'No such API key');
    $key = new_api_key();
    db()->prepare('UPDATE api_keys SET key_hash = ?, prefix = ?, created_at = ?, last_used = NULL WHERE id = ?')
        ->execute([hash('sha256', $key), substr($key, 0, 7), time(), $keyId]);
    return [$key, (string)$label];
}

/** Delete a key of the account; returns its label. */
function api_key_revoke(int $uid, int $keyId): string
{
    $st = db()->prepare('SELECT label FROM api_keys WHERE id = ? AND user_id = ?');
    $st->execute([$keyId, $uid]);
    $label = $st->fetchColumn();
    if ($label === false) fail(404, 'No such API key');
    db()->prepare('DELETE FROM api_keys WHERE id = ?')->execute([$keyId]);
    return (string)$label;
}

function key_id(array $in, string $k = 'key_id'): int
{
    $id = $in[$k] ?? null;
    if (!is_int($id)) fail(400, "Invalid $k");
    return $id;
}

const AVATAR_MAX_BYTES = 65_536;
const AVATAR_MAX_PX = 256;
const AVATAR_TYPES = [IMAGETYPE_WEBP => 'image/webp', IMAGETYPE_JPEG => 'image/jpeg', IMAGETYPE_PNG => 'image/png'];

/** Store a profile picture (base64 WebP/JPEG/PNG, at most 256 px and 64 KiB; the browser shrinks it first). */
function avatar_store(int $uid, $b64): void
{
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
}

/** Set the display name (settings.playerName; '' removes it) without touching the other settings. Returns the stored name or null. */
function display_name_set(int $uid, string $name): ?string
{
    $pdo = db();
    $pdo->exec('BEGIN IMMEDIATE');
    $st = $pdo->prepare('SELECT settings FROM users WHERE id = ?');
    $st->execute([$uid]);
    $settings = json_decode((string)$st->fetchColumn(), true);
    if (!is_array($settings)) $settings = [];
    if ($name === '') unset($settings['playerName']);
    else $settings['playerName'] = $name;
    $pdo->prepare('UPDATE users SET settings = ? WHERE id = ?')->execute([json_encode((object)$settings), $uid]);
    $pdo->exec('COMMIT');
    return $name === '' ? null : $name;
}

function avatar_clear(int $uid): void
{
    db()->prepare('UPDATE users SET avatar = NULL, avatar_type = NULL, avatar_v = avatar_v + 1 WHERE id = ?')->execute([$uid]);
}

function client_ip(): string
{
    return $_SERVER['REMOTE_ADDR'] ?? '?';
}

function str_field(array $a, string $k, int $max, string $default = ''): string
{
    $v = $a[$k] ?? $default;
    if (!is_string($v)) fail(400, "Invalid $k");
    $v = trim($v);
    if (mb_strlen($v) > $max) fail(400, "$k too long");
    return $v;
}

check_csrf();
