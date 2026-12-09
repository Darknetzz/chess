// Login / register / logout, the top navbar's account menu and the API key (in Settings). Hidden entirely when the API isn't available.
/* global $ */
import { api } from './api.js';
import { confirmDialog } from './dialog.js';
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
    $('#apikey-fieldset').prop('hidden', !api.user);
    $('#account-bot').prop('checked', !!api.user?.bot);
    keyState();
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

  // Read-only API key for the chess MCP (saved games), in Settings. The plain key is only ever shown right after creating it.
  function keyState() {
    const has = !!api.user?.apiKey;
    $('#apikey-state').text(has ? 'A key is active.' : 'No key yet.');
    $('#apikey-create .lbl').text(has ? 'Replace key' : 'Create key');
    $('#apikey-revoke').prop('disabled', !has);
  }
  /** Settings is opening: forget a key shown last time. */
  function resetKey() {
    $('#apikey-error').text('');
    $('#apikey-row').prop('hidden', true);
    $('#apikey-value').val('');
    keyState();
  }
  $('#apikey-create').on('click', async () => {
    if (api.user?.apiKey && !(await confirmDialog('Replace the key? The old one stops working.', { ok: 'Replace' }))) return;
    try {
      const { key } = await api.createApiKey();
      api.user.apiKey = true;
      keyState();
      $('#apikey-state').text('New key — copy it now, it is not shown again:');
      $('#apikey-value').val(key);
      $('#apikey-row').prop('hidden', false);
      $('#apikey-error').text('');
    } catch (err) {
      $('#apikey-error').text(err.message || String(err));
    }
  });
  $('#apikey-revoke').on('click', async () => {
    if (!(await confirmDialog('Revoke the key? Anything using it loses access.', { ok: 'Revoke' }))) return;
    try {
      await api.revokeApiKey();
      api.user.apiKey = false;
      $('#apikey-row').prop('hidden', true);
      $('#apikey-value').val('');
      keyState();
    } catch (err) {
      $('#apikey-error').text(err.message || String(err));
    }
  });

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

  render();
  return { render, resetKey, openLogin };
}
