// Cod specific pentru quiz: schemă, validări, parola de administrator și conturi de utilizatori.
// Folosește fișierele comune util.js / auth.js / db.js din același proiect (le are deja site-ul Drive).
import { HttpError, ID_RE } from './util.js';

// ---------- schemă ----------
export const QUIZ_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS qz_questions (
  id          TEXT PRIMARY KEY,
  subject     TEXT NOT NULL DEFAULT '',
  year        INTEGER NOT NULL DEFAULT 1,
  semester    INTEGER NOT NULL DEFAULT 1,
  text        TEXT NOT NULL,
  explanation TEXT NOT NULL DEFAULT '',
  options     TEXT NOT NULL,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS qz_questions_subject_idx ON qz_questions (subject)`,
  `CREATE TABLE IF NOT EXISTS qz_proposals (
  id          TEXT PRIMARY KEY,
  type        TEXT NOT NULL DEFAULT 'NEW',
  target_id   TEXT,
  subject     TEXT NOT NULL DEFAULT '',
  year        INTEGER NOT NULL DEFAULT 1,
  semester    INTEGER NOT NULL DEFAULT 1,
  text        TEXT NOT NULL,
  explanation TEXT NOT NULL DEFAULT '',
  options     TEXT NOT NULL,
  notes       TEXT NOT NULL DEFAULT '',
  likes       INTEGER NOT NULL DEFAULT 0,
  dislikes    INTEGER NOT NULL DEFAULT 0,
  created_at  BIGINT NOT NULL
)`,
  `CREATE TABLE IF NOT EXISTS qz_settings (
  key    TEXT PRIMARY KEY,
  value  TEXT NOT NULL
)`,
  // voturi pe întrebări (instalările existente primesc coloanele la prima cerere)
  `ALTER TABLE qz_questions ADD COLUMN IF NOT EXISTS likes INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE qz_questions ADD COLUMN IF NOT EXISTS dislikes INTEGER NOT NULL DEFAULT 0`,
  // conturi simple de studenți (nume utilizator + serie + PIN 4 cifre + progres sincronizat + backup reset 24h)
  `CREATE TABLE IF NOT EXISTS qz_users (
  id                      TEXT PRIMARY KEY,
  username                TEXT NOT NULL,
  username_lower          TEXT NOT NULL UNIQUE,
  series                  TEXT NOT NULL DEFAULT '',
  pin_hash                TEXT NOT NULL,
  data                    TEXT NOT NULL DEFAULT '{}',
  reset_backup            TEXT,
  reset_backup_expires_at BIGINT,
  created_at              BIGINT NOT NULL,
  last_active_at          BIGINT NOT NULL
)`,
  `CREATE INDEX IF NOT EXISTS qz_users_last_active_idx ON qz_users (last_active_at DESC)`,
  // backup-uri automate per zi activă / pre-modificare (max 7 per cont, restaurabile din Admin)
  `CREATE TABLE IF NOT EXISTS qz_user_backups (
  user_id     TEXT NOT NULL REFERENCES qz_users(id) ON DELETE CASCADE,
  slot_key    TEXT NOT NULL,
  day_key     TEXT NOT NULL,
  reason      TEXT NOT NULL DEFAULT 'daily',
  data        TEXT NOT NULL,
  answers     INTEGER NOT NULL DEFAULT 0,
  correct     INTEGER NOT NULL DEFAULT 0,
  accuracy    INTEGER,
  updated_at  BIGINT NOT NULL,
  PRIMARY KEY (user_id, slot_key)
)`,
  `CREATE INDEX IF NOT EXISTS qz_user_backups_user_idx ON qz_user_backups (user_id, updated_at DESC)`,
];

let schemaReady = false;
export async function ensureQuizSchema(db) {
  if (schemaReady) return;
  const [row] = await db(
    `SELECT (to_regclass('qz_questions') IS NOT NULL
         AND to_regclass('qz_proposals') IS NOT NULL
         AND to_regclass('qz_settings') IS NOT NULL
         AND to_regclass('qz_users') IS NOT NULL
         AND to_regclass('qz_user_backups') IS NOT NULL
         AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'qz_questions' AND column_name = 'dislikes')) AS ok`
  );
  if (!row?.ok) for (const statement of QUIZ_SCHEMA) await db(statement);
  schemaReady = true;
}

// ---------- criptografie simplă ----------
const enc = new TextEncoder();

export async function hmacHex(secret, data) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
  return [...sig].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function safeEqual(a, b) {
  a = String(a); b = String(b);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function randomHex(bytes = 16) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
}

// Parola / PIN-ul se păstrează în baza de date ca „sare:semnătură”, semnată cu SESSION_SECRET
// (fără secretul din Cloudflare, o copie a bazei de date nu permite ghicirea parolei/PIN-ului).
export async function makePasswordRecord(secret, password) {
  const salt = randomHex(16);
  return `${salt}:${await hmacHex(secret, `qzpw:${salt}:${password}`)}`;
}

export async function checkPasswordRecord(secret, record, password) {
  const [salt, hash] = String(record).split(':');
  if (!salt || !hash) return false;
  return safeEqual(await hmacHex(secret, `qzpw:${salt}:${password}`), hash);
}

/**
 * Returnează topul celor mai greșite întrebări filtrate pe materie,
 * agregând separat încercările, voturile (like/dislike) și marcajele (Nu știu / Capcană).
 *
 * ADAPTEAZĂ numele tabelelor/coloanelor din SQL la schema ta existentă din Neon:
 * - quiz_answers: question_id, user_id, is_correct
 * - question_votes: question_id, vote (1 = like, -1 = dislike)
 * - question_flags: question_id, flag_type ('nu_stiu' | 'capcana')
 * - questions: id, subject, chapter, question_text, options, correct_option, explanation
 *   (Dacă întrebările nu sunt în Neon, ci într-un JSON/array pe frontend, elimină JOIN-ul pe `questions`
 *    și hidratează textul întrebării în `app.js` după `question_id`.)
 */
export async function getCommunityTraps(sql, options = {}) {
  const subject = options.subject && options.subject !== 'all' ? String(options.subject).trim() : null;
  const minAttempts = Math.max(1, Math.min(500, parseInt(options.minAttempts, 10) || 3));
  const limit = Math.max(1, Math.min(50, parseInt(options.limit, 10) || 15));
  const filterMode = options.filterMode || 'all'; // 'all' | 'clean' | 'ambiguous'
  const excludeDisliked = Boolean(options.excludeDisliked);

  const rows = await sql`
    WITH attempts_agg AS (
      SELECT
        question_id,
        COUNT(*)::int AS total_attempts,
        COUNT(DISTINCT user_id)::int AS unique_students,
        SUM(CASE WHEN is_correct = false THEN 1 ELSE 0 END)::int AS wrong_attempts
      FROM quiz_answers
      GROUP BY question_id
    ),
    votes_agg AS (
      SELECT
        question_id,
        SUM(CASE WHEN vote = 1 THEN 1 ELSE 0 END)::int AS likes,
        SUM(CASE WHEN vote = -1 THEN 1 ELSE 0 END)::int AS dislikes
      FROM question_votes
      GROUP BY question_id
    ),
    flags_agg AS (
      SELECT
        question_id,
        SUM(CASE WHEN flag_type = 'nu_stiu' THEN 1 ELSE 0 END)::int AS dont_know_count,
        SUM(CASE WHEN flag_type = 'capcana' THEN 1 ELSE 0 END)::int AS trap_flag_count
      FROM question_flags
      GROUP BY question_id
    )
    SELECT
      q.id AS question_id,
      q.subject,
      q.chapter,
      q.question_text,
      q.options,
      q.correct_option,
      q.explanation,
      a.total_attempts,
      a.unique_students,
      a.wrong_attempts,
      ROUND((a.wrong_attempts::numeric / NULLIF(a.total_attempts, 0)) * 100, 1)::float AS error_rate,
      COALESCE(v.likes, 0)::int AS likes,
      COALESCE(v.dislikes, 0)::int AS dislikes,
      COALESCE(f.dont_know_count, 0)::int AS dont_know_count,
      COALESCE(f.trap_flag_count, 0)::int AS trap_flag_count
    FROM attempts_agg a
    JOIN questions q ON q.id = a.question_id
    LEFT JOIN votes_agg v ON v.question_id = a.question_id
    LEFT JOIN flags_agg f ON f.question_id = a.question_id
    WHERE a.total_attempts >= ${minAttempts}
      AND a.wrong_attempts > 0
      AND (${subject}::text IS NULL OR q.subject = ${subject})
      AND (${excludeDisliked}::boolean = false OR COALESCE(v.dislikes, 0) < 2)
    ORDER BY
      error_rate DESC,
      (COALESCE(f.dont_know_count, 0) + COALESCE(f.trap_flag_count, 0)) DESC,
      a.total_attempts DESC
    LIMIT ${limit * 2}
  `;

  // Clasificare: separă „zgomotul” (grile ambigue cu dislike-uri) de „capcanele reale”
  const classified = rows.map((row) => {
    const dislikes = Number(row.dislikes || 0);
    const errorRate = Number(row.error_rate || 0);
    const signals = Number(row.dont_know_count || 0) + Number(row.trap_flag_count || 0);
    const dislikeRatio = row.unique_students > 0 ? dislikes / row.unique_students : 0;

    let trapStatus = 'watch'; // 'real_trap' | 'ambiguous' | 'watch'
    if (dislikes >= 2 || (dislikes >= 1 && dislikeRatio >= 0.25)) {
      trapStatus = 'ambiguous';
    } else if (errorRate >= 50 || signals >= 2) {
      trapStatus = 'real_trap';
    }

    return {
      ...row,
      trap_status: trapStatus,
    };
  });

  const filtered = classified.filter((item) => {
    if (filterMode === 'clean') return item.trap_status !== 'ambiguous';
    if (filterMode === 'ambiguous') return item.trap_status === 'ambiguous';
    return true;
  });

  return filtered.slice(0, limit);
}

/**
 * Returnează lista de materii disponibile pentru dropdown-ul din Admin.
 */
export async function getAvailableSubjects(sql) {
  const rows = await sql`
    SELECT DISTINCT subject
    FROM questions
    WHERE subject IS NOT NULL AND subject <> ''
    ORDER BY subject ASC
  `;
  return rows.map((r) => r.subject);
}

// ---------- cookie ----------
export const COOKIE = 'quiz_session';
export const SESSION_SECONDS = 7 * 24 * 3600;
export const sessionCookie = token => `${COOKIE}=${token}; Path=/api/quiz; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_SECONDS}`;
export const clearCookie = () => `${COOKIE}=; Path=/api/quiz; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

export const USER_COOKIE = 'quiz_user_session';
export const USER_SESSION_SECONDS = 30 * 24 * 3600;
export const USER_SHORT_SESSION_SECONDS = 12 * 3600;
export const BACKUP_TTL_MS = 24 * 60 * 60 * 1000;
export const userSessionCookie = (token, maxAge = USER_SESSION_SECONDS) => `${USER_COOKIE}=${token}; Path=/api/quiz; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
export const clearUserCookie = () => `${USER_COOKIE}=; Path=/api/quiz; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

export function readCookie(request, name) {
  for (const part of (request.headers.get('Cookie') || '').split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return rest.join('=');
  }
  return '';
}

// ---------- validări ----------
const clean = (value, max) =>
  String(value ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trim().slice(0, max);
const clampInt = (value, min, max, fallback) => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

export function normalizeSubject(value) {
  return String(value ?? '').trim().toUpperCase().replace(/\s+/g, '_').replace(/[^\p{L}\p{N}._-]/gu, '').slice(0, 30);
}

export function normalizeQuestion(raw) {
  if (!raw || typeof raw !== 'object') throw new HttpError(400, 'Întrebare invalidă.');
  const text = clean(raw.text, 2000);
  if (!text) throw new HttpError(400, 'Textul întrebării este obligatoriu.');
  const options = (Array.isArray(raw.options) ? raw.options : [])
    .map(o => ({ text: clean(o?.text, 1000), correct: o?.correct === true || o?.correct === 'true' }))
    .filter(o => o.text);
  if (options.length < 2) throw new HttpError(400, 'Introduceți cel puțin 2 variante de răspuns.');
  if (options.length > 6) throw new HttpError(400, 'Maximum 6 variante de răspuns.');
  return {
    subject: normalizeSubject(raw.subject) || 'GENERAL',
    year: clampInt(raw.year, 1, 6, 1),
    semester: clampInt(raw.semester, 1, 2, 1),
    text,
    explanation: clean(raw.explanation, 4000),
    options,
  };
}

export const cleanNotes = value => clean(value, 500);

export function normalizeCategories(input) {
  const items = Array.isArray(input)
    ? input
    : (input && typeof input === 'object' ? Object.entries(input).map(([code, v]) => ({ code, ...(v || {}) })) : []);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const code = normalizeSubject(item?.code);
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push({
      code,
      label: clean(item.label ?? item.name, 120) || code,
      year: clampInt(item.year, 1, 6, 1),
      semester: ['1', '2', 'ALL'].includes(String(item.semester)) ? String(item.semester) : 'ALL',
    });
    if (out.length >= 200) break;
  }
  return out;
}

export function normalizeUsername(value) {
  const name = clean(value, 40).replace(/\s+/g, ' ');
  if (name.length < 2) throw new HttpError(400, 'Numele de utilizator trebuie să aibă cel puțin 2 caractere.');
  return name;
}

export const VALID_SERIES = [
  'Seria 101', 'Seria 102', 'Seria 103', 'Seria 104',
  'Seria 105', 'Seria 106', 'Seria 107', 'Seria 108',
  'Seria 109', 'Seria 110', 'Seria 111', 'Seria 112',
  'Fără serie',
];

export function normalizeSeries(value) {
  const raw = clean(value, 40).replace(/\s+/g, ' ');
  if (!raw || /^(fara|fără)\s*serie$/i.test(raw)) return 'Fără serie';
  const m = raw.match(/^(?:seria\s*)?(10[1-9]|11[0-2])$/i);
  if (m) return `Seria ${m[1]}`;
  throw new HttpError(400, 'Selectează o serie validă (Seria 101–112 sau Fără serie).');
}

export function requirePin(value) {
  const pin = String(value ?? '').trim();
  if (!/^\d{4}$/.test(pin)) throw new HttpError(400, 'PIN-ul trebuie să conțină exact 4 cifre (0-9).');
  return pin;
}

export function emptyUserData() {
  return {
    v: 2,
    stats: { v: 1, sessions: [], questions: {}, subjects: {} },
    progress: { v: 1, counts: {}, passes: {}, inflight: [] },
    bookmarks: [],
    dontKnow: [],
  };
}

export function normalizeUserData(raw) {
  const out = emptyUserData();
  if (!raw || typeof raw !== 'object') return out;

  const st = raw.stats && typeof raw.stats === 'object' ? raw.stats : {};
  if (Array.isArray(st.sessions)) {
    out.stats.sessions = st.sessions.slice(-200).map(x => ({
      t: Math.max(0, Math.floor(Number(x?.t)) || 0),
      total: clampInt(x?.total, 0, 5000, 0),
      correct: clampInt(x?.correct, 0, 5000, 0),
      label: clean(x?.label, 120),
      mode: x?.mode === 'exam' ? 'exam' : 'practice',
      durationSec: x?.durationSec ? clampInt(x.durationSec, 0, 86400, 0) : undefined,
    })).filter(x => x.t > 0 && x.total > 0);
  }
  if (st.questions && typeof st.questions === 'object') {
    let n = 0;
    for (const [qId, e] of Object.entries(st.questions)) {
      if (n >= 8000 || typeof qId !== 'string' || !qId || qId.length > 80 || !e || typeof e !== 'object') continue;
      const item = {
        s: clampInt(e.s, 0, 100000, 0),
        w: clampInt(e.w, 0, 100000, 0),
        t: Math.max(0, Math.floor(Number(e.t)) || 0),
        box: clampInt(e.box, 0, 5, 0),
        due: Math.max(0, Math.floor(Number(e.due)) || 0),
        streak: clampInt(e.streak, 0, 10000, 0),
        lastWrong: !!e.lastWrong,
      };
      if (item.s > 0) { out.stats.questions[qId] = item; n++; }
    }
  }
  if (st.subjects && typeof st.subjects === 'object') {
    let n = 0;
    for (const [code, sub] of Object.entries(st.subjects)) {
      const k = normalizeSubject(code);
      if (n >= 300 || !k || !sub || typeof sub !== 'object') continue;
      const sCount = clampInt(sub.s, 0, 1000000, 0);
      const cCount = Math.min(sCount, clampInt(sub.c, 0, 1000000, 0));
      if (sCount > 0) { out.stats.subjects[k] = { s: sCount, c: cCount }; n++; }
    }
  }

  const pr = raw.progress && typeof raw.progress === 'object' ? raw.progress : {};
  if (pr.counts && typeof pr.counts === 'object') {
    let n = 0;
    for (const [qId, c] of Object.entries(pr.counts)) {
      if (n >= 8000 || typeof qId !== 'string' || !qId || qId.length > 80) continue;
      const val = clampInt(c, 0, 100000, 0);
      if (val > 0) { out.progress.counts[qId] = val; n++; }
    }
  }
  if (pr.passes && typeof pr.passes === 'object') {
    let n = 0;
    for (const [code, p] of Object.entries(pr.passes)) {
      const k = normalizeSubject(code);
      if (n >= 300 || !k) continue;
      const val = clampInt(p, 0, 10000, 0);
      if (val > 0) { out.progress.passes[k] = val; n++; }
    }
  }
  if (Array.isArray(pr.inflight)) {
    const seen = new Set();
    for (const id of pr.inflight.slice(-3000)) {
      if (typeof id === 'string' && id && id.length <= 80 && !seen.has(id)) {
        seen.add(id);
        out.progress.inflight.push(id);
      }
    }
  }

  if (Array.isArray(raw.bookmarks)) {
    const seen = new Set();
    for (const id of raw.bookmarks.slice(0, 5000)) {
      if (typeof id === 'string' && id && id.length <= 80 && !seen.has(id)) {
        seen.add(id);
        out.bookmarks.push(id);
      }
    }
  }

  if (Array.isArray(raw.dontKnow)) {
    const seen = new Set();
    for (const id of raw.dontKnow.slice(0, 5000)) {
      if (typeof id === 'string' && id && id.length <= 80 && !seen.has(id)) {
        seen.add(id);
        out.dontKnow.push(id);
      }
    }
  }

  return out;
}

export const newId = prefix => `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
export const validId = id => typeof id === 'string' && ID_RE.test(id);

// ---------- rânduri -> obiecte ----------
const parseOptions = text => { try { const v = JSON.parse(text); return Array.isArray(v) ? v : []; } catch { return []; } };

export const toQuestion = r => ({
  id: r.id, subject: r.subject, year: Number(r.year), semester: Number(r.semester),
  text: r.text, explanation: r.explanation, options: parseOptions(r.options),
  likes: Number(r.likes) || 0, dislikes: Number(r.dislikes) || 0,
});

export const toProposal = r => ({
  id: r.id, type: r.type, targetQuestionId: r.target_id || null,
  subject: r.subject, year: Number(r.year), semester: Number(r.semester),
  text: r.text, explanation: r.explanation, options: parseOptions(r.options),
  proposalNotes: r.notes, likes: Number(r.likes), dislikes: Number(r.dislikes), createdAt: Number(r.created_at),
});
