// Live Quiz — a self-hosted Kahoot-style game.
// One game at a time per server. All state lives in memory.
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = parseInt(process.env.MAX_PLAYERS || '500', 10);
const QUESTIONS_FILE = path.join(__dirname, 'questions.json');
let HOST_PASSWORD = process.env.HOST_PASSWORD;
if (!HOST_PASSWORD) {
  HOST_PASSWORD = crypto.randomBytes(3).toString('hex');
  console.log(`\n  No HOST_PASSWORD set. Host password for this run: ${HOST_PASSWORD}\n`);
}

// ---------- Questions ----------
function sanitizeQuestions(list) {
  if (!Array.isArray(list)) throw new Error('Questions must be a list');
  const out = list.slice(0, 100).map((q, i) => {
    const question = String(q.question || '').trim().slice(0, 300);
    const answers = (Array.isArray(q.answers) ? q.answers : [])
      .map(a => String(a ?? '').trim().slice(0, 120))
      .filter(a => a.length)
      .slice(0, 4);
    const correct = (Array.isArray(q.correct) ? q.correct : [q.correct])
      .map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < answers.length);
    const time = Math.min(240, Math.max(5, parseInt(q.time, 10) || 20));
    const image = typeof q.image === 'string' && /^https:\/\//.test(q.image) ? q.image.slice(0, 500) : '';
    if (!question) throw new Error(`Question ${i + 1} has no text`);
    if (answers.length < 2) throw new Error(`Question ${i + 1} needs at least 2 answers`);
    if (!correct.length) throw new Error(`Question ${i + 1} needs a correct answer`);
    return { question, answers, correct: [...new Set(correct)], time, image };
  });
  if (!out.length) throw new Error('Add at least one question');
  return out;
}
let questions = sanitizeQuestions(JSON.parse(fs.readFileSync(QUESTIONS_FILE, 'utf8')));

// ---------- Game state ----------
const game = {
  phase: 'lobby',      // lobby | question | reveal | leaderboard | end
  qIndex: -1,
  qStartedAt: 0,
  qEndsAt: 0,
  timer: null,
  players: new Map(),  // pid -> { pid, name, score, streak, connected, sid, answers: {qi: {choice, correct, points, ms}} }
};

function currentQ() { return questions[game.qIndex]; }
function rankedPlayers() {
  return [...game.players.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
}
function answeredCount() {
  let n = 0;
  for (const p of game.players.values()) if (p.answers[game.qIndex]) n++;
  return n;
}
function distribution() {
  const q = currentQ(); const counts = q ? q.answers.map(() => 0) : [];
  for (const p of game.players.values()) {
    const a = p.answers[game.qIndex];
    if (a && counts[a.choice] !== undefined) counts[a.choice]++;
  }
  return counts;
}

// What a player's phone should show right now (never leaks the correct answer early).
function playerView(p) {
  const base = { phase: game.phase, qIndex: game.qIndex, total: questions.length, name: p.name, score: p.score };
  const q = currentQ();
  if (game.phase === 'question') {
    const mine = p.answers[game.qIndex];
    return { ...base, answerCount: q.answers.length, answers: q.answers, question: q.question,
      remainingMs: Math.max(0, game.qEndsAt - Date.now()), answered: !!mine };
  }
  if (game.phase === 'reveal') {
    const mine = p.answers[game.qIndex];
    return { ...base, answered: !!mine, correct: !!(mine && mine.correct), points: mine ? mine.points : 0,
      streak: p.streak, correctAnswers: q.correct.map(i => q.answers[i]) };
  }
  if (game.phase === 'leaderboard' || game.phase === 'end') {
    const ranked = rankedPlayers();
    return { ...base, rank: ranked.findIndex(x => x.pid === p.pid) + 1, of: ranked.length };
  }
  return { ...base, players: game.players.size };
}

function hostView() {
  const q = currentQ();
  const view = {
    phase: game.phase, qIndex: game.qIndex, total: questions.length,
    playerCount: game.players.size,
    players: [...game.players.values()].map(p => ({ pid: p.pid, name: p.name, connected: p.connected })),
  };
  if (q && game.phase !== 'lobby') {
    view.question = q;
    view.answered = answeredCount();
    view.remainingMs = Math.max(0, game.qEndsAt - Date.now());
    view.distribution = distribution();
  }
  if (game.phase === 'leaderboard' || game.phase === 'end') {
    view.leaderboard = rankedPlayers().slice(0, game.phase === 'end' ? 10 : 5)
      .map(p => ({ name: p.name, score: p.score, streak: p.streak }));
  }
  return view;
}

// ---------- Server ----------
const app = express();
const server = http.createServer(app);
const io = new Server(server, { pingInterval: 10000, pingTimeout: 20000, maxHttpBufferSize: 1e6 });

app.use(express.static(path.join(__dirname, 'public')));
app.get('/host', (req, res) => res.sendFile(path.join(__dirname, 'public', 'host.html')));

function lanAddress() {
  for (const list of Object.values(os.networkInterfaces()))
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) return i.address;
  return null;
}
// The address phones should open. PUBLIC_URL wins; on localhost we swap in the LAN IP.
app.get('/api/join-url', async (req, res) => {
  let url = process.env.PUBLIC_URL;
  if (!url) {
    const proto = (req.headers['x-forwarded-proto'] || req.protocol).split(',')[0];
    let host = req.headers['x-forwarded-host'] || req.headers.host;
    if (/^(localhost|127\.0\.0\.1|\[::1\])(:|$)/.test(host)) {
      const ip = lanAddress();
      if (ip) host = `${ip}:${PORT}`;
    }
    url = `${proto}://${host}`;
  }
  url = url.replace(/\/+$/, '') + '/';
  const qr = await QRCode.toDataURL(url, { width: 600, margin: 1, errorCorrectionLevel: 'M' });
  res.json({ url, qr });
});

let hostBroadcastPending = false;
function pushHost() {
  // Throttle host updates so 150 answers landing at once don't flood the projector screen.
  if (hostBroadcastPending) return;
  hostBroadcastPending = true;
  setTimeout(() => { hostBroadcastPending = false; io.to('host').emit('host:state', hostView()); }, 150);
}
function pushPlayer(p) { if (p.sid) io.to(p.sid).emit('state', playerView(p)); }
function pushAll() {
  for (const p of game.players.values()) pushPlayer(p);
  io.to('host').emit('host:state', hostView());
}

function startQuestion(i) {
  clearTimeout(game.timer);
  game.qIndex = i;
  game.phase = 'question';
  game.qStartedAt = Date.now();
  game.qEndsAt = game.qStartedAt + currentQ().time * 1000;
  game.timer = setTimeout(reveal, currentQ().time * 1000 + 300);
  pushAll();
}
function reveal() {
  if (game.phase !== 'question') return;
  clearTimeout(game.timer);
  game.phase = 'reveal';
  for (const p of game.players.values()) {
    const a = p.answers[game.qIndex];
    if (a && a.correct) p.streak++; else p.streak = 0;
    if (!a) p.answers[game.qIndex] = null;
  }
  pushAll();
}

io.on('connection', socket => {
  // ----- Players -----
  socket.on('join', (data, ack) => {
    if (typeof ack !== 'function') return;
    const pid = String(data?.pid || '').slice(0, 64);
    const name = String(data?.name || '').replace(/\s+/g, ' ').trim().slice(0, 40);
    let p = pid && game.players.get(pid);
    if (p) { // rejoin after refresh or lost signal
      p.sid = socket.id; p.connected = true; socket.data.pid = pid;
      ack({ ok: true, pid, name: p.name }); pushPlayer(p); pushHost(); return;
    }
    if (!name) return ack({ ok: false, error: 'Please enter your first and last name.' });
    if (name.split(' ').length < 2) return ack({ ok: false, error: 'Please enter both your first and last name.' });
    if (game.phase === 'end') return ack({ ok: false, error: 'This game has finished.' });
    if (game.players.size >= MAX_PLAYERS) return ack({ ok: false, error: 'The game is full.' });
    const taken = [...game.players.values()].some(x => x.name.toLowerCase() === name.toLowerCase());
    if (taken) return ack({ ok: false, error: 'Someone with that name has already joined. Add a middle initial to tell you apart.' });
    const newPid = crypto.randomUUID();
    p = { pid: newPid, name, score: 0, streak: 0, connected: true, sid: socket.id, answers: {} };
    game.players.set(newPid, p);
    socket.data.pid = newPid;
    ack({ ok: true, pid: newPid, name });
    pushPlayer(p); pushHost();
  });

  socket.on('answer', (data, ack) => {
    const done = typeof ack === 'function' ? ack : () => {};
    const p = game.players.get(socket.data.pid);
    if (!p || game.phase !== 'question' || data?.qIndex !== game.qIndex) return done({ ok: false });
    if (p.answers[game.qIndex]) return done({ ok: false, error: 'Already answered' });
    const q = currentQ();
    const choice = Number(data.choice);
    if (!Number.isInteger(choice) || choice < 0 || choice >= q.answers.length) return done({ ok: false });
    const ms = Date.now() - game.qStartedAt;
    if (ms > q.time * 1000 + 500) return done({ ok: false, error: "Time's up" });
    const correct = q.correct.includes(choice);
    // Kahoot-style: up to 1000 points, falling to 500 as time runs out; small streak bonus.
    const frac = Math.min(1, ms / (q.time * 1000));
    const points = correct ? Math.round(1000 * (1 - frac / 2)) + Math.min(p.streak, 5) * 20 : 0;
    p.answers[game.qIndex] = { choice, correct, points, ms };
    p.score += points;
    done({ ok: true });
    pushPlayer(p);
    pushHost();
    // Everyone who's connected has answered → reveal early.
    const connected = [...game.players.values()].filter(x => x.connected);
    if (connected.length && connected.every(x => x.answers[game.qIndex])) setTimeout(reveal, 600);
  });

  socket.on('disconnect', () => {
    const p = game.players.get(socket.data.pid);
    if (p && p.sid === socket.id) { p.connected = false; pushHost(); }
  });

  // ----- Host -----
  socket.on('host:auth', (data, ack) => {
    if (typeof ack !== 'function') return;
    if (String(data?.password || '') !== HOST_PASSWORD) return ack({ ok: false });
    socket.data.isHost = true;
    socket.join('host');
    ack({ ok: true, questions });
    socket.emit('host:state', hostView());
  });

  const hostOnly = fn => (...args) => { if (socket.data.isHost) fn(...args); };

  socket.on('host:saveQuestions', hostOnly((list, ack) => {
    try {
      if (game.phase !== 'lobby' && game.phase !== 'end') throw new Error('Finish or reset the game before editing questions.');
      questions = sanitizeQuestions(list);
      fs.writeFile(QUESTIONS_FILE, JSON.stringify(questions, null, 2), () => {});
      ack?.({ ok: true, questions });
      pushAll();
    } catch (e) { ack?.({ ok: false, error: e.message }); }
  }));

  socket.on('host:start', hostOnly(() => {
    if (game.phase === 'lobby' && game.players.size) startQuestion(0);
  }));

  socket.on('host:skip', hostOnly(() => reveal()));

  socket.on('host:next', hostOnly(() => {
    if (game.phase === 'reveal') {
      if (game.qIndex >= questions.length - 1) { game.phase = 'end'; pushAll(); }
      else { game.phase = 'leaderboard'; pushAll(); }
    } else if (game.phase === 'leaderboard') {
      startQuestion(game.qIndex + 1);
    }
  }));

  socket.on('host:kick', hostOnly(pid => {
    const p = game.players.get(pid);
    if (!p) return;
    if (p.sid) io.to(p.sid).emit('kicked');
    game.players.delete(pid);
    pushHost();
  }));

  socket.on('host:reset', hostOnly(keepPlayers => {
    clearTimeout(game.timer);
    game.phase = 'lobby'; game.qIndex = -1;
    if (keepPlayers) for (const p of game.players.values()) { p.score = 0; p.streak = 0; p.answers = {}; }
    else { io.emit('kicked'); game.players.clear(); }
    pushAll();
  }));

  socket.on('host:results', hostOnly((_, ack) => {
    const header = ['Rank', 'Name', 'Score', 'Correct'];
    questions.forEach((q, i) => header.push(`Q${i + 1} answer`, `Q${i + 1} correct`, `Q${i + 1} seconds`));
    const rows = rankedPlayers().map((p, r) => {
      const row = [r + 1, p.name, p.score, Object.values(p.answers).filter(a => a && a.correct).length];
      questions.forEach((q, i) => {
        const a = p.answers[i];
        row.push(a ? q.answers[a.choice] : '', a ? (a.correct ? 'yes' : 'no') : '', a ? (a.ms / 1000).toFixed(1) : '');
      });
      return row;
    });
    const esc = v => { const s = String(v); return /[",\n]/.test(s) || /^[=+\-@]/.test(s) ? `"${s.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : s; };
    ack?.([header, ...rows].map(r => r.map(esc).join(',')).join('\n'));
  }));
});

// Keep the host's timer in sync while a question is running.
setInterval(() => { if (game.phase === 'question') pushHost(); }, 1000);

server.listen(PORT, () => {
  console.log(`Live Quiz running on http://localhost:${PORT}`);
  console.log(`  Host screen: http://localhost:${PORT}/host`);
  const ip = lanAddress();
  if (ip) console.log(`  Players on the same Wi-Fi join at: http://${ip}:${PORT}/`);
});
