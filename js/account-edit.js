// Edit dialog for an account: display name, password, profile picture, bot account, API keys.
// One instance per page: the admin page edits any account (admin.php), the main page your own (auth.php, profile.php).
import { icon } from './icons.js';
import { confirmDialog } from './dialog.js';
import { initApiKeys } from './apikeys.js';
import { avatarHtml, noteAvatar } from './avatar.js';
import { fileToAvatar } from './profile.js';

const NOPM = 'data-bwignore data-1p-ignore data-lpignore="true"';

/**
 * @param {object} ops  each returns a Promise; u is the account being edited (as load returned it)
 *   load(ref)                 -> {username, name, avatar, bot, keys}
 *   name(u, name)             -> {name}
 *   password(u, pw, current)  (current only when self)
 *   avatar(u, base64 | null)  -> {avatar}  (null removes it)
 *   bot(u, on)
 *   keyCreate(u, label), keyRotate(u, id) -> {key, keys};  keyRevoke(u, id) -> {keys}
 * @param {object} opts
 *   self                 editing your own account: asks for the current password, texts say "you"
 *   extra(u, section, ctx)  fills an extra last section on each open (empty: hidden); ctx = { reload(), close(), changed() }
 *   onChange(what, u)    after a change ('name' | 'password' | 'avatar' | 'bot' | 'keys'), u updated
 *   onClose(changed, u)  when the dialog closes
 */
export function initAccountEdit(ops, { self = false, onChange, onClose, extra } = {}) {
  const dlg = document.createElement('dialog');
  dlg.className = 'edit-dialog';
  dlg.innerHTML = `
    <div class="edit-head"><button type="button" class="ed-avatar" title="Upload a new picture" aria-label="Upload a new picture"><span class="ed-avatar-pic"></span><span class="ed-avatar-over">${icon('upload')}</span></button><h2>${self ? 'Your account' : 'Edit <span class="ed-user"></span>'}</h2></div>
    <section>
      <h3>Display name</h3>
      <form class="ed-name-form edit-row">
        <input class="ed-name" ${NOPM} maxlength="40" autocomplete="off" aria-label="Display name">
        <button type="submit">${icon('check')}<span class="lbl">Save</span></button>
      </form>
      <p class="hint-text">Shown next to ${self ? 'your' : 'their'} colour in online games ${self ? 'you start or join' : 'they start or join'} from now on. Empty: the username.</p>
    </section>
    <section>
      <h3>Password</h3>
      <form class="ed-pw-form edit-col">
        ${self ? `<input type="password" class="ed-pw-current" ${NOPM} maxlength="1024" autocomplete="off" placeholder="Current password" required aria-label="Current password">` : ''}
        <div class="edit-row">
          <input type="password" class="ed-pw" ${NOPM} minlength="8" maxlength="1024" autocomplete="new-password" placeholder="New password, at least 8 characters" required aria-label="New password">
          <button type="submit">${icon('key-round')}<span class="lbl">${self ? 'Change password' : 'Set password'}</span></button>
        </div>
      </form>
      <p class="hint-text">${self ? 'Logs you out on your other devices.' : 'Logs the account out everywhere.'}</p>
    </section>
    <section>
      <h3>Profile picture</h3>
      <div class="edit-row">
        <button type="button" class="ed-upload">${icon('upload')}<span class="lbl">Upload new</span></button>
        <button type="button" class="ed-avatar-clear">${icon('image-off')}<span class="lbl">Remove</span></button>
        <input type="file" class="ed-file" accept="image/*" hidden>
      </div>
      <p class="hint-text">Click the picture at the top or Upload new; the middle square is used.${self ? ' To choose the part yourself, use Upload picture on your profile.' : ''}</p>
    </section>
    <section>
      <h3>Bot account</h3>
      <label class="check"><input type="checkbox" class="ed-bot"> A program plays this account with an API key; its games are rated on the Bots ladder from its next game.</label>
    </section>
    <section>
      <h3>API keys</h3>
      <div class="ed-keys"></div>
    </section>
    <section class="ed-extra" hidden></section>
    <p class="edit-msg"></p>
    <div class="buttons one">
      <button type="button" class="ed-close">${icon('x')}<span class="lbl">Close</span></button>
    </div>`;
  document.body.append(dlg);
  const $ = (sel) => dlg.querySelector(sel);

  let u = null; // account on display
  let changed = false;
  const msg = (text, bad = false) => {
    $('.edit-msg').textContent = text;
    $('.edit-msg').classList.toggle('bad', bad);
  };
  const keys = initApiKeys($('.ed-keys'), {
    create: (label) => ops.keyCreate(u, label),
    rotate: (id) => ops.keyRotate(u, id),
    revoke: (id) => ops.keyRevoke(u, id),
  }, {
    who: self ? 'your' : 'this account’s',
    onChange: (list) => {
      u.keys = list;
      changed = true;
      onChange?.('keys', u);
    },
  });

  function renderHead() {
    noteAvatar(u.username, u.avatar);
    $('.ed-avatar-pic').innerHTML = avatarHtml({ name: u.username, user: u.username }, 'xl', false);
    $('.ed-avatar-clear').disabled = !u.avatar;
  }

  /** Run one change; report it in the dialog. */
  async function run(what, work, done) {
    msg('Saving…');
    try {
      await work();
      changed = true;
      msg(done);
      onChange?.(what, u);
      return true;
    } catch (err) {
      msg(err.message || String(err), true);
      return false;
    }
  }

  $('.ed-name-form').addEventListener('submit', (e) => {
    e.preventDefault();
    run('name', async () => {
      const r = await ops.name(u, $('.ed-name').value);
      u.name = r.name ?? null;
      $('.ed-name').value = u.name || '';
    }, 'Display name saved.');
  });
  $('.ed-pw-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const ok = await run('password', () => ops.password(u, $('.ed-pw').value, self ? $('.ed-pw-current').value : undefined),
      self ? 'Password changed; your other devices are logged out.' : 'Password set; the account is logged out everywhere.');
    if (ok) dlg.querySelectorAll('input[type=password]').forEach((i) => (i.value = ''));
  });
  $('.ed-upload').addEventListener('click', () => $('.ed-file').click());
  $('.ed-avatar').addEventListener('click', () => $('.ed-file').click());
  $('.ed-file').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    run('avatar', async () => {
      u.avatar = (await ops.avatar(u, await fileToAvatar(file))).avatar;
      renderHead();
    }, 'Picture saved.');
  });
  $('.ed-avatar-clear').addEventListener('click', async () => {
    if (!(await confirmDialog(self ? 'Remove your picture?' : `Remove ${u.username}'s picture?`, { ok: 'Remove' }))) return;
    run('avatar', async () => {
      u.avatar = (await ops.avatar(u, null)).avatar;
      renderHead();
    }, 'Picture removed.');
  });
  $('.ed-bot').addEventListener('change', async (e) => {
    const on = e.target.checked;
    const ok = await run('bot', async () => {
      await ops.bot(u, on);
      u.bot = on;
    }, on ? 'Marked as a bot account: rated on the Bots ladder from its next game.' : 'No longer a bot account: rated with people from its next game.');
    if (!ok) e.target.checked = !on;
  });
  $('.ed-close').addEventListener('click', () => dlg.close());
  dlg.addEventListener('close', () => {
    const was = u;
    u = null;
    onClose?.(changed, was);
  });

  /** Load the account (ops.load(ref)) and show the dialog. Throws when it can't be loaded. */
  async function open(ref, keepChanged = false) {
    const acct = await ops.load(ref);
    u = acct;
    if (!keepChanged) changed = false;
    keys.load(u.keys);
    if (!self) $('.ed-user').textContent = u.username;
    $('.ed-name').value = u.name || '';
    $('.ed-name').placeholder = u.username;
    dlg.querySelectorAll('input[type=password]').forEach((i) => (i.value = ''));
    $('.ed-bot').checked = !!u.bot;
    msg('');
    renderHead();
    const ex = $('.ed-extra');
    ex.innerHTML = '';
    extra?.(u, ex, {
      reload: () => open(u.id, true),
      close: () => dlg.close(),
      changed: () => { changed = true; },
      msg,
    });
    ex.hidden = !ex.childElementCount;
    if (!dlg.open) dlg.showModal();
  }

  return { open };
}
