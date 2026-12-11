// Settings dialog: renders the form from the current settings and reports changes.
/* global $ */
import { BOARD_THEMES, PIECE_SETS, DEFAULTS, GAME_KEYS, ENGINE_HASH_MB, boardColors } from './settings.js';
import { maxEngineThreads, engineThreads } from './engine.js';
import { pieceUrl } from './board.js';
import { enhanceSelect } from './preview-select.js';
import { hydrateIcons } from './icons.js';

// The dialog itself, shared by the board page and the admin page. Added when this module loads, so other
// modules (the Stockfish select in app.js) find its elements at start.
const MODAL_HTML = `
  <dialog id="settings-modal" class="wide-dialog">
    <h2><i data-icon="settings"></i>Settings</h2>
    <form id="settings-form" class="settings">
      <fieldset class="board-fieldset">
        <legend><i data-icon="layout-grid"></i>Board</legend>
        <label>Theme <select name="boardTheme"></select></label>
        <label class="custom-only">Light squares <input type="color" name="lightColor"></label>
        <label class="custom-only">Dark squares <input type="color" name="darkColor"></label>
        <label>Highlight <input type="color" name="highlightColor"></label>
        <label>Pieces <select name="pieceSet"></select></label>
        <div class="piece-preview" id="piece-preview"></div>
        <label>Coordinates
          <select name="coordMode">
            <option value="off">Off</option>
            <option value="edge">Board edges</option>
            <option value="all">Every tile</option>
          </select>
        </label>
        <label>Max board size <output id="size-out"></output>
          <input type="range" name="boardSize" min="320" max="1200" step="20">
        </label>
      </fieldset>
      <fieldset>
        <legend><i data-icon="sliders-horizontal"></i>Behaviour</legend>
        <label class="check"><input type="checkbox" name="showHints"> Show legal moves</label>
        <label class="check"><input type="checkbox" name="showLastMove"> Highlight last move</label>
        <label class="check"><input type="checkbox" name="showCheck"> Highlight check</label>
        <label class="check"><input type="checkbox" name="autoQueen"> Always promote to queen</label>
        <label class="check"><input type="checkbox" name="confirmActions"> Confirm new game / resign</label>
        <label class="check"><input type="checkbox" name="confirmMove"> Confirm moves in online games</label>
        <label class="engine-mode" title="Marks live games as assisted">Stockfish <select id="settings-engine"></select></label>
        <label>Appearance
          <select name="uiTheme">
            <option value="system">System</option>
            <option value="light">Light</option>
            <option value="dark">Dark</option>
          </select>
        </label>
      </fieldset>
      <fieldset>
        <legend><i data-icon="volume-2"></i>Motion &amp; sound</legend>
        <label>Move animation
          <select name="animation">
            <option value="off">Off</option>
            <option value="fast">Fast</option>
            <option value="normal">Normal</option>
            <option value="slow">Slow</option>
          </select>
        </label>
        <label class="check"><input type="checkbox" name="sound"> Sounds</label>
        <label>Volume <input type="range" name="volume" min="0" max="100" step="5"></label>
        <label>Replay speed (s/move) <input type="number" name="autoplaySpeed" min="0.25" max="5" step="0.25"></label>
      </fieldset>
      <fieldset>
        <legend><i data-icon="cpu"></i>Analysis engine</legend>
        <label>Threads <select name="engineThreads"></select></label>
        <label title="Memory for the engine's transposition table: positions it has already searched. More helps deep analysis a little; it uses that much RAM in this tab.">Hash <select name="engineHash"></select></label>
        <label>Search depth <input type="number" name="analysisDepth" min="10" max="60" step="1"></label>
        <p class="settings-note" id="engine-note"></p>
      </fieldset>
      <fieldset class="apikey-fieldset" id="apikey-fieldset" hidden>
        <legend><i data-icon="key-round"></i>API keys</legend>
        <p class="muted">Read-only access to <b>My games</b> for the chess MCP server (<code>list_library_games</code>, <code>create_game</code> with <code>library_game_id</code>). A key can't change your saved games, but it does name your account: an agent using it can get new tokens (<code>recover_token</code>) for games it created with it. Make one key per program, each with its own label, so you can rotate or revoke it alone. A key is shown once, when it is made.</p>
        <div id="apikeys"></div>
        <p id="apikey-error" class="modal-error"></p>
        <label class="check"><input type="checkbox" id="account-bot"> Bot account</label>
        <p class="muted">For a program that plays chess: it plays with this account's API key (header <code>X-Api-Key</code>; <code>BOT_KEY</code> for <code>bot/mcp.mjs</code> and <code>bot/random_bot.mjs</code>), so its sides count in ranked games. Bot games are rated on their own <b>Bots</b> ladder, apart from games between people.</p>
        <label class="check"><input type="checkbox" id="account-feed-hidden"> Hide my games from the public feeds</label>
        <p class="muted">Your games are left out of <b>Playing now</b> and <b>Latest results</b> on the Stats page. Ratings, the leaderboard and your profile stay as they are.</p>
      </fieldset>
    </form>
    <p id="settings-msg" class="modal-error"></p>
    <div class="buttons">
      <button type="button" id="settings-reset"><i data-icon="rotate-ccw"></i><span class="lbl">Reset to defaults</span></button>
      <button type="button" id="settings-close"><i data-icon="x"></i><span class="lbl">Close</span></button>
    </div>
  </dialog>
`;
if (!document.getElementById('settings-modal')) {
  document.body.insertAdjacentHTML('beforeend', MODAL_HTML);
  hydrateIcons(document.getElementById('settings-modal'));
}

/**
 * @param {object} opts
 *   get() -> current settings
 *   onChange(patch) -> apply a partial settings update
 *   engine          -> show the Stockfish help select (it belongs to the game on the board; false on the admin page)
 */
export function initSettingsUi({ get, onChange, engine = true }) {
  const $modal = $('#settings-modal');
  const $form = $('#settings-form');
  if (!engine) $form.find('.engine-mode').remove();

  $form.find('[name=boardTheme]').html(Object.entries(BOARD_THEMES).map(([k, t]) => `<option value="${k}">${t.label}</option>`).join(''));
  $form.find('[name=pieceSet]').html(Object.entries(PIECE_SETS).map(([k, label]) => `<option value="${k}">${label}</option>`).join(''));

  const maxThreads = maxEngineThreads();
  $form.find('[name=engineThreads]').html(
    [`<option value="0">Auto (${engineThreads(0)})</option>`, ...Array.from({ length: maxThreads }, (_, i) => `<option value="${i + 1}">${i + 1}</option>`)].join(''),
  );
  $form.find('[name=engineHash]').html(ENGINE_HASH_MB.map((mb) => `<option value="${mb}">${mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`}</option>`).join(''));
  $('#engine-note').text(maxThreads > 1
    ? `${maxThreads} CPU threads available.`
    : 'Multi-threading unavailable here (needs a cross-origin isolated page), so the engine uses one thread.');

  const pickers = Object.entries(previewRenderers(get)).map(([name, render]) => enhanceSelect($form.find(`[name=${name}]`)[0], render));

  function fill() {
    const s = get();
    $form.find('[name]').each((_, el) => {
      const v = s[el.name];
      if (v === undefined) return;
      if (el.type === 'checkbox') el.checked = !!v;
      else if (el.name === 'engineThreads') el.value = String(Math.min(v, maxThreads));
      else el.value = String(v);
    });
    // Custom colour pickers start from the active theme so switching to "custom" is seamless.
    const { light, dark } = boardColors(s);
    if (s.boardTheme !== 'custom') {
      $form.find('[name=lightColor]').val(light);
      $form.find('[name=darkColor]').val(dark);
    }
    $form.find('.custom-only').prop('hidden', s.boardTheme !== 'custom');
    $('#size-out').text(`${s.boardSize}px`);
    $('#piece-preview').html(
      ['wK', 'wQ', 'wN', 'bK', 'bQ', 'bN'].map((p) => `<img src="${pieceUrl(p[0], p[1].toLowerCase())}" alt="">`).join(''),
    );
    pickers.forEach((p) => p.refresh());
  }

  $form.on('input change', '[name]', (e) => {
    const el = e.target;
    let v;
    if (el.type === 'checkbox') v = el.checked;
    else if (el.type === 'range' || el.type === 'number') {
      v = Number(el.value);
      if (!Number.isFinite(v) || el.value === '') return;
    } else v = typeof DEFAULTS[el.name] === 'number' ? Number(el.value) : el.value;
    const patch = { [el.name]: v };
    if (el.name === 'boardTheme' && v === 'custom') {
      patch.lightColor = String($form.find('[name=lightColor]').val());
      patch.darkColor = String($form.find('[name=darkColor]').val());
    }
    onChange(patch);
    fill();
  });
  $form.on('submit', (e) => e.preventDefault());

  $('#settings-reset').on('click', () => {
    const keep = Object.fromEntries(GAME_KEYS.map((k) => [k, get()[k]]));
    onChange({ ...DEFAULTS, ...keep });
    fill();
  });
  $('#settings-close').on('click', () => $modal[0].close());

  return {
    open() {
      fill();
      $('#settings-msg').text('');
      $modal[0].showModal();
    },
    message: (text) => $('#settings-msg').text(text),
  };
}

/** Small visual previews for the dropdown pickers, keyed by setting name. */
function previewRenderers(get) {
  const checker = (light, dark) => `<span class="pv-checker" style="--l:${light};--d:${dark}"></span>`;
  return {
    boardTheme(k) {
      const t = BOARD_THEMES[k];
      const s = get();
      return t?.light ? checker(t.light, t.dark) : checker(s.lightColor, s.darkColor);
    },
    pieceSet(set) {
      return `<span class="pv-pieces">${['wK', 'wN', 'bQ'].map((p) => `<img src="${pieceUrl(p[0], p[1].toLowerCase(), set)}" alt="">`).join('')}</span>`;
    },
    coordMode(mode) {
      const { light, dark } = boardColors(get());
      let svg = '';
      for (let r = 0; r < 2; r++) {
        for (let f = 0; f < 2; f++) {
          const isLight = (r + f) % 2 === 0;
          const fill = isLight ? dark : light;
          svg += `<rect x="${f * 8}" y="${r * 8}" width="8" height="8" fill="${isLight ? light : dark}"/>`;
          if (mode === 'all' || (mode === 'edge' && f === 0)) svg += `<text x="${f * 8 + 0.8}" y="${r * 8 + 4.2}" fill="${fill}">${2 - r}</text>`;
          if (mode === 'all' || (mode === 'edge' && r === 1)) svg += `<text x="${f * 8 + 7.3}" y="${r * 8 + 7.5}" fill="${fill}" text-anchor="end">${'ab'[f]}</text>`;
        }
      }
      return `<svg class="pv-coords" viewBox="0 0 16 16" aria-hidden="true">${svg}</svg>`;
    },
    uiTheme(mode) {
      return `<span class="pv-ui pv-ui-${mode}"><span>Aa</span></span>`;
    },
  };
}
