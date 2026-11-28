// Copies the recordings from the online booth to this computer, ready for
// npm run compile. Only new and changed files are downloaded, so run it as often as
// you like while guests are still recording. Nothing on this computer is deleted.
//
//   npm run pull -- https://booth.galvin.io
//   npm run pull -- https://booth.galvin.io --to recordings-mae
//
// It asks for the organiser's code, or reads it from BOOTH_ADMIN_CODE. The address can
// also come from BOOTH_URL. Without --to, clips go in recordingsDir from config.json.
// New rows are added to the index.csv there rather than replacing it, so the folder
// can already hold clips from somewhere else.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { formatCsv, parseCsv } from './lib/csv.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INDEX = 'index.csv';
// What the server lists: "index.csv", or "<session folder>/<file>", never starting with a dot.
const SAFE_PATH = /^[^/\\.][^/\\]*(\/[^/\\.][^/\\]*)?$/;

class UserError extends Error {}

function parseArgs(argv) {
  const args = { url: process.env.BOOTH_URL ?? '', to: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--to') args.to = argv[++i];
    else if (argv[i].startsWith('--to=')) args.to = argv[i].slice('--to='.length);
    else args.url = argv[i];
  }
  return args;
}

const megabytes = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

// A folder as config.json would name it: relative to this project when it's inside it.
function folderName(dir) {
  const relative = path.relative(ROOT, dir);
  return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : dir;
}

async function askForCode() {
  if (process.env.BOOTH_ADMIN_CODE) return process.env.BOOTH_ADMIN_CODE;
  if (!process.stdin.isTTY) throw new UserError("Set BOOTH_ADMIN_CODE to the organiser's code.");
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await prompt.question("Organiser's code: ")).trim();
  } finally {
    prompt.close();
  }
}

async function signIn(base, code) {
  let res;
  try {
    res = await fetch(`${base}/api/access`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
  } catch (err) {
    throw new UserError(`Can't reach ${base}: ${err.cause?.message ?? err.message}`);
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 429) throw new UserError('Too many wrong codes. Wait a few minutes, then try again.');
  if (!res.ok) throw new UserError(`${base} said: ${data.error ?? `HTTP ${res.status}`}`);
  if (data.role !== 'admin') throw new UserError("That's the guests' code. Downloading needs the organiser's.");
  // A booth in booth mode has no codes, and so sends no cookie.
  return res.headers.getSetCookie().map((cookie) => cookie.split(';')[0]).join('; ');
}

async function getJson(base, cookie, route) {
  const res = await fetch(`${base}${route}`, { headers: { Cookie: cookie } });
  if (!res.ok) throw new UserError(`${route}: HTTP ${res.status}`);
  return res.json();
}

function fileUrl(base, file) {
  return `${base}/api/recordings/${file.split('/').map(encodeURIComponent).join('/')}`;
}

async function download(base, cookie, file, target) {
  const res = await fetch(fileUrl(base, file.path), { headers: { Cookie: cookie } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  await fsp.mkdir(path.dirname(target), { recursive: true });
  const part = `${target}.part`;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(part));
  await fsp.rename(part, target);
  // The server's time, so the next pull can tell the file hasn't changed.
  const modified = new Date(file.modified);
  await fsp.utimes(target, modified, modified);
}

async function isUpToDate(target, file) {
  const stat = await fsp.stat(target).catch(() => null);
  return stat?.size === file.size && Math.round(stat.mtimeMs) === file.modified;
}

// Adds the server's rows that this index.csv doesn't have yet, matched by file.
// Returns how many were added.
async function mergeIndex(indexPath, serverText) {
  const remote = parseCsv(serverText);
  if (!fs.existsSync(indexPath)) {
    await fsp.writeFile(indexPath, serverText);
    return remote.rows.length;
  }
  const local = parseCsv(await fsp.readFile(indexPath, 'utf8'));
  const known = new Set(local.rows.map((row) => row.file));
  const added = remote.rows.filter((row) => row.file && !known.has(row.file));
  if (added.length === 0) return 0;
  const columns = [...local.columns, ...remote.columns.filter((column) => !local.columns.includes(column))];
  await fsp.writeFile(`${indexPath}.tmp`, formatCsv(columns, [...local.rows, ...added], local.delimiter));
  await fsp.rename(`${indexPath}.tmp`, indexPath);
  return added.length;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const base = args.url.replace(/\/+$/, '');
  if (!/^https?:\/\//.test(base)) {
    throw new UserError('Give the booth\'s address, like: npm run pull -- https://booth.galvin.io');
  }
  const config = JSON.parse(await fsp.readFile(path.join(ROOT, 'config.json'), 'utf8'));
  const dest = path.resolve(ROOT, args.to ?? config.recordingsDir ?? 'recordings');

  const cookie = await signIn(base, await askForCode());
  const { sessions, files } = await getJson(base, cookie, '/api/recordings');
  const unsafe = files.filter((file) => !SAFE_PATH.test(file.path));
  if (unsafe.length > 0) throw new UserError(`The server listed unexpected paths: ${unsafe.map((file) => file.path).join(', ')}`);

  console.log(`${sessions.length} session${sessions.length === 1 ? '' : 's'} on ${base}. Copying to ${folderName(dest)}`);
  const inProgress = sessions.filter((session) => session.status === 'in-progress');
  if (inProgress.length > 0) {
    console.log(`Still recording, so left for next time: ${inProgress.map((session) => session.name).join(', ')}`);
  }

  let downloaded = 0;
  let bytes = 0;
  const failed = [];
  for (const file of files.filter((entry) => entry.path !== INDEX)) {
    const target = path.join(dest, ...file.path.split('/'));
    if (await isUpToDate(target, file)) continue;
    process.stdout.write(`  ${file.path} (${megabytes(file.size)})\n`);
    try {
      await download(base, cookie, file, target);
      downloaded++;
      bytes += file.size;
    } catch (err) {
      failed.push(file.path);
      console.error(`    failed: ${err.message}`);
    }
  }

  let added = 0;
  if (files.some((file) => file.path === INDEX)) {
    const res = await fetch(fileUrl(base, INDEX), { headers: { Cookie: cookie } });
    if (!res.ok) throw new UserError(`${INDEX}: HTTP ${res.status}`);
    await fsp.mkdir(dest, { recursive: true });
    added = await mergeIndex(path.join(dest, INDEX), await res.text());
  }

  console.log(downloaded === 0 && added === 0
    ? 'Already up to date.'
    : `Downloaded ${downloaded} file${downloaded === 1 ? '' : 's'} (${megabytes(bytes)}), and added ${added} clip${added === 1 ? '' : 's'} to ${INDEX}.`);
  if (failed.length > 0) {
    console.error(`${failed.length} file${failed.length === 1 ? '' : 's'} failed. Run npm run pull again to retry.`);
    process.exitCode = 1;
  }
  if (args.to && path.resolve(ROOT, config.recordingsDir ?? 'recordings') !== dest) {
    console.log(`To make the film from these clips, set "recordingsDir": ${JSON.stringify(folderName(dest))} in config.json.`);
  }
}

main().catch((err) => {
  console.error(err instanceof UserError ? err.message : err);
  process.exitCode = 1;
});
