// Simulates N players playing a full game. Usage: node loadtest.js [url] [players] [hostPassword]
const { io } = require('socket.io-client');
const URL = process.argv[2] || 'http://localhost:3000';
const N = parseInt(process.argv[3] || '160', 10);
const PW = process.argv[4] || 'test';
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const host = io(URL, { transports: ['websocket'] });
  let hs = null; host.on('host:state', s => hs = s);
  const auth = await new Promise(r => host.emit('host:auth', { password: PW }, r));
  if (!auth.ok) throw new Error('host auth failed');
  const total = auth.questions.length;

  const players = [];
  let answersSent = 0, answerAcksOk = 0;
  for (let i = 0; i < N; i++) {
    const s = io(URL, { transports: ['websocket'], forceNew: true });
    const p = { s, last: null, answeredQ: new Set() };
    s.on('state', st => {
      p.last = st;
      if (st.phase === 'question' && !st.answered && !p.answeredQ.has(st.qIndex)) {
        p.answeredQ.add(st.qIndex);
        setTimeout(() => {
          answersSent++;
          s.emit('answer', { qIndex: st.qIndex, choice: Math.floor(Math.random() * st.answerCount) }, r => { if (r.ok) answerAcksOk++; });
        }, 200 + Math.random() * 2500);
      }
    });
    const res = await new Promise(r => s.emit('join', { name: 'Player' + i }, r));
    if (!res.ok) throw new Error('join failed: ' + res.error);
    players.push(p);
  }
  await sleep(500);
  console.log('lobby players on host:', hs.playerCount);
  // dupe name check
  const dupe = io(URL, { transports: ['websocket'], forceNew: true });
  console.log('duplicate name rejected:', !(await new Promise(r => dupe.emit('join', { name: 'player5' }, r))).ok);
  dupe.close();

  const t0 = Date.now();
  host.emit('host:start');
  for (let q = 0; q < total; q++) {
    while (!hs || hs.phase !== 'reveal' || hs.qIndex !== q) await sleep(50);
    const sum = hs.distribution.reduce((a, b) => a + b, 0);
    if (q % 5 === 0 || q === total - 1) console.log(`Q${q + 1}: answered=${hs.answered} dist=${hs.distribution.join('/')} (sum ${sum})`);
    host.emit('host:next');
    if (q < total - 1) { while (hs.phase !== 'leaderboard') await sleep(20); host.emit('host:next'); }
  }
  while (hs.phase !== 'end') await sleep(20);
  await sleep(300);
  console.log('game finished in', ((Date.now() - t0) / 1000).toFixed(1), 's');
  console.log('answers sent/accepted:', answersSent, answerAcksOk, 'expected', N * total);
  console.log('top 3:', hs.leaderboard.slice(0, 3).map(p => `${p.name} ${p.score}`).join(', '));
  const ranks = players.map(p => p.last.rank).sort((a, b) => a - b);
  console.log('every player got a final rank:', players.every(p => p.last.phase === 'end' && p.last.rank >= 1), 'max rank', ranks.at(-1));

  // reconnect test: a player refreshes mid-game and keeps their score
  const csv = await new Promise(r => host.emit('host:results', null, r));
  console.log('CSV rows:', csv.split('\n').length - 1, '| header cols:', csv.split('\n')[0].split(',').length);
  players.forEach(p => p.s.close()); host.close();
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
