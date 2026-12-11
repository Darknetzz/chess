// Login / register / logout, the top navbar's account menu and the API keys (in Settings). Hidden entirely when the API isn't available.
/* global $ */
import { api } from './api.js';
import { initApiKeys } from './apikeys.js';
import { botApi } from './botgame.js';
import { initNav } from './nav.js';

/**
 * @param {object} opts
 *   onLogin(user)    -> after a successful login/registration
 *   beforeLogout()   -> awaited before the session is dropped (flush saves)
 *   onLogout()       -> after logout
 *   nav              -> initNav handlers for Play, Stats, Profile and Settings
 */
export function initAccount({ onLogin, beforeLogout, onLogout, nav: navOpts }) {
  const $modal = $('#login-modal');
  let busy = false;

  function render() {
    nav.render(api.user, api.available);
    keys.render();
    $('#register-submit').prop('hidden', !api.registration);
  }

  function openLogin() {
    $('#login-error').text('');
    $('#login-pass').val('');
    // Non-modal on purpose: password managers (Bitwarden) fight showModal() dialogs for the top layer
    // and disable their inline menu. The backdrop is CSS and the page behind is made inert instead.
    $modal[0].show();
    $('main, #topbar, #menu').prop('inert', true);
    $('#login-user').trigger('focus');
  }
  $modal.on('close', () => $('main, #topbar, #menu').prop('inert', false));
  $modal.on('keydown', (e) => {
    if (e.key === 'Escape') $modal[0].close();
  });
  $('#login-close').on('click', () => $modal[0].close());

  $('#login-form').on('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const register = e.originalEvent?.submitter?.value === 'register';
    const username = String($('#login-user').val()).trim();
    const password = String($('#login-pass').val());
    busy = true;
    $('#login-error').text(register ? 'Creating account…' : 'Logging in…');
    try {
      const user = await api.login(username, password, register);
      $modal[0].close();
      $('#login-pass').val('');
      render();
      await onLogin(user);
    } catch (err) {
      $('#login-error').text(err.message || String(err));
    } finally {
      busy = false;
    }
  });

  async function logout() {
    try {
      await beforeLogout();
      await api.logout();
    } catch (err) {
      console.error(err);
    }
    api.user = null;
    render();
    onLogout();
  }

  const nav = initNav({ ...navOpts, onLogin: openLogin, onLogout: logout });

  const keys = initKeysSection();

  render();
  return { render, resetKey: keys.resetKey, openLogin };
}

/** The API keys and Bot account part of Settings (the board page and the admin page). */
export function initKeysSection() {
  // API keys (Settings): list, create, rotate, revoke. A plain key is only ever shown right after it is made.
  const list = initApiKeys(document.getElementById('apikeys'), {
    create: (label) => api.createApiKey(label),
    rotate: (id) => api.rotateApiKey(id),
    revoke: (id) => api.revokeApiKey(id),
  }, { who: 'your', onChange: (list) => api.user && (api.user.apiKeys = list.length) });
  /** Settings is opening: load the keys and forget a key shown last time. */
  async function resetKey() {
    $('#apikey-error').text('');
    if (!api.user) return;
    botApi.feedHidden().then((r) => $('#account-feed-hidden').prop('checked', !!r.hidden), () => {});
    list.load([]);
    try {
      list.load((await api.listApiKeys()).keys);
    } catch (err) {
      $('#apikey-error').text(err.message || String(err));
    }
  }

  // Bot account: a program plays it with the API key; its games are rated on the bots ladder.
  $('#account-bot').on('change', async (e) => {
    const on = e.target.checked;
    try {
      const me = await api.setBot(on);
      api.user.bot = !!me.user?.bot;
      $('#apikey-error').text('');
    } catch (err) {
      e.target.checked = !on;
      $('#apikey-error').text(err.message || String(err));
    }
  });

  // Keep this account's games out of Playing now / Latest results (stored by the game server).
  $('#account-feed-hidden').on('change', async (e) => {
    const on = e.target.checked;
    try {
      e.target.checked = !!(await botApi.feedHidden(on)).hidden;
      $('#apikey-error').text('');
    } catch (err) {
      e.target.checked = !on;
      $('#apikey-error').text(err.message || String(err));
    }
  });

  return {
    /** Show the section for the signed-in account (api.user). */
    render() {
      $('#apikey-fieldset').prop('hidden', !api.user);
      $('#account-bot').prop('checked', !!api.user?.bot);
    },
    resetKey,
  };
}
