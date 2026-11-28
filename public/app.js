// Confession booth front end: camera preview, session flow, and per-question
// recording. Each question is its own MediaRecorder, streamed to the server in
// small chunks so a crash loses at most a couple of seconds.
//
// In online mode, guests are on their own phone or laptop, over their own internet:
// uploads keep retrying for minutes, the wrap screen waits until everything has been
// sent, and the page stays there instead of resetting for the next guest.

import { cameraErrorMessage, findDevice, mediaConstraints } from './media.js';
import { STRINGS, stringsFor } from './strings.js';

const $ = (id) => document.getElementById(id);

// MP4 with AAC audio is the friendliest for video editors; fall back from there.
const MIME_CANDIDATES = [
  'video/mp4;codecs=avc1.640028,mp4a.40.2',
  'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
  'video/mp4;codecs=avc1.640028,opus',
  'video/mp4;codecs=avc1.42E01E,opus',
  'video/mp4',
  'video/webm;codecs=vp9,opus',
  'video/webm;codecs=vp8,opus',
  'video/webm',
];
const CHUNK_MS = 2000;
const NEXT_GUARD_MS = 1000; // ignore Next this soon after a question appears, so a double-press can't skip one
// The booth's server is on the same computer, so a chunk that fails three times won't
// get through. Online, a guest's wifi can drop for a while, so keep trying for about 6 minutes.
const UPLOAD_ATTEMPTS = { booth: 3, online: 30 };
const UPLOAD_RETRY_MAX_MS = 15000;
const PROGRESS_MS = 500;
const HURRY_SECONDS = 10;
const SCREENS = ['loading', 'start', 'countdown', 'question', 'thanks', 'error'];
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const booth = document.querySelector('.booth');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

let settings = null;
let stream = null;
let mimeType = '';
let session = null;
// Until the settings arrive, a booth that isn't on this computer is taken to be online,
// so "can't reach the server" says the right thing.
let online = !LOCAL_HOSTS.has(location.hostname);
let language = 'en'; // the guest's language, picked on the start screen
let text = STRINGS.en; // everything on screen, in that language
const uploads = { pendingBytes: 0, lost: 0 }; // recorded but not yet on the server, and given up on

// --- Small helpers ---

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function show(screen) {
  for (const name of SCREENS) $(`screen-${name}`).hidden = name !== screen;
  booth.dataset.state = screen;
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

function formatSeconds(total) {
  const minutes = Math.floor(total / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return text.timeLeft(`${minutes}:${seconds}`);
}

// --- Language ---

// Puts the whole page in one language: every data-text element, plus the start
// screen's text that depends on the settings.
function setLanguage(code) {
  language = STRINGS[code] ? code : 'en';
  text = stringsFor(language, online);
  document.documentElement.lang = language;
  for (const el of document.querySelectorAll('[data-text]')) el.textContent = text[el.dataset.text];
  for (const el of document.querySelectorAll('[data-text-placeholder]')) el.placeholder = text[el.dataset.textPlaceholder];
  for (const el of document.querySelectorAll('[data-text-aria-label]')) el.setAttribute('aria-label', text[el.dataset.textAriaLabel]);
  for (const button of $('language-switch').children) button.setAttribute('aria-pressed', String(button.lang === language));
  if (settings) {
    $('tagline').placeholder = text.taglinePlaceholder(settings.birthdayName);
    $('start-note').textContent = text.startNote(settings.questionsPerSession, settings.maxSecondsPerQuestion, settings.birthdayName);
  }
}

// One button per language, each named in its own language. The page reloads after
// every guest, so the next guest starts in the first language again.
function buildLanguageSwitch(languages) {
  const box = $('language-switch');
  box.setAttribute('aria-label', languages.map((code) => STRINGS[code].languageLabel).join(' · '));
  box.replaceChildren(...languages.map((code) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.lang = code;
    button.textContent = STRINGS[code].languageName;
    // Keep the cursor in the name tag, so the guest can carry on typing.
    button.addEventListener('mousedown', (event) => event.preventDefault());
    button.addEventListener('click', () => setLanguage(code));
    return button;
  }));
  box.hidden = languages.length < 2;
}

// --- Camera & screen ---

// Device labels are only readable once permission is granted, so open the
// defaults first, then switch if config.json names a specific camera or mic.
// Online, the camera and mic in config.json are the organiser's, not the guest's,
// so guests get their own defaults, with the selfie camera on a phone.
async function startCamera() {
  stream = await navigator.mediaDevices.getUserMedia(mediaConstraints(undefined, undefined, online ? 'user' : undefined));
  if (online) {
    $('preview').srcObject = stream;
    watchForDisconnect();
    return;
  }

  const devices = await navigator.mediaDevices.enumerateDevices();
  const labels = (kind) => devices.filter((d) => d.kind === kind).map((d) => `"${d.label}"`).join(', ');
  console.log(`Cameras: ${labels('videoinput')}`);
  console.log(`Microphones: ${labels('audioinput')}`);

  const pick = (kind, name) => {
    if (!name) return undefined;
    const device = findDevice(devices, kind, name);
    if (!device) console.warn(`No ${kind} matching "${name}", using the default`);
    return device?.deviceId;
  };
  const cameraId = pick('videoinput', settings.cameraName);
  const microphoneId = pick('audioinput', settings.microphoneName);
  if (cameraId || microphoneId) {
    for (const track of stream.getTracks()) track.stop();
    stream = await navigator.mediaDevices.getUserMedia(mediaConstraints(cameraId, microphoneId));
  }

  $('preview').srcObject = stream;
  watchForDisconnect();
}

function watchForDisconnect() {
  for (const track of stream.getTracks()) {
    track.addEventListener('ended', () => fail(text.errorDisconnected));
  }
}

// Turns the camera light off once the guest is done. stop() doesn't fire `ended`.
function stopCamera() {
  for (const track of stream?.getTracks() ?? []) track.stop();
}

async function keepScreenAwake() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  try {
    await navigator.wakeLock.request('screen');
  } catch (err) {
    console.warn('Screen wake lock unavailable:', err.message);
  }
}

// --- Recording ---

// True once the chunk is on the server, false if it was given up on.
async function uploadChunk(sessionId, clipNumber, seq, blob, type) {
  const attempts = UPLOAD_ATTEMPTS[online ? 'online' : 'booth'];
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const res = await fetch(`/api/session/${sessionId}/clip/${clipNumber}/chunk?seq=${seq}`, {
        method: 'POST',
        headers: { 'Content-Type': type },
        body: blob,
      });
      if (res.ok) return true;
      const { error } = await res.json().catch(() => ({}));
      // 4xx won't fix itself on retry (e.g. the server restarted and forgot the session).
      if (res.status < 500) {
        console.error(`Chunk ${seq} of clip ${clipNumber} rejected: ${error ?? res.status}`);
        return false;
      }
    } catch (err) {
      console.warn(`Chunk ${seq} of clip ${clipNumber} failed (attempt ${attempt}):`, err.message);
    }
    if (attempt < attempts) await sleep(Math.min(500 * 2 ** (attempt - 1), UPLOAD_RETRY_MAX_MS));
  }
  console.error(`Gave up uploading chunk ${seq} of clip ${clipNumber}`);
  return false;
}

function startClip(sessionId, clipNumber) {
  const recorder = new MediaRecorder(stream, {
    mimeType,
    videoBitsPerSecond: settings.videoBitsPerSecond,
    audioBitsPerSecond: 128_000,
  });
  const startedAt = new Date().toISOString();
  let seq = 0;
  let queue = Promise.resolve(); // sequential, so chunks are appended in order

  recorder.addEventListener('dataavailable', (event) => {
    if (event.data.size === 0) return;
    const chunkSeq = seq++;
    const { size } = event.data;
    uploads.pendingBytes += size;
    queue = queue
      .then(() => uploadChunk(sessionId, clipNumber, chunkSeq, event.data, recorder.mimeType || mimeType))
      .then((sent) => {
        uploads.pendingBytes -= size;
        if (!sent) uploads.lost += 1;
      });
  });
  recorder.addEventListener('error', (event) => console.error(`Recorder error on clip ${clipNumber}:`, event.error));
  const stopped = new Promise((resolve) => recorder.addEventListener('stop', resolve, { once: true }));
  recorder.start(CHUNK_MS);

  return {
    stopped,
    async finish(endedBy) {
      const endedAt = new Date().toISOString();
      if (recorder.state !== 'inactive') recorder.stop();
      await stopped;
      await queue;
      await postJson(`/api/session/${sessionId}/clip/${clipNumber}/end`, { startedAt, endedAt, endedBy })
        .catch((err) => console.error(`Could not finish clip ${clipNumber}:`, err.message));
    },
  };
}

// --- Session flow ---

async function beginSession(name, tagline) {
  const data = await postJson('/api/session', { name, tagline, language });
  settings = data.settings;
  session = {
    id: data.sessionId,
    name,
    questions: data.questions,
    index: -1,
    clip: null,
    clips: [],
    finishing: [],
    questionShownAt: 0,
    timerInterval: null,
    timerTimeout: null,
    ending: false,
  };
  $('lower-name').textContent = name;
  $('lower-tagline').textContent = tagline;
  await runCountdown(settings.countdownSeconds);
  if (session.ending) return; // the camera failed during the countdown
  showQuestion(0);
}

async function runCountdown(seconds) {
  if (seconds <= 0) return;
  show('countdown');
  const numeral = $('countdown-number');
  for (let n = seconds; n > 0; n--) {
    numeral.textContent = n;
    if (!reducedMotion.matches) {
      numeral.animate(
        [{ opacity: 0, transform: 'scale(1.35)' }, { opacity: 1, transform: 'scale(1)' }],
        { duration: 450, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
      );
    }
    await sleep(1000);
  }
}

function showQuestion(index) {
  const { questions } = session;
  session.index = index;
  session.questionShownAt = performance.now();
  $('question-progress').textContent = text.questionProgress(index + 1, questions.length);
  $('question-text').textContent = questions[index];
  $('next-label').textContent = index === questions.length - 1 ? text.finish : text.nextQuestion;
  show('question');
  $('rec-badge').hidden = false;
  session.clip = startClip(session.id, index + 1);
  session.clips.push(session.clip);
  startTimer(settings.maxSecondsPerQuestion);
}

function startTimer(seconds) {
  const fill = $('timer-fill');
  for (const animation of fill.getAnimations()) animation.cancel();
  fill.animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], { duration: seconds * 1000, fill: 'forwards' });

  const deadline = performance.now() + seconds * 1000;
  const update = () => {
    const left = Math.max(0, Math.ceil((deadline - performance.now()) / 1000));
    $('timer-label').textContent = formatSeconds(left);
    $('screen-question').classList.toggle('is-hurry', left <= HURRY_SECONDS);
  };
  update();
  session.timerInterval = setInterval(update, 250);
  session.timerTimeout = setTimeout(() => advance('timer'), seconds * 1000);
}

function stopTimer() {
  clearInterval(session.timerInterval);
  clearTimeout(session.timerTimeout);
}

function advance(endedBy) {
  if (!session || session.ending || booth.dataset.state !== 'question') return;
  if (endedBy === 'next' && performance.now() - session.questionShownAt < NEXT_GUARD_MS) return;
  stopTimer();
  // Finish the old clip in the background while the next one starts, so there's no gap.
  session.finishing.push(session.clip.finish(endedBy));
  if (session.index + 1 < session.questions.length) {
    showQuestion(session.index + 1);
  } else {
    endSession('completed');
  }
}

function endEarly() {
  if (!session || session.ending || booth.dataset.state !== 'question') return;
  stopTimer();
  session.finishing.push(session.clip.finish('escape'));
  endSession('ended-early');
}

async function finalizeSession(current, status) {
  await Promise.all(current.finishing);
  await postJson(`/api/session/${current.id}/end`, { status })
    .catch((err) => console.error('Could not finish session:', err.message));
}

// Hold the guest's last second on screen, like the end of a reality TV segment.
function freezeFrame() {
  const video = $('preview');
  const canvas = $('freeze-frame');
  if (!video.videoWidth) return;
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  canvas.hidden = false;
}

async function endSession(status) {
  session.ending = true;
  $('rec-badge').hidden = true;
  const finalized = finalizeSession(session, status);

  freezeFrame();
  const name = document.createElement('mark');
  name.textContent = `${session.name}.`;
  $('thanks-title').replaceChildren(text.thanksTitle, document.createElement('br'), name);
  const answered = session.index + 1;
  show('thanks');
  if (online) return wrapUpOnline(finalized, answered);
  for (let left = settings.thankYouSeconds; left > 0; left--) {
    $('thanks-note').textContent = text.thanksNote(answered, left);
    await sleep(1000);
  }
  await finalized;
  // A fresh page per session keeps a multi-day run free of leaks and stale state.
  location.reload();
}

// Online, the guest is alone with a possibly slow connection: say how much is still
// being sent until it's all on the server, then let them go (or record more).
async function wrapUpOnline(finalized, answered) {
  Promise.all(session.clips.map((clip) => clip.stopped)).then(stopCamera);
  const note = $('thanks-note');
  const progress = () => { note.textContent = text.thanksSending(uploads.pendingBytes); };
  progress();
  const ticker = setInterval(progress, PROGRESS_MS);
  await finalized;
  clearInterval(ticker);
  session.saved = true;
  note.textContent = uploads.lost > 0 ? text.thanksIncomplete : text.thanksSaved(answered);
  $('record-more').hidden = false;
  $('record-more').focus();
}

function fail(message) {
  if (session && !session.ending) {
    session.ending = true;
    stopTimer();
    if (session.clip) session.finishing.push(session.clip.finish('escape'));
    finalizeSession(session, 'ended-early');
  }
  $('rec-badge').hidden = true;
  $('error-message').textContent = message;
  show('error');
}

// --- Wiring ---

// Enter after the name moves on to the tagline; Enter there (or the button) rolls the camera.
$('name').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || !$('name').value.trim()) return;
  event.preventDefault();
  $('tagline').focus();
});

$('start-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const name = $('name').value.trim();
  if (!name) return;
  $('start-button').disabled = true;
  try {
    await beginSession(name, $('tagline').value.trim());
  } catch (err) {
    console.error('Could not start session:', err);
    fail(text.errorNoSession);
  }
});

$('next-button').addEventListener('click', () => advance('next'));
$('retry-button').addEventListener('click', () => location.reload());
$('record-more').addEventListener('click', () => location.reload());

// Online, closing the tab mid-session or before the last answer is sent loses footage,
// so the browser asks first.
addEventListener('beforeunload', (event) => {
  if (online && (uploads.pendingBytes > 0 || (session && !session.saved))) event.preventDefault();
});

// Only between guests, so a session is never cut off mid-answer.
const SETTINGS_SHORTCUT_STATES = ['loading', 'start', 'error'];

document.addEventListener('keydown', (event) => {
  if (event.ctrlKey && event.key === ',' && SETTINGS_SHORTCUT_STATES.includes(booth.dataset.state)) {
    location.assign('/settings');
    return;
  }
  if (booth.dataset.state !== 'question' || event.repeat) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    endEarly();
  } else if ([' ', 'Enter', 'ArrowRight'].includes(event.key) && event.target !== $('next-button')) {
    // When the button itself has focus, its own click handles Space and Enter.
    event.preventDefault();
    advance('next');
  }
});

document.addEventListener('visibilitychange', keepScreenAwake);

// Online, guests start in their browser's language when the booth speaks it.
function preferredLanguage(languages) {
  if (!online) return languages[0];
  const browser = navigator.languages.map((tag) => tag.slice(0, 2).toLowerCase());
  return browser.find((code) => languages.includes(code)) ?? languages[0];
}

async function init() {
  $('error-settings').hidden = online;
  setLanguage(document.documentElement.lang);
  keepScreenAwake();
  let res;
  try {
    res = await fetch('/api/settings');
  } catch {
    return fail(text.errorNoServer);
  }
  // Signed out, for example because the code was changed: the server shows the code page.
  if (res.status === 401) return location.reload();
  if (!res.ok) return fail(text.errorNoServer);
  settings = await res.json();
  online = settings.mode === 'online';
  $('error-settings').hidden = online; // guests can't open the settings
  // The first language in config.json is the default, and names the show.
  const languages = settings.languages.filter((code) => STRINGS[code]);
  if (languages.length === 0) languages.push('en');
  buildLanguageSwitch(languages);
  setLanguage(preferredLanguage(languages));

  mimeType = MIME_CANDIDATES.find((type) => window.MediaRecorder?.isTypeSupported(type)) ?? '';
  if (!mimeType) return fail(text.errorNoRecorder);
  console.log(`Recording as ${mimeType}`);

  try {
    await startCamera();
  } catch (err) {
    console.error('getUserMedia failed:', err);
    return fail(cameraErrorMessage(err, text));
  }

  $('show-title').textContent = `${settings.birthdayName} · ${STRINGS[languages[0]].showName}`;
  show('start');
  // On a phone, the keyboard would cover the screen before the guest has read it.
  if (!matchMedia('(pointer: coarse)').matches) $('name').focus();
}

init();
