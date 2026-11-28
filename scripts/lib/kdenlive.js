// Writes a Kdenlive project (.kdenlive, which is MLT XML) laid out the way Kdenlive 23.04
// and newer save one: a project bin with folders, and one timeline (a "sequence")
// whose tracks hold the clips. Video tracks are composited over each other, bottom to
// top, and audio tracks are mixed. Modelled on the projects in Kdenlive's own test
// suite (invent.kde.org/multimedia/kdenlive-test-suite), saved by Kdenlive 25.08.
//
// Times are in frames. Every clip used on the timeline must be in the bin.
//
// bin:    [{ key, resource, kind: 'av' | 'image', frames, name?, folder: ['Clips', 'Jody'] }]
//         An 'av' clip's video is stream 0 and its sound tracks come after it.
// tracks: [{ name, kind: 'audio' | 'video', muted?, items: [...] }], bottom to top, sound
//         tracks first. An item is { clip (a bin key), start, in, out, stream? (which sound
//         track of the clip, from 0), zoom? { x, y, w, h }, fadeIn?, fadeOut?, group? }.
//         Items with the same group move together, like a clip's picture and sound.
// guides: [{ frame, comment }]

import crypto from 'node:crypto';

const KDENLIVE_VERSION = '25.08.1'; // the version whose files this follows
const DOCUMENT_VERSION = '1.1';

const escape = (value) => String(value).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const newUuid = () => `{${crypto.randomUUID()}}`;

// An XML element: attributes, then <property> children, then other elements.
function node(tag, attrs = {}, props = [], children = []) {
  return { tag, attrs, props, children };
}

function serialize(element, indent = '') {
  const attrs = Object.entries(element.attrs).filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}="${escape(v)}"`).join('');
  const inner = [
    ...element.props.filter(([, v]) => v !== undefined).map(([name, value]) =>
      value === '' ? `${indent} <property name="${name}"/>` : `${indent} <property name="${name}">${escape(value)}</property>`),
    ...element.children.map((child) => serialize(child, `${indent} `)),
  ];
  return inner.length ? `${indent}<${element.tag}${attrs}>\n${inner.join('\n')}\n${indent}</${element.tag}>` : `${indent}<${element.tag}${attrs}/>`;
}

function timecode(frames, fps) {
  const pad = (n) => String(Math.floor(n)).padStart(2, '0');
  return [frames / (3600 * fps), (frames / (60 * fps)) % 60, (frames / fps) % 60, frames % fps].map(pad).join(':');
}

// Kdenlive's built-in effects, as it saves them.
const effects = {
  transform: ({ x, y, w, h }) => node('filter', { id: '' }, [
    ['rotate_center', 1], ['mlt_service', 'qtblend'], ['kdenlive_id', 'qtblend'], ['compositing', 0], ['distort', 0],
    ['rect', `0=${Math.round(x)} ${Math.round(y)} ${Math.round(w)} ${Math.round(h)} 1`], ['rotation', '0=0'], ['kdenlive:collapsed', 0],
  ]),
  // On a track above others, fading from black fades from transparent.
  fadeIn: (frames) => node('filter', { id: '', out: frames - 1 }, [
    ['start', 1], ['level', 1], ['mlt_service', 'brightness'], ['kdenlive_id', 'fade_from_black'], ['alpha', `0=0;${frames - 1}=1`],
  ]),
  fadeOut: (frames, length) => node('filter', { id: '', in: length - frames, out: length - 1 }, [
    ['start', 1], ['level', 1], ['mlt_service', 'brightness'], ['kdenlive_id', 'fade_to_black'], ['alpha', `0=1;${frames - 1}=0`],
  ]),
  audioFadeIn: (frames) => node('filter', { id: '', out: frames - 1 }, [
    ['window', 75], ['max_gain', '20dB'], ['mlt_service', 'volume'], ['kdenlive_id', 'fadein'], ['gain', 0], ['end', 1],
  ]),
  audioFadeOut: (frames, length) => node('filter', { id: '', in: length - frames, out: length - 1 }, [
    ['window', 75], ['max_gain', '20dB'], ['mlt_service', 'volume'], ['kdenlive_id', 'fadeout'], ['gain', 1], ['end', 0],
  ]),
};

// The volume, balance and level meter every Kdenlive audio track and timeline has, switched off.
const trackAudioFilters = () => [
  node('filter', { id: '' }, [['window', 75], ['max_gain', '20dB'], ['mlt_service', 'volume'], ['internal_added', 237], ['disable', 1]]),
  node('filter', { id: '' }, [['channel', -1], ['mlt_service', 'panner'], ['internal_added', 237], ['start', 0.5], ['disable', 1]]),
];

export function kdenliveProject({ fps, width, height, profile, profileDescription, title, renderName, bin, tracks, guides = [] }) {
  let nextId = 2; // Kdenlive numbers bin clips and folders together; 1 is taken by the bin itself
  const counters = {};
  const id = (prefix) => `${prefix}${(counters[prefix] = (counters[prefix] ?? -1) + 1)}`;
  const sequenceUuid = newUuid();
  const total = Math.max(1, ...tracks.flatMap((track) => track.items.map((item) => item.start + item.out - item.in + 1)));

  // Folders, from paths like ['Clips', 'Jody'].
  const folders = new Map([['', -1]]);
  const folderProps = [];
  const folderOf = (parts) => {
    let parent = -1;
    parts.forEach((part, i) => {
      const key = parts.slice(0, i + 1).join('/');
      if (!folders.has(key)) {
        const folderId = nextId++;
        folders.set(key, folderId);
        folderProps.push([`kdenlive:folder.${parent}.${folderId}`, part]);
      }
      parent = folders.get(key);
    });
    return parent;
  };
  const sequenceFolder = folderOf(['Sequences']);

  // The bin. Clips used on the timeline get their own copy per track kind, as Kdenlive does:
  // one with only the picture for video tracks, and one per sound track for audio tracks.
  const elements = [];
  const binEntries = [];
  const clips = new Map();
  for (const clip of bin) {
    const clipId = nextId++;
    const controlUuid = newUuid();
    const common = [
      ['length', clip.frames], ['eof', 'pause'], ['resource', clip.resource],
      ...(clip.kind === 'image'
        ? [['ttl', 25], ['aspect_ratio', 1], ['progressive', 1], ['mlt_service', 'qimage'], ['seekable', 1], ['kdenlive:duration', timecode(clip.frames, fps)]]
        : [['mlt_service', 'avformat-novalidate'], ['seekable', 1], ['video_index', 0], ['vstream', 0], ['mute_on_pause', 0]]),
      ['kdenlive:clipname', clip.name], ['kdenlive:folderid', folderOf(clip.folder ?? [])], ['kdenlive:id', clipId],
      ['kdenlive:control_uuid', controlUuid], ['kdenlive:clip_type', clip.kind === 'image' ? 5 : 0],
    ];
    const tag = clip.kind === 'image' ? 'producer' : 'chain';
    const binId = id(tag);
    const audioIndex = clip.kind === 'av' ? [['audio_index', 1], ['astream', 0]] : [];
    elements.push(node(tag, { id: binId, in: 0, out: clip.frames - 1 }, [...common, ...audioIndex]));
    binEntries.push(node('entry', { in: 0, out: clip.frames - 1, producer: binId }));
    const copies = new Map();
    clips.set(clip.key, {
      clipId,
      frames: clip.frames,
      // Images are used straight from the bin; videos through a copy per track kind.
      producer: (stream) => {
        if (clip.kind === 'image') return binId;
        const key = stream === undefined ? 'video' : `audio${stream}`;
        if (!copies.has(key)) {
          const copyId = id('chain');
          const which = stream === undefined
            ? [['audio_index', 1], ['astream', 0], ['set.test_audio', 1], ['set.test_image', 0]]
            : [['audio_index', stream + 1], ['astream', stream], ['set.test_audio', 0], ['set.test_image', 1]];
          elements.push(node('chain', { id: copyId, in: 0, out: clip.frames - 1 }, [...common, ...which]));
          copies.set(key, copyId);
        }
        return copies.get(key);
      },
    });
  }

  // The tracks: each is a small tractor of two playlists, the second for same-track mixes.
  const black = node('producer', { id: id('producer'), in: 0, out: total - 1 }, [
    ['length', 2147483647], ['eof', 'continue'], ['resource', 'black'], ['aspect_ratio', 1], ['mlt_service', 'color'],
    ['kdenlive:playlistid', 'black_track'], ['mlt_image_format', 'rgba'], ['set.test_audio', 0],
  ]);
  const trackElements = [];
  const trackIds = [];
  const groups = new Map();
  tracks.forEach((track, position) => {
    const audio = track.kind === 'audio';
    const children = [];
    let time = 0;
    for (const item of [...track.items].sort((a, b) => a.start - b.start)) {
      const clip = clips.get(item.clip);
      if (!clip) throw new Error(`${item.clip} is on the timeline but not in the bin`);
      if (item.start < time) throw new Error(`Clips overlap on the ${track.name} track at frame ${item.start}`);
      if (item.start > time) children.push(node('blank', { length: item.start - time }));
      const length = item.out - item.in + 1;
      const filters = [
        item.zoom && effects.transform(item.zoom),
        item.fadeIn && (audio ? effects.audioFadeIn(item.fadeIn) : effects.fadeIn(item.fadeIn)),
        item.fadeOut && (audio ? effects.audioFadeOut(item.fadeOut, length) : effects.fadeOut(item.fadeOut, length)),
      ].filter(Boolean);
      filters.forEach((filter) => { filter.attrs.id = id('filter'); });
      children.push(node('entry', { in: item.in, out: item.out, producer: clip.producer(audio ? item.stream ?? 0 : undefined) },
        [['kdenlive:id', clip.clipId]], filters));
      if (item.group !== undefined) {
        if (!groups.has(item.group)) groups.set(item.group, []);
        groups.get(item.group).push({ data: `${position}:${item.start}`, leaf: 'clip', type: 'Leaf' });
      }
      time = item.start + length;
    }
    const audioProps = audio ? [['kdenlive:audio_track', 1]] : [];
    const playlists = [node('playlist', { id: id('playlist') }, audioProps, children), node('playlist', { id: id('playlist') }, audioProps)];
    // A muted sound track hides both picture and sound; a hidden video track, its picture.
    const hide = audio ? (track.muted ? 'both' : 'video') : (track.muted ? 'both' : 'audio');
    const tractorId = id('tractor');
    trackElements.push(...playlists, node('tractor', { id: tractorId, in: 0 }, [
      ...audioProps, ['kdenlive:track_name', track.name], ['kdenlive:trackheight', audio ? 50 : 62], ['kdenlive:timeline_active', 1],
      ['kdenlive:collapsed', 0], ['kdenlive:thumbs_format', ''], ['kdenlive:audio_rec', ''],
    ], [...playlists.map((playlist) => node('track', { hide, producer: playlist.attrs.id })), ...(audio ? trackAudioFilters() : [])]));
    trackIds.push(tractorId);
  });
  trackElements.flatMap((element) => [element, ...element.children]).forEach((element) => {
    if (element.tag === 'filter' && element.attrs.id === '') element.attrs.id = id('filter');
  });

  // Sound tracks are mixed together and video tracks laid over each other, over black.
  const transitions = tracks.map((track, i) => node('transition', { id: id('transition') }, track.kind === 'audio'
    ? [['a_track', 0], ['b_track', i + 1], ['mlt_service', 'mix'], ['kdenlive_id', 'mix'], ['internal_added', 237], ['always_active', 1], ['accepts_blanks', 1], ['sum', 1]]
    : [['a_track', 0], ['b_track', i + 1], ['compositing', 0], ['distort', 0], ['rotate_center', 0], ['mlt_service', 'qtblend'], ['kdenlive_id', 'qtblend'], ['internal_added', 237], ['always_active', 1]]));
  const json = (value) => `${JSON.stringify(value, null, 4)}\n`;
  const sequenceId = nextId++;
  const firstVideo = tracks.findIndex((track) => track.kind === 'video');
  const sequence = node('tractor', { id: sequenceUuid, in: 0, out: total - 1 }, [
    ['kdenlive:uuid', sequenceUuid], ['kdenlive:clipname', title], ['kdenlive:sequenceproperties.hasAudio', 1],
    ['kdenlive:sequenceproperties.hasVideo', 1], ['kdenlive:sequenceproperties.activeTrack', firstVideo],
    ['kdenlive:sequenceproperties.tracksCount', tracks.length], ['kdenlive:sequenceproperties.documentuuid', sequenceUuid],
    ['kdenlive:control_uuid', sequenceUuid], ['kdenlive:duration', timecode(total, fps)], ['kdenlive:maxduration', total],
    ['kdenlive:producer_type', 17], ['kdenlive:id', sequenceId], ['kdenlive:clip_type', 0], ['kdenlive:folderid', sequenceFolder],
    ['kdenlive:sequenceproperties.audioTarget', firstVideo - 1], ['kdenlive:sequenceproperties.disablepreview', 0],
    ['kdenlive:sequenceproperties.position', 0], ['kdenlive:sequenceproperties.scrollPos', 0],
    ['kdenlive:sequenceproperties.tracks', tracks.length], ['kdenlive:sequenceproperties.verticalzoom', 1],
    ['kdenlive:sequenceproperties.videoTarget', firstVideo], ['kdenlive:sequenceproperties.zonein', 0],
    ['kdenlive:sequenceproperties.zoneout', total], ['kdenlive:sequenceproperties.zoom', 12],
    ['kdenlive:sequenceproperties.groups', json([...groups.values()].map((children) => ({ children, type: 'AVSplit' })))],
    ['kdenlive:sequenceproperties.guides', json(guides.map((guide) => ({ comment: guide.comment, pos: guide.frame, type: 0 })))],
  ], [
    node('track', { producer: black.attrs.id }),
    ...trackIds.map((trackId) => node('track', { producer: trackId })),
    ...transitions,
    ...trackAudioFilters().map((filter) => { filter.attrs.id = id('filter'); return filter; }),
  ]);

  const categories = ['#9b59b6', '#3daee9', '#1abc9c', '#1cdc9a', '#c9ce3b', '#fdbc4b', '#f39c1f', '#f47750', '#da4453']
    .map((color, index) => ({ color, comment: `Category ${index + 1}`, index }));
  const mainBin = node('playlist', { id: 'main_bin' }, [
    ...folderProps,
    ['kdenlive:sequenceFolder', sequenceFolder],
    ['kdenlive:docproperties.audioChannels', 2], ['kdenlive:docproperties.binsort', 0],
    ['kdenlive:docproperties.documentid', Date.now()], ['kdenlive:docproperties.enableTimelineZone', 0],
    ['kdenlive:docproperties.enableexternalproxy', 0], ['kdenlive:docproperties.enableproxy', 0],
    ['kdenlive:docproperties.externalproxyparams', './;;.LRV;./;;.MP4'], ['kdenlive:docproperties.generateimageproxy', 0],
    ['kdenlive:docproperties.generateproxy', 0], ['kdenlive:docproperties.guidesCategories', json(categories)],
    ['kdenlive:docproperties.kdenliveversion', KDENLIVE_VERSION], ['kdenlive:docproperties.previewextension', ''],
    ['kdenlive:docproperties.previewparameters', ''], ['kdenlive:docproperties.profile', profile],
    ['kdenlive:docproperties.proxyextension', ''], ['kdenlive:docproperties.proxyimageminsize', 2000],
    ['kdenlive:docproperties.proxyimagesize', 800], ['kdenlive:docproperties.proxyminsize', 1000],
    ['kdenlive:docproperties.proxyparams', ''], ['kdenlive:docproperties.proxyresize', 640],
    ['kdenlive:docproperties.seekOffset', 30000], ['kdenlive:docproperties.sessionid', newUuid()],
    ['kdenlive:docproperties.uuid', sequenceUuid], ['kdenlive:docproperties.version', DOCUMENT_VERSION],
    ['kdenlive:expandedFolders', ''], ['kdenlive:binZoom', 4], ['kdenlive:extraBins', 'project_bin:-1:0'],
    ['kdenlive:documentnotes', ''], ['kdenlive:documentnotesversion', 2],
    ['kdenlive:docproperties.opensequences', sequenceUuid], ['kdenlive:docproperties.activetimeline', sequenceUuid],
    ['kdenlive:docproperties.renderprofile', 'MP4-H264/AAC'], ['kdenlive:docproperties.renderurl', renderName],
    ['xml_retain', 1],
  ], [node('entry', { in: 0, out: 0, producer: sequenceUuid }), ...binEntries]);

  const root = node('mlt', { LC_NUMERIC: 'C', producer: 'main_bin', root: '', version: '7.33.0' }, [], [
    node('profile', {
      colorspace: 709, description: profileDescription, display_aspect_den: height / gcd(width, height), display_aspect_num: width / gcd(width, height),
      frame_rate_den: 1, frame_rate_num: fps, height, progressive: 1, sample_aspect_den: 1, sample_aspect_num: 1, width,
    }),
    ...elements,
    black,
    ...trackElements,
    sequence,
    mainBin,
    node('tractor', { id: id('tractor'), in: 0, out: total - 1 }, [['kdenlive:projectTractor', 1]], [
      node('track', { in: 0, out: total - 1, producer: sequenceUuid }),
    ]),
  ]);
  return `<?xml version='1.0' encoding='utf-8'?>\n${serialize(root)}\n`;
}

function gcd(a, b) {
  return b ? gcd(b, a % b) : a;
}
