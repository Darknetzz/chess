// "My games" dialog: list, replay, delete, export and import saved games.
/* global $ */
import { store } from './store.js';
import { recordToPgn, parseImport, exportJson, download, today } from './pgn.js';
import { icon } from './icons.js';
import { confirmDialog } from './dialog.js';
import { playerHtml, kindOfName, seats, localUser } from './avatar.js';
import { esc } from './util.js';
import { api } from './api.js';
import { gameTable } from './gametable.js';

const side = (name, user) => ({ name: name || '?', user: user || null, kind: kindOfName(name) });
/** "White vs Black" of a saved game; an online game with one account on both sides shows by name only (seats()). */
function vs(g) {
  let p = { w: side(g.white, g.whiteUser), b: side(g.black, g.blackUser) };
  if (g.mode === 'net') p = seats(p.w, p.b);
  else p = { w: { ...p.w, user: localUser(g.white, p.w.user, api.user) }, b: { ...p.b, user: localUser(g.black, p.b.user, api.user) } };
  return `${playerHtml({ ...p.w, side: 'w' })} <span class="muted">vs</span> ${playerHtml({ ...p.b, side: 'b' })}`;
}
const RESULT_TEXT = { '1-0': '1–0', '0-1': '0–1', '1/2-1/2': '½–½', '*': 'in progress' };

/**
 * @param {object} opts
 *   onReplay(record)  -> open a game in replay mode
 *   onDeleted(id)     -> a game was deleted
 *   currentId()       -> id of the live game (highlighted)
 *   beforeOpen()      -> awaited before listing (flush pending saves)
 */
export function initLibrary({ onReplay, onDeleted, currentId, beforeOpen }) {
  const $modal = $('#games-modal');
  let games = [];

  const msg = (text) => $('#games-msg').text(text);

  /** The logged-in account's side in a saved game ('w' / 'b'), or null. */
  const mySide = (g) => {
    const me = api.user?.username.toLowerCase();
    if (!me) return null;
    // Account first; imported or local games may carry only the name.
    const is = (user, name) => (user || name || '').toLowerCase() === me;
    return is(g.whiteUser, g.white) ? 'w' : is(g.blackUser, g.black) ? 'b' : null;
  };
  const outcome = (g) => {
    const s = mySide(g);
    if (!s || !['1-0', '0-1'].includes(g.result)) return null;
    return (g.result === '1-0') === (s === 'w') ? 'won' : 'lost';
  };
  const list = gameTable('#games-list', {
    paging: 25,
    empty: 'No saved games yet. Games are saved automatically as you play.',
    filters: [
      ['', 'All games', null],
      ['open', 'In progress', (g) => g.result === '*'],
      ['won', 'Won', (g) => outcome(g) === 'won'],
      ['lost', 'Lost', (g) => outcome(g) === 'lost'],
      ['drawn', 'Drawn', (g) => g.result === '1/2-1/2'],
      ['net', 'Online', (g) => g.mode === 'net'],
      ['local', 'Local', (g) => g.mode !== 'net'],
    ],
    search: (g) => [g.white, g.black, g.whiteUser, g.blackUser, g.id].filter(Boolean).join(' '),
    row: (g) => {
      const cur = currentId();
      const date = g.createdAt ? new Date(g.createdAt * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '—';
      const n = Math.ceil(g.moves.length / 2);
      const sub = [g.title, g.termination, `${n} move${n === 1 ? '' : 's'}`].filter(Boolean).map(esc).join(' · ');
      // A saved game without a result is only "in progress" while it is on the board; the rest were left unfinished.
      const open = g.result === '*' && g.id !== cur;
      const resultText = open ? 'unfinished' : RESULT_TEXT[g.result] || esc(g.result);
      const resultTip = open ? ' title="Never finished. Resume it from the main menu, or Replay to the last move and continue."' : '';
      const cls = g.id === cur ? ' current' : open ? ' open' : '';
      return `<div class="game-row${cls}">
            <div class="game-info">
              <div class="game-players">${vs(g)}
                <span class="badge r${esc(g.result).replace(/[^0-9a-z]/gi, '')}"${resultTip}>${resultText}</span>
                ${g.assisted ? '<span class="badge" title="Stockfish analysis was used">hints</span>' : ''}
                ${g.id === cur ? '<span class="badge">current</span>' : ''}</div>
              <div class="game-sub muted">${esc(date)} · ${sub}</div>
            </div>
            <div class="game-actions">
              <button type="button" data-act="replay">${icon('play')}<span class="lbl">Replay</span></button>
              <button type="button" data-act="pgn" title="Download PGN">${icon('download')}<span class="lbl">PGN</span></button>
              <button type="button" data-act="delete" title="Delete" aria-label="Delete">${icon('trash-2')}</button>
            </div>
          </div>`;
    },
  });

  function render() {
    $('#games-where').text(store.remote() ? '(account)' : '(this browser)');
    // The game on the board first, then other unfinished ones, then the rest in saved order.
    const cur = currentId();
    const rank = (g) => (g.id === cur ? 0 : g.result === '*' ? 1 : 2);
    list.update(games.map((g, i) => [g, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([g]) => g));
  }

  async function refresh() {
    msg('Loading…');
    try {
      games = await store.list();
      msg('');
    } catch (err) {
      games = [];
      msg(`Could not load games: ${err.message || err}`);
    }
    render();
  }

  $('#games-list').on('click', 'button[data-act]', async (e) => {
    const g = list.record(e.currentTarget);
    if (!g) return;
    const act = e.currentTarget.dataset.act;
    if (act === 'replay') {
      $modal[0].close();
      onReplay(g);
    } else if (act === 'pgn') {
      try {
        download(recordToPgn(g), `chess-${(g.white || 'white').replace(/\W+/g, '_')}-vs-${(g.black || 'black').replace(/\W+/g, '_')}-${g.id}.pgn`, 'application/x-chess-pgn');
      } catch (err) {
        msg(`Export failed: ${err.message || err}`);
      }
    } else if (act === 'delete') {
      if (!(await confirmDialog(`Delete ${g.white || '?'} vs ${g.black || '?'}? This cannot be undone.`, { ok: 'Delete' }))) return;
      try {
        await store.remove(g.id);
        onDeleted(g.id);
        await refresh();
      } catch (err) {
        msg(`Delete failed: ${err.message || err}`);
      }
    }
  });

  function exportAll(kind) {
    if (!games.length) return msg('Nothing to export.');
    if (kind === 'json') return download(exportJson(games), `chess-games-${today()}.json`, 'application/json');
    const parts = [];
    let bad = 0;
    for (const g of games) {
      try {
        parts.push(recordToPgn(g));
      } catch {
        bad++;
      }
    }
    download(parts.join('\n\n') + '\n', `chess-games-${today()}.pgn`, 'application/x-chess-pgn');
    if (bad) msg(`${bad} corrupt game(s) skipped.`);
  }

  $('#games-export-pgn').on('click', () => exportAll('pgn'));
  $('#games-export-json').on('click', () => exportAll('json'));

  $('#games-import').on('click', () => {
    $('#import-box').prop('hidden', false);
    $('#import-text').val('').trigger('focus');
  });
  $('#import-cancel').on('click', () => $('#import-box').prop('hidden', true));
  $('#import-file').on('click', () => $('#games-file').trigger('click'));
  $('#games-file').on('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 5_000_000) return msg('File too large (max 5 MB).');
    $('#import-text').val(await file.text());
  });
  $('#import-go').on('click', async () => {
    const text = String($('#import-text').val());
    if (!text.trim()) return msg('Paste PGN/JSON or choose a file first.');
    const { games: parsed, errors } = parseImport(text);
    if (!parsed.length) return msg(`Nothing imported. ${errors.slice(0, 3).join(' · ')}`);
    msg(`Importing ${parsed.length} game(s)…`);
    try {
      await store.importMany(parsed);
      $('#import-box').prop('hidden', true);
      await refresh();
      const errText = errors.length ? ` ${errors.length} skipped: ${errors.slice(0, 3).join(' · ')}${errors.length > 3 ? ' …' : ''}` : '';
      msg(`Imported ${parsed.length} game(s).${errText}`);
    } catch (err) {
      msg(`Import failed: ${err.message || err}`);
    }
  });

  $('#games-close').on('click', () => $modal[0].close());

  return {
    async open() {
      $('#import-box').prop('hidden', true);
      $modal[0].showModal();
      await beforeOpen();
      await refresh();
    },
  };
}
