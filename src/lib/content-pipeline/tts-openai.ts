/**
 * OpenAI TTS Module
 *
 * Generates English speech audio with OpenAI `gpt-4o-mini-tts`, then (when
 * subtitles are needed) recovers word-level timing by transcribing the audio
 * with Whisper. Whisper's words are aligned back onto the SOURCE text so the
 * SRT shows the exact scripture wording (e.g. KJV "Saviour", not "Savior").
 *
 * Long text is split into chunks under the TTS input limit; each chunk is
 * synthesized (and transcribed) separately and the MP3s are concatenated,
 * with timings offset by each chunk's duration.
 */

import type { WordTiming } from './srt-generator';

const SPEECH_URL = 'https://api.openai.com/v1/audio/speech';
const TRANSCRIBE_URL = 'https://api.openai.com/v1/audio/transcriptions';

export const OPENAI_TTS_MODEL = 'gpt-4o-mini-tts';

/** gpt-4o-mini-tts accepts ~2000 input tokens; 2500 chars stays well under. */
const MAX_CHUNK_CHARS = 2500;

/** Default voices when the admin setting is blank. */
export const DEFAULT_BIBLE_VOICE = 'onyx';
export const DEFAULT_MEDITATION_VOICE = 'sage';

/** Delivery direction passed to the model as `instructions`. */
export const BIBLE_INSTRUCTIONS =
  'Read this scripture aloud like a warm, reverent audiobook narrator: unhurried, clear, with gentle reverence and natural pauses.';
export const MEDITATION_INSTRUCTIONS =
  'Speak as a calm, soothing meditation guide: slow, soft, warm, with gentle pauses between sentences.';

export interface OpenAiTtsResult {
  /** Raw audio data (MP3) */
  audioBuffer: Buffer;
  /** Word timings for SRT generation (empty when withTimings is false) */
  words: WordTiming[];
}

export interface OpenAiTtsOptions {
  voice: string;
  instructions: string;
  /** Transcribe with Whisper to produce word timings (needed for SRT). */
  withTimings?: boolean;
  apiKey?: string;
}

/**
 * Generate speech (and optionally word timings) for `text`.
 *
 * @throws Error on API errors (message includes status + body excerpt)
 */
export async function generateTtsOpenAI(
  text: string,
  options: OpenAiTtsOptions
): Promise<OpenAiTtsResult> {
  const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY is not set');

  const chunks = splitIntoChunks(text, MAX_CHUNK_CHARS);
  const audioParts: Buffer[] = [];
  const words: WordTiming[] = [];
  let offset = 0;

  for (const chunk of chunks) {
    const audio = await synthesize(chunk, options.voice, options.instructions, apiKey);
    audioParts.push(audio);

    if (options.withTimings) {
      const { words: heard, duration } = await transcribe(audio, apiKey);
      for (const w of alignToSource(chunk, heard)) {
        words.push({
          word: w.word,
          startTime: w.startTime + offset,
          endTime: w.endTime + offset,
        });
      }
      offset += duration;
    }
  }

  return { audioBuffer: Buffer.concat(audioParts), words };
}

async function synthesize(
  input: string,
  voice: string,
  instructions: string,
  apiKey: string
): Promise<Buffer> {
  const res = await fetch(SPEECH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: OPENAI_TTS_MODEL,
      voice,
      input,
      instructions,
      response_format: 'mp3',
    }),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => 'unknown error');
    throw new Error(`OpenAI TTS error ${res.status}: ${body.slice(0, 300)}`);
  }

  return Buffer.from(await res.arrayBuffer());
}

async function transcribe(
  audio: Buffer,
  apiKey: string
): Promise<{ words: WordTiming[]; duration: number }> {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(audio)], { type: 'audio/mpeg' }), 'speech.mp3');
  form.append('model', 'whisper-1');
  form.append('response_format', 'verbose_json');
  form.append('timestamp_granularities[]', 'word');

  const res = await fetch(TRANSCRIBE_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => 'unknown error');
    throw new Error(`Whisper transcription error ${res.status}: ${body.slice(0, 300)}`);
  }

  const data = (await res.json()) as {
    duration?: number;
    words?: { word: string; start: number; end: number }[];
  };

  const words = (data.words ?? []).map((w) => ({
    word: w.word,
    startTime: w.start,
    endTime: w.end,
  }));
  const duration = data.duration ?? words[words.length - 1]?.endTime ?? 0;
  return { words, duration };
}

/**
 * Split text into chunks of at most `maxChars`, preferring paragraph, then
 * sentence, then word boundaries.
 */
export function splitIntoChunks(text: string, maxChars: number): string[] {
  const clean = text.trim();
  if (clean.length <= maxChars) return [clean];

  // Sentence-ish units: split after . ! ? ; : or newlines, keeping punctuation.
  const units = clean.match(/[^.!?;:\n]+[.!?;:]*["')\]]*\s*|\n+/g) ?? [clean];
  const chunks: string[] = [];
  let current = '';

  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };

  for (const unit of units) {
    if (unit.length > maxChars) {
      // A single run-on unit — fall back to word boundaries.
      flush();
      let piece = '';
      for (const word of unit.split(/(\s+)/)) {
        if ((piece + word).length > maxChars) {
          if (piece.trim()) chunks.push(piece.trim());
          piece = '';
        }
        piece += word;
      }
      current = piece;
      continue;
    }
    if ((current + unit).length > maxChars) flush();
    current += unit;
  }
  flush();
  return chunks;
}

const normalize = (w: string) => w.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Map Whisper's recognized words onto the source text's words.
 *
 * Runs a word-level edit-distance alignment on normalized tokens. Matched or
 * substituted source words take the heard word's timing; source words with no
 * counterpart are interpolated between their neighbours.
 */
export function alignToSource(source: string, heard: WordTiming[]): WordTiming[] {
  const src = source.split(/\s+/).filter((w) => normalize(w).length > 0);
  if (src.length === 0) return [];
  if (heard.length === 0) return [];

  const a = src.map(normalize);
  const b = heard.map((h) => normalize(h.word));
  const n = a.length;
  const m = b.length;

  // dp[i][j] = cost of aligning a[0..i) with b[0..j)
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const sub = dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      dp[i][j] = Math.min(sub, dp[i - 1][j] + 1, dp[i][j - 1] + 1);
    }
  }

  // Backtrack: record which heard word (if any) each source word maps to.
  const match: number[] = new Array(n).fill(-1);
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const sub = dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
    if (dp[i][j] === sub) {
      match[i - 1] = j - 1;
      i--;
      j--;
    } else if (dp[i][j] === dp[i - 1][j] + 1) {
      i--;
    } else {
      j--;
    }
  }

  const out: WordTiming[] = src.map((word, k) => {
    const h = match[k] >= 0 ? heard[match[k]] : null;
    return { word, startTime: h ? h.startTime : -1, endTime: h ? h.endTime : -1 };
  });

  // Interpolate unmatched runs between the surrounding matched words.
  const lastEnd = heard[heard.length - 1].endTime;
  let k = 0;
  while (k < out.length) {
    if (out[k].startTime >= 0) {
      k++;
      continue;
    }
    const runStart = k;
    while (k < out.length && out[k].startTime < 0) k++;
    const from = runStart > 0 ? out[runStart - 1].endTime : 0;
    const to = k < out.length ? out[k].startTime : lastEnd;
    const step = (to - from) / (k - runStart);
    for (let r = runStart; r < k; r++) {
      out[r].startTime = from + step * (r - runStart);
      out[r].endTime = from + step * (r - runStart + 1);
    }
  }

  return out;
}
