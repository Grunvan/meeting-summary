import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import netlifyHandler from '../netlify/functions/summarize.mjs';
import { createHandler, createWebHandler } from '../lib/handler.js';

const names = ['GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'LLM_PROVIDER', 'LLM_MODEL'];
let saved;
const source = 'Аня подготовит макет до среды. Обсудили выпуск приложения.';
const sample = {
  summary: 'Обсудили выпуск приложения и подготовку макета.',
  tasks: [{
    title: 'Подготовить макет',
    assignee: { value: 'Аня', quote: 'Аня подготовит макет до среды' },
    due: { value: 'до среды', quote: 'Аня подготовит макет до среды' },
  }],
};
const reply = (data) => new Response(JSON.stringify({
  candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(data) }] } }],
}), { headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) delete process.env[name];
  process.env.GEMINI_API_KEY = 'gemini-test-key';
  process.env.LLM_PROVIDER = 'gemini';
});

afterEach(() => {
  for (const name of names) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
});

let sequence = 0;
function request(body, { method = 'POST', headers = { 'content-type': 'application/json' } } = {}) {
  const init = { method, headers };
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
    init.body = typeof body === 'string' || body instanceof Uint8Array || body instanceof ReadableStream
      ? body
      : JSON.stringify(body);
    if (body instanceof ReadableStream) init.duplex = 'half';
  }
  return new Request('https://example.netlify.app/api/summarize', init);
}

function checkHeaders(response) {
  assert.ok(response instanceof Response);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
}

function call(body, options) {
  return netlifyHandler(request(body, options), { ip: 'client-' + (++sequence) });
}

test('Netlify function returns Gemini summary and tasks using process environment', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls++;
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-custom:generateContent');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['x-goog-api-key'], 'gemini-test-key');
    assert.deepEqual(JSON.parse(JSON.parse(init.body).contents[0].parts[0].text), { meeting_text: source });
    return reply(sample);
  });
  process.env.LLM_MODEL = 'gemini-custom';
  const response = await call({ text: '  ' + source + '  ' }, {
    headers: { 'content-type': 'Application/JSON; charset=utf-8' },
  });
  checkHeaders(response);
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.deepEqual(JSON.parse(text), sample);
  assert.ok(!text.includes('gemini-test-key'));
  assert.equal(calls, 1);
});

test('Netlify function supports another configured provider', async (t) => {
  process.env.LLM_PROVIDER = 'deepseek';
  process.env.DEEPSEEK_API_KEY = 'deepseek-test-key';
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(sample) } }] }));
  });
  const response = await call({ text: source });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), sample);
});

async function nodeResponse(body, { method = 'POST', headers = { 'content-type': 'application/json' } } = {}) {
  const raw = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))];
  const req = {
    method,
    headers,
    socket: { remoteAddress: 'node-client' },
    async *[Symbol.asyncIterator]() { yield* raw; },
  };
  const result = { headers: new Map() };
  const res = {
    setHeader(name, value) { result.headers.set(name.toLowerCase(), String(value)); },
    writeHead(status, values) {
      result.status = status;
      for (const [name, value] of Object.entries(values)) this.setHeader(name, value);
    },
    end(data) { result.data = JSON.parse(data); },
  };
  await createHandler()(req, res);
  return result;
}

test('Netlify validation errors match the Node and Vercel handler', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return reply(sample); });
  const cases = [
    [{ text: '' }, {}, 400],
    [{ text: ' \n\t ' }, {}, 400],
    [{ text: '   ' }, {}, 400],
    [{ text: 5 }, {}, 400],
    [{}, {}, 400],
    ['null', {}, 400],
    ['[]', {}, 400],
    ['{bad', {}, 400],
    ['', {}, 400],
    [undefined, {}, 400],
    [{ text: 'a'.repeat(30001) }, {}, 413],
    [{ text: source }, { method: 'GET' }, 405],
    [{ text: source }, { method: 'PUT' }, 405],
    [{ text: source }, { headers: { 'content-type': 'text/plain' } }, 415],
    [{ text: source }, { headers: {} }, 415],
    ['a'.repeat(200001), {}, 413],
  ];
  for (const [body, options, status] of cases) {
    const actual = await call(body, options);
    const expected = await nodeResponse(body, options);
    checkHeaders(actual);
    assert.equal(actual.status, status);
    assert.equal(expected.status, status);
    assert.deepEqual(await actual.json(), expected.data);
    if (status === 405) assert.equal(actual.headers.get('allow'), 'POST');
    if (status === 413 && typeof body === 'string') assert.equal(actual.headers.get('connection'), 'close');
  }
  assert.equal(calls, 0);
});

test('Netlify enforces the body limit in bytes on streamed requests', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return reply(sample); });
  const base = JSON.stringify({ text: source });
  const exact = base + ' '.repeat(200000 - Buffer.byteLength(base));
  assert.equal((await call(exact)).status, 200);
  assert.equal((await call(exact + ' ')).status, 413);

  let cancelled = false;
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      // Each Cyrillic character takes two bytes in UTF-8.
      controller.enqueue(encoder.encode('я'.repeat(50000)));
      controller.enqueue(encoder.encode('я'.repeat(50001)));
    },
    cancel() { cancelled = true; },
  });
  const response = await call(stream);
  checkHeaders(response);
  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), { error: 'Слишком большой запрос.' });
  assert.equal(cancelled, true);
  assert.equal(calls, 1);
});

test('Netlify decodes UTF-8 characters split across chunks', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => reply(sample));
  const bytes = new TextEncoder().encode(JSON.stringify({ text: source }));
  const split = bytes.indexOf(0xd0) + 1;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes.slice(0, split));
      controller.enqueue(bytes.slice(split));
      controller.close();
    },
  });
  const response = await call(stream);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), sample);
});

test('Netlify returns the same errors for missing configuration and model failures', async (t) => {
  t.mock.method(console, 'error', () => {});
  let behavior = async () => reply(sample);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return behavior(); });

  async function compare(status) {
    const actual = await call({ text: source });
    const expected = await nodeResponse({ text: source });
    checkHeaders(actual);
    assert.equal(actual.status, status);
    assert.equal(expected.status, status);
    assert.deepEqual(await actual.json(), expected.data);
  }

  delete process.env.GEMINI_API_KEY;
  await compare(503);
  process.env.LLM_PROVIDER = 'unknown';
  await compare(503);
  assert.equal(calls, 0);
  process.env.LLM_PROVIDER = 'gemini';
  process.env.GEMINI_API_KEY = 'gemini-test-key';

  for (const [upstream, status] of [[401, 503], [429, 503], [500, 502]]) {
    behavior = async () => new Response('', { status: upstream });
    await compare(status);
  }
  behavior = async () => reply({ summary: '' });
  await compare(502);
  behavior = async () => { throw new DOMException('timeout', 'TimeoutError'); };
  await compare(504);
  behavior = async () => { throw new TypeError('network'); };
  await compare(502);
});

test('Netlify adapter returns a generic response for unexpected errors', async (t) => {
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('must not be called'); });
  const stream = new ReadableStream({
    start(controller) { controller.error(new Error('private details')); },
  });
  const response = await call(stream);
  checkHeaders(response);
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Внутренняя ошибка сервера. Попробуйте ещё раз.' });
});

test('Netlify default function limits requests per client IP', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return reply(sample); });
  const send = (ip) => netlifyHandler(request({ text: source }, {
    headers: { 'content-type': 'application/json', 'x-forwarded-for': 'spoofed-' + (++sequence) },
  }), { ip });
  for (let i = 0; i < 20; i++) assert.equal((await send('limited-client')).status, 200);
  const limited = await send('limited-client');
  checkHeaders(limited);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get('retry-after'), '60');
  assert.deepEqual(await limited.json(), { error: 'Слишком много запросов. Подождите минуту и попробуйте ещё раз.' });
  assert.equal(calls, 20);
  assert.equal((await send('another-client')).status, 200);
});

test('Web adapter resets rate limits and enforces the global limit', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => reply(sample));
  let time = 0;
  const handler = createWebHandler({ limit: 1, globalLimit: 2, now: () => time });
  const send = (ip, text = source) => handler(request({ text }), { ip });
  assert.equal((await send('a', '')).status, 400);
  assert.equal((await send('a')).status, 200);
  assert.equal((await send('a')).status, 429);
  assert.equal((await send('b')).status, 200);
  assert.equal((await send('c')).status, 429);
  time = 60000;
  assert.equal((await send('a')).status, 200);
});

test('Netlify configuration publishes static files and rewrites the API', async () => {
  const config = await readFile(new URL('../netlify.toml', import.meta.url), 'utf8');
  assert.match(config, /publish = "public"/);
  assert.match(config, /functions = "netlify\/functions"/);
  assert.match(config, /\[\[redirects\]\]\s+from = "\/api\/summarize"\s+to = "\/\.netlify\/functions\/summarize"\s+status = 200/);
  assert.ok(config.includes(`Content-Security-Policy = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"`));
  assert.ok(config.includes('X-Content-Type-Options = "nosniff"'));
});
