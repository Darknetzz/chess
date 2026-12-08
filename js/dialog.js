// In-page replacements for window.confirm() / window.alert(): same look as the other dialogs, Promise-based.
import { icon } from './icons.js';

let dlg = null;
let settle = null; // resolves the open question

function answer(value) {
  const done = settle;
  settle = null;
  if (dlg.open) dlg.close();
  done?.(value);
}

function build() {
  dlg = document.createElement('dialog');
  dlg.id = 'ask-modal';
  dlg.className = 'fairplay';
  dlg.innerHTML = `<p id="ask-text"></p>
    <div class="buttons">
      <button type="button" id="ask-ok">${icon('check')}<span class="lbl">OK</span></button>
      <button type="button" id="ask-cancel">${icon('x')}<span class="lbl">Cancel</span></button>
    </div>`;
  dlg.querySelector('#ask-ok').addEventListener('click', () => answer(true));
  dlg.querySelector('#ask-cancel').addEventListener('click', () => answer(false));
  dlg.addEventListener('cancel', (e) => { e.preventDefault(); answer(false); }); // Esc
  dlg.addEventListener('close', () => !dlg.open && answer(false)); // closed any other way (a late event after reopening is ignored)
  document.body.append(dlg);
  return dlg;
}

function open(text, { ok = 'OK', cancel = 'Cancel' } = {}) {
  const d = dlg || build();
  if (settle) answer(false); // a newer question replaces an unanswered one
  d.querySelector('#ask-text').textContent = text;
  d.querySelector('#ask-ok .lbl').textContent = ok;
  const c = d.querySelector('#ask-cancel');
  c.hidden = !cancel;
  if (cancel) c.querySelector('.lbl').textContent = cancel;
  d.querySelector('.buttons').classList.toggle('one', !cancel);
  return new Promise((resolve) => {
    settle = resolve;
    d.showModal();
    d.querySelector('#ask-ok').focus();
  });
}

// A click outside the topmost open dialog dismisses it like Esc: a cancelable 'cancel' event first,
// so dialogs that must be answered (preventDefault) stay open. Press and release must both be outside,
// so a text selection dragged out of the dialog doesn't close it.
const topDialog = () => [...document.querySelectorAll('dialog[open]')].pop();
const outside = (d, e) => {
  const r = d.getBoundingClientRect();
  return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
};
let pressed = null;
document.addEventListener('pointerdown', (e) => {
  const d = topDialog();
  pressed = d && e.isPrimary && e.button === 0 && outside(d, e) ? d : null;
}, true);
document.addEventListener('click', (e) => {
  const d = pressed;
  pressed = null;
  if (!d || !d.open || d !== topDialog() || !outside(d, e)) return;
  if (d.dispatchEvent(new Event('cancel', { cancelable: true }))) d.close();
}, true);

/** Resolves true on OK, false on Cancel / Esc. */
export const confirmDialog = (text, labels) => open(text, labels);

/** Resolves once dismissed. */
export const alertDialog = (text) => open(text, { cancel: null }).then(() => {});
