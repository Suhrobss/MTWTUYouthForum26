// MTWTU Youth Forum 2026 — PLAI//OS
// Zero-framework Node server: static files, public API, participant cabinets (personal codes),
// parallel-session sign-up, Unionize seating, organizer admin, Web Push and the Юніончик assistant (Claude-powered)
// that escalates questions it cannot answer to organizers.
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

let webpush = null;
try { webpush = require('web-push'); } catch { console.warn('[push] web-push не встановлено — push вимкнено'); }

const PORT = Number(process.env.PORT || 3000);
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, '.data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');
const SEED_FILE = path.join(ROOT, 'data', 'program.json');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY || '';
// claude-sonnet-4-5 is retired by Anthropic on 30.11.2026 → retired IDs (even if set in Railway Variables) go to the current Sonnet
const FALLBACK_MODEL = 'claude-sonnet-5-5';
const RETIRED_MODEL = /^claude-(instant|2|3|sonnet-4-5|sonnet-4-0|sonnet-4-2|opus-4-0|opus-4-1|opus-4-2|haiku-3)/;
const ANTHROPIC_MODEL_SET = process.env.ANTHROPIC_MODEL || '';
const ANTHROPIC_MODEL = !ANTHROPIC_MODEL_SET || RETIRED_MODEL.test(ANTHROPIC_MODEL_SET) ? FALLBACK_MODEL : ANTHROPIC_MODEL_SET;
const MODE = process.env.SITE_MODE || 'preview';
const SCHEMA = 14;
const DAYS = ['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11'];

/* ---------------- storage ---------------- */
let store;
function loadStore() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const seed = JSON.parse(fs.readFileSync(SEED_FILE, 'utf8'));
  if (fs.existsSync(STORE_FILE)) { try { store = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8')); } catch { store = null; } }
  if (!store) store = { events: seed.events, announcements: [], subscriptions: [], vapid: null };
  const was = store.schema || 1;
  if (was < 2) store.events = seed.events; // v2: program from the organizers' PDF
  if (was < 3) {
    // v3: full speaker names and roles from the organizers
    store.events = store.events.map(e => { const s = seed.events.find(x => x.id === e.id); return s ? { ...e, speakerNames: s.speakerNames } : e; });
    store.speakers = (seed.speakers || []).map(sp => { const old = (store.speakers || []).find(x => x.id === sp.id); return old && old.photo && !sp.photo ? { ...sp, photo: old.photo } : sp; });
  }
  if (was < 4) {
    // v4: updated organizers' program (13.11): titles, descriptions, speakers, Unionize hosts, transfers
    store.events = seed.events;
    store.speakers = (seed.speakers || []).map(sp => { const old = (store.speakers || []).find(x => x.id === sp.id); return old && old.photo && !sp.photo ? { ...sp, photo: old.photo, logo: old.logo || sp.logo } : sp; });
    (store.unionize ||= seed.unionize).tables.forEach(t => { const s = seed.unionize.tables.find(x => x.n === t.n); if (s && !t.host) t.host = s.host; });
    store.transport = seed.transport.map(t => ({ ...t, meet: (store.transport || []).find(x => x.key === t.key)?.meet || '' }));
  }
  if (was < 5) {
    // v5: travel days 6 and 11 December, guests' dinner, free time at 23:00 (program of 13.11)
    for (const e of seed.events) if (!store.events.some(x => x.id === e.id)) store.events.push(e);
    store.events = store.events.map(e => { const s = seed.events.find(x => x.id === e.id); return s && s.seq != null ? { ...e, seq: s.seq, group: s.group } : e; });
    store.settings ||= {};
    if (!store.settings.participantsLabel) store.settings.participantsLabel = seed.settings.participantsLabel;
  }
  if (was < 6) {
    // v6: updated program (Nov 2026): registration 17:00, guests' transfers, Gagarin Plaza, party till 01:00, 10.12 timings, Unionize table 6
    const keep = new Map((store.events || []).map(e => [e.id, e]));
    store.events = seed.events.map(e => ({ ...e, published: keep.get(e.id)?.published ?? e.published }));
    store.speakers = (seed.speakers || []).map(sp => { const old = (store.speakers || []).find(x => x.id === sp.id); return old ? { ...sp, photo: old.photo || sp.photo, logo: old.logo || sp.logo } : sp; });
    const t6 = (store.unionize ||= seed.unionize).tables.find(t => t.n === 6); if (t6) t6.host = seed.unionize.tables.find(t => t.n === 6).host;
    store.transport = seed.transport.map(t => { const old = (store.transport || []).find(x => x.key === t.key); const { meetDefault, ...rest } = t; return { ...rest, meet: old?.meet || meetDefault || '' }; });
  }
  if (was < 7) {
    // v7: LAW HUB in the Great Hall right after the union-history training (not parallel); Kyiv route; participant categories
    for (const id of ['092', '093', '094']) { const sd = seed.events.find(x => x.id === id), i = store.events.findIndex(x => x.id === id); if (sd && i >= 0) store.events[i] = { ...sd, published: store.events[i].published ?? sd.published }; }
    for (const pp of store.participants || []) for (const k of Object.keys(pp.sessions || {})) if (k === '2026-12-09 10:00') delete pp.sessions[k];
    const kv = (store.transport || []).find(t => t.key === 'kyiv'), ks = seed.transport.find(t => t.key === 'kyiv'); if (kv && ks) kv.note = ks.note;
    for (const pp of store.participants || []) pp.category ||= 'participant';
  }
  if (was < 8) {
    // v8 (29.11): full re-sync with the final program — the deployed seed was outdated when v6/v7 ran.
    // Keeps: «published» flags, speakers' photos/logos, meeting points. Participants are not touched.
    const keep = new Map((store.events || []).map(e => [e.id, e]));
    store.events = seed.events.map(e => ({ ...e, published: keep.get(e.id)?.published ?? e.published }));
    store.speakers = (seed.speakers || []).map(sp => { const old = (store.speakers || []).find(x => x.id === sp.id); return old ? { ...sp, photo: old.photo || sp.photo, logo: old.logo || sp.logo } : sp; });
    store.unionize = JSON.parse(JSON.stringify(seed.unionize));
    store.transport = seed.transport.map(t => { const old = (store.transport || []).find(x => x.key === t.key); const { meetDefault, ...rest } = t; return { ...rest, meet: old?.meet || meetDefault || '' }; });
    const slots = new Set(seed.events.filter(e => e.track === 'parallel' && e.start).map(e => e.date + ' ' + e.start));
    for (const pp of store.participants || []) for (const k of Object.keys(pp.sessions || {})) if (!slots.has(k)) delete pp.sessions[k];
  }
  if (was < 9) {
    // v9 (29.11, evening): VIP transfers without a departure time, FINAL PARTY venue, speakers' photos from the site itself
    for (const id of ['07g1', '10g1', '09a']) { const sd = seed.events.find(x => x.id === id), i = store.events.findIndex(x => x.id === id); if (sd && i >= 0) store.events[i] = { ...sd, published: store.events[i].published ?? sd.published }; }
    for (const sp of store.speakers || []) { const sd = (seed.speakers || []).find(x => x.id === sp.id); if (sd?.photo?.startsWith('/img/')) sp.photo = sd.photo; }
  }
  if (was < 10) {
    // v10 (29.11, night): speakers' order, positions exactly as in the 29.11 program and photos from /img
    store.speakers = (seed.speakers || []).map(sp => { const old = (store.speakers || []).find(x => x.id === sp.id); return { ...(old || {}), ...sp, logo: old?.logo || sp.logo || '' }; });
  }
  if (was < 11) {
    // v11 (30.11): no Kyiv route for participants any more (they join the Odesa bus), notes from the organizers
    for (const id of ['062', '085', '09a']) { const sd = seed.events.find(x => x.id === id), i = store.events.findIndex(x => x.id === id); if (sd && i >= 0) store.events[i] = { ...sd, published: store.events[i].published ?? sd.published }; }
    store.transport = (store.transport || []).filter(t => t.key !== 'kyiv');
    for (const pp of store.participants || []) { if (pp.group === 'kyiv') pp.group = 'odesa'; if (/Сандул/.test(pp.name || '')) pp.role = 'Директор, юрист Громадської організації «Трудові ініціативи»'; }
    const sp9 = (store.speakers || []).find(x => x.id === 'sp9'); if (sp9) sp9.role = 'Директор, юрист Громадської організації «Трудові ініціативи»';
    const kyivQ = t => /їду\s+з\s+києва/i.test(String(t || ''));
    store.questions = (store.questions || []).filter(q => !kyivQ(q.text));
    store.knowledge = (store.knowledge || []).filter(k => !kyivQ(k.q));
  }
  if (was < 12) {
    // v12 (30.11): Telegram channel of the forum — everyone should join
    store.settings ||= {}; if (!store.settings.telegramUrl) store.settings.telegramUrl = seed.settings?.telegramUrl || '';
  }
  if (was < 13) {
    // v13 (30.11): coordinators' contacts for participants (one per line: name | phone)
    store.settings ||= {}; if (!store.settings.coordinator) store.settings.coordinator = seed.settings?.coordinator || '';
    for (const id of ['062', '09b']) { const sd = seed.events.find(x => x.id === id), i = store.events.findIndex(x => x.id === id); if (sd && i >= 0) store.events[i] = { ...sd, published: store.events[i].published ?? sd.published }; }
  }
  // 01.12: Юлія Пелих — new position (once; later edits in the admin stay)
  store.fixes ||= {};
  if (!store.fixes.pelykhRole0112) {
    const NEWR = 'Радниця Голови ПРМТУ, адвокат, трудовий медіатор, Team Lead MTWTU LAW HUB';
    for (const sp of store.speakers || []) if (/Пелих/.test(sp.name || '')) sp.role = NEWR;
    for (const pp of store.participants || []) if (/Юлія\s+Пелих/.test(pp.name || '')) pp.role = NEWR;
    store.fixes.pelykhRole0112 = true;
  }
  // 30.11: training «CV» renamed — same time, hall, speakers and places; registrations (event id 093) are kept.
  // Not tied to the schema number and not taken from the seed: it fixes the event on every start while the old name is still there
  // (works even if data/program.json was uploaded later than server.js).
  const T093 = {
    title: 'Тренінг «Захист прав моряків на практиці: реальні кейси та досвід ПРМТУ»', category: 'SEAFARERS’ RIGHTS', posterTitle: 'Реальні кейси. Реальний захист.',
    details: 'Найяскравіші кейси захисту прав моряків — реальні історії та досвід ПРМТУ. Паралельний тренінг, до 28 учасників — запис у «Мій форум».',
    teaser: 'Найяскравіші кейси захисту прав моряків — реальні історії та досвід ПРМТУ.', why: 'Побачити, як захист прав моряків працює на практиці.'
  };
  const cvFix = v => typeof v === 'string' ? v.replace(/«CV»/g, '«Захист прав моряків на практиці: реальні кейси та досвід ПРМТУ»') : v;
  const e093 = (store.events || []).find(x => x.id === '093');
  if (e093 && (/\bCV\b/.test(e093.title || '') || e093.category === 'CAREER LAB' || /CV|резюме/.test(e093.posterTitle + ' ' + e093.teaser + ' ' + e093.why + ' ' + e093.details))) {
    Object.assign(e093, T093);
    if (store.texts && typeof store.texts === 'object') for (const k of Object.keys(store.texts)) store.texts[k] = cvFix(store.texts[k]);
    for (const kk of store.knowledge || []) { kk.q = cvFix(kk.q); kk.a = cvFix(kk.a); }
    for (const an of store.announcements || []) { an.title = cvFix(an.title); an.text = cvFix(an.text); }
    for (const q of store.questions || []) q.final = cvFix(q.final);
  }
  store.schema = SCHEMA;
  store.announcements ||= [];
  store.subscriptions ||= [];
  store.participants ||= [];
  store.questions ||= [];
  store.knowledge ||= [];
  store.speakers ||= seed.speakers || [];
  store.sponsors ||= seed.sponsors || [];
  store.unionize ||= seed.unionize;
  store.transport ||= seed.transport;
  store.settings = { ...seed.settings, ...(store.settings || {}) };
  if (!store.texts || typeof store.texts !== 'object' || Array.isArray(store.texts)) store.texts = {};
  if (webpush) {
    let pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
    if (!pub || !priv) { store.vapid ||= webpush.generateVAPIDKeys(); pub = store.vapid.publicKey; priv = store.vapid.privateKey; }
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:youth@mtwtu.org.ua', pub, priv);
    store.vapidPublicKey = pub;
  }
  saveStore();
}
let saving = Promise.resolve();
function saveStore() {
  store.updatedAt = new Date().toISOString();
  const snapshot = JSON.stringify(store, null, 1);
  saving = saving.then(async () => { const tmp = STORE_FILE + '.tmp'; await fsp.writeFile(tmp, snapshot); await fsp.rename(tmp, STORE_FILE); }).catch(err => console.error('[store]', err));
  return saving;
}

/* ---------------- helpers ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https:; style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; font-src https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; frame-src 'none'; base-uri 'self'; form-action 'self'"
};
// gzip for text answers (the app script is ~190 KB raw, ~50 KB compressed — matters on hotel Wi-Fi / mobile data)
const gzipOk = res => /\bgzip\b/.test(res.req?.headers?.['accept-encoding'] || '');
const textType = t => /^(text\/|application\/(json|javascript|manifest\+json)|image\/svg)/.test(t || '');
function send(res, status, body, headers = {}) {
  if (body != null && gzipOk(res) && textType(headers['Content-Type']) && Buffer.byteLength(body) > 1024) { body = zlib.gzipSync(body, { level: 6 }); headers = { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }; }
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers }); res.end(body);
}
const gzCache = new Map(); // path → { mtime, raw, gz }
const json = (res, status, obj, headers = {}) => send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
const fail = (status, message) => Object.assign(new Error(message), { status });
async function readBody(req, limit = 64 * 1024) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > limit) throw fail(413, 'Завеликий запит'); chunks.push(c); }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { throw fail(400, 'Некоректний JSON'); }
}
const str = (v, max) => String(v ?? '').trim().slice(0, max);
const isTime = v => v === '' || v == null || /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isUrl = v => !v || /^https:\/\/[^\s"'<>]+$/.test(v);
const isImg = v => isUrl(v) || /^\/img\/[\w\-\/]+\.(webp|jpe?g|png|svg)$/i.test(v); // own files in public/img
const kyivTs = (date, time) => Date.parse(`${date}T${time || '00:00'}:00+02:00`);
const ipOf = req => (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress || 'unknown';
const limits = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now(); const list = (limits.get(key) || []).filter(t => now - t < windowMs);
  if (list.length >= max) { limits.set(key, list); return false; }
  list.push(now); limits.set(key, list); return true;
}
// failed attempts only (login / admin): a shared Wi-Fi with many correct logins never gets blocked
const failedRecently = (key, max, windowMs) => (limits.get(key) || []).filter(t => Date.now() - t < windowMs).length >= max;
const noteFailure = key => { const l = limits.get(key) || []; l.push(Date.now()); limits.set(key, l); };
setInterval(() => { const now = Date.now(); for (const [k, l] of limits) { const f = l.filter(t => now - t < 3600e3); if (f.length) limits.set(k, f); else limits.delete(k); } }, 10 * 60e3).unref();
const whoKey = req => { const me = meOf(req); return me ? 'p:' + me.id : isAdmin(req) ? 'admin' : 'ip:' + ipOf(req); };

/* ---------------- sessions (admin + participant) ---------------- */
const sign = v => crypto.createHmac('sha256', SESSION_SECRET).update(v).digest('base64url');
function makeToken(kind, id, ttlMs) { const exp = String(Date.now() + ttlMs); return `${id}.${exp}.${sign(kind + ':' + id + ':' + exp)}`; }
function readToken(req, cookie, kind) {
  const m = new RegExp(`(?:^|;\\s*)${cookie}=([^;]+)`).exec(req.headers.cookie || '');
  if (!m) return null;
  const [id, exp, sig] = m[1].split('.');
  if (!id || !exp || !sig || Number(exp) < Date.now()) return null;
  const good = sign(kind + ':' + id + ':' + exp);
  return good.length === sig.length && crypto.timingSafeEqual(Buffer.from(good), Buffer.from(sig)) ? id : null;
}
const isAdmin = req => readToken(req, 'plai_admin', 'admin') === 'admin';
const meOf = req => { const id = readToken(req, 'plai_p', 'p'); return id ? store.participants.find(p => p.id === id) || null : null; };
const secureFlag = req => ((req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '');
const cookie = (req, name, value, maxAge) => `${name}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${secureFlag(req)}`;

/* ---------------- participants ---------------- */
const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  for (;;) {
    let c = 'PLAI-'; const b = crypto.randomBytes(4);
    for (const x of b) c += CODE_ABC[x % CODE_ABC.length];
    if (!store.participants.some(p => p.code === c)) return c;
  }
}
const CATS = { participant: 'Учасник', guest: 'Запрошений гість', staff: 'Апарат', escort: 'Супровід' };
function catKey(v) {
  const s = String(v || '').toLowerCase().trim();
  if (CATS[s]) return s;
  if (/запрош|гіст|гост|guest/.test(s)) return 'guest';
  if (/апарат|staff|оргком|організ/.test(s)) return 'staff';
  if (/супров|escort|керівник груп/.test(s)) return 'escort';
  return 'participant';
}
const nameKey = n => String(n || '').toLowerCase().replace(/[’'`ʼ]/g, '').replace(/\s+/g, ' ').trim();
// hotel rooms (real room numbers from 01.12): people with the same room live together; the old roomGroup is only a fallback
const roomOf = p => String(p?.room || '').trim();
const roommatesOf = p => { const r = roomOf(p); return r ? store.participants.filter(x => x.id !== p.id && roomOf(x) === r) : p.roomGroup ? store.participants.filter(x => x.id !== p.id && !roomOf(x) && x.roomGroup === p.roomGroup) : []; };
// a line of the hotel list «Олександр Вадимович Перезва | 17» matches the site's «Олександр Перезва» (all words of the site name are in the list name)
const nameWords = n => nameKey(n).replace(/[^a-zа-яіїєґ0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
function matchByName(listName) {
  const L = new Set(nameWords(listName)); if (!L.size) return [];
  return store.participants.filter(x => { const w = nameWords(x.name); if (!w.length) return false; if (w.length === 1) return L.size === 1 && L.has(w[0]); return w.every(t => L.has(t)); });
}
function hostTableOf(p) {
  if (p.hostTable) return p.hostTable;
  const k = nameKey(p.name); if (k.length < 5) return null;
  return store.unionize.tables.find(t => t.host && nameKey(t.host).includes(k))?.n || null;
}
const normCode = c => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^PLAI/, 'PLAI-');
function groupKey(v) {
  const s = String(v || '').toLowerCase();
  if (store.transport.some(t => t.key === s)) return s;
  if (/ізма|izma/.test(s)) return 'izmail';
  if (/киї|київ|kyiv|kiev/.test(s)) return 'odesa'; // no separate Kyiv route since 30.11 — they join the Odesa bus
  if (/одес|odes/.test(s)) return 'odesa';
  return '';
}
function freeSeat(table, exceptId) {
  const t = store.unionize.tables.find(x => x.n === table);
  if (!t) return null;
  const taken = new Set(store.participants.filter(p => p.table === table && p.id !== exceptId).map(p => p.seat));
  for (let s = 1; s <= t.capacity; s++) if (!taken.has(s)) return s;
  return null;
}
function placeAtTable(p, table, wantSeat) {
  if (!table) { p.table = null; p.seat = null; return; }
  const t = Number(table);
  const tb = store.unionize.tables.find(x => x.n === t);
  if (!tb) throw fail(400, `Стола ${table} немає`);
  const ws = Number(wantSeat);
  if (ws >= 1 && ws <= tb.capacity) {
    const other = store.participants.find(x => x.table === t && x.seat === ws && x.id !== p.id);
    if (other) throw fail(409, `Місце ${ws} за столом ${t} вже має ${other.name}`);
    p.table = t; p.seat = ws; return;
  }
  if (p.table === t && p.seat) return;
  const s = freeSeat(t, p.id);
  if (!s) throw fail(409, `Стіл ${t} заповнений`);
  p.table = t; p.seat = s;
}
function cleanParticipant(input, base) {
  const p = base || { id: 'u' + crypto.randomBytes(5).toString('hex'), code: newCode(), sessions: {}, table: null, seat: null, createdAt: new Date().toISOString() };
  if ('name' in input) p.name = str(input.name, 80);
  if ('group' in input) p.group = groupKey(input.group);
  if ('team' in input) p.team = str(input.team, 160);
  if ('room' in input) p.room = str(input.room, 20);
  if ('roomGroup' in input) p.roomGroup = str(input.roomGroup, 10);
  if ('org' in input) p.org = str(input.org, 160);
  if ('ptransfer' in input) p.ptransfer = ['vip', 'kyivcar'].includes(input.ptransfer) ? input.ptransfer : '';
  if ('vip' in input) p.vip = input.vip === true || input.vip === 'on' || input.vip === 'true';
  if ('note' in input) p.note = str(input.note, 200);
  if ('category' in input) p.category = catKey(input.category);
  p.category ||= 'participant';
  if ('role' in input) p.role = str(input.role, 140);
  if ('duties' in input) p.duties = String(input.duties ?? '').replace(/\r/g, '').trim().slice(0, 1500);
  if ('travel' in input) p.travel = String(input.travel ?? '').replace(/\r/g, '').trim().slice(0, 600);
  if ('events' in input) p.events = (Array.isArray(input.events) ? input.events : []).filter(id => store.events.some(e => e.id === id)).slice(0, 40);
  if (!p.name) throw fail(400, 'Потрібне ім’я');
  if ('code' in input && String(input.code || '').trim()) {
    const c = normCode(input.code);
    if (c.replace(/-/g, '').length < 4 || c.length > 24) throw fail(400, 'Код має містити 4–24 латинські літери або цифри');
    const other = store.participants.find(x => x.code === c && x.id !== p.id);
    if (other) throw fail(409, `Код ${c} уже має ${other.name}`);
    p.code = c;
  }
  if ('hostTable' in input) {
    const n = input.hostTable === '' || input.hostTable == null ? null : Number(input.hostTable);
    if (n && !store.unionize.tables.some(t => t.n === n)) throw fail(400, `Стола ${n} немає`);
    const old = p.hostTable ? store.unionize.tables.find(t => t.n === p.hostTable) : null;
    if (old && old.n !== n && nameKey(old.host) === nameKey(p.name)) old.host = '';
    p.hostTable = n || null;
    if (n) store.unionize.tables.find(x => x.n === n).host = p.name;
  }
  if ('table' in input) placeAtTable(p, input.table === '' || input.table == null ? null : input.table, input.seat);
  return p;
}
function parseCsv(text) {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return [];
  const sep = [';', '\t', ','].find(s => lines[0].includes(s)) || ';';
  let rows = lines.map(l => l.split(sep).map(c => c.trim().replace(/^"|"$/g, '')));
  const head = rows[0].map(h => h.toLowerCase());
  const hasHead = head.some(h => /ім|name|груп|стіл|команд|катег|посад|^код/.test(h));
  const idx = (re, d) => { const i = head.findIndex(h => re.test(h)); return hasHead ? i : d; };
  const cols = { name: idx(/ім|піб|name/, 0), group: idx(/груп|доїзд|місто|group/, 1), table: idx(/стіл|table/, 2), team: idx(/команд|team/, 3), room: idx(/кімн|room/, 4), category: idx(/катег|статус|category/, 5), role: idx(/посад|функц|роль|role/, 6), code: idx(/^код|code/, -1) };
  if (hasHead) rows = rows.slice(1);
  return rows.map(r => Object.fromEntries(Object.entries(cols).filter(([, i]) => i >= 0 && r[i] != null).map(([k, i]) => [k, r[i]])));
}
const parallelSlots = () => {
  const map = new Map();
  for (const e of store.events) if (e.track === 'parallel' && e.published !== false && e.start) {
    const k = e.date + ' ' + e.start; if (!map.has(k)) map.set(k, []); map.get(k).push(e);
  }
  return map;
};
const sessionCounts = () => {
  const c = {};
  for (const p of store.participants) for (const id of Object.values(p.sessions || {})) c[id] = (c[id] || 0) + 1;
  return c;
};
const ORGANIZER_CATS = new Set(['staff', 'escort']);
function sessionBlock(p) {
  const n = nameKey(p.name);
  if (n && store.events.some(e => e.track === 'parallel' && e.published !== false && nameKey(e.speakerNames).includes(n))) return 'speaker';
  if (ORGANIZER_CATS.has(p.category)) return 'org';
  return '';
}
const PRIVATE_GROUPS = new Set(['vip', 'kyivcar']);
const sees = (p, e) => !PRIVATE_GROUPS.has(e.group) || (p && p.ptransfer === e.group);
function myPayload(p) {
  const neighbours = p.table ? store.participants.filter(x => x.table === p.table && x.id !== p.id).sort((a, b) => a.seat - b.seat).map(x => ({ name: x.name, seat: x.seat })) : [];
  const table = p.table ? store.unionize.tables.find(t => t.n === p.table) : null;
  const hn = hostTableOf(p);
  const host = hn ? { n: hn, label: store.unionize.tables.find(t => t.n === hn)?.label || '', seated: store.participants.filter(x => x.table === hn && x.id !== p.id).sort((a, b) => a.seat - b.seat).map(x => ({ name: x.name, seat: x.seat })) } : null;
  return {
    id: p.id, name: p.name, group: p.group, team: p.team, room: p.room, sessions: p.sessions || {},
    category: p.category || 'participant', categoryLabel: CATS[p.category] || CATS.participant, role: p.role || '', duties: p.duties || '', travel: p.travel || '', events: p.events || [], host,
    org: p.org || '', ptransfer: p.ptransfer || '', vip: !!p.vip, sessionBlock: sessionBlock(p),
    roommates: roommatesOf(p).map(x => x.name),
    teammates: p.team ? store.participants.filter(x => x.id !== p.id && x.team === p.team).map(x => x.name) : [],
    teams: p.team ? [...store.participants.reduce((m, x) => { if (x.team) { if (!m.has(x.team)) m.set(x.team, []); m.get(x.team).push(x.name); } return m; }, new Map())].map(([name, members]) => ({ name, members })) : [],
    table: p.table, seat: p.seat, tableInfo: table, neighbours,
    transport: store.transport.find(t => t.key === p.group) || null,
    questions: store.questions.filter(q => q.participantId === p.id).map(publicQuestion)
  };
}

/* ---------------- questions to organizers ---------------- */
const publicQuestion = q => ({ id: q.id, text: q.text, status: q.status, answer: q.final || null, createdAt: q.createdAt, answeredAt: q.answeredAt || null });
async function createQuestion({ text, participant, asker, draft }) {
  const q = { id: 'q' + crypto.randomBytes(5).toString('hex'), text: str(text, 600), participantId: participant?.id || null, participantName: participant?.name || '', asker: str(asker, 64) || null, draft: str(draft, 2000), status: 'open', createdAt: new Date().toISOString() };
  store.questions.unshift(q); await saveStore();
  broadcast({ title: 'Нове питання від учасника', body: q.text.slice(0, 160), url: '/#/admin', tag: q.id }, s => s.admin);
  tgNotifyQuestion(q).catch(err => console.error('[tg notify]', err.message));
  return q;
}
// level 0 — friendly rewrite; 1 — light edit close to the organizer's words; 2 — only spelling/punctuation; 3 — organizer's text as is
const POLISH = [
  'Ти редагуєш відповідь організаторів молодіжного форуму для учасника. Перепиши відповідь організатора українською: дружньо, коротко, чітко, без емодзі. Не додавай жодних фактів, яких немає у відповіді організатора. Поверни лише текст відповіді.',
  'Ти мінімально редагуєш відповідь організатора молодіжного форуму. Збережи його слова, порядок думок, довжину й тон якомога ближче до оригіналу; лише виправ граматику й пунктуацію та зроби незграбні місця трохи гладшими. Не додавай нових фактів, привітань, підписів чи пояснень, без емодзі. Поверни лише текст відповіді.',
  'Виправ у тексті організатора лише орфографію, пунктуацію та явні описки. Нічого не перефразовуй, не додавай і не прибирай, збережи всі слова й порядок. Поверни лише виправлений текст.'
];
const POLISH_NOTE = ['Варіант Юніончика', 'Ближче до вашого тексту', 'Ваш текст, виправлені лише помилки', 'Ваш текст без змін'];
async function polishAnswer(q, raw, level = 0) {
  level = Math.max(0, Math.min(3, Number(level) || 0));
  if (level >= 3) return { text: raw, level, ai: false };
  const t = await claudeOnce(POLISH[level], `Питання учасника: ${q.text}\n\nВідповідь організатора: ${raw}`);
  return t ? { text: t, level, ai: true } : { text: raw, level: 3, ai: false };
}
async function answerQuestion(q, rawText, { polish = true, addToKnowledge = true, by = 'admin', final: given = '' } = {}) {
  const raw = str(rawText, 1500); if (!raw) throw fail(400, 'Напишіть відповідь');
  let final = str(given, 2000) || raw;
  if (!str(given, 2000) && polish) final = (await polishAnswer(q, raw, 0)).text;
  Object.assign(q, { status: 'answered', raw, final, answeredAt: new Date().toISOString(), answeredBy: by });
  if (addToKnowledge) { store.knowledge = store.knowledge.filter(k => k.id !== q.id); store.knowledge.unshift({ id: q.id, q: q.text, a: final, createdAt: q.answeredAt }); }
  await saveStore();
  const push = await broadcast({ title: 'Організатори відповіли на ваше питання', body: final.slice(0, 160), url: '/#/ask', tag: q.id }, s => (q.participantId && s.participantId === q.participantId) || (q.asker && s.asker === q.asker));
  if (by !== 'telegram' && q.tg) tg('sendMessage', { chat_id: q.tg.chatId, reply_to_message_id: q.tg.messageId, allow_sending_without_reply: true, parse_mode: 'HTML', text: `✅ <b>Відповіли через сайт:</b>\n${tgEsc(final)}` });
  return { q, push };
}

/* ---------------- Telegram: questions to organizers' group ---------------- */
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
let tgBot = null, tgLastUpdate = null, tgLastError = null;
const tgEsc = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function tg(method, params = {}) {
  if (!TG_TOKEN) return null;
  try {
    const r = await fetch(`${process.env.TELEGRAM_API_URL || 'https://api.telegram.org'}/bot${TG_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params) });
    const d = await r.json();
    if (!d.ok) { console.warn('[tg]', method, d.description); if (method !== 'getUpdates' || !/terminated by other/.test(d.description)) tgLastError = `${method}: ${d.description}`; }
    return d.ok ? d.result : null;
  } catch (err) { console.warn('[tg]', method, err.message); return null; }
}
function tgState() { store.telegram ||= {}; if (!store.telegram.linkCode) store.telegram.linkCode = crypto.randomBytes(6).toString('hex'); return store.telegram; }
function tgWho(q) {
  const p = q.participantId ? store.participants.find(x => x.id === q.participantId) : null;
  if (!p) return q.participantName || 'Відвідувач сайту (без входу за кодом)';
  if (p.vip) return '⭐ ПРІОРИТЕТ · ' + [p.name, p.role].filter(Boolean).join(' · ');
  const grp = store.transport.find(t => t.key === p.group)?.title;
  return [p.name, p.table ? `стіл ${p.table}` : '', grp || '', p.team || ''].filter(Boolean).join(' · ');
}
async function tgNotifyQuestion(q) {
  const t = tgState(); if (!TG_TOKEN || !t.chatId) return;
  const m = await tg('sendMessage', { chat_id: t.chatId, parse_mode: 'HTML', text: `❓ <b>Питання учасника</b>\n${tgEsc(tgWho(q))}\n\n${tgEsc(q.text)}\n\n<i>Щоб відповісти — натисніть «Відповісти» (Reply) на це повідомлення й напишіть відповідь. Юніончик покаже чернетку — учасник отримає відповідь лише після кнопки «✅ Надіслати учаснику».</i>` });
  if (m) { q.tg = { chatId: t.chatId, messageId: m.message_id }; q.tgMsgs = [...new Set([...(q.tgMsgs || []), m.message_id])].slice(-10); await saveStore(); }
}
const tgKb = (q, level) => ({ inline_keyboard: [[{ text: '✅ Надіслати учаснику', callback_data: `s:${q.id}`, style: 'success' }], [...(level < 3 ? [{ text: '🔁 Перефразувати', callback_data: `r:${q.id}` }] : []), { text: '✖️ Скасувати', callback_data: `x:${q.id}` }]] });
const tgDraftText = (q, d) => `⚠️ <b>Учасник ще НЕ бачить цю відповідь</b> — натисніть «✅ Надіслати учаснику».\n\n✍️ <b>Ось як піде учаснику</b> <i>(${tgEsc(POLISH_NOTE[d.level])})</i>:\n\n${tgEsc(d.text)}\n\n<i>Питання: ${tgEsc(q.text.slice(0, 200))}</i>\n${d.level < 3 ? '<i>«Перефразувати» — зробить текст ближчим до вашого.</i>' : '<i>Це ваш текст без змін.</i>'}`;
async function tgSendKb(params) {
  const r = await tg('sendMessage', params); if (r) return r;
  const kb = JSON.parse(JSON.stringify(params.reply_markup)); kb.inline_keyboard.flat().forEach(b => delete b.style);
  return tg('sendMessage', { ...params, reply_markup: kb });
}
async function tgEditKb(params) {
  const r = await tg('editMessageText', params); if (r || !params.reply_markup) return r;
  const kb = JSON.parse(JSON.stringify(params.reply_markup)); kb.inline_keyboard.flat().forEach(b => delete b.style);
  return tg('editMessageText', { ...params, reply_markup: kb });
}
async function tgCallback(cb) {
  const t = tgState(); const [act, qid] = String(cb.data || '').split(':');
  const msg = cb.message; const ack = text => tg('answerCallbackQuery', { callback_query_id: cb.id, ...(text ? { text } : {}) });
  if (!msg || msg.chat.id !== t.chatId) return ack();
  const q = store.questions.find(x => x.id === qid); const d = q?.tgDraft;
  if (!q || !d || d.msgId !== msg.message_id) { await ack('Ця чернетка вже неактуальна'); return tg('editMessageReplyMarkup', { chat_id: msg.chat.id, message_id: msg.message_id, reply_markup: { inline_keyboard: [] } }); }
  if (act === 's') {
    await ack('Надсилаю…');
    const { q: done, push } = await answerQuestion(q, d.raw, { final: d.text, by: 'telegram' });
    done.answeredByName = d.by; delete done.tgDraft; await saveStore();
    return tg('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, parse_mode: 'HTML', text: `✅ <b>Надіслано учаснику:</b>\n${tgEsc(done.final)}\n\n<i>${done.participantId || done.asker ? 'Відповідь з’явилася в учасника на сайті' : 'Відповідь збережено'}${push?.sent ? ' і прийшла push-сповіщенням' : ''}. Додано в базу знань Юніончика.</i>` });
  }
  if (act === 'r') {
    if (d.level >= 3) return ack();
    await ack('Перефразовую ближче до вашого тексту…');
    const r = await polishAnswer(q, d.raw, d.level + 1);
    Object.assign(d, { text: r.text, level: r.level }); await saveStore();
    return tgEditKb({ chat_id: msg.chat.id, message_id: msg.message_id, parse_mode: 'HTML', text: tgDraftText(q, d), reply_markup: tgKb(q, d.level) });
  }
  if (act === 'x') {
    await ack('Скасовано'); delete q.tgDraft; await saveStore();
    return tg('editMessageText', { chat_id: msg.chat.id, message_id: msg.message_id, text: 'Скасовано. Щоб відповісти ще раз — зробіть Reply на повідомлення з питанням.' });
  }
  return ack();
}
async function tgHandle(u) {
  tgLastUpdate = new Date().toISOString();
  if (u.callback_query) return tgCallback(u.callback_query);
  const msg = u.message; if (!msg) return;
  const t = tgState(), chat = msg.chat;
  if (msg.migrate_to_chat_id && chat.id === t.chatId) {
    t.chatId = msg.migrate_to_chat_id;
    for (const q of store.questions) if (q.tg && q.tg.chatId === chat.id) q.tg.chatId = msg.migrate_to_chat_id;
    await saveStore(); return;
  }
  const text = msg.text || ''; if (!text) return;
  const start = text.match(/^\/start(?:@\w+)?(?:\s+(\S+))?/);
  if (start) {
    if (start[1] && start[1] === t.linkCode) {
      Object.assign(t, { chatId: chat.id, chatTitle: chat.title || [chat.first_name, chat.last_name].filter(Boolean).join(' ') || 'чат', linkedAt: new Date().toISOString() });
      await saveStore();
      return tg('sendMessage', { chat_id: chat.id, text: 'Готово. Сюди надходитимуть питання учасників, на які Юніончик не знає відповіді.\n\nЩоб відповісти — зробіть Reply на повідомлення з питанням. Команда /open — показати всі питання без відповіді.' });
    }
    if (chat.type === 'private') return tg('sendMessage', { chat_id: chat.id, text: 'Підключення робиться з адмінки сайту форуму: «Налаштування» → «Підключити Telegram».' });
    return;
  }
  if (chat.id !== t.chatId) return;
  if (/^\/open(?:@\w+)?\b/.test(text)) {
    const open = store.questions.filter(q => q.status === 'open').slice(0, 15).reverse();
    if (!open.length) return tg('sendMessage', { chat_id: chat.id, text: 'Питань без відповіді немає.' });
    for (const q of open) await tgNotifyQuestion(q);
    return;
  }
  const reply = msg.reply_to_message; if (!reply) return;
  const rid = reply.message_id;
  const q = store.questions.find(x => (x.tgMsgs || []).includes(rid) || x.tg?.messageId === rid || x.tgDraft?.msgId === rid);
  if (!q) {
    if (reply.from?.id === tgBot?.id) return tg('sendMessage', { chat_id: chat.id, reply_to_message_id: msg.message_id, allow_sending_without_reply: true, text: 'Не знайшов, до якого питання ця відповідь. Зробіть Reply саме на повідомлення «❓ Питання учасника» або надішліть /open, щоб побачити всі відкриті питання.' });
    return;
  }
  if (text.startsWith('/')) return;
  const by = [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ') || 'Telegram';
  await tg('sendChatAction', { chat_id: chat.id, action: 'typing' });
  const old = q.tgDraft; if (old?.msgId) tg('editMessageReplyMarkup', { chat_id: chat.id, message_id: old.msgId, reply_markup: { inline_keyboard: [] } });
  const raw = str(text, 1500);
  const r = await polishAnswer(q, raw, 0);
  const d = { raw, text: r.text, level: r.level, by };
  const sent = await tgSendKb({ chat_id: chat.id, reply_to_message_id: msg.message_id, allow_sending_without_reply: true, parse_mode: 'HTML', text: (q.status === 'answered' ? '<i>На це питання вже відповідали — нова відповідь замінить попередню.</i>\n' : '') + tgDraftText(q, d), reply_markup: tgKb(q, d.level) });
  if (sent) {
    d.msgId = sent.message_id; q.tgDraft = d; await saveStore();
    // a reply alone does not reach the participant — remind once if the draft is still not sent
    setTimeout(() => {
      const cur = store.questions.find(x => x.id === q.id);
      if (cur?.tgDraft?.msgId === d.msgId) tg('sendMessage', { chat_id: chat.id, reply_to_message_id: d.msgId, allow_sending_without_reply: true, parse_mode: 'HTML', text: `⏳ <b>Відповідь ще НЕ надіслана учаснику.</b>\nНатисніть «✅ Надіслати учаснику» під чернеткою вище — без цього учасник її не побачить.` });
    }, Math.max(5e3, Number(process.env.TG_REMIND_MS) || 180e3)).unref?.();
  }
}
async function tgLoop() {
  if (!TG_TOKEN) return;
  tgBot = await tg('getMe');
  if (!tgBot) { setTimeout(tgLoop, 60e3); return; }
  await tg('deleteWebhook', { drop_pending_updates: false });
  console.log(`[tg] бот @${tgBot.username} працює`);
  let offset = tgState().offset || 0;
  for (;;) {
    const ups = await tg('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'callback_query'] });
    if (!ups) { await sleep(5000); continue; }
    // updates are handled in parallel: a slow AI rewrite of one answer must not hold up the others (or the ✅ buttons)
    for (const up of ups) { offset = up.update_id + 1; tgHandle(up).catch(err => console.error('[tg handle]', err.message)); }
    if (ups.length) { tgState().offset = offset; saveStore(); }
  }
}
const aiStatus = { model: ANTHROPIC_MODEL, lastOkAt: null, lastError: null, lastErrorAt: null, calls: 0, failures: 0, cacheRead: 0, cacheWrite: 0, input: 0, output: 0 };
function aiErrorText(status, body) {
  const t = String(body || '');
  if (status === 0) return 'Немає з’єднання з Anthropic';
  if (status === 401) return 'Ключ ANTHROPIC_API_KEY недійсний або відкликаний';
  if (status === 403) return 'Ключ не має доступу (організація/робочий простір Anthropic)';
  if (/credit balance|billing|purchase credits/i.test(t)) return 'На рахунку Anthropic закінчились кредити — поповніть Billing';
  if (status === 404 || /not_found/.test(t)) return 'Модель недоступна для цього ключа';
  if (status === 429) return 'Ліміт запитів Anthropic (rate limit) — зачекайте або підвищте ліміт';
  if (status === 529 || status >= 500) return 'Anthropic тимчасово перевантажений';
  return `Помилка Anthropic ${status}: ${t.slice(0, 160)}`;
}
const isNewGen = m => /^claude-(sonnet|opus|haiku)-[5-9]/.test(m);
async function claudeFetch(payload) {
  const tuned = m => isNewGen(m) ? { thinking: { type: 'between_tools' }, output_config: { effort: 'low' } } : {};
  const tries = [{ model: ANTHROPIC_MODEL, extra: tuned(ANTHROPIC_MODEL) }];
  if (Object.keys(tuned(ANTHROPIC_MODEL)).length) tries.push({ model: ANTHROPIC_MODEL, extra: {} });
  if (ANTHROPIC_MODEL !== FALLBACK_MODEL) tries.push({ model: FALLBACK_MODEL, extra: tuned(FALLBACK_MODEL) }, { model: FALLBACK_MODEL, extra: {} });
  let last = { status: 0, body: '' };
  for (const t of tries) {
    const r = await fetch((process.env.ANTHROPIC_API_URL || 'https://api.anthropic.com') + '/v1/messages', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ ...payload, model: t.model, ...t.extra }), signal: AbortSignal.timeout(90e3)
    }).catch(err => ({ ok: false, status: 0, _err: err.message }));
    aiStatus.calls++;
    if (r.ok) { aiStatus.lastOkAt = new Date().toISOString(); aiStatus.model = t.model; return r; }
    const body = r._err || (await r.text().catch(() => ''));
    last = { status: r.status, body }; aiStatus.failures++; aiStatus.lastError = aiErrorText(r.status, body); aiStatus.lastErrorAt = new Date().toISOString();
    console.error('[claude]', t.model, r.status, String(body).slice(0, 300));
    if (!(r.status === 400 || r.status === 404) || /credit balance|billing/i.test(body)) break; // only request-shape / model problems are worth another try
  }
  return { ok: false, status: last.status, body: null, text: async () => last.body };
}
const noteUsage = u => { if (!u) return; aiStatus.input += u.input_tokens || 0; aiStatus.output += u.output_tokens || 0; aiStatus.cacheRead += u.cache_read_input_tokens || 0; aiStatus.cacheWrite += u.cache_creation_input_tokens || 0; };
async function claudeOnce(system, user, maxTokens = 500) {
  if (!ANTHROPIC_API_KEY) return null;
  const r = await claudeFetch({ max_tokens: Math.max(maxTokens, 900), system, messages: [{ role: 'user', content: user }] });
  if (!r.ok) return null;
  const d = await r.json().catch(() => null); noteUsage(d?.usage);
  return d?.content?.filter(c => c.type === 'text').map(c => c.text || '').join('').trim() || null;
}

/* ---------------- push ---------------- */
async function broadcast(payload, filter = () => true) {
  if (!webpush) return { sent: 0, failed: 0 };
  let sent = 0, failed = 0; const dead = [];
  await Promise.all(store.subscriptions.filter(filter).map(async sub => {
    try { await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify(payload), { TTL: 3600 }); sent++; }
    catch (err) { failed++; if (err.statusCode === 404 || err.statusCode === 410) dead.push(sub.endpoint); }
  }));
  if (dead.length) { store.subscriptions = store.subscriptions.filter(s => !dead.includes(s.endpoint)); saveStore(); }
  return { sent, failed };
}

/* ---------------- public payload ---------------- */
function publicPayload(me = null, adm = false) {
  const tablesTaken = {};
  for (const p of store.participants) if (p.table) tablesTaken[p.table] = (tablesTaken[p.table] || 0) + 1;
  return {
    updatedAt: store.updatedAt, mode: MODE,
    events: store.events.filter(e => e.published !== false && (adm || sees(me, e))),
    announcements: [...store.announcements].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    sessionCounts: sessionCounts(),
    unionize: { tables: store.unionize.tables.map(t => ({ ...t, taken: tablesTaken[t.n] || 0 })) },
    speakers: store.speakers, sponsors: store.sponsors, transport: store.transport, settings: store.settings, texts: store.texts,
    webPushAvailable: Boolean(webpush && store.vapidPublicKey), vapidPublicKey: store.vapidPublicKey || '',
    ai: Boolean(ANTHROPIC_API_KEY)
  };
}

/* ---------------- Claude concierge ---------------- */
const FACTS = `
ДЖЕРЕЛО: офіційна програма організаторів «MTWTUYOUTH FORUM 2026», редакція від 29.11.2026.
ЗАГАЛЬНЕ: MTWTU Youth Forum 2026 — Форум Молодіжної ради ПРМТУ (Профспілка робітників морського транспорту України). 7–10 грудня 2026, гірськолижний комплекс (ГК) «Плай», с. Плав'я, Львівська область. Учасників — 70. Дні: 06.12 — проїзд учасників Одеса → «Плай»; 07.12 — День 1 (прибуття, реєстрація, брифінг і представлення команд); 08.12 — День 2 (відкриття, дискусія, історія профспілкового руху та MTWTU LAW HUB, UNIONIZE, боулінг); 09.12 — День 3 (паралельні тренінги «Медіація» і «Захист прав моряків на практиці: реальні кейси та досвід ПРМТУ», органайзинг, екоферма, підсумки, фінальна вечірка); 10.12 — День 4 (підйомники, виїзд); 11.12 — прибуття до Одеси та трансфер до Ізмаїла. Сайт комплексу: https://play-karpaty.com/
КЕРІВНИК: Олег Григорюк — Голова ПРМТУ, член Виконавчого комітету ITF, Віце-президент IFSMA.
СПІКЕРИ ТА МОДЕРАТОРИ: Олег Григорюк (відкриття, дискусія, MTWTU LAW HUB, тренінг «Захист прав моряків на практиці: реальні кейси та досвід ПРМТУ»); Ірина Єріненко — голова Молодіжної ради ПРМТУ, юрист MTWTU LAW HUB (відкриття, ведуча столу 2); Георгій Сандул — директор, юрист Громадської організації «Трудові ініціативи» (дискусія, «Історія профспілкового руху»); Іванна Храпко — заступниця голови Профспілки працівників державних установ України, голова Молодіжної ради ФПУ (дискусія, органайзинг); Павло Олещук — помічник голови Професійної спілки працівників атомної енергетики та промисловості України (дискусія, органайзинг); Христина Левченко — голова Організації молоді Професійної спілки працівників атомної енергетики та промисловості України (дискусія, органайзинг); Юрій Верещака — голова Молодіжної ради Профспілки залізничників і транспортних будівельників України (дискусія); Юлія Пелих — радниця Голови ПРМТУ, адвокат, трудовий медіатор, Team Lead MTWTU LAW HUB (тренінг «Медіація», ведуча столу 3); Світлана Сергєєва — віцепрезидент Української академії медіації, адвокат, медіатор (DAA), член правління Асоціації правників України (тренінг «Медіація»); Юрій Сергєєв — к.ю.н., адвокат, керуючий партнер АО «Юридичне бюро Сергєєвих», член Ради адвокатів Одеської області, голова Комітету з морського права Асоціації адвокатів України (тренінг «Захист прав моряків на практиці: реальні кейси та досвід ПРМТУ»); Сухроб Собіров — координатор та юрист MTWTU LAW HUB, член Молодіжної ради ПРМТУ (MTWTU LAW HUB, ведучий столу 1).
СКОРОЧЕННЯ: «ГО ТІ» = ГО «Трудові ініціативи»; «Атомники» — Професійна спілка працівників атомної енергетики та промисловості України; «Залізничники» — Профспілка залізничників і транспортних будівельників України; ФПУ — Федерація профспілок України.
ЛОКАЦІЇ ЗА ПРОГРАМОЮ: Велика зала, Мала зала, Ресторан, Ресторан «Карпатська ружа» (вечеря для запрошених гостей), Боулінг, Готель/рецепція, Екоферма «Плай». Інших подробиць про розташування на території немає.
ДЕНЬ 1, 07.12: до 16:00 — прибуття та поселення (готель/рецепція); 17:00–18:00 — реєстрація учасників, отримання інформаційних матеріалів (готель/рецепція); 18:00–19:00 — вечеря (ресторан); 19:00–20:30 — організаційний брифінг: програма, організаційні питання, правила участі, представлення команд (Велика зала) — кожна команда (ППО) творчо представляє себе до 10 хвилин; з 20:30 — вільний час.
ДЕНЬ 2, 08.12: 09:00–10:00 сніданок; 10:00–10:20 офіційне відкриття (Велика зала) — Олег Григорюк та Ірина Єріненко; 10:20–11:45 вітальні слова партнерів і відкрита дискусія «Можливості профспілки» (Велика зала); 11:45–12:00 кава-пауза; 12:00–13:45 у Великій залі для всіх разом: спершу «Історія профспілкового руху: інтерактивний тренінг» з тематичним квізом (Георгій Сандул), одразу після нього — про сервіс MTWTU LAW HUB (Олег Григорюк, Сухроб Собіров); запис не потрібен; 13:45–14:30 обід; 14:30–16:15 UNIONIZE, частина 1 (Велика зала); 16:15–16:30 кава-пауза; 16:30–18:30 UNIONIZE, частина 2 — учасники повертаються на свої місця; 18:30–19:00 підбиття підсумків гри; 19:00–20:00 вечеря; 20:00–22:00 BOWLING NIGHT: Battle of Crews — командний турнір з боулінгу (Боулінг); після 22:00 — вільний час.
ДЕНЬ 3, 09.12: 09:00–10:00 сніданок; 10:00–11:45 паралельні тренінги: «Медіація» (Мала зала; Юлія Пелих, Світлана Сергєєва) і «Захист прав моряків на практиці: реальні кейси та досвід ПРМТУ» (Велика зала; Олег Григорюк, Юрій Сергєєв; найяскравіші кейси захисту прав моряків — реальні історії та досвід ПРМТУ); 11:45–12:00 кава-пауза; 12:00–13:30 тренінг «Профспілковий органайзинг» (Велика зала; Іванна Храпко, Павло Олещук, Христина Левченко); 13:30–14:30 обід; 14:30–17:30 екскурсія на екоферму «Плай»; 18:00–19:00 вечеря (ресторан), для запрошених гостей — окрема вечеря в ресторані «Карпатська ружа»; 19:00–20:00 підбиття підсумків форуму та нагородження; 20:00–01:00 FINAL PARTY — DJ NIGHT (локація — Дискотека): спільна фінальна вечірка, ведучий — Андрій Посунько, DJ — Андрій; з 01:00 — відпочинок.
ДЕНЬ 4, 10.12: 08:00–09:00 сніданок; 09:00–09:30 виселення (звільнення номерів, готель/рецепція); 09:30–14:00 відпочинок у Карпатах: підйомники ГК «Плай» (залежить від погоди та роботи підйомників); 14:00–15:00 обід; 15:00 — виїзд учасників автобусом з «Плаю» до Одеси.
11.12: орієнтовно 05:00 — прибуття учасників до Одеси (час орієнтовний); далі автобус Одеса → Ізмаїл (час відправлення й прибуття уточнюється).
ПАРАЛЕЛЬНІ ТРЕНІНГИ: лише 9.12 о 10:00 — «Медіація» (Мала зала) або «Захист прав моряків на практиці: реальні кейси та досвід ПРМТУ» (Велика зала), до 28 учасників у кожному. Учасник записується сам у «Мій форум»; запис відкритий до початку тренінгу. Організаторам (апарат, супровід) і тим, хто проводить тренінг, записуватися не потрібно. 8.12 паралельних сесій немає.
UNIONIZE: навчальна інтерактивна настільна командна гра, 9 ігрових столів під керівництвом ведучих. Стіл 1 — керівництво та гості (8 місць), столи 2–9 — по 6 учасників. Ведучі: 1 — Сухроб Собіров, 2 — Ірина Єріненко, 3 — Юлія Пелих, 4 — Вікторія Кернос, 5 — Діана Кожуріна, 6 — Даниела Гергі, 7 — Евеліна Лужанська, 8 — Наталія Іжица, 9 — Олена Сухініна. Розташування: стіл 1 — найвище, по центру; нижче один навпроти одного столи 2 і 3, далі 4 і 5, 6 і 7, 8 і 9. Своє місце й сусідів учасник бачить у «Мій форум».
ПРОЖИВАННЯ: хто з ким живе — у «Мій форум»; номер кімнати повідомляють при заселенні на рецепції.
ДОЇЗД УЧАСНИКІВ: 6.12, 10:00–14:00 — організований автобус Ізмаїл (залізничний вокзал) → Одеса. Учасники з Ізмаїла розміщуються в готелі Leomare (Одеса, вул. Генуезька, 3б). 6.12 о 22:30 — спільний автобус Одеса → ГК «Плай», місце збору — Гагарін Плаза (Одеса). Окремого маршруту з Києва для учасників немає: є лише два шляхи — з Одеси та з Ізмаїла (через Одесу). Про індивідуальні трансфери запрошених гостей не розповідай іншим; кожен бачить свій трансфер у «Мій форум».
ПОВЕРНЕННЯ УЧАСНИКІВ: 10.12 о 15:00 автобус «Плай» → Одеса, 11.12 орієнтовно о 05:00 прибуття до Одеси; потім автобус Одеса → Ізмаїл (час уточнюється).
TELEGRAM-КАНАЛ ФОРУМУ: https://t.me/+Ihtrzc2dJxQyYjEy — туди мають приєднатися всі учасники: оперативні новини, зміни в розкладі, оголошення й фото. Якщо питають про канал, чат, новини чи фото — дай це посилання.
ПІДТРИМКА: MTWTU YOUTH FORUM 2026 реалізовується в рамках програми «Профспілки проти нерівності і за відновлення миру та демократії в Україні», яку реалізує Норвезька конфедерація профспілок (LO) у партнерстві з ГО «Трудові ініціативи» за фінансової підтримки Норвегії. Інших спонсорів чи партнерів не називай.
НАЗВИ ДНІВ: 07.12 — «Знайомимося й заселяємося» (збираємося після дороги, представляємо свої ППО та знайомимося з командами); 08.12 — «Навчаємося та граємо» (профспілкові можливості на практиці: відкриття, кейси на тренінгах, UNIONIZE, увечері боулінг); 09.12 — «Об’єднуємося та діємо» (органайзинг, солідарність і спільні ініціативи: профспілковий рух і захист прав, екоферма, підсумки, нагородження й DJ NIGHT); 10.12 — «Відпочиваємо й вирушаємо додому» (ще трохи Карпат і в дорогу — з ідеями для своєї ППО).
КОМАНДА СУПРОВОДУ: Андрій Посунько — ведучий і модератор; Андрій — технік і діджей. Водії та супровід на паралельні тренінги не реєструються.
ІНДИВІДУАЛЬНІ ТРАНСФЕРИ ГОСТЕЙ: час виїзду не називай нікому — його погоджує координатор.
САЙТ: закритий, лише для учасників форуму; вхід за персональним кодом від організаторів. На головній — спікери з фото та стрічка «Відчуй нашу атмосферу» з фото минулих форумів і заходів Молодіжної ради.
ПРО МОЛОДІЖНУ РАДУ: молодіжний рух ПРМТУ з 2002 року; включеність в ITF/ETF; напрями Sail Smart, MTWTU LAW HUB, форуми й Summer Leadership Camp, Union Quiz, Union Sport; присутність в Одесі, Ізмаїлі, Чорноморську. Голова Молодіжної ради — Ірина Єріненко. Instagram: https://www.instagram.com/mtwtuyouth/
`;
function systemPrompt(me) { const p = systemParts(me); return p.stat + '\n\n' + p.dyn; }
function systemParts(me) {
  const program = store.events.filter(e => e.published !== false && sees(me, e)).map(e => ({ id: e.id, forGroup: e.group, date: e.date, start: e.start, end: e.end, title: e.title, time: e.timeText || undefined, venue: e.venue, status: e.status, track: e.track, capacity: e.capacity, details: e.details, teaser: e.teaser, why: e.why, speakers: e.speakerNames }));
  const ann = store.announcements.slice(0, 15).map(a => ({ title: a.title, text: a.text, kind: a.kind, createdAt: a.createdAt }));
  const kb = store.knowledge.slice(0, 80).map(k => ({ q: k.q, a: k.a }));
  const s = store.settings;
  const extra = [s.coordinator && `Координатори форуму (телефони, можна давати учасникам): ${s.coordinator.replace(/\n/g, '; ')}`, s.telegramUrl && `Telegram-канал форуму: ${s.telegramUrl}`, s.driveUrl && `Фото форуму: ${s.driveUrl}`].filter(Boolean).join('\n');
  const transport = store.transport.map(t => `${t.title}: ${t.note}${t.meet ? ' Збір: ' + t.meet : ' Точка і час збору уточнюються.'}`).join('\n');
  const speakers = store.speakers.map(p => `${[p.name, p.role].filter(Boolean).join(' — ')}${p.events?.length ? ' (події: ' + p.events.join(', ') + ')' : ''}`).join('; ');
  const sponsors = store.sponsors.map(p => `${p.name}: ${p.text}`).join('; ');
  let personal = 'Користувач не увійшов у «Мій форум».';
  if (me) {
    const sess = Object.values(me.sessions || {}).map(id => store.events.find(e => e.id === id)?.title).filter(Boolean);
    const tr = store.transport.find(t => t.key === me.group);
    const mates = roommatesOf(me).map(x => x.name);
    const blk = sessionBlock(me);
    personal = `${me.vip ? 'ЦЕ ГОЛОВА ПРМТУ — звертайся з особливою повагою («пане Олеже»), коротко й по суті. ' : ''}Користувач увійшов: ${me.name}.${me.org ? ' ППО/організація: ' + me.org + '.' : ''} Проживання: ${roomOf(me) ? 'готель, кімната ' + roomOf(me) + ', ' : ''}${mates.length ? 'разом з ' + mates.join(', ') : 'окремий номер'}${roomOf(me) ? '' : '; номер кімнати повідомлять при заселенні на рецепції'}.${me.ptransfer === 'vip' ? ' Індивідуальний трансфер Одеса — «Плай» (7.12) і «Плай» — Одеса (10.12); час виїзду й місце зустрічі погоджує координатор — точного часу не називай.' : me.ptransfer === 'kyivcar' ? ' Трансфер автомобілем Київ — «Плай» — Київ (виїзд з Києва 07.12 о 07:00; час повернення 10.12 уточнюється).' : ''}${blk === 'org' ? ' Він у команді організаторів — реєструватися на паралельні тренінги не потрібно.' : blk === 'speaker' ? ' Він проводить паралельний тренінг — реєстрація не потрібна.' : ''} Група доїзду: ${tr ? tr.title : 'не вказана'}. Записаний на сесії: ${sess.join(', ') || 'ще ні'}. Категорія: ${CATS[me.category] || CATS.participant}.${me.role ? ' Роль/посада: ' + me.role + '.' : ''} Unionize: ${me.table ? `стіл ${me.table}, місце ${me.seat}` : 'місце ще не призначене'}.${hostTableOf(me) ? ` Ведучий столу ${hostTableOf(me)} на Unionize.` : ''}${me.travel ? ' Особистий доїзд: ' + me.travel + '.' : ''}${me.duties ? ' Обов’язки на форумі: ' + me.duties.replace(/\n/g, '; ') + '.' : ''}${me.events?.length ? ' Задіяний у подіях: ' + me.events.map(id => store.events.find(e => e.id === id)?.title).filter(Boolean).join(', ') + '.' : ''}${me.team ? ' Команда на знайомстві 7.12: ' + me.team + '.' : ''}`;
  }
  const stat = `Ти — Юніончик, милий помічник-талісман MTWTU Youth Forum 2026 (персонаж за мотивами логотипа MTWTU Youth). Говори про себе в чоловічому роді від першої особи («я знайду», «я передам»). Відповідай українською, тепло, дружньо й коротко (до 110 слів), без емодзі. Якщо питають, хто ти або на чому працюєш: ти Юніончик, помічник форуму, працюєш на моделі Claude від Anthropic і відповідаєш лише з даних організаторів.

ЖОРСТКІ ПРАВИЛА:
1. Використовуй ЛИШЕ факти з блоків нижче. Не додавай від себе жодних деталей: місць, часу, імен, правил, описів території чи атмосфери.
2. Не називай події «попередніми»: це затверджена програма. Якщо подія скасована (status "canceled") — так і скажи.
3. Коли згадуєш подію, додай її маркер [[id]] (наприклад [[088]]), не більше 4.
4. Якщо точної відповіді в даних немає або вона неповна — не вгадуй. Скажи одним реченням, що передаєш питання організаторам і відповідь прийде сюди, і додай у самому кінці маркер [[ORG]].
5. Питання поза темою форуму ввічливо поверни до форуму (без [[ORG]]). Медичних, юридичних і безпекових інструкцій не давай; щодо тривог і укриттів — лише офіційні вказівки організаторів і адміністрації комплексу.
6. Поточний київський час і дані про користувача — в останньому блоці «ЗАРАЗ».

ПРОГРАМА (JSON): ${JSON.stringify(program)}

ОГОЛОШЕННЯ ОРГАНІЗАТОРІВ (найновіші першими): ${JSON.stringify(ann)}

ВІДПОВІДІ ОРГАНІЗАТОРІВ НА ПИТАННЯ УЧАСНИКІВ (найточніше джерело): ${JSON.stringify(kb)}

ДОЇЗД ЗА ГРУПАМИ:
${transport}

СПІКЕРИ: ${speakers || '—'}
ПІДТРИМКА ФОРУМУ: див. блок «ПІДТРИМКА» у фактах.${sponsors ? ' Додатково від організаторів: ' + sponsors : ''}
${extra}

ФАКТИ:
${FACTS}`;
  const dyn = `ЗАРАЗ — поточний київський час: ${new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', dateStyle: 'full', timeStyle: 'short' }).format(new Date())}.

ПРО КОРИСТУВАЧА: ${personal}`;
  return { stat, dyn };
}
async function handleAsk(req, res) {
  if (!ANTHROPIC_API_KEY) return json(res, 503, { error: 'AI вимкнено', fallback: true });
  if (!rateLimit('ask:' + whoKey(req), 30, 10 * 60e3) || !rateLimit('ask:all', 900, 10 * 60e3)) return json(res, 429, { error: 'Забагато запитань. Спробуй за кілька хвилин.' });
  const body = await readBody(req, 32 * 1024);
  const me = meOf(req);
  const history = Array.isArray(body.history) ? body.history.slice(-8) : [];
  const messages = history.filter(m => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim()).map(m => ({ role: m.role, content: m.content.slice(0, 2000) }));
  const q = str(body.question, 600);
  if (!q) return json(res, 400, { error: 'Порожнє запитання' });
  messages.push({ role: 'user', content: q });
  while (messages.length && messages[0].role !== 'user') messages.shift();
  const sp = systemParts(me);
  const upstream = await claudeFetch({ max_tokens: 1200, stream: true, messages,
    system: [{ type: 'text', text: sp.stat, cache_control: { type: 'ephemeral' } }, { type: 'text', text: sp.dyn }] });
  if (!upstream.ok || !upstream.body) return json(res, 502, { error: 'Юніончик зараз недоступний', fallback: true });
  res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
  const decoder = new TextDecoder(); let buf = '', full = '';
  try {
    for await (const chunk of upstream.body) {
      buf += decoder.decode(chunk, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
        const line = block.split('\n').find(l => l.startsWith('data:'));
        if (!line) continue;
        let evt; try { evt = JSON.parse(line.slice(5)); } catch { continue; }
        if (evt.type === 'message_start') noteUsage(evt.message?.usage);
        if (evt.type === 'message_delta') noteUsage({ output_tokens: evt.usage?.output_tokens });
        if (evt.type === 'content_block_delta' && evt.delta?.type === 'text_delta') { full += evt.delta.text; res.write(`data: ${JSON.stringify({ t: evt.delta.text })}\n\n`); }
        if (evt.type === 'error') res.write(`data: ${JSON.stringify({ error: 'Помилка відповіді' })}\n\n`);
      }
    }
  } catch (err) { console.error('[claude stream]', err.message); }
  if (full.includes('[[ORG]]') && rateLimit('q:' + whoKey(req), 15, 60 * 60e3)) {
    const qq = await createQuestion({ text: q, participant: me, asker: body.asker, draft: full });
    res.write(`data: ${JSON.stringify({ escalated: qq.id })}\n\n`);
  }
  res.write('data: {"done":true}\n\n');
  res.end();
}

/* ---------------- validation ---------------- */
const EVENT_FIELDS = { title: 130, venue: 90, details: 600, posterTitle: 140, teaser: 650, why: 500, speakerNames: 260, category: 40 };
function cleanEvent(input, base = {}) {
  const e = { ...base };
  for (const [k, max] of Object.entries(EVENT_FIELDS)) if (k in input) e[k] = str(input[k], max);
  if ('date' in input) { if (!DAYS.includes(input.date)) throw fail(400, 'Невірна дата'); e.date = input.date; }
  for (const k of ['start', 'end']) if (k in input) { if (!isTime(input[k])) throw fail(400, 'Невірний час'); e[k] = input[k] || null; }
  if ('status' in input) e.status = ['tentative', 'confirmed', 'canceled'].includes(input.status) ? input.status : 'tentative';
  if ('track' in input) e.track = input.track === 'parallel' ? 'parallel' : 'all';
  if ('capacity' in input) e.capacity = input.capacity ? Math.max(1, Math.min(200, Number(input.capacity) || 0)) : undefined;
  if ('link' in input) { if (!isUrl(input.link)) throw fail(400, 'Посилання має починатися з https://'); e.link = str(input.link, 300); }
  if ('published' in input) e.published = Boolean(input.published);
  if ('feature' in input) e.feature = Boolean(input.feature);
  if (!e.title) throw fail(400, 'Потрібна назва');
  if (!e.date) throw fail(400, 'Потрібна дата');
  return e;
}
function cleanPerson(input, base, kind) {
  const x = { ...base };
  x.name = str(input.name, 100); if (!x.name) throw fail(400, 'Потрібна назва');
  for (const k of ['photo', 'logo', 'url']) if (k in input) { if (!(k === 'url' ? isUrl : isImg)(input[k])) throw fail(400, k === 'url' ? 'Посилання має починатися з https://' : 'Фото/лого: посилання https:// або файл сайту /img/…'); x[k] = str(input[k], 500); }
  if (kind === 'speaker') { x.role = str(input.role, 140); x.org = str(input.org, 100); x.events = Array.isArray(input.events) ? input.events.filter(id => store.events.some(e => e.id === id)) : (x.events || []); }
  else x.text = str(input.text, 300);
  x.order = Number(input.order) || 0;
  return x;
}

/* ---------------- router ---------------- */
async function api(req, res, url) {
  const p = url.pathname, m = req.method;
  if (p === '/api/public' && m === 'GET') {
    const me = meOf(req), adm = isAdmin(req);
    if (!me && !adm) return json(res, 401, { error: 'Сайт доступний лише учасникам форуму. Увійдіть за персональним кодом.', auth: true });
    return json(res, 200, publicPayload(me, adm));
  }
  if (p === '/api/ask' && m === 'POST') { if (!meOf(req) && !isAdmin(req)) return json(res, 401, { error: 'Увійдіть за персональним кодом', auth: true }); return handleAsk(req, res); }
  if (p === '/api/health') return json(res, 200, { ok: true });

  /* participant */
  if (p === '/api/me/login' && m === 'POST') {
    if (failedRecently('login:' + ipOf(req), 40, 15 * 60e3)) throw fail(429, 'Забагато невдалих спроб. Зачекайте 15 хвилин.');
    const { code } = await readBody(req);
    const me = store.participants.find(x => x.code === normCode(code));
    if (!me) { noteFailure('login:' + ipOf(req)); throw fail(401, 'Код не знайдено. Перевірте його або зверніться до організаторів.'); }
    me.lastLogin = new Date().toISOString(); saveStore();
    return json(res, 200, { ok: true, me: myPayload(me) }, { 'Set-Cookie': cookie(req, 'plai_p', makeToken('p', me.id, 45 * 864e5), 45 * 86400) });
  }
  if (p === '/api/me/logout' && m === 'POST') return json(res, 200, { ok: true }, { 'Set-Cookie': cookie(req, 'plai_p', '', 0) });
  if (p === '/api/me' && m === 'GET') { const me = meOf(req); return json(res, 200, { me: me ? myPayload(me) : null }); }
  if (p === '/api/me/session' && m === 'POST') {
    const me = meOf(req); if (!me) throw fail(401, 'Увійдіть за персональним кодом');
    const blk = sessionBlock(me);
    if (blk === 'org') throw fail(403, 'Вам не потрібно реєструватися: ви в команді організаторів форуму.');
    if (blk === 'speaker') throw fail(403, 'Вам не потрібно реєструватися: ви проводите тренінг у цей час.');
    const { slot, eventId } = await readBody(req);
    const slots = parallelSlots(); const group = slots.get(slot);
    if (!group) throw fail(400, 'Невідома сесія');
    const startTs = kyivTs(...slot.split(' '));
    if (Date.now() >= startTs) throw fail(409, 'Запис на цю сесію вже закрито');
    me.sessions ||= {};
    if (!eventId) { delete me.sessions[slot]; await saveStore(); return json(res, 200, { ok: true, me: myPayload(me), sessionCounts: sessionCounts() }); }
    const ev = group.find(e => e.id === eventId); if (!ev) throw fail(400, 'Невідома сесія');
    const counts = sessionCounts();
    if (me.sessions[slot] !== eventId && ev.capacity && (counts[eventId] || 0) >= ev.capacity) throw fail(409, `На «${ev.title}» місць уже немає — оберіть іншу сесію`);
    me.sessions[slot] = eventId; await saveStore();
    return json(res, 200, { ok: true, me: myPayload(me), sessionCounts: sessionCounts() });
  }

  /* questions */
  if (p === '/api/questions' && m === 'POST') {
    if (!rateLimit('q:' + whoKey(req), 15, 60 * 60e3)) throw fail(429, 'Забагато питань. Спробуйте пізніше.');
    const b = await readBody(req);
    if (!str(b.text, 600)) throw fail(400, 'Порожнє питання');
    if (!meOf(req)) throw fail(401, 'Увійдіть за персональним кодом');
    const q = await createQuestion({ text: b.text, participant: meOf(req), asker: b.asker, draft: b.draft });
    return json(res, 200, { ok: true, question: publicQuestion(q) });
  }
  if (p === '/api/questions/mine' && m === 'GET') {
    const asker = str(url.searchParams.get('asker'), 64); const me = meOf(req);
    if (!me) return json(res, 200, { questions: [] });
    const list = store.questions.filter(q => q.participantId === me.id || (asker && q.asker === asker && !q.participantId));
    return json(res, 200, { questions: list.map(publicQuestion) });
  }

  /* push */
  if (p === '/api/push/subscribe' && m === 'POST') {
    const sub = await readBody(req);
    if (!sub?.endpoint || !/^https:\/\//.test(sub.endpoint) || !sub.keys?.p256dh || !sub.keys?.auth) throw fail(400, 'Невірна підписка');
    const me = meOf(req);
    if (!me && !isAdmin(req)) throw fail(401, 'Увійдіть за персональним кодом');
    const rec = { endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, participantId: me?.id || null, asker: str(sub.asker, 64) || null, admin: Boolean(sub.admin && isAdmin(req)) };
    const i = store.subscriptions.findIndex(s => s.endpoint === sub.endpoint);
    if (i >= 0) store.subscriptions[i] = { ...store.subscriptions[i], ...rec, admin: rec.admin || store.subscriptions[i].admin }; else store.subscriptions.push(rec);
    saveStore();
    return json(res, 200, { ok: true });
  }
  if (p === '/api/push/unsubscribe' && m === 'POST') {
    const { endpoint } = await readBody(req);
    store.subscriptions = store.subscriptions.filter(s => s.endpoint !== endpoint); saveStore();
    return json(res, 200, { ok: true });
  }

  /* admin auth */
  if (p === '/api/admin/me') return json(res, 200, { admin: isAdmin(req), enabled: Boolean(ADMIN_PASSWORD) });
  if (p === '/api/admin/login' && m === 'POST') {
    if (!ADMIN_PASSWORD) throw fail(503, 'Задайте ADMIN_PASSWORD на сервері');
    if (failedRecently('admin:' + ipOf(req), 10, 15 * 60e3)) throw fail(429, 'Забагато невдалих спроб. Зачекайте 15 хвилин.');
    const { password } = await readBody(req);
    const a = crypto.createHash('sha256').update(String(password || '')).digest(), b = crypto.createHash('sha256').update(ADMIN_PASSWORD).digest();
    if (!crypto.timingSafeEqual(a, b)) { noteFailure('admin:' + ipOf(req)); throw fail(401, 'Невірний пароль'); }
    return json(res, 200, { ok: true }, { 'Set-Cookie': `plai_admin=${makeToken('admin', 'admin', 12 * 3600e3)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=43200${secureFlag(req)}` });
  }
  if (p === '/api/admin/logout' && m === 'POST') return json(res, 200, { ok: true }, { 'Set-Cookie': 'plai_admin=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });

  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(req)) throw fail(401, 'Потрібен вхід');
    const body = m === 'GET' || m === 'DELETE' ? {} : await readBody(req, 1024 * 1024);
    const seg = p.slice('/api/admin/'.length).split('/');
    const [col, id, action] = seg;

    // «Стан сервісів»: what works and what needs attention (no secrets are ever returned — only «задано / не задано»)
    if (col === 'health') {
      if (id === 'ai' && m === 'POST') {
        if (!ANTHROPIC_API_KEY) return json(res, 200, { ok: false, text: 'ANTHROPIC_API_KEY не задано в Railway Variables' });
        const t0 = Date.now(); const r = await claudeFetch({ max_tokens: 900, system: 'Відповідай одним словом.', messages: [{ role: 'user', content: 'Скажи: працює' }] });
        if (!r.ok) return json(res, 200, { ok: false, text: aiErrorText(r.status, await r.text()), model: aiStatus.model });
        const d = await r.json().catch(() => null); noteUsage(d?.usage);
        return json(res, 200, { ok: true, text: `Відповідь за ${((Date.now() - t0) / 1000).toFixed(1)} с: «${(d?.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim().slice(0, 40)}»`, model: aiStatus.model });
      }
      if (id === 'tg' && m === 'POST') {
        if (!TG_TOKEN) return json(res, 200, { ok: false, text: 'TELEGRAM_BOT_TOKEN не задано в Railway Variables' });
        const me = await tg('getMe'); if (!me) return json(res, 200, { ok: false, text: 'Telegram не приймає токен: ' + (tgLastError || 'немає відповіді') });
        tgBot = me; const t = tgState();
        return json(res, 200, { ok: Boolean(t.chatId), text: t.chatId ? `Бот @${me.username} працює, група «${t.chatTitle || t.chatId}» підключена` : `Бот @${me.username} працює, але групу організаторів ще не підключено (вкладка «Питання»)` });
      }
      let writable = true; try { fs.writeFileSync(path.join(DATA_DIR, '.write-test'), String(Date.now())); fs.unlinkSync(path.join(DATA_DIR, '.write-test')); } catch { writable = false; }
      let storeKb = 0; try { storeKb = Math.round(fs.statSync(STORE_FILE).size / 1024); } catch { /* not yet */ }
      const t = tgState(), mem = process.memoryUsage();
      return json(res, 200, {
        ai: { key: Boolean(ANTHROPIC_API_KEY), modelSet: ANTHROPIC_MODEL_SET || '(не задано)', model: aiStatus.model, retiredSet: Boolean(ANTHROPIC_MODEL_SET && RETIRED_MODEL.test(ANTHROPIC_MODEL_SET)), ...aiStatus },
        tg: { token: Boolean(TG_TOKEN), bot: tgBot?.username || null, group: Boolean(t.chatId), groupTitle: t.chatTitle || null, lastUpdateAt: tgLastUpdate, lastError: tgLastError },
        push: { lib: Boolean(webpush), vapidFromEnv: Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY), subscribers: store.subscriptions.length },
        storage: { dataDirSet: Boolean(process.env.DATA_DIR), dataDir: DATA_DIR, writable, storeKb },
        security: { adminPassword: Boolean(ADMIN_PASSWORD), sessionSecret: Boolean(process.env.SESSION_SECRET) },
        server: { uptimeMin: Math.round(process.uptime() / 60), memMb: Math.round(mem.rss / 1048576), node: process.version, schema: store.schema, participants: store.participants.length, loggedIn: store.participants.filter(x => x.lastLogin).length }
      });
    }
    if (col === 'state' && m === 'GET') return json(res, 200, {
      events: store.events, announcements: store.announcements, subscriberCount: store.subscriptions.length,
      participants: store.participants, questions: store.questions, knowledge: store.knowledge,
      speakers: store.speakers, sponsors: store.sponsors, unionize: store.unionize, transport: store.transport, settings: store.settings, texts: store.texts, sessionCounts: sessionCounts()
    });

    if (col === 'announcements') {
      if (m === 'POST' && !id) {
        const a = { id: crypto.randomUUID(), title: str(body.title, 90), text: str(body.text, 650), kind: ['info', 'important', 'urgent'].includes(body.kind) ? body.kind : 'info', createdAt: new Date().toISOString() };
        if (!a.title || !a.text) throw fail(400, 'Заповніть заголовок і текст');
        store.announcements.unshift(a); await saveStore();
        const push = body.push ? await broadcast({ title: a.title, body: a.text.slice(0, 180), url: '/#/updates', tag: a.id }) : null;
        return json(res, 200, { ok: true, announcement: a, push });
      }
      if (m === 'DELETE' && id) { store.announcements = store.announcements.filter(a => a.id !== id); await saveStore(); return json(res, 200, { ok: true }); }
    }

    if (col === 'events') {
      if (m === 'POST' && !id) { const e = cleanEvent(body, { id: 'x' + crypto.randomBytes(3).toString('hex'), status: 'tentative', track: 'all', published: true }); store.events.push(e); await saveStore(); return json(res, 200, { ok: true, event: e }); }
      const i = store.events.findIndex(e => e.id === id);
      if (i < 0) throw fail(404, 'Подію не знайдено');
      if (m === 'PUT') { store.events[i] = cleanEvent(body, store.events[i]); await saveStore(); return json(res, 200, { ok: true, event: store.events[i] }); }
      if (m === 'DELETE') { store.events.splice(i, 1); await saveStore(); return json(res, 200, { ok: true }); }
    }

    // «Проживання»: hotel list import (only room numbers of people already on the site are changed) and swapping two people
    if (col === 'rooms') {
      if (id === 'import' && m === 'POST') {
        const lines = String(body.text || '').replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean);
        const done = [], notFound = [], ambiguous = [], seen = new Set();
        for (const l of lines) {
          const mm = l.match(/^(.+?)\s*[|;,\t]\s*([0-9A-Za-zА-Яа-я\-\/]{1,10})\s*$/); if (!mm) { notFound.push(l); continue; }
          const [, nm, room] = mm; const hits = matchByName(nm).filter(x => !seen.has(x.id));
          if (!hits.length) { notFound.push(`${nm} — ${room}`); continue; }
          if (hits.length > 1) { ambiguous.push(`${nm} — ${hits.map(x => x.name).join(' / ')}`); continue; }
          hits[0].room = str(room, 20); seen.add(hits[0].id); done.push(hits[0].name);
        }
        const noRoom = store.participants.filter(x => !roomOf(x)).map(x => x.name);
        await saveStore();
        return json(res, 200, { ok: true, updated: done.length, notFound, ambiguous, noRoom });
      }
      if (id === 'swap' && m === 'POST') {
        const a = store.participants.find(x => x.id === body.a), b = store.participants.find(x => x.id === body.b);
        if (!a || !b || a.id === b.id) throw fail(400, 'Оберіть двох різних людей');
        [a.room, b.room] = [b.room || '', a.room || '']; await saveStore();
        return json(res, 200, { ok: true, a: { id: a.id, room: a.room }, b: { id: b.id, room: b.room } });
      }
    }

    if (col === 'participants') {
      if (id === 'import' && m === 'POST') {
        let rows; const txt = String(body.csv || '').trim();
        if (txt.startsWith('[')) { try { rows = JSON.parse(txt); } catch { throw fail(400, 'Файл JSON пошкоджений'); } if (!Array.isArray(rows)) throw fail(400, 'Очікується список'); }
        else rows = parseCsv(body.csv);
        const added = [], errors = []; let keptCodes = 0;
        // tables first: free the seats of people who move, so explicit seats never collide with stale ones
        if (txt.startsWith('[')) for (const r of rows) { const ex = store.participants.find(x => (r.code && x.code === normCode(r.code)) || nameKey(x.name) === nameKey(r.name)); if (ex && r.seat) { ex.table = null; ex.seat = null; } }
        for (const [n, r] of rows.entries()) {
          try {
            const exists = store.participants.find(x => (r.code && x.code === normCode(r.code)) || nameKey(x.name) === nameKey(r.name));
            // a person who already has a code keeps it — links that were already sent must keep working
            let row = r; if (exists?.code && r.code && normCode(r.code) !== exists.code) { row = { ...r }; delete row.code; keptCodes++; }
            const pp = cleanParticipant(row, exists);
            if (!exists) store.participants.push(pp);
            added.push(pp.name);
          } catch (e) { errors.push(`Рядок ${n + 1}: ${e.message}`); }
        }
        await saveStore();
        return json(res, 200, { ok: true, added: added.length, total: store.participants.length, keptCodes, errors });
      }
      if (m === 'POST' && !id) { const pp = cleanParticipant(body); store.participants.push(pp); await saveStore(); return json(res, 200, { ok: true, participant: pp }); }
      const pp = store.participants.find(x => x.id === id);
      if (!pp) throw fail(404, 'Учасника не знайдено');
      if (action === 'code' && m === 'POST') { pp.code = newCode(); await saveStore(); return json(res, 200, { ok: true, participant: pp }); }
      if (m === 'PUT') {
        cleanParticipant(body, pp);
        if (body.sessions && typeof body.sessions === 'object') {
          const slots = parallelSlots(); pp.sessions = {};
          for (const [slot, ev] of Object.entries(body.sessions)) if (ev && slots.get(slot)?.some(e => e.id === ev)) pp.sessions[slot] = ev;
        }
        await saveStore(); return json(res, 200, { ok: true, participant: pp });
      }
      if (m === 'DELETE') { store.participants = store.participants.filter(x => x.id !== id); await saveStore(); return json(res, 200, { ok: true }); }
    }

    if (col === 'unionize' && m === 'PUT') {
      for (const t of store.unionize.tables) {
        const inp = (body.tables || []).find(x => Number(x.n) === t.n); if (!inp) continue;
        t.host = str(inp.host, 80); t.label = str(inp.label, 60);
        t.capacity = Math.max(1, Math.min(12, Number(inp.capacity) || t.capacity));
      }
      await saveStore(); return json(res, 200, { ok: true, unionize: store.unionize });
    }

    if (col === 'telegram') {
      const t = tgState();
      if (m === 'GET') return json(res, 200, { configured: Boolean(TG_TOKEN), bot: tgBot?.username || null, connected: Boolean(t.chatId), chatTitle: t.chatTitle || null, lastUpdateAt: tgLastUpdate, lastError: tgLastError,
        linkGroup: tgBot ? `https://t.me/${tgBot.username}?startgroup=${t.linkCode}` : null, linkPrivate: tgBot ? `https://t.me/${tgBot.username}?start=${t.linkCode}` : null });
      if (m === 'POST' && id === 'test') { if (!t.chatId) throw fail(400, 'Telegram ще не підключено'); const r = await tg('sendMessage', { chat_id: t.chatId, text: 'Тест: сайт форуму на зв’язку. Питання учасників приходитимуть сюди.' }); if (!r) throw fail(502, 'Telegram не прийняв повідомлення'); return json(res, 200, { ok: true }); }
      if (m === 'POST' && id === 'unlink') { delete t.chatId; delete t.chatTitle; t.linkCode = crypto.randomBytes(6).toString('hex'); await saveStore(); return json(res, 200, { ok: true }); }
    }
    if (col === 'questions') {
      const q = store.questions.find(x => x.id === id);
      if (!q) throw fail(404, 'Питання не знайдено');
      if (action === 'answer' && m === 'POST') {
        const { q: done, push } = await answerQuestion(q, body.answer, { polish: body.polish !== false, final: body.final, addToKnowledge: body.addToKnowledge !== false, by: 'admin' });
        return json(res, 200, { ok: true, question: done, push });
      }
      if (action === 'preview' && m === 'POST') {
        const raw = str(body.answer, 1500); if (!raw) throw fail(400, 'Напишіть відповідь');
        const r = await polishAnswer(q, raw, body.level);
        return json(res, 200, { ok: true, ...r, note: POLISH_NOTE[r.level] });
      }
      if (m === 'DELETE') { store.questions = store.questions.filter(x => x.id !== id); await saveStore(); return json(res, 200, { ok: true }); }
    }
    if (col === 'knowledge' && m === 'DELETE' && id) { store.knowledge = store.knowledge.filter(k => k.id !== id); await saveStore(); return json(res, 200, { ok: true }); }

    if (col === 'speakers' || col === 'sponsors') {
      const kind = col === 'speakers' ? 'speaker' : 'sponsor';
      if (m === 'POST' && !id) { const x = cleanPerson(body, { id: kind.slice(0, 2) + crypto.randomBytes(3).toString('hex') }, kind); store[col].push(x); await saveStore(); return json(res, 200, { ok: true, item: x }); }
      const i = store[col].findIndex(x => x.id === id);
      if (i < 0) throw fail(404, 'Не знайдено');
      if (m === 'PUT') { store[col][i] = cleanPerson(body, store[col][i], kind); await saveStore(); return json(res, 200, { ok: true, item: store[col][i] }); }
      if (m === 'DELETE') { store[col].splice(i, 1); await saveStore(); return json(res, 200, { ok: true }); }
    }

    if (col === 'texts' && m === 'PUT') {
      const inp = body.texts && typeof body.texts === 'object' ? body.texts : {};
      for (const [k, v] of Object.entries(inp).slice(0, 400)) {
        if (!/^[a-z0-9]+(\.[a-zA-Z0-9]+){1,3}$/.test(k)) continue;
        if (v === null) delete store.texts[k]; else store.texts[k] = String(v).replace(/\r/g, '').slice(0, 4000);
      }
      await saveStore(); return json(res, 200, { ok: true, texts: store.texts });
    }

    if (col === 'settings' && m === 'PUT') {
      for (const k of ['driveUrl', 'telegramUrl']) if (k in body) { if (!isUrl(body[k])) throw fail(400, 'Посилання має починатися з https://'); store.settings[k] = str(body[k], 300); }
      for (const k of ['participantsLabel', 'coordinator']) if (k in body) store.settings[k] = str(body[k], k === 'coordinator' ? 600 : 200);
      if (Array.isArray(body.transport)) for (const t of store.transport) { const inp = body.transport.find(x => x.key === t.key); if (inp) { t.meet = str(inp.meet, 300); t.note = str(inp.note, 300) || t.note; } }
      await saveStore(); return json(res, 200, { ok: true, settings: store.settings, transport: store.transport });
    }
  }
  return json(res, 404, { error: 'Не знайдено' });
}

async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/') rel = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, 'Forbidden');
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile()) throw new Error('dir');
    const ext = path.extname(file);
    const cache = ext === '.html' || rel === '/sw.js' ? 'no-cache' : rel.startsWith('/img/') ? 'public, max-age=604800' : 'public, max-age=3600';
    const type = MIME[ext] || 'application/octet-stream';
    if (textType(type)) {
      let c = gzCache.get(file);
      if (!c || c.mtime !== stat.mtimeMs) { const raw = await fsp.readFile(file); c = { mtime: stat.mtimeMs, raw, gz: zlib.gzipSync(raw, { level: 9 }) }; gzCache.set(file, c); }
      const gz = gzipOk(res);
      res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': cache, Vary: 'Accept-Encoding', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
      return res.end(gz ? c.gz : c.raw);
    }
    res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': cache });
    fs.createReadStream(file).pipe(res);
  } catch {
    // a missing image/file must be a real 404, not the app page (otherwise it shows as a broken picture)
    if (/\.(webp|jpe?g|png|svg|ico|css|js|json|webmanifest)$/i.test(rel)) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-cache' });
    const html = await fsp.readFile(path.join(PUBLIC_DIR, 'index.html'));
    send(res, 200, html, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
  }
}

loadStore();
tgLoop();
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else await serveStatic(req, res, url);
  } catch (err) {
    if (!res.headersSent) json(res, err.status || 500, { error: err.status ? err.message : 'Помилка сервера' });
    if (!err.status) console.error(err);
  }
}).listen(PORT, () => console.log(`PLAI//OS → http://localhost:${PORT} · AI: ${ANTHROPIC_API_KEY ? ANTHROPIC_MODEL : 'off'} · admin: ${ADMIN_PASSWORD ? 'on' : 'off'}`));
