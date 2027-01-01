import {
  DEFAULT_EDGE_CHARACTER_VOICE,
  DEFAULT_EDGE_NARRATOR_VOICE,
  DEFAULT_EDGE_SINGLE_VOICE,
  type EdgePresetVoiceProfile,
  getEdgePresetProfile,
  getEdgeVoiceGender,
  getForeignEdgeVoiceInfo,
  isEdgeTtsVoiceId,
} from '../config/ttsVoicePresets';
export type NetworkConnectionType = string;

export const EDGE_TTS_MODEL_ID = 'edge-tts' as const;
export const EDGE_TTS_OUTPUT_FORMAT = 'audio-24khz-48kbitrate-mono-mp3' as const;
export const EDGE_TTS_MIME_TYPE = 'audio/mpeg' as const;
export const EDGE_TTS_EXTENSION = 'mp3' as const;
export const EDGE_TTS_SAMPLE_RATE = 24_000;
export const EDGE_TTS_BITRATE_KBPS = 48;
export const EDGE_TTS_INTER_TURN_PAUSE_MS = 160;

export type TtsEnginePreference = 'auto' | 'gemini' | 'edge';
export type ResolvedTtsEngine = 'gemini' | 'edge';

export interface EdgeDialogueSegmentInput {
  speaker: 'Narrator' | 'Character1' | 'Character2';
  text: string;
}

export interface EdgeTtsTurnSpec {
  voice: string;
  rate: string;
  pitch: string;
  text: string;
  ssml: string;
  pauseAfterMs: number;
}

export interface EdgeTtsSynthesisPlan {
  ssml: string;
  turns: EdgeTtsTurnSpec[];
  xmlLang: string;
  singleVoice: string;
  isDialogue: boolean;
}

export function normalizeTtsEnginePreference(raw: unknown): TtsEnginePreference {
  if (raw === 'gemini' || raw === 'edge' || raw === 'auto') {
    return raw;
  }
  return 'auto';
}

export function resolveTtsEngineForNetwork(
  preference: TtsEnginePreference | undefined,
  connectionType?: NetworkConnectionType | string | null,
): ResolvedTtsEngine {
  if (preference === 'gemini') return 'gemini';
  if (preference === 'edge') return 'edge';
  const normalized = typeof connectionType === 'string' ? connectionType.trim().toLowerCase() : '';
  if (
    normalized === 'cellular' ||
    normalized === '2g' ||
    normalized === '3g' ||
    normalized === '4g' ||
    normalized === '5g'
  ) {
    return 'edge';
  }
  return 'gemini';
}

export function escapeSsmlText(text: string): string {
  // Strip XML 1.0 illegal control characters while keeping tabs, newlines, and printable Unicode
  const cleaned = String(text || '').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function formatSsmlParagraphWithBreaks(
  rawText: string,
  profile: Pick<EdgePresetVoiceProfile, 'sentenceBreakMs' | 'paragraphBreakMs'>,
): string {
  const normalized = String(rawText || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '';
  const paragraphs = normalized
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  const paragraphPauseTag = profile.paragraphBreakMs > 0
    ? ` <break time="${Math.min(1200, Math.max(120, Math.round(profile.paragraphBreakMs)))}ms"/> `
    : ' ';
  const sentencePauseMs = Math.min(800, Math.max(80, Math.round(profile.sentenceBreakMs)));

  const formattedParagraphs = paragraphs.map((paragraph) => {
    const escaped = escapeSsmlText(paragraph);
    if (sentencePauseMs <= 0) return escaped;
    // Inject gentle pause after explicit ellipses or long-sentence terminators inside a paragraph
    return escaped
      .replace(/(\u2026|\.\.\.)(?=\s+\S)/g, `$1<break time="${sentencePauseMs}ms"/>`)
      .replace(/([.!?])(?=\s+[A-ZÀÁÂÃÈÉÊÌÍÒÓÔÕÙÚĂĐĨŨƠƯĂẠẢẤẦẨẪẬẮẰẲẴẶẸẺẼẾỀỂỄỆỈỊỌỎỐỒỔỖỘỚỜỞỠỢỤỦỨỪỬỮỰỲỴÝỶỸ“"«(])/g, `$1<break time="${sentencePauseMs}ms"/>`);
  });

  return formattedParagraphs.join(paragraphPauseTag);
}

function buildSingleVoiceSsmlDocument(params: {
  xmlLang: string;
  voice: string;
  rate: string;
  pitch: string;
  innerMarkup: string;
}): string {
  return [
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${params.xmlLang}">`,
    `<voice name="${params.voice}">`,
    `<prosody rate="${params.rate}" pitch="${params.pitch}">${params.innerMarkup}</prosody>`,
    '</voice>',
    '</speak>',
  ].join('');
}

const MALE_SPEAKER_CUE_REGEX =
  /\b(anh|ông|chàng|hắn|cậu|bố|cha|chú|bác|thằng|gã|lão|cụ ông|con trai|bạn trai|chồng|anh ấy|ông ấy|cậu ấy)\b/i;
const FEMALE_SPEAKER_CUE_REGEX =
  /\b(cô|chị|bà|nàng|em gái|mẹ|má|dì|mợ|cô ấy|bà ấy|chị ấy|con gái|bạn gái|vợ|bé gái)\b/i;
const DIALOGUE_ATTRIBUTION_VERB_REGEX =
  /\b(nói|đáp|hỏi|thì thầm|kêu|hét|nhắc|bảo|cười|trả lời|thốt|gọi|nhắn|quát|lẩm bẩm|ngắt lời|tiếp lời)\b/i;

function inferQuoteSpeakerRole(params: {
  contextBefore: string;
  contextAfter: string;
  narratorGender: 'male' | 'female' | null;
  character1Gender: 'male' | 'female' | null;
}): 'Narrator' | 'Character1' {
  const { narratorGender, character1Gender } = params;
  if (!narratorGender || !character1Gender || narratorGender === character1Gender) {
    return 'Character1';
  }
  const tailBefore = params.contextBefore.slice(-80);
  const headAfter = params.contextAfter.slice(0, 75);
  const relevantContext = `${tailBefore} ${headAfter}`;
  const hasAttrVerb = DIALOGUE_ATTRIBUTION_VERB_REGEX.test(relevantContext) || /[:]\s*$/.test(tailBefore.trim());
  if (!hasAttrVerb) {
    return 'Character1';
  }
  const hasMaleCue = MALE_SPEAKER_CUE_REGEX.test(relevantContext);
  const hasFemaleCue = FEMALE_SPEAKER_CUE_REGEX.test(relevantContext);
  if (hasMaleCue && !hasFemaleCue) {
    return narratorGender === 'male' ? 'Narrator' : 'Character1';
  }
  if (hasFemaleCue && !hasMaleCue) {
    return narratorGender === 'female' ? 'Narrator' : 'Character1';
  }
  return 'Character1';
}

/**
 * Deterministic local dialogue splitter for Edge TTS when Gemini LLM dialogue segmentation
 * is unavailable or skipped (e.g., on 4G mobile data or after Gemini failure).
 */
export function splitTextToDialogueSegmentsLocally(
  rawText: string,
  options?: {
    narratorVoice?: string;
    character1Voice?: string;
  },
): EdgeDialogueSegmentInput[] {
  const text = String(rawText || '').trim();
  if (!text) return [];
  const narratorGender = getEdgeVoiceGender(options?.narratorVoice) ?? null;
  const character1Gender = getEdgeVoiceGender(options?.character1Voice) ?? null;

  const rawSegments: EdgeDialogueSegmentInput[] = [];
  const pushSegment = (speaker: 'Narrator' | 'Character1', partText: string) => {
    const trimmed = partText.trim();
    if (!trimmed) return;
    const prev = rawSegments[rawSegments.length - 1];
    if (prev && prev.speaker === speaker) {
      prev.text = `${prev.text}\n${trimmed}`;
    } else {
      rawSegments.push({ speaker, text: trimmed });
    }
  };

  // Match quoted direct speech OR line-starting dash dialogue ("— ..." / "- ...")
  const lines = text.split(/\n+/);
  for (const line of lines) {
    const trimmedLine = line.trim();
    if (!trimmedLine) continue;

    // Check line-initial Vietnamese dialogue dash: "— Lời thoại" or "- Lời thoại"
    const dashMatch = trimmedLine.match(/^([\-–—])\s+(.+)$/);
    if (dashMatch) {
      const content = dashMatch[2];
      // Look for trailing attribution split like "Anh đi đâu thế? – cô hỏi."
      const inlineAttr = content.match(/^(.+?[.!?…])\s+([\-–—]\s+.*)$/);
      if (inlineAttr) {
        const spokenPart = inlineAttr[1].trim();
        const afterAttr = inlineAttr[2].trim();
        const speaker = inferQuoteSpeakerRole({
          contextBefore: rawSegments[rawSegments.length - 1]?.text || '',
          contextAfter: afterAttr,
          narratorGender,
          character1Gender,
        });
        pushSegment(speaker, spokenPart);
        pushSegment('Narrator', afterAttr.replace(/^[\-–—]\s*/, ''));
      } else {
        const speaker = inferQuoteSpeakerRole({
          contextBefore: rawSegments[rawSegments.length - 1]?.text || '',
          contextAfter: '',
          narratorGender,
          character1Gender,
        });
        pushSegment(speaker, content);
      }
      continue;
    }

    // Split inline quoted speech: "..." or “...” or «...»
    const quoteRegex = /(?:“([^”]{2,})”|"([^"]{2,})"|«([^»]{2,})»)/g;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = quoteRegex.exec(trimmedLine)) !== null) {
      const before = trimmedLine.slice(cursor, match.index);
      if (before.trim()) {
        pushSegment('Narrator', before);
      }
      const quotedBody = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (quotedBody) {
        const fullQuote = match[0];
        const after = trimmedLine.slice(match.index + fullQuote.length, match.index + fullQuote.length + 90);
        const speaker = inferQuoteSpeakerRole({
          contextBefore: before || rawSegments[rawSegments.length - 1]?.text || '',
          contextAfter: after,
          narratorGender,
          character1Gender,
        });
        pushSegment(speaker, quotedBody);
      }
      cursor = match.index + match[0].length;
    }
    if (cursor < trimmedLine.length) {
      const tail = trimmedLine.slice(cursor);
      if (tail.trim()) {
        pushSegment('Narrator', tail);
      }
    }
  }

  return rawSegments.length > 0 ? rawSegments : [{ speaker: 'Narrator', text }];
}

export function buildEdgeTtsSynthesisPlan(params: {
  text: string;
  segments?: EdgeDialogueSegmentInput[];
  mode: 'single' | 'dialogue';
  presetId?: string;
  edgeSingleVoice?: string;
  edgeNarratorVoice?: string;
  edgeCharacter1Voice?: string;
  languageCode?: string;
  foreignGender?: string;
}): EdgeTtsSynthesisPlan {
  const profile = getEdgePresetProfile(params.presetId);
  const langCode = (params.languageCode || 'vi').trim().toLowerCase();
  const isForeign = langCode !== 'vi';

  if (isForeign) {
    const foreign = getForeignEdgeVoiceInfo(langCode, params.foreignGender);
    const inner = formatSsmlParagraphWithBreaks(params.text, profile);
    const ssml = buildSingleVoiceSsmlDocument({
      xmlLang: foreign.xmlLang,
      voice: foreign.voiceId,
      rate: profile.rate,
      pitch: profile.pitch,
      innerMarkup: inner,
    });
    return {
      ssml,
      turns: [{
        voice: foreign.voiceId,
        rate: profile.rate,
        pitch: profile.pitch,
        text: params.text,
        ssml,
        pauseAfterMs: 0,
      }],
      xmlLang: foreign.xmlLang,
      singleVoice: foreign.voiceId,
      isDialogue: false,
    };
  }

  const singleVoice = isEdgeTtsVoiceId(params.edgeSingleVoice)
    ? params.edgeSingleVoice
    : profile.singleVoice || DEFAULT_EDGE_SINGLE_VOICE;
  const narratorVoice = isEdgeTtsVoiceId(params.edgeNarratorVoice)
    ? params.edgeNarratorVoice
    : profile.narratorVoice || DEFAULT_EDGE_NARRATOR_VOICE;
  const character1Voice = isEdgeTtsVoiceId(params.edgeCharacter1Voice)
    ? params.edgeCharacter1Voice
    : profile.characterVoices[0] || DEFAULT_EDGE_CHARACTER_VOICE;

  if (params.mode !== 'dialogue' || narratorVoice === character1Voice) {
    const voice = params.mode === 'dialogue' ? narratorVoice : singleVoice;
    const inner = formatSsmlParagraphWithBreaks(params.text, profile);
    const ssml = buildSingleVoiceSsmlDocument({
      xmlLang: 'vi-VN',
      voice,
      rate: profile.rate,
      pitch: profile.pitch,
      innerMarkup: inner,
    });
    return {
      ssml,
      turns: [{
        voice,
        rate: profile.rate,
        pitch: profile.pitch,
        text: params.text,
        ssml,
        pauseAfterMs: 0,
      }],
      xmlLang: 'vi-VN',
      singleVoice: voice,
      isDialogue: false,
    };
  }

  const candidateSegments =
    Array.isArray(params.segments) && params.segments.length > 0
      ? params.segments.filter((s) => Boolean(s.text?.trim()))
      : splitTextToDialogueSegmentsLocally(params.text, { narratorVoice, character1Voice });

  const mergedSegments: EdgeDialogueSegmentInput[] = [];
  for (const seg of candidateSegments) {
    const normalizedSpeaker = seg.speaker === 'Character2' ? 'Character1' : seg.speaker;
    const trimmed = seg.text.trim();
    if (!trimmed) continue;
    const prev = mergedSegments[mergedSegments.length - 1];
    if (prev && prev.speaker === normalizedSpeaker) {
      prev.text = `${prev.text}\n${trimmed}`;
    } else {
      mergedSegments.push({ speaker: normalizedSpeaker, text: trimmed });
    }
  }

  const distinctVoices = new Set(
    mergedSegments.map((s) => (s.speaker === 'Narrator' ? narratorVoice : character1Voice)),
  );
  if (mergedSegments.length < 2 || distinctVoices.size < 2) {
    const fallbackVoice = mergedSegments[0]?.speaker === 'Character1' ? character1Voice : narratorVoice;
    const inner = formatSsmlParagraphWithBreaks(params.text, profile);
    const ssml = buildSingleVoiceSsmlDocument({
      xmlLang: 'vi-VN',
      voice: fallbackVoice,
      rate: profile.rate,
      pitch: profile.pitch,
      innerMarkup: inner,
    });
    return {
      ssml,
      turns: [{
        voice: fallbackVoice,
        rate: profile.rate,
        pitch: profile.pitch,
        text: params.text,
        ssml,
        pauseAfterMs: 0,
      }],
      xmlLang: 'vi-VN',
      singleVoice: fallbackVoice,
      isDialogue: false,
    };
  }

  const turns: EdgeTtsTurnSpec[] = mergedSegments.map((seg, index) => {
    const isChar = seg.speaker !== 'Narrator';
    const voice = isChar ? character1Voice : narratorVoice;
    const rate = isChar ? profile.characterRate : profile.rate;
    const pitch = isChar ? profile.characterPitch : profile.pitch;
    const inner = formatSsmlParagraphWithBreaks(seg.text, profile);
    const turnSsml = buildSingleVoiceSsmlDocument({
      xmlLang: 'vi-VN',
      voice,
      rate,
      pitch,
      innerMarkup: inner,
    });
    return {
      voice,
      rate,
      pitch,
      text: seg.text,
      ssml: turnSsml,
      pauseAfterMs: index < mergedSegments.length - 1 ? EDGE_TTS_INTER_TURN_PAUSE_MS : 0,
    };
  });

  const combinedVoices = turns.map((turn, index) => {
    const inner = formatSsmlParagraphWithBreaks(turn.text, profile);
    const pauseTail =
      index < turns.length - 1 && turn.pauseAfterMs > 0
        ? `<break time="${turn.pauseAfterMs}ms"/>`
        : '';
    return `<voice name="${turn.voice}"><prosody rate="${turn.rate}" pitch="${turn.pitch}">${inner}${pauseTail}</prosody></voice>`;
  });

  const ssml = [
    '<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="vi-VN">',
    ...combinedVoices,
    '</speak>',
  ].join('');

  return {
    ssml,
    turns,
    xmlLang: 'vi-VN',
    singleVoice: narratorVoice,
    isDialogue: true,
  };
}

// ============================================================================
// MPEG Layer III Audio Frame Parser, Exact Duration & Pure Frame Concatenator
// ============================================================================

const MPEG_V1_L1_BITRATES = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0];
const MPEG_V1_L2_BITRATES = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0];
const MPEG_V1_L3_BITRATES = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const MPEG_V2_L1_BITRATES = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0];
const MPEG_V2_L23_BITRATES = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];

const MPEG_V1_RATES = [44100, 48000, 32000];
const MPEG_V2_RATES = [22050, 24000, 16000];
const MPEG_V25_RATES = [11025, 12000, 8000];

interface ParsedMpegFrameHeader {
  frameLength: number;
  sampleRate: number;
  samplesPerFrame: number;
  bitrateKbps: number;
  channelMode: number;
  versionBits: number;
  layerBits: number;
}

function parseMpegFrameHeader(bytes: Uint8Array, offset: number): ParsedMpegFrameHeader | null {
  if (offset + 4 > bytes.length) return null;
  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  const b2 = bytes[offset + 2];
  const b3 = bytes[offset + 3];
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) return null;

  const versionBits = (b1 >> 3) & 0x03; // 0=2.5, 1=reserved, 2=2, 3=1
  const layerBits = (b1 >> 1) & 0x03;   // 1=L3, 2=L2, 3=L1
  if (versionBits === 1 || layerBits === 0) return null;

  const bitrateIdx = (b2 >> 4) & 0x0f;
  const rateIdx = (b2 >> 2) & 0x03;
  const padding = (b2 >> 1) & 0x01;
  if (bitrateIdx === 0 || bitrateIdx === 15 || rateIdx === 3) return null;

  const sampleRate =
    versionBits === 3
      ? MPEG_V1_RATES[rateIdx]
      : versionBits === 2
        ? MPEG_V2_RATES[rateIdx]
        : MPEG_V25_RATES[rateIdx];

  let bitrateKbps = 0;
  if (versionBits === 3) {
    bitrateKbps =
      layerBits === 3
        ? MPEG_V1_L1_BITRATES[bitrateIdx]
        : layerBits === 2
          ? MPEG_V1_L2_BITRATES[bitrateIdx]
          : MPEG_V1_L3_BITRATES[bitrateIdx];
  } else {
    bitrateKbps =
      layerBits === 3
        ? MPEG_V2_L1_BITRATES[bitrateIdx]
        : MPEG_V2_L23_BITRATES[bitrateIdx];
  }
  if (!bitrateKbps || !sampleRate) return null;

  let samplesPerFrame: number;
  let frameLength: number;
  if (layerBits === 3) {
    // Layer I
    samplesPerFrame = 384;
    frameLength = (Math.floor((12 * bitrateKbps * 1000) / sampleRate) + padding) * 4;
  } else if (layerBits === 2) {
    // Layer II
    samplesPerFrame = 1152;
    frameLength = Math.floor((144 * bitrateKbps * 1000) / sampleRate) + padding;
  } else {
    // Layer III
    samplesPerFrame = versionBits === 3 ? 1152 : 576;
    const coeff = versionBits === 3 ? 144 : 72;
    frameLength = Math.floor((coeff * bitrateKbps * 1000) / sampleRate) + padding;
  }
  if (frameLength < 4 || offset + frameLength > bytes.length) return null;

  return {
    frameLength,
    sampleRate,
    samplesPerFrame,
    bitrateKbps,
    channelMode: (b3 >> 6) & 0x03,
    versionBits,
    layerBits,
  };
}

export function stripMp3Tags(rawBytes: Uint8Array): Uint8Array {
  let start = 0;
  let end = rawBytes.length;

  // Strip ID3v2 header(s)
  while (
    start + 10 <= end &&
    rawBytes[start] === 0x49 &&
    rawBytes[start + 1] === 0x44 &&
    rawBytes[start + 2] === 0x33
  ) {
    const size =
      ((rawBytes[start + 6] & 0x7f) << 21) |
      ((rawBytes[start + 7] & 0x7f) << 14) |
      ((rawBytes[start + 8] & 0x7f) << 7) |
      (rawBytes[start + 9] & 0x7f);
    const hasFooter = (rawBytes[start + 5] & 0x10) !== 0;
    const totalTagLen = 10 + size + (hasFooter ? 10 : 0);
    if (totalTagLen <= 0 || start + totalTagLen > end) break;
    start += totalTagLen;
  }

  // Strip trailing ID3v1 (128 bytes starting with "TAG")
  if (
    end - start >= 128 &&
    rawBytes[end - 128] === 0x54 &&
    rawBytes[end - 127] === 0x41 &&
    rawBytes[end - 126] === 0x47
  ) {
    end -= 128;
  }

  // Align to first valid sync frame
  let firstSync = start;
  while (firstSync + 4 <= end) {
    if (parseMpegFrameHeader(rawBytes, firstSync)) {
      break;
    }
    firstSync += 1;
  }
  if (firstSync < end && parseMpegFrameHeader(rawBytes, firstSync)) {
    start = firstSync;
  }

  return start === 0 && end === rawBytes.length ? rawBytes : rawBytes.subarray(start, end);
}

function readXingFrameCount(bytes: Uint8Array, frameOffset: number, header: ParsedMpegFrameHeader): number {
  const sideInfoSize =
    header.versionBits === 3
      ? (header.channelMode === 3 ? 17 : 32)
      : (header.channelMode === 3 ? 9 : 17);
  const tagOffset = frameOffset + 4 + sideInfoSize;
  if (tagOffset + 12 > frameOffset + header.frameLength) return 0;
  const tag = String.fromCharCode(
    bytes[tagOffset],
    bytes[tagOffset + 1],
    bytes[tagOffset + 2],
    bytes[tagOffset + 3],
  );
  if (tag !== 'Xing' && tag !== 'Info') return 0;
  const flags =
    ((bytes[tagOffset + 4] & 0xff) << 24) |
    ((bytes[tagOffset + 5] & 0xff) << 16) |
    ((bytes[tagOffset + 6] & 0xff) << 8) |
    (bytes[tagOffset + 7] & 0xff);
  if ((flags & 0x01) === 0) return 0;
  const frameCount =
    ((bytes[tagOffset + 8] & 0xff) << 24) |
    ((bytes[tagOffset + 9] & 0xff) << 16) |
    ((bytes[tagOffset + 10] & 0xff) << 8) |
    (bytes[tagOffset + 11] & 0xff);
  return frameCount > 0 ? frameCount : 0;
}

/**
 * Computes exact duration in milliseconds by walking every MPEG audio frame
 * (or reading valid Xing/Info frame headers). Falls back to bitrate estimate only
 * if no valid frames can be parsed.
 */
export function readMp3DurationMs(rawBytes: Uint8Array, fallbackBitrateKbps = EDGE_TTS_BITRATE_KBPS): number {
  if (!rawBytes || rawBytes.byteLength === 0) return 0;
  const bytes = stripMp3Tags(rawBytes);
  let pos = 0;
  let totalDurationSec = 0;
  let parsedFrames = 0;

  while (pos + 4 <= bytes.length) {
    const header = parseMpegFrameHeader(bytes, pos);
    if (!header) {
      pos += 1;
      continue;
    }
    if (parsedFrames === 0) {
      const xingFrames = readXingFrameCount(bytes, pos, header);
      if (xingFrames > 0) {
        return Math.max(1, Math.round((xingFrames * header.samplesPerFrame * 1000) / header.sampleRate));
      }
    }
    parsedFrames += 1;
    totalDurationSec += header.samplesPerFrame / header.sampleRate;
    pos += header.frameLength;
  }

  if (parsedFrames > 0 && totalDurationSec > 0) {
    return Math.max(1, Math.round(totalDurationSec * 1000));
  }

  if (fallbackBitrateKbps > 0 && bytes.length > 0) {
    return Math.max(1, Math.round((bytes.length * 8) / fallbackBitrateKbps));
  }
  return 0;
}

/**
 * Creates valid MPEG-2 Layer III mono 24 kHz 48 kbps silent frames (144 bytes = 24 ms/frame)
 * for smooth dialogue turn transitions when turns are synthesized individually.
 */
export function createSilentMpeg24k48kFrames(durationMs: number): Uint8Array {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return new Uint8Array(0);
  const frameDurationMs = 24; // 576 / 24000 * 1000
  const frameBytes = 144;     // 72 * 48000 / 24000
  const count = Math.max(1, Math.round(durationMs / frameDurationMs));
  const out = new Uint8Array(count * frameBytes);
  for (let i = 0; i < count; i += 1) {
    const base = i * frameBytes;
    // MPEG-2 Layer III, no CRC, 48 kbps (index 6), 24000 Hz (index 1), mono (channel mode 3)
    out[base] = 0xff;
    out[base + 1] = 0xf3;
    out[base + 2] = 0x64;
    out[base + 3] = 0xc0;
  }
  return out;
}

export function concatenateMp3BuffersWithoutTags(
  chunks: readonly Uint8Array[],
  pauseBetweenChunksMs = 0,
): Uint8Array {
  const cleaned = chunks.map((chunk) => stripMp3Tags(chunk)).filter((chunk) => chunk.length > 0);
  if (cleaned.length === 0) return new Uint8Array(0);
  if (cleaned.length === 1) return cleaned[0];

  const gap = pauseBetweenChunksMs > 0 ? createSilentMpeg24k48kFrames(pauseBetweenChunksMs) : null;
  let totalBytes = 0;
  cleaned.forEach((chunk, index) => {
    totalBytes += chunk.length;
    if (gap && index < cleaned.length - 1) totalBytes += gap.length;
  });

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  cleaned.forEach((chunk, index) => {
    merged.set(chunk, offset);
    offset += chunk.length;
    if (gap && index < cleaned.length - 1) {
      merged.set(gap, offset);
      offset += gap.length;
    }
  });
  return merged;
}
