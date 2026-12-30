import { AppError, summarize, validateInput } from './summarizer.js';

const MAX_BODY_BYTES = 200_000;
const WINDOW_MS = 60_000;

export const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
};

export function sendJson(res, status, data) {
  res.writeHead(status, { ...JSON_HEADERS });
  res.end(JSON.stringify(data));
}

function checkContentType(contentType) {
  const type = (contentType || '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') throw new AppError(415, 'Отправьте текст в формате JSON.');
}

function parseBody(raw) {
  try { return JSON.parse(raw); } catch { throw new AppError(400, 'Не удалось прочитать запрос.'); }
}

async function readChunks(chunks) {
  const parts = [];
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new AppError(413, 'Слишком большой запрос.');
    parts.push(chunk);
  }
  return parseBody(Buffer.concat(parts).toString('utf8'));
}

async function readJson(req) {
  checkContentType(req.headers['content-type']);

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
    return parseBody(raw);
  }

  return readChunks(req);
}

export function errorHeaders(error) {
  if (error instanceof AppError) {
    if (error.status === 429) return { 'retry-after': '60' };
    if (error.status === 413) return { connection: 'close' };
  }
  return {};
}

export function errorResponse(error) {
  if (error instanceof AppError) {
    return { status: error.status, data: { error: error.message } };
  }
  console.error('Unexpected request error:', error.name);
  return { status: 500, data: { error: 'Внутренняя ошибка сервера. Попробуйте ещё раз.' } };
}

export async function handleSummarize(body, env = process.env, options = {}) {
  try {
    const text = body && typeof body === 'object' ? body.text : undefined;
    const valid = validateInput(text);
    options.checkLimit?.();
    const result = options.processText
      ? await options.processText(valid)
      : await summarize(valid, { env });
    return { status: 200, data: result, headers: {} };
  } catch (error) {
    return { ...errorResponse(error), headers: errorHeaders(error) };
  }
}

function createLimiter({ limit = 20, globalLimit = 120, now = Date.now }) {
  const clients = new Map();
  let windowStart = now();
  let total = 0;

  return function checkLimit(ip) {
    const time = now();
    if (time - windowStart >= WINDOW_MS) {
      clients.clear();
      total = 0;
      windowStart = time;
    }
    const count = clients.get(ip) || 0;
    if (count >= limit || total >= globalLimit) {
      throw new AppError(429, 'Слишком много запросов. Подождите минуту и попробуйте ещё раз.');
    }
    clients.set(ip, count + 1);
    total += 1;
  };
}

export function createHandler({ processText, limit = 20, globalLimit = 120, now = Date.now } = {}) {
  const checkLimit = createLimiter({ limit, globalLimit, now });

  return async function handler(req, res) {
    let result;
    try {
      if (req.method !== 'POST') {
        res.setHeader('allow', 'POST');
        throw new AppError(405, 'Метод не поддерживается.');
      }
      const body = await readJson(req);
      result = await handleSummarize(body, process.env, {
        processText,
        checkLimit() {
          const forwarded = process.env.VERCEL ? req.headers['x-vercel-forwarded-for'] : undefined;
          const ip = (typeof forwarded === 'string' && forwarded.split(',')[0].trim()) || req.socket?.remoteAddress || 'unknown';
          checkLimit(ip);
        },
      });
      if (result.status === 200) {
        sendJson(res, result.status, result.data);
        return;
      }
    } catch (error) {
      result = { ...errorResponse(error), headers: errorHeaders(error) };
    }
    for (const [name, value] of Object.entries(result.headers)) res.setHeader(name, value);
    sendJson(res, result.status, result.data);
  };
}

export function createWebHandler({ limit = 20, globalLimit = 120, now = Date.now, getEnv = () => process.env } = {}) {
  const checkLimit = createLimiter({ limit, globalLimit, now });

  return async function handler(req, context = {}) {
    let result;
    try {
      if (req.method !== 'POST') throw new AppError(405, 'Метод не поддерживается.');
      checkContentType(req.headers.get('content-type'));
      const body = await readChunks(req.body || []);
      result = await handleSummarize(body, getEnv(), {
        checkLimit() {
          checkLimit(context?.ip || 'unknown');
        },
      });
    } catch (error) {
      result = { ...errorResponse(error), headers: errorHeaders(error) };
      if (error instanceof AppError && error.status === 405) result.headers.allow = 'POST';
    }
    return new Response(req.method === 'HEAD' ? null : JSON.stringify(result.data), {
      status: result.status,
      headers: { ...JSON_HEADERS, ...result.headers },
    });
  };
}
