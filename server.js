// Forte Weihnachtsquiz – self-hosted live quiz server.
// No dependencies: Node.js 18+ only. Players need no account.
//   PORT=3000 HOST_PIN=1234 node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = +process.env.PORT || 3000;
const HOST_PIN = process.env.HOST_PIN || String(crypto.randomInt(1000, 10000));
const QFILE = process.env.QUESTIONS_FILE || path.join(__dirname, 'questions.json');
const fsx = require('fs');
const INDEX = fsx.existsSync(path.join(__dirname, 'public', 'index.html')) ? path.join(__dirname, 'public', 'index.html') : path.join(__dirname, 'index.html');
const IMG_DIR = process.env.IMG_DIR || (fsx.existsSync(path.join(__dirname, 'public', 'img')) ? path.join(__dirname, 'public', 'img') : __dirname);
const GRACE_MS = 600; // network grace after the timer runs out

/* ---------- data ---------- */
let config = { title: 'Forte Weihnachtsquiz', timer: 20, revealMode: 'each', questions: [] };
try { config = Object.assign(config, JSON.parse(fs.readFileSync(QFILE, 'utf8'))); }
catch (e) { console.warn('questions.json not found or invalid – starting with an empty quiz.'); }

let state = { phase: 'lobby', index: -1, gameId: 'g' + Date.now(), startedAt: 0, duration: config.timer, reviewing: false };
const endMode = () => config.revealMode === 'end';
const hidden = () => endMode() && !state.reviewing && state.phase !== 'final'; // scores + answers secret until the end
const closePhase = () => (endMode() && !state.reviewing ? 'closed' : 'reveal');
let players = new Map(); // id -> { id, name, joinedAt, answers: { [qIndex]: { c, ms } } }
let revealTimer = null;
let throws = []; let throwSeq = 0; // snowballs thrown at the big screen
const SNOW_PHASES = ['lobby', 'break', 'leaderboard', 'final'];

const durMs = () => (state.duration || config.timer || 20) * 1000;
function pts(p, i) {
  const a = p.answers[i]; const q = config.questions[i];
  if (!a || !q || a.c !== q.correct) return 0;
  return Math.round(500 + 500 * Math.max(0, 1 - a.ms / durMs()));
}
function counted() {
  if (state.phase === 'lobby' || hidden()) return 0;
  if (state.phase === 'final') return config.questions.length;
  if (state.phase === 'question' || state.phase === 'intro') return Math.max(0, state.index);
  return state.index + 1;
}
function rankList(upto) {
  return [...players.values()].map(p => {
    let s = 0; for (let i = 0; i < upto; i++) s += pts(p, i);
    return { p, s };
  }).sort((a, b) => b.s - a.s || a.p.name.localeCompare(b.p.name));
}

/* ---------- public snapshot (correct answer only after reveal) ---------- */
function snapshot() {
  const up = counted();
  const now = rankList(up), prev = rankList(Math.max(0, up - 1));
  const prevRank = {}; prev.forEach((x, i) => prevRank[x.p.id] = i + 1);
  const i = state.index; const q = config.questions[i];
  const revealed = ['reveal', 'leaderboard', 'final', 'break'].includes(state.phase) && !hidden();
  const hideQ = state.phase === 'intro' || state.phase === 'reviewintro';
  const cat = q ? (q.category || '') : '';
  const catQs = config.questions.map((x, k) => ({ x, k })).filter(o => (o.x.category || '') === cat);
  const categories = []; config.questions.forEach(x => { if (x.category && !categories.includes(x.category)) categories.push(x.category); });
  const counts = [0, 0, 0, 0, 0, 0]; let answered = 0; let fastest = null;
  for (const p of players.values()) {
    const a = p.answers[i]; if (!a) continue;
    answered++; if (revealed) counts[a.c]++;
    if (revealed && q && a.c === q.correct && (!fastest || a.ms < fastest.ms)) fastest = { name: p.name, ms: a.ms };
  }
  return {
    title: config.title, total: config.questions.length,
    state: Object.assign({}, state, { serverNow: Date.now() }),
    question: q && state.phase !== 'lobby' ? {
      q: hideQ ? '' : q.q, options: hideQ ? [] : q.options, images: hideQ ? [] : (q.images || []), image: hideQ ? '' : (q.image || ''), lead: hideQ ? '' : (q.lead || ''),
      correct: revealed ? q.correct : null, explanation: revealed ? (q.explanation || '') : '',
      punchline: revealed ? (q.punchline || '') : '', revealImage: revealed ? (q.revealImage || '') : '',
      category: cat, catNo: cat ? categories.indexOf(cat) + 1 : 0, catCount: catQs.length,
      catPos: catQs.findIndex(o => o.k === i) + 1 } : null,
    categories, revealMode: config.revealMode, gif: config.gif || '', results: state.phase === 'final' ? results() : null,
    counts: revealed ? counts : null, answered, fastest,
    throws: throws.filter(x => Date.now() - x.t < 8000),
    players: now.map((x, r) => {
      let streak = 0; for (let k = up - 1; k >= 0; k--) { if (pts(x.p, k) > 0) streak++; else break; }
      const a = x.p.answers[i];
      return { id: x.p.id, name: x.p.name, joinedAt: x.p.joinedAt, score: x.s, rank: r + 1,
        prevRank: prevRank[x.p.id] || r + 1, streak,
        snow: x.p.snow || 0,
        ans: a ? (revealed ? { c: a.c, ms: a.ms, pts: pts(x.p, i) } : { done: true }) : null };
    })
  };
}

/* full results, only sent once the quiz is over */
function results() {
  const list = [...players.values()];
  return {
    questions: config.questions.map((q, i) => {
      const counts = [0, 0, 0, 0, 0, 0]; const right = [];
      list.forEach(p => { const a = p.answers[i]; if (a) { counts[a.c]++; if (a.c === q.correct) right.push({ name: p.name, ms: a.ms }); } });
      right.sort((a, b) => a.ms - b.ms);
      return { q: q.q, lead: q.lead || '', image: q.image || '', revealImage: q.revealImage || '', punchline: q.punchline || '', options: q.options, images: q.images || [], correct: q.correct, explanation: q.explanation || '', category: q.category || '',
        counts, answered: counts.reduce((s, n) => s + n, 0), right: right.map(r => r.name) };
    }),
    answers: Object.fromEntries(list.map(p => [p.id, config.questions.map((q, i) => p.answers[i] ? { c: p.answers[i].c, pts: pts(p, i) } : null)]))
  };
}

/* ---------- live updates via Server-Sent Events ---------- */
const clients = new Set();
let pending = null;
function broadcast() {
  if (pending) return;
  pending = setTimeout(() => {
    pending = null;
    const msg = 'data: ' + JSON.stringify(snapshot()) + '\n\n';
    for (const res of clients) res.write(msg);
  }, 120);
}
setInterval(() => { for (const res of clients) res.write(': ping\n\n'); }, 20000);

function setState(next) {
  state = Object.assign({}, state, next);
  clearTimeout(revealTimer);
  if (state.phase === 'question') {
    revealTimer = setTimeout(() => { if (state.phase === 'question') setState({ phase: closePhase() }); }, durMs() + GRACE_MS);
  }
  broadcast();
}

/* ---------- http helpers ---------- */
function send(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
function body(req) {
  return new Promise(resolve => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 6e6) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } });
  });
}
const pinOk = req => (req.headers['x-pin'] || '') === HOST_PIN;
const cleanName = n => String(n || '').replace(/\s+/g, ' ').trim().slice(0, 24);

function validQuestions(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const q of list) {
    const options = [0, 1, 2, 3, 4, 5].map(j => String((q.options || [])[j] || '').trim().slice(0, 140));
    const images = [0, 1, 2, 3, 4, 5].map(j => { const s = String((q.images || [])[j] || ''); return /^\/img\/[\w.-]+$/.test(s) || /^https:\/\//.test(s) ? s : ''; });
    // an option counts as filled if it has a label or a picture
    options.forEach((o, j) => { if (!o && images[j]) options[j] = 'Bild ' + 'ABCDEF'[j]; });
    const correct = +q.correct;
    if (!String(q.q || '').trim() || options.filter(Boolean).length < 2 || !options[correct]) return null;
    while (options.length > 4 && !options[options.length - 1]) { options.pop(); images.pop(); }
    const okUrl = s => (/^\/img\/[\w.-]+$/.test(s) || /^https:\/\//.test(s) ? s : '');
    const image = okUrl(String(q.image || '')); const revealImage = okUrl(String(q.revealImage || ''));
    out.push({ q: String(q.q).trim().slice(0, 300), lead: String(q.lead || '').trim().slice(0, 140) || undefined, image: image || undefined, revealImage: revealImage || undefined,
      punchline: String(q.punchline || '').trim().slice(0, 200) || undefined, options, images: images.some(Boolean) ? images : undefined, correct,
      category: String(q.category || '').trim().slice(0, 40), explanation: String(q.explanation || '').trim().slice(0, 700) });
  }
  return out;
}

/* ---------- routes ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (req.method === 'GET' && (p === '/' || p === '/host' || p === '/ergebnisse')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    return fs.createReadStream(INDEX).pipe(res);
  }
  if (req.method === 'GET' && p === '/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.write('retry: 1500\n');
    res.write('data: ' + JSON.stringify(snapshot()) + '\n\n');
    clients.add(res); req.on('close', () => clients.delete(res));
    return;
  }
  if (req.method === 'GET' && p.startsWith('/img/')) {
    const name = path.basename(p);
    if (!/^[\w.-]+\.(jpe?g|png|webp|gif)$/i.test(name)) return send(res, 404, { error: 'not found' });
    const file = path.join(IMG_DIR, name);
    if (!fs.existsSync(file)) return send(res, 404, { error: 'not found' });
    const ext = name.split('.').pop().toLowerCase();
    res.writeHead(200, { 'Content-Type': ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'gif' ? 'image/gif' : 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    return fs.createReadStream(file).pipe(res);
  }
  if (req.method === 'GET' && p === '/health') return send(res, 200, { ok: true, players: players.size, clients: clients.size });

  if (req.method !== 'POST') return send(res, 404, { error: 'not found' });
  const b = await body(req);

  // players
  if (p === '/api/join') {
    const id = String(b.id || '').slice(0, 64); const name = cleanName(b.name);
    if (!id || !name) return send(res, 400, { error: 'Name fehlt.' });
    const existing = players.get(id);
    if (existing) existing.name = name;
    else players.set(id, { id, name, joinedAt: Date.now(), answers: {} });
    broadcast(); return send(res, 200, { ok: true });
  }
  if (p === '/api/snowball') {
    const pl = players.get(String(b.id || ''));
    if (!pl) return send(res, 400, { error: 'Bitte erneut beitreten.' });
    if (!SNOW_PHASES.includes(state.phase)) return send(res, 409, { error: 'Gerade nicht.' });
    const now = Date.now();
    if (now - (pl.lastThrow || 0) < 600) return send(res, 429, { error: 'Langsam!' });
    pl.lastThrow = now; pl.snow = (pl.snow || 0) + 1;
    throws.push({ n: ++throwSeq, name: pl.name, x: 6 + Math.random() * 88, y: 14 + Math.random() * 62, t: now });
    throws = throws.filter(x => now - x.t < 8000).slice(-40);
    broadcast(); return send(res, 200, { ok: true, snow: pl.snow });
  }
  if (p === '/api/answer') {
    const pl = players.get(String(b.id || '')); const c = +b.c; const i = state.index;
    if (!pl) return send(res, 400, { error: 'Bitte erneut beitreten.' });
    if (state.phase !== 'question' || +b.index !== i) return send(res, 409, { error: 'Zu spät.' });
    if (pl.answers[i]) return send(res, 200, { ok: true });
    const q = config.questions[i];
    if (!q || !q.options[c]) return send(res, 400, { error: 'Ungültige Antwort.' });
    const ms = Date.now() - state.startedAt;
    if (ms > durMs() + GRACE_MS) return send(res, 409, { error: 'Zu spät.' });
    pl.answers[i] = { c, ms: Math.min(ms, durMs()) };
    // everyone answered -> reveal early
    if ([...players.values()].every(x => x.answers[i])) setState({ phase: closePhase() }); else broadcast();
    return send(res, 200, { ok: true });
  }

  // host
  if (!p.startsWith('/api/host/')) return send(res, 404, { error: 'not found' });
  if (!pinOk(req)) return send(res, 401, { error: 'Falsche PIN.' });
  const action = p.slice('/api/host/'.length);
  switch (action) {
    case 'check': return send(res, 200, { ok: true });
    case 'next': {
      if (state.phase === 'intro') { setState({ phase: 'question', startedAt: Date.now(), duration: config.timer }); break; }
      if (state.phase === 'reviewintro') { setState({ phase: 'reveal', index: 0, reviewing: true }); break; }
      if (state.reviewing) {
        const r = state.index + 1;
        setState(r >= config.questions.length ? { phase: 'final' } : { phase: 'reveal', index: r });
        break;
      }
      const i = state.index + 1;
      const cur = config.questions[state.index], nxt = config.questions[i];
      if (i >= config.questions.length) setState({ phase: endMode() && state.index >= 0 ? 'reviewintro' : 'final' });
      else if (nxt.category && (!cur || cur.category !== nxt.category)) setState({ phase: 'intro', index: i, startedAt: 0 });
      else setState({ phase: 'question', index: i, startedAt: Date.now(), duration: config.timer });
      break;
    }
    case 'break': if (state.index >= 0) setState({ phase: 'break' }); break;
    case 'reveal': if (state.phase === 'question') setState({ phase: closePhase() }); break;
    case 'board': setState({ phase: 'leaderboard' }); break;
    case 'final': setState({ phase: 'final' }); break;
    case 'newgame': players = new Map(); setState({ phase: 'lobby', index: -1, gameId: 'g' + Date.now(), startedAt: 0, reviewing: false }); break;
    case 'kick': players.delete(String(b.id || '')); broadcast(); break;
    case 'questions': return send(res, 200, config);
    case 'upload': {
      const m = /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/=]+)$/.exec(String(b.dataUrl || ''));
      if (!m) return send(res, 400, { error: 'Bitte ein JPG-, PNG-, WebP- oder GIF-Bild wählen.' });
      const buf = Buffer.from(m[2], 'base64');
      if (buf.length > 4.2e6) return send(res, 400, { error: 'Das Bild ist zu groß.' });
      const name = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16) + '.' + (m[1] === 'jpeg' ? 'jpg' : m[1]);
      try { fs.mkdirSync(IMG_DIR, { recursive: true }); fs.writeFileSync(path.join(IMG_DIR, name), buf); }
      catch (e) { return send(res, 500, { error: 'Bild konnte nicht gespeichert werden.' }); }
      return send(res, 200, { url: '/img/' + name });
    }
    case 'save': {
      const qs = validQuestions(b.questions);
      if (!qs) return send(res, 400, { error: 'Jede Frage braucht Text, mindestens zwei Antworten und eine richtige Antwort.' });
      config = { title: String(b.title || '').trim().slice(0, 60) || 'Forte Weihnachtsquiz', timer: Math.min(120, Math.max(5, +b.timer || 20)),
        revealMode: b.revealMode === 'end' ? 'end' : 'each',
        gif: /^\/img\/[\w.-]+\.gif$/i.test(String(b.gif || '')) || /^https:\/\//.test(String(b.gif || '')) ? String(b.gif) : '', questions: qs };
      try { fs.writeFileSync(QFILE, JSON.stringify(config, null, 2)); } catch (e) { console.error('Could not write questions file', e); }
      broadcast(); break;
    }
    default: return send(res, 404, { error: 'unknown action' });
  }
  send(res, 200, { ok: true });
});

server.listen(PORT, () => {
  console.log(`Forte Weihnachtsquiz läuft auf http://localhost:${PORT}`);
  console.log(`Moderation: http://localhost:${PORT}/host   PIN: ${HOST_PIN}`);
});
