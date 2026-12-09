// API key list with create / rotate / revoke, shared by Settings (your own keys) and the admin page's Edit dialog (any account).
// Keys are stored as hashes: a new or rotated key is shown once, right after it is made.
import { icon } from './icons.js';
import { esc } from './util.js';
import { confirmDialog } from './dialog.js';

const fmtDay = (s) => new Date(s * 1000).toLocaleDateString([], { dateStyle: 'medium' });
const fmtTime = (s) => new Date(s * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/**
 * @param {HTMLElement} root  empty container; the manager fills it
 * @param {object} ops        each returns a Promise: create(label) and rotate(id) -> {key, keys}, revoke(id) -> {keys}
 * @param {object} [opts]     onChange(keys) after the list changed; who: 'your' / "alice's" for the confirm texts
 */
export function initApiKeys(root, ops, { onChange, who = 'this' } = {}) {
  root.classList.add('apikeys');
  root.innerHTML = `<div class="apikeys-list"></div>
    <div class="copy-row apikeys-new" hidden><input readonly data-bwignore data-1p-ignore data-lpignore="true" aria-label="New API key"><button type="button" class="ak-copy" title="Copy">${icon('copy')}</button></div>
    <p class="apikeys-note muted" hidden></p>
    <div class="apikeys-add">
      <input class="ak-label" maxlength="40" placeholder="Label, e.g. MCP or my bot" autocomplete="off" data-bwignore data-1p-ignore data-lpignore="true">
      <button type="button" class="ak-add">${icon('square-plus')}<span class="lbl">New key</span></button>
    </div>
    <p class="apikeys-error modal-error"></p>`;
  const $ = (sel) => root.querySelector(sel);
  let keys = [];
  let busy = false;

  const error = (msg) => ($('.apikeys-error').textContent = msg);
  function reveal(key, label) {
    $('.apikeys-new').hidden = !key;
    $('.apikeys-new input').value = key || '';
    $('.apikeys-note').hidden = !key;
    $('.apikeys-note').textContent = key ? `New key “${label}”: copy it now, it is not shown again.` : '';
  }

  function render() {
    $('.apikeys-list').innerHTML = keys.length
      ? `<table class="apikeys-table"><tbody>${keys.map((k) => `<tr data-id="${k.id}">
          <td><b>${esc(k.label || 'Key')}</b><br><span class="muted mono">${k.prefix ? `${esc(k.prefix)}…` : 'older key'}</span></td>
          <td class="muted">Created ${esc(fmtDay(k.created_at))}<br>${k.last_used ? `<span title="${esc(fmtTime(k.last_used))}">Used ${esc(fmtDay(k.last_used))}</span>` : 'Never used'}</td>
          <td class="ak-acts"><button type="button" data-ak="rotate" title="Rotate: replace with a new key, same label">${icon('rotate-ccw')}</button><button type="button" data-ak="revoke" title="Revoke">${icon('trash-2')}</button></td>
        </tr>`).join('')}</tbody></table>`
      : '<p class="muted">No API keys.</p>';
  }

  /** Show a list (from the server) and forget a key shown earlier. */
  function load(list) {
    keys = list || [];
    reveal(null);
    error('');
    $('.ak-label').value = '';
    render();
  }

  async function run(work, label) {
    if (busy) return;
    busy = true;
    error('');
    try {
      const r = await work();
      keys = r.keys;
      render();
      reveal(r.key || null, label);
      onChange?.(keys);
    } catch (err) {
      error(err.message || String(err));
    } finally {
      busy = false;
    }
  }

  // No <form>: the manager may sit inside another form (Settings).
  $('.ak-label').addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    create();
  });
  $('.ak-add').addEventListener('click', () => create());
  function create() {
    const label = $('.ak-label').value.trim();
    run(async () => {
      const r = await ops.create(label);
      $('.ak-label').value = '';
      return r;
    }, label || 'Key');
  }
  $('.apikeys-list').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-ak]');
    if (!b) return;
    const k = keys.find((x) => x.id === Number(b.closest('tr').dataset.id));
    if (!k) return;
    const name = `${who} key “${k.label || 'Key'}”`;
    if (b.dataset.ak === 'rotate') {
      if (!(await confirmDialog(`Rotate ${name}? It gets a new value; anything using the old one stops working until it gets the new one.`, { ok: 'Rotate' }))) return;
      run(() => ops.rotate(k.id), k.label);
    } else {
      if (!(await confirmDialog(`Revoke ${name}? Anything using it loses access.`, { ok: 'Revoke' }))) return;
      run(() => ops.revoke(k.id));
    }
  });
  $('.ak-copy').addEventListener('click', async () => {
    const input = $('.apikeys-new input');
    input.select();
    try {
      await navigator.clipboard.writeText(input.value);
    } catch {
      document.execCommand('copy');
    }
  });

  return { load };
}
