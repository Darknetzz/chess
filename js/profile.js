// Public player profile: picture, member since, W/D/L of online games and the latest games.
// Your own profile also lets you upload or remove the picture.
/* global $ */
import { api } from './api.js';
import { botApi } from './botgame.js';
import { pieceUrl } from './board.js';
import { avatarHtml, playerHtml, noteAvatar, kindOfName } from './avatar.js';
import { esc, endText, ratedText, USERNAME_RE, ratingCardsHtml } from './util.js';

const PX = 192; // stored picture size
const MAX_BYTES = 60_000; // the server takes up to 64 KiB
const ROWS = [
  ['total', 'All games'],
  ['ranked', 'Ranked'],
  ['casual', 'Casual'],
  ['players', 'vs players'],
  ['bots', 'vs bots'],
  ['stockfish', 'vs Stockfish'],
  ['others', 'vs guests'],
  ['white', () => `as ${kingImg('white')}`],
  ['black', () => `as ${kingImg('black')}`],
];
const COLOR_NAME = { white: 'White', black: 'Black' };
/** King of that colour as a small picture, in place of the word. */
export const kingImg = (color) => (COLOR_NAME[color] ? `<img class="side-king" src="${pieceUrl(color[0], 'k')}" alt="${COLOR_NAME[color]}" title="${COLOR_NAME[color]}">` : esc(color));
export const OUTCOME = { win: 'Won', draw: 'Draw', loss: 'Lost' };

export const profileLink = (user, full = false) => {
  const u = new URL('./', location.href); // the main page, also from admin.html
  u.search = `?player=${encodeURIComponent(user)}${full ? '&full' : ''}`;
  return u.href;
};

/** The opponent of a game from stats().recent / history, for playerHtml. */
export const opponentOf = (g) => {
  const o = g.opponent;
  return { name: o.name || (g.color === 'white' ? 'Black' : 'White'), user: o.user, bot: o.bot, kind: g.kind === 'stockfish' ? 'engine' : kindOfName(o.name) };
};

/** The W/D/L table of profile stats, with its note. */
export function statsTableHtml(s) {
  const pct = (r) => (r.games ? `${Math.round((100 * (r.wins + r.draws / 2)) / r.games)}%` : '–');
  return `<table class="profile-table">
      <thead><tr><th></th><th>Games</th><th class="w">Won</th><th>Drawn</th><th class="l">Lost</th><th title="Wins plus half the draws">Score</th></tr></thead>
      <tbody>${ROWS.filter(([k]) => s[k]).map(([k, label]) => `<tr${k === 'total' ? ' class="total"' : ''}><th>${typeof label === 'function' ? label() : label}</th><td>${s[k].games}</td><td class="w">${s[k].wins}</td><td>${s[k].draws}</td><td class="l">${s[k].losses}</td><td>${pct(s[k])}</td></tr>`).join('')}</tbody>
    </table>
    <p class="muted profile-note">Online games played while logged in. Ranked = counted toward a rating (games with a bot account on the Bots ladder); casual = everything else (casual by choice, Stockfish help, custom start, and older ranked games against a guest, shown as unrated). Aborted games don't count.</p>`;
}

const ZOOM_MAX = 4;

/** Square cut-out of a picture: { x, y, side } in picture pixels for a centre (cx, cy) and zoom (1 = as much as fits), kept inside the picture. */
function cutout(bmp, crop) {
  const side = Math.min(bmp.width, bmp.height) / crop.zoom;
  const clamp = (v, max) => Math.max(0, Math.min(max - side, v - side / 2));
  return { x: clamp(crop.cx, bmp.width), y: clamp(crop.cy, bmp.height), side };
}

function paint(canvas, bmp, crop) {
  const { x, y, side } = cutout(bmp, crop);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff'; // behind transparent pictures (JPEG has no alpha)
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, x, y, side, side, 0, 0, canvas.width, canvas.height);
}

/** The chosen cut-out as a small square picture, base64-encoded (WebP, or JPEG where WebP can't be written). */
async function toAvatar(bmp, crop) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = PX;
  paint(canvas, bmp, crop);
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

/** A picture file as an avatar (centre square, shrunk), base64; for setting someone else's picture without the cut-out editor (admin page). */
export async function fileToAvatar(file) {
  if (!file.type.startsWith('image/') || file.size > 20_000_000) throw new Error('Choose a picture file (up to 20 MB).');
  const bmp = await createImageBitmap(file);
  try {
    return await toAvatar(bmp, { cx: bmp.width / 2, cy: bmp.height / 2, zoom: 1 });
  } finally {
    bmp.close?.();
  }
}

/**
 * @param {object} opts
 *   onAvatarChange()  -> your own picture changed (re-render the places that show it)
 *   canEdit(user)     -> show the Edit button (admins: any account; everyone: their own)
 *   onEdit(user)      -> Edit was pressed
 *   onFullPage(user)  -> All games was pressed (without it, the button's link to the main page is followed)
 */
export function initProfile({ onAvatarChange, canEdit = () => false, onEdit, onFullPage }) {
  const $modal = $('#profile-modal');
  let shown = null; // username on display
  let busy = false;

  const msg = (text) => $('#profile-msg').text(text);
  const mine = () => !!api.user && !!shown && api.user.username.toLowerCase() === shown.toLowerCase();

  function renderHead(p) {
    $('#profile-avatar').html(avatarHtml({ name: p.username, user: p.username }, 'xl', false));
    $('#profile-name').html(`${esc(p.name || p.username)}${p.bot ? ' <span class="badge bot-badge" title="Bot account: a program plays it">Bot</span>' : ''}`);
    $('#profile-user').text(p.name && p.name !== p.username ? p.username : '');
    $('#profile-since').text(p.createdAt ? `Member since ${new Date(p.createdAt * 1000).toLocaleDateString([], { dateStyle: 'medium' })}` : '');
    $('#profile-edit').prop('hidden', !mine());
    $('#profile-account-edit').prop('hidden', !onEdit || !canEdit(p.username));
    $('#profile-remove').prop('disabled', !p.avatar);
    $('#profile-full').attr('href', profileLink(p.username, true));
  }

  function renderStats(s) {
    if (!s) {
      $('#profile-ratings').html('');
      $('#profile-stats').html('<p class="muted">Statistics are not available right now.</p>');
      $('#profile-recent').html('');
      $('#profile-recent-title').prop('hidden', true);
      return;
    }
    $('#profile-ratings').html(ratingCardsHtml(s.ratings, { peak: true }));
    $('#profile-stats').html(statsTableHtml(s));
    $('#profile-recent-title').prop('hidden', !s.recent.length);
    $('#profile-recent').html(s.recent.map((g) => {
      const opp = opponentOf(g);
      const date = new Date(g.at).toLocaleDateString([], { dateStyle: 'medium' });
      const cls = g.outcome === 'win' ? ' won' : g.outcome === 'loss' ? ' lost' : '';
      return `<div class="game-row${cls}">
        <div class="game-info"><div class="game-players"><span class="badge o-${esc(g.outcome)}">${OUTCOME[g.outcome] || esc(g.outcome)}</span>
          <span class="muted">as</span> ${kingImg(g.color)} <span class="muted">vs</span> ${playerHtml(opp)}</div>
          <div class="game-sub muted">${esc(date)} · ${esc(endText(g.status, g.reason))} · ${esc(ratedText(g))}</div></div>
        <div class="game-actions"><a class="btn" href="./?game=${encodeURIComponent(g.game_id)}">View</a></div>
      </div>`;
    }).join(''));
  }

  async function open(user) {
    if (!USERNAME_RE.test(user || '')) return;
    shown = user;
    endCrop();
    msg('');
    renderHead({ username: user, createdAt: 0, avatar: 0 });
    $('#profile-ratings').html('');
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

  // Picking a picture opens the cut-out editor: drag to move, zoom, then save.
  const view = $('#crop-canvas')[0];
  let pic = null; // { bmp, crop: { cx, cy, zoom } } while editing

  function endCrop() {
    pic?.bmp.close?.();
    pic = null;
    $('#profile-crop').prop('hidden', true);
    $('.profile-head').prop('hidden', false);
  }
  function redraw() {
    // Keep the centre where the clamped cut-out really is, so dragging back from an edge answers at once.
    const { x, y, side } = cutout(pic.bmp, pic.crop);
    Object.assign(pic.crop, { cx: x + side / 2, cy: y + side / 2 });
    paint(view, pic.bmp, pic.crop);
  }
  /** Move the cut-out by a distance in on-screen pixels of the editor. */
  function pan(dx, dy) {
    const k = cutout(pic.bmp, pic.crop).side / view.clientWidth;
    pic.crop.cx -= dx * k;
    pic.crop.cy -= dy * k;
    redraw();
  }
  function zoomTo(z) {
    pic.crop.zoom = Math.max(1, Math.min(ZOOM_MAX, z));
    $('#crop-zoom').val(pic.crop.zoom);
    redraw();
  }

  $('#profile-upload').on('click', () => $('#profile-file').trigger('click'));
  $('#profile-file').on('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !mine()) return;
    if (!file.type.startsWith('image/') || file.size > 20_000_000) return msg('Choose a picture file (up to 20 MB).');
    let bmp;
    try {
      bmp = await createImageBitmap(file);
    } catch (err) {
      return msg(`That picture could not be read (${err.message || err}).`);
    }
    endCrop();
    drag = null;
    msg('');
    pic = { bmp, crop: { cx: bmp.width / 2, cy: bmp.height / 2, zoom: 1 } };
    $('.profile-head').prop('hidden', true);
    $('#profile-crop').prop('hidden', false);
    zoomTo(1);
    view.focus();
  });

  // Dragging follows the pointer anywhere in the window, also once it has left the circle.
  let drag = null;
  $(view).on('pointerdown', (e) => {
    if (!pic) return;
    drag = { x: e.clientX, y: e.clientY };
    e.preventDefault();
    view.focus();
  });
  $(window).on('pointermove', (e) => {
    if (!pic || !drag) return;
    pan(e.clientX - drag.x, e.clientY - drag.y);
    drag = { x: e.clientX, y: e.clientY };
  }).on('pointerup pointercancel', () => (drag = null));
  $(view).on('keydown', (e) => {
    const step = { ArrowLeft: [10, 0], ArrowRight: [-10, 0], ArrowUp: [0, 10], ArrowDown: [0, -10] }[e.key];
    if (!pic) return;
    if (step) pan(...step);
    else if (e.key === '+' || e.key === '=') zoomTo(pic.crop.zoom + 0.1);
    else if (e.key === '-') zoomTo(pic.crop.zoom - 0.1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });
  view.addEventListener('wheel', (e) => {
    if (!pic) return;
    e.preventDefault();
    zoomTo(pic.crop.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
  }, { passive: false });
  $('#crop-zoom').on('input', (e) => pic && zoomTo(Number(e.target.value)));
  $('#crop-cancel').on('click', endCrop);
  $('#crop-save').on('click', () => {
    if (!pic) return;
    const { bmp, crop } = pic;
    change(async () => {
      const p = await api.setAvatar(await toAvatar(bmp, crop));
      endCrop();
      return p;
    }, 'Uploading…');
  });
  $('#profile-remove').on('click', () => change(() => api.removeAvatar(), 'Removing…'));
  $('#profile-close').on('click', () => $modal[0].close());
  $('#profile-account-edit').on('click', () => shown && onEdit?.(shown));
  $('#profile-full').on('click', (e) => {
    if (!onFullPage || !shown || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return; // new tab/window: follow the link
    e.preventDefault();
    const user = shown;
    $modal[0].close();
    onFullPage(user);
  });
  $modal.on('close', () => {
    shown = null;
    endCrop();
  });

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

  /** Show the account on display again (after it was edited). */
  const refresh = () => shown && $modal[0].open && open(shown);

  return { open, refresh };
}
