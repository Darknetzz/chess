// Game lists (My games, the home screen's lists) as DataTables: a search box, an optional filter menu and, for long lists, paging.
// One column holds the whole .game-row; the caller sorts the rows (ordering is off), so in-progress games can go first.
/* global $, DataTable */
import { esc } from './util.js';

const FEW = 5; // up to this many games and nothing typed or picked: hide the search and filter, short lists stay clean

/** Plain text of some HTML, for searching. */
const text = (html) => {
  const t = document.createElement('template'); // inert: no image loads
  t.innerHTML = html;
  return t.content.textContent.replace(/\s+/g, ' ').trim();
};

/**
 * @param {string} selector  an empty <table class="game-table">
 * @param {object} opts
 *   row(rec)        -> the .game-row HTML of one record
 *   search(rec)     -> extra text to search on (optional; the row's own text is always searched)
 *   filters         -> [[value, label, test(rec)], …]; the first is "all" (test may be null)
 *   paging          -> page length, or 0 for no paging (the list scrolls instead)
 *   empty, none     -> texts for an empty list and for no matches
 * @returns {{ table: object, update(rows: object[], emptyText?: string): void, record(el: Element): object }}
 */
export function gameTable(selector, { row, search = () => '', filters = null, paging = 0, empty = 'No games.', none = 'No games match.' }) {
  let filter = null;
  let $sel = null;
  if (filters) {
    $sel = $(`<select class="dt-input gt-filter" aria-label="Show">${filters.map(([v, label]) => `<option value="${esc(v)}">${esc(label)}</option>`).join('')}</select>`);
    $sel.on('change', () => {
      const f = filters.find(([v]) => v === $sel.val());
      filter = f?.[2] || null;
      table.search.fixed('filter', filter ? (s, rec) => filter(rec) : null);
      table.draw();
    });
  }
  const table = new DataTable(selector, {
    data: [],
    ordering: false,
    paging: paging > 0,
    pageLength: paging || 10,
    autoWidth: false,
    deferRender: true,
    columns: [{
      data: null,
      title: '',
      render: (v, type, rec) => (type === 'display' ? row(rec) : `${text(row(rec))} ${search(rec)}`),
    }],
    layout: {
      topStart: 'search',
      topEnd: $sel ? () => $sel[0] : null,
      bottomStart: paging ? 'info' : null,
      bottomEnd: paging ? 'paging' : null,
    },
    language: { search: '', searchPlaceholder: 'Search games', emptyTable: empty, zeroRecords: none, info: '_START_–_END_ of _TOTAL_', infoEmpty: '', infoFiltered: '(of _MAX_)' },
  });
  const $box = $(table.table().container()).addClass('game-dt');
  const few = () => {
    $box.toggleClass('few', table.rows().count() <= FEW && !table.search() && !filter);
    $box.toggleClass('one-page', table.page.info().pages <= 1);
  };
  table.on('draw', few);
  few();
  return {
    table,
    /** Replace the rows, keeping search, filter and page. emptyText overrides the empty-list text (e.g. "Not available"). */
    update(rows, emptyText = empty) {
      table.settings()[0].language.emptyTable = emptyText;
      table.clear().rows.add(rows).draw(false);
    },
    record: (el) => table.row(el.closest('tr')).data(),
  };
}
