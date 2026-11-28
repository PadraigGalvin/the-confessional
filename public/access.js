// The code page, for online mode: swaps a code (from the link, or typed in) for the
// booth's cookie, then reloads into the booth or the settings at the same address.
// The booth's settings aren't readable yet, so it speaks the browser's language.

import { STRINGS, stringsFor } from './strings.js';

const $ = (id) => document.getElementById(id);

const forSettings = location.pathname.startsWith('/settings');
const params = new URLSearchParams(location.search);
const browserLanguages = navigator.languages.map((tag) => tag.slice(0, 2).toLowerCase());
const language = browserLanguages.find((code) => STRINGS[code]) ?? document.documentElement.lang;
const text = stringsFor(language, true);

document.documentElement.lang = language;
for (const el of document.querySelectorAll('[data-text]')) el.textContent = text[el.dataset.text];
$('access-title').textContent = forSettings ? text.accessTitleAdmin : text.accessTitle;
$('access-note').textContent = forSettings ? text.accessNoteAdmin : text.accessNote;

function showError(message) {
  $('access-error').textContent = message;
  $('access-error').hidden = !message;
}

function errorFor(res) {
  if (res.ok) return text.accessGuestCode; // a working code, but the settings need the organiser's
  if (res.status === 429) return text.accessTooMany;
  if (res.status === 400 || res.status === 403) return text.accessWrong;
  return text.errorNoServer;
}

async function tryCode(code) {
  $('start-button').disabled = true;
  showError('');
  let res;
  let data = {};
  try {
    res = await fetch('/api/access', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code }),
    });
    data = await res.json().catch(() => ({}));
  } catch {
    $('start-button').disabled = false;
    return showError(text.errorNoServer);
  }
  if (res.ok && (!forSettings || data.role === 'admin')) {
    // Reload without the code, so it doesn't stay in the address bar or the history.
    params.delete('code');
    const query = params.toString();
    location.replace(`${location.pathname}${query ? `?${query}` : ''}`);
    return;
  }
  $('start-button').disabled = false;
  showError(errorFor(res));
  $('code').select();
}

$('access-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const code = $('code').value.trim();
  if (code) tryCode(code);
});

const linked = params.get('code');
if (linked) {
  $('code').value = linked;
  tryCode(linked);
} else if (!matchMedia('(pointer: coarse)').matches) {
  $('code').focus();
}
