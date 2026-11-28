// Transcribes every clip with Whisper, so the best moments can be found and trimmed
// without watching 90 minutes of footage.
//
//   npm run transcribe                         Transcribes every clip not done yet.
//   npm run transcribe -- jody                 Only clips whose path contains "jody".
//   npm run transcribe -- jody --language en   Forces a language (e.g. a guest who picked
//                                              French but answered in English). Redoes them.
//   npm run transcribe -- --force              Redoes clips that are already transcribed.
//
// Uses the Whisper filter built into ffmpeg (the gyan.dev "full" builds have it) and a
// whisper.cpp model in models/whisper/, or the one set in WHISPER_MODEL. Get one from
// https://huggingface.co/ggerganov/whisper.cpp, e.g. ggml-large-v3-turbo-q5_0.bin.
//
// Each clip gets compilation/transcripts/<session>/<clip>.jsonl, one line per phrase with
// its start and end in milliseconds, and the same as subtitles in <clip>.srt. Each clip
// is saved as soon as it's done, so a run that stops carries on from where it was.
// compilation/transcripts/transcripts.md puts every
// transcript in one readable file, session by session, with timestamps for trimming.
// Each clip is transcribed in the language its guest picked in the booth, which is
// twice as quick as letting Whisper detect it and avoids guesses on noisy clips.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCsv } from './lib/csv.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FFMPEG = process.env.FFMPEG ?? 'ffmpeg';
const OUTPUT_DIR = path.join(ROOT, 'compilation', 'transcripts');
const MODEL_DIR = path.join(ROOT, 'models', 'whisper');
const MIN_SECONDS = 1.5; // shorter clips are skipped questions
// Phrases Whisper is known to invent over noise or silence, from the subtitles it was
// trained on. They're left in the .jsonl files but kept out of transcripts.md.
const HALLUCINATIONS = [
  /sous-titr/i, /amara\.org/i, /merci d'avoir regard/i, /abonnez-vous/i,
  /thanks? (you )?for watching/i, /subscribe/i, /^\W*$/,
];

class UserError extends Error {}

function findModel() {
  const chosen = process.env.WHISPER_MODEL;
  if (chosen) {
    if (!fs.existsSync(chosen)) throw new UserError(`WHISPER_MODEL "${chosen}" was not found.`);
    return path.resolve(chosen);
  }
  const models = fs.existsSync(MODEL_DIR) ? fs.readdirSync(MODEL_DIR).filter((f) => /^ggml-.*\.bin$/.test(f)) : [];
  if (models.length === 0) {
    throw new UserError(`No Whisper model in ${path.relative(process.cwd(), MODEL_DIR)}. Download one, e.g.\n` +
      '  https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin');
  }
  return path.join(MODEL_DIR, models.sort().at(-1));
}

// A path as an ffmpeg filter option value: escaped for the option, then quoted for the graph.
function filterPath(file) {
  return `'${file.replaceAll('\\', '/').replace(/[\\':]/g, '\\$&')}'`;
}

function formatTime(ms) {
  const seconds = ms / 1000;
  return `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, '0')}`;
}

// The same phrases as subtitles, for watching a clip in VLC or importing into an editor.
function toSrt(phrases) {
  const time = (ms) => {
    const date = new Date(Math.max(0, Math.round(ms)));
    return `${date.toISOString().slice(11, 19)},${String(date.getUTCMilliseconds()).padStart(3, '0')}`;
  };
  return phrases.map((p, i) => `${i + 1}\r\n${time(p.start)} --> ${time(p.end)}\r\n${p.text}\r\n`).join('\r\n');
}

function formatDuration(seconds) {
  const minutes = Math.round(seconds / 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}` : `${minutes} min`;
}

function readPhrases(file) {
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
    try {
      const phrase = JSON.parse(line);
      return [{ start: phrase.start, end: phrase.end, text: String(phrase.text ?? '').trim() }];
    } catch {
      // The Whisper filter doesn't escape quotes inside the text, like: "text":"She said, "Ah, yes""
      const match = /^\{"start":(\d+),"end":(\d+),"text":"(.*)"\}\s*$/.exec(line);
      return match ? [{ start: Number(match[1]), end: Number(match[2]), text: match[3].trim() }] : [];
    }
  });
}

function transcribe(clip, model) {
  fs.mkdirSync(path.dirname(clip.output), { recursive: true });
  const partial = `${clip.output}.partial`;
  fs.rmSync(partial, { force: true });
  // A queue longer than any clip makes Whisper see each clip whole, like whisper-cli does.
  const whisper = [
    `model=${filterPath(path.relative(ROOT, model))}`,
    `language=${clip.language}`,
    'queue=120',
    'use_gpu=false',
    'format=json',
    `destination=${filterPath(path.relative(ROOT, partial))}`,
  ].join(':');
  const result = spawnSync(FFMPEG, [
    '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'error', '-y',
    '-i', clip.input, '-vn', '-af', `aresample=16000,whisper=${whisper}`, '-f', 'null', '-',
  ], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw new UserError(`Could not run ${FFMPEG}: ${result.error.message}`);
  if (result.status !== 0) {
    fs.rmSync(partial, { force: true });
    const log = result.stderr.split('\n').filter((line) => line && !/^(whisper_|ggml_|load_backend)/.test(line));
    throw new Error(`Transcribing ${clip.file} failed:\n${log.slice(-10).join('\n')}`);
  }
  if (!fs.existsSync(partial)) fs.writeFileSync(partial, ''); // nothing was said
  fs.renameSync(partial, clip.output);
}

function writeSummary(clips) {
  const sessions = new Map();
  for (const clip of clips) {
    if (!sessions.has(clip.session)) sessions.set(clip.session, []);
    sessions.get(clip.session).push(clip);
  }
  const lines = ['# Transcripts', '',
    'Times are seconds into each clip, ready for the start and end columns of the running order.',
    'Clips shorter than 1.5 seconds were skipped questions and are left out.', ''];
  for (const [session, sessionClips] of sessions) {
    const first = sessionClips[0];
    lines.push(`## ${first.name}${first.tagline ? ` · ${first.tagline}` : ''}`, '',
      `\`${session}\` · ${first.language}`, '');
    for (const clip of sessionClips) {
      const phrases = readPhrases(clip.output);
      const kept = (phrases ?? []).filter((p) => !HALLUCINATIONS.some((pattern) => pattern.test(p.text)));
      if (phrases) fs.writeFileSync(clip.output.replace(/\.jsonl$/, '.srt'), toSrt(kept));
      const speech = kept.length ? ` · speech ${formatTime(kept[0].start)}–${formatTime(kept.at(-1).end)}` : '';
      lines.push(`### ${clip.number}. ${clip.question}`, '',
        `\`${clip.file}\` · ${clip.duration.toFixed(1)}s · ${clip.section}${speech}`, '');
      if (phrases === null) lines.push('_Not transcribed yet._');
      else if (kept.length === 0) lines.push('_Nothing intelligible._');
      else for (const p of kept) lines.push(`- \`${formatTime(p.start)}\` ${p.text}`);
      lines.push('');
    }
  }
  const summary = path.join(OUTPUT_DIR, 'transcripts.md');
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(summary, lines.join('\n'));
  return summary;
}

function main() {
  const args = process.argv.slice(2);
  const option = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args.splice(i, 2)[1] : undefined;
  };
  const forcedLanguage = option('--language');
  const force = args.includes('--force') || Boolean(forcedLanguage);
  const filter = args.find((arg) => !arg.startsWith('--'));

  if (spawnSync(FFMPEG, ['-version'], { stdio: 'ignore' }).error) {
    throw new UserError(`ffmpeg was not found. Install it or set FFMPEG to its path.`);
  }
  const filters = spawnSync(FFMPEG, ['-hide_banner', '-filters'], { encoding: 'utf8' }).stdout ?? '';
  if (!/\swhisper\s/.test(filters)) {
    throw new UserError('This ffmpeg has no Whisper filter. Use ffmpeg 8 or newer built with whisper.cpp ' +
      '(on Windows, the gyan.dev "full" build: winget install Gyan.FFmpeg).');
  }

  const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  const recordingsDir = path.resolve(ROOT, config.recordingsDir ?? 'recordings');
  const indexPath = path.join(recordingsDir, 'index.csv');
  if (!fs.existsSync(indexPath)) throw new UserError(`No clips yet: ${indexPath} is missing.`);

  const clips = parseCsv(fs.readFileSync(indexPath, 'utf8')).rows
    .filter((row) => row.file && Number(row.duration_sec) >= MIN_SECONDS)
    .map((row) => ({
      file: row.file,
      input: path.join(recordingsDir, row.file),
      output: path.join(OUTPUT_DIR, row.file.replace(/\.[^./\\]+$/, '.jsonl')),
      session: row.session_folder,
      name: row.name,
      tagline: row.tagline,
      number: row.question_number,
      question: row.question,
      section: row.section,
      duration: Number(row.duration_sec),
      language: forcedLanguage ?? (['fr', 'en'].includes(row.language) ? row.language : 'auto'),
    }));

  const todo = clips.filter((clip) =>
    (!filter || clip.file.toLowerCase().includes(filter.toLowerCase())) &&
    (force || !fs.existsSync(clip.output)));
  if (todo.length === 0) {
    console.log(filter && !clips.some((clip) => clip.file.includes(filter)) ? `No clip matches "${filter}".` : 'Every clip is already transcribed.');
  } else {
    const model = findModel();
    const total = todo.reduce((sum, clip) => sum + clip.duration, 0);
    console.log(`Transcribing ${todo.length} clip(s), ${formatDuration(total)} of audio, with ${path.basename(model)}.`);
    const started = Date.now();
    let done = 0;
    for (const [i, clip] of todo.entries()) {
      const elapsed = (Date.now() - started) / 1000;
      const eta = done > 0 ? ` · about ${formatDuration((elapsed / done) * (total - done))} left` : '';
      console.log(`  [${i + 1}/${todo.length}] ${clip.file} (${clip.duration.toFixed(0)}s, ${clip.language})${eta}`);
      try {
        transcribe(clip, model);
      } catch (err) {
        if (err instanceof UserError) throw err;
        console.error(err.message); // carry on with the others
      }
      done += clip.duration;
      writeSummary(clips); // so the transcripts can be read while the rest are running
    }
  }
  const summary = writeSummary(clips);
  console.log(`\nTranscripts: ${path.relative(process.cwd(), summary)}`);
}

try {
  main();
} catch (err) {
  console.error(err instanceof UserError ? err.message : err);
  process.exitCode = 1;
}
