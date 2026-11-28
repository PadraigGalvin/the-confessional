# Editing kit

Everything in the film, ready to put back together in a video editor (Kdenlive,
Shotcut, DaVinci Resolve…). Made by `npm run export`, from the running order and
`compilation/captions.csv`.

## Start here: the Kdenlive project

Open **`mae-le-week-end.kdenlive`** in Kdenlive. The draft film is already on its
timeline, so you can start by adjusting it rather than rebuilding it.

- **Tracks, top to bottom:**
  - Captions.
  - Name tags.
  - Show title (the bug).
  - Picture.
  - Cleaned voice.
  - Original sound, muted.
- **Answers:** each answer's picture and both sound tracks are grouped, so they move
  together. Ungroup one (Ctrl+Shift+G) to trim its sound on its own.
- **Effects:** jump cuts have their zoom as a Transform effect. Name tags and captions
  fade in and out as in the film.
- **Guides:** a guide marks each card and title, named after its question.
- **Bin:** every clip, sorted into a folder per session, and every graphic. You can
  swap in answers the draft doesn't use.
- **Original sound:** to hear a clip as recorded, unmute the Original sound track and
  mute the cleaned voice of that clip.

Once you've saved changes to the project, `npm run export` won't overwrite it. It
writes a new dated draft beside it instead.

## What's here

**`clips/`**: every answer recorded in the booth, whole and untrimmed, corrected
as in the draft.

- The lighting is evened out per session. The late-night sessions also have their
  orange cast taken out.
- Video is 1920×1080 at a constant 30 frames a second, like the film.
- Folders and names match `recordings/` and the `file` column of `running-order.csv`.
- Each clip has two sound tracks:
  1. **Cleaned voice** (the default): party noise turned down, voice brought forward,
     levelled to −16 LUFS.
  2. **Original sound**: as recorded, levelled the same way. Use it where the
     cleaning sounds watery or swallows a laugh.
- Each clip has its Whisper transcript beside it (`.srt`), timed to the clip, for
  finding a line. Expect mistakes, especially after midnight.

**`graphics/`**

| Path | What it is |
|---|---|
| `bug.png` | The show title, top right, over every answer in the draft. |
| `name-tags/` | One per guest, and one per visit for guests whose tagline changed (`jody-22h16.png`). In the draft, a guest's tag shows for the first 6 seconds of their first answer in a row. |
| `captions/` | The teasing captions and the 5 a.m. clock times, top left. |
| `cards/NN-…` | The draft's question cards and section headings in film order, each over a blurred still of the answer that follows. The `.png` is the card alone. The `.mp4` is the card as rendered, with its fades, at the length the draft gives it. |
| `cards/every-question/` | A card for every question asked in the booth, on a plain background, for answers the draft doesn't use. |
| `titles/` | The opening titles (`intro.mp4`, plus its two layers as PNGs), the "Joyeux anniversaire" screen (`wrap`) and the credits, each as rendered and as a PNG. |

The bug, name tags and captions have transparent backgrounds. All of them are
full-frame 1920×1080, so they line up when placed at 0,0. Name tags include the
dark band across the bottom of the frame that the booth puts behind them.

**`draft-timeline.csv`**: the draft film, piece by piece, for another editor or for
rebuilding it by hand.

- Columns: where each piece starts and ends on the timeline, the file it uses, the
  clip's in and out points, its zoom, its name tag, and any caption with the moment
  it appears.
- Times are hours:minutes:seconds:frames at 30 fps, as Kdenlive shows them.
- A zoom of `1.15 50 35` means 115%, centred 50% across and 35% down. The draft
  uses it to hide jump cuts within an answer.

## Starting from scratch in Kdenlive

1. **Profile:** start a new project with a 1080p, 30 fps profile (1920×1080). Every
   clip and graphic is that size, so nothing gets rescaled.
2. **Bin:** drag the `clips` and `graphics` folders into the project bin.
3. **Tracks:** put the answers and cards on the bottom video track, with the bug,
   name tags and captions on tracks above it.
4. **Sound tracks:** Kdenlive sees both of each clip's sound tracks. In the clip
   properties, keep the cleaned voice, or switch to the original for one clip.
5. **Images:** set the default image duration in Kdenlive's settings to something
   like 6 seconds before adding name tags and captions. Use the fade handles at a
   clip's top corners to fade them in and out.

## Smoother playback

Turn on proxy clips in Project Settings, then make proxies for the clips you're
working with (right-click them in the bin). Kdenlive then edits with small copies
and renders with the full-quality clips.

## Changing the kit

- **Captions:** edit `compilation/captions.csv`. Columns are `file`, `at` (seconds
  into the clip) and `caption`, written as `Français | English`.
- **Names, taglines, cards and looks:** edit `compilation/running-order.csv`.
- Then run `npm run export` again. Graphics are redrawn every time, and clips are
  only redone if something about them changed.
- `npm run export -- jody` prepares only the clips whose path contains "jody".
