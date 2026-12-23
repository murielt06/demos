// Plateforme contacts et campagnes de Muriel.
// Node 22+, sans dependance. Base SQLite dans /data. Lemlist est lu via un pont n8n (lecture seule).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const PORT = +process.env.PORT || 3000;
const DATA = process.env.DATA_DIR || '/data';
const BRIDGE_URL = process.env.BRIDGE_URL;
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN;
const SETUP_TOKEN = process.env.SETUP_TOKEN || '';
const SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const LEMLIST_USER = process.env.LEMLIST_USER || '';
const SYNC_HOURS = +process.env.SYNC_HOURS || 3;
const PUB = path.join(path.dirname(new URL(import.meta.url).pathname), 'public');

fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'plateforme.db'));
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY, email TEXT, first TEXT, last TEXT, full TEXT, job TEXT, company TEXT,
  linkedin TEXT, li_key TEXT, created TEXT, unsub INTEGER DEFAULT 0, source TEXT DEFAULT 'lemlist', seen TEXT);
CREATE INDEX IF NOT EXISTS i_c_email ON contacts(email);
CREATE INDEX IF NOT EXISTS i_c_li ON contacts(li_key);
CREATE TABLE IF NOT EXISTS mine (contact_id TEXT PRIMARY KEY, statut TEXT, notes TEXT, updated TEXT);
CREATE TABLE IF NOT EXISTS tags (contact_id TEXT, tag TEXT, added TEXT, PRIMARY KEY(contact_id, tag));
CREATE INDEX IF NOT EXISTS i_t_tag ON tags(tag);
CREATE TABLE IF NOT EXISTS campaigns (id TEXT PRIMARY KEY, name TEXT, status TEXT, labels TEXT, emoji TEXT,
  created TEXT, archived INTEGER, sequence TEXT, leads_synced TEXT);
CREATE TABLE IF NOT EXISTS leads (campaign_id TEXT, lead_id TEXT, contact_id TEXT, email TEXT, li_key TEXT,
  first TEXT, last TEXT, job TEXT, company TEXT, linkedin TEXT, state TEXT, PRIMARY KEY(campaign_id, lead_id));
CREATE INDEX IF NOT EXISTS i_l_contact ON leads(contact_id);
CREATE INDEX IF NOT EXISTS i_l_li ON leads(li_key);
CREATE TABLE IF NOT EXISTS convs (contact_id TEXT PRIMARY KEY, name TEXT, channel TEXT, last_text TEXT,
  last_at TEXT, unread INTEGER, campaign TEXT, raw TEXT);
`);
const kvGet = k => db.prepare('SELECT v FROM kv WHERE k=?').get(k)?.v;
const kvSet = (k, v) => db.prepare('INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
const now = () => new Date().toISOString();

// Les URL LinkedIn arrivent sous plusieurs formes : on garde l'identifiant du profil.
function liKey(u) {
  if (!u) return '';
  const m = String(u).toLowerCase().match(/linkedin\.com\/in\/([^/?#,]+)/);
  return m ? decodeURIComponent(m[1]).replace(/\/$/, '') : '';
}

// ---------- Pont lemlist (lecture seule) ----------
let lastCall = 0;
async function lemlist(p) {
  if (!BRIDGE_URL) throw new Error('Pont lemlist non configure');
  const wait = lastCall + 160 - Date.now();
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastCall = Date.now();
  for (let tryN = 0; tryN < 4; tryN++) {
    const r = await fetch(BRIDGE_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-plateforme-token': BRIDGE_TOKEN },
      body: JSON.stringify({ path: p }),
      signal: AbortSignal.timeout(120000)
    });
    const txt = await r.text();
    let out; try { out = JSON.parse(txt); } catch { out = null; }
    if (!out || typeof out.status !== 'number') throw new Error('Reponse du pont illisible pour ' + p);
    if (out.status === 429) { await new Promise(r => setTimeout(r, 2500 * (tryN + 1))); continue; }
    let body = out.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* texte */ } }
    if (out.status >= 400) throw new Error('lemlist ' + out.status + ' sur ' + p.split('?')[0]);
    return body;
  }
  throw new Error('lemlist limite les appels, reessai plus tard');
}

// ---------- Synchronisation ----------
let sync = { running: false, step: '', error: '', last: kvGet('last_sync') || '' };
async function runSync(full = true) {
  if (sync.running) return;
  sync = { ...sync, running: true, step: 'Campagnes', error: '' };
  try {
    // Campagnes
    const camps = [];
    for (let page = 1; page < 50; page++) {
      const b = await lemlist(`/campaigns?version=v2&limit=100&page=${page}`);
      camps.push(...(b.campaigns || []));
      if (!b.pagination?.nextPage) break;
    }
    const up = db.prepare(`INSERT INTO campaigns(id,name,status,labels,emoji,created,archived) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,status=excluded.status,labels=excluded.labels,emoji=excluded.emoji,archived=excluded.archived`);
    for (const c of camps) up.run(c._id, c.name || '', c.status || '', JSON.stringify(c.labels || []), c.emoji || '', c.createdAt || '', c.archived ? 1 : 0);

    // Contacts (tous)
    sync.step = 'Contacts';
    const upc = db.prepare(`INSERT INTO contacts(id,email,first,last,full,job,company,linkedin,li_key,created,unsub,seen) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET email=excluded.email,first=excluded.first,last=excluded.last,full=excluded.full,job=excluded.job,
      linkedin=excluded.linkedin,li_key=excluded.li_key,unsub=excluded.unsub,seen=excluded.seen,
      company=COALESCE(NULLIF(excluded.company,''),contacts.company)`);
    // L'API lemlist ne laisse lire que 10 000 contacts par tri : on lit les plus recents puis les plus anciens.
    let total = 0, done = 0;
    for (const order of ['desc', 'asc']) {
      for (let off = 0; off + 500 <= 10000; off += 500) {
        const b = await lemlist(`/v2/contacts?limit=500&offset=${off}&sortBy=createdAt&sortOrder=${order}`);
        const rows = b.data || [];
        db.exec('BEGIN');
        for (const c of rows) upc.run(c._id, c.email || '', c.firstName || '', c.lastName || '', c.fullName || '', c.jobTitle || '', c.companyName || '',
          c.linkedinUrl || '', liKey(c.linkedinUrl), c.createdAt || '', c.unsubscribed ? 1 : 0, now());
        db.exec('COMMIT');
        total = b.total || total; done += rows.length;
        sync.step = `Contacts ${Math.min(done, total)} / ${total}`;
        if (rows.length < 500) break;
      }
      if (total <= 10000) break;
    }
    kvSet('lemlist_total', total);

    // Sequences et contacts de chaque campagne
    const list = db.prepare('SELECT id,name,archived FROM campaigns ORDER BY created DESC').all();
    const upl = db.prepare(`INSERT INTO leads(campaign_id,lead_id,contact_id,email,li_key,first,last,job,company,linkedin,state) VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(campaign_id,lead_id) DO UPDATE SET contact_id=excluded.contact_id,email=excluded.email,li_key=excluded.li_key,state=excluded.state,
      first=excluded.first,last=excluded.last,job=excluded.job,company=excluded.company,linkedin=excluded.linkedin`);
    const addFromLead = db.prepare(`INSERT OR IGNORE INTO contacts(id,email,first,last,full,job,company,linkedin,li_key,created,seen) VALUES(?,?,?,?,?,?,?,?,?,?,?)`);
    const fillCompany = db.prepare(`UPDATE contacts SET company=? WHERE id=? AND (company IS NULL OR company='')`);
    let i = 0;
    for (const c of list) {
      i++;
      if (c.archived && !full) continue;
      sync.step = `Campagne ${i} / ${list.length}`;
      try {
        const seq = await lemlist(`/campaigns/${c.id}/sequences`);
        db.prepare('UPDATE campaigns SET sequence=? WHERE id=?').run(JSON.stringify(seq), c.id);
        const leads = await lemlist(`/v2/campaigns/${c.id}/export/leads?state=all&format=json`);
        if (Array.isArray(leads)) {
          db.exec('BEGIN');
          db.prepare('DELETE FROM leads WHERE campaign_id=?').run(c.id);
          for (const l of leads) {
            upl.run(c.id, l._id || '', l.lemlistContactId || '', l.email || '', liKey(l.linkedinUrl), l.firstName || '', l.lastName || '',
              l.jobTitle || '', l.companyName || '', l.linkedinUrl || '', l.state || '');
            if (l.lemlistContactId && l.companyName) fillCompany.run(l.companyName, l.lemlistContactId);
            if (l.lemlistContactId) addFromLead.run(l.lemlistContactId, l.email || '', l.firstName || '', l.lastName || '', [l.firstName, l.lastName].filter(Boolean).join(' '),
              l.jobTitle || '', l.companyName || '', l.linkedinUrl || '', liKey(l.linkedinUrl), now(), now());
          }
          db.exec('COMMIT');
        }
        db.prepare('UPDATE campaigns SET leads_synced=? WHERE id=?').run(now(), c.id);
      } catch (e) { try { db.exec('ROLLBACK'); } catch {} console.error('campagne', c.id, e.message); }
    }

    await syncInbox();
    sync.last = now(); kvSet('last_sync', sync.last);
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    sync.error = e.message; console.error('sync', e);
  } finally { sync.running = false; sync.step = ''; }
}

async function syncInbox() {
  if (!LEMLIST_USER) return;
  sync.step = 'Boite de reception';
  const convs = [];
  for (let pg = 1; pg <= 2; pg++) {
    const b = await lemlist(`/inbox?userId=${LEMLIST_USER}&limit=100&page=${pg}`);
    convs.push(...(b.data || []));
    if (!b.pagination?.nextPage) break;
  }
  const up = db.prepare(`INSERT INTO convs(contact_id,name,channel,last_text,last_at,unread,campaign,raw) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(contact_id) DO UPDATE SET name=excluded.name,channel=excluded.channel,last_text=excluded.last_text,last_at=excluded.last_at,
    unread=excluded.unread,campaign=excluded.campaign,raw=excluded.raw`);
  db.exec('BEGIN');
  for (const c of convs) {
    const ct = c.contact || {};
    const replied = (c.lastRepliedAt || '') > (c.lastSentAt || '');
    const me = (c.users || []).find(u => u.userId === LEMLIST_USER) || {};
    const flags = JSON.stringify({ yourTurn: !!c.isYourTurn, hasDraft: !!c.hasDraft, replied, linkedin: ct.linkedinUrl || '' });
    up.run(c.contactId, ct.fullName || '', (replied ? c.lastRepliedChannel : '') || (c.channels || [])[0] || '',
      strip(replied ? c.lastRepliedMessagePreview : c.lastSentMessagePreview), c.lastActivityAt || '', me.read === false ? 1 : 0, '', flags);
    if (ct._id && !db.prepare('SELECT 1 FROM contacts WHERE id=?').get(ct._id))
      db.prepare('INSERT INTO contacts(id,email,full,linkedin,li_key,created,seen) VALUES(?,?,?,?,?,?,?)').run(ct._id, ct.email || '', ct.fullName || '', ct.linkedinUrl || '', liKey(ct.linkedinUrl), c.createdAt || '', now());
  }
  db.exec('COMMIT');
}
function strip(s) { return String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ').trim(); }

// ---------- Sessions ----------
function sign(v) { return crypto.createHmac('sha256', SECRET).update(v).digest('base64url'); }
function makeSession() { const v = `u.${Date.now() + 30 * 864e5}`; return `${v}.${sign(v)}`; }
function okSession(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)pf=([^;]+)/);
  if (!m) return false;
  const s = decodeURIComponent(m[1]); const i = s.lastIndexOf('.');
  const v = s.slice(0, i), sig = s.slice(i + 1);
  const exp = +v.split('.')[1];
  const a = Buffer.from(sig), b = Buffer.from(sign(v));
  return v.startsWith('u.') && exp > Date.now() && !!kvGet('pw') && a.length === b.length && crypto.timingSafeEqual(a, b);
}
function hashPw(pw, salt = crypto.randomBytes(16).toString('hex')) { return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); }
function checkPw(pw) {
  const h = kvGet('pw'); if (!h) return false;
  const [salt, hex] = h.split(':'); const a = Buffer.from(hex, 'hex'); const b = crypto.scryptSync(pw, salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const fails = new Map();

// ---------- HTTP ----------
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', ...extra });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
async function readBody(req, max = 20e6) {
  let n = 0; const chunks = [];
  for await (const c of req) { n += c.length; if (n > max) throw new Error('trop gros'); chunks.push(c); }
  const t = Buffer.concat(chunks).toString('utf8');
  if ((req.headers['content-type'] || '').includes('json')) return t ? JSON.parse(t) : {};
  return Object.fromEntries(new URLSearchParams(t));
}
const page = (title, inner) => `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<link href="https://fonts.googleapis.com/css2?family=Work+Sans:wght@400;600;700&display=swap" rel="stylesheet">
<style>body{margin:0;font:16px/1.5 "Work Sans",system-ui,sans-serif;background:#0F2537;color:#12181C;display:grid;place-items:center;min-height:100vh;padding:16px}
form{background:#fff;border-radius:18px;padding:28px;width:min(400px,100%)}h1{margin:0 0 6px;font-size:26px}p{color:#5b6b74;margin:0 0 18px}
input{width:100%;box-sizing:border-box;font:inherit;padding:12px;border:1px solid #cfdde0;border-radius:10px;margin-bottom:12px}
button{width:100%;font:inherit;font-weight:600;padding:12px;border:0;border-radius:10px;background:#1B7F7B;color:#fff;cursor:pointer}.e{color:#a12a2a}</style></head><body>${inner}</body></html>`;

const leadStateFr = s => ({ emailsReplied: 'A répondu', linkedinReplied: 'A répondu', interested: 'Intéressé', notInterested: 'Pas intéressé',
  linkedinInviteAccepted: 'Invitation acceptée', linkedinInviteDone: 'Invitation envoyée', linkedinSent: 'Message envoyé', emailsSent: 'Email envoyé',
  emailsOpened: 'Email ouvert', emailsClicked: 'Lien cliqué', emailsBounced: 'Email invalide', paused: 'En pause', unsubscribed: 'Désinscrit',
  meetingBooked: 'Rendez-vous pris', scanned: 'À vérifier', reviewed: 'Prêt', skipped: 'Ignoré', failed: 'Erreur', inProgress: 'En cours' }[s] || s || '');

function contactFilter(q) {
  const where = [], args = [];
  if (q.q) { where.push(`(c.full LIKE ? OR c.email LIKE ? OR c.company LIKE ? OR c.job LIKE ?)`); const v = `%${q.q}%`; args.push(v, v, v, v); }
  if (q.tag) { where.push(`c.id IN (SELECT contact_id FROM tags WHERE tag=?)`); args.push(q.tag); }
  if (q.statut) { if (q.statut === '_aucun') where.push(`(m.statut IS NULL OR m.statut='')`); else { where.push(`m.statut=?`); args.push(q.statut); } }
  if (q.campaign) { where.push(`c.id IN (SELECT contact_id FROM leads WHERE campaign_id=?)`); args.push(q.campaign); }
  if (q.label) { where.push(`c.id IN (SELECT l.contact_id FROM leads l JOIN campaigns k ON k.id=l.campaign_id WHERE k.labels LIKE ?)`); args.push(`%"${q.label}"%`); }
  if (q.sans_campagne === '1') where.push(`c.id NOT IN (SELECT contact_id FROM leads)`);
  if (q.desinscrit !== '1') where.push(`c.unsub=0`);
  return { sql: where.length ? 'WHERE ' + where.join(' AND ') : '', args };
}

function contactsRows(q, limit, offset) {
  const f = contactFilter(q);
  const rows = db.prepare(`SELECT c.id,c.full,c.first,c.last,c.email,c.job,c.company,c.linkedin,c.unsub,m.statut,
     (SELECT group_concat(tag,'|') FROM tags t WHERE t.contact_id=c.id) AS tags,
     (SELECT count(*) FROM leads l WHERE l.contact_id=c.id) AS ncamp
     FROM contacts c LEFT JOIN mine m ON m.contact_id=c.id ${f.sql} ORDER BY c.created DESC LIMIT ? OFFSET ?`).all(...f.args, limit, offset);
  return rows;
}

function csvCell(v) { v = String(v ?? ''); return /[",\n;]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v; }
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  const sep = (text.split('\n')[0].match(/;/g) || []).length > (text.split('\n')[0].match(/,/g) || []).length ? ';' : ',';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell.replace(/\r$/, '')); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter(r => r.some(x => x.trim()));
}

async function api(req, res, url) {
  const q = Object.fromEntries(url.searchParams);
  const p = url.pathname;
  const M = req.method;

  if (p === '/api/etat') {
    const n = db.prepare('SELECT count(*) n FROM contacts').get().n;
    return send(res, 200, { sync, contacts: n, lemlistTotal: +(kvGet('lemlist_total') || 0), tags: db.prepare('SELECT tag, count(*) n FROM tags GROUP BY tag ORDER BY tag').all(),
      labels: [...new Set(db.prepare('SELECT labels FROM campaigns').all().flatMap(r => JSON.parse(r.labels || '[]')))].sort(),
      statuts: db.prepare(`SELECT statut, count(*) n FROM mine WHERE statut<>'' GROUP BY statut`).all() });
  }
  if (p === '/api/sync' && M === 'POST') { runSync(false); return send(res, 200, { ok: true }); }

  if (p === '/api/contacts') {
    const limit = Math.min(+q.limit || 100, 500), offset = +q.offset || 0;
    const f = contactFilter(q);
    const total = db.prepare(`SELECT count(*) n FROM contacts c LEFT JOIN mine m ON m.contact_id=c.id ${f.sql}`).get(...f.args).n;
    return send(res, 200, { total, rows: contactsRows(q, limit, offset) });
  }
  if (p === '/api/contacts.csv') {
    const rows = contactsRows(q, 100000, 0);
    const head = ['Prénom', 'Nom', 'Email', 'LinkedIn', 'Poste', 'Entreprise', 'Statut', 'Tags', 'Nb campagnes'];
    const csv = '\ufeff' + [head, ...rows.map(r => [r.first, r.last, r.email, r.linkedin, r.job, r.company, r.statut, (r.tags || '').replace(/\|/g, ', '), r.ncamp])]
      .map(r => r.map(csvCell).join(';')).join('\n');
    return send(res, 200, csv, 'text/csv; charset=utf-8', { 'content-disposition': 'attachment; filename="contacts.csv"' });
  }
  if (p === '/api/contacts/bulk' && M === 'POST') {
    const b = await readBody(req);
    const f = contactFilter(b.filter || {});
    const ids = b.ids?.length ? b.ids : db.prepare(`SELECT c.id FROM contacts c LEFT JOIN mine m ON m.contact_id=c.id ${f.sql}`).all(...f.args).map(r => r.id);
    db.exec('BEGIN');
    const t = String(b.tag || '').trim().slice(0, 60);
    if (b.action === 'tag' && t) { const st = db.prepare('INSERT OR IGNORE INTO tags VALUES(?,?,?)'); for (const id of ids) st.run(id, t, now()); }
    if (b.action === 'untag' && t) { const st = db.prepare('DELETE FROM tags WHERE contact_id=? AND tag=?'); for (const id of ids) st.run(id, t); }
    if (b.action === 'statut') { const st = db.prepare(`INSERT INTO mine(contact_id,statut,updated) VALUES(?,?,?) ON CONFLICT(contact_id) DO UPDATE SET statut=excluded.statut,updated=excluded.updated`); for (const id of ids) st.run(id, String(b.statut || ''), now()); }
    db.exec('COMMIT');
    return send(res, 200, { ok: true, n: ids.length });
  }
  if (p === '/api/import' && M === 'POST') {
    const b = await readBody(req);
    const rows = parseCsv(String(b.csv || ''));
    if (rows.length < 2) return send(res, 400, { error: 'Fichier vide' });
    const h = rows[0].map(x => x.toLowerCase().trim());
    const col = (...n) => h.findIndex(x => n.some(k => x.includes(k)));
    const ci = { email: col('email', 'e-mail'), first: col('prénom', 'prenom', 'first'), last: col('nom', 'last'), li: col('linkedin', 'profile url', 'url'),
      job: col('poste', 'job', 'title', 'titre'), company: col('entreprise', 'company', 'société', 'societe') };
    if (ci.last === ci.first) ci.last = h.findIndex((x, i) => i !== ci.first && (x === 'nom' || x.includes('last')));
    const tag = String(b.tag || '').trim().slice(0, 60);
    let created = 0, matched = 0;
    db.exec('BEGIN');
    for (const r of rows.slice(1)) {
      const g = i => (i >= 0 ? (r[i] || '').trim() : '');
      const email = g(ci.email).toLowerCase(), li = g(ci.li), k = liKey(li);
      let c = (k && db.prepare('SELECT id FROM contacts WHERE li_key=?').get(k)) || (email && db.prepare('SELECT id FROM contacts WHERE lower(email)=?').get(email));
      let id = c?.id;
      if (!id) {
        id = 'loc_' + crypto.randomBytes(8).toString('hex');
        db.prepare(`INSERT INTO contacts(id,email,first,last,full,job,company,linkedin,li_key,created,source) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
          .run(id, email, g(ci.first), g(ci.last), [g(ci.first), g(ci.last)].filter(Boolean).join(' '), g(ci.job), g(ci.company), li, k, now(), 'import');
        created++;
      } else matched++;
      if (tag) db.prepare('INSERT OR IGNORE INTO tags VALUES(?,?,?)').run(id, tag, now());
    }
    db.exec('COMMIT');
    return send(res, 200, { ok: true, created, matched });
  }

  // Fiche contact (aussi utilisée plus tard par l'aperçu à côté d'un profil LinkedIn)
  const mc = p.match(/^\/api\/contact\/([^/]+)$/);
  if (mc || p === '/api/lookup') {
    let c;
    if (mc) c = db.prepare('SELECT * FROM contacts WHERE id=?').get(decodeURIComponent(mc[1]));
    else c = db.prepare('SELECT * FROM contacts WHERE li_key=?').get(liKey(q.linkedin)) || (q.email && db.prepare('SELECT * FROM contacts WHERE lower(email)=?').get(q.email.toLowerCase()));
    if (!c) return send(res, 404, { error: 'Contact inconnu' });
    if (M === 'POST') {
      const b = await readBody(req);
      if ('statut' in b || 'notes' in b) {
        const cur = db.prepare('SELECT * FROM mine WHERE contact_id=?').get(c.id) || {};
        db.prepare(`INSERT INTO mine(contact_id,statut,notes,updated) VALUES(?,?,?,?) ON CONFLICT(contact_id) DO UPDATE SET statut=excluded.statut,notes=excluded.notes,updated=excluded.updated`)
          .run(c.id, 'statut' in b ? String(b.statut) : cur.statut || '', 'notes' in b ? String(b.notes).slice(0, 20000) : cur.notes || '', now());
      }
      if (b.addTag) db.prepare('INSERT OR IGNORE INTO tags VALUES(?,?,?)').run(c.id, String(b.addTag).trim().slice(0, 60), now());
      if (b.removeTag) db.prepare('DELETE FROM tags WHERE contact_id=? AND tag=?').run(c.id, String(b.removeTag));
    }
    const mine = db.prepare('SELECT statut,notes FROM mine WHERE contact_id=?').get(c.id) || {};
    const tags = db.prepare('SELECT tag FROM tags WHERE contact_id=? ORDER BY tag').all(c.id).map(r => r.tag);
    const camps = db.prepare(`SELECT k.id,k.name,k.status,k.labels,l.state FROM leads l JOIN campaigns k ON k.id=l.campaign_id
      WHERE l.contact_id=? OR (l.li_key<>'' AND l.li_key=?) GROUP BY k.id ORDER BY k.created DESC`).all(c.id, c.li_key || '#')
      .map(r => ({ ...r, labels: JSON.parse(r.labels || '[]'), stateFr: leadStateFr(r.state) }));
    const conv = db.prepare('SELECT last_text,last_at,channel FROM convs WHERE contact_id=?').get(c.id);
    return send(res, 200, { ...c, ...mine, tags, campaigns: camps, conv });
  }

  if (p === '/api/campaigns') {
    const rows = db.prepare(`SELECT k.id,k.name,k.status,k.labels,k.emoji,k.created,k.archived,
      (SELECT count(*) FROM leads l WHERE l.campaign_id=k.id) n,
      (SELECT count(*) FROM leads l WHERE l.campaign_id=k.id AND l.state IN ('emailsReplied','linkedinReplied','interested','meetingBooked')) rep
      FROM campaigns k ORDER BY k.created DESC`).all().map(r => ({ ...r, labels: JSON.parse(r.labels || '[]') }));
    return send(res, 200, rows);
  }
  const mk = p.match(/^\/api\/campaign\/([^/]+)$/);
  if (mk) {
    const id = decodeURIComponent(mk[1]);
    const k = db.prepare('SELECT * FROM campaigns WHERE id=?').get(id);
    if (!k) return send(res, 404, { error: 'Campagne inconnue' });
    let steps = [];
    try {
      const s = JSON.parse(k.sequence || '{}');
      for (const seq of Object.values(s)) for (const st of seq.steps || []) steps.push({ type: st.type, name: st.customName || '', delay: st.delay || 0,
        subject: st.subject || '', message: strip(st.message || ''), alt: strip(st.altMessage || ''), index: st.index, level: seq.level || 0 });
    } catch {}
    const leads = db.prepare(`SELECT l.lead_id,l.contact_id,l.first,l.last,l.job,l.company,l.state,l.linkedin,m.statut,
      (SELECT group_concat(tag,'|') FROM tags t WHERE t.contact_id=l.contact_id) tags
      FROM leads l LEFT JOIN mine m ON m.contact_id=l.contact_id WHERE l.campaign_id=? ORDER BY l.last`).all(id)
      .map(r => ({ ...r, stateFr: leadStateFr(r.state) }));
    const counts = {};
    for (const l of leads) counts[l.stateFr || 'Autre'] = (counts[l.stateFr || 'Autre'] || 0) + 1;
    return send(res, 200, { ...k, sequence: undefined, labels: JSON.parse(k.labels || '[]'), steps, leads, counts });
  }

  if (p === '/api/inbox') {
    return send(res, 200, db.prepare('SELECT contact_id,name,channel,last_text,last_at,unread,raw FROM convs ORDER BY last_at DESC LIMIT 200').all().map(r => ({ ...r, raw: undefined, ...JSON.parse(r.raw || '{}') })));
  }
  const mi = p.match(/^\/api\/inbox\/([^/]+)$/);
  if (mi) {
    const cid = decodeURIComponent(mi[1]);
    const [thread, drafts] = await Promise.all([
      lemlist(`/inbox/${encodeURIComponent(cid)}?limit=50`).catch(e => ({ error: e.message })),
      lemlist(`/inbox/${encodeURIComponent(cid)}/drafts?draftOwner=${LEMLIST_USER}`).catch(() => [])
    ]);
    const msgs = (Array.isArray(thread) ? thread : (thread.data || [])).map(m => ({
      at: m.createdAt || m.sentAt || '', type: m.type || '', channel: /linkedin/i.test(m.type || '') ? 'LinkedIn' : /email/i.test(m.type || '') ? 'Email' : '',
      mine: /Sent$/.test(m.type || ''), campaign: m.campaignId || '',
      text: strip(m.text || m.message || '')
    })).filter(m => m.text).sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const dl = Array.isArray(drafts) ? drafts : (drafts.data || drafts.drafts || []);
    const contact = db.prepare('SELECT id,full,job,company,linkedin FROM contacts WHERE id=?').get(cid);
    return send(res, 200, { contact, msgs, drafts: dl.map(d => ({ id: d._id || d.id, channel: d.channel, text: strip(d.content || d.text || '') })), error: thread.error });
  }
  return send(res, 404, { error: 'Introuvable' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname === '/sante') {
      const k = url.searchParams.get('k') || '';
      if (!BRIDGE_TOKEN || k !== BRIDGE_TOKEN) return send(res, 200, 'ok', 'text/plain');
      const n = t => db.prepare(`SELECT count(*) n FROM ${t}`).get().n;
      return send(res, 200, { sync, contacts: n('contacts'), campaigns: n('campaigns'), leads: n('leads'), convs: n('convs'),
        sequences: db.prepare("SELECT count(*) n FROM campaigns WHERE sequence IS NOT NULL").get().n, motDePasse: !!kvGet('pw'), lemlistTotal: kvGet('lemlist_total') });
    }
    if (url.pathname === '/premiere-connexion') {
      if (kvGet('pw') || !SETUP_TOKEN) return send(res, 410, page('Lien utilisé', '<form><h1>Lien déjà utilisé</h1><p>Ton mot de passe est déjà créé.</p><a href="/connexion">Se connecter</a></form>'), 'text/html; charset=utf-8');
      const t = url.searchParams.get('t') || '';
      const ok = t.length === SETUP_TOKEN.length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(SETUP_TOKEN));
      if (!ok) return send(res, 403, page('Lien invalide', '<form><h1>Lien invalide</h1></form>'), 'text/html; charset=utf-8');
      if (req.method === 'POST') {
        const b = await readBody(req, 1e4);
        if (!b.pw || b.pw.length < 10 || b.pw !== b.pw2) return send(res, 400, page('Mot de passe', `<form method="post"><h1>Choisis ton mot de passe</h1><p class="e">10 caractères minimum, identiques dans les deux cases.</p><input type="password" name="pw" autocomplete="new-password" required><input type="password" name="pw2" autocomplete="new-password" required><button>Enregistrer</button></form>`), 'text/html; charset=utf-8');
        kvSet('pw', hashPw(b.pw)); kvSet('pw_epoch', Date.now());
        return send(res, 303, '', 'text/plain', { location: '/', 'set-cookie': `pf=${encodeURIComponent(makeSession())}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` });
      }
      return send(res, 200, page('Mot de passe', `<form method="post"><h1>Bienvenue Muriel</h1><p>Choisis le mot de passe de ta plateforme. Ce lien ne marche qu'une fois.</p><input type="password" name="pw" placeholder="Mot de passe (10 caractères min.)" autocomplete="new-password" required><input type="password" name="pw2" placeholder="Encore une fois" autocomplete="new-password" required><button>Enregistrer</button></form>`), 'text/html; charset=utf-8');
    }
    if (url.pathname === '/connexion') {
      const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress;
      let msg = '';
      if (req.method === 'POST') {
        const f = fails.get(ip) || { n: 0, t: 0 };
        if (f.n >= 5 && Date.now() - f.t < 15 * 60e3) msg = 'Trop d’essais. Réessaie dans 15 minutes.';
        else {
          const b = await readBody(req, 1e4);
          if (checkPw(String(b.pw || ''))) { fails.delete(ip); return send(res, 303, '', 'text/plain', { location: '/', 'set-cookie': `pf=${encodeURIComponent(makeSession())}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000` }); }
          fails.set(ip, { n: f.n + 1, t: Date.now() }); msg = 'Mot de passe incorrect.';
        }
      }
      return send(res, msg ? 401 : 200, page('Connexion', `<form method="post"><h1>Ma plateforme</h1><p>Contacts, campagnes et réponses.</p>${msg ? `<p class="e">${msg}</p>` : ''}<input type="password" name="pw" placeholder="Mot de passe" autocomplete="current-password" required autofocus><button>Se connecter</button></form>`), 'text/html; charset=utf-8');
    }
    if (url.pathname === '/deconnexion') return send(res, 303, '', 'text/plain', { location: '/connexion', 'set-cookie': 'pf=; Path=/; Max-Age=0' });
    if (!okSession(req)) {
      if (url.pathname.startsWith('/api/')) return send(res, 401, { error: 'Connexion requise' });
      return send(res, 303, '', 'text/plain', { location: '/connexion' });
    }
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    const f = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const fp = path.join(PUB, path.normalize(f));
    if (!fp.startsWith(PUB) || !fs.existsSync(fp)) return send(res, 404, 'Introuvable', 'text/plain');
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
    return send(res, 200, fs.readFileSync(fp), types[path.extname(fp)] || 'application/octet-stream');
  } catch (e) {
    console.error(e);
    try { db.exec('ROLLBACK'); } catch {}
    return send(res, 500, { error: e.message });
  }
});
server.listen(PORT, () => console.log('Plateforme sur le port', PORT));

// Premiere synchro au demarrage si la base est vide, puis toutes les SYNC_HOURS heures.
if (BRIDGE_URL) {
  const n = db.prepare('SELECT count(*) n FROM contacts').get().n;
  setTimeout(() => runSync(true), n ? 60e3 : 3e3);
  setInterval(() => runSync(false), SYNC_HOURS * 3600e3);
  setInterval(() => { if (!sync.running) syncInbox().catch(e => console.error('inbox', e.message)); }, 15 * 60e3);
}
