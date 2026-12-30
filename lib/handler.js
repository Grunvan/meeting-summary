import { AppError, summarize, validateInput } from './summarizer.js';

const MAX_BODY_BYTES = 200_000;
const WINDOW_MS = 60_000;

export function sendJson(res, status, data) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

async function readJson(req) {
  const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new AppError(415, 'Отправьте текст в формате JSON.');

  // Vercel can parse the request body before the function is called.
  let preparsed;
  try {
    preparsed = req.body;
  } catch {
    throw new AppError(400, 'Не удалось прочитать запрос.');
  }
  if (preparsed !== undefined && preparsed !== null) {
    const raw = Buffer.isBuffer(preparsed) || typeof preparsed === 'string'
      ? preparsed.toString()
      : JSON.stringify(preparsed);
    if (Buffer.byteLength(raw) > MAX_BODY_BYTES) throw new AppError(413, 'Слишком большой запрос.');
    try { return JSON.parse(raw); } catch { throw new AppError(400, 'Не удалось прочитать запрос.'); }
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new AppError(413, 'Слишком большой запрос.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError(400, 'Не удалось прочитать запрос.');
  }
}

export function createHandler({ processText = summarize, limit = 20, globalLimit = 120, now = Date.now } = {}) {
  const clients = new Map();
  let windowStart = now();
  let total = 0;

  function checkLimit(req) {
    const time = now();
    if (time - windowStart >= WINDOW_MS) {
      clients.clear();
      total = 0;
      windowStart = time;
    }
    const forwarded = process.env.VERCEL ? req.headers['x-vercel-forwarded-for'] : undefined;
    const ip = (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) || req.socket?.remoteAddress || 'unknown';
    const count = clients.get(ip) || 0;
    if (count >= limit || total >= globalLimit) {
      throw new AppError(429, 'Слишком много запросов. Подождите минуту и попробуйте ещё раз.');
    }
    clients.set(ip, count + 1);
    total += 1;
  }

  return async function handler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        throw new AppError(405, 'Метод не поддерживается.');
      }
      const body = await readJson(req);
      const text = body && typeof body === 'object' ? body.text : undefined;
      const valid = validateInput(text);
      checkLimit(req);
      const result = await processText(valid);
      sendJson(res, 200, result);
    } catch (error) {
      if (error instanceof AppError) {
        if (error.status === 429) res.setHeader('retry-after', '60');
        if (error.status === 413) res.setHeader('connection', 'close');
        sendJson(res, error.status, { error: error.message });
      } else {
        console.error('Unexpected request error:', error.name);
        sendJson(res, 500, { error: 'Внутренняя ошибка сервера. Попробуйте ещё раз.' });
      }
    }
  };
}
