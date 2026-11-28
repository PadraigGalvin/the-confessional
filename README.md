# Confession booth

A webcam confession booth for a birthday weekend, styled like a reality TV talking head. Guests type their names, then answer a few random questions on camera, in French or English. They see themselves full screen with a name tag in the lower third, and each question appears at the top, just under the webcam. Each answer is saved as its own video clip, with a record of who answered what, ready to cut into a compilation afterwards.

It runs on one computer (Linux or Windows): a small Node server writes the recordings to disk, and Chrome shows the booth full-screen.

For a birthday without a party, it can also run as a website: friends get a link and record on their own phone or laptop, whenever suits them, before the day. See [Running it online](#running-it-online).

## You'll need

- [Node.js](https://nodejs.org) 20 or newer (22 or newer to make the film)
- Google Chrome (or Microsoft Edge on Windows)
- A webcam and microphone
- [ffmpeg](https://ffmpeg.org), only for making the film after the weekend
- Optional, for the film: [DeepFilterNet](https://github.com/Rikorose/DeepFilterNet/releases)'s `deep-filter` program in `bin/`, to lift voices out of the party noise

There are no npm packages to install.

## Running the booth

- **Linux:** `npm run booth`
- **Windows:** double-click `start-booth.cmd`

This starts the server and opens the booth full-screen in kiosk mode. It uses its own browser profile (`.booth-browser-profile/`) where camera and microphone access is allowed automatically. If the server crashes it restarts by itself. Press **Alt+F4** to close the booth window, which also stops the server.

To run just the server, use `npm start` and open http://localhost:3000 in Chrome.

## How guests use it

1. The booth starts in French. English speakers click **English** in the top corner; the next guest starts in French again.
2. Type a name (or a few names) and press Enter. Then add a one-line tagline for the name tag, such as "Jo's oldest friend, allegedly", or leave it blank. Press Enter again or click **Moteur** (**Roll camera** in English).
3. After a 3-2-1 countdown, the first question appears in their language and recording starts.
4. Click **Question suivante** (**Next question**), or press Space, Enter or →. Each question also moves on by itself after `maxSecondsPerQuestion`.
5. After the last question, a "C'est dans la boîte" ("That's a wrap") screen holds a freeze frame of the guest's last second, then the booth resets for the next guest.

**Esc** ends the session early, which is handy if someone starts by accident.

## Settings

Open http://localhost:3000/settings, or press **Ctrl+,** on the booth's start screen. The shortcut is the way in from kiosk mode, where there's no address bar. The settings page has:

- the camera and microphone, with a live preview and a level meter for the mic
- the birthday person's name, how many funny, cute and closing questions each guest gets, and the timings
- the video quality
- the questions themselves

Press **Save changes** (or Ctrl+S), then **Back to booth**. The booth reloads with the new settings.

The page saves to `config.json` and `questions.txt`, which you can also edit by hand:

| Setting | Default | What it does |
|---|---|---|
| `birthdayName` | `"the birthday person"` | Replaces `{birthday}` in the questions, and shows in the top corner as "Jo · Le Week-end" |
| `languages` | `["fr", "en"]` | The languages guests can pick, in the order of the columns in `questions.txt`. The first is the default and names the show. Use `["fr"]` for a French-only booth, with no language switch |
| `questionMix` | `{"funny": 3, "cute": 1, "last": 1}` | How many questions each guest gets from each section of `questions.txt` (see below) |
| `maxSecondsPerQuestion` | `90` | Time limit per question before it moves on by itself |
| `countdownSeconds` | `3` | Countdown before the first question |
| `thankYouSeconds` | `10` | How long the "That's a wrap" screen stays up |
| `videoBitsPerSecond` | `2500000` | Video quality. 2.5 Mbps is about 1.2 GB per hour of footage |
| `cameraName` / `microphoneName` | `""` | Part of a device name to use instead of the system default, e.g. `"C920"`. The settings page saves the full name |
| `host` / `port` | `127.0.0.1` / `3000` | Where the server listens |
| `recordingsDir` | `"recordings"` | Where clips are saved |
| `mode` | `"booth"` | `"booth"` for one computer at a party, or `"online"` for a website guests open on their own devices (see [Running it online](#running-it-online)) |

Add questions to `questions.txt`, one per line, in French then English with a `|` between them:

```
Quel est le pire cadeau que tu aies jamais offert ? | What's the worst gift you've ever given anyone?
```

- Guests only get questions in the language they picked. A line with no `|` is only asked in French, and a line starting with `|` only in English. The settings page says how many questions each language has.
- The English doesn't have to be a translation. Where a joke or pun doesn't carry over, put a different question that works in English.
- Write the French for *tu*, with an ordinary space before `?`, `!`, `:` and `;`. The booth swaps in the narrow no-break space French uses, so a `?` never wraps onto a line of its own.
- If the birthday name starts with a vowel, "de {birthday}" and "que {birthday}" become "d'Anne" and "qu'Anne" by themselves.
- The booth's own text, like the buttons, the start screen and the film's titles, is in `public/strings.js`, with French and English side by side.

Lines starting with `#` are ignored. The `[funny]`, `[cute]` and `[last]` lines split the questions into sections, and `questionMix` sets how many each guest gets from each:

- `[funny]` and `[cute]` questions are picked at random and shuffled together. Questions above the first section line count as `[funny]`.
- A `[last]` question always comes last. They're for saying something nice about the birthday person, to end each guest's session on a sincere note.
- When the birthday person is in the booth, questions with `{birthday}` in them are skipped, so nobody asks them to describe themselves in three words. The booth spots them by name: a name (or one of the names in a group, like "Sam & Jo") that matches `birthdayName`, ignoring case and accents. A surname after it still counts.
- If a section runs short, for example for the birthday person, the gaps are filled from the other `[funny]` and `[cute]` questions, so everyone still gets the full number. If a section in `questionMix` has no questions at all, the server logs a warning.

Both files are re-read for every new guest, so you can change them while the booth is running. A new camera or mic takes effect when the booth reloads, which it does after every guest (or press F5). The exceptions are `host`, `port`, `recordingsDir` and `mode`, which need a restart. They and `languages` aren't on the settings page.

Anyone who can open the booth's address can change its settings. With the default `host` of `127.0.0.1`, that's only this computer. Online, only the organiser's code opens them.

## What gets saved

```
recordings/
  index.csv                                   one row per clip, across all sessions
  2026-10-11_14-23-05_sam-and-alex/
    session.json                              names, tagline, questions, timings
    01-describe-the-birthday-person-in-three.mp4
    02-whats-the-worst-gift-youve-ever-given.mp4
    ...
```

- **`session.json`** records the names, tagline and language, plus each question as asked and in every language, with its section, start and end times, the duration, and how it ended: `next`, `timer` or `escape`. Its `status` says how the session ended: `completed`, `ended-early` (Esc, or the camera failed), `abandoned` (the page was closed partway through, and nothing came for 10 minutes) or `interrupted` (the server stopped mid-session). Whatever was recorded is kept in every case, and goes in `index.csv`.
- **`index.csv`** opens in Excel or a spreadsheet app. The `question` column has the question as the guest was asked it, and `question_all_languages` has the whole line, French and English. Sort by `question_all_languages` to build "everyone answers X" montages, with French and English answers to the same question together. The `language` column says which language each guest picked. The `tagline` column has what each guest typed for their name tag, ready for lower thirds in the edit. Filter the `section` column to `last` to find every guest's nice message for the end of the film.

Video is uploaded in 2-second chunks while recording. If the browser or computer crashes, you lose at most the last couple of seconds.

## Running it online

For a birthday without a party, the booth can be a website instead. You send friends a link, they record on their own phone or laptop whenever suits them before the day, and you make the film from what comes in, as usual. It needs a server with a web address, because browsers only allow the camera over HTTPS.

### What guests see

- The link (like `https://booth.galvin.io/?code=k7qp-x3mf`) opens straight onto the booth. Without the code in the link, they get a "Got the code?" screen and type it in. Either way, their browser remembers it for four months.
- The booth starts in their browser's language, if it speaks it, with the language switch as before.
- The rest is the same: a name, a tagline, then the questions. On a phone held upright, the start screen asks them to turn it sideways, as the film is landscape.
- Answers upload while they're being recorded. On a slow connection, the "That's a wrap" screen shows how much is left to send and asks them not to close the page. The browser also asks before closing it. If the connection drops, the booth keeps trying for about 6 minutes.
- Once everything is sent, they can close the page, or record more answers as a new session.
- Anyone who closes the page partway through keeps what they recorded: after 10 minutes the session is closed as `abandoned`, and its clips go in `index.csv` with everyone else's.

It has been tested in Chrome, on phone and computer screen sizes. Up-to-date Edge, Safari and Firefox can all record video too, but try Safari on an iPhone yourself before sending the link out.

### The codes

There are two, in `access.json`, made up the first time the server starts:

- The **guest code** opens the booth.
- The **organiser's code** opens the booth, the settings page and the recordings.

When the server starts, it prints both links. On the server, `sudo journalctl -u confession-booth | grep link` shows them again, and the settings page has the guest link with a **Copy** button.

Codes ignore capitals, spaces and dashes. To choose your own, edit `access.json` (the guest code needs at least 6 letters or digits, the organiser's at least 10), then restart the booth. Changing a code signs out everyone who used the old one, and the old link stops working. After 10 wrong codes, an address has to wait 15 minutes.

`access.json` is ignored by git, and on the server it sits in the data folder, away from the code.

### Setting up the server

These steps are for an Ubuntu server with systemd. Only the booth itself runs there: ffmpeg, Chrome and making the film stay on your computer.

1. **Point a subdomain at the server**, like `booth.galvin.io`: an `A` record with the server's IPv4 address, and an `AAAA` record for IPv6 if it has one.
2. **Install Node.js 20 or newer.** Check with `node --version`. If Ubuntu's own package is new enough, `sudo apt install nodejs` will do. Otherwise, use [NodeSource](https://github.com/nodesource/distributions). The service expects it at `/usr/bin/node`.
3. **Put the code in `/opt/confession-booth`**, with `sudo git clone <this repo> /opt/confession-booth`.
4. **Start the booth.** In `deploy/confession-booth.service`, set `BOOTH_URL` to your address, then:
   ```
   sudo cp /opt/confession-booth/deploy/confession-booth.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now confession-booth
   sudo journalctl -u confession-booth
   ```
   The log shows the two links. The booth runs as its own user, can only write to its data folder, restarts if it crashes, and starts when the server boots. It only listens on `127.0.0.1:3000`, so nothing outside the server can reach it except through the next step.
5. **Add HTTPS** with a reverse proxy, which gets a free certificate from Let's Encrypt:
   - **Caddy**, if nothing else on the server uses ports 80 and 443: `sudo apt install caddy`, put your subdomain in `deploy/Caddyfile`, copy it to `/etc/caddy/Caddyfile`, then `sudo systemctl reload caddy`. Caddy gets and renews the certificate by itself.
   - **nginx**, if it already serves other sites: follow the steps at the top of `deploy/nginx.conf`, ending with `sudo certbot --nginx -d booth.galvin.io`. Keep its `client_max_body_size` line: without it, nginx turns away bigger pieces of video, which breaks the rest of that answer.

   If the firewall is on, open the web ports: `sudo ufw allow 80,443/tcp`.
6. **Try it.** Open the organiser link, set the birthday name and questions, and check that the questions suit a video recorded at home rather than a party. Then record a test session on your phone and watch it from the settings page. Test sessions can stay: just leave them out of the running order.

The data folder, `/var/lib/confession-booth`, holds `config.json`, `questions.txt`, `access.json` and `recordings/`. It starts with a copy of the repo's `config.json` and `questions.txt`. After that, the settings page edits the copies there, so updating the code never touches them.

The service file sets what needs a restart to change: `BOOTH_MODE`, `BOOTH_HOST`, `BOOTH_PORT`, `BOOTH_URL` (only used for the links in the log), `BOOTH_DATA_DIR` and `TZ` (the time zone for session folder names). After editing it, run `sudo systemctl daemon-reload && sudo systemctl restart confession-booth`.

**Updating the code:** `cd /opt/confession-booth && sudo git pull && sudo systemctl restart confession-booth`. Check the settings page first: if someone shows as "Recording now", wait for them to finish. A restart closes their session as `interrupted`. What they'd already sent is kept, but the rest of their answers won't save.

**Video quality:** guests upload while they record, so 2.5 Mbps needs about 2.7 Mbps of upload speed to keep up. Many home connections have less, and they'll wait at the end while the rest is sent. 1.5 Mbps on the settings page is a good compromise.

### Keeping an eye on it

The settings page, opened with the organiser's code, lists everyone who has recorded so far, newest first, with their tagline and language. It also says if they left partway through. Click an answer's number to watch it.

### Getting the clips for the film

On your computer, in this folder:

```
npm run pull -- https://booth.galvin.io --to recordings-mae
```

It asks for the organiser's code (or set `BOOTH_ADMIN_CODE`), then downloads every clip it doesn't have yet into `recordings-mae/`, with the same layout as `recordings/`. Run it as often as you like: it only downloads what's new or changed, and never deletes anything on your computer. Sessions still being recorded are left for next time.

Then set `"recordingsDir": "recordings-mae"` in your `config.json`, and make the film as usual with `npm run compile`. If you changed the birthday name on the server, change it in your `config.json` too: the film uses this computer's settings.

`pull` adds new clips to the folder's `index.csv` without touching the rows already there, so it's safe to pull into a folder that already has other clips. Keeping each birthday in its own folder keeps their films apart.

Clips from phones held upright are portrait. The film keeps the whole picture, so they show with black bars at the sides.

## Making the film

The film is made in one command, from a spreadsheet where you pick the clips. It looks like an episode of the show:

- Opening titles: "Jo · Le Week-end" over a wall of guests' faces.
- A question card whenever the question changes, with the question in French and, underneath, in English. The film's other text is in both languages too, like "On a demandé · We asked". Answers stay in whatever language they were recorded in.
- Each answer with the guest's name tag and the show title burned in, exactly as the booth showed them.
- A "Joyeux anniversaire, Jo." freeze frame with "Happy birthday, Jo." under it, then credits listing everyone in the film.

Every answer's volume is levelled, so quiet and loud guests sound alike. The film has chapters for each question, so you can skip ahead in VLC.

1. Run `npm run compile`. The first time, it creates `compilation/running-order.csv` with one row per clip.
2. Open it in a spreadsheet app, and watch the clips in `recordings/`. The `file` column says which is which.
3. Number the clips you want in the `order` column: 1, 2, 3… Clips without a number are left out. Use decimals, like 2.5, to slot a clip in between without renumbering.
4. Save it as CSV, then run `npm run compile` again. The film is saved as `compilation/jo-le-week-end.mp4`.

The other columns you can change:

| Column | What it does |
|---|---|
| `start` / `end` | Trim the clip, in seconds from its start, like `3` or `12.5` (or `1:05`). Most answers start with a few seconds of the guest reading the question, so trimming `start` makes the film much snappier. |
| `name` / `tagline` | What the name tag says. Fix typos or capitals here. |
| `card` | The question card shown before the clip, in each language with `\|` between them, as in `questions.txt`. The first is shown big and the others underneath. Clear it for no card. Consecutive clips with the same card share one, so to build an "everyone answers X" montage, number those clips one after the other. French and English answers to the same question have the same card. You can also put different words on the card than the guest was asked… |
| `zoom` | Reframe the clip. `1.2` zooms 20% into the middle of the picture. `1.2 50 70` zooms in on the point 50% across and 70% down, for guests sitting low or off to one side. Up to `3`, but the picture gets soft beyond about `1.4` |
| `look` | How the clip is graded: `levels`, `colour` or `none` (see below). Leave it empty for `autoGrade` in `config.json` |

To add a chapter heading, like "Et maintenant… les toasts | And now… the toasts", add a row with just an `order` and a `card`. You can also add your own videos, like phone footage from the weekend, by adding a row with a `file` path (relative to `recordings/`, or a full path).

Run `npm run compile` as often as you like. Each piece is rendered once and kept in `compilation/cache/`, so after you change the order or a trim, only the changed pieces are redone. Clips recorded after the spreadsheet was made are added to the bottom, and nothing you've typed is lost. To skip a clip, leave its `order` empty rather than deleting the row, because deleted rows come back at the bottom. Delete `compilation/cache/` to free up disk space once the film is done.

`npm run compile -- --all` makes a film of every clip in spreadsheet order, ignoring `order`. It's a quick way to check the titles and the look.

The lighting changes over a weekend: lamps get moved, the camera's automatic exposure does its own thing, and the night gets darker and warmer. So each session can be graded to match the others, from measurements of all its clips. There are three looks, set for the whole film with `autoGrade` and for any clip in its `look` column:

- `levels` (the default): brightness and contrast only. Washed-out sessions come down and dark ones come up, blacks get a little deeper where the picture looks milky, and whites stay white. Colours stay as they were.
- `colour`: levels, plus most of any colour cast taken out, like the orange of lamps late at night. Use it where the colour is clearly off, not for everyone: a guest in a bright yellow shirt looks like a colour cast too, and would turn blue.
- `none`: the clip as recorded.

Parts of the picture that the camera recorded as pure white stay white, as there's nothing left in them to bring back. `npm run compile -- --looks` shows every session in all three looks side by side in `compilation/looks/index.html`, without making the film.

Settings, in the `compilation` section of `config.json`:

| Setting | Default | What it does |
|---|---|---|
| `introMusic` | `""` | An audio file (path relative to this folder) to play under the opening titles |
| `outroMusic` | `""` | An audio file to play under the ending and credits |
| `introVideo` | `""` | A ready-made intro video to use instead of the generated titles |
| `outroTitle` | `"Joyeux anniversaire,\n{birthday}. \| Happy birthday,\n{birthday}."` | The ending's title, in each language with `\|` between them. The first is big and the others go underneath. `\n` starts a new line |
| `outroNote` | `"Avec l'amour de tous ceux… \| Love from everyone…"` | The lines under it, one per language |
| `lowerThirdSeconds` | `6` | How long the name tag stays up at the start of each answer |
| `normalizeAudio` | `true` | Level every answer's volume |
| `cleanAudio` | `true` | Make voices clearer: cut low rumble and the webcam mic's boominess, repair clipped peaks, bring voices forward and even them out a little |
| `voiceIsolation` | `18` | How many dB of party noise to take out from behind each voice with DeepFilterNet. 18 keeps a little atmosphere, 100 takes it all out (voices can then sound processed), 0 turns it off. Needs `deep-filter` in `bin/`, or its path in `DEEP_FILTER`. Each clip is done once and cached, so changing a trim doesn't redo it |
| `autoGrade` | `"levels"` | How booth clips are graded so the lighting matches from one session to the next: `"levels"`, `"colour"` or `"none"` (see above). A clip's `look` column overrides it. Your own videos added to the running order are left as they are |

On a recent laptop, rendering takes about 40% of the film's length: a 15-minute film takes about 6 minutes the first time.

### Finding the best moments

```
npm run transcribe
```

This writes down what everyone said, with timestamps, so you can pick clips and trims by reading instead of watching every clip. Everything goes in `compilation/transcripts/transcripts.md`, session by session, with each phrase's time in seconds, ready for the `start` and `end` columns. Each clip also gets its own `.srt` subtitle file (to watch it with subtitles in VLC) and a `.jsonl` file with the same timings.

- It needs an ffmpeg built with Whisper (ffmpeg 8 or newer; on Windows, `winget install Gyan.FFmpeg` installs one) and a Whisper model in `models/whisper/`. `ggml-large-v3-turbo-q5_0.bin` (574 MB) from [whisper.cpp's models](https://huggingface.co/ggerganov/whisper.cpp) handles French and English well. Or set `WHISPER_MODEL` to a model somewhere else.
- It's slow without a graphics card: on a 2019 laptop, 90 minutes of clips take about 2½ hours. Run it again to carry on where it stopped. `transcripts.md` is updated after every clip, so you can start reading straight away.
- Each clip is transcribed in the language its guest picked. If someone picked French but answered in English, redo their clips with `npm run transcribe -- <part of the folder name> --language en`.

### Editing by hand instead

```
npm run export
```

This makes an editing kit in `compilation/edit-kit/` for finishing the film in an editor like Kdenlive. It includes:

- Every clip, whole, with the film's corrections: graded, cleaned-up voice, 1920×1080 at 30 fps. Each clip keeps its original sound as a second track.
- Every graphic as a PNG: the bug, name tags, cards, titles, and the teasing captions from `compilation/captions.csv`.
- The draft film as a Kdenlive project, ready to adjust, and as a spreadsheet of every in and out point.

Its `README.md` explains how to use it. The first run is slow: on a 2019 laptop, 90 minutes of clips take about an hour, making 3.4 GB. Running it again only redoes what changed.

```
npm run prep
```

Without corrections, this converts every clip into a constant-frame-rate H.264/AAC MP4 in `recordings-for-edit/`, with the same folder layout, `session.json` files and `index.csv`. Browser recordings use a variable frame rate, which Premiere and DaVinci Resolve can mishandle: audio drifts out of sync on the timeline. Edit from `recordings-for-edit/`, not `recordings/`. If you run it again, it skips clips that are already converted. You don't need this for `npm run compile`, which reads `recordings/` directly.

## Before the party

- Set the mic level. Open the input settings: on Ubuntu, Settings → Sound → Input; on Windows, Settings → System → Sound → Input.
  - With nobody talking, the level meter should stay low. If fan or room noise alone fills it, turn the input volume down.
  - Then talk from where guests will stand. The meter should move clearly with your voice.
  - The booth never changes this level itself.
  - The level meter on the settings page shows what the booth will record, so check it there too.
- If you can, use an external USB mic or a webcam with a built-in mic. A laptop's internal mic sits right next to the fan.
- Do a full test session, then play the clips back with sound.
- Set `birthdayName` in `config.json`, then run `npm run compile -- --all` to see the film's titles and graphics with your test clips. Pick the intro and outro music now, not on Sunday night.
- Then delete the test sessions and `compilation/`, so the test clips don't end up in the film.
- Turn off screen blanking, sleep and automatic updates/restarts, and keep the computer plugged in.
- Check free disk space. Plan for about 1.2 GB per hour of answers.
- Light the guests' faces: a lamp behind the screen pointing at them makes a big difference.
- Optional, Linux only: fix the webcam's exposure and focus so it doesn't hunt in dim light. Run `v4l2-ctl -d /dev/video0 --list-ctrls` to see what your camera supports.

## Troubleshooting

- **"The camera is being used by another app"**: close Zoom, Teams, OBS and similar apps, then press Try again.
- **Recordings are mostly hiss, or voices are faint or missing**: the system mic level is wrong, usually far too high, so noise drowns out the voice. Set it as described under "Before the party".
- **Wrong camera or microphone**: press Ctrl+, in the booth (or **Settings** on the error screen), pick the right one, save, then go back to the booth.
- **"Something is already running at http://127.0.0.1:3000"**: the booth (or something else) is already using that port. Close the other booth window, or change `port`.
