/* ============================================================
   ChessLab — шахматы против Stockfish + анализ партий
   Чистый Vanilla JS, без сборщиков и зависимостей кроме libs/.
   ============================================================ */
(() => {
  'use strict';

  /* ------------------------------------------------------------
     Константы
     ------------------------------------------------------------ */

  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  const MATE_CP = 10000;
  const ANALYSIS_DEPTH = 12;
  const LIVE_MULTIPV = 3;
  const ENGINE_URL = 'libs/stockfish.js';

  const SKILL_HINTS = [
    [0, 3, 'Новичок'],
    [4, 7, 'Любитель'],
    [8, 11, 'Средний'],
    [12, 15, 'Сильный'],
    [16, 19, 'Эксперт'],
    [20, 20, 'Максимум'],
  ];

  const MARK_INFO = {
    best:       { sym: '★',  label: 'Лучший ход' },
    excellent:  { sym: '!',  label: 'Отличный ход' },
    inaccuracy: { sym: '?!', label: 'Неточность' },
    mistake:    { sym: '?',  label: 'Ошибка' },
    blunder:    { sym: '??', label: 'Зевок' },
  };

  const ARROW_STYLES = [
    { color: '#7fbf3f', width: 14, opacity: 0.92 },
    { color: '#5aa7d9', width: 11, opacity: 0.72 },
    { color: '#e0b34c', width: 10, opacity: 0.62 },
  ];

  const $ = (id) => document.getElementById(id);
  const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
  const avg = (arr) => (arr.length ? arr.reduce((s, x) => s + x, 0) / arr.length : null);

  /* ------------------------------------------------------------
     Движок: очередь UCI-команд поверх Web Worker
     ------------------------------------------------------------ */

  const Engine = (() => {
    let worker = null;
    let initPromise = null;
    let ready = false;
    let chain = Promise.resolve();
    let active = null;
    let statusHandler = () => {};

    function send(cmd) {
      if (worker) worker.postMessage(cmd);
    }

    function enqueue(task) {
      const p = chain.then(task, task);
      chain = p.catch(() => {});
      return p;
    }

    function parseInfo(line) {
      const tokens = line.trim().split(/\s+/);
      const info = { depth: 0, multipv: 1, cp: null, mate: null, pv: [] };
      for (let i = 0; i < tokens.length; i++) {
        switch (tokens[i]) {
          case 'depth':
            info.depth = Number(tokens[i + 1]) || 0;
            i++;
            break;
          case 'multipv':
            info.multipv = Number(tokens[i + 1]) || 1;
            i++;
            break;
          case 'score':
            if (tokens[i + 1] === 'cp') {
              info.cp = Number(tokens[i + 2]);
              i += 2;
            } else if (tokens[i + 1] === 'mate') {
              info.mate = Number(tokens[i + 2]);
              i += 2;
            }
            break;
          case 'pv':
            info.pv = tokens.slice(i + 1);
            i = tokens.length;
            break;
          default:
            break;
        }
      }
      return info;
    }

    function buildResult() {
      const lines = [...active.lines.values()].sort((a, b) => a.multipv - b.multipv);
      return {
        fen: active.fen,
        turn: active.turn,
        bestmove: active.bestmove,
        ponder: active.ponder,
        lines,
      };
    }

    function finish(extra = {}) {
      if (!active) return;
      const job = active;
      active = null;
      if (job.timer) clearTimeout(job.timer);
      if (job.forcedTimer) clearTimeout(job.forcedTimer);
      const lines = [...job.lines.values()].sort((a, b) => a.multipv - b.multipv);
      job.resolve({
        fen: job.fen,
        turn: job.turn,
        bestmove: extra.bestmove !== undefined ? extra.bestmove : job.bestmove,
        ponder: extra.ponder !== undefined ? extra.ponder : job.ponder,
        lines,
      });
    }

    function handleLine(raw) {
      const line = String(raw || '').trim();
      if (!line) return;

      if (line === 'uciok') {
        send('setoption name Hash value 32');
        send('setoption name MultiPV value 1');
        send('isready');
        return;
      }

      if (line === 'readyok') {
        if (!ready) {
          ready = true;
          statusHandler('ready');
        }
        return;
      }

      if (line.startsWith('bestmove')) {
        if (!active) return;
        const parts = line.split(/\s+/);
        const best = parts[1] && parts[1] !== '(none)' ? parts[1] : null;
        const ponder = parts[3] && parts[3] !== '(none)' ? parts[3] : null;
        finish({ bestmove: best, ponder });
        return;
      }

      if (line.startsWith('info ') && active) {
        if (!line.includes(' score ') || !line.includes(' pv ')) return;
        const info = parseInfo(line);
        if (!info.pv.length) return;
        const prev = active.lines.get(info.multipv);
        if (!prev || info.depth >= prev.depth) {
          active.lines.set(info.multipv, info);
          if (active.onInfo) {
            try {
              active.onInfo(buildResult());
            } catch (err) {
              console.error(err);
            }
          }
        }
      }
    }

    function init() {
      if (initPromise) return initPromise;

      initPromise = new Promise((resolve, reject) => {
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          ready = false;
          statusHandler('error');
          reject(err);
        };

        try {
          worker = new Worker(ENGINE_URL);
        } catch (err) {
          fail(err);
          return;
        }

        const timeout = setTimeout(() => {
          fail(new Error('Таймаут инициализации движка (20 с)'));
        }, 20000);

        worker.onmessage = (event) => {
          const data = event && event.data;
          const text = typeof data === 'string'
            ? data
            : (data && typeof data.data === 'string' ? data.data : '');
          handleLine(text);

          if (ready && !settled) {
            settled = true;
            clearTimeout(timeout);
            resolve(true);
          }
        };

        worker.onerror = (event) => {
          clearTimeout(timeout);
          fail(new Error(event && event.message ? event.message : 'Не удалось загрузить движок'));
        };

        worker.postMessage('uci');
      });

      return initPromise;
    }

    function analyze(fen, options = {}) {
      return enqueue(() => new Promise((resolve, reject) => {
        if (!worker) {
          reject(new Error('Движок не загружен'));
          return;
        }

        const turn = fen.split(' ')[1] || 'w';
        const job = {
          fen,
          turn,
          lines: new Map(),
          bestmove: null,
          ponder: null,
          onInfo: options.onInfo || null,
          resolve,
          reject,
          timer: null,
          forcedTimer: null,
        };
        active = job;

        // На всякий случай останавливаем предыдущий поиск (в очереди его быть не должно).
        send('stop');
        send('setoption name MultiPV value ' + Math.max(1, Number(options.multiPV) || 1));
        send('setoption name Skill Level value ' + clamp(Number(options.skill ?? 20), 0, 20));
        send('position fen ' + fen);

        const depth = clamp(Number(options.depth) || ANALYSIS_DEPTH, 1, 30);
        let go = 'go depth ' + depth;
        if (options.movetime) go += ' movetime ' + Math.max(10, Math.round(options.movetime));
        send(go);

        const timeoutMs = Math.max(3000, Number(options.timeout) || 30000);
        job.timer = setTimeout(() => {
          if (active !== job) return;
          send('stop');
          job.forcedTimer = setTimeout(() => {
            if (active === job) finish({ bestmove: null });
          }, 600);
        }, timeoutMs);
      }));
    }

    function newGame() {
      return enqueue(() => {
        send('stop');
        send('ucinewgame');
        send('isready');
      });
    }

    function stop() {
      send('stop');
    }

    return {
      init,
      analyze,
      newGame,
      stop,
      isReady: () => ready,
      onStatus: (fn) => { statusHandler = fn; },
    };
  })();

  /* ------------------------------------------------------------
     Состояние приложения
     ------------------------------------------------------------ */

  const state = {
    baseFen: START_FEN,
    fens: [START_FEN],
    history: [],
    viewPly: 0,
    game: new Chess(),

    mode: 'play',
    orientation: 'w',
    playerColor: 'w',
    colorChoice: 'w',
    skill: 10,
    limitMode: 'time',
    moveTime: 500,
    depth: 18,

    selected: null,
    legal: [],
    drag: null,
    dragTarget: null,
    dragHidden: null,
    ghost: null,
    wasSelected: false,

    engineThinking: false,
    engineToken: 0,
    pendingEngine: false,

    gameOver: false,
    result: null,
    resultFromHeader: null,
    resultText: '',

    names: { White: 'Игрок', Black: 'Stockfish 19 Lite' },

    live: { fen: null, score: null, lines: [], bestmove: null, depth: 0 },
    liveCache: new Map(),
    full: null,
  };

  let liveToken = 0;
  let liveTimer = null;
  let toastTimer = null;
  let resizeTimer = null;

  const dom = {};

  /* ------------------------------------------------------------
     Утилиты
     ------------------------------------------------------------ */

  function esc(value) {
    return String(value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function makeChess(fen) {
    const chess = new Chess();
    if (fen && fen !== START_FEN) {
      if (!chess.load(fen)) throw new Error('Некорректный FEN');
    }
    return chess;
  }

  function currentFen() {
    return state.fens[state.viewPly] || state.baseFen;
  }

  function viewChess() {
    if (state.viewPly === state.history.length) return state.game;
    try {
      return makeChess(currentFen());
    } catch (err) {
      return state.game;
    }
  }

  function squareFromView(fx, ry) {
    const fileIdx = state.orientation === 'w' ? fx : 7 - fx;
    const rankIdx = state.orientation === 'w' ? 7 - ry : ry;
    return String.fromCharCode(97 + fileIdx) + (rankIdx + 1);
  }

  function coordsOf(square) {
    const fileIdx = square.charCodeAt(0) - 97;
    const rankIdx = Number(square[1]) - 1;
    const fx = state.orientation === 'w' ? fileIdx : 7 - fileIdx;
    const ry = state.orientation === 'w' ? 7 - rankIdx : rankIdx;
    return { fx, ry, cx: fx * 100 + 50, cy: ry * 100 + 50 };
  }

  function squareAtPoint(clientX, clientY) {
    const rect = dom.board.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x >= rect.width || y >= rect.height) return null;
    const fx = clamp(Math.floor((x / rect.width) * 8), 0, 7);
    const ry = clamp(Math.floor((y / rect.height) * 8), 0, 7);
    return squareFromView(fx, ry);
  }

  function isLightSquare(square) {
    const f = square.charCodeAt(0) - 97;
    const r = Number(square[1]) - 1;
    return (f + r) % 2 === 1;
  }

  function findKing(chess, color) {
    const rows = chess.board();
    for (let rowIdx = 0; rowIdx < rows.length; rowIdx++) {
      for (let fileIdx = 0; fileIdx < 8; fileIdx++) {
        const piece = rows[rowIdx][fileIdx];
        if (piece && piece.type === 'k' && piece.color === color) {
          return String.fromCharCode(97 + fileIdx) + (8 - rowIdx);
        }
      }
    }
    return null;
  }

  function scoreToCp(score) {
    if (!score) return 0;
    if (score.mate != null) {
      return Math.sign(score.mate) * (MATE_CP - Math.min(Math.abs(score.mate), 99) * 100);
    }
    return Number(score.cp) || 0;
  }

  function evalText(score) {
    if (!score) return '—';
    if (score.mate != null) return score.mate === 0 ? '#' : '#' + score.mate;
    const cp = Number(score.cp);
    if (!Number.isFinite(cp)) return '—';
    if (Math.abs(cp) >= MATE_CP - 1000) return cp > 0 ? '#' : '#-';
    if (Math.abs(cp) < 5) return '0.0';
    const pawns = cp / 100;
    return (pawns > 0 ? '+' : '') + pawns.toFixed(1);
  }

  const evalTextShort = evalText;

  function whiteProbability(score) {
    if (!score) return 0.5;
    if (score.mate != null) return score.mate > 0 ? 1 : 0;
    const cp = Number(score.cp) || 0;
    if (Math.abs(cp) >= MATE_CP - 1000) return cp > 0 ? 1 : 0;
    return clamp(1 / (1 + Math.exp(-0.00368208 * cp)), 0.02, 0.98);
  }

  function winPercent(cp) {
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamp(cp, -3000, 3000))) - 1);
  }

  function moveAccuracy(beforePov, afterPov) {
    const delta = Math.max(0, winPercent(beforePov) - winPercent(afterPov));
    return clamp(103.1668 * Math.exp(-0.04354 * delta) - 3.1669, 0, 100);
  }

  function classifyMove(cpl, isBest) {
    if (isBest || cpl <= 10) return 'best';
    if (cpl <= 25) return 'excellent';
    if (cpl <= 120) return 'inaccuracy';
    if (cpl <= 300) return 'mistake';
    return 'blunder';
  }

  function scoreWhiteFromResult(result) {
    if (!result || !result.lines || !result.lines.length) return null;
    const line = result.lines[0];
    let cp = line.cp;
    let mate = line.mate;
    if (result.turn === 'b') {
      if (cp != null) cp = -cp;
      if (mate != null) mate = -mate;
    }
    if (cp == null && mate == null) return null;
    return { cp, mate };
  }

  function sameUci(a, b) {
    if (!a || !b) return false;
    return a.slice(0, 5).toLowerCase() === b.slice(0, 5).toLowerCase();
  }

  function parseUci(uci) {
    return {
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      promotion: uci.length > 4 ? uci[4].toLowerCase() : undefined,
    };
  }

  function formatResult(result) {
    if (!result) return '';
    return result === '1/2-1/2' ? '½–½' : result.replace('1-0', '1–0').replace('0-1', '0–1');
  }

  function pgnHeader(text, name) {
    const re = new RegExp('\\[' + name + '\\s+"([^"]*)"\\]', 'i');
    const m = text.match(re);
    return m ? m[1] : null;
  }

  function emptyLive() {
    return { fen: null, score: null, lines: [], bestmove: null, depth: 0 };
  }

  function toast(message, type) {
    if (!dom.toast) return;
    dom.toast.textContent = message;
    dom.toast.className = 'toast show' + (type === 'error' ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      dom.toast.classList.remove('show');
    }, 3200);
  }

  function reportError(err) {
    console.error(err);
    let box = $('errorBanner');
    if (!box) {
      box = document.createElement('div');
      box.id = 'errorBanner';
      box.className = 'error-banner';
      box.innerHTML = '<strong>Ошибка</strong><span></span><button type="button" aria-label="Закрыть">×</button>';
      box.querySelector('button').addEventListener('click', () => box.remove());
      document.body.appendChild(box);
    }
    const text = box.querySelector('span');
    if (text) {
      const message = err && err.message ? err.message : String(err);
      const stack = err && err.stack ? String(err.stack).split('\n').slice(0, 4).join(' | ') : '';
      text.textContent = stack ? message + ' — ' + stack : message;
    }
  }

  /* ------------------------------------------------------------
     Инициализация DOM
     ------------------------------------------------------------ */

  function cacheDom() {
    const ids = [
      'board', 'boardShell', 'statusLine', 'plyInfo',
      'btnNew', 'btnFlip', 'btnStart', 'btnPrev', 'btnNext', 'btnEnd',
      'evalCol', 'evalBar', 'evalWhite', 'evalScore',
      'chartWrap', 'evalChart',
      'engineStatus', 'engineDot', 'engineStatusText',
      'skillRange', 'skillValue', 'skillHint',
      'limitSwitch', 'limitLabel', 'timeRange', 'timeValue', 'limitMin', 'limitMax',
      'colorCaption',
      'moveList', 'resultBadge',
      'btnAnalyzeAll', 'analysisProgress', 'analysisLabel', 'analysisBar', 'btnCancelAnalysis',
      'accuracyCards', 'markLegend',
      'pgnText', 'btnImportPgn', 'btnCopyPgn', 'btnDownloadPgn',
      'fenInput', 'btnLoadFen', 'btnCopyFen',
      'promotionModal', 'promoGrid', 'btnPromoCancel',
      'toast',
    ];
    ids.forEach((id) => { dom[id] = $(id); });
    dom.modeBtns = [...document.querySelectorAll('.mode-btn')];
    dom.colorBtns = [...document.querySelectorAll('.seg-btn[data-color]')];
    dom.limitBtns = [...document.querySelectorAll('.seg-btn[data-limit]')];
  }

  function bindEvents() {
    dom.modeBtns.forEach((btn) => {
      btn.addEventListener('click', () => setMode(btn.dataset.mode));
    });

    dom.colorBtns.forEach((btn) => {
      btn.addEventListener('click', () => applyColorChoice(btn.dataset.color));
    });

    dom.skillRange.addEventListener('input', () => {
      state.skill = Number(dom.skillRange.value);
      updateSettingsUI();
    });

    dom.limitBtns.forEach((btn) => {
      btn.addEventListener('click', () => setLimitMode(btn.dataset.limit));
    });

    dom.timeRange.addEventListener('input', () => {
      if (state.limitMode === 'depth') state.depth = Number(dom.timeRange.value);
      else state.moveTime = Number(dom.timeRange.value);
      updateSettingsUI();
    });

    dom.btnNew.addEventListener('click', () => newGame());
    dom.btnFlip.addEventListener('click', flipBoard);
    dom.btnStart.addEventListener('click', () => goTo(0));
    dom.btnPrev.addEventListener('click', () => goTo(state.viewPly - 1));
    dom.btnNext.addEventListener('click', () => goTo(state.viewPly + 1));
    dom.btnEnd.addEventListener('click', () => goTo(state.history.length));

    dom.btnAnalyzeAll.addEventListener('click', analyzeWholeGame);
    dom.btnCancelAnalysis.addEventListener('click', cancelFullAnalysis);

    dom.moveList.addEventListener('click', (event) => {
      const btn = event.target.closest('.san[data-ply]');
      if (!btn) return;
      goTo(Number(btn.dataset.ply));
    });

    dom.evalChart.addEventListener('click', onChartClick);

    dom.btnImportPgn.addEventListener('click', () => importPgn(dom.pgnText.value));
    dom.btnCopyPgn.addEventListener('click', () => copyText(buildPgn()));
    dom.btnDownloadPgn.addEventListener('click', downloadPgn);

    dom.btnLoadFen.addEventListener('click', () => loadFen(dom.fenInput.value));
    dom.fenInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') loadFen(dom.fenInput.value);
    });
    dom.btnCopyFen.addEventListener('click', () => copyText(currentFen()));

    dom.promoGrid.addEventListener('click', (event) => {
      const btn = event.target.closest('.promo-btn');
      if (btn) choosePromotion(btn.dataset.piece);
    });
    dom.btnPromoCancel.addEventListener('click', closePromotion);
    dom.promotionModal.addEventListener('click', (event) => {
      if (event.target === dom.promotionModal) closePromotion();
    });

    dom.board.addEventListener('pointerdown', onBoardPointerDown);
    dom.board.addEventListener('pointermove', onBoardPointerMove);
    dom.board.addEventListener('pointerup', onBoardPointerUp);
    dom.board.addEventListener('pointercancel', cancelDrag);
    dom.board.addEventListener('lostpointercapture', () => {
      if (state.drag) cancelDrag();
    });

    document.addEventListener('keydown', onKeyDown);

    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(renderChart, 140);
    });

    window.addEventListener('error', (event) => {
      reportError(event.error || event.message);
    });
    window.addEventListener('unhandledrejection', (event) => {
      reportError(event.reason);
    });
  }

  /* ------------------------------------------------------------
     Движок: статус, инициализация
     ------------------------------------------------------------ */

  function setEngineStatus(kind, text) {
    if (!dom.engineDot) return;
    dom.engineDot.className = 'dot ' + kind;
    dom.engineStatusText.textContent = text;
  }

  function initEngine() {
    setEngineStatus('loading', 'Загрузка движка…');
    Engine.onStatus((kind) => {
      if (kind === 'ready') setEngineStatus('ok', 'Движок готов');
      if (kind === 'error') setEngineStatus('error', 'Движок недоступен');
    });

    Engine.init().then(() => {
      setEngineStatus('ok', 'Движок готов');
      if (state.mode === 'analyze') scheduleLiveAnalysis();
      else maybeEngineMove();
    }).catch((err) => {
      setEngineStatus('error', 'Движок недоступен');
      reportError(err);
      toast('Не удалось запустить Stockfish: ' + err.message, 'error');
    });
  }

  /* ------------------------------------------------------------
     Новая партия, режим, цвет
     ------------------------------------------------------------ */

  function newGame(options = {}) {
    cancelEngineTurn();
    Engine.newGame();
    closePromotion();
    cancelDrag();
    resetFullAnalysis(true);

    state.baseFen = START_FEN;
    state.game = new Chess();
    state.fens = [START_FEN];
    state.history = [];
    state.viewPly = 0;
    state.gameOver = false;
    state.result = null;
    state.resultFromHeader = null;
    state.resultText = '';
    state.selected = null;
    state.legal = [];
    state.wasSelected = false;
    state.live = emptyLive();
    state.liveCache.clear();
    liveToken++;
    clearTimeout(liveTimer);

    if (state.mode === 'play') {
      state.playerColor = state.colorChoice === 'random'
        ? (Math.random() < 0.5 ? 'w' : 'b')
        : state.colorChoice;
      state.orientation = state.playerColor;
      state.names = state.playerColor === 'w'
        ? { White: 'Игрок', Black: 'Stockfish 19 Lite' }
        : { White: 'Stockfish 19 Lite', Black: 'Игрок' };
    } else {
      state.names = { White: 'Белые', Black: 'Чёрные' };
    }

    updateSettingsUI();
    renderAll();

    if (!options.silent) {
      if (state.mode === 'play') {
        toast('Новая партия. Вы играете ' + (state.playerColor === 'w' ? 'белыми' : 'чёрными'));
      } else {
        toast('Новая партия');
      }
    }

    if (state.mode === 'analyze') scheduleLiveAnalysis();
    else maybeEngineMove();
  }

  function setMode(mode) {
    if (mode !== 'play' && mode !== 'analyze') return;
    if (state.mode === mode) {
      renderAll();
      return;
    }

    state.mode = mode;
    document.body.classList.toggle('mode-analyze', mode === 'analyze');
    dom.modeBtns.forEach((btn) => btn.classList.toggle('active', btn.dataset.mode === mode));

    if (mode === 'play') {
      if (state.full && state.full.running) resetFullAnalysis(true);
      liveToken++;
      clearTimeout(liveTimer);
      state.live = emptyLive();
      cancelEngineTurn();
      renderAll();
      maybeEngineMove();
    } else {
      cancelEngineTurn();
      renderAll();
      scheduleLiveAnalysis();
    }
  }

  function applyColorChoice(choice) {
    state.colorChoice = choice;
    updateSettingsUI();

    if (state.mode !== 'play') {
      if (state.history.length) toast('Цвет применится в новой партии');
      return;
    }

    if (state.history.length === 0) {
      cancelEngineTurn();
      state.playerColor = choice === 'random'
        ? (Math.random() < 0.5 ? 'w' : 'b')
        : choice;
      state.orientation = state.playerColor;
      state.names = state.playerColor === 'w'
        ? { White: 'Игрок', Black: 'Stockfish 19 Lite' }
        : { White: 'Stockfish 19 Lite', Black: 'Игрок' };
      updateSettingsUI();
      renderAll();
      if (state.playerColor === 'b') maybeEngineMove();
    } else {
      toast('Цвет применится при новой партии');
    }
  }

  function setLimitMode(mode) {
    if (mode !== 'time' && mode !== 'depth') return;
    state.limitMode = mode;
    updateSettingsUI();
  }

  function updateSettingsUI() {
    dom.skillRange.value = String(state.skill);
    dom.skillValue.textContent = state.skill + ' / 20';

    const byDepth = state.limitMode === 'depth';
    dom.limitLabel.textContent = byDepth ? 'Глубина поиска' : 'Время на ход';
    dom.timeRange.min = byDepth ? '1' : '100';
    dom.timeRange.max = byDepth ? '20' : '3000';
    dom.timeRange.step = byDepth ? '1' : '100';
    dom.timeRange.value = String(byDepth ? state.depth : state.moveTime);
    dom.timeValue.textContent = byDepth
      ? state.depth + ' полуходов'
      : (state.moveTime / 1000).toFixed(1).replace('.', ',') + ' с';
    dom.limitMin.textContent = 'Быстрее';
    dom.limitMax.textContent = 'Сильнее';
    dom.limitBtns.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.limit === state.limitMode);
    });

    const hint = SKILL_HINTS.find(([a, b]) => state.skill >= a && state.skill <= b);
    dom.skillHint.textContent = hint ? hint[2] : '';

    dom.colorBtns.forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.color === state.colorChoice);
    });

    if (state.mode === 'play') {
      dom.colorCaption.textContent = state.playerColor === 'w' ? 'белые' : 'чёрные';
      if (state.colorChoice === 'random' && state.history.length === 0) {
        dom.colorCaption.textContent = 'случайно';
      }
    } else {
      dom.colorCaption.textContent = state.colorChoice === 'random'
        ? 'случайно'
        : (state.colorChoice === 'w' ? 'белые' : 'чёрные');
    }
  }

  function flipBoard() {
    state.orientation = state.orientation === 'w' ? 'b' : 'w';
    state.selected = null;
    state.legal = [];
    renderBoard();
  }

  /* ------------------------------------------------------------
     Ходы
     ------------------------------------------------------------ */

  function canSelectPiece(piece) {
    if (!piece) return false;
    if (state.gameOver && state.mode !== 'analyze') return false;
    if (state.viewPly !== state.history.length) return false;
    if (piece.color !== state.game.turn()) return false;
    if (state.mode === 'play') {
      if (state.engineThinking) return false;
      if (piece.color !== state.playerColor) return false;
    }
    return true;
  }

  function clearSelection() {
    state.selected = null;
    state.legal = [];
  }

  function tryMove(from, to) {
    const piece = state.game.get(from);
    if (!piece) return false;
    const promotionRank = piece.color === 'w' ? '8' : '1';
    if (piece.type === 'p' && to[1] === promotionRank) {
      openPromotion(from, to, piece.color);
      return true;
    }
    return commitMove({ from, to });
  }

  function commitMove(move, options = {}) {
    if (state.viewPly !== state.history.length) {
      toast('Вернитесь к последнему ходу, чтобы играть');
      return false;
    }

    const before = state.game.fen();
    let made = null;
    try {
      made = state.game.move(move);
    } catch (err) {
      made = null;
    }
    if (!made) {
      toast('Так ходить нельзя', 'error');
      return false;
    }

    state.history.push({
      san: made.san,
      uci: made.from + made.to + (made.promotion || ''),
      from: made.from,
      to: made.to,
      promotion: made.promotion || null,
      color: made.color,
      fenBefore: before,
      fenAfter: state.game.fen(),
    });
    state.fens.push(state.game.fen());
    state.viewPly = state.history.length;
    state.selected = null;
    state.legal = [];
    state.resultFromHeader = null;

    resetFullAnalysis(true);
    evaluateGameEnd();
    renderAll();

    if (!state.gameOver) {
      if (state.mode === 'play' && state.game.turn() !== state.playerColor) {
        maybeEngineMove();
      } else if (state.mode === 'analyze') {
        scheduleLiveAnalysis();
      }
    }

    return true;
  }

  function maybeEngineMove() {
    if (state.mode !== 'play' || state.gameOver) return;
    if (state.viewPly !== state.history.length) return;
    if (state.game.turn() === state.playerColor) return;
    if (state.engineThinking) return;
    if (!Engine.isReady()) {
      state.pendingEngine = true;
      return;
    }

    const token = ++state.engineToken;
    state.engineThinking = true;
    state.pendingEngine = false;
    clearSelection();
    renderAll();

    const search = state.limitMode === 'depth'
      ? { depth: state.depth, timeout: Math.max(8000, state.depth * 1500) }
      : { depth: 18, movetime: state.moveTime, timeout: Math.max(7000, state.moveTime + 6000) };

    Engine.analyze(state.game.fen(), {
      ...search,
      multiPV: 1,
      skill: state.skill,
    }).then((res) => {
      if (token !== state.engineToken || state.mode !== 'play') return;
      state.engineThinking = false;
      state.pendingEngine = false;

      if (!res.bestmove) {
        evaluateGameEnd();
        renderAll();
        return;
      }
      commitMove(parseUci(res.bestmove), { byEngine: true });
    }).catch((err) => {
      console.error(err);
      if (token === state.engineToken) {
        toast('Ошибка движка: ' + err.message, 'error');
      }
    }).finally(() => {
      if (token === state.engineToken) {
        state.engineThinking = false;
        renderAll();
      }
    });
  }

  function cancelEngineTurn() {
    state.engineToken++;
    state.engineThinking = false;
    state.pendingEngine = false;
    Engine.stop();
  }

  function evaluateGameEnd() {
    const chess = state.game;
    let end = null;

    try {
      if (chess.in_checkmate()) {
        end = chess.turn() === 'w'
          ? { result: '0-1', text: 'Мат. Победа чёрных' }
          : { result: '1-0', text: 'Мат. Победа белых' };
      } else if (chess.in_stalemate()) {
        end = { result: '1/2-1/2', text: 'Пат. Ничья' };
      } else if (chess.insufficient_material()) {
        end = { result: '1/2-1/2', text: 'Ничья: недостаточно материала' };
      } else if (chess.in_threefold_repetition()) {
        end = { result: '1/2-1/2', text: 'Ничья: троекратное повторение' };
      } else if (chess.in_draw()) {
        end = { result: '1/2-1/2', text: 'Ничья по правилу 50 ходов' };
      }
    } catch (err) {
      console.error(err);
    }

    if (end) {
      state.gameOver = true;
      state.result = end.result;
      state.resultText = end.text;
      state.resultFromHeader = null;
      return;
    }

    if (state.resultFromHeader) {
      state.gameOver = true;
      state.result = state.resultFromHeader;
      state.resultText = 'Результат по PGN: ' + formatResult(state.resultFromHeader);
      return;
    }

    state.gameOver = false;
    state.result = null;
    state.resultText = '';
  }

  /* ------------------------------------------------------------
     Навигация
     ------------------------------------------------------------ */

  function goTo(ply) {
    const target = clamp(Number(ply) || 0, 0, state.history.length);
    if (target === state.viewPly) return;

    state.viewPly = target;
    clearSelection();
    state.live = emptyLive();
    liveToken++;
    clearTimeout(liveTimer);
    renderAll();
    if (state.mode === 'analyze') scheduleLiveAnalysis();
    else if (target === state.history.length) maybeEngineMove();
  }

  /* ------------------------------------------------------------
     Отрисовка доски
     ------------------------------------------------------------ */

  function renderBoard() {
    if (!dom.board) return;

    const fen = currentFen();
    const chess = viewChess();
    const board = chess.board();
    const last = state.viewPly > 0 ? state.history[state.viewPly - 1] : null;
    const arrows = currentArrowData();
    const parts = [];

    parts.push(
      '<defs>' +
        '<radialGradient id="checkGrad" cx="50%" cy="50%" r="52%">' +
          '<stop offset="0%" stop-color="#ff6a55" stop-opacity="0.92"/>' +
          '<stop offset="58%" stop-color="#e23c2b" stop-opacity="0.62"/>' +
          '<stop offset="100%" stop-color="#e23c2b" stop-opacity="0"/>' +
        '</radialGradient>' +
      '</defs>'
    );

    // Клетки
    for (let ry = 0; ry < 8; ry++) {
      for (let fx = 0; fx < 8; fx++) {
        const square = squareFromView(fx, ry);
        const light = isLightSquare(square);
        parts.push(
          `<rect x="${fx * 100}" y="${ry * 100}" width="100" height="100" class="${light ? 'sq-light' : 'sq-dark'}"/>`
        );
      }
    }

    // Подсветка последнего хода
    if (last) {
      for (const square of [last.from, last.to]) {
        const c = coordsOf(square);
        parts.push(`<rect x="${c.fx * 100}" y="${c.ry * 100}" width="100" height="100" class="hl-last"/>`);
      }
    }

    // Выделенная фигура
    if (state.selected) {
      const c = coordsOf(state.selected);
      parts.push(`<rect x="${c.fx * 100}" y="${c.ry * 100}" width="100" height="100" class="hl-sel"/>`);
    }

    // Шах
    let inCheck = false;
    try {
      inCheck = chess.in_check();
    } catch (err) {
      inCheck = false;
    }
    if (inCheck) {
      const kingSquare = findKing(chess, chess.turn());
      if (kingSquare) {
        const c = coordsOf(kingSquare);
        parts.push(`<rect x="${c.fx * 100}" y="${c.ry * 100}" width="100" height="100" class="hl-check"/>`);
      }
    }

    // Координаты
    for (let fx = 0; fx < 8; fx++) {
      const square = squareFromView(fx, 7);
      parts.push(
        `<text x="${fx * 100 + 91}" y="795" text-anchor="end" class="coord ${isLightSquare(square) ? 'on-light' : 'on-dark'}">${square[0]}</text>`
      );
    }
    for (let ry = 0; ry < 8; ry++) {
      const square = squareFromView(0, ry);
      parts.push(
        `<text x="9" y="${ry * 100 + 24}" class="coord ${isLightSquare(square) ? 'on-light' : 'on-dark'}">${square[1]}</text>`
      );
    }

    // Фигуры
    for (let rowIdx = 0; rowIdx < board.length; rowIdx++) {
      for (let fileIdx = 0; fileIdx < 8; fileIdx++) {
        const piece = board[rowIdx][fileIdx];
        if (!piece) continue;
        const square = String.fromCharCode(97 + fileIdx) + (8 - rowIdx);
        const c = coordsOf(square);
        const hidden = state.dragHidden === square ? ' is-hidden' : '';
        parts.push(
          `<g class="piece ${piece.color === 'w' ? 'white' : 'black'}${hidden}" data-square="${square}" transform="translate(${c.fx * 100},${c.ry * 100})">` +
            `<use href="#pc-${piece.type}" x="5" y="5" width="90" height="90"/>` +
          '</g>'
        );
      }
    }

    // Маркеры легальных ходов
    if (state.legal.length) {
      const targets = new Map();
      for (const move of state.legal) {
        const capture = move.flags.includes('c') || move.flags.includes('e');
        if (!targets.has(move.to) || capture) targets.set(move.to, capture);
      }
      for (const [square, capture] of targets) {
        const c = coordsOf(square);
        if (capture) {
          parts.push(`<circle cx="${c.cx}" cy="${c.cy}" r="43" class="ring"/>`);
        } else {
          parts.push(`<circle cx="${c.cx}" cy="${c.cy}" r="13" class="dot"/>`);
        }
      }
    }

    // Подсветка цели при перетаскивании
    if (state.dragTarget) {
      const c = coordsOf(state.dragTarget);
      parts.push(`<rect x="${c.fx * 100 + 3}" y="${c.ry * 100 + 3}" width="94" height="94" rx="8" class="hl-drop"/>`);
    }

    // Стрелки анализа
    if (arrows.length) {
      for (const arrow of arrows) {
        parts.push(arrowSvg(arrow.uci, arrow.color, arrow.width, arrow.opacity));
      }
    }

    dom.board.innerHTML = parts.join('');
    dom.board.classList.toggle('is-thinking', state.engineThinking);
    dom.board.classList.toggle(
      'can-move',
      state.viewPly === state.history.length && (!state.gameOver || state.mode === 'analyze')
    );
  }

  function arrowSvg(uci, color, width, opacity) {
    if (!uci || uci.length < 4) return '';
    const from = uci.slice(0, 2);
    const to = uci.slice(2, 4);
    if (!/^[a-h][1-8]$/.test(from) || !/^[a-h][1-8]$/.test(to)) return '';

    const a = coordsOf(from);
    const b = coordsOf(to);
    let dx = b.cx - a.cx;
    let dy = b.cy - a.cy;
    const len = Math.hypot(dx, dy);
    if (!len) return '';
    const ux = dx / len;
    const uy = dy / len;

    const startX = a.cx + ux * 26;
    const startY = a.cy + uy * 26;
    const tipX = b.cx - ux * 10;
    const tipY = b.cy - uy * 10;
    const headLen = Math.min(42, len * 0.5);
    const headW = width * 2.6;
    const baseX = tipX - ux * headLen;
    const baseY = tipY - uy * headLen;
    const px = -uy;
    const py = ux;

    const p1 = `${(baseX + px * headW / 2).toFixed(1)},${(baseY + py * headW / 2).toFixed(1)}`;
    const p2 = `${(baseX - px * headW / 2).toFixed(1)},${(baseY - py * headW / 2).toFixed(1)}`;

    return (
      `<g class="arrow" opacity="${opacity}">` +
        `<line x1="${startX.toFixed(1)}" y1="${startY.toFixed(1)}" x2="${(baseX + ux * 2).toFixed(1)}" y2="${(baseY + uy * 2).toFixed(1)}" stroke="${color}" stroke-width="${width}" stroke-linecap="round"/>` +
        `<polygon points="${tipX.toFixed(1)},${tipY.toFixed(1)} ${p1} ${p2}" fill="${color}"/>` +
      '</g>'
    );
  }

  function currentArrowData() {
    if (state.mode !== 'analyze') return [];
    const fen = currentFen();

    if (state.live.fen === fen && state.live.lines.length) {
      return state.live.lines.slice(0, LIVE_MULTIPV).map((line, index) => ({
        uci: line.pv && line.pv[0],
        ...ARROW_STYLES[index % ARROW_STYLES.length],
      })).filter((a) => a.uci);
    }

    if (state.full && state.full.evals && state.full.evals[state.viewPly]) {
      const best = state.full.evals[state.viewPly].bestmove;
      if (best) return [{ uci: best, ...ARROW_STYLES[0] }];
    }

    return [];
  }

  /* ------------------------------------------------------------
     Отрисовка интерфейса
     ------------------------------------------------------------ */

  function renderAll() {
    renderBoard();
    renderMoves();
    renderStatus();
    renderEvalBar();
    renderChart();
    updateNavButtons();
    updateFields();
    updateResultBadge();
  }

  function renderMoves() {
    if (!state.history.length) {
      dom.moveList.innerHTML = '<div class="moves-empty">Ходов пока нет.<br>Сделайте ход на доске.</div>';
      return;
    }

    const rows = new Map();
    state.history.forEach((move, index) => {
      const full = Number((move.fenBefore.split(' ')[5] || '1'));
      let row = rows.get(full);
      if (!row) {
        row = { num: full, w: null, b: null };
        rows.set(full, row);
      }
      row[move.color] = { move, ply: index + 1 };
    });

    const html = [];
    for (const row of rows.values()) {
      html.push(
        '<div class="move-row">' +
          `<span class="movenum">${row.num}.</span>` +
          moveCell(row.w) +
          moveCell(row.b) +
        '</div>'
      );
    }
    dom.moveList.innerHTML = html.join('');

    const current = dom.moveList.querySelector('.san.current');
    if (current) {
      const top = current.offsetTop;
      const bottom = top + current.offsetHeight;
      if (top < dom.moveList.scrollTop) {
        dom.moveList.scrollTop = Math.max(0, top - 6);
      } else if (bottom > dom.moveList.scrollTop + dom.moveList.clientHeight) {
        dom.moveList.scrollTop = bottom - dom.moveList.clientHeight + 6;
      }
    }
  }

  function moveCell(cell) {
    if (!cell) return '<span class="san empty" aria-hidden="true"></span>';

    const { move, ply } = cell;
    const info = state.full && state.full.moves ? state.full.moves[ply - 1] : null;
    const meta = info ? MARK_INFO[info.cls] : null;
    const evalAfter = state.full && state.full.evals ? state.full.evals[ply] : null;
    const showEval = !!(evalAfter && evalAfter.score && state.full && state.full.moves);
    const current = ply === state.viewPly ? ' current' : '';

    let title = '';
    if (meta) {
      title = ' title="' + esc(meta.label + (info ? ' · CPL ' + info.cpl : '')) + '"';
    }

    return (
      `<button type="button" class="san${current}" data-ply="${ply}"${title}>` +
        `<span>${esc(move.san)}</span>` +
        (meta ? `<span class="mark ${info.cls}">${meta.sym}</span>` : '') +
        (showEval ? `<span class="move-eval">${esc(evalTextShort(evalAfter.score))}</span>` : '') +
      '</button>'
    );
  }

  function renderStatus() {
    const atTip = state.viewPly === state.history.length;
    const turn = state.game.turn();
    let html = '';

    if (state.gameOver) {
      html = `<strong>${esc(state.resultText || 'Партия завершена')}</strong>`;
    } else if (state.engineThinking) {
      html = '<span class="thinking-spinner"></span><strong>Stockfish думает…</strong>';
    } else if (!atTip) {
      html =
        '<span class="state-badge">Просмотр</span>' +
        ` Ход <strong>${state.viewPly}</strong> из <strong>${state.history.length}</strong>`;
    } else {
      html =
        `<span class="turn-dot ${turn === 'b' ? 'black' : ''}"></span>` +
        ` Ход <strong>${turn === 'w' ? 'белых' : 'чёрных'}</strong>`;

      if (state.mode === 'play') {
        if (!Engine.isReady()) {
          html += ' <span class="muted">· движок загружается</span>';
        } else {
          html += ' <span class="muted">· вы играете ' + (state.playerColor === 'w' ? 'белыми' : 'чёрными') + '</span>';
        }
      }

      let check = false;
      try {
        check = state.game.in_check();
      } catch (err) {
        check = false;
      }
      if (check) html += ' <span class="state-badge">Шах!</span>';
    }

    dom.statusLine.innerHTML = html;
  }

  function renderEvalBar() {
    let score = null;

    if (state.mode === 'analyze') {
      const fen = currentFen();
      if (state.live.fen === fen && state.live.score) {
        score = state.live.score;
      } else if (state.full && state.full.evals && state.full.evals[state.viewPly]) {
        score = state.full.evals[state.viewPly].score;
      }
      if (!score) {
        const terminal = terminalScore(fen);
        if (terminal) score = terminal;
      }
    }

    if (!score) {
      dom.evalWhite.style.height = '50%';
      dom.evalScore.textContent = '—';
      return;
    }

    dom.evalWhite.style.height = (whiteProbability(score) * 100).toFixed(2) + '%';
    dom.evalScore.textContent = evalText(score);
  }

  function updateNavButtons() {
    const atStart = state.viewPly === 0;
    const atEnd = state.viewPly === state.history.length;
    dom.btnStart.disabled = atStart;
    dom.btnPrev.disabled = atStart;
    dom.btnNext.disabled = atEnd;
    dom.btnEnd.disabled = atEnd;
    dom.plyInfo.textContent = state.viewPly + ' / ' + state.history.length;
  }

  function updateResultBadge() {
    if (state.gameOver && state.result) {
      dom.resultBadge.hidden = false;
      dom.resultBadge.textContent = formatResult(state.result);
    } else {
      dom.resultBadge.hidden = true;
      dom.resultBadge.textContent = '';
    }
  }

  function updateFields() {
    if (dom.fenInput && document.activeElement !== dom.fenInput) {
      dom.fenInput.value = currentFen();
    }
    if (dom.pgnText && document.activeElement !== dom.pgnText) {
      dom.pgnText.value = buildPgn();
    }
  }

  /* ------------------------------------------------------------
     Live-анализ текущей позиции
     ------------------------------------------------------------ */

  function scheduleLiveAnalysis() {
    if (state.mode !== 'analyze') return;
    if (state.full && state.full.running) return;
    if (!Engine.isReady()) return;

    const token = ++liveToken;
    clearTimeout(liveTimer);
    const fen = currentFen();

    liveTimer = setTimeout(() => {
      runLiveAnalysis(fen, token);
    }, 180);
  }

  function runLiveAnalysis(fen, token) {
    if (token !== liveToken || state.mode !== 'analyze' || fen !== currentFen()) return;
    if (state.full && state.full.running) return;

    const cacheKey = fen + '|' + ANALYSIS_DEPTH + '|' + LIVE_MULTIPV;
    const cached = state.liveCache.get(cacheKey);
    if (cached) {
      applyLiveResult(cached, fen, token);
      return;
    }

    Engine.analyze(fen, {
      depth: ANALYSIS_DEPTH,
      multiPV: LIVE_MULTIPV,
      skill: 20,
      timeout: 22000,
      onInfo: (partial) => {
        if (token !== liveToken || fen !== currentFen()) return;
        const score = scoreWhiteFromResult(partial);
        if (!score) return;
        state.live.fen = fen;
        state.live.score = score;
        state.live.depth = partial.lines[0] ? partial.lines[0].depth : 0;
        renderEvalBar();
      },
    }).then((result) => {
      if (token !== liveToken || fen !== currentFen()) return;
      state.liveCache.set(cacheKey, result);
      if (state.liveCache.size > 140) {
        const first = state.liveCache.keys().next().value;
        state.liveCache.delete(first);
      }
      applyLiveResult(result, fen, token);
    }).catch((err) => {
      console.error(err);
    });
  }

  function applyLiveResult(result, fen, token) {
    if (token !== liveToken || fen !== currentFen()) return;
    const score = scoreWhiteFromResult(result);
    if (!score) return;

    state.live.fen = fen;
    state.live.score = score;
    state.live.lines = result.lines || [];
    state.live.bestmove = result.bestmove || null;
    state.live.depth = result.lines[0] ? result.lines[0].depth : 0;

    renderEvalBar();
    renderBoard();
  }

  /* ------------------------------------------------------------
     Полный анализ партии
     ------------------------------------------------------------ */

  function terminalScore(fen) {
    let chess;
    try {
      chess = makeChess(fen);
    } catch (err) {
      return null;
    }
    try {
      if (chess.in_checkmate()) {
        return { cp: chess.turn() === 'w' ? -MATE_CP : MATE_CP, mate: null };
      }
      if (chess.in_draw()) {
        return { cp: 0, mate: null };
      }
    } catch (err) {
      return null;
    }
    return null;
  }

  async function analyzeWholeGame() {
    if (!Engine.isReady()) {
      toast('Движок ещё загружается — подождите пару секунд', 'error');
      return;
    }
    if (!state.history.length) {
      toast('Сначала сделайте хотя бы один ход');
      return;
    }
    if (state.full && state.full.running) return;

    if (state.mode !== 'analyze') setMode('analyze');
    liveToken++;
    clearTimeout(liveTimer);

    const fens = [...state.fens];
    const job = {
      running: true,
      cancelled: false,
      failed: false,
      total: fens.length,
      progress: 0,
      evals: [],
      moves: [],
      accuracy: null,
    };
    state.full = job;

    dom.btnAnalyzeAll.disabled = true;
    dom.btnAnalyzeAll.textContent = 'Анализ…';
    dom.analysisProgress.hidden = false;
    dom.analysisLabel.textContent = 'Анализ позиции 0 из ' + job.total;
    dom.analysisBar.style.width = '0%';
    dom.btnCancelAnalysis.hidden = false;
    dom.accuracyCards.hidden = true;
    dom.markLegend.hidden = true;
    renderMoves();
    renderChart();

    try {
      for (let i = 0; i < fens.length; i++) {
        if (job.cancelled || state.full !== job) break;

        const fen = fens[i];
        const terminal = terminalScore(fen);
        let entry;

        if (terminal) {
          entry = { score: terminal, bestmove: null, line: [] };
        } else {
          const result = await Engine.analyze(fen, {
            depth: ANALYSIS_DEPTH,
            multiPV: 1,
            skill: 20,
            timeout: 22000,
          });
          if (job.cancelled || state.full !== job) break;

          const score = scoreWhiteFromResult(result) || { cp: 0, mate: null };
          entry = {
            score,
            bestmove: result.bestmove || null,
            line: result.lines[0] ? result.lines[0].pv.slice(0, 8) : [],
          };
        }

        job.evals.push(entry);
        job.progress = i + 1;

        if (job.cancelled || state.full !== job) break;

        updateAnalysisProgress(job);
        renderChart();
      }

      if (!job.cancelled && !job.failed && state.full === job && job.evals.length === fens.length) {
        computeFullAnalysis(job);
        renderAccuracy(job);
        dom.accuracyCards.hidden = false;
        dom.markLegend.hidden = false;
        renderMoves();
        toast('Анализ партии завершён');
      }
    } catch (err) {
      job.failed = true;
      console.error(err);
      toast('Ошибка анализа: ' + err.message, 'error');
    } finally {
      job.running = false;
      if (state.full === job) {
        if (job.cancelled || job.failed) {
          state.full = null;
          dom.accuracyCards.hidden = true;
          dom.markLegend.hidden = true;
          dom.evalChart.innerHTML = '';
          if (job.cancelled) toast('Анализ отменён');
        }
        dom.analysisProgress.hidden = true;
        dom.btnCancelAnalysis.hidden = false;
        dom.btnAnalyzeAll.disabled = false;
        dom.btnAnalyzeAll.textContent = 'Анализировать всю партию';
        renderAll();
        scheduleLiveAnalysis();
      }
    }
  }

  function updateAnalysisProgress(job) {
    const pct = job.total ? Math.round((job.progress / job.total) * 100) : 0;
    dom.analysisBar.style.width = pct + '%';
    dom.analysisLabel.textContent = 'Анализ позиции ' + job.progress + ' из ' + job.total + ' · ' + pct + '%';
  }

  function cancelFullAnalysis() {
    const job = state.full;
    if (!job || !job.running) return;
    job.cancelled = true;
    dom.btnCancelAnalysis.hidden = true;
    dom.analysisLabel.textContent = 'Останавливаем…';
    Engine.stop();
  }

  function computeFullAnalysis(job) {
    const moves = state.history.map((move, index) => {
      const before = job.evals[index] ? job.evals[index].score : { cp: 0, mate: null };
      const after = job.evals[index + 1] ? job.evals[index + 1].score : before;
      const beforeCp = scoreToCp(before);
      const afterCp = scoreToCp(after);
      const beforePov = move.color === 'w' ? beforeCp : -beforeCp;
      const afterPov = move.color === 'w' ? afterCp : -afterCp;
      const cpl = Math.round(Math.min(1000, Math.max(0, beforePov - afterPov)));
      const engineBest = job.evals[index] ? job.evals[index].bestmove : null;
      const isBest = engineBest ? sameUci(engineBest, move.uci) : false;
      const cls = classifyMove(cpl, isBest);
      const accuracy = moveAccuracy(beforePov, afterPov);

      return {
        cpl,
        cls,
        isBest,
        accuracy,
        evalWhite: afterCp,
        evalBeforeWhite: beforeCp,
      };
    });

    job.moves = moves;

    const stats = {};
    for (const color of ['w', 'b']) {
      const sideMoves = moves.filter((_, index) => state.history[index].color === color);
      stats[color] = {
        accuracy: avg(sideMoves.map((m) => m.accuracy)),
        acpl: avg(sideMoves.map((m) => m.cpl)),
        count: sideMoves.length,
      };
    }
    job.accuracy = stats;
  }

  function renderAccuracy(job) {
    if (!job || !job.accuracy) {
      dom.accuracyCards.hidden = true;
      return;
    }
    const fmtAcc = (value) => value == null ? '—' : value.toFixed(1) + '%';
    const fmtAcpl = (value) => value == null ? '—' : Math.round(value);
    const w = job.accuracy.w;
    const b = job.accuracy.b;

    dom.accuracyCards.innerHTML =
      '<div class="acc-card">' +
        '<div class="acc-top"><span class="acc-dot"></span>Белые</div>' +
        `<div class="acc-value">${fmtAcc(w.accuracy)}</div>` +
        `<div class="acc-sub">ACPL ${fmtAcpl(w.acpl)} · ${w.count} ход.</div>` +
      '</div>' +
      '<div class="acc-card">' +
        '<div class="acc-top"><span class="acc-dot black"></span>Чёрные</div>' +
        `<div class="acc-value">${fmtAcc(b.accuracy)}</div>` +
        `<div class="acc-sub">ACPL ${fmtAcpl(b.acpl)} · ${b.count} ход.</div>` +
      '</div>';

    dom.accuracyCards.hidden = false;
  }

  function resetFullAnalysis(stopSearch) {
    const job = state.full;
    if (job && job.running) {
      job.cancelled = true;
      if (stopSearch) Engine.stop();
    }
    state.full = null;
    if (!dom.accuracyCards) return;
    dom.accuracyCards.hidden = true;
    dom.accuracyCards.innerHTML = '';
    dom.markLegend.hidden = true;
    dom.chartWrap.hidden = true;
    dom.evalChart.innerHTML = '';
    dom.analysisProgress.hidden = true;
    dom.btnCancelAnalysis.hidden = false;
    dom.btnAnalyzeAll.disabled = false;
    dom.btnAnalyzeAll.textContent = 'Анализировать всю партию';
  }

  /* ------------------------------------------------------------
     График оценки
     ------------------------------------------------------------ */

  function renderChart() {
    if (state.mode !== 'analyze' || !state.full || !state.full.evals || state.full.evals.length < 2) {
      dom.chartWrap.hidden = true;
      dom.evalChart.innerHTML = '';
      return;
    }

    const job = state.full;
    dom.chartWrap.hidden = false;

    const W = Math.max(280, Math.round(dom.evalChart.clientWidth || 700));
    const H = 130;
    const L = 22;
    const R = 12;
    const T = 12;
    const B = 18;
    const innerW = W - L - R;
    const innerH = H - T - B;
    const total = Math.max(2, job.total || job.evals.length);
    const maxIndex = total - 1;

    dom.evalChart.setAttribute('viewBox', '0 0 ' + W + ' ' + H);

    const xFor = (i) => L + (i / maxIndex) * innerW;
    const yFor = (cp) => T + (1 - (clamp(cp, -800, 800) + 800) / 1600) * innerH;
    const zeroY = yFor(0);

    const points = job.evals.map((entry, index) => ({
      x: xFor(index),
      y: yFor(scoreToCp(entry.score)),
      index,
    }));

    let line = '';
    points.forEach((p, i) => {
      line += (i ? 'L' : 'M') + p.x.toFixed(1) + ' ' + p.y.toFixed(1) + ' ';
    });

    let area = 'M' + points[0].x.toFixed(1) + ' ' + zeroY.toFixed(1) + ' ';
    points.forEach((p) => {
      area += 'L' + p.x.toFixed(1) + ' ' + p.y.toFixed(1) + ' ';
    });
    area += 'L' + points[points.length - 1].x.toFixed(1) + ' ' + zeroY.toFixed(1) + ' Z';

    const parts = [];
    parts.push(
      '<defs>' +
        '<linearGradient id="chartAreaFill" x1="0" y1="0" x2="0" y2="1">' +
          '<stop offset="0%" stop-color="#e9e6e0" stop-opacity="0.16"/>' +
          '<stop offset="100%" stop-color="#e9e6e0" stop-opacity="0.015"/>' +
        '</linearGradient>' +
      '</defs>'
    );
    parts.push(`<path d="${area}" fill="url(#chartAreaFill)" stroke="none"/>`);
    parts.push(`<line x1="${L}" y1="${zeroY.toFixed(1)}" x2="${W - R}" y2="${zeroY.toFixed(1)}" stroke="#4a4741" stroke-width="1" stroke-dasharray="3 3"/>`);
    parts.push(`<path d="${line}" fill="none" stroke="#e9e6e0" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`);

    if (total <= 110) {
      for (const p of points) {
        parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="2.5" fill="#c9c4b9"/>`);
      }
    }

    if (state.viewPly <= maxIndex) {
      const x = xFor(state.viewPly);
      const entry = job.evals[state.viewPly];
      if (entry) {
        const y = yFor(scoreToCp(entry.score));
        parts.push(`<line x1="${x.toFixed(1)}" y1="${T}" x2="${x.toFixed(1)}" y2="${H - B}" stroke="#95bb4a" stroke-width="1.5" opacity="0.8"/>`);
        parts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="#95bb4a" stroke="#1a1918" stroke-width="1.5"/>`);
      }
    }

    parts.push(`<text x="3" y="${T + 4}" fill="#7d7972" font-size="9" font-family="monospace">+8</text>`);
    parts.push(`<text x="3" y="${(zeroY + 3).toFixed(1)}" fill="#7d7972" font-size="9" font-family="monospace">0</text>`);
    parts.push(`<text x="3" y="${T + innerH}" fill="#7d7972" font-size="9" font-family="monospace">−8</text>`);

    dom.evalChart.innerHTML = parts.join('');
  }

  function onChartClick(event) {
    if (!state.full || !state.full.evals || state.full.evals.length < 2) return;
    const rect = dom.evalChart.getBoundingClientRect();
    if (!rect.width) return;

    const job = state.full;
    const total = Math.max(2, job.total || job.evals.length);
    const L = 22;
    const R = 12;
    const innerW = Math.max(1, rect.width - L - R);
    const x = event.clientX - rect.left - L;
    const fraction = clamp(x / innerW, 0, 1);
    const ply = Math.round(fraction * (total - 1));
    goTo(ply);
  }

  /* ------------------------------------------------------------
     PGN и FEN
     ------------------------------------------------------------ */

  function buildPgn() {
    const result = state.result || state.resultFromHeader || '*';
    const date = new Date().toISOString().slice(0, 10).replace(/-/g, '.');
    const headers = [
      ['Event', 'ChessLab'],
      ['Site', 'Local'],
      ['Date', date],
      ['Round', '-'],
      ['White', state.names.White || 'Игрок'],
      ['Black', state.names.Black || 'Игрок'],
      ['Result', result],
    ];

    if (state.baseFen !== START_FEN) {
      headers.push(['SetUp', '1']);
      headers.push(['FEN', state.baseFen]);
    }

    const headerText = headers
      .map(([key, value]) => `[${key} "${String(value).replace(/"/g, '\\"')}"]`)
      .join('\n');

    const tokens = [];
    state.history.forEach((move, index) => {
      const full = move.fenBefore.split(' ')[5] || '1';
      if (move.color === 'w') tokens.push(full + '.');
      else if (index === 0) tokens.push(full + '...');
      tokens.push(move.san);
    });
    tokens.push(result);

    const lines = [];
    let current = '';
    for (const token of tokens) {
      if (!current) current = token;
      else if ((current + ' ' + token).length > 78) {
        lines.push(current);
        current = token;
      } else {
        current += ' ' + token;
      }
    }
    if (current) lines.push(current);

    return headerText + '\n\n' + lines.join('\n') + '\n';
  }

  function importPgn(text) {
    const raw = String(text || '').trim();
    if (!raw) {
      toast('Вставьте PGN в поле', 'error');
      return;
    }

    const parsed = new Chess();
    let ok = false;
    try {
      ok = parsed.load_pgn(raw, { sloppy: true });
    } catch (err) {
      ok = false;
    }
    if (!ok) {
      toast('Не удалось разобрать PGN', 'error');
      return;
    }

    const sans = parsed.history();
    if (!sans.length) {
      toast('В PGN нет ходов', 'error');
      return;
    }

    let baseFen = START_FEN;
    const fenHeader = pgnHeader(raw, 'FEN');
    if (fenHeader) {
      const probe = new Chess();
      let valid = false;
      try {
        valid = probe.load(fenHeader);
      } catch (err) {
        valid = false;
      }
      if (!valid) {
        toast('В PGN указан некорректный FEN', 'error');
        return;
      }
      baseFen = probe.fen();
    }

    const replay = new Chess();
    if (baseFen !== START_FEN && !replay.load(baseFen)) {
      toast('В PGN указан некорректный FEN', 'error');
      return;
    }

    const history = [];
    const fens = [replay.fen()];
    for (const san of sans) {
      const before = replay.fen();
      let made = null;
      try {
        made = replay.move(san);
      } catch (err) {
        made = null;
      }
      if (!made) {
        toast('Ошибка в записи ходов PGN: ' + san, 'error');
        return;
      }
      history.push({
        san: made.san,
        uci: made.from + made.to + (made.promotion || ''),
        from: made.from,
        to: made.to,
        promotion: made.promotion || null,
        color: made.color,
        fenBefore: before,
        fenAfter: replay.fen(),
      });
      fens.push(replay.fen());
    }

    cancelEngineTurn();
    resetFullAnalysis(true);
    closePromotion();
    cancelDrag();

    state.baseFen = baseFen;
    state.game = replay;
    state.history = history;
    state.fens = fens;
    state.viewPly = history.length;
    state.selected = null;
    state.legal = [];
    state.live = emptyLive();
    state.liveCache.clear();
    liveToken++;
    clearTimeout(liveTimer);

    const whiteName = pgnHeader(raw, 'White');
    const blackName = pgnHeader(raw, 'Black');
    state.names = {
      White: whiteName && whiteName !== '?' ? whiteName : 'Игрок',
      Black: blackName && blackName !== '?' ? blackName : 'Игрок',
    };

    const resultHeader = pgnHeader(raw, 'Result');
    state.resultFromHeader = resultHeader && ['1-0', '0-1', '1/2-1/2'].includes(resultHeader)
      ? resultHeader
      : null;

    evaluateGameEnd();
    updateSettingsUI();

    if (state.mode !== 'analyze') setMode('analyze');
    else {
      renderAll();
      scheduleLiveAnalysis();
    }

    toast('PGN загружен: ' + history.length + ' полуходов');
  }

  function loadFen(text) {
    const fen = String(text || '').trim();
    if (!fen) {
      toast('Введите FEN', 'error');
      return;
    }

    const probe = new Chess();
    let validation = null;
    try {
      validation = probe.validate_fen(fen);
    } catch (err) {
      validation = null;
    }
    if (validation && validation.valid === false) {
      toast('Некорректный FEN: ' + (validation.error || 'ошибка'), 'error');
      return;
    }

    const chess = new Chess();
    let ok = false;
    try {
      ok = chess.load(fen);
    } catch (err) {
      ok = false;
    }
    if (!ok) {
      toast('Не удалось загрузить FEN', 'error');
      return;
    }

    cancelEngineTurn();
    resetFullAnalysis(true);
    closePromotion();
    cancelDrag();

    state.baseFen = chess.fen();
    state.game = chess;
    state.history = [];
    state.fens = [state.baseFen];
    state.viewPly = 0;
    state.selected = null;
    state.legal = [];
    state.resultFromHeader = null;
    state.live = emptyLive();
    state.liveCache.clear();
    liveToken++;
    clearTimeout(liveTimer);

    evaluateGameEnd();
    renderAll();

    if (state.mode === 'analyze') scheduleLiveAnalysis();
    else maybeEngineMove();

    toast('Позиция загружена из FEN');
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      toast('Скопировано в буфер обмена');
    } catch (err) {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand('copy');
        toast('Скопировано в буфер обмена');
      } catch (err2) {
        toast('Не удалось скопировать', 'error');
      }
      area.remove();
    }
  }

  function downloadPgn() {
    const text = buildPgn();
    const blob = new Blob([text], { type: 'application/x-chess-pgn;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'chesslab-' + new Date().toISOString().slice(0, 10) + '.pgn';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  /* ------------------------------------------------------------
     Превращение пешки
     ------------------------------------------------------------ */

  function openPromotion(from, to, color) {
    state.pendingPromo = { from, to, color };
    const pieces = [['q', 'Ферзь'], ['r', 'Ладья'], ['b', 'Слон'], ['n', 'Конь']];
    dom.promoGrid.innerHTML = pieces.map(([type, label]) =>
      `<button type="button" class="promo-btn" data-piece="${type}" title="${label}" aria-label="${label}">` +
        `<svg class="piece ${color === 'w' ? 'white' : 'black'}" viewBox="0 0 45 45"><use href="#pc-${type}"/></svg>` +
      '</button>'
    ).join('');
    dom.promotionModal.hidden = false;
    const first = dom.promoGrid.querySelector('button');
    if (first) first.focus();
  }

  function closePromotion() {
    state.pendingPromo = null;
    if (dom.promotionModal) dom.promotionModal.hidden = true;
  }

  function choosePromotion(type) {
    const pending = state.pendingPromo;
    closePromotion();
    if (!pending) return;
    commitMove({ from: pending.from, to: pending.to, promotion: type });
  }

  /* ------------------------------------------------------------
     Указатель: клики и перетаскивание
     ------------------------------------------------------------ */

  function onBoardPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (!dom.promotionModal.hidden) return;

    event.preventDefault();
    const square = squareAtPoint(event.clientX, event.clientY);
    if (!square) return;

    if (state.gameOver && state.mode !== 'analyze') {
      toast('Партия завершена. Начните новую.');
      return;
    }
    if (state.viewPly !== state.history.length) {
      toast('Вы просматриваете историю. Вернитесь к последнему ходу.');
      return;
    }
    if (state.mode === 'play' && state.engineThinking) {
      toast('Stockfish думает…');
      return;
    }

    // Клик по подсвеченной цели
    if (state.selected && state.legal.some((m) => m.to === square)) {
      const from = state.selected;
      clearSelection();
      tryMove(from, square);
      return;
    }

    const piece = state.game.get(square);
    if (!piece) {
      if (state.selected) {
        clearSelection();
        renderBoard();
      }
      return;
    }

    if (!canSelectPiece(piece)) {
      if (state.mode === 'play' && piece.color !== state.playerColor) {
        toast('Сейчас ход соперника');
      } else if (piece.color !== state.game.turn()) {
        toast('Сейчас ход ' + (state.game.turn() === 'w' ? 'белых' : 'чёрных'));
      }
      return;
    }

    const previous = state.selected;
    state.selected = square;
    state.legal = state.game.moves({ square, verbose: true });
    state.wasSelected = previous === square;
    state.drag = {
      from: square,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
      pointerId: event.pointerId,
    };
    state.dragTarget = null;

    try {
      dom.board.setPointerCapture(event.pointerId);
    } catch (err) {
      /* ignore */
    }

    renderBoard();
  }

  function onBoardPointerMove(event) {
    const drag = state.drag;
    if (!drag) return;
    if (drag.pointerId !== event.pointerId) return;

    if (!drag.active) {
      const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
      if (distance < 5) return;
      drag.active = true;
      startDragVisual(drag.from, event.clientX, event.clientY);
    }

    positionGhost(event.clientX, event.clientY);

    const target = squareAtPoint(event.clientX, event.clientY);
    const legalTarget = target && state.legal.some((m) => m.to === target) ? target : null;
    if (legalTarget !== state.dragTarget) {
      state.dragTarget = legalTarget;
      renderBoard();
      if (state.ghost) dom.boardShell.appendChild(state.ghost);
    }
  }

  function onBoardPointerUp(event) {
    const drag = state.drag;
    if (!drag) return;
    if (drag.pointerId !== event.pointerId) return;

    const active = drag.active;
    const from = drag.from;
    const target = squareAtPoint(event.clientX, event.clientY);

    state.drag = null;
    cleanupGhost();

    if (active) {
      const legalTarget = target && state.legal.some((m) => m.to === target);
      clearSelection();
      if (legalTarget) {
        tryMove(from, target);
      } else {
        renderBoard();
      }
      return;
    }

    if (state.wasSelected) {
      clearSelection();
      state.wasSelected = false;
      renderBoard();
    }
  }

  function startDragVisual(square, clientX, clientY) {
    const piece = state.game.get(square);
    if (!piece) return;
    if (state.ghost) state.ghost.remove();

    const size = dom.boardShell.clientWidth / 8;
    const ghost = document.createElement('div');
    ghost.className = 'drag-ghost ' + (piece.color === 'w' ? 'white' : 'black');
    ghost.style.width = size + 'px';
    ghost.style.height = size + 'px';
    ghost.innerHTML = `<svg viewBox="0 0 45 45"><use href="#pc-${piece.type}"/></svg>`;
    dom.boardShell.appendChild(ghost);

    state.ghost = ghost;
    state.dragHidden = square;
    positionGhost(clientX, clientY);
    renderBoard();
    if (state.ghost) dom.boardShell.appendChild(state.ghost);
  }

  function positionGhost(clientX, clientY) {
    if (!state.ghost) return;
    const rect = dom.boardShell.getBoundingClientRect();
    state.ghost.style.left = (clientX - rect.left) + 'px';
    state.ghost.style.top = (clientY - rect.top) + 'px';
  }

  function cleanupGhost() {
    if (state.ghost) state.ghost.remove();
    state.ghost = null;
    state.dragHidden = null;
    state.dragTarget = null;
    renderBoard();
  }

  function cancelDrag() {
    state.drag = null;
    state.dragTarget = null;
    cleanupGhost();
  }

  /* ------------------------------------------------------------
     Клавиатура
     ------------------------------------------------------------ */

  function onKeyDown(event) {
    const tag = (event.target && event.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (event.key === 'Escape') closePromotion();
      return;
    }
    if (!dom.promotionModal.hidden) {
      if (event.key === 'Escape') closePromotion();
      return;
    }
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault();
        goTo(state.viewPly - 1);
        break;
      case 'ArrowRight':
        event.preventDefault();
        goTo(state.viewPly + 1);
        break;
      case 'Home':
        event.preventDefault();
        goTo(0);
        break;
      case 'End':
        event.preventDefault();
        goTo(state.history.length);
        break;
      case 'f':
      case 'F':
        event.preventDefault();
        flipBoard();
        break;
      case 'n':
      case 'N':
        event.preventDefault();
        newGame();
        break;
      case 'Escape':
        if (!dom.promotionModal.hidden) closePromotion();
        else {
          clearSelection();
          state.wasSelected = false;
          renderBoard();
        }
        break;
      default:
        break;
    }
  }

  /* ------------------------------------------------------------
     Старт
     ------------------------------------------------------------ */

  function init() {
    cacheDom();
    bindEvents();

    state.baseFen = START_FEN;
    state.game = new Chess();
    state.fens = [START_FEN];
    state.history = [];
    state.viewPly = 0;
    state.live = emptyLive();
    state.playerColor = 'w';
    state.orientation = 'w';

    updateSettingsUI();
    newGame({ silent: true });
    initEngine();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
