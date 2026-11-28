// Confession booth server: serves the booth page, hands out questions,
// and writes the uploaded video chunks + session metadata to disk.
// Zero dependencies, so it runs anywhere Node 20+ is installed.
//
// It runs in one of two modes, set by `mode` in config.json or BOOTH_MODE:
// - "booth": one computer at a party, with no codes. Anyone who can reach it can use it,
//   which with the default host of 127.0.0.1 means only that computer.
// - "online": a website guests open on their own phones and laptops, behind an HTTPS
//   reverse proxy. Guests need the guest code and the settings need the organiser's.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { fillBirthday, knownLanguages, typeset } from './public/strings.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(ROOT, 'public');
// On a server, the files the settings page edits, the access codes and the recordings
// live in their own folder, BOOTH_DATA_DIR, so updating the code never touches them.
// A new data folder starts with a copy of this folder's config.json and questions.txt.
const DATA_DIR = path.resolve(process.env.BOOTH_DATA_DIR || ROOT);
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const QUESTIONS_PATH = path.join(DATA_DIR, 'questions.txt');
const ACCESS_PATH = path.join(DATA_DIR, 'access.json');
const SEEDED_FILES = ['config.json', 'questions.txt'];

const MODES = ['booth', 'online'];

const DEFAULTS = {
  birthdayName: 'Mae',
  // The languages guests can pick from, in the order of the columns in questions.txt.
  // The first is the default. Each needs its text in public/strings.js.
  languages: ['fr', 'en'],
  questionMix: { funny: 3, cute: 1, last: 1 }, // questions per guest from each [section] of questions.txt
  maxSecondsPerQuestion: 90,
  countdownSeconds: 3,
  thankYouSeconds: 10,
  videoBitsPerSecond: 2_500_000,
  cameraName: '',
  microphoneName: '',
  host: '127.0.0.1',
  port: 3000,
  recordingsDir: 'recordings',
};

// What the settings page may change. host, port and recordingsDir need a restart,
// so they stay config.json-only.
const EDITABLE_NUMBERS = {
  maxSecondsPerQuestion: [5, 600],
  countdownSeconds: [0, 10],
  thankYouSeconds: [0, 60],
  videoBitsPerSecond: [500_000, 20_000_000],
};
const EDITABLE_TEXT = { birthdayName: 60, cameraName: 200, microphoneName: 200 };
const EDITABLE_SECTIONS = ['funny', 'cute', 'last']; // questionMix counts, 0 to MAX_PER_SECTION each
const MAX_PER_SECTION = 100;

const PAGES = { '/settings': '/settings.html' };
// Who may open each page in online mode. Everything else in public/ (styles, scripts,
// fonts) is open, as there's nothing private in it.
const PAGE_ROLES = { '/index.html': 'guest', '/settings.html': 'admin' };
const ACCESS_PAGE = '/access.html';

const MAX_CHUNK_BYTES = 64 * 1024 * 1024;
const MAX_JSON_BYTES = 64 * 1024;
const END_REASONS = new Set(['next', 'timer', 'escape']);
const SESSION_STATUSES = new Set(['completed', 'ended-early']);
// A session that hears nothing from its guest for this long is closed as "abandoned",
// so the clips of someone who shut the tab mid-session still reach index.csv.
const SESSION_IDLE_MS = 10 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 1000;

// Access codes, for online mode. Guests open a link with the guest code in it
// (/?code=...) or type the code in, and get a cookie signed with the code, so changing
// a code in access.json (and restarting) signs out everyone who used the old one.
// The organiser's code also opens the settings and the recordings.
const ACCESS_COOKIE = 'booth_access';
const ACCESS_COOKIE_DAYS = 120;
const ROLE_RANK = { guest: 1, admin: 2 }; // the organiser can do everything a guest can
const MIN_CODE_LENGTH = { guest: 6, admin: 10 }; // letters and digits, ignoring spaces and dashes
const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789'; // no 0/o or 1/l/i to mix up
const MAX_WRONG_CODES = 10; // per address, per WRONG_CODE_WINDOW_MS
const WRONG_CODE_WINDOW_MS = 15 * 60 * 1000;
const WRONG_CODE_DELAY_MS = 1000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
// New columns go at the end, so rows still line up with an index.csv started before they existed.
// question_all_languages is the whole line from questions.txt ("Français | English"),
// so sorting by it puts every language's answers to the same question together.
const CSV_COLUMNS = ['session_folder', 'name', 'question_number', 'question', 'file', 'duration_sec', 'ended_by', 'recorded_at', 'tagline', 'section', 'language', 'question_all_languages'];
const LANGUAGE_SEPARATOR = '|'; // between the languages on a line of questions.txt
const DEFAULT_SECTION = 'funny'; // for questions above the first [section] line
const LAST_SECTION = 'last'; // these always close the session

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
// What the organiser can download from the recordings folder.
const RECORDING_TYPES = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Config & questions (re-read per session so they can be edited mid-weekend) ---

let config = DEFAULTS;

function seedDataDir() {
  if (DATA_DIR === ROOT) return;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  for (const file of SEEDED_FILES) {
    const target = path.join(DATA_DIR, file);
    if (fs.existsSync(target)) continue;
    fs.copyFileSync(path.join(ROOT, file), target);
    console.log(`Copied ${file} to ${DATA_DIR}`);
  }
}

function loadConfig() {
  try {
    config = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
  } catch (err) {
    console.error(`config.json could not be read, keeping the previous settings: ${err.message}`);
  }
  return config;
}

// [[section, count], ...] from questionMix, ignoring counts that aren't whole numbers.
function questionMix(cfg) {
  return Object.entries(cfg.questionMix ?? {})
    .map(([section, count]) => [section.toLowerCase(), Number.isInteger(count) && count > 0 ? count : 0]);
}

// The languages in config.json that public/strings.js has text for.
function languagesOf(cfg) {
  const known = knownLanguages(cfg.languages);
  return known.length > 0 ? known : DEFAULTS.languages;
}

function clientSettings(cfg) {
  const {
    birthdayName, maxSecondsPerQuestion, countdownSeconds, thankYouSeconds,
    videoBitsPerSecond, cameraName, microphoneName,
  } = cfg;
  const mix = questionMix(cfg);
  const questionsPerSession = mix.reduce((total, [, count]) => total + count, 0);
  return {
    mode: MODE, birthdayName, languages: languagesOf(cfg), questionMix: Object.fromEntries(mix), questionsPerSession, maxSecondsPerQuestion,
    countdownSeconds, thankYouSeconds, videoBitsPerSecond, cameraName, microphoneName,
  };
}

// [{section, texts: {fr, en}}, ...], with {birthday} left in so the birthday person's
// filter can see it. Each line holds the question in each language, separated by |,
// in the order of `languages`. A language with nothing in its column doesn't get
// that question, so a line with no | is only asked in the first language.
function parseQuestions(text, languages) {
  let section = DEFAULT_SECTION;
  const questions = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const header = line.match(/^\[\s*(.+?)\s*\]$/);
    if (header) {
      section = header[1].toLowerCase();
      continue;
    }
    const columns = line.split(LANGUAGE_SEPARATOR).map((column) => column.trim());
    const texts = Object.fromEntries(languages.map((code, i) => [code, columns[i]]).filter(([, column]) => column));
    if (Object.keys(texts).length > 0) questions.push({ section, texts });
  }
  return questions;
}

function readQuestions(languages) {
  return parseQuestions(fs.readFileSync(QUESTIONS_PATH, 'utf8'), languages);
}

async function writeFileAtomic(target, text) {
  await fsp.writeFile(`${target}.tmp`, text);
  await fsp.rename(`${target}.tmp`, target);
}

function parseSettings(input) {
  const settings = {};
  for (const [key, [min, max]] of Object.entries(EDITABLE_NUMBERS)) {
    const value = input?.[key];
    if (!Number.isInteger(value) || value < min || value > max) {
      throw new HttpError(400, `${key} must be a whole number from ${min} to ${max}`);
    }
    settings[key] = value;
  }
  for (const [key, maxLength] of Object.entries(EDITABLE_TEXT)) {
    const value = input?.[key];
    if (typeof value !== 'string' || value.trim().length > maxLength) {
      throw new HttpError(400, `${key} must be text of up to ${maxLength} characters`);
    }
    settings[key] = value.trim();
  }
  if (!settings.birthdayName) throw new HttpError(400, 'birthdayName is required');
  settings.questionMix = {};
  for (const section of EDITABLE_SECTIONS) {
    const value = input?.questionMix?.[section];
    if (!Number.isInteger(value) || value < 0 || value > MAX_PER_SECTION) {
      throw new HttpError(400, `questionMix.${section} must be a whole number from 0 to ${MAX_PER_SECTION}`);
    }
    settings.questionMix[section] = value;
  }
  if (Object.values(settings.questionMix).every((count) => count === 0)) {
    throw new HttpError(400, 'Each guest needs at least one question');
  }
  return settings;
}

async function saveSettings(changes) {
  const current = loadConfig();
  // The settings page only has [funny], [cute] and [last], so keep any other
  // sections that were added to questionMix by hand.
  const mix = { ...Object.fromEntries(questionMix(current)), ...changes.questionMix };
  const updated = { ...current, ...changes, questionMix: mix };
  await writeFileAtomic(CONFIG_PATH, `${JSON.stringify(updated, null, 2)}\n`);
  config = updated;
  return updated;
}

function pickRandom(items, count) {
  const pool = [...items];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, count);
}

// True if anyone in the name box ("Sam & Jo", "Jo Murphy") is the birthday person.
function includesBirthdayPerson(name, birthdayName) {
  const target = slugify(birthdayName, 80);
  if (!target) return false;
  return name.split(/&|\+|,|\/|\band\b/i)
    .map((person) => slugify(person, 80))
    .some((person) => person === target || person.startsWith(`${target}-`));
}

// Follows questionMix: [last] questions close the session and the rest are
// shuffled together. Only questions with a version in the guest's language are
// asked, and the birthday person never gets one with {birthday} in it. A section
// that runs short is topped up from the other sections' leftovers (never from
// [last]), so every guest still gets the full count.
// Each question comes back as {section, text, byLanguage}: `text` in the guest's
// language, and `byLanguage` with every version, for the film.
function pickQuestions(cfg, name, language) {
  const languages = languagesOf(cfg);
  const mix = questionMix(cfg);
  let available = readQuestions(languages).filter((question) => question.texts[language]);
  for (const [section] of mix) {
    if (!available.some((question) => question.section === section)) {
      console.warn(`questions.txt has no [${section}] questions in "${language}", but questionMix asks for them`);
    }
  }
  if (includesBirthdayPerson(name, cfg.birthdayName)) {
    available = available.filter((question) => !question.texts[language].includes('{birthday}'));
  }

  const middle = [];
  const last = [];
  let shortfall = 0;
  for (const [section, count] of mix) {
    const chosen = pickRandom(available.filter((question) => question.section === section), count);
    (section === LAST_SECTION ? last : middle).push(...chosen);
    shortfall += count - chosen.length;
  }
  const leftovers = available.filter((question) => question.section !== LAST_SECTION && !middle.includes(question));
  middle.push(...pickRandom(leftovers, shortfall));

  const fill = (text, code) => typeset(fillBirthday(text, cfg.birthdayName, code), code);
  return [...pickRandom(middle, middle.length), ...last].map(({ section, texts }) => ({
    section,
    text: fill(texts[language], language),
    byLanguage: Object.fromEntries(Object.entries(texts).map(([code, text]) => [code, fill(text, code)])),
  }));
}

// "Français | English" in the order of `languages`, leaving a column empty where a
// language has no version, so each version stays in its own language's column.
function allLanguages(byLanguage, languages) {
  const columns = languages.map((code) => byLanguage[code] ?? '');
  while (columns.length > 1 && !columns.at(-1)) columns.pop();
  return columns.join(` ${LANGUAGE_SEPARATOR} `).trim();
}

// --- Naming helpers ---

function slugify(text, maxLength = 40) {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLength)
    .replace(/-+$/, '');
}

function localStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_` +
    `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

function extensionFor(mimeType) {
  if (/^video\/mp4\b/.test(mimeType)) return 'mp4';
  if (/^video\/webm\b/.test(mimeType)) return 'webm';
  if (/^video\/x-matroska\b/.test(mimeType)) return 'mkv';
  return null;
}

// --- Sessions ---

const sessions = new Map(); // sessionId -> { dir, dirName, data, chunkSeq, queue }
let indexQueue = Promise.resolve();

// Every disk write for a session goes through its queue, so chunk appends and
// session.json rewrites never interleave.
function enqueue(session, task) {
  const run = session.queue.then(task);
  session.queue = run.catch(() => {});
  return run;
}

function writeSessionFile(session) {
  return writeFileAtomic(path.join(session.dir, 'session.json'), JSON.stringify(session.data, null, 2));
}

async function createSessionDir(recordingsDir, name) {
  const base = `${localStamp()}_${slugify(name) || 'anonymous'}`;
  for (let attempt = 1; ; attempt++) {
    const dirName = attempt === 1 ? base : `${base}-${attempt}`;
    const dir = path.join(recordingsDir, dirName);
    try {
      await fsp.mkdir(dir);
      return { dir, dirName };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

function csvField(value) {
  return `"${String(value ?? '').replaceAll('"', '""')}"`;
}

function appendToIndex(recordingsDir, session) {
  const rows = session.data.clips
    .filter((clip) => clip.file)
    .map((clip) => [
      session.dirName, session.data.name, clip.index, clip.question, `${session.dirName}/${clip.file}`,
      clip.durationSec, clip.endedBy, clip.startedAt, session.data.tagline, clip.section,
      session.data.language, allLanguages(clip.questionByLanguage ?? {}, session.languages),
    ].map(csvField).join(','));
  if (rows.length === 0) return Promise.resolve();

  const indexPath = path.join(recordingsDir, 'index.csv');
  indexQueue = indexQueue.then(async () => {
    // The BOM makes Excel open the file as UTF-8, so accented names survive.
    const header = fs.existsSync(indexPath) ? '' : `\uFEFF${CSV_COLUMNS.join(',')}\n`;
    await fsp.appendFile(indexPath, `${header}${rows.join('\n')}\n`);
  }).catch((err) => console.error(`Could not update index.csv: ${err.message}`));
  return indexQueue;
}

// Closes a session: records how it ended, and adds its clips to index.csv.
async function finishSession(recordingsDir, sessionId, session, status) {
  sessions.delete(sessionId);
  await enqueue(session, async () => {
    session.data.endedAt = new Date().toISOString();
    session.data.status = status;
    await writeSessionFile(session);
  });
  await appendToIndex(recordingsDir, session);
  const recorded = session.data.clips.filter((clip) => clip.file).length;
  console.log(`Session ${status}: ${session.data.name} (${recorded} clip${recorded === 1 ? '' : 's'})`);
}

async function readSessionFile(dir) {
  try {
    return JSON.parse(await fsp.readFile(path.join(dir, 'session.json'), 'utf8'));
  } catch {
    return null;
  }
}

// Sessions that were still going when the server last stopped (a crash, or an update
// mid-session) are closed as "interrupted", so their clips still reach index.csv.
async function recoverInterruptedSessions(recordingsDir) {
  for (const entry of await fsp.readdir(recordingsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(recordingsDir, entry.name);
    const data = await readSessionFile(dir);
    if (data?.status !== 'in-progress') continue;
    const session = { dir, dirName: entry.name, data, queue: Promise.resolve(), languages: languagesOf(config) };
    const lastWrite = Math.max(...await Promise.all((await fsp.readdir(dir)).map(async (file) => (await fsp.stat(path.join(dir, file))).mtimeMs)));
    data.endedAt = new Date(lastWrite).toISOString();
    data.status = 'interrupted';
    await writeSessionFile(session);
    await appendToIndex(recordingsDir, session);
    console.log(`Session interrupted when the server stopped: ${data.name} -> ${entry.name}`);
  }
}

function getSession(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) throw new HttpError(404, 'Unknown or finished session');
  return session;
}

// --- Recordings, for the organiser to watch and download (scripts/pull.js) ---

// Every session, newest first, and every file there is to download. The folders of
// sessions that are still going are left out of the files, as they're still growing.
async function listRecordings(recordingsDir) {
  const active = new Set([...sessions.values()].map((session) => session.dirName));
  const list = [];
  const files = [];
  const isRecording = (name) => !name.startsWith('.') && Object.hasOwn(RECORDING_TYPES, path.extname(name).toLowerCase());
  const addFile = async (relative) => {
    const stat = await fsp.stat(path.join(recordingsDir, relative)).catch(() => null);
    if (stat?.isFile()) files.push({ path: relative, size: stat.size, modified: Math.round(stat.mtimeMs) });
  };

  for (const entry of await fsp.readdir(recordingsDir, { withFileTypes: true })) {
    if (entry.isFile() && isRecording(entry.name)) await addFile(entry.name);
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(recordingsDir, entry.name);
    const data = await readSessionFile(dir);
    if (!data) continue;
    const inProgress = active.has(entry.name);
    list.push({
      folder: entry.name,
      name: data.name,
      tagline: data.tagline,
      language: data.language,
      startedAt: data.startedAt,
      status: inProgress ? 'in-progress' : data.status,
      clips: (data.clips ?? []).filter((clip) => clip.file)
        .map(({ index, question, file, durationSec }) => ({ index, question, file, durationSec })),
    });
    if (inProgress) continue;
    for (const name of (await fsp.readdir(dir)).filter(isRecording)) await addFile(`${entry.name}/${name}`);
  }
  list.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  return { sessions: list, files };
}

// One file from the recordings folder, with byte ranges so a video can be scrubbed
// in the browser (Safari won't play one without them).
async function serveRecording(req, res, recordingsDir, encodedNames) {
  let names;
  try {
    names = encodedNames.map(decodeURIComponent);
  } catch {
    throw new HttpError(400, 'Bad path');
  }
  if (names.length > 2 || names.some((name) => name.startsWith('.') || /[\\/]/.test(name))) throw new HttpError(404, 'Not found');
  const filePath = path.join(recordingsDir, ...names);
  const type = RECORDING_TYPES[path.extname(filePath).toLowerCase()];
  const stat = type && await fsp.stat(filePath).catch(() => null);
  if (!stat?.isFile()) throw new HttpError(404, 'Not found');

  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache', 'Last-Modified': stat.mtime.toUTCString() };
  let start = 0;
  let end = stat.size - 1;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && (range[1] || range[2])) {
    start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
    if (range[1] && range[2]) end = Math.min(Number(range[2]), end);
    if (start > end) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` }).end();
      return;
    }
    headers['Content-Range'] = `bytes ${start}-${end}/${stat.size}`;
  }
  res.writeHead(headers['Content-Range'] ? 206 : 200, { ...headers, 'Content-Length': end - start + 1 });
  if (req.method === 'HEAD' || stat.size === 0) return res.end();
  fs.createReadStream(filePath, { start, end }).on('error', () => res.destroy()).pipe(res);
}

// --- Access codes (online mode) ---

const normalizeCode = (code) => String(code ?? '').toLowerCase().replace(/[\s-]+/g, '');

function generateCode(groups) {
  const group = () => Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
  return Array.from({ length: groups }, group).join('-');
}

// { guest, admin }, as written in access.json. A missing code is made up and saved,
// so a new server has working links from its first start.
function loadAccessCodes() {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(ACCESS_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`${ACCESS_PATH} could not be read: ${err.message}`);
  }
  const codes = {
    guest: String(saved.guestCode ?? '').trim() || generateCode(2),
    admin: String(saved.adminCode ?? '').trim() || generateCode(3),
  };
  if (codes.guest !== saved.guestCode || codes.admin !== saved.adminCode) {
    const updated = { ...saved, guestCode: codes.guest, adminCode: codes.admin };
    fs.writeFileSync(ACCESS_PATH, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
    console.log(`Saved the access codes to ${ACCESS_PATH}`);
  }
  for (const [role, minLength] of Object.entries(MIN_CODE_LENGTH)) {
    if (normalizeCode(codes[role]).length < minLength) {
      throw new Error(`${role}Code in ${ACCESS_PATH} needs at least ${minLength} letters or digits`);
    }
  }
  if (normalizeCode(codes.guest) === normalizeCode(codes.admin)) {
    throw new Error(`guestCode and adminCode in ${ACCESS_PATH} must be different`);
  }
  return codes;
}

// Compares hashes, so the time taken says nothing about how much of a code was right.
const digest = (text) => crypto.createHash('sha256').update(text).digest();
const sameText = (a, b) => crypto.timingSafeEqual(digest(a), digest(b));

function accessToken(role) {
  const signature = crypto.createHmac('sha256', normalizeCode(accessCodes[role]))
    .update(`booth-access:${role}`).digest('base64url');
  return `${role}.${signature}`;
}

// "guest", "admin", or null without a valid cookie. In booth mode everyone is the
// organiser, as anyone at the booth computer always was.
function roleOf(req) {
  if (!ONLINE) return 'admin';
  const token = String(req.headers.cookie ?? '').split(/;\s*/)
    .find((cookie) => cookie.startsWith(`${ACCESS_COOKIE}=`))?.slice(ACCESS_COOKIE.length + 1);
  const role = token?.split('.')[0];
  return Object.hasOwn(ROLE_RANK, role) && sameText(token, accessToken(role)) ? role : null;
}

const canAct = (role, needed) => (ROLE_RANK[role] ?? 0) >= ROLE_RANK[needed];

function requireRole(req, needed) {
  const role = roleOf(req);
  if (!role) throw new HttpError(401, 'This needs the code');
  if (!canAct(role, needed)) throw new HttpError(403, "This needs the organiser's code");
  return role;
}

// The guest's address, for counting wrong codes. A reverse proxy on this machine adds
// it to the end of X-Forwarded-For, which is only believed when the server listens on
// loopback, where nothing but that proxy can reach it.
function clientAddress(req) {
  const forwarded = TRUST_PROXY ? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() : '';
  return forwarded || req.socket.remoteAddress;
}

function isHttps(req) {
  return Boolean(req.socket.encrypted) || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
}

const wrongCodes = new Map(); // address -> { count, since }

// The role a code opens, or null. Each address gets MAX_WRONG_CODES tries per
// WRONG_CODE_WINDOW_MS, and each wrong one takes a second, so codes can't be guessed.
async function checkCode(req, code) {
  const address = clientAddress(req);
  const now = Date.now();
  let record = wrongCodes.get(address);
  if (record && now - record.since > WRONG_CODE_WINDOW_MS) record = null;
  if (record?.count >= MAX_WRONG_CODES) throw new HttpError(429, 'Too many wrong codes. Wait a few minutes, then try again');
  const given = normalizeCode(code);
  const role = ['admin', 'guest'].find((candidate) => sameText(given, normalizeCode(accessCodes[candidate])));
  if (role) return role;
  wrongCodes.set(address, { count: (record?.count ?? 0) + 1, since: record?.since ?? now });
  await sleep(WRONG_CODE_DELAY_MS);
  return null;
}

function accessCookie(req, role) {
  const secure = isHttps(req) ? '; Secure' : '';
  return `${ACCESS_COOKIE}=${accessToken(role)}; Path=/; Max-Age=${ACCESS_COOKIE_DAYS * 86400}; HttpOnly; SameSite=Lax${secure}`;
}

function getClipIndex(session, raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > session.data.clips.length) throw new HttpError(404, 'Unknown clip');
  return n - 1;
}

function parseTimestamp(value, field) {
  const time = Date.parse(value);
  if (typeof value !== 'string' || Number.isNaN(time)) throw new HttpError(400, `${field} must be an ISO timestamp`);
  return time;
}

// --- HTTP plumbing ---

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  try {
    return JSON.parse((await readBody(req, MAX_JSON_BYTES)).toString('utf8'));
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, 'Body must be valid JSON');
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function publicFile(pathname) {
  let relative;
  try {
    relative = decodeURIComponent(pathname);
  } catch {
    throw new HttpError(400, 'Bad path');
  }
  if (relative.endsWith('/')) relative += 'index.html';
  const filePath = path.join(PUBLIC_DIR, relative);
  if (!filePath.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'Not found');
  return filePath;
}

// Pages behind a code are never cached, so the back button can't show one after the
// code has changed.
async function serveStatic(req, res, filePath, { status = 200, cache = 'no-cache' } = {}) {
  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat?.isFile()) throw new HttpError(404, 'Not found');

  res.writeHead(status, {
    'Content-Type': STATIC_TYPES[path.extname(filePath)] ?? 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': cache,
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(filePath).pipe(res);
}

// Serves a page from public/. In online mode, the booth and the settings need a code:
// without it, the code page is shown in their place, at the same address, so it can
// reload into the page once the code is in. The check is on the file itself, so
// /index.html, //index.html and /%69ndex.html are all covered.
async function servePage(req, res, pathname) {
  const filePath = publicFile(PAGES[pathname] ?? pathname);
  const needed = ONLINE && PAGE_ROLES[`/${path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/').toLowerCase()}`];
  if (!needed) return serveStatic(req, res, filePath);
  if (canAct(roleOf(req), needed)) return serveStatic(req, res, filePath, { cache: 'no-store' });
  return serveStatic(req, res, publicFile(ACCESS_PAGE), { status: 401, cache: 'no-store' });
}

// --- API ---

async function handleApi(req, res, parts, url, recordingsDir) {
  const [resource, sessionId, sub, clipNumber, action] = parts;

  // POST /api/access  { code } -> { role }
  // Swaps a code for the cookie. It never lowers anyone's access, so the organiser
  // can open the guest link to try the booth and still get into the settings after.
  if (req.method === 'POST' && resource === 'access' && parts.length === 1) {
    if (!ONLINE) return sendJson(res, 200, { role: 'admin' });
    const { code } = await readJson(req);
    if (!normalizeCode(code)) throw new HttpError(400, 'Type the code');
    const role = await checkCode(req, code);
    if (!role) throw new HttpError(403, "That code didn't work");
    const current = roleOf(req);
    const kept = canAct(current, role) ? current : role;
    res.setHeader('Set-Cookie', accessCookie(req, kept));
    return sendJson(res, 200, { role: kept });
  }

  // GET /api/access -> { mode, guestCode }, for the guest link on the settings page.
  if (req.method === 'GET' && resource === 'access' && parts.length === 1) {
    requireRole(req, 'admin');
    return sendJson(res, 200, { mode: MODE, guestCode: ONLINE ? accessCodes.guest : null });
  }

  // GET /api/settings
  if (req.method === 'GET' && resource === 'settings' && parts.length === 1) {
    requireRole(req, 'guest');
    return sendJson(res, 200, clientSettings(loadConfig()));
  }

  // Changes use PUT, which a page on another site can only send after a CORS
  // preflight. This server never answers one, so only the booth's own pages can save.

  // PUT /api/settings  { birthdayName, questionMix: {funny, cute, last}, ..., cameraName, microphoneName }
  if (req.method === 'PUT' && resource === 'settings' && parts.length === 1) {
    requireRole(req, 'admin');
    const saved = await saveSettings(parseSettings(await readJson(req)));
    console.log('Settings saved');
    return sendJson(res, 200, clientSettings(saved));
  }

  // GET /api/recordings -> { sessions, files }    GET /api/recordings/<folder>/<file>
  if ((req.method === 'GET' || req.method === 'HEAD') && resource === 'recordings') {
    requireRole(req, 'admin');
    if (parts.length === 1) return sendJson(res, 200, await listRecordings(recordingsDir));
    return serveRecording(req, res, recordingsDir, parts.slice(1));
  }

  // GET /api/questions -> { text }    PUT /api/questions  { text }
  // The raw file, comments and all, so the settings page can edit it as-is.
  if (resource === 'questions' && parts.length === 1) {
    requireRole(req, 'admin');
    if (req.method === 'GET') return sendJson(res, 200, { text: await fsp.readFile(QUESTIONS_PATH, 'utf8') });
    if (req.method === 'PUT') {
      const { text } = await readJson(req);
      if (typeof text !== 'string') throw new HttpError(400, 'text is required');
      if (parseQuestions(text, languagesOf(loadConfig())).length === 0) throw new HttpError(400, 'Add at least one question');
      await writeFileAtomic(QUESTIONS_PATH, text.endsWith('\n') ? text : `${text}\n`);
      console.log('Questions saved');
      return sendJson(res, 200, { ok: true });
    }
  }

  if (req.method !== 'POST' || resource !== 'session') throw new HttpError(404, 'Not found');
  requireRole(req, 'guest');

  // POST /api/session  { name, tagline?, language? }
  if (parts.length === 1) {
    const { name: rawName, tagline: rawTagline, language: rawLanguage } = await readJson(req);
    const name = String(rawName ?? '').trim().slice(0, 80);
    if (!name) throw new HttpError(400, 'Name is required');
    const tagline = String(rawTagline ?? '').trim().slice(0, 80);

    const cfg = loadConfig();
    const languages = languagesOf(cfg);
    const language = languages.includes(rawLanguage) ? rawLanguage : languages[0];
    const picked = pickQuestions(cfg, name, language);
    if (picked.length === 0) throw new HttpError(500, 'No questions to ask. Check questions.txt and questionMix in config.json');
    const questions = picked.map((question) => question.text);

    const { dir, dirName } = await createSessionDir(recordingsDir, name);
    const session = {
      dir,
      dirName,
      chunkSeq: questions.map(() => 0),
      queue: Promise.resolve(),
      lastActivity: Date.now(), // for closing abandoned sessions
      languages, // the column order for index.csv's question_all_languages
      data: {
        name,
        tagline,
        language,
        startedAt: new Date().toISOString(),
        endedAt: null,
        status: 'in-progress',
        mimeType: null,
        clips: picked.map(({ section, text, byLanguage }, i) => ({
          index: i + 1, question: text, questionByLanguage: byLanguage, section,
          file: null, startedAt: null, endedAt: null, durationSec: null, endedBy: null,
        })),
      },
    };
    const id = crypto.randomUUID();
    sessions.set(id, session);
    await enqueue(session, () => writeSessionFile(session));
    console.log(`Session started: ${name} (${language}) -> ${dirName}`);
    return sendJson(res, 201, { sessionId: id, questions, settings: clientSettings(cfg) });
  }

  const session = getSession(sessionId);
  session.lastActivity = Date.now();

  // POST /api/session/:id/end  { status }
  if (parts.length === 3 && sub === 'end') {
    const { status } = await readJson(req);
    if (!SESSION_STATUSES.has(status)) throw new HttpError(400, 'Unknown status');
    await finishSession(recordingsDir, sessionId, session, status);
    return sendJson(res, 200, { ok: true });
  }

  if (parts.length !== 5 || sub !== 'clip') throw new HttpError(404, 'Not found');
  const clipIndex = getClipIndex(session, clipNumber);
  const clip = session.data.clips[clipIndex];

  // POST /api/session/:id/clip/:n/chunk?seq=K   (raw video bytes)
  // seq makes retries safe: a chunk that was already written is acknowledged, not appended twice.
  if (action === 'chunk') {
    const mimeType = String(req.headers['content-type'] ?? '');
    const ext = extensionFor(mimeType);
    if (!ext) throw new HttpError(415, 'Unsupported video type');
    const seq = Number(url.searchParams.get('seq'));
    if (!Number.isInteger(seq) || seq < 0) throw new HttpError(400, 'seq must be a non-negative integer');

    const body = await readBody(req, MAX_CHUNK_BYTES);
    await enqueue(session, async () => {
      const expected = session.chunkSeq[clipIndex];
      if (seq < expected) return;
      if (seq > expected) throw new HttpError(409, `Expected chunk ${expected}, got ${seq}`);
      if (!clip.file) {
        clip.file = `${String(clip.index).padStart(2, '0')}-${slugify(clip.question) || 'question'}.${ext}`;
        session.data.mimeType ??= mimeType;
        await writeSessionFile(session);
      }
      await fsp.appendFile(path.join(session.dir, clip.file), body);
      session.chunkSeq[clipIndex] = expected + 1;
    });
    res.writeHead(204).end();
    return;
  }

  // POST /api/session/:id/clip/:n/end  { startedAt, endedAt, endedBy }
  if (action === 'end') {
    const { startedAt, endedAt, endedBy } = await readJson(req);
    const start = parseTimestamp(startedAt, 'startedAt');
    const end = parseTimestamp(endedAt, 'endedAt');
    if (!END_REASONS.has(endedBy)) throw new HttpError(400, 'Unknown endedBy');
    await enqueue(session, async () => {
      Object.assign(clip, {
        startedAt: new Date(start).toISOString(),
        endedAt: new Date(end).toISOString(),
        durationSec: Math.round((end - start) / 100) / 10,
        endedBy,
      });
      await writeSessionFile(session);
    });
    return sendJson(res, 200, { ok: true });
  }

  throw new HttpError(404, 'Not found');
}

// --- Start ---

function exitWith(message) {
  console.error(message);
  process.exit(1);
}

seedDataDir();
const startupConfig = loadConfig();
// mode, host and port can also be set with BOOTH_MODE, BOOTH_HOST and BOOTH_PORT, as in
// deploy/confession-booth.service. Like recordingsDir, they need a restart.
// Not in DEFAULTS, so saving the settings doesn't write it into config.json.
const MODE = process.env.BOOTH_MODE || startupConfig.mode || 'booth';
if (!MODES.includes(MODE)) exitWith(`mode must be "booth" or "online", not "${MODE}"`);
const ONLINE = MODE === 'online';
const HOST = process.env.BOOTH_HOST || startupConfig.host;
const PORT = Number(process.env.BOOTH_PORT || startupConfig.port);
// Only a reverse proxy on this machine can reach a server listening on loopback,
// so only then are its X-Forwarded-For and X-Forwarded-Proto headers believed.
const TRUST_PROXY = LOOPBACK_HOSTS.has(HOST);
let accessCodes = null; // { guest, admin }, in online mode
if (ONLINE) {
  try {
    accessCodes = loadAccessCodes();
  } catch (err) {
    exitWith(err.message);
  }
}
const recordingsDir = path.resolve(DATA_DIR, startupConfig.recordingsDir);
fs.mkdirSync(recordingsDir, { recursive: true });
await recoverInterruptedSessions(recordingsDir);

setInterval(() => {
  const now = Date.now();
  for (const [id, session] of sessions) {
    if (now - session.lastActivity < SESSION_IDLE_MS) continue;
    finishSession(recordingsDir, id, session, 'abandoned')
      .catch((err) => console.error(`Could not close the abandoned session of ${session.data.name}: ${err.message}`));
  }
  for (const [address, record] of wrongCodes) {
    if (now - record.since > WRONG_CODE_WINDOW_MS) wrongCodes.delete(address);
  }
}, SWEEP_INTERVAL_MS).unref();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://booth.local');
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] === 'api') {
      await handleApi(req, res, parts.slice(1), url, recordingsDir);
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      await servePage(req, res, url.pathname);
    } else {
      throw new HttpError(405, 'Method not allowed');
    }
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(err);
    if (res.headersSent) return res.destroy();
    sendJson(res, err.status ?? 500, { error: err instanceof HttpError ? err.message : 'Internal server error' });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') exitWith(`Port ${PORT} is already in use. Is the booth already running?`);
  throw err;
});

server.listen(PORT, HOST, () => {
  const address = `http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`;
  console.log(`Confession booth running at ${address}`);
  console.log(`Recordings are saved to ${recordingsDir}`);
  if (!ONLINE) return;
  // BOOTH_URL is the address guests use, like https://booth.galvin.io.
  const base = (process.env.BOOTH_URL || address).replace(/\/+$/, '');
  console.log("Online mode: guests need the guest code, and the settings need the organiser's code.");
  console.log(`Guest link:     ${base}/?code=${encodeURIComponent(accessCodes.guest)}`);
  console.log(`Organiser link: ${base}/settings?code=${encodeURIComponent(accessCodes.admin)}`);
  if (!TRUST_PROXY) {
    console.warn(`Listening on ${HOST}. Guests' cameras only work over HTTPS, so put the booth behind ` +
      'a reverse proxy on this machine (see deploy/), and set host to 127.0.0.1.');
  }
});
