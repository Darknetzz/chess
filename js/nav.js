// Top navbar shared by index.html and admin.html: Play / Stats / Admin on the left, the account menu on the right
// (Profile, Settings, Admin for admins, Log out; Log in for guests). Both pages carry the same header markup.
/* global $ */
import { avatarHtml, noteAvatar } from './avatar.js';

/**
 * @param {object} opts  each handler is optional; without one the item's link (href) is followed
 *   onPlay(), onStats()          -> main nav items
 *   onProfile(user), onSettings(), onLogout(), onLogin()
 */
export function initNav({ onPlay, onStats, onProfile, onSettings, onLogout, onLogin } = {}) {
  const $menu = $('#user-menu');
  const plain = (e) => !(e.ctrlKey || e.metaKey || e.shiftKey || e.button); // new tab/window: follow the link
  let user = null;

  const intercept = (sel, fn) => fn && $(sel).on('click', (e) => {
    if (!plain(e)) return;
    e.preventDefault();
    fn();
  });
  intercept('.mainnav [data-nav=play]', onPlay);
  intercept('.mainnav [data-nav=stats]', onStats);

  // The account menu opens under its button, right-aligned.
  $menu.on('toggle', function (e) {
    if (e.originalEvent.newState !== 'open') return;
    const r = $('#user-btn')[0].getBoundingClientRect();
    this.style.minWidth = `${Math.max(180, r.width)}px`;
    this.style.top = `${r.bottom + 4}px`;
    this.style.left = `${Math.max(4, r.right - this.offsetWidth)}px`;
  });
  const item = (sel, fn, href) => $(sel).on('click', () => {
    $menu[0].hidePopover?.();
    if (fn) fn(user);
    else if (href) location.href = typeof href === 'function' ? href() : href;
  });
  item('#um-profile', onProfile, () => `./?player=${encodeURIComponent(user)}`);
  item('#um-settings', onSettings, './?view=settings');
  item('#um-admin', null, 'admin.html');
  item('#logout-btn', onLogout);
  $('#login-btn').on('click', () => (onLogin ? onLogin() : (location.href = './')));

  /** Show the signed-in account (or the Log in button). available = false hides the account area (no backend). */
  function render(u, available = true) {
    user = u?.username || null;
    $('#account').prop('hidden', !available);
    if (user) noteAvatar(user, u.avatar);
    $('#account-avatar').html(user ? avatarHtml({ name: user, user }, 'sm', false) : '');
    $('#account-name').text(user || '');
    $('#user-btn').prop('hidden', !user);
    $('#login-btn').prop('hidden', !available || !!user);
    $('.mainnav [data-nav=admin], #um-admin').prop('hidden', !u?.admin);
  }

  return { render };
}
