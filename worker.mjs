// worker.mjs — يراقب ماتشات 365scores ويبعت إشعارات على ntfy
import fs from 'node:fs';

const Q = 'appTypeId=5&langId=27&timezoneName=Africa/Cairo&userCountryId=59&sports=1';
const API_GAMES = `https://webws.365scores.com/web/games/current/?${Q}`;
const API_GAME = (id) => `https://webws.365scores.com/web/game/?${Q}&gameId=${id}`;

const TOPIC = (process.env.NTFY_TOPIC || '').trim();
const COMPS = (process.env.FOLLOW_COMPS || '552').split(',').map(s => s.trim()).filter(Boolean).map(Number);
const TEAMS = (process.env.FOLLOW_TEAMS || '').split(',').map(s => s.trim()).filter(Boolean).map(Number);
const RUN_MIN = Number(process.env.RUN_MINUTES || 115);
const TEST = String(process.env.TEST || '0') === '1';
const TICK_MS = 30000;
const STATE_PATH = 'state.json';

if (!TOPIC) { console.error('NTFY_TOPIC is missing'); process.exit(1); }

let state = { games: {}, updated: null, sent: {} };
try { state = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); } catch (e) {}
if (!state.games) state.games = {};
if (!state.sent) state.sent = {};

function save() {
  state.updated = new Date().toISOString();
  try { fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 1)); } catch (e) { console.error('state save failed:', e.message); }
}

async function getJSON(url, ms = 20000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  try {
    const r = await fetch(url, { signal: c.signal, headers: { 'user-agent': 'match-alerts/1.0' } });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}

function todayKey() { return new Date().toISOString().slice(0, 10); }

async function notify(title, message, priority = 3, tags = ['soccer']) {
  const day = todayKey();
  state.sent[day] = (state.sent[day] || 0) + 1;
  if (state.sent[day] > 80) { console.log('daily cap reached, skipping:', title); return; }
  try {
    const r = await fetch('https://ntfy.sh/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: TOPIC, title, message, priority, tags })
    });
    if (!r.ok) console.error('ntfy error', r.status, (await r.text()).slice(0, 200));
    else console.log('SENT |', title, '|', message);
  } catch (e) { console.error('ntfy failed:', e.message); }
}

function followed(g) {
  if (COMPS.includes(g.competitionId)) return true;
  if (!TEAMS.length) return false;
  return TEAMS.includes(g.homeCompetitor.id) || TEAMS.includes(g.awayCompetitor.id);
}

function line(g) {
  return `${g.homeCompetitor.name} ${g.homeCompetitor.score}-${g.awayCompetitor.score} ${g.awayCompetitor.name}`;
}

function goalKey(e) { return `${e.playerId}-${e.gameTime}-${e.competitorId}`; }

function membersOf(d) {
  const out = [];
  const push = (m) => { if (Array.isArray(m)) out.push(...m); };
  push(d.members);
  if (d.homeCompetitor) push(d.homeCompetitor.members);
  if (d.awayCompetitor) push(d.awayCompetitor.members);
  return out;
}

async function tick() {
  const j = await getJSON(API_GAMES);
  const games = j.games || [];
  const mine = games.filter(followed);
  const live = mine.filter(g => g.statusGroup === 3);
  const done = mine.filter(g => g.statusGroup === 4);

  for (const g of live) {
    const prev = state.games[g.id];
    const sig = `${g.homeCompetitor.score}-${g.awayCompetitor.score}`;
    const isFirst = !prev;

    // تفاصيل الماتش: الهدافين والكروت
    let d = null;
    try { d = (await getJSON(API_GAME(g.id))).game || null; } catch (e) { d = null; }

    if (!isFirst) {
      const goalEvents = d ? (d.events || []).filter(e => e.eventType && e.eventType.id === 1) : [];
      if (goalEvents.length) {
        const seenGoals = new Set(prev.goals || []);
        const fresh = goalEvents.filter(e => !seenGoals.has(goalKey(e)));
        if (fresh.length) {
          for (const e of fresh) {
            const m = membersOf(d).find(x => x.id === e.playerId);
            const who = (m && (m.name || m.shortName)) ? ` — ${m.name || m.shortName}` : '';
            const team = e.competitorId === g.homeCompetitor.id ? g.homeCompetitor.name : g.awayCompetitor.name;
            await notify(`هدف — ${team}`, `${e.gameTimeDisplay || ''} · ${line(g)} · ${g.competitionDisplayName}${who}`, 5, ['soccer', 'rotating_light']);
          }
        }
      } else if (prev.sig !== sig) {
        await notify(`هدف — ${line(g)}`, `${g.gameTimeDisplay || ''} · ${g.competitionDisplayName}`, 5, ['soccer', 'rotating_light']);
      }
      const prevStatus = prev.status || '';
      const nowStatus = g.statusText || '';
      if (nowStatus && nowStatus !== prevStatus) {
        const atHalf = nowStatus.includes('بين الشوطين') || nowStatus.includes('نهاية الشوط');
        const wasFirst = prevStatus.includes('الشوط الأول');
        const nowSecond = nowStatus.includes('الشوط الثاني');
        if (atHalf || (wasFirst && nowSecond)) {
          await notify(`نهاية الشوط الأول — ${line(g)}`, `${g.competitionDisplayName}`, 3, ['soccer', 'pause_button']);
        }
      }
    }

    // الكروت الحمراء
    if (d) {
      const reds = (d.events || []).filter(e => e.eventType && String(e.eventType.name || '').includes('حمراء'));
      const seen = new Set((prev && prev.reds) || []);
      for (const e of reds) {
        const key = `${e.playerId}-${e.gameTime}`;
        if (isFirst || seen.has(key)) continue;
        const m = membersOf(d).find(x => x.id === e.playerId);
        const team = e.competitorId === g.homeCompetitor.id ? g.homeCompetitor.name : g.awayCompetitor.name;
        await notify(`كارت أحمر — ${team}`, `${e.gameTimeDisplay || ''}${m ? ' · ' + (m.name || m.shortName) : ''} · ${line(g)}`, 4, ['soccer', 'red_square']);
        seen.add(key);
      }
      state.games[g.id] = {
        sig, status: g.statusText || '', reds: Array.from(seen),
        goals: (d.events || []).filter(e => e.eventType && e.eventType.id === 1).map(goalKey),
        name: `${g.homeCompetitor.name} × ${g.awayCompetitor.name}`, at: new Date().toISOString()
      };
    } else if (!isFirst) {
      state.games[g.id] = { ...prev, sig, status: g.statusText || '', at: new Date().toISOString() };
    } else {
      state.games[g.id] = { sig, status: g.statusText || '', reds: [], goals: d ? (d.events || []).filter(e => e.eventType && e.eventType.id === 1).map(goalKey) : [], name: `${g.homeCompetitor.name} × ${g.awayCompetitor.name}`, at: new Date().toISOString() };
    }
    save();
  }

  for (const g of done) {
    const prev = state.games[g.id];
    if (!prev) { state.games[g.id] = { sig: '', status: 'انتهت', reds: [], name: `${g.homeCompetitor.name} × ${g.awayCompetitor.name}`, at: new Date().toISOString() }; continue; }
    if (prev.status !== 'انتهت' && prev.status !== 'FT') {
      await notify(`نهاية الماتش — ${line(g)}`, `${g.competitionDisplayName}`, 4, ['soccer', 'checkered_flag']);
      state.games[g.id] = { ...prev, status: 'انتهت', sig: `${g.homeCompetitor.score}-${g.awayCompetitor.score}`, at: new Date().toISOString() };
      save();
    }
  }

  // نظافة: نحتفظ بماتشات آخر ١٤ ساعة بس، وسجل الرسايل آخر ٣ أيام
  const cutoff = Date.now() - 14 * 3600 * 1000;
  for (const [id, v] of Object.entries(state.games)) {
    if (v.at && new Date(v.at).getTime() < cutoff) delete state.games[id];
  }
  const keepDays = Object.keys(state.sent).sort().slice(-3);
  const trimmed = {};
  for (const k of keepDays) trimmed[k] = state.sent[k];
  state.sent = trimmed;
}

async function main() {
  if (TEST) {
    await notify('اختبار الإشعارات', 'لو وصلتك الرسالة دي، الإشعارات شغالة على تليفونك.', 5, ['white_check_mark']);
    save();
    return;
  }
  const end = Date.now() + RUN_MIN * 60000;
  let n = 0;
  while (Date.now() < end) {
    try { await tick(); n++; } catch (e) { console.error('tick failed:', e.message); }
    const left = end - Date.now();
    if (left <= 0) break;
    await new Promise(r => setTimeout(r, Math.min(TICK_MS, left)));
  }
  save();
  console.log(`done: ${n} ticks`);
}

main().catch(e => { console.error('fatal', e); process.exit(1); });
