import { CandleChart, drawSparkline } from './chart.js';

const $ = (id) => document.getElementById(id);
const TF_MS = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000 };

const state = {
  symbols: [],
  strategies: [],
  bot: null,
  chartSymbol: 'EURUSD',
  chartTf: '1m',
  candles: [],
  price: null,
  trades: [],
  equity: [],
  mode: 'paper',
  speed: 10,
  params: {},
  marketNow: Date.now(),
  source: 'sim',
  ideas: null,
  universe: 'all',
  news: null,
  platforms: null,
  profiles: null,
  selectedIdea: null,
  scanSymbols: null,
  venue: null,
  gate: null,
  target: null,
  ready: false,
};

const chart = new CandleChart($('chart'), {
  onHover: (hit) => {
    const tip = $('chart-tip');
    if (!hit) {
      tip.hidden = true;
      return;
    }
    const c = hit.candle;
    const meta = metaFor(state.chartSymbol);
    const d = meta ? meta.decimals : 5;
    const time = new Date(c.openTime).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    tip.innerHTML = `<span>${time}</span><br>O ${c.open.toFixed(d)} H ${c.high.toFixed(d)}<br>L ${c.low.toFixed(d)} C <b>${c.close.toFixed(d)}</b>`;
    tip.hidden = false;
    const wrap = $('chart-wrap').getBoundingClientRect();
    const x = Math.min(wrap.width - 150, Math.max(8, hit.x));
    const y = Math.min(wrap.height - 56, Math.max(56, hit.y));
    tip.style.left = `${x}px`;
    tip.style.top = `${y}px`;
  },
});

/* ---------- helpers ---------- */

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    ...options,
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  if (!res.ok) throw new Error(data?.error ?? `Request failed (${res.status})`);
  return data;
}

const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body ?? {}) });

function metaFor(symbol) {
  return state.symbols.find((s) => s.symbol === symbol);
}

function decimalsFor(symbol) {
  return metaFor(symbol)?.decimals ?? 5;
}

function fmtPrice(value, symbol = state.chartSymbol) {
  if (!Number.isFinite(value)) return '—';
  return Number(value).toFixed(decimalsFor(symbol));
}

function fmtMoney(value, { sign = false } = {}) {
  if (!Number.isFinite(value)) return '—';
  const prefix = value > 0 && sign ? '+' : value < 0 ? '-' : '';
  return `${prefix}$${Math.abs(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtPct(value) {
  if (!Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
}

function fmtClock(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString(undefined, { hour12: false });
}

let toastTimer = null;
function toast(message, isError = false) {
  const el = $('toast');
  const text = String(message ?? '');
  el.textContent = text.length > 96 ? `${text.slice(0, 95)}…` : text;
  el.classList.toggle('is-error', Boolean(isError));
  el.classList.add('is-visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('is-visible'), 3600);
}

/* ---------- boot ---------- */

// The desk and the dashboard share one origin; a plain file host answers without the header.
async function requireDesk() {
  let res;
  try {
    res = await fetch('/', { cache: 'no-store' });
  } catch {
    return;
  }
  if (res.ok && res.headers.get('x-tickdeck-desk') !== '1') {
    throw new Error('this page was served as plain files, not by the desk');
  }
}

async function boot() {
  try {
    await requireDesk();
    const [symbols, strategies, bot, settings, platforms, gate] = await Promise.all([
      api('/api/symbols'),
      api('/api/strategies'),
      api('/api/bot'),
      api('/api/settings'),
      api('/api/platforms'),
      api('/api/gate'),
    ]);
    state.symbols = symbols;
    state.strategies = strategies;
    state.bot = bot;
    state.settings = settings;
    state.platforms = platforms;
    state.gate = gate;
    $('auto-resume').checked = Boolean(settings.autoResume);
    applyStrategyDefaults();
    buildControls();
    if (bot.run) {
      state.chartSymbol = bot.run.symbol;
      state.chartTf = bot.run.timeframe;
      state.speed = Math.round(bot.run.speed) || 10;
      state.mode = bot.requested_mode || bot.run.mode || 'paper';
    }
    state.venue = bot.executor?.id && bot.executor.id !== 'paper'
      ? bot.executor.id
      : platforms.defaultVenues?.[metaFor(state.chartSymbol)?.market] ?? 'paper';
    syncControlState();
    renderPlatforms();
    renderKeys();
    renderBinanceKeys();
    renderAuto();
    buildVenueDefaults();
    buildVenueSelect();
    renderGate();
    renderTarget();
    wireProfiles();
    loadProfiles();
    await Promise.all([loadChart(), loadTrades(), loadEquity()]);
    renderAll();
    state.ready = true;
    $('chart-skeleton').hidden = true;
    connectStream();
    loadNews().catch(() => {});
    if (!state.ideas) loadRecommendations().catch(() => {});
    setInterval(() => {
      if (!streamAlive) refreshBot();
    }, 6000);
  } catch (err) {
    $('chart-skeleton').hidden = true;
    document.body.classList.add('is-offline');
    $('offline').hidden = false;
    console.warn('TickDeck backend unreachable:', err.message);
  }
}

function applyStrategyDefaults() {
  for (const s of state.strategies) {
    state.params[s.id] = { ...s.defaults };
  }
  const run = state.bot?.run;
  if (run?.params && state.params[run.strategy]) {
    state.params[run.strategy] = { ...state.params[run.strategy], ...run.params };
  }
}

function symbolLabel(s) {
  return s.market === 'forex' ? `${s.base}/${s.quote}` : s.symbol;
}

function buildControls() {
  const symbolSelect = $('symbol-select');
  const groups = { crypto: 'Crypto · live Binance when online', forex: 'Forex · simulated feed' };
  symbolSelect.innerHTML = '';
  for (const [market, label] of Object.entries(groups)) {
    const list = state.symbols.filter((s) => s.market === market);
    if (!list.length) continue;
    const group = document.createElement('optgroup');
    group.label = label;
    for (const s of list) {
      const opt = document.createElement('option');
      opt.value = s.symbol;
      opt.label = symbolLabel(s);
      group.append(opt);
    }
    symbolSelect.append(group);
  }
  symbolSelect.addEventListener('change', () => {
    state.chartSymbol = symbolSelect.value;
    loadChart();
  });

  const tfWrap = $('timeframes');
  tfWrap.innerHTML = '';
  for (const tf of Object.keys(TF_MS)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.tf = tf;
    btn.textContent = tf.toUpperCase();
    btn.addEventListener('click', () => {
      state.chartTf = tf;
      loadChart();
      syncControlState();
    });
    tfWrap.append(btn);
  }

  const strategySelect = $('strategy-select');
  strategySelect.innerHTML = '';
  for (const s of state.strategies) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    strategySelect.append(opt);
  }
  strategySelect.addEventListener('change', () => {
    renderParams();
    renderStrategyHint();
  });

  $('mode-toggle').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-mode]');
    if (!btn) return;
    setExecutionMode(btn.dataset.mode);
  });

  $('top-mode').addEventListener('click', (event) => {
    const btn = event.target.closest('button[data-mode]');
    if (!btn || btn.disabled) return;
    setExecutionMode(btn.dataset.mode);
  });

  $('venue-select').addEventListener('change', () => {
    state.venue = $('venue-select').value;
    syncVenueField();
    renderBadges();
  });

  $('universe-select').addEventListener('change', () => {
    setUniverse($('universe-select').value);
  });

  $('platform-list').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-test-platform]');
    if (btn) testPlatform(btn.dataset.testPlatform);
  });

  $('key-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = $('key-name').value;
    const input = $('key-value');
    const value = input.value.trim();
    if (!name) return;
    if (!value) {
      toast('Paste a value first, or use Clear on a saved key', true);
      return;
    }
    const submit = $('btn-save-key');
    submit.disabled = true;
    try {
      const result = await post('/api/settings/keys', { name, value });
      input.value = '';
      state.settings = { ...state.settings, keys: result.keys };
      state.platforms = result.platforms;
      renderKeys();
      renderPlatforms();
      buildVenueSelect();
    } catch (err) {
      toast(err.message, true);
    } finally {
      submit.disabled = false;
    }
  });

  $('key-list').addEventListener('click', async (event) => {
    const btn = event.target.closest('[data-clear-key]');
    if (!btn) return;
    try {
      const result = await post('/api/settings/keys', { name: btn.dataset.clearKey, value: '' });
      state.settings = { ...state.settings, keys: result.keys };
      state.platforms = result.platforms;
      renderKeys();
      renderPlatforms();
      buildVenueSelect();
      toast(`${btn.dataset.clearKey} cleared`);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('auto-enabled').addEventListener('change', () => {
    saveGate({ enabled: $('auto-enabled').checked });
    renderAuto();
  });

  $('auto-min').addEventListener('change', () => {
    const value = Math.min(99, Math.max(50, Math.round(Number($('auto-min').value) || 70)));
    $('auto-min').value = value;
    saveGate({ threshold: value });
  });

  $('btn-save-binance').addEventListener('click', async () => {
    const apiKey = $('binance-api-key').value.trim();
    const apiSecret = $('binance-api-secret').value.trim();
    if (!apiKey && !apiSecret) {
      toast('Paste the API key and the secret first', true);
      return;
    }
    try {
      let keys = state.settings?.keys ?? [];
      for (const [name, value] of [['BINANCE_TESTNET_API_KEY', apiKey], ['BINANCE_TESTNET_API_SECRET', apiSecret]]) {
        if (!value) continue;
        const result = await post('/api/settings/keys', { name, value });
        keys = result.keys;
        state.platforms = result.platforms;
      }
      state.settings = { ...state.settings, keys };
      $('binance-api-key').value = '';
      $('binance-api-secret').value = '';
      renderKeys();
      renderBinanceKeys();
      renderPlatforms();
      buildVenueSelect();
      toast('Binance keys saved — orders route to the testnet now');
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('venue-defaults').addEventListener('change', async (event) => {
    const select = event.target.closest('select[data-venue]');
    if (!select) return;
    try {
      const result = await post('/api/settings/venues', { [select.dataset.venue]: select.value });
      state.settings = { ...state.settings, venues: result.venues };
      buildVenueDefaults();
      renderTarget();
      toast(`Default ${select.dataset.venue} venue is ${select.value}`);
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('gate-threshold').addEventListener('change', () => {
    const threshold = Math.min(99, Math.max(50, Number($('gate-threshold').value) || 70));
    saveGate({ threshold });
  });
  $('gate-cap').addEventListener('change', () => saveGate({ maxPerScan: Number($('gate-cap').value) }));
  $('gate-enabled').addEventListener('change', () => saveGate({ enabled: $('gate-enabled').checked }));
  $('btn-gate-run').addEventListener('click', runGateNow);
  $('target-pct').addEventListener('change', () => {
    const dailyPct = Math.min(100, Math.max(1, Number($('target-pct').value) || 75));
    saveTarget({ dailyPct });
  });
  $('target-stop').addEventListener('change', () => saveTarget({ stopAtTarget: $('target-stop').value === 'stop' }));

  $('speed-toggle').addEventListener('click', async (event) => {
    const btn = event.target.closest('button[data-speed]');
    if (!btn) return;
    state.speed = Number(btn.dataset.speed);
    syncControlState();
    if (state.bot?.run && ['running', 'paused'].includes(state.bot.run.status)) {
      try {
        state.bot = await post('/api/bot/speed', { speed: state.speed });
        renderBot();
      } catch (err) {
        toast(err.message, true);
      }
    }
  });

  $('btn-start').addEventListener('click', startBot);
  $('btn-pause').addEventListener('click', togglePause);
  $('btn-stop').addEventListener('click', stopBot);
  $('btn-clear-halt').addEventListener('click', clearHalt);
  $('btn-resume-last').addEventListener('click', resumeLastRun);
  $('btn-scan').addEventListener('click', loadRecommendations);
  $('btn-submit-signals').addEventListener('click', submitAllSignals);
  $('btn-news-refresh').addEventListener('click', refreshNews);
  $('auto-resume').addEventListener('change', async () => {
    const enabled = $('auto-resume').checked;
    try {
      state.settings = await post('/api/settings', { autoResume: enabled });
      toast(`Auto-resume ${enabled ? 'on' : 'off'} — the desk will ${enabled ? '' : 'not '}resume a live run after a restart`);
    } catch (err) {
      $('auto-resume').checked = !enabled;
      toast(err.message, true);
    }
  });
  $('btn-backtest').addEventListener('click', openBacktest);
  $('btn-run-bt').addEventListener('click', runBacktest);
  $('btn-compare').addEventListener('click', runCompare);
  $('btn-walkforward').addEventListener('click', runWalkForward);
  $('btn-reset').addEventListener('click', async () => {
    if (!window.confirm('Reset the paper account back to $10,000 and leave the trade log as history?')) return;
    try {
      state.bot = await post('/api/account/reset', { balance: 10_000 });
      renderAll();
      toast('Account reset to $10,000');
    } catch (err) {
      toast(err.message, true);
    }
  });

  const hours = (select, from, to) => {
    select.innerHTML = '';
    for (let h = from; h <= to; h += 1) {
      const option = document.createElement('option');
      option.value = String(h);
      option.textContent = `${String(h).padStart(2, '0')}:00`;
      select.append(option);
    }
  };
  hours($('session-start'), 0, 23);
  hours($('session-end'), 1, 24);
  $('session-end').value = '24';
  $('session-filter').addEventListener('change', () => {
    $('session-hours').hidden = !$('session-filter').checked;
  });

  renderParams();
  renderStrategyHint();
  renderBacktestForm();
}

function syncControlState() {
  $('symbol-select').value = state.chartSymbol;
  for (const btn of $('timeframes').querySelectorAll('button')) {
    btn.classList.toggle('is-active', btn.dataset.tf === state.chartTf);
  }
  for (const btn of $('mode-toggle').querySelectorAll('button')) {
    btn.classList.toggle('is-active', btn.dataset.mode === state.mode);
  }
  for (const btn of $('speed-toggle').querySelectorAll('button')) {
    btn.classList.toggle('is-active', Number(btn.dataset.speed) === Number(state.speed));
  }
}

function renderStrategyHint() {
  const id = $('strategy-select').value;
  const meta = state.strategies.find((s) => s.id === id);
  $('strategy-hint').textContent = meta?.summary ?? '';
}

function renderParams() {
  const id = $('strategy-select').value;
  const meta = state.strategies.find((s) => s.id === id);
  const grid = $('params-grid');
  grid.innerHTML = '';
  if (!meta) return;
  const values = state.params[id] ?? meta.defaults;
  for (const field of meta.schema) {
    const label = document.createElement('label');
    const span = document.createElement('span');
    span.textContent = field.label;
    const input = document.createElement('input');
    input.type = 'number';
    input.min = field.min;
    input.max = field.max;
    input.step = field.step;
    input.value = values[field.key] ?? meta.defaults[field.key];
    input.dataset.key = field.key;
    input.addEventListener('input', () => {
      state.params[id] = { ...state.params[id], [field.key]: Number(input.value) };
    });
    label.append(span, input);
    grid.append(label);
  }
}

/* ---------- data ---------- */

async function loadChart() {
  const symbol = state.chartSymbol;
  const tf = state.chartTf;
  $('chart-skeleton').hidden = false;
  try {
    const data = await api(`/api/candles?symbol=${symbol}&timeframe=${tf}&limit=320`);
    if (symbol !== state.chartSymbol || tf !== state.chartTf) return;
    state.candles = data.candles ?? [];
    state.price = data.price ?? state.candles.at(-1)?.close ?? null;
    state.source = data.source;
    chart.setSeries({ candles: state.candles, decimals: decimalsFor(symbol), stepMs: TF_MS[tf] });
    chart.setPrice(state.price);
    syncControlState();
    renderChartHeader();
    $('chart-skeleton').hidden = true;
    connectStream();
  } catch (err) {
    $('chart-skeleton').hidden = true;
    toast(`Could not load candles: ${err.message}`, true);
  }
}

async function loadTrades() {
  try {
    const [trades, positions, equity] = await Promise.all([
      api('/api/trades?limit=50'),
      api('/api/positions?limit=20'),
      api('/api/equity?limit=240'),
    ]);
    state.trades = trades;
    state.equity = equity;
    if (state.bot) state.bot.openPositions = positions.open;
    chart.setTrades(trades);
    renderTrades();
    renderPositions();
    renderEquity();
    renderPerformance();
  } catch (err) {
    toast(err.message, true);
  }
}

async function loadEquity() {
  try {
    state.equity = await api('/api/equity?limit=240');
    renderEquity();
  } catch {
    /* the curve is decorative; a failed fetch is retried on the next status event */
  }
}

async function refreshBot() {
  try {
    state.bot = await api('/api/bot');
    renderBot();
    renderAccount();
    renderPositions();
    renderGate();
    renderTarget();
  } catch {
    /* offline; keep the last known state */
  }
}

/* ---------- platforms ---------- */

async function loadPlatforms() {
  const data = await api('/api/platforms');
  state.platforms = data;
  renderPlatforms();
  if (!state.venue) state.venue = data.defaultVenues?.[metaFor(state.chartSymbol)?.market] ?? 'paper';
  buildVenueSelect();
}

function platformById(id) {
  return state.platforms?.platforms?.find((p) => p.id === id) ?? null;
}

function renderPlatforms() {
  const list = $('platform-list');
  const platforms = state.platforms?.platforms ?? [];
  list.innerHTML = platforms
    .map((p) => {
      const statusPill = p.connected
        ? '<span class="pill is-live">ready</span>'
        : '<span class="pill is-off">keys needed</span>';
      const keys = p.env?.length ? `Needs ${p.missing.length ? p.missing.join(', ') : p.env.join(', ')}` : 'No keys required';
      const testable = p.id !== 'paper';
      return `<div class="platform-row${p.connected && p.id !== 'paper' ? ' is-live' : ''}" data-platform="${p.id}">
        <div class="platform-main">
          <div class="platform-name">${p.name} ${statusPill}<span class="pill pill-quiet">${p.mode}</span></div>
          <div class="platform-markets">${p.markets.join(' · ')}</div>
          <div class="platform-blurb">${p.summary ?? ''}</div>
          <div class="platform-keys">${keys}</div>
        </div>
        ${testable ? `<button class="btn btn-sm btn-ghost" data-test-platform="${p.id}">Test</button>` : ''}
      </div>`;
    })
    .join('');
  const live = platforms.filter((p) => p.id !== 'paper' && p.kind !== 'data' && p.connected).length;
  const venues = platforms.filter((p) => p.kind !== 'data').length - 1;
  const feeds = platforms.filter((p) => p.kind === 'data' && p.connected).length;
  $('platforms-summary').textContent = `${live} of ${venues} venues configured${feeds ? ` · ${feeds} data feed` : ''}`;
}

function renderKeys() {
  const keys = state.settings?.keys ?? [];
  $('key-list').innerHTML = keys
    .map((key) => {
      const pill = key.set
        ? `<span class="pill is-live">${key.source === 'saved' ? 'saved here' : 'from env'}</span>`
        : '<span class="pill is-off">not set</span>';
      const clear = key.source === 'saved'
        ? `<button class="btn btn-sm btn-ghost" data-clear-key="${key.name}">Clear</button>`
        : '<span></span>';
      return `<li class="key-row" data-key="${key.name}">
        <div class="key-name">${key.name}<div class="platform-keys">${key.hint || key.platformName}</div></div>
        ${pill}${clear}
      </li>`;
    })
    .join('');

  const select = $('key-name');
  const current = select.value;
  const groups = new Map();
  for (const key of keys) {
    if (!groups.has(key.platformName)) groups.set(key.platformName, []);
    groups.get(key.platformName).push(key);
  }
  select.innerHTML = [...groups.entries()]
    .map(([name, group]) => `<optgroup label="${name}">${group
      .map((key) => `<option value="${key.name}">${key.name}${key.set ? '' : ' (not set)'}</option>`)
      .join('')}</optgroup>`)
    .join('');
  if (current && keys.some((key) => key.name === current)) select.value = current;

  const set = keys.filter((key) => key.set).length;
  const saved = keys.filter((key) => key.source === 'saved').length;
  $('settings-summary').textContent = `${set} of ${keys.length} keys set${saved ? ` · ${saved} saved here` : ''}`;
}

function buildVenueDefaults() {
  const venues = state.settings?.venues ?? {};
  for (const select of document.querySelectorAll('#venue-defaults select[data-venue]')) {
    const info = venues[select.dataset.venue];
    if (!info) continue;
    select.innerHTML = info.options
      .map((id) => `<option value="${id}"${id === info.value ? ' selected' : ''}>${id}</option>`)
      .join('');
  }
}

function renderAuto() {
  const bot = state.bot;
  const gate = state.gate?.config ?? bot?.gate ?? null;
  const running = bot?.run?.status === 'running';
  if (gate) {
    $('auto-enabled').checked = Boolean(gate.enabled);
    if (document.activeElement !== $('auto-min')) $('auto-min').value = gate.threshold;
    $('auto-state').textContent = gate.enabled ? `on · ≥${gate.threshold}%` : 'off';
    $('auto-state').classList.toggle('is-live', Boolean(gate.enabled));
    $('auto-note').textContent = !gate.enabled
      ? 'Off — ideas wait for you to submit them'
      : running
        ? `Trading automatically at ${gate.threshold}% and above`
        : 'On — start the EA to trade';
  }
  const wallet = bot?.wallet;
  $('auto-balance').textContent = wallet ? fmtMoney(wallet.equity) : '—';
  $('auto-balance').title = wallet ? `balance ${fmtMoney(wallet.balance)} · free margin ${fmtMoney(wallet.freeMargin)}` : '';
}

function renderBinanceKeys() {
  const keys = state.settings?.keys ?? [];
  const api = keys.find((key) => key.name === 'BINANCE_TESTNET_API_KEY');
  const secret = keys.find((key) => key.name === 'BINANCE_TESTNET_API_SECRET');
  const both = Boolean(api?.set && secret?.set);
  const stateEl = $('binance-key-state');
  stateEl.textContent = both
    ? `set · ${api.hint} / ${secret.hint}`
    : api?.set || secret?.set
      ? 'half set — paste the missing one'
      : 'not set';
  stateEl.classList.toggle('is-live', both);
  $('binance-api-key').placeholder = api?.set ? `saved ${api.hint} — paste to replace` : 'API key';
  $('binance-api-secret').placeholder = secret?.set ? `saved ${secret.hint} — paste to replace` : 'API secret';
}

function buildVenueSelect() {
  const select = $('venue-select');
  const venues = (state.platforms?.platforms ?? []).filter((p) => p.kind !== 'data');
  select.innerHTML = venues
    .map((p) => `<option value="${p.id}"${p.id === state.venue ? ' selected' : ''}>${p.name}${p.connected || p.id === 'paper' ? '' : ' (keys needed)'}</option>`)
    .join('');
  syncVenueField();
}

function syncVenueField() {
  const field = $('venue-field');
  const live = state.mode !== 'paper';
  field.hidden = !live;
  const platform = platformById(state.mode === 'testnet' ? 'binance' : state.venue);
  const hint = $('venue-hint');
  if (!live) {
    hint.textContent = '';
    return;
  }
  if (state.mode === 'testnet') {
    hint.textContent = 'Binance testnet fills — needs BINANCE_TESTNET_API_KEY and _SECRET.';
    return;
  }
  if (!platform) {
    hint.textContent = 'No venue selected; orders stay on paper.';
    return;
  }
  hint.textContent = platform.connected
    ? (platform.note ?? 'Orders go to this venue with your saved keys.')
    : `Missing ${platform.missing.join(', ') || 'keys'}; orders fall back to paper until they are set.`;
}

async function testPlatform(id) {
  const btn = document.querySelector(`[data-test-platform="${id}"]`);
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Testing…';
  }
  try {
    const res = await post('/api/platforms/test', { id });
    toast(res.ok ? `${platformById(id)?.name ?? id}: reachable` : `${platformById(id)?.name ?? id}: ${res.error}`, !res.ok);
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Test';
    }
  }
}

/* ---------- confidence gate ---------- */

async function loadGate() {
  const data = await api('/api/gate');
  state.gate = data;
  renderGate();
}

function renderGate() {
  const bot = state.bot;
  const gate = state.gate?.config ?? bot?.gate ?? null;
  if (gate) {
    $('gate-threshold').value = gate.threshold;
    $('gate-cap').value = String(gate.maxPerScan);
    $('gate-enabled').checked = Boolean(gate.enabled);
    $('gate-threshold').setAttribute('aria-label', `Confidence threshold, ${gate.threshold} percent`);
  }
  const stats = state.gate?.stats ?? null;
  $('gate-stats').textContent = stats
    ? `${stats.accepted}/${stats.checks} accepted · ${stats.executed} executed`
    : 'No scans yet';
  const decisions = (state.gate?.decisions ?? []).slice(0, 8);
  const last = bot?.gate?.last ?? state.gate?.last ?? null;
  const row = (d, ts) => `<li class="gate-row">
        <span class="gate-time">${fmtClock(ts)}</span>
        <span class="gate-what ${d.accepted ? 'is-accepted' : 'is-rejected'}">${d.symbol} ${d.side ?? ''}</span>
        <span class="gate-why">${d.confidence}% ${d.accepted ? (d.executed ? 'executed' : 'accepted, not filled') : 'skipped'} · ${d.reason ?? ''}${d.venue ? ` · ${d.venue}` : ''}</span>
      </li>`;
  const rows = decisions.length
    ? decisions.map((d) => row(d, d.ts)).join('')
    : last?.decisions?.length
      ? last.decisions.map((d) => row(d, last.at)).join('')
      : '';
  $('gate-log').innerHTML = rows;
  $('gate-empty').hidden = Boolean(rows);
  $('btn-gate-run').disabled = !bot?.run || bot.run.status !== 'running';
}

async function saveGate(patch) {
  try {
    const res = await post('/api/gate', patch);
    state.gate = { ...(state.gate ?? {}), config: res.config, last: res.last };
    renderGate();
    renderAuto();
    toast(`Gate ${res.config.enabled ? 'on' : 'off'} · ${res.config.threshold}% · up to ${res.config.maxPerScan} per scan`);
  } catch (err) {
    toast(err.message, true);
  }
}

async function runGateNow() {
  const btn = $('btn-gate-run');
  btn.disabled = true;
  btn.textContent = 'Scanning…';
  try {
    const summary = await post('/api/gate/run', {});
    toast(`Gate: ${summary.scanned} scanned · ${summary.accepted} at or above ${summary.threshold}% · ${summary.executed} executed`);
    await Promise.all([loadGate(), refreshBot()]);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.textContent = 'Scan now';
    renderGate();
  }
}

/* ---------- daily target ---------- */

function renderTarget() {
  const target = state.bot?.target ?? state.target;
  if (!target) return;
  state.target = target;
  const pct = Math.round(target.progressPct ?? 0);
  $('target-progress').textContent = `${target.gained >= 0 ? '+' : ''}${fmtMoney(target.gained)} of ${fmtMoney(target.needed)}`;
  $('target-detail').textContent = `${pct}% of a ${target.dailyPct}% day · start ${fmtMoney(target.startBalance)}`;
  $('target-fill').style.width = `${Math.min(100, Math.max(0, pct))}%`;
  const bar = $('target-bar');
  bar.setAttribute('aria-valuenow', String(Math.min(100, Math.max(0, pct))));
  bar.classList.toggle('is-met', Boolean(target.reached));
  bar.classList.toggle('is-behind', !target.reached && (target.hoursLeft ?? 0) > 0 && pct < 25);
  const verdict = $('target-verdict');
  verdict.textContent = target.reached ? 'target met' : String(target.projection?.verdict ?? 'tracking').replace(/-/g, ' ');
  verdict.classList.toggle('is-met', Boolean(target.reached));
  verdict.classList.toggle('is-out', target.projection?.verdict === 'out-of-reach');
  $('target-pct').value = target.dailyPct;
  $('target-stop').value = target.stopAtTarget ? 'stop' : 'keep';
  const winRate = target.stats?.winRate;
  const neededWinRate = target.projection?.neededWinRate;
  const pctLabel = (v) => (Number.isFinite(v) ? `${(v * 100).toFixed(1)}%` : '—');
  $('target-winrate').textContent = pctLabel(winRate);
  $('target-needed').textContent = pctLabel(neededWinRate);
  $('target-trades').textContent = target.projection?.tradesLeft === null || target.projection?.tradesLeft === undefined
    ? '—'
    : String(target.projection.tradesLeft);
  $('target-hours').textContent = `${Number(target.hoursLeft ?? 0).toFixed(1)} h`;
  $('target-verdict-text').textContent = target.projection?.verdictText
    ? `${target.projection.verdictText}${target.projection.tradesNeeded ? ` Each profitable trade adds about ${Number(target.projection.perTradePct).toFixed(2)}% at the current risk.` : ''}`
    : target.honestNote ?? '';
}

async function saveTarget(patch) {
  try {
    state.target = await post('/api/target', patch);
    renderTarget();
    toast(`Daily aim ${state.target.dailyPct}% · ${state.target.stopAtTarget ? 'stop when reached' : 'keep trading'}`);
  } catch (err) {
    toast(err.message, true);
  }
}

async function loadRecommendations() {
  const btn = $('btn-scan');
  btn.disabled = true;
  btn.textContent = 'Scanning…';
  try {
    const params = new URLSearchParams({ universe: state.universe });
    if (state.scanSymbols?.length) params.set('symbols', state.scanSymbols.join(','));
    const data = await api(`/api/recommend?${params.toString()}`);
    state.ideas = data;
    renderIdeas();
  } catch (err) {
    toast(`Scan failed: ${err.message}`, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Scan markets';
  }
}

const UNIVERSE_LABELS = {
  all: 'All markets',
  crypto: 'Crypto only',
  stock: 'Shares only',
  fore: 'Forex and gold only',
  forex: 'Forex and gold only',
};

function setUniverse(universe) {
  state.universe = universe in UNIVERSE_LABELS ? universe : 'all';
  // Choosing a market here widens the scan again; a single instrument picked on
  // a profile card must not keep filtering the scan afterwards.
  state.scanSymbols = null;
  $('universe-select').value = state.universe;
  loadRecommendations();
}

async function submitAllSignals() {
  const btn = $('btn-submit-signals');
  btn.disabled = true;
  btn.textContent = 'Submitting…';
  $('submit-report').hidden = true;
  try {
    const res = await api('/api/recommend/submit', { method: 'POST', body: JSON.stringify({ universe: state.universe }) });
    const filled = res.submitted.map((s) => `${s.side.toUpperCase()} ${s.symbol}`).join(', ');
    $('submit-report').hidden = false;
    $('submit-report').textContent = res.submitted.length
      ? `Filled ${res.submitted.length}: ${filled}${res.skipped.length ? ` · skipped ${res.skipped.length} (${res.skipped.map((s) => `${s.symbol}: ${s.reason}`).join('; ')})` : ''}`
      : res.skipped.length
        ? `No fills — ${res.skipped.map((s) => `${s.symbol}: ${s.reason}`).join('; ')}`
        : 'No tradeable signals to submit.';
    toast(res.submitted.length
      ? `${res.submitted.length} signal${res.submitted.length === 1 ? '' : 's'} filled: ${filled}`
      : 'No fills — see the report under the ideas', !res.submitted.length);
    await Promise.all([refreshBot(), loadTrades(), loadRecommendations()]);
  } catch (err) {
    toast(`Submit failed: ${err.message}`, true);
  } finally {
    btn.textContent = 'Submit all signals';
    renderIdeas();
  }
}

async function loadNews() {
  try {
    const data = await api('/api/news');
    state.news = data;
    renderNews();
  } catch {
    /* the panel keeps its placeholder until the desk answers */
  }
}

async function refreshNews() {
  const btn = $('btn-news-refresh');
  btn.disabled = true;
  btn.textContent = 'Writing…';
  try {
    await post('/api/news/refresh', {});
    await loadNews();
    toast('Daily briefing rebuilt');
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Refresh';
  }
}

async function resumeLastRun() {
  const btn = $('btn-resume-last');
  btn.disabled = true;
  try {
    state.bot = await post('/api/bot/restart', {});
    renderAll();
    toast('Resumed the last run');
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

/* ---------- rendering ---------- */

function renderAll() {
  renderChartHeader();
  renderBot();
  renderAccount();
  renderPositions();
  renderTrades();
  renderEquity();
  renderPerformance();
  renderBadges();
  syncControlState();
}

function renderBadges() {
  const run = state.bot?.run;
  const feed = state.bot?.feed;
  const live = state.source === 'binance';
  const feedBadge = $('feed-badge');
  feedBadge.textContent = live ? 'LIVE' : 'SIM';
  feedBadge.classList.toggle('is-live', live);
  feedBadge.classList.toggle('is-sim', !live);
  const modeBadge = $('mode-badge');
  const mode = run?.mode ?? state.mode;
  const venue = platformById(mode === 'testnet' ? 'binance' : state.venue);
  if (modeBadge) {
    modeBadge.textContent = mode === 'live'
      ? (venue?.connected ? 'LIVE' : 'LIVE·PAPER')
      : mode === 'testnet'
        ? 'TESTNET'
        : 'PAPER';
    modeBadge.classList.toggle('is-live', mode === 'live' && Boolean(venue?.connected));
  }
  renderTopMode();
  modeBadge.title = mode === 'live' && !venue?.connected
    ? `${venue?.name ?? 'This venue'} has no keys, so live orders fill on paper`
    : 'Execution venue';
  $('account-mode').textContent = mode === 'live'
    ? (venue?.connected ? 'live' : 'live · paper fill')
    : mode === 'testnet'
      ? 'binance testnet'
      : 'paper';
  $('chart-source').textContent = live
    ? 'Binance public feed · real market time'
    : `built-in simulator · ${feed?.speed ?? state.speed}× market time`;
  $('market-clock').textContent = fmtClock(state.marketNow);
}

function renderChartHeader() {
  const meta = metaFor(state.chartSymbol);
  const last = state.candles.at(-1);
  $('chart-heading').childNodes[0].nodeValue = state.chartSymbol;
  $('chart-market').textContent = meta ? meta.market.toUpperCase() : '';
  if (!last) return;
  const price = state.price ?? last.close;
  $('chart-price').textContent = fmtPrice(price);
  const prev = state.candles.at(-2);
  const ref = prev ? prev.close : last.open;
  const change = ref ? ((price - ref) / ref) * 100 : 0;
  const changeEl = $('chart-change');
  changeEl.textContent = `${fmtPct(change)} vs prev`;
  changeEl.classList.toggle('is-up', change >= 0);
  changeEl.classList.toggle('is-down', change < 0);
  $('chart-ohlc').innerHTML = ['O', 'H', 'L', 'C']
    .map((label, i) => `<span>${label} <b>${fmtPrice([last.open, last.high, last.low, last.close][i])}</b></span>`)
    .join('');
  const first = state.candles[0];
  const span = last.openTime - first.openTime;
  const bars = state.candles.length;
  $('chart-range').textContent = `${bars} bars · ${span >= 86_400_000 ? `${(span / 86_400_000).toFixed(1)} days` : `${Math.round(span / 3_600_000)} h`}`;
  renderBadges();
}

function renderBot() {
  const bot = state.bot;
  if (!bot) return;
  const run = bot.run;
  const status = run?.status ?? 'idle';
  const pill = $('bot-state');
  pill.textContent = status === 'idle' ? 'IDLE' : status.toUpperCase();
  pill.className = `pill pill-state is-${status}`;
  const running = status === 'running';
  const paused = status === 'paused';
  $('btn-start').hidden = running || paused;
  $('btn-start').textContent = bot.stats?.trades ? 'Start new run' : 'Start bot';
  $('btn-pause').hidden = !(running || paused);
  $('btn-pause').textContent = paused ? 'Resume' : 'Pause';
  $('btn-stop').hidden = !(running || paused);
  const note = $('run-note');
  const message = run?.note
    ? run.note
    : run
      ? `${run.symbol} ${run.timeframe} · ${run.strategy} · ${Math.round(run.speed)}× · risk ${run.risk_pct}%`
      : '';
  note.textContent = message;
  note.hidden = !message;
  if (run?.strategy && !running && !paused && state.lastRunId !== run.id) {
    state.lastRunId = run.id;
    $('strategy-select').value = run.strategy;
    renderParams();
    renderStrategyHint();
  }
  $('strategy-select').disabled = running || paused;
  $('risk-input').disabled = running || paused;
  $('leverage-select').disabled = running || paused;
  for (const id of ['max-positions', 'daily-loss', 'break-even', 'trailing', 'session-filter', 'session-start', 'session-end']) {
    $(id).disabled = running || paused;
  }
  const halted = bot.halted;
  $('halt-banner').hidden = !halted;
  if (halted) {
    $('halt-text').textContent = `${halted.reason ?? 'Daily loss limit hit.'} New entries stay blocked until 00:00 UTC.`;
  }
  const risk = bot.risk;
  const daily = bot.daily;
  if (risk && daily) {
    const session = bot.session?.enabled
      ? ` · session ${bot.session.open ? 'open' : 'closed'} (${bot.session.label})`
      : '';
    $('risk-hint').textContent = `Max ${risk.maxPositions} · daily stop ${risk.dailyLossPct}% · today ${fmtMoney(daily.pnl, { sign: true })} of ${fmtMoney(-daily.limit)}${session}`;
  }
  for (const btn of $('mode-toggle').querySelectorAll('button')) btn.disabled = running || paused;
  if (run && (running || paused) && run.leverage) $('leverage-select').value = String(Math.round(run.leverage));
  const last = bot.lastRun;
  $('btn-resume-last').hidden = running || paused || !last;
  if (last) $('btn-resume-last').textContent = `Resume last run · ${last.symbol} ${last.strategy}`;
  renderBadges();
}

function renderAccount() {
  const bot = state.bot;
  if (!bot) return;
  const account = bot.account;
  $('account-equity').textContent = fmtMoney(account.equity);
  const delta = account.equity - account.initialBalance;
  const deltaEl = $('account-delta');
  deltaEl.textContent = `${fmtMoney(delta, { sign: true })} (${fmtPct((delta / account.initialBalance) * 100)})`;
  deltaEl.classList.toggle('is-up', delta >= 0);
  deltaEl.classList.toggle('is-down', delta < 0);
  $('account-balance').textContent = fmtMoney(account.balance);
  const openEl = $('account-open');
  openEl.textContent = fmtMoney(account.unrealized, { sign: true });
  openEl.classList.toggle('is-up', account.unrealized >= 0);
  openEl.classList.toggle('is-down', account.unrealized < 0);
  const stats = bot.stats ?? {};
  $('account-trades').textContent = String(stats.trades ?? 0);
  $('account-winrate').textContent = stats.trades ? `${((stats.wins / stats.trades) * 100).toFixed(0)}%` : '—';
  const wallet = bot.wallet;
  const freeEl = $('account-free');
  const marginEl = $('account-margin');
  if (wallet) {
    freeEl.textContent = fmtMoney(wallet.freeMargin);
    freeEl.title = `${fmtMoney(wallet.usedMargin)} used · exposure ${fmtMoney(wallet.exposure)} · buying power ${fmtMoney(wallet.buyingPower)}`;
    marginEl.textContent = wallet.marginLevel == null ? '—' : `${wallet.marginLevel.toFixed(2)}×`;
    marginEl.title = wallet.marginLevel == null
      ? 'No margin in use'
      : `${wallet.effectiveLeverage}× effective on ${wallet.highestLeverage}× positions`;
  }
}

function renderPositions() {
  const bot = state.bot;
  const open = bot?.openPositions ?? [];
  $('position-count').textContent = String(open.length);
  const body = $('position-body');
  if (!open.length) {
    body.innerHTML = '<p class="empty-inline">Flat. The EA is waiting for a signal.</p>';
    chart.setPosition(null);
    return;
  }
  chart.setPosition(open[0]);
  body.innerHTML = '';
  for (const pos of open) {
    const d = decimalsFor(pos.symbol);
    const pnl = pos.unrealized ?? 0;
    const card = document.createElement('div');
    card.className = 'position-card';
    const tag = Number(pos.trail_active)
      ? '<span class="trail-tag">trailing</span>'
      : Number(pos.be_moved) ? '<span class="trail-tag">break-even</span>' : '';
    card.innerHTML = `
      <div class="position-head">
        <span class="side-pill ${pos.side}">${pos.side}</span>
        <span class="num">${pos.qty.toLocaleString('en-US')} ${metaFor(pos.symbol)?.base ?? ''}</span>
        ${tag}
        <strong class="num ${pnl >= 0 ? 'is-up' : 'is-down'}">${fmtMoney(pnl, { sign: true })}</strong>
      </div>
      <div class="position-levels">
        <div><span>Entry</span><b>${pos.entry_price.toFixed(d)}</b></div>
        <div><span>Stop</span><b>${Number(pos.sl).toFixed(d)}</b></div>
        <div><span>Target</span><b>${Number(pos.tp).toFixed(d)}</b></div>
      </div>
      <div class="position-foot">
        <span>${new Date(pos.opened_at).toLocaleTimeString()} · ${pos.mode}</span>
        <button class="btn btn-sm btn-danger-ghost" data-close="${pos.id}">Close</button>
      </div>`;
    const button = card.querySelector('[data-close]');
    button?.addEventListener('click', async () => {
      button.disabled = true;
      try {
        state.bot = await post('/api/bot/close', { id: pos.id });
        renderAll();
        toast('Position closed');
        loadTrades();
      } catch (err) {
        toast(err.message, true);
        button.disabled = false;
      }
    });
    body.append(card);
  }
}

function renderTrades() {
  const list = $('trade-list');
  const trades = state.trades;
  $('trades-count').textContent = `${trades.length} fill${trades.length === 1 ? '' : 's'}`;
  $('trades-empty').hidden = trades.length > 0;
  list.innerHTML = '';
  for (const trade of trades) {
    const d = decimalsFor(trade.symbol);
    const row = document.createElement('div');
    row.className = 'trade-row';
    const win = trade.pnl > 0;
    row.innerHTML = `
      <span class="side-pill ${trade.side}">${trade.side}</span>
      <span class="trade-sym">${trade.symbol}</span>
      <span class="trade-prices"><b>${Number(trade.entry_price).toFixed(d)}</b> → <b>${Number(trade.exit_price).toFixed(d)}</b></span>
      <span class="trade-reason" title="${trade.close_reason ?? ''}">${trade.close_reason ?? ''}</span>
      <span class="trade-pnl ${win ? 'is-up' : 'is-down'}">${fmtMoney(trade.pnl, { sign: true })}</span>
      <span class="trade-time">${new Date(trade.closed_at).toLocaleString(undefined, { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' })}</span>
    `;
    list.append(row);
  }
  chart.setTrades(trades);
}

function renderEquity() {
  const points = state.equity;
  $('spark-empty').hidden = points.length > 1;
  drawSparkline($('spark'), points, { baseline: state.bot?.account?.initialBalance });
  if (points.length > 1) {
    const first = new Date(points[0].ts).toLocaleTimeString();
    const last = new Date(points.at(-1).ts).toLocaleTimeString();
    $('perf-range').textContent = `${first} → ${last}`;
  } else {
    $('perf-range').textContent = '—';
  }
}

function renderPerformance() {
  const trades = state.trades;
  const net = trades.reduce((sum, t) => sum + (t.pnl ?? 0), 0);
  const wins = trades.filter((t) => t.pnl > 0).reduce((sum, t) => sum + t.pnl, 0);
  const losses = Math.abs(trades.filter((t) => t.pnl < 0).reduce((sum, t) => sum + t.pnl, 0));
  const fees = trades.reduce((sum, t) => sum + (t.fee ?? 0), 0);
  const netEl = $('perf-net');
  netEl.textContent = fmtMoney(net, { sign: true });
  netEl.className = `num ${net >= 0 ? 'is-up' : 'is-down'}`;
  $('perf-pf').textContent = trades.length ? (losses > 0 ? (wins / losses).toFixed(2) : '∞') : '—';
  $('perf-avg').textContent = trades.length ? fmtMoney(net / trades.length, { sign: true }) : '—';
  $('perf-fees').textContent = fmtMoney(fees);
}

/* ---------- futures ideas + news ---------- */

function renderIdeas() {
  const data = state.ideas;
  if (!data) return;
  const list = $('idea-list');
  list.innerHTML = '';
  $('futures-tf').textContent = data.timeframe;
  const scope = UNIVERSE_LABELS[state.universe] ?? 'All markets';
  $('futures-note').textContent = `${scope} · ${data.note ?? 'not financial advice.'}`;
  const items = (data.items ?? []).filter((it) => !it.error);
  const errors = (data.items ?? []).filter((it) => it.error);
  // A selection from an older scan would arm levels the trader can no longer see.
  if (state.selectedIdea && !items.some((it) => it.symbol === state.selectedIdea.symbol && it.direction === state.selectedIdea.direction)) {
    state.selectedIdea = null;
  }
  $('futures-empty').hidden = items.length > 0;
  $('futures-empty').textContent = items.length
    ? ''
    : errors.length
      ? errors.map((it) => `${it.symbol}: ${it.error}`).join(' · ')
      : 'No futures markets available on this desk.';
  for (const idea of items) list.append(ideaCard(idea));
  const tradeable = items.filter((it) => it.tradeable && it.side);
  const submit = $('btn-submit-signals');
  submit.disabled = !tradeable.length || state.bot?.run?.status !== 'running';
  submit.title = tradeable.length
    ? state.bot?.run?.status === 'running'
      ? `Open ${tradeable.length} position${tradeable.length === 1 ? '' : 's'} from this scan`
      : 'Start the EA first — submitted signals open positions inside a running run'
    : 'Scan for a long or short first';
  renderLessons(data.learning);
  updateApplyBar();
}

function renderLessons(learning) {
  const box = $('idea-lessons');
  if (!learning) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  $('lesson-advice').textContent = learning.advice;
  const list = $('lesson-list');
  list.innerHTML = '';
  for (const lesson of learning.conclusions ?? []) {
    const row = document.createElement('li');
    row.className = `lesson is-${lesson.verdict}`;
    const tag = document.createElement('span');
    tag.className = 'lesson-tag';
    tag.textContent = lesson.verdict;
    const text = document.createElement('span');
    text.textContent = lesson.text;
    row.append(tag, text);
    list.append(row);
  }
  const overall = learning.overall;
  if (!(learning.conclusions ?? []).length) {
    const row = document.createElement('li');
    row.className = 'lesson is-thin';
    row.textContent = `${overall.trades} closed trades stored — a pattern needs ${learning.minSample} before it counts.`;
    list.append(row);
  }
}

function ideaCard(idea) {
  const d = decimalsFor(idea.symbol);
  const tone = idea.direction === 'LONG' ? 'long' : idea.direction === 'SHORT' ? 'short' : 'wait';
  const card = document.createElement('article');
  card.className = `idea-card${idea.rank === 1 ? ' is-top' : ''}`;
  const levels = (value) => (value == null ? '—' : Number(value).toFixed(d));
  const [instrument, ...qualifier] = String(idea.contract ?? idea.symbol).split(' ');
  const suffix = qualifier.join(' ');
  card.innerHTML = `
    <div class="idea-head">
      <span class="side-pill ${tone}">${idea.direction}</span>
      <span class="idea-symbol">${instrument}${suffix ? `<em>${suffix}</em>` : ''}</span>
      <span class="idea-confidence">${idea.confidence}% · score ${idea.score}</span>
    </div>
    ${idea.tradeable
      ? `<div class="idea-levels">
          <div><span>Entry</span><b>${levels(idea.entry)}</b></div>
          <div><span>Stop</span><b>${levels(idea.stop)}</b></div>
          <div><span>Target</span><b>${levels(idea.target)}</b></div>
        </div>
        <div class="idea-meta">
          <span>${idea.leverage}× lev</span>
          <span>margin ${fmtMoney(idea.margin)}</span>
          <span>risk ${fmtMoney(idea.riskUsd)}</span>
          <span>${idea.strategyHint}</span>
          ${idea.marginCapped ? '<span>margin-capped</span>' : ''}
        </div>`
      : idea.direction === 'WAIT'
        ? '<div class="idea-reason">No trade — the score sits inside the neutral band.</div>'
        : '<div class="idea-reason">Signal is there, but the position sizes to zero at this equity, risk and leverage.</div>'}
    <div class="idea-reason">${(idea.reasons ?? []).slice(0, 2).join(' · ')}${idea.source === 'sim' ? ' · sim feed' : ''}</div>
    ${idea.history ? `<div class="idea-history">History ${idea.history.wins}/${idea.history.n} wins (${idea.history.winRate}%), ${fmtMoney(idea.history.avgPnl)} avg · confidence ${idea.historyAdj >= 0 ? '+' : ''}${idea.historyAdj}</div>` : ''}
    <div class="idea-actions">
      <button class="btn btn-sm btn-ghost" type="button" data-load>Load ${idea.timeframe} chart</button>
      ${idea.tradeable ? '<button class="btn btn-sm btn-primary" type="button" data-apply>Apply scan results</button>' : ''}
    </div>`;
  card.querySelector('[data-load]').addEventListener('click', (event) => {
    event.stopPropagation();
    useIdea(idea);
  });
  card.querySelector('[data-apply]')?.addEventListener('click', (event) => {
    event.stopPropagation();
    applyIdea(idea);
  });
  card.addEventListener('click', (event) => {
    if (event.target.closest('button')) return;
    selectIdea(idea);
  });
  if (state.selectedIdea?.symbol === idea.symbol && state.selectedIdea?.direction === idea.direction) {
    card.classList.add('is-selected');
  }
  return card;
}

function useIdea(idea) {
  state.chartSymbol = idea.symbol;
  state.chartTf = idea.timeframe;
  if (idea.strategyHint) {
    $('strategy-select').value = idea.strategyHint;
    renderParams();
    renderStrategyHint();
  }
  syncControlState();
  loadChart();
  document.querySelector('.ea-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  toast(idea.direction === 'WAIT'
    ? `${idea.symbol} ${idea.timeframe} loaded — no setup yet`
    : `${idea.symbol} ${idea.timeframe} loaded — ${idea.direction} ${idea.leverage}× idea`);
}

function renderNews() {
  const data = state.news;
  if (!data) return;
  const news = data.today;
  $('news-day').textContent = news?.day ?? '—';
  $('news-summary').textContent = news?.summary
    ?? "A briefing is written once per UTC day from this desk's own candles and trades.";
  const items = $('news-items');
  items.innerHTML = '';
  for (const item of news?.items ?? []) {
    const row = document.createElement('div');
    row.className = `news-item${item.tone === 'up' ? ' is-up' : item.tone === 'down' ? ' is-down' : ''}`;
    const title = document.createElement('h4');
    title.textContent = item.title;
    const body = document.createElement('p');
    body.textContent = item.body;
    row.append(title, body);
    items.append(row);
  }
  const history = $('news-history');
  history.innerHTML = '';
  const earlier = (data.history ?? []).slice(1, 6);
  history.hidden = earlier.length === 0;
  for (const day of earlier) {
    const row = document.createElement('div');
    const label = document.createElement('b');
    label.textContent = day.day;
    row.append(label, document.createTextNode(day.title.replace(`${day.day}: `, '')));
    history.append(row);
  }
}

/* ---------- actions ---------- */

function riskPayload() {
  return {
    maxPositions: Number($('max-positions').value) || 1,
    dailyLossPct: Number($('daily-loss').value),
    breakEven: { enabled: $('break-even').value === '1', atr: 1 },
    trailing: { enabled: $('trailing').value === '1', startAtr: 1.5, atr: 1.2 },
    sessions: {
      enabled: $('session-filter').checked,
      startHour: Number($('session-start').value),
      endHour: Number($('session-end').value),
    },
  };
}

async function clearHalt() {
  const btn = $('btn-clear-halt');
  btn.disabled = true;
  try {
    state.bot = await post('/api/bot/clear-halt');
    renderAll();
    toast('Daily loss halt cleared');
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function startBot() {
  const btn = $('btn-start');
  btn.disabled = true;
  const strategy = $('strategy-select').value;
  const body = {
    symbol: state.chartSymbol,
    timeframe: state.chartTf,
    strategy,
    params: state.params[strategy] ?? {},
    mode: state.mode,
    venue: state.mode === 'paper' ? undefined : state.venue || undefined,
    speed: state.speed,
    riskPct: Number($('risk-input').value) || 1,
    leverage: Number($('leverage-select').value) || 1,
    risk: riskPayload(),
  };
  try {
    state.bot = await post('/api/bot/start', body);
    renderAll();
    toast(`Bot running on ${body.symbol} ${body.timeframe}`);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function togglePause() {
  const paused = state.bot?.run?.status === 'paused';
  try {
    state.bot = await post(paused ? '/api/bot/resume' : '/api/bot/pause');
    renderAll();
  } catch (err) {
    toast(err.message, true);
  }
}

async function stopBot() {
  try {
    state.bot = await post('/api/bot/stop', {});
    renderAll();
    await loadTrades();
    toast('Bot stopped, positions closed');
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------- backtest ---------- */

function renderBacktestForm() {
  const symbol = $('bt-symbol');
  symbol.innerHTML = state.symbols
    .map((s) => `<option value="${s.symbol}" label="${symbolLabel(s)}"></option>`)
    .join('');
  symbol.value = state.chartSymbol;
  const tf = $('bt-timeframe');
  tf.innerHTML = Object.keys(TF_MS).map((t) => `<option value="${t}">${t.toUpperCase()}</option>`).join('');
  tf.value = state.chartTf;
  const strat = $('bt-strategy');
  strat.innerHTML = state.strategies.map((s) => `<option value="${s.id}">${s.name}</option>`).join('');
  strat.value = $('strategy-select').value;
}

function openBacktest() {
  renderBacktestForm();
  $('bt-dialog').showModal();
}

async function runBacktest() {
  const btn = $('btn-run-bt');
  btn.disabled = true;
  const strategy = $('bt-strategy').value;
  $('bt-note').textContent = 'Crunching candles…';
  try {
    const result = await post('/api/backtest', {
      symbol: $('bt-symbol').value,
      timeframe: $('bt-timeframe').value,
      strategy,
      params: state.params[strategy] ?? {},
      bars: Number($('bt-bars').value),
      riskPct: Number($('risk-input').value) || 1,
    });
    const m = result.metrics;
    const cells = [
      ['Net P/L', fmtMoney(m.net, { sign: true }), m.net >= 0],
      ['Win rate', `${m.winRate}%`],
      ['Profit factor', m.profitFactor.toFixed(2)],
      ['Max drawdown', `-${m.maxDrawdownPct}%`],
      ['Trades', String(m.trades)],
      ['Avg trade', fmtMoney(m.avgTrade, { sign: true })],
      ['Sharpe', m.sharpe.toFixed(2)],
      ['Best / worst', `${fmtMoney(m.best)} / ${fmtMoney(m.worst)}`],
    ];
    $('bt-metrics').innerHTML = cells
      .map(([label, value, up]) => `<div><span>${label}</span><strong class="${up === undefined ? '' : up ? 'is-up' : 'is-down'}">${value}</strong></div>`)
      .join('');
    $('bt-results').hidden = false;
    drawSparkline($('bt-spark'), result.curve, { baseline: result.startBalance });
    const strategyName = state.strategies.find((s) => s.id === strategy)?.name ?? strategy;
    $('bt-summary').textContent = `${result.symbol} ${result.timeframe} · ${strategyName} · ${result.bars} bars · ${result.metrics.trades} trades · fee 0.01% per side · end balance ${fmtMoney(result.endBalance)}`;
    $('bt-note').textContent = 'Paper fills with spread, slippage and fees — same code path as the live bot.';
  } catch (err) {
    $('bt-note').textContent = err.message;
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

/* ---------- compare and walk-forward ---------- */

function metricsTable(rows, columns) {
  return `<table class="mini-table"><thead><tr>${['EA', ...columns.map((c) => c.label)].map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows
    .map((row) => `<tr><th>${row.name}</th>${columns.map((col) => `<td class="${row[col.grow] !== undefined ? (row[col.grow] >= 0 ? 'is-up' : 'is-down') : ''}">${col.render(row)}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
}

async function runCompare() {
  const btn = $('btn-compare');
  btn.disabled = true;
  $('bt-note').textContent = 'Comparing EAs…';
  try {
    const result = await post('/api/compare', {
      symbol: $('bt-symbol').value,
      timeframe: $('bt-timeframe').value,
      bars: Number($('bt-bars').value),
      riskPct: Number($('risk-input').value) || 1,
    });
    const rows = [...result.rows, result.buyHold];
    $('cmp-table').innerHTML = metricsTable(rows, [
      { label: 'Net P/L', grow: 'net', render: (r) => fmtMoney(r.metrics.net, { sign: true }) },
      { label: 'Win %', render: (r) => `${r.metrics.winRate}%` },
      { label: 'PF', render: (r) => r.metrics.profitFactor.toFixed(2) },
      { label: 'Max DD', render: (r) => `-${r.metrics.maxDrawdownPct}%` },
      { label: 'Trades', render: (r) => String(r.metrics.trades) },
    ]);
    const best = [...result.rows].sort((a, b) => b.metrics.net - a.metrics.net)[0];
    $('cmp-summary').textContent = `${best.metrics.net >= result.buyHold.metrics.net ? `${best.name} beats buy & hold` : `Buy & hold beats every EA on this window`} · ${result.symbol} ${result.timeframe} · ${result.bars} bars`;
    $('cmp-results').hidden = false;
    $('bt-note').textContent = 'All EAs ran the same candles, fills and fees; buy & hold is the do-nothing benchmark.';
  } catch (err) {
    $('bt-note').textContent = err.message;
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function runWalkForward() {
  const btn = $('btn-walkforward');
  btn.disabled = true;
  $('bt-note').textContent = 'Walk-forward running…';
  try {
    const result = await post('/api/walkforward', {
      symbol: $('bt-symbol').value,
      timeframe: $('bt-timeframe').value,
      strategy: $('bt-strategy').value,
      params: state.params[$('bt-strategy').value] ?? {},
      bars: Number($('bt-bars').value),
      riskPct: Number($('risk-input').value) || 1,
      folds: 3,
    });
    $('wf-table').innerHTML = metricsTable(
      result.foldRows.map((f) => ({ name: `Fold ${f.index} (OOS)`, ...f.outOfSample })),
      [
        { label: 'Net P/L', grow: 'net', render: (r) => fmtMoney(r.net, { sign: true }) },
        { label: 'Win %', render: (r) => `${r.winRate}%` },
        { label: 'PF', render: (r) => r.profitFactor.toFixed(2) },
        { label: 'Trades', render: (r) => String(r.trades) },
      ]
    );
    const oos = result.outOfSample;
    $('wf-summary').textContent = `Out-of-sample: ${oos.net >= 0 ? 'profitable' : 'losing'} ${fmtMoney(oos.net, { sign: true })} (${oos.netPct}%) · ${oos.profitableFolds}/${result.folds} folds profitable · ${oos.trades} trades · in-sample total ${fmtMoney(result.inSample.totalNet, { sign: true })} · efficiency ${result.efficiency === null ? 'n/a' : `${result.efficiency}%`}`;
    $('wf-results').hidden = false;
    $('bt-note').textContent = 'Each fold re-picks parameters on past data, then trades data it has never seen.';
  } catch (err) {
    $('bt-note').textContent = err.message;
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
}

/* ---------- live stream ---------- */

let streamAlive = false;

function connectStream() {
  if (state.stream && state.stream.readyState !== EventSource.CLOSED) return;
  const es = new EventSource('/api/stream');
  state.stream = es;

  es.addEventListener('open', () => {
    streamAlive = true;
    $('link-dot').classList.remove('is-down');
  });
  es.addEventListener('hello', (event) => {
    const data = JSON.parse(event.data);
    if (data.state) {
      state.bot = data.state;
      renderBot();
      renderAccount();
      renderPositions();
    }
  });
  es.addEventListener('status', (event) => {
    state.bot = JSON.parse(event.data);
    renderBot();
    renderAccount();
    renderPositions();
    renderGate();
    renderTarget();
    renderAuto();
  });
  es.addEventListener('trade', () => {
    loadTrades();
    loadEquity();
    loadGate().catch(() => {});
  });
  es.addEventListener('news', () => {
    loadNews();
  });
  es.addEventListener('equity', (event) => {
    const point = JSON.parse(event.data);
    state.equity.push({ ts: point.ts, equity: point.equity, balance: point.balance });
    if (state.equity.length > 300) state.equity.shift();
    renderEquity();
  });
  es.addEventListener('candle', (event) => {
    const data = JSON.parse(event.data);
    if (data.symbol !== state.chartSymbol || data.timeframe !== state.chartTf) return;
    upsertCandle({ ...data.candle, source: data.source });
    state.price = data.candle.close;
    chart.setSeries({ candles: state.candles, decimals: decimalsFor(state.chartSymbol), stepMs: TF_MS[state.chartTf] });
    chart.setPrice(state.price);
    renderChartHeader();
  });
  es.addEventListener('tick', (event) => {
    const data = JSON.parse(event.data);
    if (data.symbol !== state.chartSymbol || data.timeframe !== state.chartTf) return;
    state.marketNow = data.simNow ?? data.ts ?? Date.now();
    if (data.forming) {
      upsertCandle({ ...data.forming, source: data.source });
      chart.setSeries({ candles: state.candles, decimals: decimalsFor(state.chartSymbol), stepMs: TF_MS[state.chartTf] });
    }
    state.price = data.price ?? state.price;
    chart.setPrice(state.price);
    renderChartHeader();
  });
  es.onerror = () => {
    streamAlive = false;
    $('link-dot').classList.add('is-down');
  };
}

function upsertCandle(candle) {
  const list = state.candles;
  const index = list.findIndex((c) => c.openTime === candle.openTime);
  if (index >= 0) list[index] = { ...list[index], ...candle };
  else if (!list.length || candle.openTime > list.at(-1).openTime) list.push(candle);
  if (list.length > 420) list.splice(0, list.length - 420);
}

boot();

/* ---------- exchange profiles ---------- */

const KEY_LABELS = {
  BINANCE_TESTNET_API_KEY: 'Binance API key',
  BINANCE_TESTNET_API_SECRET: 'Binance secret key',
  BYBIT_API_KEY: 'Bybit API key',
  BYBIT_API_SECRET: 'Bybit API secret',
  EXNESS_BRIDGE_URL: 'Exness bridge URL',
  EXNESS_BRIDGE_TOKEN: 'Exness bridge token',
  OANDA_API_TOKEN: 'OANDA API token',
  OANDA_ACCOUNT_ID: 'OANDA account id',
};

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtUsd = (n) => (n == null || !Number.isFinite(Number(n)) ? '—' : `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
const pctText = (n) => (n == null || !Number.isFinite(Number(n)) ? '—' : `${Number(n) > 0 ? '+' : ''}${Number(n).toFixed(2)}%`);
const toneClass = (n) => (n == null || !Number.isFinite(Number(n)) || Number(n) === 0 ? '' : Number(n) > 0 ? 'is-long' : 'is-short');

function modePill(profile) {
  const map = {
    paper: ['PAPER', 'pill-quiet'],
    live: ['LIVE', 'pill-live'],
    error: ['KEYS REFUSED', 'pill-error'],
    unconfigured: ['NO KEYS', 'pill-quiet'],
  };
  const [label, cls] = map[profile.mode] ?? map.unconfigured;
  return `<span class="pill ${cls}">${label}</span>`;
}

function renderTopMode() {
  const wrap = $('top-mode');
  if (!wrap) return;
  const mode = state.bot?.run?.mode ?? state.mode ?? 'paper';
  const live = (state.platforms ?? []).some((p) => p.connected && p.kind !== 'paper' && p.kind !== 'data');
  for (const btn of wrap.querySelectorAll('button[data-mode]')) {
    const target = btn.dataset.mode;
    const active = target === 'live' ? mode === 'live' : mode !== 'live';
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    if (target === 'live') {
      btn.disabled = !live;
      btn.title = live
        ? 'Real orders on the venue with keys entered'
        : 'Enter and validate an exchange API key first — Live stays off until a venue answers';
    }
  }
}

function setExecutionMode(mode) {
  state.mode = mode;
  syncControlState();
  syncVenueField();
  renderBadges();
  renderTopMode();
  if (mode === 'testnet') {
    toast('Testnet needs BINANCE_TESTNET_API_KEY and _SECRET in .env, otherwise it falls back to paper');
  }
  if (mode === 'live') {
    const platform = platformById(state.venue);
    toast(platform?.connected
      ? `Live orders will go to ${platform.name} with real money`
      : `${platform?.name ?? 'This venue'} has no keys set, so live orders fill on paper`);
  }
}

async function loadProfiles() {
  const button = $('btn-profiles-refresh');
  if (button) {
    button.disabled = true;
    button.textContent = 'Checking exchanges…';
  }
  try {
    state.profiles = await api('/api/profiles');
    renderProfiles();
  } catch (err) {
    toast(`Balance refresh failed: ${err.message}`, true);
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = 'Refresh balances';
    }
  }
}

function renderProfiles() {
  const data = state.profiles;
  if (!data) return;
  const totals = data.totals;
  $('profiles-total-balance').textContent = `${fmtUsd(totals.balance)}${totals.mixed ? ' mixed' : ''}`;
  const dayEl = $('profiles-total-day');
  dayEl.textContent = `${pctText(totals.dayPct)} · ${fmtUsd(totals.dayPnl)}`;
  dayEl.className = toneClass(totals.dayPct);
  const weekEl = $('profiles-total-week');
  weekEl.textContent = `${pctText(totals.weekPct)} · ${fmtUsd(totals.weekPnl)}`;
  weekEl.className = toneClass(totals.weekPct);
  $('profiles-accounts').textContent = `${totals.accounts} of ${data.profiles.length}`;
  $('profiles-updated').textContent = `updated ${new Date(data.updatedAt).toLocaleTimeString()}`;
  $('profiles-note').textContent = totals.mixed
    ? `Balances are added as-is; these venues report in other currencies (${totals.mixedCurrencies.join(', ')}) and are not converted.`
    : 'Balances are read from each exchange with its own keys; a venue without keys lists what it still needs instead of failing.';

  const grid = $('profile-grid');
  grid.innerHTML = '';
  if (!data.profiles.length) {
    grid.innerHTML = '<p class="empty-inline">No exchange profiles in this build.</p>';
  }
  for (const profile of data.profiles) grid.append(profileCard(profile));
  renderTopMode();
}

function profileCard(profile) {
  const open = state.openProfile === profile.id;
  const card = document.createElement('article');
  card.className = `profile-card${open ? ' is-open' : ''}`;
  card.dataset.profile = profile.id;
  const head = document.createElement('button');
  head.type = 'button';
  head.className = 'profile-head';
  head.setAttribute('aria-expanded', open ? 'true' : 'false');
  head.innerHTML = `
    <span class="profile-id"><span class="profile-name">${esc(profile.name)}</span>${modePill(profile)}</span>
    <span class="profile-money">
      <strong>${fmtUsd(profile.balance)}</strong>
      <small>${esc(profile.currency ?? (profile.balance == null ? 'no balance' : ''))}</small>
    </span>
    <span class="profile-day ${toneClass(profile.dayPct)}">${pctText(profile.dayPct)} today · ${fmtUsd(profile.dayPnl)} · ${profile.trades.total} trades${profile.trades.open ? ` · ${profile.trades.open} open` : ''}</span>`;
  head.addEventListener('click', () => {
    state.openProfile = state.openProfile === profile.id ? null : profile.id;
    renderProfiles();
  });
  card.append(head);
  if (open) card.append(profileBody(profile));
  return card;
}

function profileBody(profile) {
  const body = document.createElement('div');
  body.className = 'profile-body';

  const stats = document.createElement('p');
  stats.className = 'profile-stats';
  stats.innerHTML = `
    <span>Win rate <b>${profile.trades.winRate == null ? '—' : `${profile.trades.winRate.toFixed(1)}%`}</b></span>
    <span>Closed <b>${profile.trades.total}</b></span>
    <span>7-day <b class="${toneClass(profile.weekPct)}">${pctText(profile.weekPct)}</b></span>
    <span>Source <b>${profile.mode === 'paper' ? 'paper account' : profile.mode === 'live' ? 'exchange' : 'none'}</b></span>`;
  body.append(stats);

  if (profile.error) {
    const err = document.createElement('p');
    err.className = 'profile-error';
    err.textContent = profile.error;
    body.append(err);
  }

  const table = document.createElement('table');
  table.className = 'profile-days';
  const rows = profile.daily ?? [];
  table.innerHTML = `<caption>Daily closed-trade result · last ${rows.length} days</caption>
    <thead><tr><th>Day</th><th>Trades</th><th>Win %</th><th>P/L</th><th>Return</th></tr></thead>
    <tbody>${rows.map((day) => `<tr>
      <td>${esc(String(day.day).slice(5))}</td>
      <td>${day.trades || '—'}</td>
      <td>${day.winRate == null ? '—' : `${Math.round(day.winRate)}%`}</td>
      <td class="${toneClass(day.pnl)}">${day.trades ? fmtUsd(day.pnl) : '—'}</td>
      <td class="${toneClass(day.pct)}">${pctText(day.pct)}</td>
    </tr>`).join('')}</tbody>`;
  body.append(table);

  const marketField = document.createElement('label');
  marketField.className = 'field';
  const marketLabel = document.createElement('span');
  marketLabel.className = 'field-label';
  marketLabel.textContent = `Market on ${profile.name}`;
  const classes = [...new Set(profile.markets.map((m) => m.market))];
  const chosen = state.marketClass?.[profile.id] ?? 'all';
  if (classes.length > 1) {
    const filterRow = document.createElement('div');
    filterRow.className = 'segmented market-filter';
    filterRow.setAttribute('role', 'group');
    filterRow.setAttribute('aria-label', `Filter ${profile.name} markets by class`);
    const chips = [
      { id: 'all', label: 'All' },
      { id: 'crypto', label: 'Crypto' },
      { id: 'forex', label: 'Forex' },
      { id: 'stock', label: 'Shares' },
    ].filter((chip) => chip.id === 'all' || classes.includes(chip.id));
    for (const chip of chips) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = chip.label;
      btn.classList.toggle('is-active', chip.id === chosen);
      btn.setAttribute('aria-pressed', chip.id === chosen ? 'true' : 'false');
      btn.addEventListener('click', () => {
        state.marketClass = { ...(state.marketClass ?? {}), [profile.id]: chip.id };
        renderProfiles();
      });
      filterRow.append(btn);
    }
    body.append(filterRow);
  }
  const shown = chosen === 'all' ? profile.markets : profile.markets.filter((m) => m.market === chosen);
  const select = document.createElement('select');
  select.dataset.profileMarket = profile.id;
  select.setAttribute('aria-label', `Market on ${profile.name}`);
  const current = state.scanSymbols?.length === 1 ? state.scanSymbols[0] : null;
  const options = [`<option value="">${shown.length} instruments — pick one</option>`];
  for (const market of shown) {
    const kind = market.market === 'crypto' ? 'coin' : market.market === 'stock' ? 'share' : 'pair';
    options.push(`<option value="${esc(market.id)}"${market.id === current ? ' selected' : ''}>${esc(market.label)} · ${kind}</option>`);
  }
  select.innerHTML = options.join('');
  select.addEventListener('change', () => {
    if (select.value) pickMarket(profile, select.value);
  });
  marketField.append(marketLabel, select);
  body.append(marketField);

  if (profile.kind !== 'paper' && profile.keys?.length) {
    const form = document.createElement('form');
    form.className = 'profile-keys';
    const title = document.createElement('span');
    title.className = 'field-label';
    title.textContent = `${profile.name} keys`;
    form.append(title);
    for (const key of profile.keys) {
      const row = document.createElement('label');
      row.className = 'profile-key-row';
      const label = KEY_LABELS[key.name] ?? key.name;
      row.innerHTML = `<input type="password" autocomplete="off" spellcheck="false" name="${esc(key.name)}"
        placeholder="${esc(label)}${key.set ? ` — set (${key.hint})` : ' — required'}" aria-label="${esc(label)}">
        <span class="pill pill-quiet">${key.set ? 'set' : 'missing'}</span>`;
      form.append(row);
    }
    const button = document.createElement('button');
    button.type = 'submit';
    button.className = 'btn btn-sm btn-primary';
    button.textContent = 'Validate & save';
    const note = document.createElement('p');
    note.className = 'profile-error';
    note.hidden = true;
    form.append(button, note);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      const values = {};
      for (const input of form.querySelectorAll('input[name]')) {
        if (input.value.trim()) values[input.name] = input.value.trim();
      }
      if (!Object.keys(values).length) {
        note.hidden = false;
        note.textContent = 'Type at least one key value first.';
        return;
      }
      button.disabled = true;
      button.textContent = 'Checking with the exchange…';
      try {
        const res = await post('/api/profiles/keys', { platform: profile.id, values });
        if (!res.ok) throw new Error(res.error ?? 'The exchange refused these keys');
        state.profiles = res.profiles;
        state.platforms = await api('/api/platforms');
        renderProfiles();
        renderPlatforms();
        toast(`${profile.name} keys accepted — ${fmtUsd(res.account?.balance)} ${res.account?.currency ?? ''}`);
      } catch (err) {
        note.hidden = false;
        note.textContent = err.message;
        button.disabled = false;
        button.textContent = 'Validate & save';
      }
    });
    body.append(form);
  }
  return body;
}

/** Selecting a market on a profile loads its chart and points Auto Trade at that one instrument. */
async function pickMarket(profile, symbol) {
  const meta = metaFor(symbol);
  if (!meta) {
    toast(`${symbol} is not in this build's symbol book`, true);
    return;
  }
  state.scanSymbols = [symbol];
  state.universe = meta.market;
  state.chartSymbol = symbol;
  const universeSelect = $('universe-select');
  if (universeSelect) universeSelect.value = meta.market;
  try {
    await post('/api/settings/venues', { [meta.market]: profile.id });
    state.venue = profile.id;
    syncVenueField();
    renderBadges();
  } catch {
    /* venue stays as it was */
  }
  await Promise.all([loadChart(), loadRecommendations()]);
  toast(`${profile.name}: ${symbol} on the chart · Auto Trade now scans only ${symbol}`);
}

/* ---------- auto trade: apply scan results ---------- */

function selectIdea(idea) {
  state.selectedIdea = idea;
  renderIdeas();
}

function updateApplyBar() {
  const bar = $('apply-bar');
  if (!bar) return;
  const idea = state.selectedIdea;
  if (!idea) {
    bar.hidden = true;
    return;
  }
  const digits = decimalsFor(idea.symbol);
  const level = (value) => (value == null ? '—' : Number(value).toFixed(digits));
  const armed = state.bot?.scanPlans ?? [];
  bar.hidden = false;
  $('apply-summary').textContent = `${idea.symbol} ${idea.direction} · SL ${level(idea.stop)} · TP ${level(idea.target)} · ${armed.length} armed`;
  $('btn-apply-scan').disabled = !idea.tradeable;
}

async function applyIdea(idea) {
  if (!idea?.tradeable) {
    toast('That signal sizes to zero, so there is no level to arm', true);
    return;
  }
  try {
    const res = await post('/api/recommend/apply', {
      items: [{
        symbol: idea.symbol,
        side: idea.side,
        entry: idea.entry,
        stop: idea.stop,
        target: idea.target,
        confidence: idea.confidence,
      }],
    });
    if (!res.applied?.length) throw new Error(res.rejected?.[0]?.error ?? 'not applied');
    state.bot = await api('/api/bot');
    state.selectedIdea = idea;
    renderIdeas();
    toast(`${idea.symbol} armed — every ${String(idea.direction).toLowerCase()} entry uses SL ${idea.stop} and TP ${idea.target} until replaced`);
  } catch (err) {
    toast(`Apply failed: ${err.message}`, true);
  }
}

function wireProfiles() {
  $('btn-profiles-refresh')?.addEventListener('click', () => loadProfiles());
  $('btn-apply-scan')?.addEventListener('click', () => {
    if (state.selectedIdea) applyIdea(state.selectedIdea);
  });
  $('btn-apply-clear')?.addEventListener('click', () => {
    state.selectedIdea = null;
    renderIdeas();
  });
  updateApplyBar();
  renderTopMode();
}
