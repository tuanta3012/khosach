import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EDGE_SEC_MS_GEC_VERSION,
  adjustEdgeClockSkewFromDateHeader,
  formatEdgeRequestTimestamp,
  generateEdgeSecMsGecV2,
  getEdgeClockSkewSeconds,
  parseRfc2616DateSeconds,
  resetEdgeClockSkewForTest,
} from './edgeTtsDrm';
import {
  buildEdgeTtsSynthesisPlan,
  toEdgeCanonicalVoiceName,
} from './edgeTtsSsml';

test('generateEdgeSecMsGecV2 matches rany2/edge-tts v7.3+ reference vectors exactly', () => {
  assert.equal(EDGE_SEC_MS_GEC_VERSION, '2-143.0.3650.75');
  const vectors: ReadonlyArray<readonly [number, string]> = [
    [1700000000, '2CD23A2CA0B2595A-F3C846C370E05F9CC83ACC5F995C5F5D87A4D0F14CE8936A0F902E64099E38A2'],
    [1735689600, '54404AFE67C9B44A-E72E51D8B4F5F75E9A96B7E20D7877227455BC310433BD30C817CD54A1D9313E'],
    [1767225600, '723A6EBC411B23BB-214991EA6B1E401F3D777A699DDDEE75E29740EA7A5DCD1007366FA1090DD267'],
    [1798796000, '8E435F35FDEAF49B-CEBC580A0B706FD8FAFF7B4D90C35861AADC78849090167E0BADD935FA576AF4'],
  ];
  for (const [ts, expected] of vectors) {
    assert.equal(generateEdgeSecMsGecV2(ts), expected, `mismatch for unix timestamp ${ts}`);
  }
});

test('5-minute bucket rounding produces identical v2 tokens inside the same 300s window', () => {
  const t0 = 1767225600;
  assert.equal(generateEdgeSecMsGecV2(t0), generateEdgeSecMsGecV2(t0 + 299));
});

test('parseRfc2616DateSeconds and adjustEdgeClockSkewFromDateHeader sync clock skew cleanly', () => {
  resetEdgeClockSkewForTest();
  try {
    const serverSec = parseRfc2616DateSeconds('Fri, 01 Jan 2027 09:30:00 GMT');
    assert.equal(serverSec, Date.UTC(2027, 0, 1, 9, 30, 0) / 1000);
    assert.equal(parseRfc2616DateSeconds('invalid-date'), null);

    const shiftedFuture = new Date(Date.now() + 600_000).toUTCString();
    assert.equal(adjustEdgeClockSkewFromDateHeader(shiftedFuture), true);
    assert.ok(Math.abs(getEdgeClockSkewSeconds() - 600) <= 2);

    assert.equal(adjustEdgeClockSkewFromDateHeader(undefined), false);
  } finally {
    resetEdgeClockSkewForTest();
  }
});

test('formatEdgeRequestTimestamp uses UTC RFC format expected by Edge ReadAloud', () => {
  const sample = new Date(Date.UTC(2027, 0, 1, 9, 34, 54));
  assert.equal(
    formatEdgeRequestTimestamp(sample),
    'Fri, 01 Jan 2027 09:34:54 GMT+0000 (Coordinated Universal Time)',
  );
});

test('buildEdgeTtsSynthesisPlan emits Edge-compliant canonical voice SSML without <break> or multi-voice', () => {
  assert.equal(
    toEdgeCanonicalVoiceName('vi-VN-HoaiMyNeural'),
    'Microsoft Server Speech Text to Speech Voice (vi-VN, HoaiMyNeural)',
  );
  assert.equal(
    toEdgeCanonicalVoiceName('vi-VN-NamMinhNeural'),
    'Microsoft Server Speech Text to Speech Voice (vi-VN, NamMinhNeural)',
  );

  const singlePlan = buildEdgeTtsSynthesisPlan({
    text: 'Xin chào Hà Nội.\nChúc bạn đọc sách vui vẻ.',
    mode: 'single',
    presetId: 'literature',
    edgeSingleVoice: 'vi-VN-HoaiMyNeural',
  });
  assert.ok(singlePlan.ssml.includes("name='Microsoft Server Speech Text to Speech Voice (vi-VN, HoaiMyNeural)'"));
  assert.ok(singlePlan.ssml.includes("volume='+0%'"));
  assert.ok(!singlePlan.ssml.includes('<break'));
  assert.equal((singlePlan.ssml.match(/<voice\b/g) || []).length, 1);

  const signedZeroPlan = buildEdgeTtsSynthesisPlan({
    text: 'Thử giọng lịch sử.',
    mode: 'dialogue',
    presetId: 'history_knowledge',
    edgeNarratorVoice: 'vi-VN-NamMinhNeural',
    edgeCharacter1Voice: 'vi-VN-HoaiMyNeural',
    segments: [
      { speaker: 'Narrator', text: 'Ông nói:' },
      { speaker: 'Character1', text: 'Chào bạn.' },
    ],
  });
  assert.equal(signedZeroPlan.isDialogue, true);
  assert.equal(signedZeroPlan.turns.length, 2);
  assert.equal((signedZeroPlan.ssml.match(/<voice\b/g) || []).length, 1);
  assert.ok(signedZeroPlan.turns[1].ssml.includes("rate='+0%'"));
  assert.ok(signedZeroPlan.turns[1].ssml.includes("pitch='+0Hz'"));
  for (const turn of signedZeroPlan.turns) {
    assert.ok(!turn.ssml.includes('<break'));
    assert.equal((turn.ssml.match(/<voice\b/g) || []).length, 1);
  }
});
