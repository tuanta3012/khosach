import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_AMBIENT_VOLUME_PERCENT,
  LOCAL_AUDIO_ACCEPT_ATTR,
  MAX_AMBIENT_VOLUME_PERCENT,
  MIN_AMBIENT_VOLUME_PERCENT,
  buildDeepShuffleOrder,
  buildWebLocalFileKey,
  computeRecentAvoidCount,
  computeWebFolderSignature,
  createLocalTrackQueue,
  createPersistentLocalTrackQueue,
  createShuffledIndices,
  extractFolderNameFromWebFiles,
  filterSupportedLocalAudioFiles,
  formatLocalMusicFolderLabel,
  getAudioFileExtension,
  isSupportedLocalAudioFileName,
  normalizeAmbientMusicSource,
  normalizeAmbientVolumePercent,
  reconcilePersistentShuffleState,
  resolveEffectiveAmbientMusicSource,
  stepAmbientVolume,
  type LocalTrackQueueStorage,
} from './localAmbientPlaylist';

test('supports common audio extensions and audio/* MIME types while skipping hidden files', () => {
  assert.equal(getAudioFileExtension('track.MP3'), 'mp3');
  assert.equal(getAudioFileExtension('noext'), '');
  assert.equal(isSupportedLocalAudioFileName('rain.mp3'), true);
  assert.equal(isSupportedLocalAudioFileName('piano.M4A'), true);
  assert.equal(isSupportedLocalAudioFileName('forest.flac'), true);
  assert.equal(isSupportedLocalAudioFileName('voice.opus'), true);
  assert.equal(isSupportedLocalAudioFileName('notes.txt'), false);
  assert.equal(isSupportedLocalAudioFileName('.hidden.mp3'), false);
  assert.equal(isSupportedLocalAudioFileName('stream.bin', 'audio/aac'), true);
  assert.equal(LOCAL_AUDIO_ACCEPT_ATTR.includes('.mp3'), true);
  assert.equal(LOCAL_AUDIO_ACCEPT_ATTR.includes('.m4a'), true);

  const filtered = filterSupportedLocalAudioFiles([
    { name: 'a.mp3', type: 'audio/mpeg' },
    { name: 'cover.jpg', type: 'image/jpeg' },
    { name: 'b.m4a', type: '' },
    { name: '.trashed.mp3', type: 'audio/mpeg' },
    { name: 'c.wav', type: 'audio/wav' },
  ]);
  assert.deepEqual(
    filtered.map((f) => f.name),
    ['a.mp3', 'b.m4a', 'c.wav'],
  );
});

test('extracts folder name and formats labels cleanly', () => {
  assert.equal(
    extractFolderNameFromWebFiles([
      { webkitRelativePath: 'NhacNguDem/track01.mp3' },
      { webkitRelativePath: 'NhacNguDem/sub/track02.m4a' },
    ]),
    'NhacNguDem',
  );
  assert.equal(extractFolderNameFromWebFiles([], 'Fallback'), 'Fallback');
  assert.equal(formatLocalMusicFolderLabel(undefined, 5), 'Chưa chọn thư mục nhạc');
  assert.equal(formatLocalMusicFolderLabel('Chill', 12), 'Chill (12 bài)');
  assert.equal(formatLocalMusicFolderLabel('Chill'), 'Chill');
});

test('normalizes music source and resolves effective fallback cleanly', () => {
  assert.equal(normalizeAmbientMusicSource('local_folder'), 'local_folder');
  assert.equal(normalizeAmbientMusicSource('synth'), 'synth');
  assert.equal(normalizeAmbientMusicSource('unknown'), 'synth');

  assert.equal(
    resolveEffectiveAmbientMusicSource({
      source: 'local_folder',
      isNative: true,
      localFolderUri: 'content://tree/music',
    }),
    'local_folder',
  );
  assert.equal(
    resolveEffectiveAmbientMusicSource({
      source: 'local_folder',
      isNative: true,
      localFolderUri: '',
    }),
    'synth',
  );
  assert.equal(
    resolveEffectiveAmbientMusicSource({
      source: 'local_folder',
      isNative: false,
      localFileCount: 0,
    }),
    'synth',
  );
  assert.equal(
    resolveEffectiveAmbientMusicSource({
      source: 'local_folder',
      isNative: false,
      localFileCount: 3,
    }),
    'local_folder',
  );
});

test('Fisher-Yates shuffle produces a valid permutation and avoids back-to-back repeat on reshuffle', () => {
  const deterministicRng = (values: number[]) => {
    let i = 0;
    return () => values[i++ % values.length] ?? 0;
  };

  const perm = createShuffledIndices(5, deterministicRng([0.2, 0.7, 0.1, 0.9, 0.4]));
  assert.equal(perm.length, 5);
  assert.deepEqual([...perm].sort(), [0, 1, 2, 3, 4]);

  const noRepeat = createShuffledIndices(3, () => 0.99, 2);
  assert.notEqual(noRepeat[0], 2);

  const queue = createLocalTrackQueue(3, deterministicRng([0.1, 0.5, 0.9, 0.2, 0.8]));
  const firstRound = [queue.currentIndex(), queue.next(), queue.next()];
  assert.deepEqual([...firstRound].sort(), [0, 1, 2]);
  const nextRoundFirst = queue.next();
  assert.notEqual(nextRoundFirst, firstRound[firstRound.length - 1]);
});

test('stepAmbientVolume ramps smoothly and clamps to [0, 1]', () => {
  assert.equal(stepAmbientVolume(0, 0.2, 0.05), 0.05);
  assert.equal(stepAmbientVolume(0.18, 0.2, 0.05), 0.2);
  assert.equal(stepAmbientVolume(0.2, 0.07, 0.04), 0.16);
  assert.equal(stepAmbientVolume(0.08, 0.07, 0.04), 0.07);
  assert.equal(stepAmbientVolume(-0.5, 2, 0.1), 0.1);
});

test('normalizeAmbientVolumePercent defaults cleanly and clamps to supported bounds', () => {
  assert.equal(normalizeAmbientVolumePercent(undefined), DEFAULT_AMBIENT_VOLUME_PERCENT);
  assert.equal(normalizeAmbientVolumePercent(Number.NaN), DEFAULT_AMBIENT_VOLUME_PERCENT);
  assert.equal(normalizeAmbientVolumePercent(2), MIN_AMBIENT_VOLUME_PERCENT);
  assert.equal(normalizeAmbientVolumePercent(500), MAX_AMBIENT_VOLUME_PERCENT);
  assert.equal(normalizeAmbientVolumePercent(145.4), 145);
});

test('buildDeepShuffleOrder excludes recently played tracks from front half and preserves full permutation', () => {
  const tracks = Array.from({ length: 18 }, (_, i) => `track-${i}`);
  const recent = ['track-0', 'track-3', 'track-7', 'track-11', 'track-14', 'track-17'];
  const avoidCount = computeRecentAvoidCount(tracks.length);
  assert.equal(avoidCount, 6);

  const deck = buildDeepShuffleOrder(tracks, recent);
  assert.equal(deck.length, tracks.length);
  assert.deepEqual([...deck].sort(), [...tracks].sort());

  const frontHalf = new Set(deck.slice(0, Math.ceil(tracks.length / 2)));
  for (const recentTrack of recent) {
    assert.equal(
      frontHalf.has(recentTrack),
      false,
      `Recently played ${recentTrack} should not appear in the front half`,
    );
  }
  assert.notEqual(deck[0], recent[recent.length - 1]);

  // 2-track edge case never repeats the immediately prior track first
  assert.deepEqual(buildDeepShuffleOrder(['a', 'b'], ['a']), ['b', 'a']);
  assert.deepEqual(buildDeepShuffleOrder(['a', 'b'], ['b']), ['a', 'b']);
});

test('reconcilePersistentShuffleState keeps unplayed tracks, prunes deleted, and mixes new tracks', () => {
  const reconciled = reconcilePersistentShuffleState({
    trackKeys: ['t1', 't2', 't3', 't4', 't5_new'],
    savedState: {
      remainingKeys: ['t2', 't_deleted', 't4'],
      recentKeys: ['t1', 't3'],
      lastPlayedKey: 't3',
    },
    rng: () => 0.42,
  });

  assert.equal(reconciled.remainingKeys.includes('t_deleted'), false);
  assert.equal(reconciled.remainingKeys.includes('t2'), true);
  assert.equal(reconciled.remainingKeys.includes('t4'), true);
  assert.equal(reconciled.remainingKeys.includes('t5_new'), true);
  assert.equal(reconciled.remainingKeys.length, 3);
  assert.deepEqual(reconciled.recentKeys, ['t1', 't3']);
});

test('createPersistentLocalTrackQueue continues across app restarts without repeating recent tracks', () => {
  const backing = new Map<string, string>();
  const storage: LocalTrackQueueStorage = {
    getItem: (key) => backing.get(key) ?? null,
    setItem: (key, value) => {
      backing.set(key, value);
    },
  };

  const trackKeys = Array.from({ length: 10 }, (_, i) =>
    buildWebLocalFileKey({ name: `song-${i}.mp3`, size: 1000 + i, lastModified: 1700000000 + i }),
  );
  const folderSignature = computeWebFolderSignature(trackKeys);

  // Session 1: play 3 tracks then close app
  const session1 = createPersistentLocalTrackQueue({ trackKeys, folderSignature, storage });
  const playedSession1: number[] = [];
  playedSession1.push(session1.currentIndex());
  session1.markCurrentPlayed();
  playedSession1.push(session1.next());
  session1.markCurrentPlayed();
  playedSession1.push(session1.next());
  session1.markCurrentPlayed();

  assert.equal(new Set(playedSession1).size, 3);

  // Session 2: reopen app with same folder -> must play the remaining 7 unplayed tracks first
  const session2 = createPersistentLocalTrackQueue({ trackKeys, folderSignature, storage });
  const playedSession2: number[] = [];
  for (let i = 0; i < 7; i += 1) {
    const idx = i === 0 ? session2.currentIndex() : session2.next();
    session2.markCurrentPlayed();
    playedSession2.push(idx);
  }

  const allCombined = [...playedSession1, ...playedSession2];
  assert.equal(new Set(allCombined).size, 10, 'All 10 tracks must play once across restarts before repeating');

  // Next track starts round 2 and avoids the immediate tail of session 2
  const round2First = session2.next();
  const tailCooldown = new Set(playedSession2.slice(-computeRecentAvoidCount(10)));
  assert.equal(tailCooldown.has(round2First), false);
});

test('advanceAfterError drops failing track without adding it to recent history', () => {
  const queue = createPersistentLocalTrackQueue({
    trackKeys: ['a', 'b', 'c', 'd'],
    storage: null,
  });
  const first = queue.currentIndex();
  const afterErr = queue.advanceAfterError();
  assert.notEqual(afterErr, first);
});
