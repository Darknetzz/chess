/* global $ */
import { Chess, DEFAULT_POSITION } from '../vendor/chess.js/chess.js';
import { Board, pieceUrl, setPieceSet } from './board.js';
import { Engine, Analyzer } from './engine.js';
import * as Settings from './settings.js';
import { play as playSound } from './sound.js';
import { api } from './api.js';
import { store } from './store.js';
import { recordToPgn, pgnToRecord, toUci, fromUci, download, today } from './pgn.js';
import { initSettingsUi } from './settings-ui.js';
import { initAccount } from './account.js';
import { initLibrary } from './library.js';
import { hydrateIcons, setButton, icon } from './icons.js';
import { remoteFromUrl, botApi, netStore, gameLink } from './botgame.js';
import { premoveDests, applyPremoves } from './premove.js';
import { engineModeSelect, modeOf } from './engine-mode.js';
import { confirmDialog, alertDialog } from './dialog.js';
import { enhanceSelect } from './preview-select.js';
import { initProfile } from './profile.js';
import { initAccountEdit } from './account-edit.js';
import { initMenu } from './menu.js';
import { avatarHtml, playerHtml, kindOfName, seats } from './avatar.js';
import { esc, endText, ratedText, USERNAME_RE } from './util.js';
import { initFairPlay, fairUpdate, fairMark } from './fairplay.js';

hydrateIcons();

const STATE_KEY = 'chess.state.v2';
const OLD_STATE_KEY = 'chess.state.v1';
const COORD_MODES = ['off', 'edge', 'all'];
const COORD_LABELS = { off: 'Coords: off', edge: 'Coords: edges', all: 'Coords: all' };
const VALUES = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const START_COUNT = { p: 8, n: 2, b: 2, r: 2, q: 1 };
const COLOR_NAME = { w: 'White', b: 'Black' };
const BOT_PAUSE_MS = 350; // minimum gap between the player's move landing and the bot's reply
const RESULT_TEXT = { '1-0': 'White wins', '0-1': 'Black wins', '1/2-1/2': 'Draw', '*': 'Unfinished' };

// ?coi: copies cached before the COOP/COEP headers lack COEP, and Chrome refuses them as workers.
const STOCKFISH_URL = new URL('../vendor/stockfish/stockfish-19-lite-single.js?coi', import.meta.url);
const STOCKFISH_MT_URL = new URL('../vendor/stockfish/stockfish-19-lite.js?coi', import.meta.url);
const engine = new Engine(STOCKFISH_URL);
const analyzer = new Analyzer({ single: STOCKFISH_URL, multi: STOCKFISH_MT_URL });

// ---- State -----------------------------------------------------------------
const state = {
  startFen: DEFAULT_POSITION,
  history: [], // [{ from, to, promotion, san }]
  ply: 0, // number of history moves applied to the shown position
  humanColor: 'w',
  resigned: null, // how the live game ended early: colour that resigned, or 'draw' (agreed with the bot)
  gameId: null, // id in the store (number = account, string = local)
  createdAt: null,
  gameToken: 0, // bumps whenever a different game becomes live
  assisted: false, // Stockfish analysis was shown during the live game
  evalBar: false, // this game shows the eval bar (chosen in the New game dialog or with E)
  settings: Settings.loadLocal(),
  replay: null, // { rec, live: snapshot of the live game }
};
let game = new Chess();
// Stockfish help dropdowns: toolbar + Settings show the current mode, the New game dialog picks the game's rule.
const engineSelects = ['#engine-mode', '#settings-engine'].map((sel) => engineModeSelect($(sel)[0], (m) => setEngineMode(m)));
const ngEngine = engineModeSelect($('#ng-engine')[0], () => syncNewGameForm());
// "You play": a king of that colour (Random: half white, half black) in the current piece set.
const ngSide = enhanceSelect($('#ng-side')[0], (c) => `<span class="pv-side pv-side-${c}">${
  (c === 'random' ? ['w', 'b'] : [c]).map((k) => `<img src="${pieceUrl(k, 'k')}" alt="">`).join('')}</span>`);
let thinking = false;
let thinkToken = 0;
let engineError = null;
let saveError = null;
let pendingAnim = null;
let autoplayTimer = null;
let premoves = []; // online games: moves queued during the opponent's turn [{ from, to, promotion }]
let pendingMove = null; // online games with "confirm moves": played on the board, not sent yet { from, to, promotion, san }
// Local game vs Stockfish: its answer to a draw offer, shown in the status line until the position changes.
let drawNote = null; // { key, text, deciding }
const localDrawKey = () => `${state.gameToken}|${state.history.length}`;
// Server-refereed bot API game (?game=<id>[#token=<t>]). Every live game except the local analysis board is one.
// { id, token, engineToken, engineLevel, invite, botToken, saved, side, server, busy, engineBusy, error }
const joinedByLink = /token=/.test(location.hash + location.search); // opened an invite (play-as) link
const remote = remoteFromUrl();
if (remote) Object.assign(remote, { side: null, server: null, busy: false, engineBusy: false, error: null });

const opposite = (c) => (c === 'w' ? 'b' : 'w');
const isBot = () => state.settings.mode === 'bot' && !state.replay && !remote;
const startTurn = () => state.startFen.split(' ')[1];
const turnAt = (ply) => (ply % 2 === 0 ? startTurn() : opposite(startTurn()));
const atEnd = () => state.ply === state.history.length;
const nowSec = () => Math.floor(Date.now() / 1000);

function rebuild() {
  game = new Chess(state.startFen);
  for (let i = 0; i < state.ply; i++) {
    const { from, to, promotion } = state.history[i];
    game.move({ from, to, promotion });
  }
}

/** Outcome of a chess.js position (+ resignation or agreed draw) as { result, termination }. */
function outcomeOf(g, resigned) {
  if (resigned === 'draw') return { result: '1/2-1/2', termination: 'Draw agreed' };
  if (resigned) return { result: resigned === 'w' ? '0-1' : '1-0', termination: `${COLOR_NAME[resigned]} resigned` };
  if (g.isCheckmate()) return { result: g.turn() === 'w' ? '0-1' : '1-0', termination: 'Checkmate' };
  if (g.isStalemate()) return { result: '1/2-1/2', termination: 'Stalemate' };
  if (g.isInsufficientMaterial()) return { result: '1/2-1/2', termination: 'Insufficient material' };
  if (g.isThreefoldRepetition()) return { result: '1/2-1/2', termination: 'Threefold repetition' };
  if (g.isDrawByFiftyMoves()) return { result: '1/2-1/2', termination: '50-move rule' };
  return { result: '*', termination: '' };
}

const isOver = () => (remote ? remote.server?.status !== 'ongoing' : game.isGameOver() || (!!state.resigned && atEnd()));

// ---- Persistence of the live game -------------------------------------------
function liveSnapshot() {
  const { startFen, history, ply, humanColor, resigned, gameId, createdAt, gameToken, assisted, evalBar } = state;
  return { startFen, history, ply, humanColor, resigned, gameId, createdAt, gameToken, assisted, evalBar };
}

function persist() {
  if (remote) return;
  try {
    const s = state.replay ? state.replay.live : liveSnapshot();
    const data = { ...s, history: s.history.map(({ from, to, promotion }) => ({ from, to, promotion })) };
    delete data.gameToken;
    localStorage.setItem(STATE_KEY, JSON.stringify(data));
  } catch {
    /* storage unavailable: ignore */
  }
}

function restore() {
  let data;
  try {
    data = JSON.parse(localStorage.getItem(STATE_KEY) || localStorage.getItem(OLD_STATE_KEY) || 'null');
  } catch {
    data = null;
  }
  if (!data) return;
  try {
    const g = new Chess(data.startFen || DEFAULT_POSITION);
    const history = [];
    for (const m of data.history || []) {
      const r = g.move({ from: m.from, to: m.to, promotion: m.promotion });
      history.push({ from: r.from, to: r.to, promotion: r.promotion, san: r.san });
    }
    state.startFen = data.startFen || DEFAULT_POSITION;
    state.history = history;
    state.ply = Math.max(0, Math.min(history.length, data.ply ?? history.length));
    state.humanColor = data.humanColor === 'b' ? 'b' : 'w';
    state.resigned = ['w', 'b', 'draw'].includes(data.resigned) ? data.resigned : null;
    state.gameId = typeof data.gameId === 'number' || typeof data.gameId === 'string' ? data.gameId : null;
    state.createdAt = Number.isInteger(data.createdAt) ? data.createdAt : null;
    state.assisted = data.assisted === true;
    state.evalBar = data.evalBar === true;
  } catch {
    /* corrupt saved game: start fresh */
  }
}

// ---- Saved games (autosave to account or local list) --------------------------
let saveTimer = null;
let savedSig = null;
let saveChain = Promise.resolve();
const idsByToken = new Map();

/** Both players of the game on screen as { w, b }, each { name, user, kind }: user = account username, kind = 'engine' | 'bot' | null. */
function players() {
  const r = state.replay?.rec;
  if (r) {
    const p = (name, user) => ({ name: name || '?', user: user || null, kind: kindOfName(name) });
    return { w: p(r.white, r.whiteUser), b: p(r.black, r.blackUser) };
  }
  if (remote) {
    const p = (c) => {
      const s = remote.server?.players?.[c === 'w' ? 'white' : 'black'] || {};
      const engine = !!s.engine || !!s.browser_engine || netEngineSide() === c;
      return { name: s.name || COLOR_NAME[c], user: s.user || null, bot: !!s.bot, kind: engine ? 'engine' : s.user ? null : kindOfName(s.name) };
    };
    return { w: p('w'), b: p('b') };
  }
  const me = { name: api.user?.username || 'Player', user: api.user?.username || null, kind: null };
  if (state.settings.mode !== 'bot') return { w: me, b: me };
  const bot = { name: `Stockfish (level ${state.settings.level})`, user: null, kind: 'engine' };
  return state.humanColor === 'w' ? { w: me, b: bot } : { w: bot, b: me };
}

/** players() as shown: in an online game (live or replayed), one account on both sides shows by name only (seats()). */
function shownPlayers() {
  const who = players();
  const net = state.replay ? state.replay.rec.mode === 'net' : !!remote;
  return net ? seats(who.w, who.b) : who;
}

/** Names and accounts of the live game's players, as saved-game fields. */
function playerNames() {
  const { w, b } = players();
  return { white: w.name, black: b.name, whiteUser: w.user || '', blackUser: b.user || '' };
}

/** Set an element's HTML only when it changed (re-creating avatar pictures makes them flicker). */
const shownHtml = new WeakMap();
function setHtml(sel, html) {
  const el = $(sel)[0];
  if (!el || shownHtml.get(el) === html) return;
  shownHtml.set(el, html);
  el.innerHTML = html;
}

function liveRecord() {
  const g = atEnd() ? game : (() => {
    const c = new Chess(state.startFen);
    state.history.forEach(({ from, to, promotion }) => c.move({ from, to, promotion }));
    return c;
  })();
  const { result, termination } = outcomeOf(g, state.resigned);
  return {
    id: state.gameId,
    createdAt: state.createdAt || nowSec(),
    startFen: state.startFen,
    moves: state.history.map(toUci),
    result,
    termination,
    mode: state.settings.mode,
    humanColor: state.humanColor,
    botLevel: state.settings.mode === 'bot' ? state.settings.level : null,
    ...playerNames(),
    title: '',
    assisted: state.assisted,
  };
}

const saveSig = () => `${state.gameToken}|${state.history.map(toUci).join(' ')}|${state.resigned || ''}|${state.settings.mode}|${state.humanColor}|${state.assisted}`;

let storeReady = false; // set once we know whether saves go to the account or this browser

function scheduleSave() {
  if (!storeReady || remote || state.replay || !state.history.length) return;
  if (saveSig() === savedSig) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flushSave, 600);
}

/** Save the live game now (if it changed); resolves when all queued saves are done. */
function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (storeReady && !remote && !state.replay && state.history.length && saveSig() !== savedSig) {
    const sig = saveSig();
    const rec = liveRecord();
    const token = state.gameToken;
    if (!state.createdAt) state.createdAt = rec.createdAt;
    savedSig = sig;
    saveChain = saveChain.then(async () => {
      rec.id = rec.id ?? idsByToken.get(token) ?? null;
      // An id from the other store (local vs account) can't be updated there: create instead.
      if (rec.id !== null && (typeof rec.id === 'number') !== store.remote()) rec.id = null;
      try {
        const saved = await store.save(rec);
        idsByToken.set(token, saved.id);
        if (token === state.gameToken && !state.replay) state.gameId = saved.id;
        else if (state.replay?.live.gameToken === token) state.replay.live.gameId = saved.id;
        saveError = null;
        persist();
      } catch (err) {
        console.error(err);
        if (savedSig === sig) savedSig = null;
        saveError = `Not saved: ${err.message || err}`;
      }
      renderStatus();
    });
  }
  return saveChain;
}

function startNewIdentity(id = null, createdAt = null) {
  state.gameToken++;
  state.gameId = id;
  state.createdAt = createdAt;
  savedSig = null;
}

// ---- Board -----------------------------------------------------------------
const board = new Board($('#board'), {
  getMoves: (square) => (premoveMode() ? premoveDests(displayPieces(), square) : game.moves({ square, verbose: true })),
  onMove: (from, to, promotion, dragged) => {
    if (remote && premoveMode()) return addPremove({ from, to, promotion });
    if (remote) return remoteMove({ from, to, promotion }, !dragged);
    if (playMove({ from, to, promotion }, !dragged)) maybeBotMove();
  },
  onRightClick: () => clearPremoves(),
});

function piecesMap(g = game) {
  const map = {};
  for (const row of g.board()) for (const p of row) if (p) map[p.square] = { type: p.type, color: p.color };
  return map;
}

/** What the board shows: the position plus a move awaiting confirmation plus queued premoves. */
function displayPieces() {
  let pieces = piecesMap();
  if (pendingMove) {
    const g = new Chess(game.fen());
    g.move(pendingMove);
    pieces = piecesMap(g);
  }
  return premoves.length ? applyPremoves(pieces, premoves) : pieces;
}

// ---- Premoves & move confirmation (online games) ---------------------------------
/** Playing an online game that is going on, at the latest position, whose host allowed premoves. */
const canPremove = () => !!remote?.side && remote.server?.premoves !== false && remote.server?.status === 'ongoing' && atEnd();
/** The board takes premoves now: it's the opponent's turn or our move is still on its way to the server. */
const premoveMode = () => canPremove() && !pendingMove && (remote.busy || game.turn() !== remote.side);

function addPremove(m) {
  premoves.push(m);
  update();
}

function clearPremoves() {
  if (!premoves.length) return;
  premoves = [];
  update();
}

/** Play the first queued premove if it's our turn; drop the whole queue if it isn't legal (or can't be played). */
function runPremove() {
  if (!premoves.length) return;
  if (!canPremove()) return clearPremoves();
  if (remote.busy || pendingMove || game.turn() !== remote.side) return;
  const m = premoves.shift();
  const legal = game.moves({ verbose: true }).some((x) => x.from === m.from && x.to === m.to && (x.promotion || null) === (m.promotion || null));
  if (!legal) return clearPremoves();
  remoteMove(m, true, true);
}

function confirmPending() {
  if (!pendingMove) return;
  const m = pendingMove;
  pendingMove = null;
  remoteMove(m, false, true);
}

function cancelPending() {
  if (!pendingMove) return;
  pendingMove = null;
  update();
}

function kingSquare(color) {
  for (const row of game.board()) for (const p of row) if (p && p.type === 'k' && p.color === color) return p.square;
  return null;
}

function movableColor() {
  if (remote) {
    if (premoveMode()) return remote.side;
    return remote.side && !remote.busy && !pendingMove && !isOver() && atEnd() && game.turn() === remote.side ? remote.side : null;
  }
  if (state.replay || isOver()) return null;
  if (!isBot()) return 'both';
  if (thinking) return null;
  return game.turn() === state.humanColor ? state.humanColor : null;
}

// ---- Moves -----------------------------------------------------------------
function moveSound(res) {
  if (!state.settings.sound) return;
  const kind = game.isGameOver() ? 'end' : game.inCheck() ? 'check' : res.captured ? 'capture' : 'move';
  playSound(kind, state.settings.volume);
}

function animFor(m) {
  const ms = Settings.ANIMATION_MS[state.settings.animation];
  return ms ? { from: m.from, to: m.to, ms } : null;
}

function playMove(move, animate = true) {
  let res;
  try {
    res = game.move(move);
  } catch {
    return false;
  }
  state.resigned = null;
  state.history.length = state.ply; // drop redo line when branching
  state.history.push({ from: res.from, to: res.to, promotion: res.promotion, san: res.san });
  state.ply++;
  if (animate) pendingAnim = animFor(res);
  moveSound(res);
  update();
  return true;
}

function cancelBot() {
  thinkToken++;
  if (thinking) {
    thinking = false;
    engine.cancel();
  }
}

function maybeBotMove() {
  if (!isBot() || isOver() || game.turn() === state.humanColor) return;
  if (!atEnd()) return; // don't overwrite a redo line
  const token = ++thinkToken;
  const fen = game.fen();
  // Let the player's own slide finish and pause briefly so the reply is visible.
  const minDelay = Settings.ANIMATION_MS[state.settings.animation] + BOT_PAUSE_MS;
  const started = performance.now();
  thinking = true;
  // Don't re-render the board here: that would cut the player's move animation short.
  board.setMovable(movableColor());
  renderStatus();
  engine
    .bestMove(fen, state.settings.level)
    .then(async (uci) => {
      const wait = minDelay - (performance.now() - started);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      if (token !== thinkToken) return;
      thinking = false;
      if (!uci) return update();
      playMove(fromUci(uci));
    })
    .catch((err) => {
      if (token !== thinkToken) return;
      thinking = false;
      engineError = 'Engine failed to load' + (location.protocol === 'file:' ? ' (serve over http, not file://)' : '');
      console.error(err);
      update();
    });
}

function goTo(ply) {
  cancelBot();
  premoves = [];
  pendingMove = null;
  const target = Math.max(0, Math.min(state.history.length, ply));
  if (target === state.ply + 1) {
    pendingAnim = animFor(state.history[state.ply]);
    state.ply = target;
    rebuild();
    if (state.replay && state.settings.sound) {
      const last = game.history({ verbose: true }).at(-1);
      if (last) moveSound(last);
    }
  } else {
    state.ply = target;
    rebuild();
  }
  update();
}

/** Ply that undo goes back to (vs the bot: the player's previous turn), or null if none. */
function undoTarget() {
  if (state.ply === 0) return null;
  let p = state.ply - 1;
  if (isBot()) while (p > 0 && turnAt(p) !== state.humanColor) p--;
  return isBot() && turnAt(p) !== state.humanColor ? null : p;
}

function undo() {
  const p = undoTarget();
  if (p === null) return;
  if (!state.replay) state.resigned = null;
  goTo(p);
}

function redo() {
  if (atEnd()) return;
  let p = state.ply + 1;
  if (isBot()) while (p < state.history.length && turnAt(p) !== state.humanColor) p++;
  goTo(p);
  maybeBotMove();
}

function resolveHumanColor() {
  const s = state.settings.side;
  state.humanColor = s === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : s;
  if (isBot()) state.settings.orientation = state.humanColor;
}

const inProgress = () => state.history.length > 0 && !isOver() && !state.replay;
/** Resolves true when the action may go ahead (asks only if cond and the confirm setting are on). */
const confirmIf = async (cond, text) => !cond || !state.settings.confirmActions || confirmDialog(text);

function newGame(fen = DEFAULT_POSITION, history = []) {
  if (state.replay) exitReplay(false);
  flushSave();
  cancelBot();
  startNewIdentity();
  state.startFen = fen;
  state.history = history;
  state.ply = history.length;
  state.resigned = null;
  state.assisted = false;
  state.evalBar = state.settings.evalBar;
  resolveHumanColor();
  rebuild();
  engine.newGame().catch(() => {});
  update();
  maybeBotMove();
}

/** Offer the in-browser Stockfish a draw; it accepts like the online engine does (eval ≤ +0.5 for it, or it's getting mated). */
async function offerLocalDraw() {
  if (!isBot() || !inProgress() || drawNote?.deciding) return;
  if (!(await confirmIf(true, 'Offer a draw?'))) return;
  if (!isBot() || !inProgress()) return;
  cancelBot();
  if (!atEnd()) goTo(state.history.length);
  const key = localDrawKey();
  const fen = game.fen();
  drawNote = { key, text: 'Stockfish is deciding on your draw offer…', deciding: true };
  update();
  let sc = null;
  try {
    sc = await engine.evaluate(fen);
  } catch (err) {
    engineError = `Stockfish: ${err.message || err}`;
  }
  // The position changed (a move, undo or new game) while it thought: the offer lapses.
  if (localDrawKey() !== key || game.fen() !== fen || !inProgress()) {
    if (drawNote?.key === key) drawNote = null;
    return update();
  }
  const sign = game.turn() === state.humanColor ? -1 : 1; // score is for the side to move
  const accept = !!sc && (sc.mate != null ? sign * sc.mate < 0 : sign * sc.cp <= 50);
  drawNote = { key, text: sc ? (accept ? '' : 'Stockfish declined the draw') : 'Draw offer not answered', deciding: false };
  if (accept) {
    drawNote = null;
    state.resigned = 'draw';
    if (state.settings.sound) playSound('end', state.settings.volume);
  }
  update();
  if (!accept) maybeBotMove();
}

async function resign() {
  if (remote) return remoteResign();
  if (!inProgress()) return;
  cancelBot();
  if (!atEnd()) goTo(state.history.length);
  const who = isBot() ? state.humanColor : game.turn();
  if (!(await confirmIf(true, `Resign as ${COLOR_NAME[who]}?`))) return maybeBotMove();
  if (!inProgress()) return;
  state.resigned = who;
  if (state.settings.sound) playSound('end', state.settings.volume);
  update();
}

// ---- Replay ------------------------------------------------------------------
function enterReplay(rec) {
  stopAutoplay();
  cancelBot();
  flushSave();
  let history;
  try {
    const g = new Chess(rec.startFen);
    history = rec.moves.map((u) => {
      const r = g.move(fromUci(u));
      return { from: r.from, to: r.to, promotion: r.promotion, san: r.san };
    });
  } catch (err) {
    alertDialog(`This game can't be replayed: ${err.message || err}`);
    return;
  }
  const live = state.replay ? state.replay.live : liveSnapshot();
  state.replay = { rec, live, orientation: state.settings.orientation };
  state.startFen = rec.startFen;
  state.history = history;
  state.ply = 0;
  state.resigned = null;
  if (rec.mode === 'bot') state.settings.orientation = rec.humanColor;
  rebuild();
  update();
}

function exitReplay(render = true) {
  if (!state.replay) return;
  stopAutoplay();
  const { live, orientation } = state.replay;
  state.replay = null;
  Object.assign(state, live);
  state.settings.orientation = orientation;
  rebuild();
  if (render) {
    update();
    maybeBotMove();
  }
}

function continueFromHere() {
  if (!state.replay) return;
  stopAutoplay();
  const { rec } = state.replay;
  const resume = rec.result === '*' && atEnd() && rec.id != null && (typeof rec.id === 'number') === store.remote();
  state.replay = null;
  state.history = state.history.slice(0, state.ply);
  state.resigned = null;
  state.assisted = !!rec.assisted;
  if (resume) {
    startNewIdentity(rec.id, rec.createdAt);
    if (rec.mode === 'bot') Object.assign(state.settings, { mode: 'bot', side: rec.humanColor, level: rec.botLevel ?? state.settings.level });
    else if (rec.mode === 'free') state.settings.mode = 'free';
  } else {
    startNewIdentity();
  }
  resolveHumanColor();
  rebuild();
  engine.newGame().catch(() => {});
  saveSettings();
  update();
  maybeBotMove();
}

const RESUME_KEY = 'chess-resume';
/** Put an unfinished local game (a saved record) back on the board at its last move, to play on. */
async function resumeLocal(rec) {
  if (remote) {
    // An online game is on the board: open the plain board, which picks the record up once the store is known.
    try {
      sessionStorage.setItem(RESUME_KEY, JSON.stringify(rec));
    } catch {
      return alertDialog('Could not open that game here. Open it from My games instead.');
    }
    return location.assign(`${location.pathname}#resume`);
  }
  menu.close();
  enterReplay(rec);
  if (!state.replay) return; // corrupt record: enterReplay said so
  state.ply = state.history.length;
  continueFromHere();
}

function stopAutoplay() {
  clearTimeout(autoplayTimer);
  autoplayTimer = null;
  setButton($('#autoplay'), 'play', 'Play');
}

function toggleAutoplay() {
  if (!state.replay) return;
  if (autoplayTimer) return stopAutoplay();
  if (atEnd()) goTo(0);
  setButton($('#autoplay'), 'pause', 'Pause');
  const step = () => {
    if (!state.replay || atEnd()) return stopAutoplay();
    goTo(state.ply + 1);
    autoplayTimer = setTimeout(step, state.settings.autoplaySpeed * 1000);
  };
  autoplayTimer = setTimeout(step, 300);
}

// ---- Rendering -------------------------------------------------------------
function statusText() {
  if (engineError) return engineError;
  if (remote) return remoteStatus();
  let s;
  if (state.replay) {
    const r = state.replay.rec;
    s = `Replay · ${RESULT_TEXT[r.result] || r.result}${r.termination ? ` (${r.termination})` : ''} · move ${state.ply}/${state.history.length}`;
    return s;
  }
  const t = COLOR_NAME[game.turn()];
  if (state.resigned === 'draw' && atEnd()) s = 'Draw agreed';
  else if (state.resigned && atEnd()) s = `${COLOR_NAME[state.resigned]} resigned — ${COLOR_NAME[opposite(state.resigned)]} wins`;
  else if (game.isCheckmate()) s = `Checkmate — ${COLOR_NAME[opposite(game.turn())]} wins`;
  else if (game.isStalemate()) s = 'Draw — stalemate';
  else if (game.isInsufficientMaterial()) s = 'Draw — insufficient material';
  else if (game.isThreefoldRepetition()) s = 'Draw — threefold repetition';
  else if (game.isDrawByFiftyMoves()) s = 'Draw — 50-move rule';
  else if (thinking) s = `Bot (${t}) is thinking…`;
  else s = `${t} to move${game.inCheck() ? ' — check!' : ''}`;
  if (!atEnd()) s += ` · viewing move ${state.ply}/${state.history.length}`;
  if (state.assisted) s += ' · assisted';
  if (drawNote?.key === localDrawKey()) s += ` · ${drawNote.text}`;
  if (saveError) s += ` · ${saveError}`;
  return s;
}

function renderStatus() {
  const text = statusText();
  if ($('#status').text() !== text) $('#status').text(text).attr('title', text); // unchanged text: don't re-announce (aria-live)
  const over = isOver() && !state.replay;
  const outcome = over ? playerOutcome() : null;
  $('#status').toggleClass('over', over).toggleClass('lost', outcome?.kind === 'lost').toggleClass('thinking', thinking);
  watchGameOver(over, outcome);
}

/** How the finished game went for the person at this screen (online side or local game vs the bot), else null. */
function playerOutcome() {
  let mine, result, reason;
  if (remote) {
    const s = remote.server;
    if (!s || s.status === 'aborted') return null;
    [mine, result, reason] = [remote.side, s.result, remoteEndText(s)];
  } else if (isBot()) {
    mine = state.humanColor;
    ({ result, termination: reason } = outcomeOf(game, atEnd() ? state.resigned : null));
  }
  if (!mine) return null;
  if (result === '1/2-1/2') return { kind: 'draw', reason };
  if (result !== '1-0' && result !== '0-1') return null;
  return { kind: (result === '1-0') === (mine === 'w') ? 'won' : 'lost', reason };
}

// Game-over modal: only when a game you play ends while you watch (not on loading a finished game).
let goKey = null;
let goArmed = false;
function watchGameOver(over, outcome) {
  if (state.replay || (remote && !remote.server)) return;
  const key = remote ? `net:${remote.id}` : `local:${state.gameToken}`;
  if (key !== goKey) [goKey, goArmed] = [key, false];
  if (!over) {
    if (remote || atEnd()) goArmed = true; // live at the latest position: the next end is news
    return;
  }
  if (!goArmed || !outcome) return;
  goArmed = false;
  showGameOver(outcome);
}

const GAME_OVER = {
  won: ['trophy', 'You won!'],
  lost: ['flag', 'You lost'],
  draw: ['handshake', 'Draw'],
};
function showGameOver({ kind, reason }) {
  const [ico, title] = GAME_OVER[kind];
  $('#go-title').html(`${icon(ico)}${title}`);
  const { w, b } = shownPlayers();
  $('#go-players').html(`${playerHtml(w, 'lg')}<span class="muted">vs</span>${playerHtml(b, 'lg')}`);
  $('#go-reason').text(reason ? reason.charAt(0).toUpperCase() + reason.slice(1) : '');
  const dlg = $('#gameover-modal').toggleClass('lost', kind === 'lost')[0];
  $('#go-takeback').prop('hidden', !canReopen());
  if (!dlg.open) dlg.showModal();
}
/** Takeback offered from the game-over dialog: local games with free undo, or online games against an engine or MCP agent (not after a timeout). */
function canReopen() {
  if (!remote) return undoTarget() !== null;
  const s = remote.server;
  if (!s || !remote.side || !['checkmate', 'stalemate', 'draw', 'resigned'].includes(s.status)) return false;
  if (s.agent) return true;
  return !!netEngineSide() || !!s.players?.[remote.side === 'w' ? 'black' : 'white']?.engine;
}
$('#go-takeback').on('click', () => {
  $('#gameover-modal')[0].close();
  if (!remote) return undo();
  remoteAction(() => botApi.takeback(remote.id, remote.token, 'request', remote.engineToken || undefined), 'Takeback');
});
$('#go-close').on('click', () => $('#gameover-modal')[0].close());
$('#go-new').on('click', () => {
  $('#gameover-modal')[0].close();
  askNewGame();
});

function renderMoves() {
  const fullmove = parseInt(state.startFen.split(' ')[5], 10) || 1;
  const blackFirst = startTurn() === 'b';
  const rows = [];
  state.history.forEach((m, i) => {
    const ply = i + 1;
    const isWhite = turnAt(i) === 'w';
    const num = fullmove + Math.floor((i + (blackFirst ? 1 : 0)) / 2);
    if (isWhite || i === 0) rows.push({ num, w: null, b: null });
    const row = rows[rows.length - 1];
    row[isWhite ? 'w' : 'b'] = { san: m.san, ply };
  });
  const cell = (m) => {
    if (!m) return '<span class="mv empty">…</span>';
    const fp = remote ? fairMark(m.ply) : null; // admins: think time and engine rank
    return `<button type="button" class="mv${m.ply === state.ply ? ' cur' : ''}${fp?.cls ?? ''}" data-ply="${m.ply}"${fp?.title ? ` title="${esc(fp.title)}"` : ''}>${m.san}${fp?.html ?? ''}</button>`;
  };
  $('#moves').html(rows.map((r) => `<li><span class="num">${r.num}.</span>${cell(r.w)}${cell(r.b)}</li>`).join(''));
  const cur = $('#moves .cur')[0];
  // Scroll only the list itself: scrollIntoView would also scroll the page when the panel is below the board.
  const list = $('#moves')[0];
  if (!cur) list.scrollTop = 0;
  else {
    const top = cur.getBoundingClientRect().top - list.getBoundingClientRect().top - list.clientTop + list.scrollTop;
    if (top < list.scrollTop) list.scrollTop = top;
    else if (top + cur.offsetHeight > list.scrollTop + list.clientHeight) list.scrollTop = top + cur.offsetHeight - list.clientHeight;
  }
}

function renderCaptured(pieces) {
  const count = { w: { p: 0, n: 0, b: 0, r: 0, q: 0 }, b: { p: 0, n: 0, b: 0, r: 0, q: 0 } };
  let material = 0;
  for (const p of Object.values(pieces)) {
    if (p.type !== 'k') count[p.color][p.type]++;
    material += (p.color === 'w' ? 1 : -1) * VALUES[p.type];
  }
  // captured[c] = pieces of colour c that are missing from the board
  const html = (c) =>
    ['q', 'r', 'b', 'n', 'p']
      .flatMap((t) => Array(Math.max(0, START_COUNT[t] - count[c][t])).fill(t))
      .map((t) => `<img class="cap-${c}" src="${pieceUrl(c, t)}" alt="${t}">`)
      .join('');
  const top = state.settings.orientation === 'w' ? 'b' : 'w';
  const bottom = opposite(top);
  // Show next to each player the enemy pieces they captured, plus their material lead.
  const lead = (c) => {
    const d = c === 'w' ? material : -material;
    return d > 0 ? `<span class="lead">+${d}</span>` : '';
  };
  const who = shownPlayers();
  const name = (c) => {
    const p = who[c];
    return `${avatarHtml(p, 'lg')}<span class="player"${p.user ? ` data-user="${esc(p.user)}"` : ''}>${esc(p.name)}</span>`;
  };
  setHtml('#captured-top', name(top) + html(bottom) + lead(top));
  setHtml('#captured-bottom', name(bottom) + html(top) + lead(bottom));
}

function update() {
  const s = state.settings;
  const pieces = piecesMap();
  board.render({
    pieces: remote ? displayPieces() : pieces,
    premoves,
    orientation: s.orientation,
    coordMode: s.coordMode,
    lastMove: !s.showLastMove ? null : pendingMove || (state.ply > 0 ? state.history[state.ply - 1] : null),
    checkSquare: s.showCheck && game.inCheck() ? kingSquare(game.turn()) : null,
    movable: movableColor(),
    autoQueen: s.autoQueen,
    animate: pendingAnim,
  });
  pendingAnim = null;
  renderStatus();
  renderMoves();
  renderCaptured(pieces);

  const replay = !!state.replay;
  $('.live-only').prop('hidden', replay);
  $('#replay-bar').prop('hidden', !replay);
  if (replay) {
    const r = state.replay.rec;
    const who = shownPlayers();
    setHtml('#replay-title', `${playerHtml(who.w)} <span class="muted">vs</span> ${playerHtml(who.b)}${r.title ? ` — ${esc(r.title)}` : ''}`);
    const sp = String(s.autoplaySpeed);
    if (!$(`#autoplay-speed option[value="${sp}"]`).length) $('#autoplay-speed').append(`<option value="${sp}">${sp} s</option>`);
    $('#autoplay-speed').val(sp);
    setButton($('#replay-continue'), null, r.result === '*' && atEnd() ? 'Resume game' : 'Continue from here');
  }
  $('#resign').prop('disabled', remote ? !remote.side || isOver() : !inProgress());
  if (!remote) {
    $('#draw-btn').prop('hidden', !isBot() || !inProgress() || state.history.length < 2).prop('disabled', !!drawNote?.deciding);
    setButton($('#draw-btn'), null, drawNote?.deciding ? 'Draw offered' : 'Offer draw');
  }
  $('#modal-load').prop('hidden', !!remote);
  $('#confirm-bar').prop('hidden', !pendingMove);
  renderNet();
  setButton($('#coords'), null, COORD_LABELS[s.coordMode]);
  $('#undo').prop('disabled', undoTarget() === null);
  $('#first').prop('disabled', state.ply === 0);
  $('#redo, #last').prop('disabled', atEnd());
  refreshAnalysis();
  persist();
  scheduleSave();
}

// ---- Analysis ----------------------------------------------------------------
let analysisKey = null; // position currently analysed (null = analyzer idle)
let lastEval = { info: null, result: null, fen: null };

/** The eval bar may be shown: always, except while playing an online game whose host didn't allow it. */
const evalAllowed = () => analysisAllowed() || remote.server?.eval_bar === true;
/** Full analysis may be used: always, except while playing an online game whose rules don't allow it. */
const analysisAllowed = () => !netPlaying() || remote.analysis === true || remote.server?.analysis === true;
/** Full analysis (best-move arrow + line) is on. */
const fullAnalysis = () => state.settings.analysis && analysisAllowed();

function refreshAnalysis() {
  const full = fullAnalysis();
  const on = full || (state.evalBar && evalAllowed());
  const mode = full ? 'full' : on ? 'bar' : 'off';
  const allowed = ['off', ...(evalAllowed() ? ['bar'] : []), ...(analysisAllowed() ? ['full'] : [])];
  engineSelects.forEach((sel) => sel.set(mode, allowed));
  $('#eval-bar, #analysis-info, #analysis-progress').prop('hidden', !on);
  if (!on) {
    if (analysisKey !== null) analyzer.terminate();
    analysisKey = null;
    board.setArrows([]);
    return;
  }
  // Arrow follows the mode for a position already analysed (switching bar ⇄ full analysis).
  board.setArrows(full && lastEval.info && lastEval.fen === game.fen() ? [fromUci(lastEval.info.best)] : []);
  const over = isOver();
  if (!state.replay && !over && !state.assisted) {
    state.assisted = true; // saved with the game (saveSig includes it)
    renderStatus();
  }
  const fen = game.fen();
  const key = `${fen}|${over}`;
  if (key !== analysisKey) {
    analysisKey = key;
    board.setArrows([]);
    if (over) {
      analyzer.stop();
      lastEval = { info: null, result: outcomeOf(game, atEnd() ? state.resigned : null).result, fen };
    } else {
      lastEval = { info: null, result: null, fen };
      analyzer
        .analyze(fen, (info) => {
          if (analysisKey !== key) return;
          lastEval = { info, result: null, fen };
          board.setArrows(fullAnalysis() ? [fromUci(info.best)] : []);
          renderEval();
        }, () => {
          if (analysisKey !== key) return;
          lastEval.done = true;
          renderEval();
        })
        .catch((err) => {
          console.error(err);
          if (analysisKey === key) $('#analysis-info').text('Analysis unavailable (engine failed to load)');
        });
    }
  }
  renderEval();
}

const fmtEval = ({ cp, mate }) =>
  mate !== null ? `#${mate < 0 ? '−' : ''}${Math.abs(mate)}` : `${cp < 0 ? '−' : '+'}${(Math.abs(cp) / 100).toFixed(1)}`;

/** White's winning chances in % (Lichess's curve over the white-relative centipawn score). */
const winPct = ({ cp, mate }) => (mate !== null ? (mate > 0 ? 100 : 0) : 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * cp)) - 1));

/** "White 85%" / "Even 50%": the side ahead and its winning chances. */
function fmtChances(pct) {
  const w = Math.round(pct);
  if (w > 46 && w < 54) return `Even ${w}%`;
  return w >= 50 ? `White ${w}%` : `Black ${100 - w}%`;
}

function renderEval() {
  const { info, result, fen } = lastEval;
  const flipped = state.settings.orientation === 'b';
  let pct = 50;
  let text = '';
  let line;
  let title = 'Stockfish evaluation';
  if (result) {
    pct = result === '1-0' ? 100 : result === '0-1' ? 0 : 50;
    text = result === '1/2-1/2' ? '½' : result;
    line = `Game over · ${RESULT_TEXT[result] || result}`;
  } else if (!info) {
    line = 'Analysing…';
  } else {
    pct = winPct(info);
    text = fmtEval(info);
    const w = Math.round(pct);
    title = `Winning chances: White ${w}% · Black ${100 - w}% (Stockfish ${text})`;
    line = `${fmtChances(pct)} · ${text} · depth ${info.depth}`;
    if (fullAnalysis()) {
      let san = info.best;
      try {
        san = new Chess(fen).move(fromUci(info.best)).san;
      } catch {
        /* keep UCI */
      }
      line += ` · best ${san}`;
    }
  }
  $('#eval-bar').attr('title', title).toggleClass('flipped', flipped).find('.eval-fill').css('height', `${pct}%`);
  const whiteAhead = pct >= 50;
  const atBottom = whiteAhead !== flipped; // the leader's end of the bar
  $('#eval-text').text(text).toggleClass('bottom', atBottom).toggleClass('top', !atBottom)
    .toggleClass('on-light', whiteAhead).toggleClass('on-dark', !whiteAhead);
  $('#analysis-info').text(line);
  // Search progress: depth reached of the analyzer's target depth; fades out once the search finishes.
  const done = !!result || lastEval.done === true;
  const depthPct = done ? 100 : info ? Math.min(100, (info.depth / analyzer.depth) * 100) : 0;
  $('#analysis-progress').toggleClass('done', done).attr('title', done ? 'Search complete' : `Search depth ${info?.depth ?? 0}/${analyzer.depth}`)
    .find('.analysis-progress-fill').css('width', `${depthPct}%`);
}

// ---- Settings ----------------------------------------------------------------
let settingsTimer = null;
function saveSettings() {
  Settings.saveLocal(state.settings);
  if (!api.user) return;
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => {
    api.saveSettings(state.settings).catch((err) => {
      console.error(err);
      settingsUi.message(`Settings not synced: ${err.message || err}`);
    });
  }, 500);
}

const gameBits = () => Object.fromEntries(Settings.GAME_KEYS.map((k) => [k, state.settings[k]]));

function applySettings() {
  const s = state.settings;
  Settings.apply(s);
  setPieceSet(s.pieceSet);
  if (remote) renderNet(); // side kings use the piece set
  // Restart a running analysis with the new engine options (refreshAnalysis picks it up).
  if (analyzer.configure({ threads: s.engineThreads, hash: s.engineHash, depth: s.analysisDepth })) analysisKey = null;
}

function changeSettings(patch) {
  const before = state.settings;
  state.settings = Settings.sanitize({ ...before, ...patch });
  applySettings();
  saveSettings();
  update();
}

const settingsUi = initSettingsUi({ get: () => state.settings, onChange: changeSettings });
/** Settings dialog, with the account's API key section reset (a key shown last time is not shown again). */
function openSettings() {
  account.resetKey();
  settingsUi.open();
}

// ---- Account & library ---------------------------------------------------------
const account = initAccount({
  // Top navbar: Play = the board, Stats = the main menu (ratings, leaderboard, live games, results).
  nav: {
    onPlay: () => menu.close(),
    onStats: () => menu.open(),
    onProfile: (user) => profile.open(user),
    onSettings: () => openSettings(),
  },
  async onLogin(user) {
    await flushSave(); // finish guest saves into the local list first
    const server = Settings.sanitize(user.settings);
    if (user.settings && Object.keys(user.settings).length) {
      // Keep the game-mode bits of the session in progress.
      state.settings = { ...server, ...gameBits() };
    }
    applySettings();
    saveSettings();

    const local = store.localGames();
    let mapped = null;
    if (local.length && await confirmDialog(`Upload ${local.length} game(s) saved in this browser to your account?`)) {
      try {
        const ids = await store.importMany(local);
        store.clearLocal();
        const i = local.findIndex((g) => g.id === state.gameId);
        if (i >= 0) mapped = ids[i];
      } catch (err) {
        await alertDialog(`Upload failed: ${err.message || err}`);
      }
    }
    state.gameId = mapped;
    idsByToken.delete(state.gameToken);
    if (state.replay) state.replay.live.gameId = null;
    savedSig = mapped ? saveSig() : null;
    update();
    if (remote) {
      remote.claiming = false;
      maybeClaim();
      remote.recover = undefined;
      maybeRecoverable();
    }
    if (menu.isOpen()) menu.refresh();
  },
  beforeLogout: () => flushSave(),
  onLogout() {
    state.gameId = null;
    idsByToken.delete(state.gameToken);
    savedSig = null;
    if (state.replay) exitReplay(false);
    if (remote) {
      remote.recover = undefined;
      remote.recovered = null;
      renderNet();
    }
    update();
    if (menu.isOpen()) menu.refresh();
  },
});

/** Your own picture or name changed: re-render the places that show them. */
function accountShown() {
  account.render();
  update();
  if (remote) renderNet();
}

// Edit on your own profile card: display name, password, picture, bot account, API keys.
const selfEdit = initAccountEdit({
  load: async () => ({
    username: api.user.username, name: state.settings.playerName || null, avatar: api.user.avatar, bot: !!api.user.bot,
    keys: (await api.listApiKeys()).keys,
  }),
  name: (u, name) => api.setName(name),
  password: (u, password, current) => api.changePassword(current, password),
  avatar: (u, b64) => (b64 === null ? api.removeAvatar() : api.setAvatar(b64)),
  bot: (u, on) => api.setBot(on),
  keyCreate: (u, label) => api.createApiKey(label),
  keyRotate: (u, id) => api.rotateApiKey(id),
  keyRevoke: (u, id) => api.revokeApiKey(id),
}, {
  self: true,
  onChange(what, u) {
    if (!api.user) return;
    if (what === 'name') changeSettings({ playerName: u.name || '' });
    if (what === 'avatar') api.user.avatar = u.avatar;
    if (what === 'bot') api.user.bot = u.bot;
    if (what === 'keys') api.user.apiKeys = u.keys.length;
    if (what === 'avatar' || what === 'bot') accountShown();
  },
  onClose: (changed) => changed && profile.refresh(),
});

const profile = initProfile({
  onAvatarChange: accountShown,
  // Your own profile: the Edit dialog here. Admins: any account, on the admin page.
  canEdit: (user) => !!api.user && (api.user.admin || api.user.username.toLowerCase() === user.toLowerCase()),
  onEdit(user) {
    if (api.user.username.toLowerCase() === user.toLowerCase()) selfEdit.open().catch((err) => alertDialog(err.message || String(err)));
    else location.href = `admin.html?edit=${encodeURIComponent(user)}`;
  },
});

const library = initLibrary({
  onReplay(rec) {
    menu.close();
    enterReplay(rec);
  },
  onDeleted(id) {
    if (id === state.gameId) {
      state.gameId = null;
      idsByToken.delete(state.gameToken);
      savedSig = null;
    }
    if (state.replay?.live.gameId === id) state.replay.live.gameId = null;
  },
  currentId: () => (state.replay ? state.replay.live.gameId : state.gameId),
  beforeOpen: () => flushSave(),
});

// ---- Main menu ----------------------------------------------------------------
const menu = initMenu({
  canContinue: () => !!remote || state.history.length > 0,
  unfinished: () => (storeReady ? store.unfinished(10) : Promise.resolve([]))
    .then((list) => list.filter((r) => remote || r.id !== state.gameId)),
  onResume: (rec) => resumeLocal(rec),
  onNewGame: () => askNewGame(),
  onLibrary: () => library.open(),
  onSettings: () => openSettings(),
  onLogin: () => $('#login-btn').trigger('click'),
});
const toggleMenu = () => (menu.isOpen() ? menu.close() : menu.open());
$('.brand').on('click', (e) => {
  if (e.ctrlKey || e.metaKey || e.shiftKey || e.button) return; // new tab/window: follow the link
  e.preventDefault();
  menu.open();
});

// ---- Import / export modal (current game) ----------------------------------------
function currentPgn() {
  return recordToPgn(state.replay ? state.replay.rec : liveRecord());
}

let modalKind = null;
function openModal(kind) {
  modalKind = kind;
  $('#modal-title').text(kind === 'fen' ? 'FEN' : 'PGN');
  $('#modal-text').val(kind === 'fen' ? game.fen() : currentPgn()).attr('rows', kind === 'fen' ? 3 : 12);
  $('#modal-error').text('');
  $('#modal')[0].showModal();
  $('#modal-text').trigger('select');
}

function loadFromModal() {
  const text = String($('#modal-text').val()).trim();
  try {
    if (modalKind === 'fen') {
      const fen = new Chess(text).fen(); // throws on invalid FEN
      newGame(fen, []);
    } else {
      const rec = pgnToRecord(text);
      const g = new Chess(rec.startFen);
      newGame(
        rec.startFen,
        rec.moves.map((u) => {
          const r = g.move(fromUci(u));
          return { from: r.from, to: r.to, promotion: r.promotion, san: r.san };
        }),
      );
    }
    $('#modal')[0].close();
  } catch (err) {
    $('#modal-error').text(`Invalid ${modalKind.toUpperCase()}: ${err.message || err}`);
  }
}

// ---- Wiring ----------------------------------------------------------------
function flip() {
  state.settings.orientation = opposite(state.settings.orientation);
  saveSettings();
  update();
}

function cycleCoords() {
  const i = COORD_MODES.indexOf(state.settings.coordMode);
  changeSettings({ coordMode: COORD_MODES[(i + 1) % COORD_MODES.length] });
}

function toggleAnalysis() {
  changeSettings({ analysis: !state.settings.analysis });
}

/** Pick the toolbar/settings mode: full analysis is a global setting, the bar belongs to the game. */
function setEngineMode(mode) {
  if (mode !== 'full') {
    state.evalBar = mode === 'bar';
    persist();
  }
  if (state.settings.analysis !== (mode === 'full')) changeSettings({ analysis: mode === 'full' });
  else refreshAnalysis();
}

function toggleEvalBar() {
  if (fullAnalysis() || !evalAllowed()) return;
  state.evalBar = !state.evalBar;
  persist();
  refreshAnalysis();
}

/** Server defaults for the New game dialog (the fair_view rule), fetched once. */
let gameDefaults = null;
const loadGameDefaults = () => (gameDefaults ??= botApi.defaults().catch(() => {
  gameDefaults = null; // try again next time
  return { fair_view: false };
}));

// Admins: fair-play panel and move-list marks in online games (see fairplay.js).
initFairPlay({ rerenderMoves: () => renderMoves(), kingUrl: (c) => pieceUrl(c, 'k') });

function askNewGame() {
  if (state.replay) return;
  $('#ng-error').text('');
  $('#ng-side').val(state.settings.side);
  ngSide.refresh();
  $('#ng-level').val(state.settings.level);
  $('#ng-level-out').text(state.settings.level);
  $('#ng-tc').val(state.settings.timeControl);
  $('#ng-clock-min').val(state.settings.clockMinutes);
  $('#ng-clock-inc').val(state.settings.clockIncrement);
  $('#ng-time').val(String(state.settings.moveTimeMs));
  $('#ng-premoves').prop('checked', state.settings.premoves);
  loadGameDefaults().then((d) => $('#ng-fair-view').prop('checked', !!d.fair_view));
  ngEngine.set(modeOf(state.settings.allowAnalysis, state.settings.evalBar));
  $('#ng-undo').prop('checked', state.settings.freeUndo);
  ngRated = state.settings.rated;
  $('#ng-name').val(myName());
  setNgTab('new');
  syncNewGameForm();
  $('#newgame-modal')[0].showModal();
}

/** The dialog's choice is played locally in this browser (analysis board, or Stockfish with free undo). */
const ngLocal = (opp = ngOpponent()) => opp === 'analysis' || (opp === 'stockfish' && $('#ng-undo').prop('checked'));

function syncNewGameForm() {
  const opp = ngOpponent();
  const online = !ngLocal(opp);
  $('#newgame-form .ng-online').prop('hidden', !online);
  $('#newgame-form .ng-side').prop('hidden', opp === 'analysis');
  $('#ng-engine-ttl').text(online ? 'Stockfish help allowed' : 'Stockfish help');
  $('#newgame-form .ng-stockfish').prop('hidden', opp !== 'stockfish');
  const tc = String($('#ng-tc').val());
  $('#newgame-form .ng-custom').prop('hidden', !online || tc !== 'custom');
  $('#ng-clock-min, #ng-clock-inc').prop('disabled', !online || tc !== 'custom');
  $('#newgame-form .ng-move').prop('hidden', !online || tc !== 'move');
  $('#newgame-form .ng-clock-note').prop('hidden', !online || tc === 'move');
  // Ranked or casual: some games can only be casual (the server enforces the first two too).
  const why = !api.user ? 'log in to play ranked games'
    : ngEngine.value !== 'off' ? 'Stockfish help is allowed'
      : ngTab === 'import' ? 'it starts from an imported position' : '';
  $('#ng-rated').prop('disabled', !!why).val(why || !ngRated ? 'casual' : 'ranked');
  $('#ng-rated-note').text(why ? `Casual only: ${why}.`
    : !ngRated ? 'Casual games are recorded and shown in your profile, but leave your rating alone.'
      : opp === 'bot' ? 'Ranked: the bot must play as a bot account (its API key as BOT_KEY / X-Api-Key). Bot games count on the Bots ladder.'
        : opp === 'human' ? 'Ranked: your opponent must log in (or create an account) to play. They can ask you to make it casual instead.'
          : 'Ranked: counts toward your rating.');
}
/** The dialog's own ranked/casual choice, kept while a forced "casual" is shown. */
let ngRated = true;
$('#ng-rated').on('change', (e) => {
  ngRated = e.target.value === 'ranked';
  syncNewGameForm();
});

/** Time control chosen in the dialog as API create options ({clock} or {move_time_ms}). */
function dialogTimeControl() {
  const tc = String($('#ng-tc').val());
  if (tc === 'move') return { patch: { timeControl: tc, moveTimeMs: Number($('#ng-time').val()) }, opts: { move_time_ms: Number($('#ng-time').val()) } };
  const [min, inc] = tc === 'custom' ? [Number($('#ng-clock-min').val()), Number($('#ng-clock-inc').val())] : Settings.CLOCK_PRESETS[tc];
  const patch = { timeControl: tc, ...(tc === 'custom' ? { clockMinutes: min, clockIncrement: inc } : {}) };
  return { patch, opts: { clock: { initial_ms: Math.round(min * 60000), increment_ms: Math.round(inc * 1000) } } };
}

/** { startFen, moves (UCI) } from pasted PGN or FEN text; throws if neither parses. */
function parseStart(text) {
  try {
    return { startFen: new Chess(text).fen(), moves: [] };
  } catch {
    const { startFen, moves } = pgnToRecord(text);
    return { startFen, moves };
  }
}
const IMPORT_KEY = 'chess-import';
/** Replay imported moves into the history format newGame() expects. */
function importedHistory({ startFen, moves }) {
  const g = new Chess(startFen);
  return moves.map((u) => {
    const r = g.move(fromUci(u));
    return { from: r.from, to: r.to, promotion: r.promotion, san: r.san };
  });
}
$('#ng-import-file').on('click', () => $('#ng-import-input').trigger('click'));
$('#ng-import-input').on('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) $('#ng-import').val(await file.text());
});

/** Start the chosen game: online ones are created on the server, then the page opens them by URL. */
async function startFromDialog() {
  const opp = ngOpponent();
  const importText = ngTab === 'import' ? String($('#ng-import').val()).trim() : '';
  if (ngTab === 'import' && !importText) return $('#ng-error').text('Paste a PGN or FEN, or choose a file.');
  let start = null;
  if (importText) {
    try {
      start = parseStart(importText);
      importedHistory(start);
    } catch (err) {
      return $('#ng-error').text(`Invalid PGN/FEN: ${err.message || err}`);
    }
  }
  const sideSel = String($('#ng-side').val());
  const level = Number($('#ng-level').val());
  const tc = dialogTimeControl();
  const allowPremoves = $('#ng-premoves').prop('checked');
  const engineMode = ngEngine.value;
  const evalBar = engineMode !== 'off';
  const allowAnalysis = engineMode === 'full';
  const name = String($('#ng-name').val()).trim();
  const local = ngLocal(opp);
  const rated = $('#ng-rated').val() === 'ranked';
  changeSettings({
    side: sideSel, level, evalBar, allowAnalysis, analysis: allowAnalysis,
    ...(opp === 'stockfish' ? { freeUndo: local } : {}),
    ...(local ? {} : { ...tc.patch, premoves: allowPremoves, playerName: name, rated: ngRated }),
  });
  if (local) {
    $('#newgame-modal')[0].close();
    const hash = opp === 'analysis' ? 'analysis' : 'stockfish';
    if (remote) {
      try {
        if (start) sessionStorage.setItem(IMPORT_KEY, JSON.stringify(start));
      } catch {
        /* import lost; a fresh board opens */
      }
      return location.assign(`${location.pathname}#${hash}`);
    }
    changeSettings({ mode: hash === 'analysis' ? 'free' : 'bot' });
    return start ? newGame(start.startFen, importedHistory(start)) : newGame();
  }
  const me = sideSel === 'random' ? (Math.random() < 0.5 ? 'w' : 'b') : sideSel;
  const [mine, theirs] = me === 'w' ? ['white', 'black'] : ['black', 'white'];
  const theirName = { human: '', stockfish: `Stockfish (level ${level})`, bot: 'Bot' }[opp];
  $('#ng-start').prop('disabled', true);
  if (opp === 'human') await fairPlayOnce();
  $('#ng-error').text('Creating game…');
  try {
    const g = await botApi.create({
      ...tc.opts,
      ...(start ? { fen: start.startFen, moves: start.moves } : {}),
      premoves: allowPremoves,
      rated,
      eval_bar: evalBar,
      analysis: allowAnalysis,
      fair_view: $('#ng-fair-view').prop('checked'),
      [mine]: { name: myName() },
      [theirs]: { name: theirName },
      me: mine, // logged in: this side is tied to the account (profile stats)
      client_engine_side: opp === 'stockfish' ? theirs : undefined,
    });
    const other = g[`${theirs}_token`];
    netStore.set(g.game_id, {
      token: g[`${mine}_token`],
      engineToken: opp === 'stockfish' ? other : null,
      engineLevel: opp === 'stockfish' ? level : null,
      analysis: allowAnalysis,
      invite: opp === 'human' ? other : null,
      botToken: opp === 'bot' ? other : null,
    });
    flushSave();
    location.assign(`${location.pathname}?game=${g.game_id}`);
  } catch (err) {
    $('#ng-error').text(err.code === 'rate_limited' ? err.message : `Could not create the game: ${err.message}`);
    $('#ng-start').prop('disabled', false);
  }
}

/** Join a server game from a pasted token (or a game link, with or without #token=). */
async function joinFromDialog() {
  const text = String($('#ng-join').val()).trim();
  if (!text) return $('#ng-error').text('Paste a token or game link first.');
  let id = null;
  let token = text;
  if (/[?#&]game=|^https?:/i.test(text)) {
    try {
      const u = new URL(text, location.href);
      id = u.searchParams.get('game');
      token = new URLSearchParams(u.hash.slice(1)).get('token') || u.searchParams.get('token');
    } catch {
      return $('#ng-error').text('That link is not valid.');
    }
  }
  if (!token && id) return location.assign(gameLink(id));
  if (!/^[\w-]{8,200}$/.test(token || '')) return $('#ng-error').text('That does not look like a game token.');
  $('#ng-start').prop('disabled', true);
  $('#ng-error').text('Looking up the game…');
  try {
    const s = await botApi.byToken(token);
    if (id && id !== s.game_id) throw new Error('The token belongs to a different game');
    id = s.game_id;
  } catch (err) {
    $('#ng-start').prop('disabled', false);
    return $('#ng-error').text(err.status === 404 ? 'No game found for this token.' : `Could not join: ${err.message}`);
  }
  const prev = netStore.get(id);
  if (prev.token !== token) netStore.set(id, { token, engineToken: null, analysis: null, invite: null, botToken: null });
  flushSave();
  const target = `${location.pathname}?game=${id}`;
  if (location.search === `?game=${id}` && !location.hash) location.reload();
  else location.assign(target);
}

/** New-game dialog tab: 'new', 'import' (new game from PGN/FEN, same options) or 'join'. */
let ngTab = 'new';
function setNgTab(tab) {
  ngTab = tab;
  $('#newgame-form [role="tab"]').each((_, b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  $('#newgame-form .ng-pane').each((_, p) => { p.hidden = !p.dataset.pane.split(' ').includes(tab); });
  $('#ng-start .lbl').text(tab === 'join' ? 'Join' : 'Start');
  $('#newgame-form')[0].noValidate = tab === 'join'; // hidden option fields (custom clock) must not block joining
  $('#ng-error').text('');
  syncNewGameForm();
}
$('#newgame-form [role="tab"]').on('click', (e) => {
  setNgTab(e.currentTarget.dataset.tab);
  $(`#newgame-form .ng-pane[data-pane="${ngTab}"] :input:visible`).first().trigger('focus');
});

$('#ng-opponent, #ng-tc, #ng-undo').on('change', syncNewGameForm);
function ngOpponent() {
  return $('#ng-opponent input:checked').val();
}
$('#ng-level').on('input', (e) => $('#ng-level-out').text(e.target.value));
$('#ng-cancel').on('click', () => $('#newgame-modal')[0].close());
$('#newgame-form').on('submit', (e) => {
  e.preventDefault();
  if (ngTab === 'join') joinFromDialog();
  else startFromDialog();
});
$(document).on('click', '[data-copy]', async (e) => {
  const input = $(e.currentTarget.dataset.copy)[0];
  input.select();
  try {
    await navigator.clipboard.writeText(input.value);
  } catch {
    document.execCommand('copy');
  }
});

$('#new').on('click', askNewGame);
$('#confirm-move').on('click', confirmPending);
$('#cancel-move').on('click', cancelPending);
$('#resign').on('click', resign);
$('#abort').on('click', async () => {
  if (!remote?.side || !(await confirmIf(true, 'Abort this game?'))) return;
  remoteAction(() => botApi.abort(remote.id, remote.token), 'Abort');
});
$('#draw-btn').on('click', async () => {
  if (!remote) return offerLocalDraw();
  if (!remote?.side || !(await confirmIf(true, 'Offer a draw?'))) return;
  remoteAction(() => botApi.draw(remote.id, remote.token, 'offer'), 'Draw offer');
});
$('#takeback-btn').on('click', () => remote?.side && remoteAction(() => botApi.takeback(remote.id, remote.token, 'request'), 'Takeback'));
$('#net-offers').on('click', 'button[data-offer]', function () {
  const { offer, act } = this.dataset;
  remoteAction(() => botApi[offer](remote.id, remote.token, act), { draw: 'Draw', takeback: 'Takeback', casual: 'Casual game' }[offer]);
});
$('#net-offers').on('click', 'button[data-gate]', function () {
  const act = this.dataset.gate;
  if (act === 'login') return account.openLogin();
  remoteAction(() => botApi.casual(remote.id, remote.token, act), act === 'switch' ? 'Make casual' : 'Casual request');
});
$('#flip').on('click', flip);
$('#coords').on('click', cycleCoords);
$('#undo').on('click', undo);
$('#redo').on('click', redo);
$('#first').on('click', () => goTo(0));
$('#last').on('click', () => {
  goTo(state.history.length);
  maybeBotMove();
});
$('#moves').on('click', '.mv[data-ply]', (e) => goTo(Number(e.currentTarget.dataset.ply)));

$('#autoplay').on('click', toggleAutoplay);
$('#autoplay-speed').on('change', (e) => changeSettings({ autoplaySpeed: Number(e.target.value) }));
$('#replay-continue').on('click', continueFromHere);
$('#replay-exit').on('click', () => exitReplay());

$('#games-btn').on('click', () => library.open());
$('#settings-btn').on('click', () => openSettings());

// version.json is written by the pre-commit hook (.githooks); if missing the line stays hidden.
fetch('version.json', { cache: 'no-store' })
  .then((r) => (r.ok ? r.json() : null))
  .then((v) => { if (v?.build) $('#version').text(`Build ${v.build} · ${v.date}`).prop('hidden', false); })
  .catch(() => {});

$('#export-menu').on('toggle', function (e) {
  if (e.originalEvent.newState !== 'open') return;
  const r = $('#export-btn')[0].getBoundingClientRect();
  this.style.minWidth = `${r.width}px`;
  this.style.left = `${Math.max(4, Math.min(r.left, innerWidth - this.offsetWidth - 4))}px`;
  const h = this.offsetHeight;
  this.style.top = `${innerHeight - r.bottom - 8 < h && r.top - 8 > h ? r.top - h - 4 : r.bottom + 4}px`;
});
$('#export-menu').on('click', 'button[data-export]', function () {
  $('#export-menu')[0].hidePopover();
  openModal(this.dataset.export);
});
$('#modal-load').on('click', loadFromModal);
$('#modal-close').on('click', () => $('#modal')[0].close());
$('#modal-copy').on('click', async () => {
  try {
    await navigator.clipboard.writeText(String($('#modal-text').val()));
    $('#modal-error').text('Copied.');
  } catch {
    $('#modal-text').trigger('select');
    $('#modal-error').text('Copy failed — press Ctrl+C.');
  }
});
$('#modal-download').on('click', () => {
  const text = String($('#modal-text').val());
  if (modalKind === 'fen') download(`${text.trim()}\n`, `chess-${today()}.fen`, 'text/plain');
  else download(text, `chess-${today()}.pgn`, 'application/x-chess-pgn');
});

$(document).on('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if ($(e.target).is('input, textarea, select') || $('dialog[open]').length) return;
  const k = e.key.toLowerCase();
  if (k === 'm') {
    toggleMenu();
    return e.preventDefault();
  }
  if (menu.isOpen()) return;
  if (k === 'f') flip();
  else if (k === 'c') cycleCoords();
  else if (k === 'a') toggleAnalysis();
  else if (k === 'e') toggleEvalBar();
  else if (k === 'n' && !state.replay) askNewGame();
  else if (k === 'g') library.open();
  else if (k === 's') openSettings();
  else if (k === ' ' && state.replay) toggleAutoplay();
  else if (k === 'escape' && state.replay) exitReplay();
  else if (k === 'escape' && pendingMove) cancelPending();
  else if (k === 'escape' && premoves.length) clearPremoves();
  else if (k === 'enter' && pendingMove) confirmPending();
  else if (e.key === 'ArrowLeft') undo();
  else if (e.key === 'ArrowRight') redo();
  else if (e.key === 'Home') goTo(0);
  else if (e.key === 'End') $('#last').trigger('click');
  else return;
  e.preventDefault();
});

window.addEventListener('pagehide', () => flushSave());

// ---- Bot API game (server is the referee) ---------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Remaining move time as 42s, 3:05 or 23:59:59. */
function fmtLeft(ms) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const [h, m, s] = [Math.floor(sec / 3600), Math.floor(sec / 60) % 60, sec % 60];
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Server time now, corrected for this browser's clock offset (measured on each server response). */
const serverNow = () => Date.now() + (remote?.skew || 0);

/** Clock display: 9.3 under 10 s, else m:ss or h:mm:ss. */
function fmtClock(ms) {
  ms = Math.max(0, ms);
  if (ms < 10000) return `0:0${(Math.floor(ms / 100) / 10).toFixed(1)}`;
  const sec = Math.floor(ms / 1000);
  const [h, m, r] = [Math.floor(sec / 3600), Math.floor(sec / 60) % 60, sec % 60];
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

/** Plies played in an online game (a custom start's copied history not counted). */
const playedPly = (s) => s.ply - (s.start_ply || 0);

/** Time left on side c's clock now (ms). */
function clockLeft(s, c) {
  const running = s.status === 'ongoing' && playedPly(s) >= 2 && s.turn[0] === c;
  return running ? Math.max(0, s.deadline_at - serverNow()) : s.clocks[c === 'w' ? 'white' : 'black'];
}

function renderClocks() {
  const s = remote?.server;
  const show = !!s && (!!s.clock || !!s.move_time_ms);
  $('#clock-top, #clock-bottom').prop('hidden', !show);
  if (!show) return;
  const top = state.settings.orientation === 'w' ? 'b' : 'w';
  // Per-move games: the side to move counts down its move (or first-move) deadline; the other shows the per-move allowance.
  const perMove = !s.clock;
  const lowAt = perMove ? Math.min(10000, s.move_time_ms / 3) : Math.min(20000, Math.max(10000, s.clock.initial_ms / 10));
  for (const [pos, c] of [['top', top], ['bottom', opposite(top)]]) {
    const toMove = s.status === 'ongoing' && s.turn[0] === c;
    const active = toMove && (perMove ? s.joined_at != null : playedPly(s) >= 2);
    const ms = perMove ? (active ? Math.max(0, s.deadline_at - serverNow()) : s.move_time_ms) : clockLeft(s, c);
    const flagged = s.status === 'timeout' && s.reason === `${c === 'w' ? 'white' : 'black'}_timeout`;
    $(`#clock-${pos}`).text(fmtClock(flagged ? 0 : ms)).toggleClass('active', active).toggleClass('low', (active || !perMove) && ms < lowAt && !flagged)
      .toggleClass('flagged', flagged).attr('title', perMove ? `${COLOR_NAME[c]} · ${fmtClock(s.move_time_ms)} per move` : `${COLOR_NAME[c]}'s clock`);
  }
}

/** Playing (not spectating) an online game that is still going: engine help is off. */
function netPlaying() {
  return !!remote?.side && remote.server?.status === 'ongoing';
}

// ---------- fair play: tell the server when the player leaves the tab while on move (only when the server asks: fair_play.focus) ----------
const away = { since: 0, blurs: 0, ms: 0 };
const onMove = () => netPlaying() && !!remote.server.fair_play?.focus && remote.server.turn?.[0] === remote.side;
function leftTab() {
  if (away.since || !onMove()) return;
  away.since = Date.now();
  away.blurs++;
}
function flushFocus() {
  if (away.since) {
    away.ms += Date.now() - away.since;
    away.since = document.hidden || !document.hasFocus() ? Date.now() : 0; // still away (page closing): keep counting from now
  }
  if (!remote?.token || (!away.blurs && !away.ms)) return;
  const body = JSON.stringify({ token: remote.token, blurs: away.blurs, away_ms: Math.round(away.ms) });
  away.blurs = 0;
  away.ms = 0;
  const url = new URL(`../api/games/${remote.id}/focus`, import.meta.url);
  const blob = new Blob([body], { type: 'application/json' });
  if (!navigator.sendBeacon?.(url, blob)) fetch(url, { method: 'POST', body: blob, keepalive: true }).catch(() => {});
}
document.addEventListener('visibilitychange', () => (document.hidden ? leftTab() : flushFocus()));
window.addEventListener('blur', leftTab);
window.addEventListener('focus', flushFocus);
window.addEventListener('pagehide', flushFocus);

/** Side the in-browser Stockfish plays in this game, if any. */
const netEngineSide = () => (remote?.engineToken && remote.side ? opposite(remote.side) : null);

/** The online game's settings as chips: ranked/casual, time, Stockfish, premoves, eval bar, analysis, start position. */
function gameRuleChips(s, time) {
  const chip = (cls, ic, text, title) => `<li class="rule ${cls}" title="${esc(title)}">${icon(ic)}<span>${esc(text)}</span></li>`;
  const toggle = (on, ic, name, what) => chip(on ? 'on' : 'off', on ? ic : 'ban', `${name} ${on ? 'on' : 'off'}`, `${what} ${on ? 'allowed' : 'not allowed'} in this game`);
  const rated = ratedText(s);
  const ranked = rated.startsWith('Ranked');
  const out = [
    chip(ranked ? 'ranked' : 'casual', ranked ? 'trophy' : 'handshake', rated, ranked ? 'Counts toward ratings' : 'Does not count toward ratings'),
    chip('time', 'timer', time, s.clock ? 'Chess clock: time per side plus increment per move' : 'Time limit for each move'),
  ];
  for (const side of ['white', 'black']) {
    const p = s.players?.[side] || {};
    if (p.engine) out.push(chip('engine', 'cpu', `Stockfish level ${p.engine.level ?? '?'} plays ${side}`, 'Stockfish run by the server plays this side'));
    else if (p.browser_engine || netEngineSide() === side[0]) out.push(chip('engine', 'cpu', `Stockfish plays ${side}`, 'Stockfish in the creator’s browser plays this side'));
  }
  out.push(
    toggle(s.premoves !== false, 'hourglass', 'Premoves', 'Queuing a move during the opponent’s turn'),
    toggle(!!s.eval_bar, 'gauge', 'Eval bar', 'The Stockfish evaluation bar'),
    toggle(!!(remote.analysis || s.analysis), 'microscope', 'Analysis', 'Stockfish analysis (best lines)'),
    s.fair_view
      ? chip('fair', 'shield', 'Admin fair-play view', 'A player who is a site admin may see this game’s fair-play data (think times, leaving the tab) while it runs')
      : chip('off', 'shield-off', 'Admin fair-play view off', 'Players who are site admins don’t see this game’s fair-play data until it ends (admins who don’t play always can)'),
  );
  if (s.source) out.push(chip('source', 'history', `From ${s.source}`, 'Started from a custom position'));
  return out.join('');
}

/** Players with live presence, plus invite/bot/spectator links for the creator. */
function renderNet() {
  $('#net-panel').prop('hidden', !remote);
  renderClocks();
  fairUpdate(remote);
  if (!remote) return;
  const s = remote.server;
  const who = shownPlayers();
  const rows = ['white', 'black'].map((side) => {
    const c = side[0];
    const p = s?.players?.[side] || {};
    const you = remote.side === c;
    const engineHere = netEngineSide() === c;
    const live = s?.status === 'ongoing';
    const on = live && (you || engineHere || !!p.connected);
    const mark = (ic, cls, title) => `<span class="pi ${cls}" role="img" title="${title}" aria-label="${title}">${icon(ic)}</span>`;
    const marks = [
      (p.engine || engineHere) && mark('cpu', 'engine', 'Stockfish plays this side'),
      p.bot && mark('bot', 'bot', 'Bot account: a program plays it'),
      live && mark(on ? 'wifi' : 'wifi-off', on ? 'conn on' : 'conn', on ? 'Connected' : 'Not connected'),
    ].filter(Boolean).join('');
    const cls = s?.status === 'ongoing' && s.turn === side ? 'to-move' : '';
    return `<li class="${cls}"><img class="side-king" src="${pieceUrl(c, 'k')}" alt="${COLOR_NAME[c]}" title="${COLOR_NAME[c]}">`
      + `${avatarHtml(who[c], 'sm')}<span class="name"${who[c].user ? ` data-user="${esc(who[c].user)}"` : ''}>${esc(who[c].name)}</span>`
      + `${you ? '<span class="tag">you</span>' : ''}<span class="marks">${marks}</span>`
      + (you && live ? `<button type="button" class="link rename" title="Change your name" aria-label="Change your name">${icon('pencil')}</button>` : '')
      + '</li>';
  });
  setHtml('#net-players', rows.join(''));
  if (s) {
    const time = s.clock ? `${tcLabel(s.clock)} clock` : `${fmtLeft(s.move_time_ms)} per move`;
    setHtml('#net-rules', gameRuleChips(s, time));
  }
  const over = !!s && s.status !== 'ongoing';
  const other = remote.side ? COLOR_NAME[opposite(remote.side)] : '';
  $('#net-invite').prop('hidden', !remote.invite || over);
  if (remote.invite) {
    $('#net-invite-side').text(other);
    $('#net-invite-url').val(gameLink(remote.id, remote.invite));
  }
  $('#net-bot').prop('hidden', !remote.botToken || over);
  if (remote.botToken) {
    $('#net-bot-side').text(other);
    $('#net-bot-token').val(remote.botToken);
    $('#net-bot-cmd').val(`node bot/random_bot.mjs ${location.origin} ${remote.id} ${remote.botToken}`);
  }
  $('#net-watch-url').val(gameLink(remote.id));
  const sides = (!over && remote.recover) || [];
  $('#net-recover').prop('hidden', !sides.length);
  setHtml('#net-recover-btns', sides.map((side) => `<button type="button" data-recover="${side}">${icon('key-round')}<span class="lbl">${sides.length > 1 ? `Show ${side} token` : 'Show token'}</span></button>`).join(''));
  const got = !over && remote.recovered;
  $('#net-recover-out').prop('hidden', !got);
  if (got) {
    $('#net-recover-side').text(got.side);
    $('#net-recover-token').val(got.token);
    $('#net-recover-url').val(gameLink(remote.id, got.token));
  }
  renderNetActions();
}

/** Abort / draw / takeback buttons and the banner for pending offers (online games you play). */
function renderNetActions() {
  const s = remote?.server;
  const playing = !!s && !!remote.side && s.status === 'ongoing' && !state.replay;
  const me = remote?.side === 'w' ? 'white' : 'black';
  const offers = (playing && s.offers) || {};
  const early = playing && playedPly(s) < 2;
  if (remote) $('#resign').prop('hidden', !!state.replay || early);
  $('#abort').prop('hidden', !early);
  $('#draw-btn').prop('hidden', !playing || early).prop('disabled', offers.draw === me);
  setButton($('#draw-btn'), null, offers.draw === me ? 'Draw offered' : 'Offer draw');
  // A takeback needs a move of mine: the last ply when it's the opponent's turn, else the one before.
  const canTakeBack = playing && playedPly(s) >= (s.turn === me ? 2 : 1);
  $('#takeback-btn').prop('hidden', !playing).prop('disabled', !canTakeBack || offers.takeback === me);
  setButton($('#takeback-btn'), null, offers.takeback === me ? (offers.takeback_kind === 'offer' ? 'Takeback offered' : 'Takeback asked') : 'Takeback');
  // The in-browser engine answers offers to its own side; only show the person's own pending offers then.
  const rows = [];
  const engine = !!netEngineSide();
  for (const [kind, label] of [['draw', 'a draw'], ['takeback', 'a takeback']]) {
    const by = offers[kind];
    if (!by) continue;
    const gift = kind === 'takeback' && offers.takeback_kind === 'offer';
    if (by === me) rows.push(`<div class="net-offer mine"><span>You offered ${gift ? 'to take back their move' : label}${engine ? ', Stockfish is deciding…' : ', waiting for the opponent'}</span></div>`);
    else rows.push(`<div class="net-offer"><span>${by === 'white' ? 'White' : 'Black'} ${kind === 'draw' ? 'offers a draw' : gift ? 'offers to take back your last move' : 'asks for a takeback'}</span>`
      + `<button type="button" data-offer="${kind}" data-act="accept">Accept</button><button type="button" data-offer="${kind}" data-act="decline">Decline</button></div>`);
  }
  rows.push(...rankedRows(s, me, playing));
  setHtml('#net-offers', rows.join('')); // unchanged rows stay put, so a click isn't lost to a re-render
  $('#net-offers').prop('hidden', !rows.length);
  syncOfferModal(offers, me);
}

/**
 * Ranked games need an account on every side but Stockfish's. Before the first move: a guest is asked to log in or to ask
 * the host for a casual game; the host answers such a request, or makes the game casual itself.
 */
function rankedRows(s, me, playing) {
  if (!playing || s.rated === false || playedPly(s) > 0) return [];
  const rows = [];
  const mine = s.players?.[me] || {};
  const them = me === 'white' ? 'black' : 'white';
  const asked = s.offers?.casual;
  // My request went away while the game stayed ranked: the host declined it.
  if (remote.lastAsked === me && asked !== me) remote.casualDeclined = true;
  remote.lastAsked = asked;
  if (s.login_required && !mine.user && !netEngineSide()) {
    const declined = remote.casualDeclined;
    rows.push(`<div class="net-offer"><span>This is a ranked game: log in or create an account to play it${declined ? '. Your opponent wants it ranked.' : ', or ask your opponent to make it casual.'}</span>`
      + `<button type="button" data-gate="login">Log in</button>`
      + (declined ? '' : `<button type="button" data-gate="request"${asked === me ? ' disabled' : ''}>${asked === me ? 'Asked for casual…' : 'Ask for casual'}</button>`)
      + '</div>');
  }
  if (asked === them && mine.user) {
    rows.push(`<div class="net-offer"><span>${COLOR_NAME[them[0]]} has no account and asks to play casual (not rated)</span>`
      + '<button type="button" data-offer="casual" data-act="accept">Make casual</button><button type="button" data-offer="casual" data-act="decline">Keep ranked</button></div>');
  } else if (s.host === me && s.login_required && !s.players?.[them]?.user && !s.players?.[them]?.engine) {
    rows.push(`<div class="net-offer mine"><span>Ranked: ${COLOR_NAME[them[0]]} must log in to play.</span><button type="button" data-gate="switch">Make casual</button></div>`);
  }
  return rows;
}

/** Incoming draw / takeback offers pop up and must be answered (Esc doesn't dismiss); closes if the offer goes away. */
let offerShown = null;
function syncOfferModal(offers, me) {
  const kind = ['takeback', 'draw'].find((k) => offers[k] && offers[k] !== me) || null;
  const dlg = $('#offer-modal')[0];
  if (!kind) {
    offerShown = null;
    if (dlg.open) dlg.close();
    return;
  }
  const key = `${remote.id}:${kind}:${offers.takeback_kind}:${remote.server.ply}`;
  if (offerShown === key && dlg.open) return;
  offerShown = key;
  const by = offers[kind] === 'white' ? 'White' : 'Black';
  const gift = kind === 'takeback' && offers.takeback_kind === 'offer';
  $('#offer-title').html(`${icon(kind === 'draw' ? 'handshake' : 'undo-2')}${kind === 'draw' ? 'Draw offer' : gift ? 'Takeback offer' : 'Takeback request'}`);
  $('#offer-text').text(kind === 'draw' ? `${by} offers a draw.` : gift ? `${by} offers to take back your last move.` : `${by} asks to take back their last move.`);
  $('#offer-modal').data('kind', kind);
  if (!dlg.open) dlg.showModal();
}
$('#offer-modal').on('cancel', (e) => e.preventDefault()); // must answer
$('#offer-modal').on('click', 'button', function () {
  const kind = $('#offer-modal').data('kind');
  const act = this.id === 'offer-accept' ? 'accept' : 'decline';
  $('#offer-modal')[0].close();
  remoteAction(() => botApi[kind](remote.id, remote.token, act), kind === 'draw' ? 'Draw' : 'Takeback');
});

/** Send a player action (abort/draw/takeback) and show the result. */
async function remoteAction(call, what) {
  try {
    const s = await call();
    remote.error = null;
    applyServer(s);
  } catch (err) {
    remote.error = `${what} failed: ${err.message}`;
    await remoteResync();
  }
}

/** The in-browser Stockfish answers offers made to its side: takeback requests granted (offers to undo its own move declined), draws by eval (≤ +0.5 for it). */
async function netEngineAnswer() {
  const s = remote?.server;
  const side = netEngineSide();
  if (!s || !side || s.status !== 'ongoing' || remote.answering) return;
  const them = remote.side === 'w' ? 'white' : 'black';
  if (s.offers?.takeback === them) {
    remote.answering = true;
    try {
      applyServer(await botApi.takeback(remote.id, remote.engineToken, s.offers.takeback_kind === 'offer' ? 'decline' : 'accept'));
    } catch (err) {
      remote.error = `Stockfish: ${err.message}`;
    } finally {
      remote.answering = false;
    }
    return netEngineAnswer();
  }
  if (s.offers?.draw !== them || remote.engineBusy) return;
  remote.answering = true;
  let reply = null;
  try {
    const sc = await engine.evaluate(s.fen);
    if (sc && remote.server.fen === s.fen && remote.server.offers?.draw === them) {
      const sign = s.turn[0] === side ? 1 : -1; // score is for the side to move
      const accept = sc.mate != null ? sign * sc.mate < 0 : sign * sc.cp <= 50;
      reply = await botApi.draw(remote.id, remote.engineToken, accept ? 'accept' : 'decline');
    }
  } catch (err) {
    remote.error = `Stockfish: ${err.message || err}`;
  } finally {
    remote.answering = false;
  }
  if (reply) applyServer(reply);
  else netEngineTurn();
}

/** In-browser Stockfish plays its side through the API, exactly like an external bot. */
async function netEngineTurn() {
  const s = remote?.server;
  if (!s || s.status !== 'ongoing' || remote.engineBusy || remote.answering || s.turn[0] !== netEngineSide()) return;
  remote.engineBusy = true;
  renderStatus();
  let retry = false;
  let answerFirst = false;
  try {
    // On a clock, think at most ~1/40 of the time left so Stockfish doesn't flag.
    const left = s.clock && playedPly(s) >= 2 ? clockLeft(s, s.turn[0]) : null;
    const cap = left === null ? undefined : Math.max(50, Math.floor(left / 40));
    const pause = left === null ? BOT_PAUSE_MS : Math.min(BOT_PAUSE_MS, cap);
    const [uci] = await Promise.all([engine.bestMove(s.fen, remote.engineLevel ?? 5, cap), sleep(pause)]);
    if (!uci || remote.server.fen !== s.fen) return; // position changed meanwhile (e.g. a takeback)
    // A draw offer arrived while thinking: answer it first (moving would decline it), then search again.
    if (remote.answering || remote.server.offers?.draw === (remote.side === 'w' ? 'white' : 'black')) {
      answerFirst = true;
      return;
    }
    const next = await botApi.move(remote.id, remote.engineToken, uci);
    remote.engineBusy = false;
    if (!remote.busy) applyServer(next);
  } catch (err) {
    remote.error = `Stockfish: ${err.message || err}`;
    retry = err.status === undefined || err.status === 0; // engine or network trouble, not a server rejection
  } finally {
    remote.engineBusy = false;
    renderStatus();
  }
  if (retry) setTimeout(netEngineTurn, 2000);
  if (answerFirst) netEngineAnswer();
}

/** Store a finished online game in My games once (players only). */
function maybeSaveNet() {
  const s = remote?.server;
  if (!s || s.status === 'ongoing' || s.status === 'aborted' || !remote.side || remote.saved || !storeReady || !s.moves.length) return;
  remote.saved = true;
  netStore.set(remote.id, { saved: true });
  const names = playerNames();
  const rec = {
    id: null,
    createdAt: Math.floor(s.created_at / 1000),
    startFen: s.start_fen || DEFAULT_POSITION,
    moves: s.moves.map((m) => m.uci),
    result: s.result,
    termination: remoteEndText(s),
    mode: 'net',
    humanColor: remote.side,
    botLevel: remote.engineLevel ?? s.players?.[s.players?.white?.engine ? 'white' : 'black']?.engine?.level ?? null,
    ...names,
    title: `Online game ${remote.id}${s.clock ? ` · ${tcLabel(s.clock)}` : ''}`,
    assisted: state.assisted,
  };
  rec.id = remote.recordId ?? null; // a reopened game updates its earlier record
  store.save(rec).then((saved) => (remote.recordId = saved.id), (err) => {
    remote.saved = false;
    netStore.set(remote.id, { saved: false });
    saveError = `Not saved: ${err.message || err}`;
    renderStatus();
  });
}

/** "5+3" style label of a clock (minutes + increment seconds). */
const tcLabel = (c) => `${+(c.initial_ms / 60000).toFixed(2)}+${+(c.increment_ms / 1000).toFixed(1)}`;

function remoteEndText(s) {
  return endText(s.status, s.reason);
}

function remoteStatus() {
  const s = remote.server;
  if (!s) return remote.error || `Loading game ${remote.id}…`;
  const role = remote.side ? `You are ${COLOR_NAME[remote.side]}` : 'Spectating';
  if (pendingMove && s.status === 'ongoing') return `${role} · Confirm ${pendingMove.san}? (Enter / Esc)`;
  let t;
  if (s.status === 'ongoing') {
    const mine = remote.side && s.turn[0] === remote.side;
    const who = mine ? 'Your move' : remote.engineBusy ? 'Stockfish is thinking' : `${COLOR_NAME[s.turn[0]]} to move`;
    const left = fmtLeft(s.deadline_at - serverNow());
    const time = s.joined_at == null ? ' · waiting for the opponent to join' : playedPly(s) < 2 ? ` · first move within ${left}` : !s.clock ? ` · ${left} left` : '';
    t = `${who}${s.in_check ? ' — check!' : ''}${time}`;
  } else if (s.status === 'aborted') {
    t = `Game ${remoteEndText(s).replace(/^Aborted/, 'aborted')}`;
  } else {
    t = `${RESULT_TEXT[s.result] || s.result} — ${remoteEndText(s)}`;
  }
  let out = `${role} · ${t}`;
  if (!atEnd()) out += ` · viewing move ${state.ply}/${state.history.length}`;
  if (remote.error) out += ` · ${remote.error}`;
  return out;
}

/** Bring the board in line with the server's state. */
function applyServer(s) {
  const prev = remote.server;
  remote.server = s;
  if (!prev) state.evalBar = s.eval_bar === true; // the host's rule: on for everyone, each can hide it (E)
  if (prev && prev.analysis !== s.analysis) { // changed mid-game by an MCP agent
    refreshAnalysis();
    renderNet();
  }
  if (s.server_now) remote.skew = s.server_now - Date.now();
  let sideSet = false;
  if (s.you && !remote.side) {
    remote.side = s.you[0];
    state.settings.orientation = remote.side;
    sideSet = true;
  }
  if (s.status !== 'ongoing') {
    premoves = [];
    pendingMove = null;
  } else if (remote.saved) {
    remote.saved = false; // reopened by a takeback: save again once it ends
    netStore.set(remote.id, { saved: false });
  }
  const local = state.history.map(toUci);
  const srv = s.moves.map((m) => m.uci);
  const start = s.start_fen || DEFAULT_POSITION; // games may start from a custom position
  const isPrefix = state.startFen === start && local.length <= srv.length && local.every((u, i) => u === srv[i]);
  if (srv.length < local.length) {
    premoves = []; // takeback: queued moves no longer fit
    pendingMove = null;
  }
  const following = atEnd();
  if (isPrefix && srv.length === local.length && !sideSet) {
    if (prev?.status === 'ongoing' && s.status !== 'ongoing' && state.settings.sound) playSound('end', state.settings.volume);
    // Nothing moved: don't re-render the board (would cut a running move animation).
    board.setMovable(movableColor());
    $('#resign').prop('disabled', !remote.side || isOver());
    if (prev?.status !== s.status) refreshAnalysis();
    renderCaptured(piecesMap()); // player names may have changed
    renderNet();
    renderStatus();
  } else if (isPrefix && following && srv.length === local.length + 1) {
    playMove(fromUci(srv.at(-1)));
  } else {
    pendingMove = null;
    const g = new Chess(start);
    state.startFen = start;
    state.history = srv.map((u) => {
      const r = g.move(fromUci(u));
      return { from: r.from, to: r.to, promotion: r.promotion, san: r.san };
    });
    if (following || !isPrefix) state.ply = state.history.length;
    rebuild();
    update();
  }
  netEngineTurn();
  netEngineAnswer();
  maybeSaveNet();
  maybeClaim();
  maybeRecoverable();
  runPremove();
}

/** Logged in and playing: tie this side to the account once, so the game counts in the profile and shows the picture. */
function maybeClaim() {
  const s = remote?.server;
  if (!s || !api.user || !remote.side || !remote.token || remote.claiming || s.status !== 'ongoing') return;
  if (s.players?.[remote.side === 'w' ? 'white' : 'black']?.user) return;
  remote.claiming = true; // one try per page load: the server may not know the session (no web app behind it)
  botApi.claim(remote.id, remote.token).then((next) => !remote.busy && applyServer(next), () => {});
}

/** Which sides the logged-in account may get a new token for (it created the game, or is an admin): once per page load and login. */
function maybeRecoverable() {
  const s = remote?.server;
  if (!s || !api.user || remote.recover !== undefined || s.status !== 'ongoing') return;
  remote.recover = null; // asking
  botApi.recoverable(remote.id).then((r) => {
    remote.recover = r.sides || [];
    renderNet();
  }, () => {});
}

$(document).on('click', '[data-recover]', async (e) => {
  const side = e.currentTarget.dataset.recover;
  if (!remote || !await confirmDialog(`Issue a new token for ${side}? The current ${side} token stops working: whoever plays ${side} with it is cut off.`, { ok: 'New token' })) return;
  let s;
  try {
    s = await botApi.recover(remote.id, side);
  } catch (err) {
    await alertDialog(`Could not issue a new token: ${err.message}`);
    return;
  }
  // This browser's own copies of that side's token keep working (the long-poll wakes with the new state by itself).
  const c = side[0];
  if (remote.side === c) {
    remote.token = s.token;
    netStore.set(remote.id, { token: s.token });
  } else {
    const patch = {};
    for (const k of ['invite', 'botToken', 'engineToken']) if (remote[k]) patch[k] = remote[k] = s.token;
    netStore.set(remote.id, patch);
  }
  remote.recovered = { side, token: s.token };
  renderNet();
});

async function remoteMove(move, animate, skipConfirm = false) {
  if (state.settings.confirmMove && !skipConfirm) {
    // Show the move on the board and wait for Confirm / Cancel; nothing is sent yet.
    let res;
    try {
      res = new Chess(game.fen()).move(move);
    } catch {
      return update();
    }
    pendingMove = { from: res.from, to: res.to, promotion: res.promotion, san: res.san };
    if (animate) pendingAnim = animFor(res);
    return update();
  }
  remote.busy = true; // locks the board until the server answers
  if (!playMove(move, animate)) {
    remote.busy = false;
    return update();
  }
  try {
    const s = await botApi.move(remote.id, remote.token, toUci(state.history.at(-1)));
    remote.error = null;
    remote.busy = false;
    applyServer(s);
  } catch (err) {
    remote.busy = false;
    remote.error = `Move rejected: ${err.message}`;
    await remoteResync();
  }
}

async function remoteResign() {
  if (!remote.side || isOver() || !(await confirmIf(true, `Resign as ${COLOR_NAME[remote.side]}?`)) || isOver()) return;
  try {
    applyServer(await botApi.resign(remote.id, remote.token));
  } catch (err) {
    remote.error = `Resign failed: ${err.message}`;
    await remoteResync();
  }
}

/** Full reload from the server (after a rejected action). */
async function remoteResync() {
  try {
    const s = await botApi.get(remote.id, remote.token);
    state.history = [];
    state.ply = 0;
    rebuild();
    applyServer(s);
  } catch (err) {
    remote.error = err.message;
    update();
  }
}

async function remoteStart() {
  state.startFen = DEFAULT_POSITION;
  state.history = [];
  state.ply = 0;
  state.resigned = null;
  rebuild();
  let s;
  try {
    s = await botApi.get(remote.id, remote.token);
  } catch (err) {
    if (err.status === 401 && remote.token) {
      remote.token = null;
      remote.error = 'Invalid token, spectating';
      netStore.set(remote.id, { token: null, engineToken: null });
      remote.engineToken = null;
      return remoteStart();
    }
    remote.error = err.status === 404 ? `Game ${remote.id} not found` : `Could not load game: ${err.message}`;
    update();
    return hideLoader();
  }
  applyServer(s);
  hideLoader();
  if (joinedByLink && remote.side && s.status === 'ongoing') {
    // Invite opened: pick a name unless this side already has one (then just the fair-play note).
    if (s.players?.[remote.side === 'w' ? 'white' : 'black']?.name) fairPlayOnce();
    else askName(true);
  }
  setInterval(() => {
    if (remote.server?.status !== 'ongoing') return;
    renderStatus();
    renderClocks();
  }, 100);
  let backoff = 1000;
  let engineSeen = 0;
  while (remote.server.status === 'ongoing') {
    // The in-browser engine's side shows as connected only if its token is seen now and then.
    if (netEngineSide() && Date.now() - engineSeen > 15000) {
      engineSeen = Date.now();
      botApi.get(remote.id, remote.engineToken).catch(() => {});
    }
    try {
      if (remote.error?.startsWith('Connection')) {
        // After an outage: quick full resync first, so the status clears without waiting out a long-poll.
        const fresh = await botApi.get(remote.id, remote.token);
        remote.error = null;
        backoff = 1000;
        state.history = [];
        state.ply = 0;
        rebuild();
        applyServer(fresh);
        continue;
      }
      const next = await botApi.wait(remote.id, remote.server.ply, remote.token);
      backoff = 1000;
      if (!remote.busy) applyServer(next);
    } catch (err) {
      remote.error = `Connection lost (${err.message}), retrying…`;
      renderStatus();
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 15000);
    }
  }
}

// ---- Fair play reminder (once per browser, before the first game against a person) ----
const FAIRPLAY_KEY = 'chess.fairplay.v1';

function fairPlaySeen() {
  try {
    return !!localStorage.getItem(FAIRPLAY_KEY);
  } catch {
    return false; // storage unavailable: show it
  }
}

function markFairPlaySeen() {
  try {
    localStorage.setItem(FAIRPLAY_KEY, '1');
  } catch {
    /* ignore */
  }
}

function fairPlayOnce() {
  if (fairPlaySeen()) return Promise.resolve();
  const dlg = $('#fairplay-modal')[0];
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      markFairPlaySeen();
      resolve();
    }, { once: true });
    dlg.showModal();
  });
}
$('#fairplay-ok').on('click', () => $('#fairplay-modal')[0].close());

// ---- Player name in online games ----------------------------------------------------
/** Name to play under: the chosen one, else the account username. */
const myName = () => state.settings.playerName || api.user?.username || '';

/** Name dialog: on joining by invite (with the fair-play note the first time) or from the pencil in the panel. */
function askName(joining) {
  const fair = joining && !fairPlaySeen();
  $('#name-title').text(joining ? 'Join game' : 'Your name');
  $('#name-fairplay').prop('hidden', !fair);
  const mine = remote.server?.players?.[remote.side === 'w' ? 'white' : 'black']?.name;
  $('#name-input').val(mine || myName());
  $('#name-error').text('');
  const dlg = $('#name-modal')[0];
  dlg.addEventListener('close', () => fair && markFairPlaySeen(), { once: true });
  dlg.showModal();
  $('#name-input').trigger('select');
}

$('#name-form').on('submit', async (e) => {
  e.preventDefault();
  const name = String($('#name-input').val()).trim();
  $('#name-ok').prop('disabled', true);
  try {
    const s = await botApi.setName(remote.id, remote.token, name);
    changeSettings({ playerName: name });
    if (!remote.busy) applyServer(s);
    $('#name-modal')[0].close();
  } catch (err) {
    $('#name-error').text(`Could not set the name: ${err.message}`);
  } finally {
    $('#name-ok').prop('disabled', false);
  }
});
$('#net-players').on('click', '.rename', () => askName(false));

// ---- Boot ------------------------------------------------------------------
function hideLoader() {
  const el = document.getElementById('loader');
  if (!el || el.classList.contains('done')) return;
  // The board is already rendered; the fade covers its first paint.
  el.classList.add('done');
  setTimeout(() => el.remove(), 300);
}

if (!remote) restore();
applySettings();
rebuild();
update();
engine.init().catch((err) => {
  console.error(err);
  engineError = null; // only surfaced when the bot is actually needed
});

// #resume: an unfinished local game picked in the menu while an online game was open (see resumeLocal).
let resumeAfterInit = null;
if (!remote && location.hash === '#resume') {
  history.replaceState(null, '', location.pathname);
  try {
    resumeAfterInit = JSON.parse(sessionStorage.getItem(RESUME_KEY) || 'null');
    sessionStorage.removeItem(RESUME_KEY);
  } catch {
    /* none: the board as it was */
  }
}

api.init().then((user) => {
  // A stored id only makes sense in the store it came from.
  if (state.gameId !== null && (typeof state.gameId === 'number') !== !!user) state.gameId = null;
  if (user && user.settings && Object.keys(user.settings).length) {
    state.settings = { ...Settings.sanitize(user.settings), ...gameBits() };
    applySettings();
    Settings.saveLocal(state.settings);
  }
  account.render();
  storeReady = true;
  update();
  maybeBotMove();
  if (remote) {
    maybeSaveNet();
    maybeClaim();
    maybeRecoverable();
  }
  // ?player=<username>: a shareable link to a profile.
  const player = new URLSearchParams(location.search).get('player');
  if (player && USERNAME_RE.test(player) && api.available) profile.open(player);
  if (menu.isOpen()) menu.refresh(); // now with the account
  if (resumeAfterInit) resumeLocal(resumeAfterInit);
}).finally(() => {
  if (!remote) hideLoader(); // account settings (board theme etc.) applied first
});
// Navbar links from other pages (admin): ?view=play (the board), stats (the main menu) or settings. Dropped from the address bar.
const view = new URLSearchParams(location.search).get('view');
if (view) {
  const q = new URLSearchParams(location.search);
  q.delete('view');
  history.replaceState(null, '', location.pathname + (q.size ? `?${q}` : '') + location.hash);
  if (view === 'settings') openSettings();
}
// The main menu greets a plain visit; game, profile and local-game links go straight to the board.
if (!remote && !location.hash && !resumeAfterInit && !new URLSearchParams(location.search).has('player') && view !== 'play' && view !== 'settings') menu.open();
if (remote) remoteStart(); // hides the loader once the game is fetched
else if (location.hash === '#analysis' || location.hash === '#stockfish') {
  // A local game (analysis board / Stockfish with free undo) chosen while in an online game: fresh local board.
  const mode = location.hash === '#analysis' ? 'free' : 'bot';
  history.replaceState(null, '', location.pathname);
  changeSettings({ mode });
  let start = null;
  try {
    start = JSON.parse(sessionStorage.getItem(IMPORT_KEY) || 'null');
    sessionStorage.removeItem(IMPORT_KEY);
  } catch {
    /* none */
  }
  if (start) newGame(start.startFen, importedHistory(start));
  else newGame();
}
