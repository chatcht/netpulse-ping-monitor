const RANGES = [
  ["15m", "15 min"],
  ["1h", "1 hour"],
  ["6h", "6 hours"],
  ["24h", "24 hours"],
  ["7d", "7 days"],
  ["30d", "30 days"],
];

const ARC = 2 * Math.PI * 46;
const $ = (id) => document.getElementById(id);

let range = localStorage.getItem("netpulse-range") || "15m";
let payload = null;
let loadSeq = 0;
let sseOpen = false;
let mouseX = null;
let mouseY = null;

const canvas = $("chart");
const tip = $("tip");

function rangeLabel(key) {
  return RANGES.find(([id]) => id === key)?.[1] || key;
}

function fmtMs(value) {
  if (value == null || Number.isNaN(value)) return "—";
  if (value >= 100) return Math.round(value).toString();
  return value.toFixed(1);
}

function fmtPct(value, digits = 1) {
  if (value == null || Number.isNaN(value)) return "—";
  if (value === 100) return "100%";
  if (value === 0) return "0%";
  return `${value.toFixed(digits)}%`;
}

function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec.toString().padStart(2, "0")}s`;
  return `${sec}s`;
}

function fmtClock(ts, withDate = false) {
  const d = new Date(ts);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" });
  if (!withDate) return time;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} · ${time}`;
}

function tone(sent, lost) {
  if (!sent) return "empty";
  const ratio = lost / sent;
  if (ratio === 0) return "good";
  if (ratio < 0.02) return "ok";
  if (ratio < 0.1) return "warn";
  return "bad";
}

function renderRanges() {
  const box = $("ranges");
  box.replaceChildren();
  for (const [id, label] of RANGES) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.setAttribute("aria-pressed", id === range ? "true" : "false");
    button.addEventListener("click", () => {
      range = id;
      localStorage.setItem("netpulse-range", id);
      renderRanges();
      load();
    });
    box.appendChild(button);
  }
}

function render(data) {
  payload = data;
  const latestOk = data.latest ? data.latest.rtt != null : false;
  const loss = data.stats.lossPct;
  const rtt = data.latest?.rtt;
  let mode = "is-wait";
  let word = "Waiting";
  if (data.latest) {
    const down = !latestOk && data.streak && !data.streak.ok && data.streak.count >= 3;
    const blip = !latestOk;
    const degraded = latestOk && ((loss != null && loss >= 1) || (rtt != null && rtt >= 120));
    if (down) {
      mode = "is-down";
      word = "Down";
    } else if (blip) {
      mode = "is-degraded";
      word = "Packet loss";
    } else if (degraded) {
      mode = "is-degraded";
      word = "Degraded";
    } else {
      mode = "is-up";
      word = "Stable";
    }
  }
  document.body.classList.remove("is-wait", "is-up", "is-degraded", "is-down");
  document.body.classList.add(mode);
  if (sseOpen) document.body.classList.add("is-live");

  $("rtt").textContent = data.latest ? (latestOk ? fmtMs(data.latest.rtt) : "—") : "—";
  $("status-word").textContent = word;
  if (data.streak) {
    const age = fmtDuration(Date.now() - data.streak.since);
    $("streak").textContent = data.streak.ok ? `Up ${age}` : `Down ${age}`;
  } else {
    $("streak").textContent = "No history";
  }

  const lossEl = $("loss");
  lossEl.textContent = fmtPct(loss);
  lossEl.parentElement.classList.toggle("is-bad", loss != null && loss >= 5);
  lossEl.parentElement.classList.toggle("is-warn", loss != null && loss > 0 && loss < 5);
  $("loss-window").textContent = rangeLabel(range);
  $("uptime-window").textContent = rangeLabel(range);
  const sent = data.stats.sent || 0;
  const lost = data.stats.lost || 0;
  $("loss-detail").textContent = sent
    ? `${lost.toLocaleString()} lost · ${sent.toLocaleString()} probes`
    : "No probes in this window";

  const uptime = data.stats.uptimePct;
  $("uptime").textContent = uptime == null ? "—" : fmtPct(uptime, uptime >= 99 && uptime < 100 ? 2 : 1);
  const arc = $("gauge-arc");
  const shown = uptime == null ? 0 : uptime / 100;
  arc.style.strokeDasharray = String(ARC);
  arc.style.strokeDashoffset = String(ARC * (1 - shown));

  $("jitter").textContent = data.stats.jitter == null ? "—" : `${fmtMs(data.stats.jitter)} ms`;
  $("min").textContent = data.stats.min == null ? "—" : `${fmtMs(data.stats.min)} ms`;
  $("avg").textContent = data.stats.avg == null ? "—" : `${fmtMs(data.stats.avg)} ms`;
  $("max").textContent = data.stats.max == null ? "—" : `${fmtMs(data.stats.max)} ms`;

  const since = data.monitoredSince
    ? `since ${new Date(data.monitoredSince).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`
    : "starts with the next probe";
  $("saved-line").textContent = `${data.saved.toLocaleString()} probes saved · ${since}`;
  $("chart-caption").textContent = `ICMP to ${data.host} · every 3 seconds · ${rangeLabel(range)}`;
  document.title = data.latest && latestOk ? `${fmtMs(data.latest.rtt)} ms · Netpulse` : `Netpulse · ${word}`;

  const banner = $("banner");
  if (data.probeError) {
    banner.hidden = false;
    banner.textContent = data.probeError;
  } else {
    banner.hidden = true;
    banner.textContent = "";
  }

  const hostInput = $("host");
  if (document.activeElement !== hostInput) hostInput.value = data.host;
  for (const button of document.querySelectorAll(".presets button")) {
    button.setAttribute("aria-pressed", button.dataset.host === data.host ? "true" : "false");
  }

  renderLeds(data.recent || []);
  renderHours(data.hours || []);
  renderDays(data.days || []);
  renderOutages(data.outages || []);
  drawChart();
}

function renderLeds(recent) {
  const box = $("leds");
  box.replaceChildren();
  const slots = recent.slice(-40);
  const pad = Math.max(0, 40 - slots.length);
  for (let i = 0; i < pad; i += 1) {
    const led = document.createElement("i");
    led.className = "led";
    box.appendChild(led);
  }
  for (const sample of slots) {
    const led = document.createElement("i");
    led.className = `led ${sample.rtt == null ? "bad" : "ok"}`;
    const detail = sample.rtt == null ? "lost" : `${fmtMs(sample.rtt)} ms`;
    led.title = `${fmtClock(sample.t, true)} · ${detail}`;
    box.appendChild(led);
  }
}

function renderHours(cells) {
  const box = $("hours");
  box.replaceChildren();
  const head = document.createElement("span");
  box.appendChild(head);
  for (let hour = 0; hour < 24; hour += 1) {
    const label = document.createElement("span");
    label.className = "hlabel";
    label.textContent = hour % 6 === 0 ? String(hour).padStart(2, "0") : "";
    box.appendChild(label);
  }
  const now = new Date();
  let row = [];
  const flush = () => {
    if (!row.length) return;
    const label = document.createElement("span");
    label.className = "dlabel";
    label.textContent = new Date(row[0].t).toLocaleDateString([], { weekday: "short", day: "numeric" });
    box.appendChild(label);
    const byHour = new Map(row.map((cell) => [new Date(cell.t).getHours(), cell]));
    for (let hour = 0; hour < 24; hour += 1) {
      const cell = byHour.get(hour);
      const el = document.createElement("i");
      if (!cell) {
        el.className = "cell future";
      } else {
        const when = new Date(cell.t);
        const future = when > now;
        el.className = `cell ${future ? "future" : tone(cell.sent, cell.lost)}`;
        if (!future) {
          const loss = cell.sent ? (cell.lost / cell.sent) * 100 : 0;
          const up = cell.sent ? 100 - loss : 0;
          el.title = cell.sent
            ? `${when.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric" })} · uptime ${fmtPct(up, 1)} · loss ${fmtPct(loss, 1)} · avg ${fmtMs(cell.avg)} ms`
            : `${when.toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric" })} · no probes`;
        }
      }
      box.appendChild(el);
    }
    row = [];
  };
  for (const cell of cells) {
    if (row.length && new Date(cell.t).getDate() !== new Date(row[0].t).getDate()) flush();
    row.push(cell);
  }
  flush();
}

function renderDays(cells) {
  const box = $("days");
  box.replaceChildren();
  for (const cell of cells) {
    const wrap = document.createElement("div");
    wrap.className = "day";
    const bar = document.createElement("i");
    const up = cell.sent ? ((cell.sent - cell.lost) / cell.sent) * 100 : 0;
    bar.className = tone(cell.sent, cell.lost);
    bar.style.height = cell.sent ? `${Math.max(8, up)}%` : "8%";
    const when = new Date(cell.t);
    wrap.title = cell.sent
      ? `${when.toLocaleDateString([], { month: "short", day: "numeric" })} · uptime ${fmtPct(up, 1)} · ${cell.lost} lost / ${cell.sent}`
      : `${when.toLocaleDateString([], { month: "short", day: "numeric" })} · no probes`;
    wrap.appendChild(bar);
    box.appendChild(wrap);
  }
}

function renderOutages(outages) {
  const list = $("outages");
  list.replaceChildren();
  if (!outages.length) {
    const li = document.createElement("li");
    const p = document.createElement("p");
    p.className = "quiet";
    p.textContent = "None";
    li.appendChild(p);
    list.appendChild(li);
    return;
  }
  for (const outage of outages) {
    const li = document.createElement("li");
    const mark = document.createElement("i");
    mark.className = outage.open ? "tick open" : "tick";
    const when = document.createElement("span");
    when.className = "when";
    const end = outage.open ? Date.now() : outage.last + 3000;
    when.textContent = `${fmtClock(outage.start, true)} – ${outage.open ? "now" : fmtClock(outage.last, true)}`;
    const meta = document.createElement("span");
    meta.className = "meta";
    meta.textContent = `${outage.open ? "Open" : fmtDuration(end - outage.start)} · ${outage.lost} lost`;
    li.append(mark, when, meta);
    list.appendChild(li);
  }
}

function cssColor(name, fallback) {
  const value = getComputedStyle(document.body).getPropertyValue(name).trim();
  return value || fallback;
}

function drawChart() {
  if (!payload) return;
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.max(1, Math.round(rect.width * dpr));
  canvas.height = Math.max(1, Math.round(rect.height * dpr));
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = rect.width;
  const h = rect.height;
  const pad = { l: 46, r: 16, t: 16, b: 36 };
  const plotW = w - pad.l - pad.r;
  const plotH = h - pad.t - pad.b - 16;
  ctx.clearRect(0, 0, w, h);

  const end = Date.now();
  const start = end - payload.rangeMs;
  const points = payload.series || [];
  const rtts = points.map((p) => p.rtt).filter((v) => v != null).sort((a, b) => a - b);
  const p90 = rtts.length ? rtts[Math.min(rtts.length - 1, Math.floor(rtts.length * 0.9))] : 30;
  const yMax = Math.max(30, p90 * 1.7);
  const xOf = (t) => pad.l + ((t - start) / payload.rangeMs) * plotW;
  const yOf = (rtt) => pad.t + (1 - Math.min(rtt, yMax) / yMax) * plotH;

  ctx.strokeStyle = "rgba(243,241,234,0.08)";
  ctx.fillStyle = cssColor("--muted", "#939aab");
  ctx.font = "11px JetBrainsMono NF, ui-monospace, monospace";
  ctx.lineWidth = 1;
  for (let i = 0; i <= 4; i += 1) {
    const y = pad.t + (plotH / 4) * i;
    ctx.beginPath();
    ctx.moveTo(pad.l, y);
    ctx.lineTo(w - pad.r, y);
    ctx.stroke();
    const value = yMax - (yMax / 4) * i;
    ctx.fillText(value >= 100 ? Math.round(value).toString() : value.toFixed(0), 6, y + 4);
  }

  const ticks = 4;
  for (let i = 0; i <= ticks; i += 1) {
    const t = start + (payload.rangeMs / ticks) * i;
    const x = xOf(t);
    const label = new Date(t).toLocaleTimeString([], {
      hour: "numeric",
      minute: payload.rangeMs > 6 * 60 * 60 * 1000 ? undefined : "2-digit",
    });
    const day = payload.rangeMs >= 24 * 60 * 60 * 1000
      ? new Date(t).toLocaleDateString([], { month: "short", day: "numeric" })
      : label;
    ctx.fillText(payload.rangeMs >= 24 * 60 * 60 * 1000 ? day : label, x - 18, h - 10);
  }

  const gap = (payload.bucketMs || payload.intervalMs) * 2.5;
  const trace = cssColor("--trace", "#e2ff6a");
  const runs = [];
  let run = [];
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    const broken = point.rtt == null || (run.length && point.t - run[run.length - 1].t > gap);
    if (broken) {
      if (run.length) runs.push(run);
      run = point.rtt == null ? [] : [point];
      continue;
    }
    run.push(point);
  }
  if (run.length) runs.push(run);

  ctx.lineWidth = 1.8;
  ctx.strokeStyle = trace;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.fillStyle = "rgba(226, 255, 106, 0.13)";
  for (const segment of runs) {
    ctx.beginPath();
    segment.forEach((point, index) => {
      const x = xOf(point.t);
      const y = yOf(point.rtt);
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    const last = segment[segment.length - 1];
    const first = segment[0];
    ctx.lineTo(xOf(last.t), pad.t + plotH);
    ctx.lineTo(xOf(first.t), pad.t + plotH);
    ctx.closePath();
    ctx.fill();
    ctx.beginPath();
    segment.forEach((point, index) => {
      const x = xOf(point.t);
      const y = yOf(point.rtt);
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    for (const point of segment) {
      if (point.rtt <= yMax) continue;
      const x = xOf(point.t);
      const y = yOf(point.rtt);
      ctx.fillStyle = cssColor("--warn", "#e2b657");
      ctx.beginPath();
      ctx.moveTo(x, y - 7);
      ctx.lineTo(x + 4, y);
      ctx.lineTo(x, y + 5);
      ctx.lineTo(x - 4, y);
      ctx.closePath();
      ctx.fill();
    }
  }

  ctx.fillStyle = cssColor("--bad", "#ef6d57");
  for (const point of points) {
    if (!point.lost) continue;
    const x = xOf(point.t);
    const ratio = point.sent ? point.lost / point.sent : 1;
    const tickH = 4 + ratio * 10;
    ctx.fillRect(x, pad.t + plotH + 4, payload.bucketMs ? 3 : 2, tickH);
  }

  if (payload.stats.avg != null && payload.stats.avg <= yMax && points.length) {
    const y = yOf(payload.stats.avg);
    ctx.save();
    ctx.setLineDash([3, 4]);
    ctx.strokeStyle = "rgba(226,255,106,0.45)";
    ctx.beginPath();
    ctx.moveTo(xOf(points[0].t), y);
    ctx.lineTo(xOf(points[points.length - 1].t), y);
    ctx.stroke();
    ctx.restore();
  }

  canvas._plot = { start, end, pad, plotW, plotH, yMax, points, xOf, yOf };
  if (mouseX != null) positionTip(mouseX, mouseY);
}

function positionTip(x, y) {
  const plot = canvas._plot;
  if (!plot || x == null || x < plot.pad.l || x > plot.pad.l + plot.plotW) {
    tip.hidden = true;
    return;
  }
  const t = plot.start + ((x - plot.pad.l) / plot.plotW) * (plot.end - plot.start);
  let nearest = null;
  let best = Infinity;
  for (const point of plot.points) {
    const dist = Math.abs(point.t - t);
    if (dist < best) {
      best = dist;
      nearest = point;
    }
  }
  const limit = (payload.bucketMs || payload.intervalMs) * 1.5;
  if (!nearest || best > limit) {
    tip.hidden = true;
    return;
  }
  const loss = nearest.sent ? (nearest.lost / nearest.sent) * 100 : 0;
  const latency = nearest.rtt == null ? "lost" : `${fmtMs(nearest.rtt)} ms`;
  tip.hidden = false;
  tip.textContent = payload.bucketMs
    ? `${fmtClock(nearest.t, true)} · avg ${latency} · loss ${fmtPct(loss, 1)}`
    : `${fmtClock(nearest.t, true)} · ${latency}`;
  const rect = canvas.getBoundingClientRect();
  const left = Math.min(Math.max(8, x + 12), rect.width - tip.offsetWidth - 8);
  tip.style.left = `${left}px`;
  tip.style.top = `${Math.max(8, y - 36)}px`;
}

async function load() {
  const seq = ++loadSeq;
  try {
    const res = await fetch(`/api/dashboard?range=${encodeURIComponent(range)}`);
    if (!res.ok) throw new Error(`Dashboard ${res.status}`);
    const data = await res.json();
    if (seq !== loadSeq) return;
    render(data);
  } catch (err) {
    if (seq !== loadSeq) return;
    const banner = $("banner");
    banner.hidden = false;
    banner.textContent = "Monitor unreachable. Start it with node server.mjs";
    document.body.classList.remove("is-live");
  }
}

async function setHost(next) {
  const res = await fetch("/api/host", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ host: next }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    $("banner").hidden = false;
    $("banner").textContent = body.error || "Could not change target";
    return;
  }
  $("banner").hidden = true;
  load();
}

function tickClock() {
  $("clock").textContent = new Date().toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
  if (payload?.streak) {
    const age = fmtDuration(Date.now() - payload.streak.since);
    $("streak").textContent = payload.streak.ok ? `Up ${age}` : `Down ${age}`;
  }
}

$("host-form").addEventListener("submit", (event) => {
  event.preventDefault();
  setHost($("host").value.trim());
});

for (const button of document.querySelectorAll(".presets button")) {
  button.addEventListener("click", () => setHost(button.dataset.host));
}

canvas.addEventListener("mousemove", (event) => {
  const rect = canvas.getBoundingClientRect();
  mouseX = event.clientX - rect.left;
  mouseY = event.clientY - rect.top;
  positionTip(mouseX, mouseY);
});

canvas.addEventListener("mouseleave", () => {
  mouseX = null;
  mouseY = null;
  tip.hidden = true;
});

window.addEventListener("resize", () => drawChart());

renderRanges();
tickClock();
setInterval(tickClock, 1000);
setInterval(() => {
  if (payload) drawChart();
}, 1000);
load();

const events = new EventSource("/api/events");
events.onopen = () => {
  sseOpen = true;
  document.body.classList.add("is-live");
  $("live-label").textContent = "Live · 3s";
};
events.onerror = () => {
  sseOpen = false;
  document.body.classList.remove("is-live");
  $("live-label").textContent = "Reconnecting";
};
events.onmessage = () => load();
setInterval(() => {
  if (!sseOpen) load();
}, 3000);
