#!/usr/bin/env node
/**
 * Rune Daily - daily content generator.
 *
 * Writes data/YYYY-MM-DD.json (5 prompts, 5 songs, 1 clip), data/anime.json (autocomplete list)
 * and data/index.json (list of available days).
 *
 *   node scripts/generate.mjs                     -> generates tomorrow (UTC)
 *   node scripts/generate.mjs --date 2026-12-01   -> generates a specific day
 *   node scripts/generate.mjs --days 3            -> generates tomorrow and the next 2 days
 *   node scripts/generate.mjs --force             -> overwrite an existing day
 *   node scripts/generate.mjs --mock              -> no network, canned data (for testing the pipeline)
 *
 * Needs: Node 20+, env ANTHROPIC_API_KEY (not needed with --mock). No npm packages.
 * Optional env: CLAUDE_MODEL (default claude-sonnet-5-5).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(ROOT, 'data');
const MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const args = process.argv.slice(2);
const flag = (n) => args.includes('--' + n);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const MOCK = flag('mock');
const FORCE = flag('force');
const log = (...a) => console.log('[generate]', ...a);

/* ---------- small utils ---------- */
function hash(s) { let h = 2166136261; for (const c of s) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619); } return h >>> 0; }
function rngFrom(seed) { let a = typeof seed === 'string' ? hash(seed) : seed >>> 0; return () => { a += 0x6D2B79F5; let t = a; t = Math.imul(t ^ t >>> 15, t | 1); t ^= t + Math.imul(t ^ t >>> 7, t | 61); return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function shuffle(arr, r) { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
const norm = (s) => String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isoDay = (d) => d.toISOString().slice(0, 10);
const addDays = (iso, n) => isoDay(new Date(Date.parse(iso + 'T00:00:00Z') + n * 864e5));

async function fetchJSON(url, init = {}, tries = 4) {
  let err;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { ...init, headers: { 'user-agent': 'RuneDaily/1.0 (daily anime game; github.com/emrezeynep0746-web/rune-daily)', accept: 'application/json', ...(init.headers || {}) }, signal: AbortSignal.timeout(url.includes('anthropic.com') ? 180000 : 30000) });
      if (res.ok) return await res.json();
      let body = ''; try { body = (await res.text()).replace(/\s+/g, ' ').slice(0, 120); } catch {}
      err = new Error(`HTTP ${res.status} for ${url.slice(0, 90)} ${body}`);
      if (res.status !== 429 && res.status < 500) break; // do not retry client errors
    } catch (e) { err = e; }
    await sleep(1500 * 2 ** i);
  }
  throw err;
}

async function readJSON(file, fallback) { try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; } }
async function writeJSON(file, obj) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(obj, null, 1) + '\n'); }

/* ---------- AniList (anime pool, titles, genres, studios) ---------- */
const ANILIST = 'https://graphql.anilist.co';
const POOL_QUERY = `query($page:Int){Page(page:$page,perPage:50){media(type:ANIME,sort:POPULARITY_DESC,format_in:[TV,MOVIE]){
  id idMal title{romaji english} synonyms seasonYear genres format description(asHtml:false) studios(isMain:true){nodes{name}}}}}`;

async function loadPool() {
  if (MOCK) return MOCK_POOL;
  const cache = path.join(DATA, 'pool.json');
  const cached = await readJSON(cache, null);
  if (cached && Date.now() - cached.at < 14 * 864e5 && cached.items?.length > 200 && 'mal' in cached.items[0]) return cached.items;
  const items = [];
  for (let page = 1; page <= 8; page++) {
    const j = await fetchJSON(ANILIST, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: POOL_QUERY, variables: { page } }) });
    for (const m of j.data.Page.media) {
      const name = m.title.english || m.title.romaji;
      if (!name) continue;
      items.push({
        id: m.id, mal: m.idMal || 0, name, romaji: m.title.romaji || name, english: m.title.english || '',
        syn: (m.synonyms || []).filter((s) => /^[\x20-\x7e]+$/.test(s)).slice(0, 4),
        year: m.seasonYear || 0, genres: (m.genres || []).slice(0, 2), format: m.format,
        studio: m.studios?.nodes?.[0]?.name || '', desc: (m.description || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 700),
      });
    }
    await sleep(700);
  }
  await writeJSON(cache, { at: Date.now(), items });
  return items;
}

/* ---------- AnimeThemes (OP/ED songs + files) ---------- */
const THEMES = 'https://api.animethemes.moe/api/anime';
const INCLUDE = 'resources,animethemes.song.artists,animethemes.animethemeentries.videos.audio';

function pickVideo(theme) {
  const vids = [];
  for (const e of theme.animethemeentries || []) { if (e.nsfw || e.spoiler) continue; for (const v of e.videos || []) if (v.link) vids.push(v); }
  if (!vids.length) return null;
  vids.sort((a, b) => (b.nc ? 1 : 0) - (a.nc ? 1 : 0) || Math.abs((a.resolution || 720) - 720) - Math.abs((b.resolution || 720) - 720));
  return vids[0];
}

async function findThemes(item) {
  if (MOCK) return mockThemes(item);
  const url = `${THEMES}?q=${encodeURIComponent(item.romaji)}&include=${INCLUDE}&page[size]=6`;
  const j = await fetchJSON(url);
  const list = j.anime || j.data || [];
  const hit = list.find((a) => (a.resources || []).some((r) => String(r.site).toLowerCase() === 'anilist' && String(r.external_id) === String(item.id)));
  if (!hit) return null;
  return hit.animethemes || [];
}

function toSong(item, theme, r) {
  const video = pickVideo(theme);
  if (!video || !theme.song?.title) return null;
  const audio = video.audio?.link || '';
  if (!audio && !video.link) return null;
  const s = Math.floor(22 + r() * 22);
  return {
    aid: item.id, a: item.name, alt: [...new Set([item.romaji, item.english, ...item.syn].filter((x) => x && x !== item.name))],
    t: theme.song.title, by: (theme.song.artists || []).map((x) => x.name).join(', ') || 'Unknown artist',
    type: theme.type === 'ED' ? 'ED' : theme.type === 'OP' ? 'OP' : 'Insert',
    y: item.year, st: item.studio || 'Unknown studio', ge: item.genres.join(' / ') || 'Anime',
    audio, video: video.link, s, e: s + 20,
  };
}

/* ---------- Fallback when AnimeThemes is down: Jikan (MyAnimeList) theme list + iTunes 30 s previews ---------- */
const stripJP = (x) => String(x).replace(/\s*\([^)]*[^\x00-\x7F][^)]*\)/g, '').replace(/[^\x00-\x7F]+/g, ' ').replace(/\s+/g, ' ').trim();
const stripVersion = (x) => String(x).replace(/\s*[\(\[].*?[\)\]]/g, '').replace(/\s*-\s*(tv|anime|opening|ending|from|short).*$/i, '').trim();

function parseTheme(str, type) {
  const m = String(str).match(/"(.+?)"\s+by\s+(.+?)(?:\s*\((?:eps?|ep)\b[^)]*\))?\s*$/i);
  if (!m) return null;
  const title = stripJP(m[1]), artist = stripJP(m[2]);
  return title && artist ? { type, title, artist } : null;
}
async function jikanThemes(item) {
  if (!item.mal) return [];
  const j = await fetchJSON(`https://api.jikan.moe/v4/anime/${item.mal}/themes`, {}, 2);
  const out = [];
  for (const x of j.data?.openings || []) { const t = parseTheme(x, 'OP'); if (t) out.push(t); }
  for (const x of j.data?.endings || []) { const t = parseTheme(x, 'ED'); if (t) out.push(t); }
  return out;
}
// Only used when Jikan cannot be reached. The song is still verified against iTunes (title and artist must match).
async function claudeThemes(item) {
  const txt = await claude(`Name the single most famous opening or ending theme song of the anime "${item.name}" (${item.year}). Reply with exactly one line: TYPE | Song title (romanized, as on streaming services) | Artist. TYPE is OP or ED. If you are not sure, reply only: UNKNOWN`, 120);
  const m = txt.match(/^\s*(OP|ED)\s*\|\s*(.+?)\s*\|\s*(.+?)\s*$/m);
  return m ? [{ type: m[1], title: m[2], artist: m[3] }] : [];
}

let lastItunes = 0;
async function itunesPreview(title, artist) {
  const wanted = norm(stripVersion(title));
  const aTok = norm(artist).split(' ').filter((w) => w.length > 2);
  if (!wanted || !aTok.length) return null;
  const wait = 3500 - (Date.now() - lastItunes); // Apple allows about 20 searches a minute
  if (wait > 0) await sleep(wait);
  lastItunes = Date.now();
  let j;
  try { j = await fetchJSON(`https://itunes.apple.com/search?term=${encodeURIComponent(title + ' ' + artist)}&entity=song&limit=10&country=us`, {}, 2); } catch (e) { log('iTunes failed -', e.message); return null; }
  const bad = /karaoke|instrumental|cover|tribute|lullaby|piano|8-bit|music box|made famous/i;
  const cands = (j.results || []).filter((r) => r.previewUrl && !bad.test(r.trackName + ' ' + (r.collectionName || ''))).map((r) => ({ r, t: norm(stripVersion(r.trackName)), a: norm(r.artistName) }));
  const okA = (c) => aTok.some((w) => c.a.includes(w));
  const hit = cands.find((c) => c.t === wanted && okA(c)) || cands.find((c) => c.t.length >= 4 && (c.t.includes(wanted) || wanted.includes(c.t)) && okA(c));
  return hit ? { audio: hit.r.previewUrl, t: hit.r.trackName } : null;
}


// YouTube (optional): finds an embeddable video for a song so the Song Riddle can show the opening itself.
async function youtubeVideo(item, t) {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) return [];
  const q = `${item.name} ${t.type === 'ED' ? 'ending' : 'opening'} ${t.title} ${t.artist || ''} NCOP creditless`;
  let j;
  try { j = await fetchJSON(`https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&videoSyndicated=true&maxResults=10&q=${encodeURIComponent(q)}&key=${key}`, {}, 2); }
  catch (e) { log('YouTube search failed -', e.message); return []; }
  const want = norm(item.name).split(' ').filter((w) => w.length > 2);
  // Some owners still block embedding (player error 150), so keep several candidates; the site tries them in order.
  return (j.items || []).filter((v) => { const n = norm(v.snippet.title + ' ' + v.snippet.channelTitle); return want.some((w) => n.includes(w)) && !/reaction|cover|lyrics?|letra|subt|sub esp|romaji|full ver|1 hour|loop|amv|piano/i.test(v.snippet.title); }).map((v) => v.id.videoId).slice(0, 6);
}

// Clip riddle: an official trailer/PV of the anime (several embeddable candidates, the site tries them in order).
async function youtubeTrailer(item) {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) return [];
  const q = `${item.name} anime official trailer PV`;
  let j;
  try { j = await fetchJSON(`https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&videoSyndicated=true&videoDuration=short&maxResults=10&q=${encodeURIComponent(q)}&key=${key}`, {}, 2); }
  catch (e) { log('YouTube trailer search failed -', e.message); return []; }
  const want = norm(item.name).split(' ').filter((w) => w.length > 2);
  return (j.items || []).filter((v) => { const n = norm(v.snippet.title + ' ' + v.snippet.channelTitle); return want.some((w) => n.includes(w)) && /trailer|pv|promo|teaser|official/i.test(v.snippet.title) && !/reaction|review|amv|fan|cover|explained|top \d/i.test(v.snippet.title); }).map((v) => v.id.videoId).slice(0, 6);
}

async function fallbackSongs(order, r, used, songs, need) {
  log('AnimeThemes unavailable: using Jikan + iTunes previews for songs');
  let tried = 0;
  for (const item of order) {
    if (songs.length >= need || tried >= 40) break;
    if (used.has(item.id) || !item.mal || item.format === 'MOVIE') continue;
    tried++;
    let themes = [];
    try { themes = await jikanThemes(item); await sleep(450); }
    catch (e) {
      log('Jikan failed for', item.name, '-', e.message);
      try { themes = await claudeThemes(item); } catch (e2) { log('Claude theme lookup failed -', e2.message); }
    }
    for (const t of shuffle(themes, r).slice(0, 2)) {
      const pv = await itunesPreview(t.title, t.artist);
      if (!pv) continue;
      songs.push({
        aid: item.id, a: item.name, alt: [...new Set([item.romaji, item.english, ...item.syn].filter((x) => x && x !== item.name))],
        t: t.title, by: t.artist, type: t.type, y: item.year, st: item.studio || 'Unknown studio', ge: item.genres.join(' / ') || 'Anime',
        audio: pv.audio, video: '', s: 0, e: 20,
      });
      const yts = await youtubeVideo(item, t), yt = yts[0]; if (yt) { Object.assign(songs[songs.length - 1], { yt, ytAlt: yts.slice(1), s: 25, e: 45 }); }
      used.add(item.id); log('song (preview' + (yt ? ' + YouTube' : '') + '):', item.name, '-', t.title);
      break;
    }
  }
}

/* ---------- Claude API (prompts + clip clues) ---------- */
async function claude(text, maxTokens = 4000) {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');
  const j = await fetchJSON('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: Math.max(maxTokens, 3000), messages: [{ role: 'user', content: text }] }),
  }, 3);
  const out = (j.content || []).map((c) => c.text || '').join('');
  if (!out.trim()) log(`empty Claude reply: stop_reason=${j.stop_reason} blocks=${(j.content || []).map((c) => c.type).join(',') || 'none'} usage=${JSON.stringify(j.usage || {})}`);
  return out;
}
function extractJSON(txt) {
  const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
  if (a < 0 || b < 0) throw new Error('no JSON in model reply');
  return JSON.parse(txt.slice(a, b + 1));
}

// Plain-text format (robust against quotes): "### question" then lines "<points> | Answer|alias".
function parsePromptText(txt) {
  const prompts = []; let cur = null;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('###')) { cur = { q: line.replace(/^#+\s*/, '').trim(), a: [] }; prompts.push(cur); continue; }
    const m = cur && line.match(/^[-*\s]*(\d{2,3})\s*[|:]\s*(.+)$/);
    if (m) cur.a.push([m[2].trim(), Number(m[1])]);
  }
  return { prompts };
}
const promptsToText = (list) => list.map((p) => `### ${p.q}\n${p.a.map(([n, pts]) => `${pts} | ${n}`).join('\n')}`).join('\n\n');

const TIER = new Set([10, 30, 60, 100]);
function validatePrompts(obj) {
  const out = [];
  for (const p of obj.prompts || []) {
    if (typeof p.q !== 'string' || p.q.length < 12 || p.q.length > 120) continue;
    const seen = new Set(), a = [];
    for (const [name, pts] of p.a || []) {
      if (typeof name !== 'string' || !TIER.has(pts)) continue;
      const key = norm(name.split('|')[0]);
      if (!key || seen.has(key)) continue;
      seen.add(key); a.push([name.trim(), pts]);
    }
    const tiers = new Set(a.map((x) => x[1]));
    if (a.length >= 8 && tiers.size >= 3) out.push({ q: p.q.trim(), a });
  }
  return out;
}

async function genPrompts(recent, r) {
  if (MOCK) return MOCK_PROMPTS;
  const topics = shuffle(['characters', 'villains', 'anime series by genre', 'anime movies', 'abilities and powers', 'studios and creators', 'food and places in anime', 'sports anime', 'mecha and sci-fi', 'fantasy and isekai', 'school life and romance', 'animals and mascots', 'theme songs and music', 'iconic catchphrases or objects'], r).slice(0, 7);
  const base = `You write the daily open-ended prompts for an anime guessing game similar to Krillion. Players type any valid answer and score by how rare it is.
Write exactly 7 NEW prompts, one for each of these themes (the 5 best will be used): ${topics.join('; ')}.
Rules:
- Each prompt is a short English instruction such as "Name an anime character with blue hair" or "Name an anime set in space". Many valid answers must exist.
- Every listed answer MUST be clearly and verifiably correct for the prompt. Prefer well-known anime. If unsure, leave the answer out.
- Give 25 to 30 answers per prompt (the more correct ones the better), spread over rarity tiers: 10 = very common answers people type first, 30 = known, 60 = rare, 100 = very obscure but still correct. Use at least 3 tiers.
- Use "|" inside a single string for accepted spellings/aliases, e.g. "Goku|Son Goku". Do not repeat the same answer.
- Do not reuse these recent prompts or close variations: ${recent.slice(0, 80).map((q) => JSON.stringify(q)).join(', ') || 'none'}
Reply in plain text only (no JSON). For each prompt write one line "### <the prompt>", then one line per answer as "<points> | <answer>" where points is 10, 30, 60 or 100. Example:
### Name an anime character with blue hair
10 | Rem
30 | Kaito Kid|Kid
100 | Mizore Shirayuki`;
  let best = [];
  for (let i = 0; i < 3 && best.length < 5; i++) {
    try {
      const raw = await claude(base, 16000);
      const parsed = parsePromptText(raw);
      const gen = validatePrompts(parsed);
      if (gen.length < 5) log(`parsed ${parsed.prompts.length} prompts from ${raw.length} chars; shape: ${parsed.prompts.map((p) => p.q.length + 'ch/' + p.a.length + 'a/' + new Set(p.a.map((x) => x[1])).size + 't').join(' ')}; start: ${JSON.stringify(raw.slice(0, 160))}`);
      log(`prompts attempt ${i + 1}: ${gen.length} valid before fact check`);
      if (gen.length < 5) { continue; }
      // second pass: fact check
      const check = await claude(`You are a strict fact checker for an anime trivia game. For each prompt below, delete every answer that does NOT clearly satisfy the prompt, and fix a rarity tier only if it is obviously wrong (10 common, 30 known, 60 rare, 100 obscure). Do not add new answers. Keep exactly the same plain-text format (a ### prompt line, then one "<points> | <answer>" line per answer) and the same prompts.\n\n${promptsToText(gen)}\n\nReply with that plain text only.`, 16000);
      const fixed = validatePrompts(parsePromptText(check));
      log(`prompts attempt ${i + 1}: ${fixed.length} valid after fact check`);
      if (fixed.length > best.length) best = fixed;
    } catch (e) { log('prompt attempt failed:', e.message); }
  }
  if (best.length < 5) throw new Error(`could only build ${best.length}/5 valid prompts`);
  return best.slice(0, 5);
}

async function genClues(item) {
  if (MOCK) return MOCK_CLUES;
  const title = norm(item.name), alts = [item.romaji, ...item.syn].map(norm);
  const txt = await claude(`Write 5 clues for a daily "guess the anime" game. The anime is "${item.name}" (${item.year}, ${item.studio}). Synopsis for reference: ${item.desc}
Clues go from vague to obvious. Each is one short English sentence. Clues 1-4 must not contain the title, character names or other direct giveaways; clue 5 may name a main character. Only state facts you are sure about.
Reply JSON only: {"clues":["...","...","...","...","..."]}`, 4000);
  const clues = (extractJSON(txt).clues || []).map(String);
  if (clues.length !== 5) throw new Error('need 5 clues');
  for (const c of clues.slice(0, 4)) { const n = norm(c); if ([title, ...alts].some((t) => t.length > 3 && n.includes(t))) throw new Error('clue leaks the title'); }
  return clues;
}


/* ---------- characters (Guess the Character game) ---------- */
const CHAR_QUERY = `query($page:Int){Page(page:$page,perPage:50){characters(sort:FAVOURITES_DESC){id name{full first last alternative} image{large}
  media(type:ANIME,sort:POPULARITY_DESC,perPage:1){nodes{id title{romaji english} synonyms seasonYear}}}}}`;

// Well-known but not the very easiest: AniList favourites rank ~60-800, from anime that started in 2003 or later.
async function loadChars() {
  const cache = path.join(DATA, 'chars.json');
  const cached = await readJSON(cache, null);
  if (cached && Date.now() - cached.at < 14 * 864e5 && cached.items?.length > 150) return cached.items;
  const items = [];
  for (let page = 2; page <= 16; page++) {
    let j;
    try { j = await fetchJSON(ANILIST, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: CHAR_QUERY, variables: { page } }) }, 3); }
    catch (e) { log('characters page', page, 'failed -', e.message); await sleep(2000); continue; }
    for (const c of j.data.Page.characters) {
      const m = c.media?.nodes?.[0];
      if (!m || !c.image?.large || /noimage|default/i.test(c.image.large) || !c.name?.full) continue;
      if ((m.seasonYear || 0) < 2003) continue;
      const names = [...new Set([c.name.full, c.name.first, c.name.last, ...(c.name.alternative || [])].filter((x) => x && x.length >= 2))];
      const raw = m.title.english || m.title.romaji, a = raw.replace(/\s*\((TV|\d{4})\)\s*$/i, '');
      items.push({ id: c.id, n: c.name.full, names, img: c.image.large, aid: m.id, a, altA: [...new Set([raw, m.title.romaji, m.title.english, ...(m.synonyms || [])].filter((x) => x && x !== a))], y: m.seasonYear });
    }
    await sleep(900);
  }
  if (items.length < 150) throw new Error('only ' + items.length + ' usable characters');
  await writeJSON(cache, { at: Date.now(), items });
  return items;
}
function pickChars(chars, hist, r) {
  const out = [], animes = new Set();
  for (const c of shuffle(chars.filter((x) => !hist.cids.has(x.id)), r)) {
    if (animes.has(c.aid)) continue;
    out.push(c); animes.add(c.aid); hist.cids.add(c.id);
    if (out.length >= 5) break;
  }
  return out;
}

/* ---------- history ---------- */
async function history() {
  const files = (await fs.readdir(DATA).catch(() => [])).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort().slice(-60);
  const qs = [], aids = new Set(), cids = new Set();
  for (const f of files) {
    const d = await readJSON(path.join(DATA, f), null); if (!d) continue;
    (d.prompts || []).forEach((p) => qs.push(p.q));
    (d.songs || []).forEach((s) => s.aid && aids.add(s.aid));
    if (d.clip?.aid) aids.add(d.clip.aid);
    (d.chars || []).forEach((c) => c.id && cids.add(c.id));
  }
  return { qs: qs.reverse(), aids, cids };
}

/* ---------- one day ---------- */
async function buildDay(date, pool, hist) {
  const r = rngFrom('rune:' + date);
  const prompts = []; // the Daily Prompts game was replaced by Guess the Character
  const chars = pickChars(CHARS, hist, r);

  const order = shuffle(pool.filter((a) => !hist.aids.has(a.id)), r);
  let themeFails = 0;
  const songs = [], used = new Set();
  let clip = null;
  for (const item of order) {
    if (songs.length >= 5 && clip) break;
    if (used.has(item.id)) continue;
    let themes;
    try { themes = await findThemes(item); themeFails = 0; } catch (e) { log('AnimeThemes failed for', item.name, '-', e.message); if (++themeFails >= 3) { log('AnimeThemes unreachable, skipping songs and clip for today'); break; } continue; }
    if (!themes?.length) continue;
    await sleep(MOCK ? 0 : 600);
    if (songs.length < 5) {
      const t = shuffle(themes.filter((x) => x.type === 'OP' || x.type === 'ED'), r)[0];
      const s = t && toSong(item, t, r);
      if (s?.audio) { songs.push(s); used.add(item.id); log('song:', item.name, '-', s.t); continue; }
    } else if (!clip) {
      const t = shuffle(themes.filter((x) => x.type === 'OP'), r)[0] || themes[0];
      const v = t && pickVideo(t);
      if (!v) continue;
      try {
        const clues = await genClues(item);
        const s = Math.floor(8 + r() * 60);
        clip = { aid: item.id, a: item.name, alt: [...new Set([item.romaji, item.english, ...item.syn].filter((x) => x && x !== item.name))], video: v.link, s, e: s + 14, clues };
        used.add(item.id); log('clip:', item.name);
      } catch (e) { log('clues failed for', item.name, '-', e.message); }
    }
  }
  if (songs.length < 5 && !MOCK) await fallbackSongs(order, r, used, songs, 5);
  if (!clip && !MOCK) {
    // No video source: fall back to a text-only clue riddle so the Clip game is still new every day.
    for (const item of order.filter((x) => !used.has(x.id)).slice(0, 8)) {
      try {
        const clues = await genClues(item);
        const yts = await youtubeTrailer(item), st = Math.floor(12 + r() * 30);
        clip = { aid: item.id, a: item.name, alt: [...new Set([item.romaji, item.english, ...item.syn].filter((x) => x && x !== item.name))], video: '', s: yts.length ? st : 0, e: yts.length ? st + 15 : 0, clues };
        if (yts.length) Object.assign(clip, { yt: yts[0], ytAlt: yts.slice(1) });
        used.add(item.id); log('clip (' + (yts.length ? 'trailer' : 'text clues') + '):', item.name); break;
      } catch (e) { log('clues failed for', item.name, '-', e.message); }
    }
  }
  const okSongs = songs.length >= 5;
  if (!okSongs) log(`WARNING: only ${songs.length}/5 songs found - writing day without songs (site uses its built-in list)`);
  if (!clip) log('WARNING: no clip found - writing day without clip (site uses its built-in list)');
  if (okSongs) for (const s of songs) hist.aids.add(s.aid); if (clip) hist.aids.add(clip.aid); prompts.forEach((p) => hist.qs.unshift(p.q));
  const out = { date, generated: new Date().toISOString(), model: MOCK ? 'mock' : MODEL, prompts, chars };
  if (okSongs) out.songs = songs;
  if (clip) out.clip = clip;
  return out;
}

/* ---------- main ---------- */
let CHARS = [];
async function main() {
  await fs.mkdir(DATA, { recursive: true });
  const first = opt('date', addDays(isoDay(new Date()), 1));
  const count = Number(opt('days', 1));
  const pool = await loadPool();
  log('anime pool:', pool.length);
  CHARS = await loadChars();
  log('character pool:', CHARS.length);
  // autocomplete list: english + romaji + synonyms, de-duplicated
  const names = new Map();
  for (const a of pool) for (const n of [a.name, a.romaji, a.english, ...a.syn]) if (n && !names.has(norm(n))) names.set(norm(n), n);
  await writeJSON(path.join(DATA, 'anime.json'), { names: [...names.values()].sort((x, y) => x.localeCompare(y)) });

  const hist = await history();
  let ok = 0, failed = [];
  for (let i = 0; i < count; i++) {
    const date = addDays(first, i), file = path.join(DATA, date + '.json');
    const have = !FORCE && (await readJSON(file, null));
    if (have && process.env.YOUTUBE_API_KEY && !MOCK && (have.songs || []).some((x) => !x.video && !x.ytAlt)) { // existing day: add/refresh YouTube candidates
      let n = 0;
      for (const sg of have.songs) {
        if (sg.video || sg.ytAlt) continue;
        const yts = await youtubeVideo({ name: sg.a }, { type: sg.type, title: sg.t, artist: sg.by });
        if (yts.length) { Object.assign(sg, { yt: yts[0], ytAlt: yts.slice(1), s: 25, e: 45 }); n++; }
        await sleep(300);
      }
      if (n) { await writeJSON(file, have); log(date, 'added YouTube candidates to', n, 'songs'); }
    }
    if (have && !have.chars?.length && !MOCK) { have.chars = pickChars(CHARS, hist, rngFrom('chars:' + date)); await writeJSON(file, have); log(date, 'added', have.chars.length, 'characters'); }
    if (have?.clip && !have.clip.yt && !have.clip.video && !MOCK) {
      const yts = await youtubeTrailer({ name: have.clip.a }), st = 12 + (rngFrom('clipstart:' + date)() * 30 | 0);
      if (yts.length) { Object.assign(have.clip, { yt: yts[0], ytAlt: yts.slice(1), s: st, e: st + 15 }); await writeJSON(file, have); log(date, 'added trailer to clip:', have.clip.a); }
    }
    if (have && !have.clip && !MOCK) { // existing day without a clip: add only a text-clue clip, keep everything else
      const usedIds = new Set([...(have.songs || []).map((x) => x.aid)]);
      for (const item of shuffle(pool.filter((a) => !hist.aids.has(a.id) && !usedIds.has(a.id)), rngFrom("clip:" + date)).slice(0, 8)) {
        try { const clues = await genClues(item); have.clip = { aid: item.id, a: item.name, alt: [...new Set([item.romaji, item.english, ...item.syn].filter((x) => x && x !== item.name))], video: '', s: 0, e: 0, clues }; { const yts = await youtubeTrailer(item), st = 12 + (rngFrom('clipstart:' + date)() * 30 | 0); if (yts.length) Object.assign(have.clip, { yt: yts[0], ytAlt: yts.slice(1), s: st, e: st + 15 }); } hist.aids.add(item.id); await writeJSON(file, have); log(date, 'added text clip:', item.name); break; } catch (e) { log('clues failed for', item.name, '-', e.message); }
      }
      continue;
    }
    if (have) { log(date, 'exists, skipping (use --force)'); continue; }
    try { await writeJSON(file, await buildDay(date, pool, hist)); log('wrote', date); ok++; }
    catch (e) { log('FAILED', date, '-', e.message); failed.push(date); }
  }
  const days = (await fs.readdir(DATA)).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).map((f) => f.slice(0, 10)).sort();
  await writeJSON(path.join(DATA, 'index.json'), { days });
  log(`done: ${ok} written, ${failed.length} failed`);
  if (failed.length) process.exit(1);
}

/* ---------- mock data for --mock ---------- */
const MOCK_POOL = Array.from({ length: 40 }, (_, i) => ({ id: 1000 + i, name: 'Mock Anime ' + (i + 1), romaji: 'Mokku Anime ' + (i + 1), english: 'Mock Anime ' + (i + 1), syn: [], year: 2000 + (i % 24), genres: ['Action', 'Fantasy'], format: 'TV', studio: 'Mock Studio', desc: 'A mock series used for testing.' }));
function mockThemes(item) {
  return [{ type: 'OP', slug: 'OP1', song: { title: 'Mock Song ' + item.id, artists: [{ name: 'Mock Artist' }] }, animethemeentries: [{ videos: [{ link: `https://v.animethemes.moe/mock-${item.id}-OP1.webm`, resolution: 720, nc: true, audio: { link: `https://a.animethemes.moe/mock-${item.id}-OP1.ogg` } }] }] }];
}
const MOCK_PROMPTS = Array.from({ length: 5 }, (_, i) => ({ q: 'Name a mock thing number ' + (i + 1), a: Array.from({ length: 10 }, (_, k) => ['Answer ' + k, [10, 10, 30, 30, 60, 100][k % 6]]) }));
const MOCK_CLUES = ['Clue one is very vague.', 'Clue two adds a little.', 'Clue three adds more.', 'Clue four is quite helpful.', 'Clue five almost gives it away.'];

main().catch((e) => { console.error('[generate] fatal:', e.message); process.exit(1); });
