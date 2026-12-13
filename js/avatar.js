// Player avatars: initials on a colour picked from the name, or the account's uploaded picture on top of them.
// Engines and bots get an icon. Avatars (and names) of accounts carry data-user, which opens the profile (profile.js).
import { esc } from './util.js';
import { icon } from './icons.js';
import { pieceUrl } from './board.js';

const BASE = new URL('../api/profile.php', import.meta.url);
const versions = new Map(); // username (lower case) -> picture version when known (0 = none)
const missing = new Set(); // usernames whose picture failed to load: initials only from then on

/** Record an account's picture version (0 = none), so its URL is cacheable and changes with the picture. */
export function noteAvatar(user, version) {
  if (!user) return;
  versions.set(user.toLowerCase(), version || 0);
  if (version) missing.delete(user.toLowerCase());
}

export function avatarUrl(user) {
  const u = new URL(BASE);
  u.searchParams.set('u', user);
  u.searchParams.set('avatar', '1');
  const v = versions.get(user.toLowerCase());
  if (v) u.searchParams.set('v', v);
  return u.pathname + u.search;
}

// A picture that fails to load (the account has none) leaves the initials showing.
document.addEventListener('error', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLImageElement) || !el.classList.contains('av-img')) return;
  missing.add(el.dataset.u);
  el.remove();
}, true);

function initials(name) {
  const words = String(name).trim().split(/[\s_.-]+/).filter(Boolean);
  return words.slice(0, 2).map((w) => Array.from(w)[0]).join('').toUpperCase();
}

function hue(name) {
  let h = 0;
  for (const ch of String(name).toLowerCase()) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

/** 'engine' | 'bot' | null from a player's name alone (saved games keep no other trace). */
export const kindOfName = (name) => (/^Stockfish\b/.test(name || '') ? 'engine' : name === 'Bot' ? 'bot' : null);

/**
 * Avatar markup for a player { name, user, kind }: user = account username (picture + profile link),
 * kind = 'engine' | 'bot' for an icon instead of initials. size: 'sm' | 'md' | 'lg' | 'xl'; linked = false: no profile link.
 */
export function avatarHtml({ name = '', user = null, kind = null } = {}, size = 'md', linked = true) {
  const key = user ? user.toLowerCase() : '';
  const ini = initials(user || name);
  const sys = !user && (kind || !ini);
  const inner = sys ? icon(kind === 'engine' ? 'cpu' : kind === 'bot' ? 'bot' : 'user') : esc(ini);
  const img = user && versions.get(key) !== 0 && !missing.has(key) ? `<img class="av-img" src="${esc(avatarUrl(user))}" alt="" data-u="${esc(key)}">` : '';
  const link = user && linked ? ` data-user="${esc(user)}" role="button" tabindex="0" title="${esc(user)}: view profile"` : '';
  return `<span class="avatar av-${size}${sys ? ' av-sys' : ''}" style="--hue:${hue(user || name)}"${link}${link ? '' : ' aria-hidden="true"'}>${inner}${img}</span>`;
}

/**
 * The two players of an online game as shown. One account on both sides (an agent playing both seats, or itself) says
 * nothing about who each seat is, and display names need not match the account: such seats show by name, without the
 * account's picture or profile link.
 */
export function seats(w, b) {
  if (!w.user || !b.user || w.user.toLowerCase() !== b.user.toLowerCase()) return { w, b };
  return { w: { ...w, user: null }, b: { ...b, user: null } };
}

/**
 * Account of a seat in a local (this browser's) game record: the saved one, else the logged-in account when the name is
 * its username or display name (older records and analysis boards were saved without it). me = api.user.
 */
export function localUser(name, user, me) {
  if (user || !name || !me) return user || null;
  const n = String(name).toLowerCase();
  return n === me.username.toLowerCase() || n === String(me.settings?.playerName || '').toLowerCase() ? me.username : null;
}

/** Avatar followed by the name; the name links to the profile when the player is an account. bot: a bot account (badge).
 * side: 'w' / 'b' puts that colour's king (current piece set) in front. */
export function playerHtml(p, size = 'sm') {
  const name = esc(p.name || '?');
  const bot = p.bot ? '<span class="badge bot-badge" title="Bot account: a program plays it">Bot</span>' : '';
  const color = { w: 'White', b: 'Black' }[p.side];
  const king = color ? `<img class="side-king" src="${pieceUrl(p.side, 'k')}" alt="${color}" title="${color}">` : '';
  return `<span class="pl">${king}${avatarHtml(p, size)}<span class="pl-name"${p.user ? ` data-user="${esc(p.user)}"` : ''}>${name}</span>${bot}</span>`;
}
