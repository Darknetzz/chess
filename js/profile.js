// Public player profile: picture, member since, W/D/L of online games and the latest games.
// Your own profile also lets you upload or remove the picture.
/* global $ */
import { api } from './api.js';
import { botApi } from './botgame.js';
import { avatarHtml, playerHtml, noteAvatar, kindOfName } from './avatar.js';
import { esc, USERNAME_RE } from './util.js';

const PX = 192; // stored picture size
const MAX_BYTES = 60_000; // the server takes up to 64 KiB
const ROWS = [
  ['total', 'All games'],
  ['players', 'vs players'],
  ['stockfish', 'vs Stockfish'],
  ['others', 'vs guests & bots'],
  ['white', 'as White'],
  ['black', 'as Black'],
];
const OUTCOME = { win: 'Won', draw: 'Draw', loss: 'Lost' };

export const profileLink = (user) => {
  const u = new URL(location.pathname, location.origin);
  u.search = `?player=${encodeURIComponent(user)}`;
  return u.href;
};

/** Centre-crop a picture file to a small square and return it base64-encoded (WebP, or JPEG where WebP can't be written). */
async function toAvatar(file) {
  const bmp = await createImageBitmap(file);
  const side = Math.min(bmp.width, bmp.height);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PX;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // behind transparent pictures (JPEG has no alpha)
  ctx.fillRect(0, 0, PX, PX);
  ctx.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, PX, PX);
  bmp.close?.();
  const encode = (type, q) => new Promise((resolve) => canvas.toBlob(resolve, type, q));
  let blob = null;
  for (const [type, q] of [['image/webp', 0.85], ['image/jpeg', 0.85], ['image/jpeg', 0.6], ['image/jpeg', 0.4]]) {
    const b = await encode(type, q);
    if (b && b.type === type && b.size <= MAX_BYTES) {
      blob = b;
      break;
    }
  }
  if (!blob) throw new Error('Could not shrink the picture enough');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/**
 * @param {object} opts
 *   onAvatarChange()  -> your own picture changed (re-render the places that show it)
 */
export function initProfile({ onAvatarChange }) {
  const $modal = $('#profile-modal');
  let shown = null; // username on display
  let busy = false;

  const msg = (text) => $('#profile-msg').text(text);
  const mine = () => !!api.user && !!shown && api.user.username.toLowerCase() === shown.toLowerCase();

  function renderHead(p) {
    $('#profile-avatar').html(avatarHtml({ name: p.username, user: p.username }, 'xl', false));
    $('#profile-name').text(p.username);
    $('#profile-since').text(p.createdAt ? `Member since ${new Date(p.createdAt * 1000).toLocaleDateString([], { dateStyle: 'medium' })}` : '');
    $('#profile-edit').prop('hidden', !mine());
    $('#profile-remove').prop('disabled', !p.avatar);
  }

  function renderStats(s) {
    if (!s) {
      $('#profile-stats').html('<p class="muted">Statistics are not available right now.</p>');
      $('#profile-recent').html('');
      $('#profile-recent-title').prop('hidden', true);
      return;
    }
    const pct = (r) => (r.games ? `${Math.round((100 * (r.wins + r.draws / 2)) / r.games)}%` : '–');
    $('#profile-stats').html(`<table class="profile-table">
      <thead><tr><th></th><th>Games</th><th>Won</th><th>Drawn</th><th>Lost</th><th title="Wins plus half the draws">Score</th></tr></thead>
      <tbody>${ROWS.map(([k, label]) => `<tr${k === 'total' ? ' class="total"' : ''}><th>${label}</th><td>${s[k].games}</td><td>${s[k].wins}</td><td>${s[k].draws}</td><td>${s[k].losses}</td><td>${pct(s[k])}</td></tr>`).join('')}</tbody>
    </table>
    <p class="muted profile-note">Online games played while logged in. Aborted games don't count.</p>`);
    $('#profile-recent-title').prop('hidden', !s.recent.length);
    $('#profile-recent').html(s.recent.map((g) => {
      const o = g.opponent;
      const opp = { name: o.name || (g.color === 'white' ? 'Black' : 'White'), user: o.user, kind: g.kind === 'stockfish' ? 'engine' : kindOfName(o.name) };
      const date = new Date(g.at).toLocaleDateString([], { dateStyle: 'medium' });
      return `<div class="game-row">
        <div class="game-info"><div class="game-players"><span class="badge o-${esc(g.outcome)}">${OUTCOME[g.outcome] || esc(g.outcome)}</span>
          <span class="muted">as ${esc(g.color)} vs</span> ${playerHtml(opp)}</div>
          <div class="game-sub muted">${esc(date)} · ${esc(String(g.status).replace(/_/g, ' '))}</div></div>
        <div class="game-actions"><a class="btn" href="?game=${encodeURIComponent(g.game_id)}">View</a></div>
      </div>`;
    }).join(''));
  }

  async function open(user) {
    if (!USERNAME_RE.test(user || '')) return;
    shown = user;
    msg('');
    renderHead({ username: user, createdAt: 0, avatar: 0 });
    $('#profile-stats').html('<p class="muted">Loading…</p>');
    $('#profile-recent').html('');
    $('#profile-recent-title').prop('hidden', true);
    $('#profile-link').val(profileLink(user));
    if (!$modal[0].open) $modal[0].showModal();
    const [p, s] = await Promise.allSettled([api.getProfile(user), botApi.stats(user)]);
    if (shown !== user) return; // another profile was opened meanwhile
    if (p.status === 'rejected') {
      $('#profile-stats').html('');
      return msg(p.reason.status === 404 ? `There is no player called “${user}”.` : `Could not load the profile: ${p.reason.message}`);
    }
    shown = p.value.username; // the account's own spelling
    noteAvatar(shown, p.value.avatar);
    $('#profile-link').val(profileLink(shown));
    renderHead(p.value);
    renderStats(s.status === 'fulfilled' ? s.value : null);
  }

  async function change(work, doing) {
    if (busy || !mine()) return;
    busy = true;
    msg(doing);
    try {
      const p = await work();
      api.user.avatar = p.avatar;
      noteAvatar(p.username, p.avatar);
      renderHead(p);
      msg('');
      onAvatarChange();
    } catch (err) {
      msg(err.message || String(err));
    } finally {
      busy = false;
    }
  }

  $('#profile-upload').on('click', () => $('#profile-file').trigger('click'));
  $('#profile-file').on('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/') || file.size > 20_000_000) return msg('Choose a picture file (up to 20 MB).');
    change(async () => {
      let data;
      try {
        data = await toAvatar(file);
      } catch (err) {
        throw new Error(`That picture could not be read (${err.message || err}).`);
      }
      return api.setAvatar(data);
    }, 'Uploading…');
  });
  $('#profile-remove').on('click', () => change(() => api.removeAvatar(), 'Removing…'));
  $('#profile-close').on('click', () => $modal[0].close());
  $modal.on('close', () => (shown = null));

  // Any avatar or name of an account opens its profile.
  $(document).on('click', '[data-user]', (e) => {
    e.preventDefault();
    open(e.currentTarget.dataset.user);
  });
  $(document).on('keydown', '.avatar[data-user]', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    open(e.currentTarget.dataset.user);
  });

  return { open };
}
