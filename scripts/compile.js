// Builds the birthday film from the booth's clips.
//
//   npm run compile              The first run writes compilation/running-order.csv.
//                                Number the clips you want in its "order" column, then
//   npm run compile              renders the film to compilation/<name>-le-week-end.mp4.
//   npm run compile -- --all     Uses every clip in spreadsheet order (for a test run).
//   npm run compile -- --looks   Shows each session as recorded and with each grade.
//   npm run export               Writes an editing kit to compilation/edit-kit, to finish
//                                the film in a video editor: every clip whole and
//                                corrected, every graphic as a PNG, and the film's
//                                timeline. See "The editing kit" below.
//
// The film opens with a title sequence over a wall of guests' faces. Each answer gets
// the guest's name tag and the show title, burned in exactly as the booth showed them,
// and a question card plays whenever the question changes. It ends on a "Happy
// birthday" freeze frame and credits listing everyone in the film. The film's own text
// is in every language in config.json ("On a demandé · We asked"), and question cards
// show the question in each language; the answers stay in whatever language they were
// recorded in. Graphics are drawn
// with the booth's own stylesheet (see scripts/graphics/graphics.html), and every
// answer's volume is levelled. Each piece is rendered once and cached in
// compilation/cache, so after changing the order or a trim only the changed pieces
// are redone.
//
// Each guest's voice can be lifted out of the party noise with DeepFilterNet
// (https://github.com/Rikorose/DeepFilterNet): put its deep-filter program in bin/.
//
// Set FFMPEG / FFPROBE if they aren't on your PATH, BOOTH_BROWSER to pick the browser,
// and DEEP_FILTER to use a deep-filter program somewhere other than bin/.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { STRINGS, fillBirthday, knownLanguages, typeset } from '../public/strings.js';
import { formatCsv, parseCsv } from './lib/csv.js';
import { GRAPHICS_PAGE, openGraphics } from './lib/graphics.js';
import { kdenliveProject } from './lib/kdenlive.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_DIR = path.join(ROOT, 'compilation');
const CACHE_DIR = path.join(OUTPUT_DIR, 'cache');
const RUNNING_ORDER = path.join(OUTPUT_DIR, 'running-order.csv');
const FFMPEG = process.env.FFMPEG ?? 'ffmpeg';
const FFPROBE = process.env.FFPROBE ?? 'ffprobe';

const WIDTH = 1920;
const HEIGHT = 1080;
const FPS = 30;
// Bump to re-render every cached piece after changing how they're made.
const RENDER_VERSION = 1;

const INTRO_SECONDS = 6;
const WRAP_SECONDS = 4.5;
const MAX_MOSAIC_STILLS = 24;
const LOUDNESS = 'I=-16:TP=-1.5:LRA=11';

const DEFAULTS = {
  birthdayName: 'the birthday person',
  languages: ['fr', 'en'],
  recordingsDir: 'recordings',
};
const COMPILATION_DEFAULTS = {
  introVideo: '',
  introMusic: '',
  outroMusic: '',
  outroTitle: 'Joyeux anniversaire,\n{birthday}. | Happy birthday,\n{birthday}.',
  outroNote: "Avec l'amour de tous ceux qui sont passés par le confessionnal | Love from everyone who stepped into the booth",
  lowerThirdSeconds: 6,
  normalizeAudio: true,
  cleanAudio: true,
  voiceIsolation: 18,
  autoGrade: 'levels',
};

const EDIT_COLUMNS = ['order', 'start', 'end', 'name', 'tagline', 'card', 'zoom', 'look'];
const INFO_COLUMNS = ['question', 'language', 'duration_sec', 'section', 'recorded_at', 'file'];
// Info columns that index.csv files from older versions of the booth don't have.
const NEWER_INFO_COLUMNS = new Set(['section', 'language']);
const LANGUAGE_SEPARATOR = '|'; // between the languages in a card, as in questions.txt

class UserError extends Error {}

// --- Small helpers ---

const hash = (value) => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 16);
const toFrames = (seconds) => Math.round(seconds * FPS) / FPS;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const relative = (file) => path.relative(process.cwd(), file) || file;

function slugify(text) {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// Identifies a file's current contents cheaply, so a cache entry is redone if it changes.
function fileIdentity(file) {
  const stat = fs.statSync(file);
  return { file, size: stat.size, modified: stat.mtimeMs };
}

function loadConfig() {
  const config = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')) };
  config.compilation = { ...COMPILATION_DEFAULTS, ...config.compilation };
  return config;
}

// Accepts seconds ("12", "12.5", or "12,5" from a European spreadsheet) or "m:ss".
function parseSeconds(value, column, line) {
  if (!value) return null;
  const parts = value.replace(',', '.').split(':').map(Number);
  if (parts.length > 3 || parts.some((part) => !Number.isFinite(part) || part < 0)) {
    throw new UserError(`Row ${line}: ${column} "${value}" should be a number of seconds, like 12.5 or 1:05`);
  }
  return parts.reduce((total, part) => total * 60 + part, 0);
}

function dateRange(timestamps, locale) {
  const dates = timestamps.map((t) => new Date(t)).filter((d) => !Number.isNaN(d.getTime())).sort((a, b) => a - b);
  if (dates.length === 0) return '';
  const first = dates[0];
  const last = dates.at(-1);
  const format = (date, options) => date.toLocaleDateString(locale, options);
  const full = { day: 'numeric', month: 'long', year: 'numeric' };
  if (first.toDateString() === last.toDateString()) return format(first, full);
  if (first.getMonth() === last.getMonth() && first.getFullYear() === last.getFullYear()) {
    return `${first.getDate()}–${format(last, full)}`;
  }
  if (first.getFullYear() === last.getFullYear()) return `${format(first, { day: 'numeric', month: 'long' })} – ${format(last, full)}`;
  return `${format(first, full)} – ${format(last, full)}`;
}

// --- ffmpeg ---

function run(command, args, what) {
  const result = spawnSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new UserError(`Could not run ${command}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${what} failed:\n${result.stderr.trim().split('\n').slice(-15).join('\n')}`);
  return result;
}

function ffmpeg(args, what) {
  return run(FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args], what);
}

function probe(file) {
  const { stdout } = run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type', '-of', 'json', file], `Reading ${relative(file)}`);
  const info = JSON.parse(stdout);
  return {
    duration: Number(info.format?.duration) || 0,
    hasAudio: info.streams.some((stream) => stream.codec_type === 'audio'),
  };
}

// Holds a graphic on screen for as long as needed. The image is decoded once,
// which is much quicker than ffmpeg's "-loop 1" re-reading it for every frame.
const HOLD = `loop=loop=-1:size=1,fps=${FPS}`;

// veryfast renders about 2.5 times quicker than medium, with no visible difference
// for upscaled webcam footage at this quality; the files are just a little bigger.
const ENCODE_ARGS = [
  '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-pix_fmt', 'yuv420p', '-r', String(FPS),
  '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
  '-movflags', '+faststart',
];

// Writes to a temporary name first, so an interrupted render never looks finished.
function encode(args, output, what) {
  const partial = `${output}.partial.mp4`;
  try {
    ffmpeg([...args, ...ENCODE_ARGS, partial], what);
    fs.renameSync(partial, output);
  } finally {
    fs.rmSync(partial, { force: true });
  }
}

// Cuts rumble, takes the boom out of the webcam mic, brings voices forward and evens
// them out a little. Clipped peaks are repaired first unless DeepFilterNet already did.
const VOICE_EQ = 'highpass=f=90,equalizer=f=250:t=q:w=1:g=-2,equalizer=f=3000:t=q:w=1.2:g=3,' +
  'acompressor=threshold=-22dB:ratio=2.5:attack=10:release=150';
const voiceFilters = ({ declip }) => (declip ? `adeclip,${VOICE_EQ}` : VOICE_EQ);

// First pass of two-pass loudness levelling: measure the trimmed clip, after any
// clean-up filters, so the second pass levels what will actually be heard.
function measureLoudness(input, start, duration, before = '') {
  const { stderr } = run(FFMPEG, [
    '-hide_banner', '-nostdin', '-nostats', '-ss', String(start), '-t', String(duration), '-i', input,
    '-vn', '-af', `aresample=async=1,${before ? `${before},` : ''}loudnorm=${LOUDNESS}:print_format=json`, '-f', 'null', '-',
  ], `Measuring the volume of ${relative(input)}`);
  try {
    const measured = JSON.parse(stderr.slice(stderr.lastIndexOf('{'), stderr.lastIndexOf('}') + 1));
    if (!Number.isFinite(Number(measured.input_i))) return null; // silent clip
    return `loudnorm=${LOUDNESS}:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}` +
      `:measured_LRA=${measured.input_lra}:measured_thresh=${measured.input_thresh}` +
      `:offset=${measured.target_offset}:linear=true:print_format=none`;
  } catch {
    return null;
  }
}

// `look` is the clip's grade (and zoom), so stills match the clips they come from.
function extractStill(input, time, output, look = '') {
  const filters = look ? ['-vf', look] : [];
  ffmpeg(['-ss', String(Math.max(0, time)), '-i', input, ...filters, '-frames:v', '1', '-q:v', '2', output], `Grabbing a still from ${relative(input)}`);
  if (!fs.existsSync(output)) {
    // Seeking past the last frame gives nothing, so fall back to the end of the clip.
    ffmpeg(['-sseof', '-0.5', '-i', input, ...filters, '-frames:v', '1', '-q:v', '2', output], `Grabbing a still from ${relative(input)}`);
  }
}

// Finds DeepFilterNet's deep-filter program: DEEP_FILTER, then bin/, then the PATH.
function findDeepFilter() {
  if (process.env.DEEP_FILTER) return process.env.DEEP_FILTER;
  const bin = path.join(ROOT, 'bin');
  const local = fs.existsSync(bin) && fs.readdirSync(bin).filter((file) => /^deep-filter/i.test(file)).sort().at(-1);
  if (local) return path.join(bin, local);
  return spawnSync('deep-filter', ['--version'], { stdio: 'ignore' }).error ? null : 'deep-filter';
}

// Lifts the guest's voice out of the party noise with DeepFilterNet, keeping
// `attenuation` dB of the background so it still sounds like a party. The whole clip
// is done once and cached, so changing a trim doesn't redo it.
function isolateVoice({ input, file }, { tool, attenuation }) {
  const work = `${file}.work`;
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(path.join(work, 'out'), { recursive: true });
  try {
    const source = path.join(work, 'voice.wav');
    // The booth's mic was often set too loud: repair clipped peaks and leave some headroom.
    ffmpeg(['-i', input, '-vn', '-af', 'aresample=async=1:first_pts=0,aresample=48000,adeclip,volume=-6dB', '-ac', '1', '-c:a', 'pcm_s16le', source],
      `Preparing the sound of ${relative(input)}`);
    // -D compensates DeepFilterNet's own delay, so the voice stays in sync with the lips.
    run(tool, ['-D', '-a', String(attenuation), '-o', path.join(work, 'out'), source], `Isolating the voice in ${relative(input)}`);
    fs.renameSync(path.join(work, 'out', 'voice.wav'), file);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

// --- The look: evening out the lighting from one session to the next ---

// What the well-lit sessions measure, in the 16-235 video range: the brightness of the
// whole picture and of its middle, where the guests are, and the average colour.
// Every session is nudged towards it, so the film looks like one evening.
const LOOK = { y: 118, centre: 142, u: 127.6, v: 131.5 };
const LOOK_VERSION = 2; // bump when measureLook changes
const VIDEO_EXTENSIONS = new Set(['.mp4', '.webm', '.mkv']);

// A clip's average brightness (all of it, and the middle where the guests sit), its
// black level, and its average colour, from one small frame a second. Cached, since it
// only changes if the clip does.
let measuringAnnounced = false;
function measureLook(input) {
  const file = path.join(CACHE_DIR, 'looks', `${hash({ LOOK_VERSION, input: fileIdentity(input) })}.json`);
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!measuringAnnounced) console.log('Measuring the lighting of each session (only the first time)...');
  measuringAnnounced = true;

  const [width, height] = [160, 90];
  const result = spawnSync(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-i', input, '-an',
    '-vf', `fps=1,scale=${width}:${height}`, '-pix_fmt', 'yuv420p', '-f', 'rawvideo', '-'], { maxBuffer: 256 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`Measuring the picture of ${relative(input)} failed`);
  const pixels = width * height;
  const frameSize = pixels * 1.5;
  const histogram = new Array(256).fill(0);
  let all = 0;
  let centre = 0;
  let centreCount = 0;
  let u = 0;
  let v = 0;
  let frames = 0;
  for (let frame = 0; frame + frameSize <= result.stdout.length; frame += frameSize, frames++) {
    for (let row = 0; row < height; row++) {
      for (let col = 0; col < width; col++) {
        const y = result.stdout[frame + row * width + col];
        histogram[y]++;
        all += y;
        // The middle third across, from a sixth to two thirds of the way down.
        if (col >= width / 3 && col < (2 * width) / 3 && row >= height / 6 && row < (2 * height) / 3) {
          centre += y;
          centreCount++;
        }
      }
    }
    for (let i = 0; i < pixels / 4; i++) {
      u += result.stdout[frame + pixels + i];
      v += result.stdout[frame + pixels * 1.25 + i];
    }
  }
  let look = { y: null };
  if (frames > 0) {
    let low = 0;
    for (let count = 0; count < (pixels * frames) / 10; low++) count += histogram[low]; // the darkest tenth
    look = { y: all / (pixels * frames), centre: centre / centreCount, low, u: u / (frames * pixels / 4), v: v / (frames * pixels / 4) };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(look));
  return look;
}

// The ways a clip can be graded, set by config.json's autoGrade or a clip's "look" column.
const LOOKS = ['levels', 'colour', 'none'];
function parseLook(value, where) {
  const look = { true: 'levels', false: 'none', color: 'colour', '': '' }[String(value).trim().toLowerCase()] ?? String(value).trim().toLowerCase();
  if (look && !LOOKS.includes(look)) throw new UserError(`${where}: look "${value}" should be one of ${LOOKS.join(', ')}`);
  return look;
}

// Grades that bring a session's average look to LOOK, as ffmpeg filters:
// - levels: brightness and contrast only. A curve brings a picture that's too bright
//   down (or one that's too dark up) while black and white stay where they are, so
//   nothing new is clipped and walls stay white. Parts the camera recorded as pure
//   white stay white: there's no detail left in them to bring back. Milky blacks get a
//   little deeper. Darkening makes colours look stronger, which turns skin orange, so
//   the colour is turned down to match. Brightening a webcam picture brings its noise
//   up, so that gets a little noise reduction.
// - colour: levels, plus most of any colour cast taken out, like the orange of lamps
//   late at night. Not all of it, so a yellow shirt doesn't turn everyone blue.
function gradeFor(looks) {
  const measured = looks.filter((look) => look.y !== null);
  if (measured.length === 0) return null;
  const mean = (key) => measured.reduce((sum, look) => sum + look[key], 0) / measured.length;
  // Half the whole picture, half the middle, where the guests are: white walls make
  // the whole picture look brighter than the faces are.
  const exposure = (mean('y') + mean('centre')) / 2;
  const target = (LOOK.y + LOOK.centre) / 2;
  const normal = (value) => (value - 16) / 219;
  const black = Math.max(0, mean('low') - 24) * 0.4 / 219;
  const level = clamp((normal(exposure) - black) / (1 - black), 0.05, 0.95);
  const gamma = clamp(Math.log(normal(target)) / Math.log(level), 0.6, 1.4);
  const change = level ** gamma / normal(exposure); // how much brighter the middle gets
  const saturation = clamp(change ** 0.4, 0.85, 1);
  const u = clamp((LOOK.u - mean('u')) * 0.9, -8, 8);
  const v = clamp((LOOK.v - mean('v')) * 0.9, -8, 8);
  const n = (value) => String(Math.round(value * 1000) / 1000);
  // Commas inside the expressions are escaped for the filtergraph.
  const curve = `y=16+219*pow(clip((val-16)/219-${n(black)}\\,0\\,1)/${n(1 - black)}\\,${n(gamma)})`;
  const cast = `:u=clip(val+${n(u)}\\,16\\,240):v=clip(val+${n(v)}\\,16\\,240)`;
  const extras = [saturation < 0.99 && `eq=saturation=${n(saturation)}`, gamma < 0.85 && 'hqdn3d=2:1.5:4:3'];
  return {
    levels: [`lutyuv=${curve}`, ...extras].filter(Boolean).join(','),
    colour: [`lutyuv=${curve}${cast}`, ...extras].filter(Boolean).join(','),
    none: '',
    measured: { exposure, y: mean('y'), centre: mean('centre'), low: mean('low'), u: mean('u'), v: mean('v') },
    gamma,
    saturation,
  };
}

// A booth session's grade, from all of its clips, so a guest looks the same in every answer.
const sessionGrades = new Map();
function gradeSession(dir) {
  if (!sessionGrades.has(dir)) {
    const clips = fs.readdirSync(dir).filter((file) => VIDEO_EXTENSIONS.has(path.extname(file).toLowerCase()));
    sessionGrades.set(dir, gradeFor(clips.map((file) => measureLook(path.join(dir, file)))));
  }
  return sessionGrades.get(dir);
}

// npm run compile -- --looks: every session before and after its grade, side by side,
// in compilation/looks/index.html, to check the look without making the film.
function previewLooks(index, recordingsDir) {
  const dir = path.join(OUTPUT_DIR, 'looks');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  // Each session's longest answer, which most likely shows the guests settled in.
  const sessions = new Map();
  for (const row of index.rows) {
    if (!row.file) continue;
    const session = row.file.split(/[\\/]/)[0];
    const longest = sessions.get(session);
    if (!longest || Number(row.duration_sec) > Number(longest.duration_sec)) sessions.set(session, row);
  }
  const escape = (text) => text.replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`);
  const round = (value) => Math.round(value * 100) / 100;
  const items = [];
  const report = {};
  for (const [session, row] of sessions) {
    const input = path.join(recordingsDir, row.file);
    const grade = gradeSession(path.dirname(input));
    const image = `${session}.jpg`;
    // Graded at full size, then scaled, as in the film.
    const version = (filter) => `${filter ? `${filter},` : ''}scale=640:-2`;
    ffmpeg(['-ss', String(Number(row.duration_sec) / 2 || 0), '-i', input, '-filter_complex',
      `[0:v]split=3[a][b][c];[a]${version('')}[none];[b]${version(grade?.levels)}[levels];[c]${version(grade?.colour)}[colour];` +
      '[none][levels][colour]hstack=inputs=3',
      '-frames:v', '1', '-q:v', '3', path.join(dir, image)], `Previewing ${relative(input)}`);
    const time = session.match(/_(\d\d)-(\d\d)-\d\d_/);
    items.push(`<figure><img src="${encodeURI(image)}" alt=""><figcaption><b>${escape(row.name)}</b>` +
      `${time ? ` · ${time[1]}h${time[2]}` : ''} · <code>${escape(session)}</code></figcaption></figure>`);
    // The measurements behind each grade, for tuning LOOK.
    if (grade) {
      report[session] = Object.fromEntries(Object.entries({ ...grade.measured, gamma: grade.gamma, saturation: grade.saturation })
        .map(([key, value]) => [key, round(value)]));
    }
  }
  fs.writeFileSync(path.join(dir, 'looks.json'), JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Looks</title>
<style>body{font:15px system-ui,sans-serif;margin:16px;background:#111;color:#eee}figure{margin:0 0 24px}
img{width:100%;max-width:1920px;display:block}code{font-size:12px;color:#999}
.key{display:grid;grid-template-columns:repeat(3,1fr);max-width:1920px;font-weight:600;position:sticky;top:0;background:#111;padding:6px 0}</style>
<h1>Each session's looks</h1>
<p>Pick one per clip in the <code>look</code> column of the running order, or for every clip with <code>autoGrade</code> in config.json.</p>
<div class="key"><span>none: as recorded</span><span>levels: brightness and contrast</span><span>colour: levels, and colour casts taken out</span></div>
${items.join('\n')}`);
  return path.join(dir, 'index.html');
}

// "1.2" zooms 20% into the middle of the picture. "1.2 50 70" zooms in on the point
// 50% across and 70% down, e.g. for guests sitting low in the frame.
function parseZoom(value, line) {
  if (!value) return '';
  const [zoom, across = 50, down = 50] = value.trim().split(/\s+/).map((part) => Number(part.replace(',', '.')));
  if (![zoom, across, down].every(Number.isFinite) || zoom < 1 || zoom > 3 || [across, down].some((p) => p < 0 || p > 100)) {
    throw new UserError(`Row ${line}: zoom "${value}" should be a number from 1 to 3, like 1.2, optionally followed by where to zoom in, like 1.2 50 70`);
  }
  if (zoom === 1) return '';
  // Where the cropped window sits, from 0 (left or top edge) to 1 (right or bottom edge).
  const place = (percent) => clamp((percent / 100 - 1 / (2 * zoom)) / (1 - 1 / zoom), 0, 1).toFixed(3);
  return `crop=w=iw/${zoom}:h=ih/${zoom}:x=(iw-ow)*${place(across)}:y=(ih-oh)*${place(down)}`;
}

// A clip from the booth (or any video), fitted to the frame, with graphics laid over it.
// `voice` is the clip's sound with the guest's voice isolated, used instead of its own.
// `look` is the clip's grade and zoom, as ffmpeg filters.
function renderVideo({ input, start, duration, hasAudio, overlays, levelAudio, voice = null, cleanAudio = false, look = '' }, output) {
  const args = ['-ss', String(start), '-t', String(duration), '-i', input];
  for (const overlay of overlays) args.push('-i', overlay.png);
  if (voice) args.push('-ss', String(start), '-t', String(duration), '-i', voice);
  else if (!hasAudio) args.push('-f', 'lavfi', '-t', String(duration), '-i', 'anullsrc=r=48000:cl=stereo');

  const filters = [
    `[0:v]fps=${FPS},${look ? `${look},` : ''}scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease:flags=lanczos,` +
    `pad=${WIDTH}:${HEIGHT}:-1:-1:color=black,setsar=1,tpad=stop=-1:stop_mode=clone[v0]`,
  ];
  overlays.forEach((overlay, i) => {
    const fades = overlay.showFor
      ? `,fade=t=in:st=0.3:d=0.4:alpha=1,fade=t=out:st=${overlay.showFor}:d=0.5:alpha=1`
      : '';
    filters.push(`[${i + 1}:v]format=rgba,${HOLD}${fades}[o${i}]`, `[v${i}][o${i}]overlay=0:0[v${i + 1}]`);
  });
  filters.push(`[v${overlays.length}]format=yuv420p[v]`);

  const audioIn = hasAudio && !voice ? '[0:a]' : `[${overlays.length + 1}:a]`;
  const polish = hasAudio && cleanAudio ? voiceFilters({ declip: !voice }) : '';
  const loudness = hasAudio && levelAudio ? measureLoudness(voice ?? input, start, duration, polish) : null;
  filters.push(`${audioIn}aresample=async=1:first_pts=0${polish ? `,${polish}` : ''}${loudness ? `,${loudness}` : ''},aresample=48000,` +
    `afade=t=in:d=0.05,afade=t=out:st=${Math.max(0, duration - 0.15)}:d=0.15,apad[a]`);

  encode([...args, '-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]', '-t', String(duration)], output, `Rendering ${relative(input)}`);
}

// A still graphic held on screen. A second layer can slide in over the first, for the intro.
function renderStill({ layers, duration, fadeIn = 0.3, fadeOut = 0.3, music }, output) {
  const args = layers.flatMap((layer) => ['-i', layer.png]);
  if (music) args.push('-ss', String(music.offset), '-t', String(duration), '-i', music.file);
  else args.push('-f', 'lavfi', '-t', String(duration), '-i', 'anullsrc=r=48000:cl=stereo');

  const filters = [`[0:v]scale=${WIDTH}:${HEIGHT},setsar=1,${HOLD}[v0]`];
  layers.slice(1).forEach((layer, i) => {
    // Slides in from the left with an ease-out, starting 0.4s in.
    filters.push(
      `[${i + 1}:v]format=rgba,${HOLD},fade=t=in:st=0.4:d=0.6:alpha=1[l${i}]`,
      `[v${i}][l${i}]overlay=x='if(lt(t,0.4),-${WIDTH / 12},if(lt(t,1.2),-${WIDTH / 12}*pow(1-(t-0.4)/0.8,3),0))':y=0[v${i + 1}]`,
    );
  });
  const fades = [
    fadeIn > 0 && `fade=t=in:d=${fadeIn}`,
    fadeOut > 0 && `fade=t=out:st=${duration - fadeOut}:d=${fadeOut}`,
  ].filter(Boolean);
  filters.push(`[v${layers.length - 1}]${[...fades, 'format=yuv420p'].join(',')}[v]`);

  const audioIn = `[${layers.length}:a]`;
  if (music) {
    const musicFades = [
      music.fadeIn && `afade=t=in:d=${music.fadeIn}`,
      music.fadeOut && `afade=t=out:st=${duration - music.fadeOut}:d=${music.fadeOut}`,
    ].filter(Boolean);
    filters.push(`${audioIn}aresample=48000,aformat=channel_layouts=stereo${musicFades.map((f) => `,${f}`).join('')},apad[a]`);
  } else {
    filters.push(`${audioIn}anull[a]`);
  }

  encode([...args, '-filter_complex', filters.join(';'), '-map', '[v]', '-map', '[a]', '-t', String(duration)], output, 'Rendering a title card');
}

// --- The running order: the spreadsheet where clips are picked and ordered ---

function readIndex(recordingsDir) {
  const indexPath = path.join(recordingsDir, 'index.csv');
  if (!fs.existsSync(indexPath)) return { columns: [], rows: [] };
  return parseCsv(fs.readFileSync(indexPath, 'utf8'));
}

// Adds any clips recorded since the running order was made, keeping everything already in it.
function updateRunningOrder(index) {
  const exists = fs.existsSync(RUNNING_ORDER);
  const sheet = exists ? parseCsv(fs.readFileSync(RUNNING_ORDER, 'utf8')) : { columns: [], rows: [], delimiter: ',' };
  const known = new Set(sheet.rows.map((row) => row.file).filter(Boolean));
  const added = index.rows
    .filter((row) => row.file && !known.has(row.file))
    .map((row) => ({
      ...Object.fromEntries(INFO_COLUMNS.map((column) => [column, row[column] ?? ''])),
      name: row.name,
      tagline: row.tagline,
      // Every language's version, so the card shows them all.
      card: row.question_all_languages || row.question,
    }));
  const wanted = [...EDIT_COLUMNS, ...INFO_COLUMNS.filter((column) => !NEWER_INFO_COLUMNS.has(column) || index.columns.includes(column))];
  const columns = [...sheet.columns, ...wanted.filter((column) => !sheet.columns.includes(column))];
  const rows = [...sheet.rows, ...added];

  if (!exists || added.length > 0) {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
    try {
      fs.writeFileSync(RUNNING_ORDER, formatCsv(columns, rows, sheet.delimiter));
    } catch (err) {
      if (!exists) throw err;
      console.warn(`Could not add ${added.length} new clip(s) to ${relative(RUNNING_ORDER)} (${err.code}). ` +
        'Is it open in a spreadsheet app? Carrying on with what is already in it.');
      return { rows: sheet.rows, created: false, added: 0 };
    }
  }
  return { rows, created: !exists, added: added.length };
}

function printNextSteps(clipCount) {
  console.log(`
Next:
  1. Open ${relative(RUNNING_ORDER)} in a spreadsheet app. Watch the clips in the
     recordings folder (the "file" column says which is which).
  2. Number the clips you want in the "order" column: 1, 2, 3... Leave it empty to
     leave a clip out. Decimals like 2.5 slot a clip in between.
  3. Optional: trim with "start" and "end" (seconds into the clip, like 4 or 12.5),
     fix the "name" and "tagline", or change the question card in "card". Clear
     "card" for no card. Consecutive clips with the same card share one. A card
     has each language's version separated by |, like the questions.
  4. Save it as CSV and run npm run compile again.

Or run npm run compile -- --all for a quick test film of all ${clipCount} clips.`);
}

function chooseRows(rows, useAll) {
  // Every column is a string, even if the spreadsheet lost one. Row 1 is the header.
  const blank = Object.fromEntries([...EDIT_COLUMNS, ...INFO_COLUMNS].map((column) => [column, '']));
  const numbered = rows.map((row, i) => ({ ...blank, ...row, line: i + 2 }));
  if (useAll) return numbered.filter((row) => row.file || row.card);
  return numbered
    .filter((row) => row.order)
    .map((row) => {
      const order = Number(row.order.replace(',', '.'));
      if (!Number.isFinite(order)) throw new UserError(`Row ${row.line}: order "${row.order}" should be a number`);
      if (!row.file && !row.card) throw new UserError(`Row ${row.line} has an order but no file or card`);
      return { ...row, sortKey: order };
    })
    .sort((a, b) => a.sortKey - b.sortKey || a.line - b.line);
}

// --- Planning the film ---

// Each segment knows how to render itself, plus the stills and graphics it needs first.
// Its cache key covers everything that affects the result.
function planFilm(rows, config, recordingsDir, allTimestamps) {
  const { birthdayName, compilation: settings } = config;
  const known = knownLanguages(config.languages);
  const languages = known.length > 0 ? known : DEFAULTS.languages;
  const text = STRINGS[languages[0]]; // the show is named in the first language, as in the booth
  // The film's fixed text in every language, like "On a demandé · We asked".
  const inEveryLanguage = (key) => [...new Set(languages.map((code) => STRINGS[code][key]))].join(' · ');
  // A card or config text with a version per language, "Français | English", as a
  // list of the versions that aren't blank.
  const versions = (value) => value.split(LANGUAGE_SEPARATOR)
    .map((part, i) => typeset(fillBirthday(part.trim(), birthdayName, languages[i]), languages[i]))
    .filter(Boolean);
  const showTitle = `${birthdayName} · ${text.showName}`;
  const graphicsSource = hash(['graphics.html', ...['theme.css', 'style.css'].map((file) => path.join('..', '..', 'public', file))]
    .map((file) => fs.readFileSync(path.resolve(path.dirname(GRAPHICS_PAGE), file), 'utf8')).join('\n'));

  // Booth clips are graded per session. Videos from outside the booth, like phone
  // footage, are left as they are.
  const defaultLook = parseLook(settings.autoGrade, 'autoGrade in config.json') || 'none';
  const gradeOf = (input, look = defaultLook) => {
    const session = path.dirname(input);
    return path.dirname(session) === recordingsDir ? gradeSession(session)?.[look] ?? '' : '';
  };

  const stills = new Map();
  const still = (input, time, look = gradeOf(input)) => {
    const key = hash({ RENDER_VERSION, input: fileIdentity(input), time: toFrames(time), look });
    const file = path.join(CACHE_DIR, 'stills', `${key}.jpg`);
    stills.set(file, { input, time, file, look });
    return pathToFileURL(file).href;
  };
  const graphics = new Map();
  const graphic = (spec) => {
    const file = path.join(CACHE_DIR, 'graphics', `${hash({ RENDER_VERSION, graphicsSource, WIDTH, HEIGHT, spec })}.png`);
    graphics.set(file, { spec, file });
    return file;
  };
  // Each clip's voice, lifted out of the party noise, when DeepFilterNet is there.
  const attenuation = Math.max(0, Number(settings.voiceIsolation) || 0);
  const tool = attenuation > 0 ? findDeepFilter() : null;
  if (attenuation > 0 && !tool) {
    console.warn('voiceIsolation is on, but DeepFilterNet was not found, so voices are not isolated. ' +
      'Put its deep-filter program in bin/ (https://github.com/Rikorose/DeepFilterNet/releases) or set DEEP_FILTER.');
  }
  const voices = new Map();
  const voice = (input) => {
    if (!tool) return null;
    const file = path.join(CACHE_DIR, 'voices', `${hash({ RENDER_VERSION, input: fileIdentity(input), attenuation })}.wav`);
    voices.set(file, { input, file });
    return file;
  };
  const resolveMedia = (file, what) => {
    const resolved = path.resolve(ROOT, file);
    if (!fs.existsSync(resolved)) throw new UserError(`${what} "${file}" in config.json was not found`);
    return resolved;
  };

  const answers = rows.filter((row) => row.file).map((row) => {
    const input = path.resolve(recordingsDir, row.file);
    if (!fs.existsSync(input)) throw new UserError(`Row ${row.line}: ${row.file} was not found in ${relative(recordingsDir)}`);
    const { duration: length, hasAudio } = probe(input);
    const start = parseSeconds(row.start, 'start', row.line) ?? 0;
    const end = Math.min(parseSeconds(row.end, 'end', row.line) ?? length, length);
    if (end - start < 0.2) {
      throw new UserError(`Row ${row.line}: nothing left to show between start ${start}s and end ${end}s (the clip is ${length.toFixed(1)}s long)`);
    }
    const grade = gradeOf(input, parseLook(row.look, `Row ${row.line}`) || defaultLook);
    const look = [parseZoom(row.zoom, row.line), grade].filter(Boolean).join(',');
    return { row, input, hasAudio, start, duration: toFrames(end - start), grade, look };
  });
  const answerFor = new Map(answers.map((answer) => [answer.row, answer]));

  // Each guest's first answer, for the faces behind the titles and the names in the credits.
  const people = new Map();
  for (const answer of answers) {
    const person = answer.row.name.trim().toLowerCase();
    if (person && !people.has(person)) people.set(person, answer);
  }
  const step = Math.max(1, people.size / MAX_MOSAIC_STILLS);
  const faces = Array.from({ length: Math.min(people.size, MAX_MOSAIC_STILLS) }, (_, i) => [...people.values()][Math.floor(i * step)])
    .map((answer) => still(answer.input, answer.start + answer.duration / 2, answer.grade));

  const segments = [];
  const add = (segment) => segments.push({ ...segment, key: `${segment.kind}-${hash({ RENDER_VERSION, ENCODE_ARGS, ...segment.cacheKey })}` });

  // Opening titles: a ready-made video if there is one, otherwise the title over guests' faces.
  if (settings.introVideo) {
    const input = resolveMedia(settings.introVideo, 'introVideo');
    const { duration, hasAudio } = probe(input);
    const job = { input, start: 0, duration: toFrames(duration), hasAudio, overlays: [], levelAudio: false };
    add({ kind: 'intro', label: 'Opening titles', chapter: inEveryLanguage('filmChapterIntro'), duration: job.duration, job, cacheKey: { job, input: fileIdentity(input) }, render: (out) => renderVideo(job, out) });
  } else {
    const music = settings.introMusic && { file: resolveMedia(settings.introMusic, 'introMusic'), offset: 0, fadeOut: 1.5 };
    const job = {
      layers: [
        { png: graphic({ type: 'intro-background', stills: faces }) },
        {
          png: graphic({
            type: 'intro-title',
            label: inEveryLanguage('filmIntroLabel'),
            title: `${birthdayName}\n${text.showName}`,
            highlight: text.showName,
            note: dateRange(allTimestamps, text.locale),
          }),
        },
      ],
      duration: INTRO_SECONDS,
      fadeIn: 0.6,
      fadeOut: 0.5,
      music,
    };
    add({ kind: 'intro', label: 'Opening titles', chapter: inEveryLanguage('filmChapterIntro'), duration: job.duration, job, cacheKey: { job, music: music && fileIdentity(music.file) }, render: (out) => renderStill(job, out) });
  }

  const bug = graphic({ type: 'bug', showTitle });
  let lastCard = null;
  let lastPerson = null;
  for (const row of rows) {
    const answer = answerFor.get(row);
    // The first version is the big one, with the others underneath.
    const [question, ...translations] = versions(row.card);
    const card = [question, ...translations].join('\n');
    if (question && (card !== lastCard || !answer)) {
      // Long enough to read the longest version, plus a moment to glance at the others.
      const words = Math.max(...[question, ...translations].map((version) => version.split(/\s+/).length));
      const background = answer ? still(answer.input, answer.start + Math.min(1.5, answer.duration / 3), answer.grade) : null;
      // A card on a row with no clip is a heading, like "And now… the toasts", not a question.
      const label = answer ? inEveryLanguage('filmCardLabel') : '';
      const job = {
        layers: [{ png: graphic({ type: 'card', label, question, translations, highlight: birthdayName, still: background, showTitle }) }],
        duration: toFrames(clamp(2 + words * 0.3 + (translations.length > 0 ? 1 : 0), 3, 7.5)),
      };
      add({ kind: 'card', label: `Card: ${question}`, chapter: question, duration: job.duration, row, job, cacheKey: job, render: (out) => renderStill(job, out) });
      lastCard = card;
    }
    if (!answer) continue;

    const name = row.name.trim();
    const tagline = row.tagline.trim();
    const person = `${name}\n${tagline}`;
    const overlays = [{ png: bug }];
    // Name the guest when they first appear, not again for their next answer straight after.
    if (name && person !== lastPerson) {
      const showFor = Math.min(settings.lowerThirdSeconds, answer.duration - 0.6);
      overlays.push({ png: graphic({ type: 'lower-third', name, tagline }), showFor: showFor > 1 ? showFor : 0 });
    }
    lastPerson = person;
    const job = {
      input: answer.input, start: answer.start, duration: answer.duration, hasAudio: answer.hasAudio, overlays,
      levelAudio: settings.normalizeAudio, cleanAudio: settings.cleanAudio, voice: answer.hasAudio ? voice(answer.input) : null,
      look: answer.look,
    };
    add({
      kind: 'answer',
      label: `${name || path.basename(row.file)}: ${row.question || row.card || row.file}`,
      duration: job.duration,
      row,
      job,
      cacheKey: { job, input: fileIdentity(answer.input) },
      render: (out) => renderVideo(job, out),
    });
  }

  // The ending: a freeze frame of the last answer, like the booth's wrap screen, then credits.
  const last = answers.at(-1);
  const names = [...people.values()].map((answer) => answer.row.name.trim());
  const credits = names.length > 0 ? toFrames(clamp(4 + names.length * 0.12, 5, 9)) : 0;
  const outroMusic = settings.outroMusic && resolveMedia(settings.outroMusic, 'outroMusic');
  // The title in the first language, with the others on one line each underneath.
  const [outroTitle = '', ...outroTranslations] = versions(settings.outroTitle);
  const wrap = {
    layers: [{
      png: graphic({
        type: 'wrap',
        title: outroTitle,
        // Like the booth's "That's a wrap, Sam.", the full stop goes in the highlight too.
        highlight: outroTitle.includes(`${birthdayName}.`) ? `${birthdayName}.` : birthdayName,
        translations: outroTranslations.map((version) => version.replace(/\s*\n\s*/g, ' ')),
        note: versions(settings.outroNote).join('\n'),
        // Zoomed like the answer, so the freeze frame doesn't jump.
        still: last ? still(last.input, last.start + last.duration - 0.1, last.look) : null,
      }),
    }],
    duration: WRAP_SECONDS,
    fadeIn: 0,
    fadeOut: credits ? 0.3 : 1,
    music: outroMusic && { file: outroMusic, offset: 0, fadeIn: 0.5, fadeOut: credits ? 0 : 1 },
  };
  add({ kind: 'wrap', label: 'Wrap', chapter: inEveryLanguage('filmChapterWrap'), duration: wrap.duration, job: wrap, cacheKey: { wrap, music: outroMusic && fileIdentity(outroMusic) }, render: (out) => renderStill(wrap, out) });

  if (credits) {
    const job = {
      layers: [{ png: graphic({ type: 'credits', label: inEveryLanguage('filmCreditsLabel'), names, stills: faces }) }],
      duration: credits,
      fadeOut: 1.5,
      music: outroMusic && { file: outroMusic, offset: WRAP_SECONDS, fadeOut: 2 },
    };
    add({ kind: 'credits', label: 'Credits', chapter: inEveryLanguage('filmChapterCredits'), duration: job.duration, job, cacheKey: { job, music: outroMusic && fileIdentity(outroMusic) }, render: (out) => renderStill(job, out) });
  }

  return {
    segments, stills: [...stills.values()], graphics: [...graphics.values()], showTitle,
    voices: [...voices.values()], isolation: { tool, attenuation },
    // For the editing kit, which draws more of the same graphics and grades every clip.
    helpers: { versions, inEveryLanguage, gradeOf, voice, defaultLook, birthdayName },
  };
}

// --- Rendering ---

// `wanted` picks the pieces to render, e.g. only the titles and cards for the editing kit.
async function renderFilm(plan, wanted = () => true) {
  for (const dir of ['segments', 'stills', 'graphics', 'voices']) fs.mkdirSync(path.join(CACHE_DIR, dir), { recursive: true });
  for (const segment of plan.segments) segment.output = path.join(CACHE_DIR, 'segments', `${segment.key}.mp4`);
  const todo = plan.segments.filter((segment) => wanted(segment) && !fs.existsSync(segment.output));

  // Voices first, then stills, then all the graphics in one browser session, then the video.
  const missingVoices = plan.voices.filter((v) => !fs.existsSync(v.file));
  if (missingVoices.length) console.log(`Isolating the voices in ${missingVoices.length} clip(s)...`);
  missingVoices.forEach((v, i) => {
    console.log(`  [${i + 1}/${missingVoices.length}] ${relative(v.input)}`);
    isolateVoice(v, plan.isolation);
  });

  const missingStills = plan.stills.filter((s) => !fs.existsSync(s.file));
  if (missingStills.length) console.log(`Grabbing ${missingStills.length} still(s)...`);
  for (const s of missingStills) extractStill(s.input, s.time, s.file, s.look);

  const missingGraphics = plan.graphics.filter((g) => !fs.existsSync(g.file));
  if (missingGraphics.length) {
    console.log(`Drawing ${missingGraphics.length} graphic(s)...`);
    const graphics = await openGraphics({ width: WIDTH, height: HEIGHT, profileDir: path.join(CACHE_DIR, 'browser-profile') });
    try {
      for (const g of missingGraphics) await graphics.render(g.spec, g.file);
    } finally {
      graphics.close();
    }
  }

  const cached = plan.segments.filter(wanted).length - todo.length;
  console.log(`Rendering ${todo.length} piece(s)${cached ? `, ${cached} already done` : ''}...`);
  todo.forEach((segment, i) => {
    console.log(`  [${i + 1}/${todo.length}] ${segment.label}`);
    segment.render(segment.output);
  });
}

function escapeMetadata(value) {
  return String(value).replace(/[=;#\\\n]/g, (char) => `\\${char}`);
}

function joinSegments(plan, output) {
  const list = path.join(CACHE_DIR, 'concat.txt');
  fs.writeFileSync(list, plan.segments
    .map((segment) => `file '${segment.output.replaceAll('\\', '/').replaceAll("'", "'\\''")}'`)
    .join('\n'));

  // Chapters let you skip from question to question in VLC and most players.
  const chapters = [];
  let time = 0;
  for (const segment of plan.segments) {
    if (segment.chapter) chapters.push({ title: segment.chapter, start: time });
    time += segment.duration;
  }
  const metadata = path.join(CACHE_DIR, 'chapters.txt');
  fs.writeFileSync(metadata, [
    ';FFMETADATA1',
    `title=${escapeMetadata(plan.showTitle)}`,
    ...chapters.flatMap((chapter, i) => [
      '[CHAPTER]',
      'TIMEBASE=1/1000',
      `START=${Math.round(chapter.start * 1000)}`,
      `END=${Math.round((chapters[i + 1]?.start ?? time) * 1000)}`,
      `title=${escapeMetadata(chapter.title)}`,
    ]),
  ].join('\n'));

  const partial = `${output}.partial.mp4`;
  try {
    // The video is copied as is; the audio is re-encoded so the joins are seamless.
    ffmpeg([
      '-f', 'concat', '-safe', '0', '-i', list, '-i', metadata,
      '-map', '0:v', '-map', '0:a', '-map_metadata', '1', '-map_chapters', '1',
      '-c:v', 'copy', '-af', 'aresample=async=1', '-c:a', 'aac', '-b:a', '192k',
      '-movflags', '+faststart', partial,
    ], 'Joining the pieces');
    try {
      fs.renameSync(partial, output);
    } catch (err) {
      throw new UserError(`Could not replace ${relative(output)} (${err.code}). Is it open in a video player? Close it and run this again.`);
    }
  } finally {
    fs.rmSync(partial, { force: true });
  }
  return time;
}

// --- The editing kit: the film's pieces, to finish it in a video editor ---

// npm run export writes compilation/edit-kit, with scripts/edit-kit.md as its README:
// - clips/: every booth clip, whole, as it looks in the film before trimming: graded,
//   1920×1080 at 30 frames a second, so it drops straight onto a timeline. Its first
//   sound track is the cleaned-up voice, the second the sound as recorded, both
//   levelled, for clips where the clean-up sounds worse. Each has its transcript.
// - graphics/: the bug, every name tag and caption on a transparent background, the
//   draft's cards and titles (as PNGs and as rendered videos), and a card for every
//   question asked in the booth.
// - draft-timeline.csv: the draft film piece by piece, with each clip's in and out points.
// Graphics are quick, so they're redrawn every time; a clip is only redone if how it's
// made has changed. "npm run export -- jody" only prepares clips whose path has "jody".
const KIT_DIR = path.join(OUTPUT_DIR, 'edit-kit');
const KIT_GUIDE = path.join(ROOT, 'scripts', 'edit-kit.md');
// Teasing captions, one per row: file, at (seconds into the clip), caption ("Français | English").
const CAPTIONS = path.join(OUTPUT_DIR, 'captions.csv');
const KIT_MIN_SECONDS = 1.5; // shorter clips are skipped questions

// Hours:minutes:seconds:frames, as Kdenlive and most editors show positions.
function timecode(seconds) {
  const frames = Math.round(seconds * FPS);
  const pad = (n) => String(n).padStart(2, '0');
  return [frames / (3600 * FPS), (frames / (60 * FPS)) % 60, (frames / FPS) % 60, frames % FPS].map((n) => pad(Math.floor(n))).join(':');
}

function renderKitClip({ input, duration, hasAudio, grade, voice, title }, output) {
  const args = ['-i', input];
  const filters = [`[0:v]fps=${FPS},${grade ? `${grade},` : ''}scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease:flags=lanczos,` +
    `pad=${WIDTH}:${HEIGHT}:-1:-1:color=black,setsar=1,tpad=stop=-1:stop_mode=clone,format=yuv420p[v]`];
  let tracks;
  if (!hasAudio) {
    args.push('-f', 'lavfi', '-t', String(duration), '-i', 'anullsrc=r=48000:cl=stereo');
    tracks = [{ pad: '[1:a]', name: 'Silence' }];
  } else {
    if (voice) args.push('-i', voice);
    else filters.push('[0:a]asplit[clean][original]');
    tracks = [
      // The voice DeepFilterNet lifted out, if it was there, with the film's polish.
      { source: voice ?? input, pad: voice ? '[1:a]' : '[clean]', before: voiceFilters({ declip: !voice }), name: 'Voix nettoyée · Cleaned voice' },
      { source: input, pad: voice ? '[0:a]' : '[original]', before: '', name: 'Son d’origine · Original sound' },
    ];
  }
  const maps = ['-map', '[v]'];
  tracks.forEach((track, i) => {
    const loudness = track.source ? measureLoudness(track.source, 0, duration, track.before) : null;
    filters.push(`${track.pad}aresample=async=1:first_pts=0${track.before ? `,${track.before}` : ''}${loudness ? `,${loudness}` : ''},aresample=48000,apad[a${i}]`);
    maps.push('-map', `[a${i}]`, `-metadata:s:a:${i}`, `title=${track.name}`, `-metadata:s:a:${i}`, `handler_name=${track.name}`,
      `-disposition:a:${i}`, i === 0 ? 'default' : '0');
  });
  // A keyframe every second, so editors can jump around the clip quickly.
  encode([...args, '-filter_complex', filters.join(';'), ...maps, '-metadata', `title=${title}`, '-g', String(FPS), '-t', String(duration)],
    output, `Preparing ${relative(input)}`);
}

async function exportKit(plan, sheetRows, index, recordingsDir, filter) {
  const { versions, inEveryLanguage, gradeOf, voice, defaultLook, birthdayName } = plan.helpers;
  const inKit = (file) => path.relative(KIT_DIR, file).replaceAll('\\', '/');
  const short = (text) => slugify(text).slice(0, 48).replace(/-+$/, '') || 'untitled';
  const pad2 = (n) => String(n).padStart(2, '0');
  const kitClip = (file) => path.join(KIT_DIR, 'clips', file.replace(/\.[^./\\]+$/, '.mp4'));
  // Early sessions were recorded before the birthday name was set.
  const named = (text) => text.replaceAll(DEFAULTS.birthdayName, birthdayName);

  const graphicsDir = path.join(KIT_DIR, 'graphics');
  fs.rmSync(graphicsDir, { recursive: true, force: true });
  const draws = [];
  const taken = new Set();
  // A graphic to draw, at graphics/<parts>, numbered if two would have the same name.
  const draw = (spec, ...parts) => {
    let file = path.join(graphicsDir, ...parts);
    for (let n = 2; taken.has(file); n++) file = path.join(graphicsDir, ...parts.slice(0, -1), parts.at(-1).replace(/\.png$/, `-${n}.png`));
    taken.add(file);
    draws.push({ spec, file });
    return file;
  };
  const copy = (from, ...parts) => {
    const to = path.join(graphicsDir, ...parts);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    return to;
  };

  // The running order has everyone's names as fixed for the film; the first row is each clip's own.
  const clipRows = new Map();
  for (const row of sheetRows) if (row.file && !clipRows.has(row.file)) clipRows.set(row.file, row);

  draw({ type: 'bug', showTitle: plan.showTitle }, 'bug.png');

  // A name tag per guest, and per visit for guests who came back with a new tagline.
  const taglines = new Map();
  for (const row of clipRows.values()) {
    const name = row.name.trim();
    if (name) taglines.set(name, (taglines.get(name) ?? new Set()).add(row.tagline.trim()));
  }
  const nameTags = new Map();
  for (const row of clipRows.values()) {
    const [name, tagline] = [row.name.trim(), row.tagline.trim()];
    if (!name || nameTags.has(`${name}\n${tagline}`)) continue;
    const time = taglines.get(name).size > 1 && row.file.match(/_(\d\d)-(\d\d)-\d\d_/);
    nameTags.set(`${name}\n${tagline}`, draw({ type: 'lower-third', name, tagline }, 'name-tags', `${short(name)}${time ? `-${time[1]}h${time[2]}` : ''}.png`));
  }

  // A card for every question, on the plain background, for clips the draft doesn't use.
  const label = inEveryLanguage('filmCardLabel');
  const questions = new Set();
  const cardTexts = [
    ...[...clipRows.values()].map((row) => row.card),
    // Clips whose card was cleared in the draft; early sessions said "the birthday person".
    ...index.rows.filter((row) => row.file).map((row) => named(row.question_all_languages || row.question)),
  ];
  for (const card of cardTexts) {
    const [question, ...translations] = versions(card ?? '');
    if (!question || questions.has(question)) continue;
    questions.add(question);
    draw({ type: 'card', label, question, translations, highlight: birthdayName, still: null, showTitle: plan.showTitle }, 'cards', 'every-question', `${short(question)}.png`);
  }

  const captions = (fs.existsSync(CAPTIONS) ? parseCsv(fs.readFileSync(CAPTIONS, 'utf8')).rows : [])
    .map((row, i) => ({ ...row, line: i + 2 }))
    .filter((row) => row.file && row.caption)
    .map((row, i) => {
      const [text, ...translations] = versions(row.caption);
      return { ...row, at: parseSeconds(row.at, 'at', row.line) ?? 0, png: draw({ type: 'caption', text, translations }, 'captions', `${pad2(i + 1)}-${short(text)}.png`) };
    });

  // The draft, piece by piece: its cards and titles are copied as rendered, with the
  // PNGs they were made from. The same draft is laid out on the tracks of a Kdenlive
  // project, bottom to top: the original sound (muted), the cleaned voice, the picture,
  // then the bug, name tags and captions laid over it.
  const timeline = [];
  const placed = new Set();
  const frames = (seconds) => Math.round(seconds * FPS);
  const tracks = {
    original: { name: 'Original sound', kind: 'audio', muted: true, items: [] },
    voice: { name: 'Cleaned voice', kind: 'audio', items: [] },
    picture: { name: 'Picture', kind: 'video', items: [] },
    bug: { name: 'Show title', kind: 'video', items: [] },
    tags: { name: 'Name tags', kind: 'video', items: [] },
    captions: { name: 'Captions', kind: 'video', items: [] },
  };
  const guides = [];
  // An image held from `start` to `end` (in frames) on a track, fading in and out.
  const hold = (track, file, start, end, fade = 0) => {
    const fades = end - start > fade * 3 ? { fadeIn: fade, fadeOut: fade } : {};
    tracks[track].items.push({ clip: inKit(file), start, in: 0, out: end - start - 1, ...fades });
  };
  // The film's zoom ("1.15 50 35") as Kdenlive's Transform effect: the picture made
  // bigger and moved, so the same part of it fills the frame.
  const zoomRect = (value) => {
    if (!parseZoom(value, 0)) return undefined;
    const [zoom, across = 50, down = 50] = value.trim().split(/\s+/).map((part) => Number(part.replace(',', '.')));
    const place = (percent) => clamp((percent / 100 - 1 / (2 * zoom)) / (1 - 1 / zoom), 0, 1);
    const [w, h] = [WIDTH * zoom, HEIGHT * zoom];
    return { x: -(w - WIDTH) * place(across), y: -(h - HEIGHT) * place(down), w, h };
  };
  let at = 0; // in frames, so pieces butt up exactly
  let cards = 0;
  for (const segment of plan.segments) {
    const { job } = segment;
    const length = frames(segment.duration);
    const time = at / FPS;
    const entry = { start: timecode(time), end: timecode((at + length) / FPS), seconds: (length / FPS).toFixed(2) };
    if (segment.kind === 'answer') {
      const { row } = segment;
      const tag = job.overlays.length > 1 ? nameTags.get(`${row.name.trim()}\n${row.tagline.trim()}`) : null;
      const here = captions.filter((caption) => caption.file === row.file && caption.at >= job.start && caption.at < job.start + job.duration);
      here.forEach((caption) => placed.add(caption));

      const clip = { clip: inKit(kitClip(row.file)), start: at, in: frames(job.start), out: frames(job.start) + length - 1, group: at };
      tracks.picture.items.push({ ...clip, zoom: zoomRect(row.zoom) });
      // A few frames of fade on the sound, as in the film, so cuts don't click.
      tracks.voice.items.push({ ...clip, stream: 0, fadeIn: 2, fadeOut: 4 });
      tracks.original.items.push({ ...clip, stream: 1, fadeIn: 2, fadeOut: 4 });
      const bug = tracks.bug.items.at(-1);
      if (bug && bug.start + bug.out + 1 === at) bug.out += length; // one bug across answers in a row
      else hold('bug', path.join(graphicsDir, 'bug.png'), at, at + length);
      if (tag) {
        // In from 0.3 s, out over half a second once the tag has been up for showFor, as in the film.
        const { showFor } = job.overlays[1];
        hold('tags', tag, at + frames(0.3), showFor ? at + frames(showFor + 0.5) : at + length, showFor ? frames(0.4) : 0);
      }
      for (const caption of here) {
        const start = at + frames(caption.at - job.start);
        hold('captions', caption.png, start, Math.min(start + frames(3.5), at + length), frames(0.3));
      }
      Object.assign(entry, {
        piece: `${row.name.trim()}: ${named(row.question)}`,
        media: inKit(kitClip(row.file)),
        clip_in: timecode(job.start),
        clip_out: timecode(job.start + job.duration),
        zoom: row.zoom,
        name_tag: tag ? inKit(tag) : '',
        caption: here.map((caption) => inKit(caption.png)).join(' + '),
        caption_start: here.map((caption) => timecode(time + caption.at - job.start)).join(' + '),
      });
    } else if (segment.kind === 'card') {
      const name = `${pad2(++cards)}-${short(segment.chapter)}`;
      copy(job.layers[0].png, 'cards', `${name}.png`);
      Object.assign(entry, {
        piece: `${segment.row.file ? 'Card' : 'Heading'}: ${segment.chapter.replace(/\s*\n\s*/g, ' ')}`,
        media: inKit(copy(segment.output, 'cards', `${name}.mp4`)),
      });
    } else {
      const layers = job.layers ?? [];
      layers.forEach((layer, i) => copy(layer.png, 'titles', `${segment.kind}${layers.length > 1 ? `-${['background', 'title'][i] ?? i}` : ''}.png`));
      Object.assign(entry, { piece: segment.label, media: inKit(copy(segment.output, 'titles', `${segment.kind}.mp4`)) });
    }
    if (segment.kind !== 'answer') {
      // Cards and titles are rendered with their fades; their sound is silence.
      tracks.picture.items.push({ clip: entry.media, start: at, in: 0, out: length - 1 });
      guides.push({ frame: at, comment: entry.piece.replace(/^(Card|Heading): /, '') });
    }
    timeline.push(entry);
    at += length;
  }
  for (const caption of captions.filter((c) => !placed.has(c))) {
    console.log(`Caption "${caption.caption}" is at ${caption.at}s in ${caption.file}, which isn't in the draft at that point.`);
  }

  console.log(`Drawing ${draws.length} graphics...`);
  const graphics = await openGraphics({ width: WIDTH, height: HEIGHT, profileDir: path.join(CACHE_DIR, 'browser-profile') });
  try {
    for (const { spec, file } of draws) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      await graphics.render(spec, file);
    }
  } finally {
    graphics.close();
  }
  const columns = ['start', 'end', 'seconds', 'piece', 'media', 'clip_in', 'clip_out', 'zoom', 'name_tag', 'caption', 'caption_start'];
  fs.writeFileSync(path.join(KIT_DIR, 'draft-timeline.csv'), formatCsv(columns, timeline));
  fs.copyFileSync(KIT_GUIDE, path.join(KIT_DIR, 'README.md'));

  // Every clip, whole. Remembers how each was made, to redo only what changed.
  const madeFile = path.join(CACHE_DIR, 'edit-kit.json');
  const made = fs.existsSync(madeFile) ? JSON.parse(fs.readFileSync(madeFile, 'utf8')) : {};
  const jobs = index.rows
    .filter((row) => row.file && Number(row.duration_sec) >= KIT_MIN_SECONDS && (!filter || row.file.toLowerCase().includes(filter.toLowerCase())))
    .map((row) => {
      const input = path.resolve(recordingsDir, row.file);
      const sheet = clipRows.get(row.file) ?? row;
      const look = parseLook(sheetRows.find((r) => r.file === row.file && r.look)?.look ?? '', row.file) || defaultLook;
      const { duration, hasAudio } = probe(input);
      const job = {
        input, duration: toFrames(duration), hasAudio, grade: gradeOf(input, look), voice: hasAudio ? voice(input) : null,
        title: `${sheet.name.trim()} · ${named(row.question)}`,
      };
      const key = hash({ RENDER_VERSION, ENCODE_ARGS, job, input: fileIdentity(input) });
      const output = kitClip(row.file);
      const transcript = path.join(OUTPUT_DIR, 'transcripts', row.file.replace(/\.[^./\\]+$/, '.srt'));
      if (fs.existsSync(transcript)) {
        fs.mkdirSync(path.dirname(output), { recursive: true });
        fs.copyFileSync(transcript, output.replace(/\.mp4$/, '.srt'));
      }
      return { file: row.file, job, key, output, done: made[row.file] === key && fs.existsSync(output) };
    });
  const todo = jobs.filter((job) => !job.done);
  const total = todo.reduce((sum, { job }) => sum + job.duration, 0);
  console.log(`Preparing ${todo.length} clip(s), ${Math.round(total / 60)} min of footage${jobs.length > todo.length ? `, ${jobs.length - todo.length} already done` : ''}...`);
  const started = Date.now();
  const failed = [];
  let done = 0;
  for (const [i, { file, job, key, output }] of todo.entries()) {
    const elapsed = (Date.now() - started) / 1000;
    const eta = done > 0 ? ` · about ${Math.ceil((elapsed / done) * (total - done) / 60)} min left` : '';
    console.log(`  [${i + 1}/${todo.length}] ${file} (${Math.round(job.duration)}s)${eta}`);
    try {
      if (job.voice && !fs.existsSync(job.voice)) {
        fs.mkdirSync(path.dirname(job.voice), { recursive: true });
        isolateVoice({ input: job.input, file: job.voice }, plan.isolation);
      }
      fs.mkdirSync(path.dirname(output), { recursive: true });
      renderKitClip(job, output);
      made[file] = key;
      fs.writeFileSync(madeFile, JSON.stringify(made, null, 1));
    } catch (err) {
      if (err instanceof UserError) throw err;
      console.error(err.message); // carry on with the others
      failed.push(file);
    }
    done += job.duration;
  }

  // The Kdenlive project: every clip and graphic in its bin, sorted into folders, and
  // the draft on its timeline. Images are as long as their longest use.
  const longest = new Map();
  for (const item of Object.values(tracks).flatMap((track) => track.items)) {
    longest.set(item.clip, Math.max(longest.get(item.clip) ?? 0, item.out + 1));
  }
  const bin = [];
  for (const row of index.rows.filter((r) => r.file && Number(r.duration_sec) >= KIT_MIN_SECONDS)) {
    const file = kitClip(row.file);
    if (!fs.existsSync(file)) continue;
    const time = row.file.match(/_(\d\d)-(\d\d)-\d\d_/);
    bin.push({
      key: inKit(file), resource: inKit(file), kind: 'av', frames: frames(probe(file).duration),
      name: `${pad2(row.question_number)} · ${named(row.question)}`,
      folder: ['Clips', `${time ? `${time[1]}h${time[2]} · ` : ''}${(clipRows.get(row.file) ?? row).name.trim()}`],
    });
  }
  const folderNames = { 'name-tags': 'Name tags', captions: 'Captions', cards: 'Cards', 'every-question': 'Every question', titles: 'Titles' };
  const graphicFiles = fs.readdirSync(graphicsDir, { recursive: true }).filter((file) => /\.(png|mp4)$/.test(file)).sort();
  for (const file of graphicFiles.map((name) => path.join(graphicsDir, name))) {
    const key = inKit(file);
    const image = file.endsWith('.png');
    bin.push({
      key, resource: key, kind: image ? 'image' : 'av', name: path.basename(file, path.extname(file)),
      frames: image ? Math.max(frames(5), longest.get(key) ?? 0) : frames(probe(file).duration),
      folder: ['Graphics', ...path.relative(graphicsDir, path.dirname(file)).split(path.sep).filter(Boolean).map((part) => folderNames[part] ?? part)],
    });
  }
  const name = slugify(plan.showTitle) || 'film';
  const project = kdenliveProject({
    fps: FPS, width: WIDTH, height: HEIGHT, profile: `atsc_1080p_${FPS}`, profileDescription: `HD 1080p ${FPS} fps`,
    title: plan.showTitle, renderName: `${name}.mp4`, bin, tracks: Object.values(tracks), guides,
  });
  // A project edited since it was made is never overwritten: the new one goes beside it.
  let projectFile = path.join(KIT_DIR, `${name}.kdenlive`);
  if (fs.existsSync(projectFile) && hash(fs.readFileSync(projectFile, 'utf8')) !== made.project) {
    const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, '-');
    projectFile = path.join(KIT_DIR, `${name}-draft-${stamp}.kdenlive`);
    console.log(`${name}.kdenlive has been edited since it was made, so it's kept as it is.`);
  } else {
    made.project = hash(project);
    fs.writeFileSync(madeFile, JSON.stringify(made, null, 1));
  }
  fs.writeFileSync(projectFile, project);
  console.log(`Kdenlive project: ${relative(projectFile)}`);

  console.log(`\nEditing kit: ${relative(KIT_DIR)} (${jobs.length - failed.length} clips, ${draws.length} graphics, and the draft's ${cards} cards and titles copied)`);
  if (failed.length) {
    console.log(`These clips failed, run it again to retry them:\n  ${failed.join('\n  ')}`);
    process.exitCode = 1;
  }
}

// --- Main ---

async function main() {
  const useAll = process.argv.includes('--all');
  for (const [command, name] of [[FFMPEG, 'ffmpeg'], [FFPROBE, 'ffprobe']]) {
    if (spawnSync(command, ['-version'], { stdio: 'ignore' }).error) {
      throw new UserError(`${name} was not found. Install ffmpeg (Linux: sudo apt install ffmpeg, Windows: winget install ffmpeg) or set ${name.toUpperCase()} to its path.`);
    }
  }

  const config = loadConfig();
  const recordingsDir = path.resolve(ROOT, config.recordingsDir);
  const index = readIndex(recordingsDir);
  if (index.rows.length === 0 && !fs.existsSync(RUNNING_ORDER)) {
    throw new UserError(`No clips yet: ${relative(path.join(recordingsDir, 'index.csv'))} is missing or empty.`);
  }

  if (process.argv.includes('--looks')) {
    console.log(`Each session as recorded, with levels, and with colour too: ${relative(previewLooks(index, recordingsDir))}`);
    return;
  }

  const { rows, created, added } = updateRunningOrder(index);
  if (created) console.log(`Created ${relative(RUNNING_ORDER)} with ${rows.length} clips.`);
  else if (added) console.log(`Added ${added} new clip(s) to ${relative(RUNNING_ORDER)}.`);

  const exporting = process.argv.includes('--export');
  const chosen = chooseRows(rows, useAll);
  if (chosen.length === 0 && !exporting) {
    if (!created) console.log(`No clips are numbered in the "order" column of ${relative(RUNNING_ORDER)} yet.`);
    printNextSteps(rows.length);
    return;
  }

  const plan = planFilm(chosen, config, recordingsDir, index.rows.map((row) => row.recorded_at));
  const clipCount = plan.segments.filter((segment) => segment.kind === 'answer').length;
  console.log(`Making a film of ${clipCount} clip(s) in ${plan.segments.length} pieces.`);
  // The kit has every clip whole, so it only needs the draft's titles and cards rendered.
  await renderFilm(plan, (segment) => !exporting || segment.kind !== 'answer');
  if (exporting) {
    const filter = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
    await exportKit(plan, chooseRows(rows, true), index, recordingsDir, filter);
    return;
  }

  const output = path.join(OUTPUT_DIR,`${slugify(plan.showTitle) || 'compilation'}.mp4`);
  const seconds = joinSegments(plan, output);
  const minutes = Math.floor(seconds / 60);
  console.log(`\nDone: ${relative(output)} (${minutes}:${String(Math.round(seconds % 60)).padStart(2, '0')} long)`);
}

main().catch((err) => {
  console.error(err instanceof UserError ? err.message : err);
  process.exitCode = 1;
});
