/**
 * OpenAI Text-to-Speech service.
 * Uses OpenAI's TTS API (tts-1 / tts-1-hd) for natural voice output.
 * Works with any OpenAI API key — no extra subscription needed.
 */

const OpenAI = require('openai');
const crypto = require('crypto');
require('dotenv').config();

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// Voice options: alloy, echo, fable, onyx, nova, shimmer
const VOICE = process.env.OPENAI_TTS_VOICE || 'nova';
const MODEL = process.env.OPENAI_TTS_MODEL || 'tts-1'; // tts-1 = fast, tts-1-hd = higher quality

// In-memory caches
const audioCache = new Map();     // token -> { buffer, createdAt }
const textCache = new Map();      // cleanText -> buffer
const CACHE_TTL_MS = 5 * 60 * 1000;
const TEXT_CACHE_MAX = 80;

function isConfigured() {
  return !!process.env.OPENAI_API_KEY;
}

function cleanText(text) {
  if (!text || typeof text !== 'string') return '';
  return text
    .replace(/\[\[PAUSE_SHORT\]\]/g, ' ')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Call OpenAI TTS API and return MP3 buffer.
 */
async function generateAudio(text) {
  const clean = cleanText(text);
  if (!clean) return null;

  const start = Date.now();
  try {
    const response = await openai.audio.speech.create({
      model: MODEL,
      voice: VOICE,
      input: clean,
      response_format: 'mp3',
    });

    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    console.log(`⏱️  [PERF] OpenAI TTS (API, ${MODEL}/${VOICE}): ${Date.now() - start}ms`);
    return buffer;
  } catch (error) {
    console.error('[OpenAI TTS] Error:', error.message);
    return null;
  }
}

/**
 * Generate audio and store in cache. Returns a token to retrieve via /audio/:token.
 * Caches by text so repeated phrases are instant.
 */
async function generateAndStoreAudio(text) {
  const clean = cleanText(text);
  if (!clean) return null;

  const t0 = Date.now();
  let buffer = textCache.get(clean);
  if (buffer) {
    console.log(`⏱️  [PERF] OpenAI TTS (cached): ${Date.now() - t0}ms`);
  } else {
    buffer = await generateAudio(text);
    if (!buffer) return null;
    textCache.set(clean, buffer);
    if (textCache.size > TEXT_CACHE_MAX) {
      const firstKey = textCache.keys().next().value;
      if (firstKey !== undefined) textCache.delete(firstKey);
    }
  }

  const token = crypto.randomBytes(16).toString('hex');
  audioCache.set(token, { buffer, createdAt: Date.now() });

  // Evict expired tokens
  if (audioCache.size > 100) {
    const now = Date.now();
    for (const [k, v] of audioCache.entries()) {
      if (now - v.createdAt > CACHE_TTL_MS) audioCache.delete(k);
    }
  }

  return token;
}

/**
 * Get cached audio buffer by token.
 */
function getAudioBuffer(token) {
  const entry = audioCache.get(token);
  if (!entry) return null;
  if (Date.now() - entry.createdAt > CACHE_TTL_MS) {
    audioCache.delete(token);
    return null;
  }
  return entry.buffer;
}

module.exports = {
  isConfigured,
  generateAudio,
  generateAndStoreAudio,
  getAudioBuffer,
};
