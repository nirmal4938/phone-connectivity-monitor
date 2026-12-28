import express from "express";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const DEVICE_SECRET = process.env.DEVICE_SECRET || "my-secret-a22-key";
const TIMEOUT_MS = (Number(process.env.HEARTBEAT_TIMEOUT_SEC) || 30) * 1000;

// In-memory state
let isOnline = false;
let lastHeartbeat = null;
let deadManTimer = null;
const eventLogs = [];
const sseClients = new Set();

// Helper: Push log to dashboard (SSE) + console + Telegram
async function emitAlert(type, title, details) {
  const entry = {
    id: Date.now(),
    time: new Date().toLocaleTimeString("en-IN", { timeZone: "Asia/Kolkata" }),
    type, // 'ONLINE' | 'OFFLINE' | 'MISSED_CALL'
    title,
    details,
  };

  eventLogs.unshift(entry);
  if (eventLogs.length > 50) eventLogs.pop();

  console.log(`[${entry.time}] [${type}] ${title} -> ${details}`);

  // Broadcast to open browser dashboards
  for (const res of sseClients) {
    res.write(`data: ${JSON.stringify(entry)}\n\n`);
  }

  // Optional Telegram notification
  if (process.env.TG_BOT_TOKEN && process.env.TG_CHAT_ID) {
    try {
      await fetch(
        `https://telegram.org/${process.env.TG_BOT_TOKEN}/sendMessage`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chat_id: process.env.TG_CHAT_ID,
            text: `${title}\n${details}\nTime: ${entry.time}`,
          }),
        },
      );
    } catch (err) {
      console.error("Telegram push failed:", err.message);
    }
  }
}

// Reset Dead-Man's Switch on every ping
function resetDeadManTimer(meta) {
  if (deadManTimer) clearTimeout(deadManTimer);

  deadManTimer = setTimeout(async () => {
    isOnline = false;
    await emitAlert(
      "OFFLINE",
      "🚨 Galaxy A22 Silent Drop / Offline",
      `No heartbeat for ${TIMEOUT_MS / 1000}s. Last known: ${meta.networkType || "Unknown"} (${meta.signalDbm || "N/A"} dBm)`,
    );
  }, TIMEOUT_MS);
}

// Simple auth middleware
function auth(req, res, next) {
  const token = req.headers["x-device-secret"] || req.query.secret;
  if (token !== DEVICE_SECRET) {
    return res.status(401).json({ error: "Unauthorized device secret" });
  }
  next();
}

// 1. Heartbeat Endpoint (Phone hits this every 15-60s)
app.post("/api/heartbeat", auth, async (req, res) => {
  const {
    networkType = "4G/LTE",
    signalDbm = -95,
    wifi = false,
    battery = "N/A",
  } = req.body;
  const wasOffline = !isOnline;

  isOnline = true;
  lastHeartbeat = {
    networkType,
    signalDbm,
    wifi,
    battery,
    at: new Date().toISOString(),
  };
  resetDeadManTimer(lastHeartbeat);

  if (wasOffline) {
    await emitAlert(
      "ONLINE",
      "✅ Galaxy A22 Back Online & Reachable",
      `Network: ${networkType} | WiFi: ${wifi ? "ON" : "OFF"} | Signal: ${signalDbm} dBm | Battery: ${battery}%`,
    );
  }

  res.json({ status: "ok", isOnline, nextDeadlineSec: TIMEOUT_MS / 1000 });
});

// 2. Missed-Call / "User Busy" Webhook (Triggered by SMS/Call receiver on phone)
app.post("/api/missed-call", auth, async (req, res) => {
  const {
    caller = "Unknown",
    source = "Airtel SMS Alert",
    rawText = "",
  } = req.body;

  await emitAlert(
    "MISSED_CALL",
    '📞 Silent Missed Call ("User Busy" Drop)',
    `Caller: ${caller} | Source: ${source}${rawText ? ` | Msg: "${rawText}"` : ""}`,
  );

  res.json({ status: "logged" });
});

// 3. Server-Sent Events stream for Live Dashboard
app.get("/api/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  sseClients.add(res);
  req.on("close", () => sseClients.delete(res));
});

// 4. Built-in Live Test Dashboard
app.get("/", (req, res) => {
  res.send(`<!DOCTYPE html>
<html>
<head>
  <title>A22 Rural Connectivity Monitor</title>
  <style>
    body { font-family: system-ui, sans-serif; background: #0f172a; color: #f8fafc; max-width: 760px; margin: 2rem auto; padding: 0 1rem; }
    .card { background: #1e293b; padding: 1rem 1.25rem; border-radius: 10px; margin-bottom: 1rem; border-left: 5px solid #38bdf8; }
    .OFFLINE { border-left-color: #ef4444; }
    .ONLINE { border-left-color: #22c55e; }
    .MISSED_CALL { border-left-color: #f59e0b; }
    button { background: #38bdf8; color: #0f172a; border: none; padding: 0.6rem 1rem; border-radius: 6px; font-weight: 700; cursor: pointer; margin-right: 0.5rem; }
    button.warn { background: #f59e0b; }
    small { color: #94a3b8; }
  </style>
</head>
<body>
  <h2>📡 Samsung A22 Connectivity & Call-Drop Monitor</h2>
  <p>Status: <strong id="status">${isOnline ? "🟢 ONLINE" : "🔴 WAITING / OFFLINE"}</strong> (Timeout: ${TIMEOUT_MS / 1000}s)</p>
  <div style="margin-bottom: 1.5rem;">
    <button onclick="simulatePing()">Simulate Phone Heartbeat</button>
    <button class="warn" onclick="simulateMissedCall()">Simulate "User Busy" Missed Call</button>
  </div>
  <div id="logs">
    ${eventLogs.map((l) => `<div class="card ${l.type}"><strong>${l.title}</strong><br/><span>${l.details}</span><br/><small>${l.time}</small></div>`).join("")}
  </div>

  <script>
    const logsDiv = document.getElementById('logs');
    const statusEl = document.getElementById('status');
    const evtSource = new EventSource('/api/stream');

    evtSource.onmessage = (e) => {
      const l = JSON.parse(e.data);
      if (l.type === 'ONLINE') statusEl.textContent = '🟢 ONLINE';
      if (l.type === 'OFFLINE') statusEl.textContent = '🔴 OFFLINE (Silent Drop)';
      const div = document.createElement('div');
      div.className = 'card ' + l.type;
      div.innerHTML = '<strong>' + l.title + '</strong><br/><span>' + l.details + '</span><br/><small>' + l.time + '</small>';
      logsDiv.prepend(div);
    };

    async function simulatePing() {
      await fetch('/api/heartbeat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-device-secret': '${DEVICE_SECRET}' },
        body: JSON.stringify({ networkType: '4G/LTE', signalDbm: -88, wifi: true, battery: 74 })
      });
    }

    async function simulateMissedCall() {
      await fetch('/api/missed-call', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-device-secret': '${DEVICE_SECRET}' },
        body: JSON.stringify({ caller: '+919876543210', source: 'VM-AIRTEL SMS', rawText: 'You have a missed call from +919876543210' })
      });
    }
  </script>
</body>
</html>`);
});
app.get("/api/logs", auth, (req, res) => {
  res.json({
    isOnline,
    lastHeartbeat,
    timeoutSec: TIMEOUT_MS / 1000,
    logs: eventLogs,
  });
});

app.listen(PORT, () => {
  console.log(`🚀 Monitor running at http://localhost:${PORT}`);
});
