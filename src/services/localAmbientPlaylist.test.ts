import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_AMBIENT_VOLUME_PERCENT,
  LOCAL_AUDIO_ACCEPT_ATTR,
  MAX_AMBIENT_VOLUME_PERCENT,
  MIN_AMBIENT_VOLUME_PERCENT,
  createLocalTrackQueue,
  createShuffledIndices,
  extractFolderNameFromWebFiles,
  filterSupportedLocalAudioFiles,
  formatLocalMusicFolderLabel,
  getAudioFileExtension,
  isSupportedLocalAudioFileName,
  normalizeAmbientMusicSource,
  normalizeAmbientVolumePercent,
  resolveEffectiveAmbientMusicSource,
  stepAmbientVolume,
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
