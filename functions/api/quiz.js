// POST /api/quiz  —  toate acțiunile quiz-ului (JSON).
// Baza de date: Neon (tabelele qz_*). Parola de administrator: secretul QUIZ_ADMIN_PASSWORD (inițial),
// apoi poate fi schimbată din site (se păstrează în baza de date, nu în cod).
import { getDb } from '../_lib/db.js';
import { getSecret, signToken, verifyToken, passwordsMatch } from '../_lib/auth.js';
import { HttpError, json, handle, checkOrigin, requireId, sleep } from '../_lib/util.js';
import {
  ensureQuizSchema, hmacHex, makePasswordRecord, checkPasswordRecord,
  sessionCookie, clearCookie, readCookie, COOKIE, SESSION_SECONDS,
  USER_COOKIE, USER_SESSION_SECONDS, USER_SHORT_SESSION_SECONDS, BACKUP_TTL_MS, userSessionCookie, clearUserCookie,
  normalizeQuestion, normalizeCategories, normalizeSubject, cleanNotes,
  normalizeUsername, normalizeSeries, requirePin, emptyUserData, normalizeUserData,
  newId, validId, toQuestion, toProposal,
} from '../_lib/quiz.js';
import { getCommunityTraps, getAvailableSubjects } from './lib-quiz.js';

const safeParse = text => { try { return JSON.parse(text); } catch { return null; } };

// ---------- autentificare administrator ----------

// „Amprenta” parolei curente: se schimbă când se schimbă parola, deci sesiunile vechi încetează să mai fie valide.
async function adminFingerprint({ db, env, secret }) {
  const [row] = await db(`SELECT value FROM qz_settings WHERE key = 'admin_hash'`);
  if (row) return (await hmacHex(secret, `pv:${row.value}`)).slice(0, 16);
  if (env.QUIZ_ADMIN_PASSWORD) return (await hmacHex(secret, `pv-env:${env.QUIZ_ADMIN_PASSWORD}`)).slice(0, 16);
  return null;
}

async function sessionIsAdmin(ctx, knownFingerprint) {
  const payload = await verifyToken(readCookie(ctx.request, COOKIE), ctx.secret, 'quiz');
  if (!payload) return false;
  const current = knownFingerprint === undefined ? await adminFingerprint(ctx) : knownFingerprint;
  return !!current && payload.pv === current;
}

async function requireAdmin(ctx) {
  if (!(await sessionIsAdmin(ctx))) throw new HttpError(401, 'Autentificare administrator necesară.');
}

async function passwordOk(ctx, password) {
  const [row] = await ctx.db(`SELECT value FROM qz_settings WHERE key = 'admin_hash'`);
  if (row) return checkPasswordRecord(ctx.secret, row.value, password);
  return passwordsMatch(password, ctx.env.QUIZ_ADMIN_PASSWORD, ctx.secret);
}

async function newSessionCookie(ctx) {
  const pv = await adminFingerprint(ctx);
  const token = await signToken({ t: 'quiz', pv, exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS }, ctx.secret);
  return sessionCookie(token);
}

async function actionSession(ctx) {
  return { isAdmin: await sessionIsAdmin(ctx) };
}

async function actionSignIn(ctx) {
  const [stored] = await ctx.db(`SELECT 1 AS x FROM qz_settings WHERE key = 'admin_hash'`);
  if (!stored && !ctx.env.QUIZ_ADMIN_PASSWORD) {
    throw new HttpError(500, 'Parola de administrator nu este configurată. Adaugă secretul QUIZ_ADMIN_PASSWORD în Cloudflare.');
  }
  if (!(await passwordOk(ctx, String(ctx.body.password ?? '')))) {
    await sleep(600); // încetinește ghicirea parolei
    throw new HttpError(401, 'Parolă incorectă.');
  }
  return json({ isAdmin: true }, 200, { 'Set-Cookie': await newSessionCookie(ctx) });
}

async function actionSignOut() {
  return json({ isAdmin: false }, 200, { 'Set-Cookie': clearCookie() });
}

async function setSetting(db, key, value) {
  await db(
    `INSERT INTO qz_settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, value]
  );
}

async function actionChangePassword(ctx) {
  await requireAdmin(ctx);
  const current = String(ctx.body.current ?? '');
  const next = String(ctx.body.next ?? '');
  if (!(await passwordOk(ctx, current))) {
    await sleep(600);
    throw new HttpError(403, 'Parola actuală este incorectă.'); // 403, nu 401: sesiunea rămâne validă
  }
  if (next.length < 8) throw new HttpError(400, 'Parola nouă trebuie să aibă cel puțin 8 caractere.');
  if (next.length > 200) throw new HttpError(400, 'Parola nouă este prea lungă.');
  await setSetting(ctx.db, 'admin_hash', await makePasswordRecord(ctx.secret, next));
  // sesiunea curentă rămâne valabilă; celelalte (cu parola veche) sunt deconectate
  return json({ success: true, isAdmin: true }, 200, { 'Set-Cookie': await newSessionCookie(ctx) });
}

// ---------- autentificare utilizatori (nume + serie + PIN 4 cifre) ----------

async function purgeExpiredBackups(db) {
  await db(
    `UPDATE qz_users SET reset_backup = NULL, reset_backup_expires_at = NULL
     WHERE reset_backup_expires_at IS NOT NULL AND reset_backup_expires_at <= $1`,
    [Date.now()]
  );
}

async function userFingerprint(secret, pinHash) {
  return (await hmacHex(secret, `upv:${pinHash}`)).slice(0, 16);
}

async function newUserSessionCookie(ctx, userId, pinHash, remember = true) {
  const pv = await userFingerprint(ctx.secret, pinHash);
  const ttl = remember ? USER_SESSION_SECONDS : USER_SHORT_SESSION_SECONDS;
  const token = await signToken({ t: 'quiz_user', uid: userId, pv, rm: !!remember, exp: Math.floor(Date.now() / 1000) + ttl }, ctx.secret);
  return userSessionCookie(token, ttl);
}

async function getCurrentUserRow(ctx) {
  const payload = await verifyToken(readCookie(ctx.request, USER_COOKIE), ctx.secret, 'quiz_user');
  if (!payload || !validId(payload.uid)) return null;
  const [row] = await ctx.db(
    `SELECT id, username, series, pin_hash, data, reset_backup, reset_backup_expires_at, created_at, last_active_at
     FROM qz_users WHERE id = $1`,
    [payload.uid]
  );
  if (!row) return null;
  const current = await userFingerprint(ctx.secret, row.pin_hash);
  if (payload.pv !== current) return null;
  row._remember = payload.rm !== false;
  return row;
}

async function requireUser(ctx) {
  const row = await getCurrentUserRow(ctx);
  if (!row) throw new HttpError(401, 'Sesiunea ta a expirat sau nu ești conectat. Conectează-te din nou.');
  return row;
}

function formatClientUser(row, now = Date.now()) {
  const expires = Number(row.reset_backup_expires_at) || 0;
  const hasBackup = !!(row.reset_backup && expires > now);
  return {
    id: row.id,
    username: row.username,
    series: row.series,
    createdAt: Number(row.created_at) || now,
    lastActiveAt: Number(row.last_active_at) || now,
    backupExpiresAt: hasBackup ? expires : null,
    data: normalizeUserData(safeParse(row.data)),
  };
}

async function actionUserRegister(ctx) {
  const username = normalizeUsername(ctx.body.username);
  const series = normalizeSeries(ctx.body.series);
  const pin = requirePin(ctx.body.pin);
  const usernameLower = username.toLowerCase();

  const [existing] = await ctx.db(`SELECT 1 AS x FROM qz_users WHERE username_lower = $1`, [usernameLower]);
  if (existing) throw new HttpError(409, 'Acest nume de utilizator există deja. Alege altul sau conectează-te.');

  const initialData = normalizeUserData(ctx.body.initialData);
  const serialized = JSON.stringify(initialData);
  if (serialized.length > 900000) throw new HttpError(400, 'Datele de progres sunt prea mari.');

  const id = newId('u');
  const now = Date.now();
  const pinHash = await makePasswordRecord(ctx.secret, pin);

  const [row] = await ctx.db(
    `INSERT INTO qz_users (id, username, username_lower, series, pin_hash, data, created_at, last_active_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
     RETURNING id, username, series, pin_hash, data, reset_backup, reset_backup_expires_at, created_at, last_active_at`,
    [id, username, usernameLower, series, pinHash, serialized, now]
  );
  const remember = ctx.body.remember !== false;
  return json({ user: formatClientUser(row, now) }, 200, { 'Set-Cookie': await newUserSessionCookie(ctx, id, pinHash, remember) });
}

async function actionUserLogin(ctx) {
  const username = normalizeUsername(ctx.body.username);
  const pin = requirePin(ctx.body.pin);
  const [row] = await ctx.db(
    `SELECT id, username, series, pin_hash, data, reset_backup, reset_backup_expires_at, created_at, last_active_at
     FROM qz_users WHERE username_lower = $1`,
    [username.toLowerCase()]
  );
  if (!row || !(await checkPasswordRecord(ctx.secret, row.pin_hash, pin))) {
    await sleep(600);
    throw new HttpError(401, 'Nume de utilizator sau PIN incorect.');
  }
  await purgeExpiredBackups(ctx.db);
  const now = Date.now();
  await ctx.db(`UPDATE qz_users SET last_active_at = $2 WHERE id = $1`, [row.id, now]);
  row.last_active_at = now;
  if (Number(row.reset_backup_expires_at) <= now) {
    row.reset_backup = null;
    row.reset_backup_expires_at = null;
  }
  const remember = ctx.body.remember === true;
  return json({ user: formatClientUser(row, now) }, 200, { 'Set-Cookie': await newUserSessionCookie(ctx, row.id, row.pin_hash, remember) });
}

async function actionUserLogout() {
  return json({ success: true }, 200, { 'Set-Cookie': clearUserCookie() });
}

function bucharestDayKey(now = Date.now()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bucharest' }).format(new Date(now));
  } catch {
    return new Date(now).toISOString().slice(0, 10);
  }
}

function summarizeUserDataStats(rawData) {
  const parsed = normalizeUserData(rawData);
  const subjectsObj = parsed.stats.subjects || {};
  let answers = 0;
  let correct = 0;
  for (const st of Object.values(subjectsObj)) {
    const sCount = Number(st?.s) || 0;
    const cCount = Number(st?.c) || 0;
    if (sCount <= 0) continue;
    answers += sCount;
    correct += cCount;
  }
  return {
    parsed,
    answers,
    correct,
    accuracy: answers ? Math.round((correct / answers) * 100) : null,
  };
}

async function saveUserBackupSnapshot(db, userId, rawData, reason = 'daily', now = Date.now()) {
  const { parsed, answers, correct, accuracy } = summarizeUserDataStats(rawData);
  const hasAny = answers > 0 || (parsed.bookmarks?.length || 0) > 0 || (parsed.dontKnow?.length || 0) > 0;
  if (!hasAny) return;

  const dayKey = bucharestDayKey(now);
  const slotKey = reason === 'daily' ? dayKey : `${dayKey}#${reason}#${now}`;
  const serialized = JSON.stringify(parsed);

  await db(
    `INSERT INTO qz_user_backups (user_id, slot_key, day_key, reason, data, answers, correct, accuracy, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (user_id, slot_key) DO UPDATE SET
       data = EXCLUDED.data,
       answers = EXCLUDED.answers,
       correct = EXCLUDED.correct,
       accuracy = EXCLUDED.accuracy,
       updated_at = EXCLUDED.updated_at`,
    [userId, slotKey, dayKey, reason, serialized, answers, correct, accuracy, now]
  );

  await db(
    `DELETE FROM qz_user_backups
     WHERE user_id = $1
       AND slot_key NOT IN (
         SELECT slot_key FROM qz_user_backups
         WHERE user_id = $1
         ORDER BY updated_at DESC
         LIMIT 7
       )`,
    [userId]
  );
}

async function actionUserUpdateProfile(ctx) {
  const row = await requireUser(ctx);
  const series = (ctx.body.series !== undefined && ctx.body.series !== row.series) ? normalizeSeries(ctx.body.series) : row.series;
  let pinHash = row.pin_hash;
  let pinChanged = false;

  if (ctx.body.newPin !== undefined && String(ctx.body.newPin).trim() !== '') {
    const currentPin = requirePin(ctx.body.currentPin);
    const newPin = requirePin(ctx.body.newPin);
    if (!(await checkPasswordRecord(ctx.secret, row.pin_hash, currentPin))) {
      await sleep(600);
      throw new HttpError(403, 'PIN-ul actual este incorect.');
    }
    pinHash = await makePasswordRecord(ctx.secret, newPin);
    pinChanged = true;
  }

  const now = Date.now();
  await saveUserBackupSnapshot(ctx.db, row.id, safeParse(row.data), pinChanged ? 'pre_pin' : 'daily', now);

  const [updated] = await ctx.db(
    `UPDATE qz_users SET series = $2, pin_hash = $3, last_active_at = $4 WHERE id = $1
     RETURNING id, username, series, pin_hash, data, reset_backup, reset_backup_expires_at, created_at, last_active_at`,
    [row.id, series, pinHash, now]
  );
  if (pinChanged) {
    return json({ success: true, user: formatClientUser(updated, now) }, 200, {
      'Set-Cookie': await newUserSessionCookie(ctx, updated.id, updated.pin_hash, row._remember),
    });
  }
  return { success: true, user: formatClientUser(updated, now) };
}

async function actionSaveUserState(ctx) {
  const row = await requireUser(ctx);
  const cleanData = normalizeUserData(ctx.body.data);
  const serialized = JSON.stringify(cleanData);
  if (serialized.length > 900000) throw new HttpError(400, 'Datele de progres depășesc limita permisă.');
  const now = Date.now();
  await ctx.db(`UPDATE qz_users SET data = $2, last_active_at = $3 WHERE id = $1`, [row.id, serialized, now]);
  await saveUserBackupSnapshot(ctx.db, row.id, cleanData, 'daily', now);
  return json({ success: true }, 200, {
    'Set-Cookie': await newUserSessionCookie(ctx, row.id, row.pin_hash, row._remember),
  });
}

async function actionUserResetStats(ctx) {
  const row = await requireUser(ctx);
  await purgeExpiredBackups(ctx.db);
  const keepBackup = ctx.body.keepBackup !== false;
  const currentData = normalizeUserData(safeParse(row.data));
  const nextData = emptyUserData();
  nextData.bookmarks = currentData.bookmarks; // marcajele personale rămân intacte
  nextData.dontKnow = currentData.dontKnow || []; // lista „Nu știu” rămâne intactă
  const now = Date.now();

  await saveUserBackupSnapshot(ctx.db, row.id, currentData, 'pre_reset', now);

  const backupJson = keepBackup ? JSON.stringify(currentData) : null;
  const backupExpiresAt = keepBackup ? now + BACKUP_TTL_MS : null;

  const [updated] = await ctx.db(
    `UPDATE qz_users
     SET data = $2, reset_backup = $3, reset_backup_expires_at = $4, last_active_at = $5
     WHERE id = $1
     RETURNING id, username, series, pin_hash, data, reset_backup, reset_backup_expires_at, created_at, last_active_at`,
    [row.id, JSON.stringify(nextData), backupJson, backupExpiresAt, now]
  );
  return { success: true, user: formatClientUser(updated, now) };
}

async function actionUserRestoreStats(ctx) {
  const row = await requireUser(ctx);
  await purgeExpiredBackups(ctx.db);
  const [fresh] = await ctx.db(
    `SELECT id, username, series, pin_hash, data, reset_backup, reset_backup_expires_at, created_at, last_active_at
     FROM qz_users WHERE id = $1`,
    [row.id]
  );
  const now = Date.now();
  if (!fresh?.reset_backup || Number(fresh.reset_backup_expires_at) <= now) {
    throw new HttpError(404, 'Nu mai există un backup disponibil (perioada de 24 de ore a expirat).');
  }
  const restored = normalizeUserData(safeParse(fresh.reset_backup));
  const current = normalizeUserData(safeParse(fresh.data));
  // Păstrăm și marcajele / lista „Nu știu” adăugate între timp
  restored.bookmarks = [...new Set([...restored.bookmarks, ...current.bookmarks])].slice(0, 5000);
  restored.dontKnow = [...new Set([...(restored.dontKnow || []), ...(current.dontKnow || [])])].slice(0, 5000);

  const [updated] = await ctx.db(
    `UPDATE qz_users
     SET data = $2, reset_backup = NULL, reset_backup_expires_at = NULL, last_active_at = $3
     WHERE id = $1
     RETURNING id, username, series, pin_hash, data, reset_backup, reset_backup_expires_at, created_at, last_active_at`,
    [row.id, JSON.stringify(restored), now]
  );
  return { success: true, user: formatClientUser(updated, now) };
}

// ---------- statistici comparative anonime (doar utilizatori conectați) ----------

function anonAccountTag(id, used) {
  let h = 2166136261;
  const s = String(id || '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let code = 1000 + ((h >>> 0) % 9000);
  while (used.has(code)) code = 1000 + ((code - 999) % 9000);
  used.add(code);
  return `Cont #${code}`;
}

async function actionUserBenchmarks(ctx) {
  const me = await requireUser(ctx);
  const mySeries = me.series || 'Fără serie';

  // Nu selectăm username — doar id, serie și statistici agregate
  const [userRows, sRows] = await Promise.all([
    ctx.db(`SELECT id, series, data FROM qz_users ORDER BY created_at ASC, id ASC`),
    ctx.db(`SELECT value FROM qz_settings WHERE key = 'subjects'`),
  ]);

  const catalog = normalizeCategories(safeParse(sRows[0]?.value));
  const subjectLabels = Object.fromEntries(catalog.map(c => [c.code, c.label]));

  const usedCodes = new Set();
  const seriesMap = new Map();
  const ensureSeries = name => {
    const key = name || 'Fără serie';
    if (!seriesMap.has(key)) {
      seriesMap.set(key, { series: key, users: 0, activeUsers: 0, answers: 0, correct: 0 });
    }
    return seriesMap.get(key);
  };

  const subjMap = new Map();
  const ensureSubj = code => {
    const k = normalizeSubject(code) || 'GENERAL';
    if (!subjMap.has(k)) {
      subjMap.set(k, {
        code: k,
        label: subjectLabels[k] || k,
        myAnswers: 0, myCorrect: 0,
        seriesAnswers: 0, seriesCorrect: 0,
        allAnswers: 0, allCorrect: 0,
      });
    }
    return subjMap.get(k);
  };

  let totalAnswers = 0;
  let totalCorrect = 0;
  let activeUsers = 0;
  const entries = [];
  let myEntry = null;

  for (const u of userRows) {
    const isMe = u.id === me.id;
    const uSeries = u.series || 'Fără serie';
    const anonTag = anonAccountTag(u.id, usedCodes);
    const parsed = normalizeUserData(safeParse(u.data));
    const subjectsObj = parsed.stats.subjects || {};

    let uAnswers = 0;
    let uCorrect = 0;

    for (const [code, st] of Object.entries(subjectsObj)) {
      const sCount = Number(st.s) || 0;
      const cCount = Number(st.c) || 0;
      if (sCount <= 0) continue;
      uAnswers += sCount;
      uCorrect += cCount;

      const sub = ensureSubj(code);
      sub.allAnswers += sCount;
      sub.allCorrect += cCount;
      if (uSeries === mySeries) {
        sub.seriesAnswers += sCount;
        sub.seriesCorrect += cCount;
      }
      if (isMe) {
        sub.myAnswers += sCount;
        sub.myCorrect += cCount;
      }
    }

    const ser = ensureSeries(uSeries);
    ser.users++;
    if (uAnswers > 0) {
      activeUsers++;
      ser.activeUsers++;
      ser.answers += uAnswers;
      ser.correct += uCorrect;
      totalAnswers += uAnswers;
      totalCorrect += uCorrect;
    }

    const entry = {
      anonTag,
      series: uSeries,
      answers: uAnswers,
      correct: uCorrect,
      accuracy: uAnswers ? Math.round((uCorrect / uAnswers) * 100) : null,
      isMe,
    };
    if (isMe) myEntry = entry;
    if (uAnswers > 0) entries.push(entry);
  }

  // Ordonare: cele mai multe grile corecte, apoi acuratețe, apoi total grile
  const sortEntries = (a, b) =>
    b.correct - a.correct || (b.accuracy || 0) - (a.accuracy || 0) || b.answers - a.answers;

  const rankedAll = [...entries].sort(sortEntries).map((e, i) => ({ ...e, rank: i + 1 }));
  const rankedSeries = rankedAll
    .filter(e => e.series === mySeries)
    .map((e, i) => ({ ...e, rank: i + 1 }));

  const takeTopWithMe = list => {
    const top = list.slice(0, 15);
    const meRow = list.find(e => e.isMe);
    if (meRow && !top.some(e => e.isMe)) top.push(meRow);
    return top;
  };

  const meAll = rankedAll.find(e => e.isMe) || null;
  const meSer = rankedSeries.find(e => e.isMe) || null;
  const mySerObj = ensureSeries(mySeries);

  const bySeries = [...seriesMap.values()]
    .map(s => ({
      series: s.series,
      users: s.users,
      activeUsers: s.activeUsers,
      answers: s.answers,
      avgAnswers: s.activeUsers ? Math.round(s.answers / s.activeUsers) : 0,
      accuracy: s.answers ? Math.round((s.correct / s.answers) * 100) : null,
      isMine: s.series === mySeries,
    }))
    .sort((a, b) => b.answers - a.answers || b.users - a.users);

  const bySubject = [...subjMap.values()]
    .filter(s => s.allAnswers > 0)
    .map(s => ({
      code: s.code,
      label: s.label,
      myAnswers: s.myAnswers,
      myAccuracy: s.myAnswers ? Math.round((s.myCorrect / s.myAnswers) * 100) : null,
      seriesAnswers: s.seriesAnswers,
      seriesAccuracy: s.seriesAnswers ? Math.round((s.seriesCorrect / s.seriesAnswers) * 100) : null,
      allAnswers: s.allAnswers,
      allAccuracy: s.allAnswers ? Math.round((s.allCorrect / s.allAnswers) * 100) : null,
    }))
    .sort((a, b) => b.myAnswers - a.myAnswers || b.allAnswers - a.allAnswers);

  return {
    me: {
      anonTag: myEntry?.anonTag || 'Cont #0000',
      series: mySeries,
      answers: myEntry?.answers || 0,
      correct: myEntry?.correct || 0,
      accuracy: myEntry?.accuracy ?? null,
      rankInSeries: meSer?.rank || null,
      seriesActiveCount: rankedSeries.length,
      rankOverall: meAll?.rank || null,
      overallActiveCount: rankedAll.length,
    },
    overall: {
      totalUsers: userRows.length,
      activeUsers,
      totalAnswers,
      accuracy: totalAnswers ? Math.round((totalCorrect / totalAnswers) * 100) : null,
      mySeriesUsers: mySerObj.users,
      mySeriesActiveUsers: mySerObj.activeUsers,
      mySeriesAnswers: mySerObj.answers,
      mySeriesAccuracy: mySerObj.answers ? Math.round((mySerObj.correct / mySerObj.answers) * 100) : null,
    },
    bySeries,
    bySubject,
    leaderboardSeries: takeTopWithMe(rankedSeries),
    leaderboardAll: takeTopWithMe(rankedAll),
  };
}

// ---------- încărcarea datelor (o singură cerere) ----------

async function actionBootstrap(ctx) {
  const { db } = ctx;
  await purgeExpiredBackups(db);
  const [qRows, pRows, sRows, derived, fingerprint, userRow] = await Promise.all([
    db(`SELECT id, subject, year, semester, text, explanation, options, likes, dislikes FROM qz_questions ORDER BY created_at ASC, id ASC`),
    db(`SELECT id, type, target_id, subject, year, semester, text, explanation, options, notes, likes, dislikes, created_at
        FROM qz_proposals ORDER BY created_at DESC, id ASC`),
    db(`SELECT value FROM qz_settings WHERE key = 'subjects'`),
    db(`SELECT subject, MIN(year)::int AS y, MIN(semester)::int AS s1, MAX(semester)::int AS s2
        FROM qz_questions GROUP BY subject ORDER BY subject`),
    adminFingerprint(ctx),
    getCurrentUserRow(ctx),
  ]);
  // Categoriile salvate + cele care apar doar în întrebări (ca să poată fi alese la exersare).
  const subjects = normalizeCategories(safeParse(sRows[0]?.value));
  const known = new Set(subjects.map(s => s.code));
  for (const d of derived) {
    if (!d.subject || known.has(d.subject)) continue;
    subjects.push({
      code: d.subject, label: d.subject, year: Number(d.y) || 1,
      semester: Number(d.s1) === Number(d.s2) ? String(d.s1) : 'ALL',
    });
  }
  const now = Date.now();
  const payload = {
    questions: qRows.map(toQuestion),
    proposals: pRows.map(toProposal),
    subjects,
    isAdmin: await sessionIsAdmin(ctx, fingerprint),
    user: userRow ? formatClientUser(userRow, now) : null,
  };
  if (userRow) {
    return json(payload, 200, {
      'Set-Cookie': await newUserSessionCookie(ctx, userRow.id, userRow.pin_hash, userRow._remember),
    });
  }
  return payload;
}

// ---------- analitică platformă & gestiune utilizatori (doar administrator) ----------

async function actionAdminAnalytics(ctx) {
  await requireAdmin(ctx);
  await purgeExpiredBackups(ctx.db);
  const now = Date.now();
  const dayMs = 24 * 60 * 60 * 1000;
  const cutoff7d = now - 7 * dayMs;
  const cutoff30d = now - 30 * dayMs;

  const [userRows, qRows, pCountRows, sRows, bkCountRows] = await Promise.all([
    ctx.db(`SELECT id, username, series, data, reset_backup IS NOT NULL AS has_backup, reset_backup_expires_at, created_at, last_active_at
            FROM qz_users ORDER BY last_active_at DESC, username_lower ASC`),
    ctx.db(`SELECT subject, explanation, likes, dislikes FROM qz_questions`),
    ctx.db(`SELECT COUNT(*)::int AS n FROM qz_proposals`),
    ctx.db(`SELECT value FROM qz_settings WHERE key = 'subjects'`),
    ctx.db(`SELECT user_id, COUNT(*)::int AS n FROM qz_user_backups GROUP BY user_id`),
  ]);
  const backupCountMap = new Map(bkCountRows.map(r => [r.user_id, Number(r.n) || 0]));

  const catalog = normalizeCategories(safeParse(sRows[0]?.value));
  const subjectLabels = Object.fromEntries(catalog.map(c => [c.code, c.label]));

  const subjectMap = new Map();
  const ensureSubject = code => {
    const k = normalizeSubject(code) || 'GENERAL';
    if (!subjectMap.has(k)) {
      subjectMap.set(k, {
        code: k, label: subjectLabels[k] || k,
        questionCount: 0, withExplanation: 0, likes: 0, dislikes: 0,
        answers: 0, correct: 0, uniqueUsers: 0,
      });
    }
    return subjectMap.get(k);
  };
  for (const c of catalog) ensureSubject(c.code);

  let questionsWithExplanation = 0;
  let questionsWithDislikes = 0;
  for (const q of qRows) {
    const sub = ensureSubject(q.subject);
    sub.questionCount++;
    const hasExp = !!(q.explanation && String(q.explanation).trim());
    if (hasExp) { sub.withExplanation++; questionsWithExplanation++; }
    const d = Number(q.dislikes) || 0;
    const l = Number(q.likes) || 0;
    sub.likes += l;
    sub.dislikes += d;
    if (d > 0) questionsWithDislikes++;
  }

  // Ultimele 14 zile (UTC/ISO) pentru graficul de activitate
  const dailyMap = new Map();
  const dailyList = [];
  for (let i = 13; i >= 0; i--) {
    const dt = new Date(now - i * dayMs);
    const key = dt.toISOString().slice(0, 10);
    const entry = { date: key, label: `${String(dt.getDate()).padStart(2, '0')}.${String(dt.getMonth() + 1).padStart(2, '0')}`, sessions: 0, answers: 0 };
    dailyMap.set(key, entry);
    dailyList.push(entry);
  }

  const seriesMap = new Map();
  const ensureSeries = name => {
    const key = name || 'Fără serie';
    if (!seriesMap.has(key)) seriesMap.set(key, { series: key, users: 0, active7d: 0, answers: 0, correct: 0, sessions: 0 });
    return seriesMap.get(key);
  };

  let active7d = 0;
  let active30d = 0;
  let totalAnswers = 0;
  let totalCorrect = 0;
  let totalSessions = 0;
  let totalSessionQuestions = 0;
  let examSessions = 0;
  let practiceSessions = 0;

  const usersSummary = [];

  for (const u of userRows) {
    const lastActive = Number(u.last_active_at) || 0;
    const isA7 = lastActive >= cutoff7d;
    const isA30 = lastActive >= cutoff30d;
    if (isA7) active7d++;
    if (isA30) active30d++;

    const parsed = normalizeUserData(safeParse(u.data));
    const subjectsObj = parsed.stats.subjects || {};
    const sessionsArr = parsed.stats.sessions || [];

    let uAnswers = 0;
    let uCorrect = 0;
    let subjectsActive = 0;

    for (const [code, st] of Object.entries(subjectsObj)) {
      const sCount = Number(st.s) || 0;
      const cCount = Number(st.c) || 0;
      if (sCount <= 0) continue;
      subjectsActive++;
      uAnswers += sCount;
      uCorrect += cCount;
      const sub = ensureSubject(code);
      sub.answers += sCount;
      sub.correct += cCount;
      sub.uniqueUsers++;
    }

    for (const sess of sessionsArr) {
      totalSessions++;
      totalSessionQuestions += Number(sess.total) || 0;
      if (sess.mode === 'exam') examSessions++; else practiceSessions++;
      const dayKey = new Date(sess.t).toISOString().slice(0, 10);
      const dayEntry = dailyMap.get(dayKey);
      if (dayEntry) {
        dayEntry.sessions++;
        dayEntry.answers += Number(sess.total) || 0;
      }
    }

    totalAnswers += uAnswers;
    totalCorrect += uCorrect;

    const ser = ensureSeries(u.series);
    ser.users++;
    if (isA7) ser.active7d++;
    ser.answers += uAnswers;
    ser.correct += uCorrect;
    ser.sessions += sessionsArr.length;

    const expires = Number(u.reset_backup_expires_at) || 0;
    usersSummary.push({
      id: u.id,
      username: u.username,
      series: u.series,
      createdAt: Number(u.created_at) || 0,
      lastActiveAt: lastActive,
      totalAnswers: uAnswers,
      accuracy: uAnswers ? Math.round((uCorrect / uAnswers) * 100) : null,
      sessionsCount: sessionsArr.length,
      subjectsActive,
      backupExpiresAt: u.has_backup && expires > now ? expires : null,
      dailyBackupCount: backupCountMap.get(u.id) || 0,
    });
  }

  const bySubject = [...subjectMap.values()]
    .map(s => ({
      ...s,
      accuracy: s.answers ? Math.round((s.correct / s.answers) * 100) : null,
      explanationPct: s.questionCount ? Math.round((s.withExplanation / s.questionCount) * 100) : 0,
      answersPerQuestion: s.questionCount ? Number((s.answers / s.questionCount).toFixed(1)) : 0,
    }))
    .sort((a, b) => b.answers - a.answers || b.questionCount - a.questionCount);

  const bySeries = [...seriesMap.values()]
    .map(s => ({ ...s, accuracy: s.answers ? Math.round((s.correct / s.answers) * 100) : null }))
    .sort((a, b) => b.users - a.users || a.series.localeCompare(b.series, 'ro', { numeric: true }));

  return {
    overview: {
      totalUsers: userRows.length,
      active7d,
      active30d,
      totalAnswers,
      totalCorrect,
      accuracy: totalAnswers ? Math.round((totalCorrect / totalAnswers) * 100) : null,
      totalSessions,
      examSessions,
      practiceSessions,
      avgSessionLength: totalSessions ? Math.round(totalSessionQuestions / totalSessions) : 0,
      totalQuestions: qRows.length,
      questionsWithExplanation,
      questionsWithDislikes,
      pendingProposals: Number(pCountRows[0]?.n) || 0,
    },
    bySubject,
    bySeries,
    dailyActivity: dailyList,
    users: usersSummary,
  };
}

async function actionAdminResetUserPin(ctx) {
  await requireAdmin(ctx);
  const userId = requireId(ctx.body.userId, 'utilizator');
  const pin = requirePin(ctx.body.pin);
  const [existing] = await ctx.db(`SELECT id, username, data FROM qz_users WHERE id = $1`, [userId]);
  if (!existing) throw new HttpError(404, 'Utilizatorul nu a fost găsit.');
  const now = Date.now();
  await saveUserBackupSnapshot(ctx.db, userId, safeParse(existing.data), 'pre_pin', now);
  // Sare nouă => pin_hash nou => amprenta sesiunii se schimbă => delogare instant pe TOATE dispozitivele
  const pinHash = await makePasswordRecord(ctx.secret, pin);
  await ctx.db(`UPDATE qz_users SET pin_hash = $2 WHERE id = $1`, [userId, pinHash]);
  return { success: true, username: existing.username, sessionsRevoked: true };
}

async function actionAdminListUserBackups(ctx) {
  await requireAdmin(ctx);
  const userId = requireId(ctx.body.userId, 'utilizator');
  const [userRow] = await ctx.db(
    `SELECT id, username, series, data, last_active_at FROM qz_users WHERE id = $1`,
    [userId]
  );
  if (!userRow) throw new HttpError(404, 'Utilizatorul nu a fost găsit.');
  const rows = await ctx.db(
    `SELECT slot_key, day_key, reason, answers, correct, accuracy, updated_at
     FROM qz_user_backups
     WHERE user_id = $1
     ORDER BY updated_at DESC
     LIMIT 7`,
    [userId]
  );
  const cur = summarizeUserDataStats(safeParse(userRow.data));
  return {
    user: {
      id: userRow.id,
      username: userRow.username,
      series: userRow.series,
      lastActiveAt: Number(userRow.last_active_at) || 0,
      currentAnswers: cur.answers,
      currentCorrect: cur.correct,
      currentAccuracy: cur.accuracy,
    },
    backups: rows.map(r => ({
      slotKey: r.slot_key,
      dayKey: r.day_key,
      reason: r.reason || 'daily',
      answers: Number(r.answers) || 0,
      correct: Number(r.correct) || 0,
      accuracy: r.accuracy !== null && r.accuracy !== undefined ? Number(r.accuracy) : null,
      updatedAt: Number(r.updated_at) || 0,
    })),
  };
}

async function actionAdminRestoreDailyBackup(ctx) {
  await requireAdmin(ctx);
  const userId = requireId(ctx.body.userId, 'utilizator');
  const slotKey = String(ctx.body.slotKey || '').trim();
  if (!slotKey || slotKey.length > 80) throw new HttpError(400, 'Backup invalid.');
  const [userRow] = await ctx.db(`SELECT id, username, data FROM qz_users WHERE id = $1`, [userId]);
  if (!userRow) throw new HttpError(404, 'Utilizatorul nu a fost găsit.');
  const [bk] = await ctx.db(
    `SELECT slot_key, day_key, data, answers, correct, accuracy
     FROM qz_user_backups WHERE user_id = $1 AND slot_key = $2`,
    [userId, slotKey]
  );
  if (!bk) throw new HttpError(404, 'Backup-ul selectat nu mai există.');
  const now = Date.now();
  await saveUserBackupSnapshot(ctx.db, userId, safeParse(userRow.data), 'pre_restore', now);
  const restored = normalizeUserData(safeParse(bk.data));
  await ctx.db(
    `UPDATE qz_users SET data = $2, reset_backup = NULL, reset_backup_expires_at = NULL WHERE id = $1`,
    [userId, JSON.stringify(restored)]
  );
  return {
    success: true,
    username: userRow.username,
    dayKey: bk.day_key,
    answers: Number(bk.answers) || 0,
    accuracy: bk.accuracy !== null && bk.accuracy !== undefined ? Number(bk.accuracy) : null,
  };
}

async function actionAdminResetUserStats(ctx) {
  await requireAdmin(ctx);
  await purgeExpiredBackups(ctx.db);
  const userId = requireId(ctx.body.userId, 'utilizator');
  const keepBackup = ctx.body.keepBackup !== false;
  const [row] = await ctx.db(`SELECT id, data FROM qz_users WHERE id = $1`, [userId]);
  if (!row) throw new HttpError(404, 'Utilizatorul nu a fost găsit.');

  const currentData = normalizeUserData(safeParse(row.data));
  const nextData = emptyUserData();
  nextData.bookmarks = currentData.bookmarks;
  nextData.dontKnow = currentData.dontKnow || [];
  const now = Date.now();

  await saveUserBackupSnapshot(ctx.db, userId, currentData, 'pre_reset', now);

  const backupJson = keepBackup ? JSON.stringify(currentData) : null;
  const backupExpiresAt = keepBackup ? now + BACKUP_TTL_MS : null;

  await ctx.db(
    `UPDATE qz_users SET data = $2, reset_backup = $3, reset_backup_expires_at = $4 WHERE id = $1`,
    [userId, JSON.stringify(nextData), backupJson, backupExpiresAt]
  );
  return { success: true, backupExpiresAt };
}

async function actionAdminRestoreUserStats(ctx) {
  await requireAdmin(ctx);
  await purgeExpiredBackups(ctx.db);
  const userId = requireId(ctx.body.userId, 'utilizator');
  const [row] = await ctx.db(`SELECT id, data, reset_backup, reset_backup_expires_at FROM qz_users WHERE id = $1`, [userId]);
  if (!row) throw new HttpError(404, 'Utilizatorul nu a fost găsit.');
  const now = Date.now();
  if (!row.reset_backup || Number(row.reset_backup_expires_at) <= now) {
    throw new HttpError(404, 'Backup-ul de 24h a expirat sau nu există.');
  }
  const restored = normalizeUserData(safeParse(row.reset_backup));
  const current = normalizeUserData(safeParse(row.data));
  restored.bookmarks = [...new Set([...restored.bookmarks, ...current.bookmarks])].slice(0, 5000);
  restored.dontKnow = [...new Set([...(restored.dontKnow || []), ...(current.dontKnow || [])])].slice(0, 5000);
  await ctx.db(
    `UPDATE qz_users SET data = $2, reset_backup = NULL, reset_backup_expires_at = NULL WHERE id = $1`,
    [userId, JSON.stringify(restored)]
  );
  return { success: true };
}

async function actionAdminDeleteUser(ctx) {
  await requireAdmin(ctx);
  const userId = requireId(ctx.body.userId, 'utilizator');
  const rows = await ctx.db(`DELETE FROM qz_users WHERE id = $1 RETURNING id`, [userId]);
  if (!rows.length) throw new HttpError(404, 'Utilizatorul nu a fost găsit.');
  return { success: true };
}

// ---------- întrebări (administrator) ----------

const UPSERT_QUESTION = `
  INSERT INTO qz_questions (id, subject, year, semester, text, explanation, options, created_at, updated_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
  ON CONFLICT (id) DO UPDATE SET subject = EXCLUDED.subject, year = EXCLUDED.year, semester = EXCLUDED.semester,
    text = EXCLUDED.text, explanation = EXCLUDED.explanation, options = EXCLUDED.options, updated_at = EXCLUDED.updated_at`;

async function actionSaveQuestion(ctx) {
  await requireAdmin(ctx);
  const raw = ctx.body.question || {};
  const q = normalizeQuestion(raw);
  const id = raw.id ? requireId(raw.id, 'întrebare') : newId('q');
  await ctx.db(UPSERT_QUESTION, [id, q.subject, q.year, q.semester, q.text, q.explanation, JSON.stringify(q.options), Date.now()]);
  return { success: true, id };
}

async function actionDeleteQuestions(ctx) {
  await requireAdmin(ctx);
  const ids = (Array.isArray(ctx.body.ids) ? ctx.body.ids : []).filter(validId).slice(0, 5000);
  if (!ids.length) return { success: true, removed: 0 };
  const rows = await ctx.db(
    `DELETE FROM qz_questions WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb)) RETURNING id`,
    [JSON.stringify(ids)]
  );
  return { success: true, removed: rows.length };
}

// Import: acceptă lista de întrebări (formatul exportat) sau un backup complet. Același id = actualizare, deci
// importul aceluiași fișier de două ori nu dublează întrebările.
async function actionImportData(ctx) {
  await requireAdmin(ctx);
  const { questions, proposals, subjects } = ctx.body;
  if (!Array.isArray(questions)) throw new HttpError(400, 'Fișierul nu conține o listă de întrebări.');
  if (questions.length > 5000) throw new HttpError(400, 'Maximum 5000 de întrebări la un import.');

  const base = Date.now();
  const rows = new Map();
  let skipped = 0;
  questions.forEach((raw, i) => {
    let q;
    try { q = normalizeQuestion(raw); } catch { skipped++; return; }
    const id = validId(raw?.id) ? raw.id : `${newId('q')}${i}`;
    rows.set(id, {
      id, ...q, options: JSON.stringify(q.options), created_at: base + i,
      likes: Math.max(0, Math.floor(Number(raw?.likes)) || 0), dislikes: Math.max(0, Math.floor(Number(raw?.dislikes)) || 0),
    });
  });

  let added = 0;
  let updated = 0;
  const list = [...rows.values()];
  for (let i = 0; i < list.length; i += 1000) {
    const result = await ctx.db(
      `INSERT INTO qz_questions (id, subject, year, semester, text, explanation, options, created_at, updated_at, likes, dislikes)
       SELECT x.id, x.subject, x.year, x.semester, x.text, x.explanation, x.options, x.created_at, x.created_at, COALESCE(x.likes, 0), COALESCE(x.dislikes, 0)
       FROM jsonb_to_recordset($1::jsonb) AS x(id text, subject text, year int, semester int, text text, explanation text, options text, created_at bigint, likes int, dislikes int)
       ON CONFLICT (id) DO UPDATE SET subject = EXCLUDED.subject, year = EXCLUDED.year, semester = EXCLUDED.semester,
         text = EXCLUDED.text, explanation = EXCLUDED.explanation, options = EXCLUDED.options, updated_at = EXCLUDED.updated_at
       RETURNING (xmax = 0) AS inserted`,
      [JSON.stringify(list.slice(i, i + 1000))]
    );
    for (const r of result) (r.inserted ? added++ : updated++);
  }

  let proposalsImported = 0;
  if (Array.isArray(proposals)) {
    const pRows = new Map();
    proposals.slice(0, 1000).forEach((raw, i) => {
      let q;
      try { q = normalizeQuestion(raw); } catch { return; }
      const id = validId(raw?.id) ? raw.id : `${newId('p')}${i}`;
      const target = validId(raw?.targetQuestionId) ? raw.targetQuestionId : null;
      pRows.set(id, {
        id, type: target ? 'EDIT' : 'NEW', target_id: target, ...q, options: JSON.stringify(q.options),
        notes: cleanNotes(raw?.proposalNotes),
        likes: Math.max(0, Math.floor(Number(raw?.likes)) || 0), dislikes: Math.max(0, Math.floor(Number(raw?.dislikes)) || 0),
        created_at: Number(raw?.createdAt) > 0 ? Math.floor(Number(raw.createdAt)) : base + i,
      });
    });
    if (pRows.size) {
      const result = await ctx.db(
        `INSERT INTO qz_proposals (id, type, target_id, subject, year, semester, text, explanation, options, notes, likes, dislikes, created_at)
         SELECT x.id, x.type, x.target_id, x.subject, x.year, x.semester, x.text, x.explanation, x.options, x.notes, x.likes, x.dislikes, x.created_at
         FROM jsonb_to_recordset($1::jsonb) AS x(id text, type text, target_id text, subject text, year int, semester int, text text, explanation text, options text, notes text, likes int, dislikes int, created_at bigint)
         ON CONFLICT (id) DO UPDATE SET type = EXCLUDED.type, target_id = EXCLUDED.target_id, subject = EXCLUDED.subject,
           year = EXCLUDED.year, semester = EXCLUDED.semester, text = EXCLUDED.text, explanation = EXCLUDED.explanation,
           options = EXCLUDED.options, notes = EXCLUDED.notes, likes = EXCLUDED.likes, dislikes = EXCLUDED.dislikes
         RETURNING id`,
        [JSON.stringify([...pRows.values()])]
      );
      proposalsImported = result.length;
    }
  }

  if (subjects) {
    const [row] = await ctx.db(`SELECT value FROM qz_settings WHERE key = 'subjects'`);
    const merged = new Map(normalizeCategories(safeParse(row?.value)).map(c => [c.code, c]));
    for (const c of normalizeCategories(subjects)) merged.set(c.code, c);
    await setSetting(ctx.db, 'subjects', JSON.stringify([...merged.values()]));
  }
  return { success: true, added, updated, skipped, proposals: proposalsImported };
}

// În routerul tău din api-quiz.js (ex. GET /api/quiz?action=admin_community_traps)
if (action === 'admin_community_traps' && request.method === 'GET') {
  // ADAPTEAZĂ: înlocuiește cu verificarea ta existentă de admin (ex. verifyAdminSession / checkAdminPin)
  const adminCheck = await requireAdmin(request, env, sql);
  if (!adminCheck.ok) {
    return jsonResponse({ error: 'Acces interzis.' }, 403);
  }

  const url = new URL(request.url);
  const subject = url.searchParams.get('subject') || 'all';
  const minAttempts = url.searchParams.get('minAttempts') || '3';
  const limit = url.searchParams.get('limit') || '15';
  const filterMode = url.searchParams.get('filterMode') || 'all';

  try {
    const [traps, subjects] = await Promise.all([
      getCommunityTraps(sql, { subject, minAttempts, limit, filterMode }),
      getAvailableSubjects(sql),
    ]);

    return jsonResponse({
      ok: true,
      subjects,
      traps,
      meta: {
        subject,
        minAttempts: parseInt(minAttempts, 10) || 3,
        filterMode,
        count: traps.length,
      },
    });
  } catch (err) {
    console.error('admin_community_traps error:', err);
    return jsonResponse({ error: 'Nu s-au putut încărca capcanele comunității.' }, 500);
  }
}

// ---------- voturi pe întrebări (oricine) ----------

// vote / prev: LIKE | DISLIKE | NONE. Clientul trimite și votul anterior al dispozitivului, ca să se poată schimba sau retrage.
async function actionVoteQuestion(ctx) {
  const id = requireId(ctx.body.id, 'întrebare');
  const allowed = ['LIKE', 'DISLIKE', 'NONE'];
  const vote = ctx.body.vote;
  const prev = ctx.body.prev ?? 'NONE';
  if (!allowed.includes(vote) || !allowed.includes(prev)) throw new HttpError(400, 'Vot invalid.');
  const dLikes = (vote === 'LIKE') - (prev === 'LIKE');
  const dDislikes = (vote === 'DISLIKE') - (prev === 'DISLIKE');
  const rows = await ctx.db(
    `UPDATE qz_questions SET likes = GREATEST(0, likes + $2), dislikes = GREATEST(0, dislikes + $3) WHERE id = $1 RETURNING likes, dislikes`,
    [id, dLikes, dDislikes]
  );
  if (!rows.length) throw new HttpError(404, 'Întrebarea nu mai există.');
  return { success: true, likes: Number(rows[0].likes), dislikes: Number(rows[0].dislikes) };
}

// ---------- categorii (administrator) ----------

async function actionSaveSubjects(ctx) {
  await requireAdmin(ctx);
  const subjects = normalizeCategories(ctx.body.subjects);
  const renames = Array.isArray(ctx.body.renames) ? ctx.body.renames.slice(0, 200) : [];
  for (const r of renames) {
    const from = normalizeSubject(r?.from);
    const to = normalizeSubject(r?.to);
    if (!from || !to || from === to) continue;
    await ctx.db('UPDATE qz_questions SET subject = $2 WHERE subject = $1', [from, to]);
    await ctx.db('UPDATE qz_proposals SET subject = $2 WHERE subject = $1', [from, to]);
  }
  await setSetting(ctx.db, 'subjects', JSON.stringify(subjects));
  return { success: true };
}

// ---------- propuneri ----------

// Oricine poate propune o întrebare nouă sau o modificare; nimic nu intră în bază până nu aprobă administratorul.
async function actionSaveProposal(ctx) {
  const raw = ctx.body.proposal || {};
  const q = normalizeQuestion(raw);
  const notes = cleanNotes(raw.proposalNotes);
  const target = validId(raw.targetQuestionId) ? raw.targetQuestionId : null;
  const type = target ? 'EDIT' : 'NEW';
  const options = JSON.stringify(q.options);

  if (raw.id) {
    const id = requireId(raw.id, 'propunere');
    const rows = await ctx.db(
      `UPDATE qz_proposals SET type = $2, target_id = $3, subject = $4, year = $5, semester = $6,
         text = $7, explanation = $8, options = $9, notes = $10 WHERE id = $1 RETURNING id`,
      [id, type, target, q.subject, q.year, q.semester, q.text, q.explanation, options, notes]
    );
    if (!rows.length) throw new HttpError(404, 'Propunerea nu mai există (a fost aprobată sau respinsă).');
    return { success: true, id };
  }
  const [count] = await ctx.db('SELECT COUNT(*)::int AS n FROM qz_proposals');
  if (Number(count.n) >= 500) throw new HttpError(429, 'Sunt prea multe propuneri în așteptare. Încearcă mai târziu.');
  const id = newId('p');
  await ctx.db(
    `INSERT INTO qz_proposals (id, type, target_id, subject, year, semester, text, explanation, options, notes, likes, dislikes, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, 0, $11)`,
    [id, type, target, q.subject, q.year, q.semester, q.text, q.explanation, options, notes, Date.now()]
  );
  return { success: true, id };
}

async function actionVoteProposal(ctx) {
  const id = requireId(ctx.body.id, 'propunere');
  if (ctx.body.vote !== 'LIKE' && ctx.body.vote !== 'DISLIKE') throw new HttpError(400, 'Vot invalid.');
  const column = ctx.body.vote === 'LIKE' ? 'likes' : 'dislikes';
  const rows = await ctx.db(`UPDATE qz_proposals SET ${column} = ${column} + 1 WHERE id = $1 RETURNING likes, dislikes`, [id]);
  if (!rows.length) throw new HttpError(404, 'Propunerea nu mai există.');
  return { success: true, likes: Number(rows[0].likes), dislikes: Number(rows[0].dislikes) };
}

async function actionApproveProposal(ctx) {
  await requireAdmin(ctx);
  const id = requireId(ctx.body.id, 'propunere');
  const [p] = await ctx.db(
    `SELECT id, type, target_id, subject, year, semester, text, explanation, options FROM qz_proposals WHERE id = $1`, [id]
  );
  if (!p) throw new HttpError(409, 'Propunerea a fost deja procesată sau nu mai există.');
  const questionId = p.type === 'EDIT' && p.target_id ? p.target_id : newId('q');
  await ctx.db(UPSERT_QUESTION, [questionId, p.subject, p.year, p.semester, p.text, p.explanation, p.options, Date.now()]);
  await ctx.db('DELETE FROM qz_proposals WHERE id = $1', [id]);
  return { success: true, id: questionId };
}

async function actionRejectProposal(ctx) {
  await requireAdmin(ctx);
  await ctx.db('DELETE FROM qz_proposals WHERE id = $1', [requireId(ctx.body.id, 'propunere')]);
  return { success: true };
}

// ---------- rutare ----------

const ACTIONS = {
  bootstrap: actionBootstrap,
  session: actionSession,
  signin: actionSignIn,
  signout: actionSignOut,
  changePassword: actionChangePassword,
  userRegister: actionUserRegister,
  userLogin: actionUserLogin,
  userLogout: actionUserLogout,
  userUpdateProfile: actionUserUpdateProfile,
  saveUserState: actionSaveUserState,
  userResetStats: actionUserResetStats,
  userRestoreStats: actionUserRestoreStats,
  userBenchmarks: actionUserBenchmarks,
  adminAnalytics: actionAdminAnalytics,
  adminResetUserPin: actionAdminResetUserPin,
  adminListUserBackups: actionAdminListUserBackups,
  adminRestoreDailyBackup: actionAdminRestoreDailyBackup,
  adminResetUserStats: actionAdminResetUserStats,
  adminRestoreUserStats: actionAdminRestoreUserStats,
  adminDeleteUser: actionAdminDeleteUser,
  saveQuestion: actionSaveQuestion,
  deleteQuestions: actionDeleteQuestions,
  importData: actionImportData,
  saveSubjects: actionSaveSubjects,
  voteQuestion: actionVoteQuestion,
  saveProposal: actionSaveProposal,
  voteProposal: actionVoteProposal,
  approveProposal: actionApproveProposal,
  rejectProposal: actionRejectProposal,
};

export const onRequestPost = handle(async ({ request, env }) => {
  checkOrigin(request);
  let body;
  try { body = await request.json(); } catch { throw new HttpError(400, 'Cerere invalidă.'); }
  const action = String(body?.action ?? '');
  if (!Object.hasOwn(ACTIONS, action)) throw new HttpError(400, 'Acțiune necunoscută.');
  const secret = getSecret(env);
  const db = getDb(env);
  await ensureQuizSchema(db);
  const result = await ACTIONS[action]({ request, env, secret, db, body });
  return result instanceof Response ? result : json(result);
});
