const MONO = '11px ui-monospace, "SF Mono", Menlo, monospace';

function vars() {
  const s = getComputedStyle(document.documentElement);
  const read = (name) => s.getPropertyValue(name).trim();
  return {
    text: read('--text'),
    muted: read('--muted'),
    accent: read('--accent'),
    long: read('--long'),
    short: read('--short'),
    border: read('--border'),
    surface2: read('--surface-2'),
    bg: read('--bg'),
  };
}

function fmtPrice(value, decimals = 5) {
  if (!Number.isFinite(value)) return '—';
  return value.toFixed(decimals);
}

function fmtTime(ts, withDate = false) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (!withDate) return `${hh}:${mm}`;
  return `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`;
}

export class CandleChart {
  constructor(canvas, { onHover } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.candles = [];
    this.trades = [];
    this.position = null;
    this.price = null;
    this.decimals = 5;
    this.stepMs = 60_000;
    this.hover = null;
    this.onHover = onHover;
    this.colors = vars();
    this.dpr = 1;
    this.width = 0;
    this.height = 0;
    this._bind();
    this._resize();
    const target = canvas.parentElement ?? canvas;
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => this._resize());
      this.observer.observe(target);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('resize', () => this._resize());
    }
  }

  _bind() {
    const move = (event) => {
      const rect = this.canvas.getBoundingClientRect();
      const x = event.clientX - rect.left;
      const y = event.clientY - rect.top;
      const layout = this._layout();
      if (!layout || x < layout.left || x > layout.left + layout.plotW || y < layout.top || y > layout.top + layout.plotH) {
        this._clearHover();
        return;
      }
      const index = Math.max(0, Math.min(this.candles.length - 1, layout.start + Math.floor((x - layout.left) / layout.barW)));
      const candle = this.candles[index];
      if (!candle) {
        this._clearHover();
        return;
      }
      this.hover = { index, x, y };
      this.draw();
      this.onHover?.({ candle, x, y, rect });
    };
    this.canvas.addEventListener('pointermove', move);
    this.canvas.addEventListener('pointerdown', move);
    this.canvas.addEventListener('pointerleave', () => this._clearHover());
  }

  _clearHover() {
    if (!this.hover) return;
    this.hover = null;
    this.draw();
    this.onHover?.(null);
  }

  _resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.max(1, Math.round(rect.width * this.dpr));
    this.canvas.height = Math.max(1, Math.round(rect.height * this.dpr));
    this.draw();
  }

  setSeries({ candles, decimals, stepMs }) {
    this.candles = candles ?? [];
    if (decimals != null) this.decimals = decimals;
    if (stepMs) this.stepMs = stepMs;
    this.draw();
  }

  setPrice(price) {
    this.price = price;
    this.draw();
  }

  setPosition(position) {
    this.position = position ?? null;
    this.draw();
  }

  setTrades(trades) {
    this.trades = trades ?? [];
    this.draw();
  }

  _layout() {
    if (!this.width || !this.candles.length) return null;
    const left = 6;
    const right = 62;
    const top = 10;
    const bottom = 22;
    const plotW = Math.max(10, this.width - left - right);
    const plotH = Math.max(10, this.height - top - bottom);
    const visible = Math.max(20, Math.min(this.candles.length, Math.floor(plotW / 7)));
    const start = this.candles.length - visible;
    let min = Infinity;
    let max = -Infinity;
    for (let i = start; i < this.candles.length; i += 1) {
      const c = this.candles[i];
      if (c.low < min) min = c.low;
      if (c.high > max) max = c.high;
    }
    const pos = this.position;
    if (pos) {
      for (const level of [pos.entry_price, pos.sl, pos.tp]) {
        if (Number.isFinite(level)) {
          min = Math.min(min, level);
          max = Math.max(max, level);
        }
      }
    }
    if (this.price) {
      min = Math.min(min, this.price);
      max = Math.max(max, this.price);
    }
    const pad = (max - min) * 0.08 || Math.abs(max) * 0.001 || 1;
    min -= pad;
    max += pad;
    return {
      left, top, plotW, plotH, start, visible,
      min, max,
      barW: plotW / visible,
      y: (price) => top + ((max - price) / (max - min)) * plotH,
      x: (index) => left + (index - start + 0.5) * (plotW / visible),
      xTime: (ts) => {
        const first = this.candles[start].openTime;
        const lastTs = this.candles[this.candles.length - 1].openTime;
        const span = Math.max(1, lastTs - first + this.stepMs);
        return left + ((ts - first) / span) * plotW;
      },
    };
  }

  draw() {
    const { ctx } = this;
    const c = this.colors;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.width, this.height);
    const layout = this._layout();
    if (!layout) {
      ctx.fillStyle = c.muted;
      ctx.font = MONO;
      ctx.textAlign = 'center';
      ctx.fillText('waiting for candles…', this.width / 2, this.height / 2);
      return;
    }
    const { left, top, plotW, plotH, min, max, start, visible, barW, y, x, xTime } = layout;

    // grid + price axis
    ctx.font = MONO;
    ctx.textBaseline = 'middle';
    const lines = 5;
    for (let i = 0; i <= lines; i += 1) {
      const price = min + ((max - min) * i) / lines;
      const yy = Math.round(y(price)) + 0.5;
      ctx.strokeStyle = c.border;
      ctx.globalAlpha = 0.55;
      ctx.beginPath();
      ctx.moveTo(left, yy);
      ctx.lineTo(left + plotW, yy);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = c.muted;
      ctx.textAlign = 'left';
      ctx.fillText(fmtPrice(price, this.decimals), left + plotW + 8, yy);
    }

    // time axis
    const labelEvery = Math.max(1, Math.round(visible / 5));
    const withDate = this.stepMs >= 3_600_000 || (this.candles.at(-1).openTime - this.candles[start].openTime) > 86_400_000;
    ctx.textAlign = 'center';
    ctx.fillStyle = c.muted;
    for (let i = start; i < this.candles.length; i += labelEvery) {
      if (i === start + 1 && visible < 40) continue;
      const xx = x(i);
      ctx.fillText(fmtTime(this.candles[i].openTime, withDate), xx, top + plotH + 12);
    }

    // candles
    const bodyW = Math.max(1.6, Math.min(11, barW * 0.62));
    for (let i = start; i < this.candles.length; i += 1) {
      const candle = this.candles[i];
      const up = candle.close >= candle.open;
      const color = up ? c.long : c.short;
      const cx = x(i);
      ctx.strokeStyle = color;
      ctx.fillStyle = color;
      ctx.globalAlpha = candle.forming ? 0.7 : 1;
      ctx.lineWidth = Math.max(1, Math.min(2, barW * 0.12));
      ctx.beginPath();
      ctx.moveTo(Math.round(cx) + 0.5, y(candle.high));
      ctx.lineTo(Math.round(cx) + 0.5, y(candle.low));
      ctx.stroke();
      const yo = y(candle.open);
      const yc = y(candle.close);
      const bodyTop = Math.min(yo, yc);
      const bodyH = Math.max(1.2, Math.abs(yc - yo));
      ctx.fillRect(cx - bodyW / 2, bodyTop, bodyW, bodyH);
      ctx.globalAlpha = 1;
    }

    // open position levels
    if (this.position) {
      const pos = this.position;
      const levels = [
        { price: pos.entry_price, color: c.accent, label: 'ENTRY', dash: [4, 4] },
        { price: pos.sl, color: c.short, label: 'SL', dash: [2, 4] },
        { price: pos.tp, color: c.long, label: 'TP', dash: [2, 4] },
      ];
      ctx.textAlign = 'left';
      for (const level of levels) {
        if (!Number.isFinite(level.price)) continue;
        const yy = Math.round(y(level.price)) + 0.5;
        if (yy < top || yy > top + plotH) continue;
        ctx.save();
        ctx.strokeStyle = level.color;
        ctx.globalAlpha = 0.7;
        ctx.setLineDash(level.dash);
        ctx.beginPath();
        ctx.moveTo(left, yy);
        ctx.lineTo(left + plotW, yy);
        ctx.stroke();
        ctx.restore();
        const text = `${level.label} ${fmtPrice(level.price, this.decimals)}`;
        ctx.font = MONO;
        const w = ctx.measureText(text).width + 10;
        ctx.fillStyle = c.surface2;
        ctx.globalAlpha = 0.92;
        ctx.fillRect(left + 2, yy - 8, w, 16);
        ctx.globalAlpha = 1;
        ctx.fillStyle = level.color;
        ctx.fillText(text, left + 7, yy + 0.5);
      }
    }

    // closed trade pins
    ctx.font = MONO;
    const firstTs = this.candles[start].openTime;
    const lastTs = this.candles.at(-1).openTime + this.stepMs;
    for (const trade of this.trades) {
      if (trade.opened_at < firstTs || trade.opened_at > lastTs) continue;
      const entryX = xTime(trade.opened_at);
      const entryY = y(trade.entry_price);
      const win = trade.pnl >= 0;
      const color = win ? c.long : c.short;
      ctx.beginPath();
      ctx.arc(entryX, entryY, 3, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.globalAlpha = 0.5;
      if (trade.closed_at && Number.isFinite(trade.exit_price)) {
        const exitX = xTime(trade.closed_at);
        const exitY = y(trade.exit_price);
        ctx.strokeStyle = color;
        ctx.setLineDash([2, 3]);
        ctx.beginPath();
        ctx.moveTo(entryX, entryY);
        ctx.lineTo(exitX, exitY);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.moveTo(exitX - 3, exitY - 3);
        ctx.lineTo(exitX + 3, exitY + 3);
        ctx.moveTo(exitX + 3, exitY - 3);
        ctx.lineTo(exitX - 3, exitY + 3);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    }

    // last price
    const lastPrice = this.price ?? this.candles.at(-1).close;
    if (Number.isFinite(lastPrice)) {
      const yy = Math.min(top + plotH, Math.max(top, y(lastPrice)));
      const up = lastPrice >= this.candles.at(-1).open;
      const color = up ? c.long : c.short;
      ctx.save();
      ctx.strokeStyle = color;
      ctx.globalAlpha = 0.55;
      ctx.setLineDash([3, 5]);
      ctx.beginPath();
      ctx.moveTo(left, yy);
      ctx.lineTo(left + plotW, yy);
      ctx.stroke();
      ctx.restore();
      const text = fmtPrice(lastPrice, this.decimals);
      ctx.font = MONO;
      const w = ctx.measureText(text).width + 12;
      const tagY = Math.min(this.height - 12, Math.max(10, yy));
      ctx.fillStyle = color;
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(left + plotW + 3, tagY - 9, w, 18, 4);
      else ctx.rect(left + plotW + 3, tagY - 9, w, 18);
      ctx.fill();
      ctx.fillStyle = c.bg;
      ctx.textAlign = 'left';
      ctx.fillText(text, left + plotW + 9, tagY + 0.5);
    }

    // crosshair
    if (this.hover) {
      const candle = this.candles[this.hover.index] ?? this.candles.at(-1);
      const xx = x(this.hover.index);
      const yy = y(candle.close);
      ctx.save();
      ctx.strokeStyle = c.muted;
      ctx.globalAlpha = 0.45;
      ctx.setLineDash([2, 4]);
      ctx.beginPath();
      ctx.moveTo(xx, top);
      ctx.lineTo(xx, top + plotH);
      ctx.moveTo(left, yy);
      ctx.lineTo(left + plotW, yy);
      ctx.stroke();
      ctx.restore();
    }
  }
}

export function drawSparkline(canvas, points, { color, baseline } = {}) {
  const ctx = canvas.getContext('2d');
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const rect = canvas.getBoundingClientRect();
  const width = rect.width;
  const height = rect.height;
  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  if (!points.length || width < 10) return;
  const theme = vars();
  const values = points.map((p) => (typeof p === 'number' ? p : p.equity));
  const ref = baseline ?? values[0];
  let min = Math.min(...values, ref);
  let max = Math.max(...values, ref);
  const pad = (max - min) * 0.15 || Math.abs(max) * 0.001 || 1;
  min -= pad;
  max += pad;
  const left = 2;
  const right = width - 2;
  const top = 6;
  const bottom = height - 6;
  const y = (v) => top + ((max - v) / (max - min)) * (bottom - top);
  const x = (i) => left + (i / Math.max(1, values.length - 1)) * (right - left);
  const stroke = color ?? (values.at(-1) >= ref ? theme.long : theme.short);

  ctx.strokeStyle = theme.border;
  ctx.setLineDash([3, 4]);
  ctx.beginPath();
  ctx.moveTo(left, y(ref));
  ctx.lineTo(right, y(ref));
  ctx.stroke();
  ctx.setLineDash([]);

  const gradient = ctx.createLinearGradient(0, top, 0, bottom);
  gradient.addColorStop(0, `${stroke}33`);
  gradient.addColorStop(1, `${stroke}00`);
  ctx.beginPath();
  ctx.moveTo(x(0), y(values[0]));
  values.forEach((v, i) => ctx.lineTo(x(i), y(v)));
  ctx.lineTo(x(values.length - 1), bottom);
  ctx.lineTo(x(0), bottom);
  ctx.closePath();
  ctx.fillStyle = gradient;
  ctx.fill();

  ctx.beginPath();
  values.forEach((v, i) => (i === 0 ? ctx.moveTo(x(i), y(v)) : ctx.lineTo(x(i), y(v))));
  ctx.strokeStyle = stroke;
  ctx.lineWidth = 1.6;
  ctx.lineJoin = 'round';
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(x(values.length - 1), y(values.at(-1)), 2.6, 0, Math.PI * 2);
  ctx.fillStyle = stroke;
  ctx.fill();
}
