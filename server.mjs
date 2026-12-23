import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");
const DATA_DIR = path.join(__dirname, "data");
const DB_PATH = path.join(DATA_DIR, "netpulse.sqlite");
const PORT = Number(process.env.PORT) || 4733;
const INTERVAL_MS = 3000;
const PING_TIMEOUT_MS = 2500;
const RETAIN_MS = 90 * 24 * 60 * 60 * 1000;

const RANGES = {
  "15m": { ms: 15 * 60 * 1000, bucket: 0 },
  "1h": { ms: 60 * 60 * 1000, bucket: 0 },
  "6h": { ms: 6 * 60 * 60 * 1000, bucket: 30 * 1000 },
  "24h": { ms: 24 * 60 * 60 * 1000, bucket: 2 * 60 * 1000 },
  "7d": { ms: 7 * 24 * 60 * 60 * 1000, bucket: 15 * 60 * 1000 },
  "30d": { ms: 30 * 24 * 60 * 60 * 1000, bucket: 60 * 60 * 1000 },
};

fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 4000;
  CREATE TABLE IF NOT EXISTS samples (
    host TEXT NOT NULL,
    ts INTEGER NOT NULL,
    rtt REAL,
    PRIMARY KEY (host, ts)
  );
  CREATE TABLE IF NOT EXISTS outages (
    host TEXT NOT NULL,
    start_ts INTEGER NOT NULL,
    last_ts INTEGER NOT NULL,
    lost INTEGER NOT NULL,
    open INTEGER NOT NULL,
    PRIMARY KEY (host, start_ts)
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);

const clients = new Set();
let probeError = null;
let loopTimer = null;
let running = true;

function setting(key, fallback = null) {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key);
  return row ? row.value : fallback;
}

function putSetting(key, value) {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

function validHost(host) {
  if (typeof host !== "string") return false;
  const h = host.trim();
  if (!h || h.length > 253) return false;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(h)) {
    return h.split(".").every((part) => Number(part) <= 255);
  }
  return /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[A-Za-z]{2,63}$/.test(h);
}

let host = setting("host", "1.1.1.1");
if (!validHost(host)) host = "1.1.1.1";

function offsetMs(now = new Date()) {
  return -now.getTimezoneOffset() * 60_000;
}

function recordSample(target, ts, rtt) {
  db.prepare("INSERT OR REPLACE INTO samples (host, ts, rtt) VALUES (?, ?, ?)").run(
    target,
    ts,
    rtt,
  );
  let open = db
    .prepare("SELECT start_ts, last_ts FROM outages WHERE host = ? AND open = 1")
    .get(target);
  if (open && ts - Number(open.last_ts) > 12_000) {
    db.prepare("UPDATE outages SET open = 0 WHERE host = ? AND start_ts = ?").run(
      target,
      open.start_ts,
    );
    open = null;
  }
  if (rtt == null) {
    if (open) {
      db.prepare(
        "UPDATE outages SET last_ts = ?, lost = lost + 1 WHERE host = ? AND start_ts = ?",
      ).run(ts, target, open.start_ts);
    } else {
      db.prepare(
        "INSERT INTO outages (host, start_ts, last_ts, lost, open) VALUES (?, ?, ?, 1, 1)",
      ).run(target, ts, ts);
    }
    return;
  }
  if (open) {
    db.prepare("UPDATE outages SET open = 0 WHERE host = ? AND start_ts = ?").run(
      target,
      open.start_ts,
    );
  }
}

function loadStreak(target) {
  const latest = db
    .prepare("SELECT ts, rtt FROM samples WHERE host = ? ORDER BY ts DESC LIMIT 1")
    .get(target);
  if (!latest) return null;
  const ok = latest.rtt != null;
  const boundary = ok
    ? db.prepare("SELECT MAX(ts) AS ts FROM samples WHERE host = ? AND rtt IS NULL").get(target)
    : db
        .prepare("SELECT MAX(ts) AS ts FROM samples WHERE host = ? AND rtt IS NOT NULL")
        .get(target);
  const since = boundary?.ts
    ? db
        .prepare("SELECT MIN(ts) AS ts FROM samples WHERE host = ? AND ts > ?")
        .get(target, boundary.ts).ts
    : db.prepare("SELECT MIN(ts) AS ts FROM samples WHERE host = ?").get(target).ts;
  const count = db
    .prepare("SELECT COUNT(*) AS n FROM samples WHERE host = ? AND ts >= ?")
    .get(target, since).n;
  return { ok, since, count };
}

let streak = loadStreak(host);

function touchStreak(ok, ts) {
  if (!streak || streak.ok !== ok) streak = { ok, since: ts, count: 1 };
  else streak = { ok, since: streak.since, count: streak.count + 1 };
}

function prune() {
  const cutoff = Date.now() - RETAIN_MS;
  db.prepare("DELETE FROM samples WHERE ts < ?").run(cutoff);
  db.prepare("DELETE FROM outages WHERE open = 0 AND last_ts < ?").run(cutoff);
}

function pingOnce(target) {
  return new Promise((resolve) => {
    const child = spawn(
      "/usr/bin/ping",
      ["-n", "-c", "1", "-W", String(Math.ceil(PING_TIMEOUT_MS / 1000)), target],
      { env: { ...process.env, LC_ALL: "C" } },
    );
    let out = "";
    const killer = setTimeout(() => child.kill("SIGKILL"), PING_TIMEOUT_MS + 400);
    child.stdout.on("data", (buf) => {
      out += buf;
    });
    child.stderr.on("data", (buf) => {
      out += buf;
    });
    child.on("error", (err) => {
      clearTimeout(killer);
      resolve({ ok: false, rtt: null, error: err.message, raw: out });
    });
    child.on("close", () => {
      clearTimeout(killer);
      if (/Operation not permitted|SOCK_RAW/.test(out)) {
        resolve({
          ok: false,
          rtt: null,
          error: "Ping cannot open a raw socket. Run Netpulse with network permission.",
          raw: out,
        });
        return;
      }
      const match = out.match(/time[=<]([\d.]+)\s*ms/i);
      if (match) resolve({ ok: true, rtt: Number(match[1]), error: null, raw: out });
      else resolve({ ok: false, rtt: null, error: null, raw: out });
    });
  });
}

function broadcast(payload) {
  const msg = `data: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(msg);
    } catch {
      clients.delete(res);
    }
  }
}

async function probeLoop() {
  if (!running) return;
  const started = Date.now();
  try {
    const target = host;
    const result = await pingOnce(target);
    if (target === host) {
      const ts = started;
      recordSample(target, ts, result.ok ? result.rtt : null);
      touchStreak(result.ok, ts);
      probeError = result.error;
      if (!result.ok && result.error) {
        console.log(`${new Date(ts).toISOString()}  loss  ${target} (${result.error})`);
      }
      broadcast({ type: "sample", ts, ok: result.ok, rtt: result.rtt, host: target });
    }
  } catch (err) {
    console.error(err);
  }
  const wait = Math.max(50, INTERVAL_MS - (Date.now() - started));
  loopTimer = setTimeout(probeLoop, wait);
}

function windowStats(target, since) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS sent,
              COALESCE(SUM(rtt IS NULL), 0) AS lost,
              MIN(rtt) AS min,
              AVG(rtt) AS avg,
              MAX(rtt) AS max
       FROM samples WHERE host = ? AND ts >= ?`,
    )
    .get(target, since);
  const jitterRow = db
    .prepare(
      `WITH s AS (
         SELECT rtt, LAG(rtt) OVER (ORDER BY ts) AS prev
         FROM samples
         WHERE host = ? AND ts >= ? AND rtt IS NOT NULL
       )
       SELECT AVG(ABS(rtt - prev)) AS jitter FROM s WHERE prev IS NOT NULL`,
    )
    .get(target, since);
  const sent = Number(row.sent) || 0;
  const lost = Number(row.lost) || 0;
  return {
    sent,
    lost,
    lossPct: sent ? (lost / sent) * 100 : null,
    uptimePct: sent ? ((sent - lost) / sent) * 100 : null,
    min: row.min == null ? null : Number(row.min),
    avg: row.avg == null ? null : Number(row.avg),
    max: row.max == null ? null : Number(row.max),
    jitter: jitterRow?.jitter == null ? null : Number(jitterRow.jitter),
  };
}

function seriesFor(target, rangeKey) {
  const range = RANGES[rangeKey] ?? RANGES["15m"];
  const since = Date.now() - range.ms;
  if (!range.bucket) {
    const rows = db
      .prepare(
        "SELECT ts, rtt FROM samples WHERE host = ? AND ts >= ? ORDER BY ts ASC",
      )
      .all(target, since);
    return {
      bucketMs: 0,
      points: rows.map((row) => ({
        t: Number(row.ts),
        rtt: row.rtt == null ? null : Number(row.rtt),
        sent: 1,
        lost: row.rtt == null ? 1 : 0,
      })),
    };
  }
  const bucket = range.bucket;
  const shift = bucket >= 60 * 60 * 1000 ? offsetMs() : 0;
  const rows = db
    .prepare(
      `SELECT (CAST((ts + ?) / ? AS INTEGER) * ? - ?) AS bucket,
              AVG(rtt) AS rtt,
              COUNT(*) AS sent,
              COALESCE(SUM(rtt IS NULL), 0) AS lost
       FROM samples
       WHERE host = ? AND ts >= ?
       GROUP BY bucket
       ORDER BY bucket ASC`,
    )
    .all(shift, bucket, bucket, shift, target, since);
  return {
    bucketMs: bucket,
    points: rows.map((row) => ({
      t: Number(row.bucket),
      rtt: row.rtt == null ? null : Number(row.rtt),
      sent: Number(row.sent),
      lost: Number(row.lost),
    })),
  };
}

function hourCells(target) {
  const end = new Date();
  end.setMinutes(0, 0, 0);
  const start = new Date(end);
  start.setDate(start.getDate() - 6);
  start.setHours(0, 0, 0, 0);
  const shift = offsetMs();
  const rows = db
    .prepare(
      `SELECT CAST((ts + ?) / 3600000 AS INTEGER) AS idx,
              COUNT(*) AS sent,
              COALESCE(SUM(rtt IS NULL), 0) AS lost,
              AVG(rtt) AS avg
       FROM samples
       WHERE host = ? AND ts >= ?
       GROUP BY idx`,
    )
    .all(shift, target, start.getTime());
  const map = new Map(rows.map((row) => [Number(row.idx), row]));
  const cells = [];
  const cursor = new Date(start);
  while (cursor <= end) {
    const t = cursor.getTime();
    const idx = Math.floor((t + shift) / 3_600_000);
    const row = map.get(idx);
    cells.push({
      t,
      sent: row ? Number(row.sent) : 0,
      lost: row ? Number(row.lost) : 0,
      avg: row?.avg == null ? null : Number(row.avg),
    });
    cursor.setHours(cursor.getHours() + 1);
  }
  return cells;
}

function dayCells(target, days) {
  const end = new Date();
  end.setHours(0, 0, 0, 0);
  const start = new Date(end);
  start.setDate(start.getDate() - (days - 1));
  const shift = offsetMs();
  const rows = db
    .prepare(
      `SELECT CAST((ts + ?) / 86400000 AS INTEGER) AS idx,
              COUNT(*) AS sent,
              COALESCE(SUM(rtt IS NULL), 0) AS lost,
              AVG(rtt) AS avg
       FROM samples
       WHERE host = ? AND ts >= ?
       GROUP BY idx`,
    )
    .all(shift, target, start.getTime());
  const map = new Map(rows.map((row) => [Number(row.idx), row]));
  const cells = [];
  const cursor = new Date(start);
  while (cursor <= end) {
    const t = cursor.getTime();
    const idx = Math.floor((t + shift) / 86_400_000);
    const row = map.get(idx);
    cells.push({
      t,
      sent: row ? Number(row.sent) : 0,
      lost: row ? Number(row.lost) : 0,
      avg: row?.avg == null ? null : Number(row.avg),
    });
    cursor.setDate(cursor.getDate() + 1);
  }
  return cells;
}

function recentOutages(target) {
  const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
  return db
    .prepare(
      `SELECT start_ts, last_ts, lost, open
       FROM outages
       WHERE host = ? AND last_ts >= ?
       ORDER BY start_ts DESC
       LIMIT 12`,
    )
    .all(target, since)
    .map((row) => ({
      start: Number(row.start_ts),
      last: Number(row.last_ts),
      lost: Number(row.lost),
      open: Boolean(row.open),
    }));
}

function dashboard(rangeKey) {
  const key = RANGES[rangeKey] ? rangeKey : "15m";
  const since = Date.now() - RANGES[key].ms;
  const latest = db
    .prepare("SELECT ts, rtt FROM samples WHERE host = ? ORDER BY ts DESC LIMIT 1")
    .get(host);
  const totals = db
    .prepare(
      "SELECT COUNT(*) AS n, MIN(ts) AS since FROM samples WHERE host = ?",
    )
    .get(host);
  const recent = db
    .prepare(
      "SELECT ts, rtt FROM samples WHERE host = ? ORDER BY ts DESC LIMIT 40",
    )
    .all(host)
    .reverse()
    .map((row) => ({
      t: Number(row.ts),
      rtt: row.rtt == null ? null : Number(row.rtt),
    }));
  const series = seriesFor(host, key);
  return {
    host,
    intervalMs: INTERVAL_MS,
    serverNow: Date.now(),
    probeError,
    range: key,
    rangeMs: RANGES[key].ms,
    bucketMs: series.bucketMs,
    latest: latest
      ? { t: Number(latest.ts), rtt: latest.rtt == null ? null : Number(latest.rtt) }
      : null,
    streak,
    stats: windowStats(host, since),
    series: series.points,
    recent,
    hours: hourCells(host),
    days: dayCells(host, 30),
    outages: recentOutages(host),
    saved: Number(totals.n) || 0,
    monitoredSince: totals.since == null ? null : Number(totals.since),
  };
}

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function serveStatic(res, urlPath) {
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  if (rel.includes("..")) {
    send(res, 400, "Bad path", "text/plain; charset=utf-8");
    return;
  }
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) {
    send(res, 400, "Bad path", "text/plain; charset=utf-8");
    return;
  }
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    send(res, 404, "Not found", "text/plain; charset=utf-8");
    return;
  }
  const ext = path.extname(file);
  const types = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
  };
  res.writeHead(200, {
    "Content-Type": types[ext] || "application/octet-stream",
    "Cache-Control": "no-cache",
  });
  fs.createReadStream(file).pipe(res);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 2048) {
        reject(new Error("Body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve(text ? JSON.parse(text) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
  try {
    if (req.method === "GET" && url.pathname === "/api/dashboard") {
      send(res, 200, JSON.stringify(dashboard(url.searchParams.get("range"))));
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write(": ok\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/host") {
      const body = await readBody(req);
      const next = String(body.host || "").trim();
      if (!validHost(next)) {
        send(res, 400, JSON.stringify({ error: "Enter a hostname or IPv4 address." }));
        return;
      }
      host = next;
      putSetting("host", host);
      streak = loadStreak(host);
      probeError = null;
      broadcast({ type: "host", host });
      send(res, 200, JSON.stringify({ host }));
      return;
    }
    if (req.method === "GET") {
      serveStatic(res, url.pathname);
      return;
    }
    send(res, 405, JSON.stringify({ error: "Method not allowed" }));
  } catch (err) {
    send(res, 500, JSON.stringify({ error: err.message || "Server error" }));
  }
});

setInterval(() => {
  for (const res of clients) {
    try {
      res.write(": keepalive\n\n");
    } catch {
      clients.delete(res);
    }
  }
}, 20_000);

setInterval(prune, 60 * 60 * 1000);
prune();

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Netpulse  http://127.0.0.1:${PORT}`);
  console.log(`Target    ${host}   every ${INTERVAL_MS / 1000}s`);
  console.log(`History   ${DB_PATH}`);
  probeLoop();
});

function shutdown() {
  running = false;
  clearTimeout(loopTimer);
  server.close();
  try {
    db.close();
  } catch {
    /* already closed */
  }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
