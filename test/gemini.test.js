import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttpServer } from 'node:http';
import vercelHandler from '../api/summarize.js';
import { getConfig, summarize, SYSTEM_PROMPT } from '../lib/summarizer.js';

const env = { GEMINI_API_KEY: 'gemini-test-key' };
const endpoint = (model) => 'https://generativelanguage.googleapis.com/v1beta/models/' + model + ':generateContent';
const source = 'Аня подготовит макет до среды. Обсудили выпуск приложения.';
const sample = {
  summary: 'Обсудили выпуск приложения и подготовку макета.',
  tasks: [{
    title: 'Подготовить макет',
    assignee: { value: 'Аня', quote: 'Аня подготовит макет до среды' },
    due: { value: 'до среды', quote: 'Аня подготовит макет до среды' },
  }],
};
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'content-type': 'application/json' },
});
const reply = (data, finishReason = 'STOP') => json({
  candidates: [{ finishReason, content: { role: 'model', parts: [{ text: JSON.stringify(data) }] } }],
});

test('Gemini is the default only when its key is set and no provider is specified', () => {
  assert.deepEqual(getConfig(env), { provider: 'gemini', apiKey: 'gemini-test-key', model: 'gemini-3.5-flash-lite' });
  assert.equal(getConfig({ DEEPSEEK_API_KEY: 'd' }).provider, 'deepseek');
  assert.equal(getConfig({ ...env, LLM_PROVIDER: '' }).provider, 'gemini');
  assert.equal(getConfig({ ...env, LLM_PROVIDER: 'GEMINI' }).provider, 'gemini');
  assert.throws(() => getConfig({ LLM_PROVIDER: 'gemini' }), { status: 503 });

  for (const provider of ['deepseek', 'openai', 'anthropic']) {
    const explicit = { ...env, LLM_PROVIDER: provider, LLM_MODEL: 'test-model', [provider.toUpperCase() + '_API_KEY']: 'other-key' };
    assert.deepEqual(getConfig(explicit), { provider, apiKey: 'other-key', model: 'test-model' });
  }
  assert.throws(() => getConfig({ ...env, LLM_PROVIDER: 'deepseek' }), { status: 503 });
});

test('Gemini sends a JSON request with the key in a header and returns validated data', async () => {
  let calls = 0;
  const content = JSON.stringify(sample);
  const result = await summarize('  ' + source + '  ', {
    env,
    fetchImpl: async (url, init) => {
      calls++;
      assert.equal(url, endpoint('gemini-3.5-flash-lite'));
      assert.equal(init.method, 'POST');
      assert.deepEqual(init.headers, { 'content-type': 'application/json', 'x-goog-api-key': 'gemini-test-key' });
      assert.ok(init.signal instanceof AbortSignal);
      assert.deepEqual(JSON.parse(init.body), {
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: 'user', parts: [{ text: JSON.stringify({ meeting_text: source }) }] }],
        generationConfig: { responseMimeType: 'application/json' },
      });
      return json({
        candidates: [{
          finishReason: 'STOP',
          content: {
            parts: [
              { text: 'Internal reasoning', thought: true },
              { text: content.slice(0, 20) },
              { text: content.slice(20) },
              { thoughtSignature: 'signature' },
            ],
          },
        }],
      });
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, sample);
});

test('Gemini supports a model override and removes unsupported task details', async () => {
  const data = {
    summary: 'Итоги',
    tasks: [{
      title: 'Подготовить макет',
      assignee: { value: 'Иван', quote: 'Иван подготовит макет' },
      due: null,
    }],
  };
  const result = await summarize(source, {
    env: { ...env, LLM_PROVIDER: 'gemini', LLM_MODEL: 'gemini-3.8-flash' },
    fetchImpl: async (url) => {
      assert.equal(url, endpoint('gemini-3.8-flash'));
      return reply(data);
    },
  });
  assert.deepEqual(result, { summary: 'Итоги', tasks: [{ title: 'Подготовить макет', assignee: null, due: null }] });

  const empty = await summarize(source, { env, fetchImpl: async () => reply({ summary: 'Обсудили выпуск.', tasks: [] }) });
  assert.deepEqual(empty, { summary: 'Обсудили выпуск.', tasks: [] });
});

test('Gemini rejects blocked, incomplete and malformed responses', async () => {
  const cases = [
    {},
    null,
    { promptFeedback: { blockReason: 'SAFETY' } },
    { candidates: [] },
    { candidates: [{ finishReason: 'STOP', content: { parts: [] } }] },
    { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'not json' }] } }] },
    { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"summary":"x"}' }] } }] },
    ...['MAX_TOKENS', 'SAFETY', 'RECITATION', 'OTHER'].map((finishReason) => ({
      candidates: [{ finishReason, content: { parts: [{ text: JSON.stringify(sample) }] } }],
    })),
  ];
  for (const data of cases) {
    await assert.rejects(summarize(source, { env, fetchImpl: async () => json(data) }), { status: 502 });
  }
  await assert.rejects(summarize(source, { env, fetchImpl: async () => new Response('bad') }), { status: 502 });
});

test('Gemini handles rate limits, authentication errors and timeouts', async (t) => {
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  for (const [upstream, expected] of [[429, 503], [401, 503], [403, 503], [400, 502], [500, 502]]) {
    await assert.rejects(
      summarize(source, { env, fetchImpl: async () => json({ error: { message: 'private upstream details' } }, upstream) }),
      { status: expected },
    );
  }
  await assert.rejects(summarize(source, {
    env,
    fetchImpl: async () => { throw new DOMException('timeout', 'TimeoutError'); },
  }), { status: 504 });
  assert.equal(logs.length, 5);
  assert.ok(logs.every((line) => !line.includes('gemini-test-key') && !line.includes(source) && !line.includes('private upstream details')));
});

test('Vercel API function uses Gemini from process environment', async (t) => {
  const names = ['LLM_PROVIDER', 'GEMINI_API_KEY', 'LLM_MODEL'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const realFetch = globalThis.fetch;
  const server = createHttpServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      // Simulate Vercel's preparsed request body.
      Object.defineProperty(req, 'body', {
        get() { return JSON.parse(Buffer.concat(chunks).toString()); },
      });
      vercelHandler(req, res);
    });
  });
  try {
    delete process.env.LLM_PROVIDER;
    delete process.env.LLM_MODEL;
    process.env.GEMINI_API_KEY = env.GEMINI_API_KEY;
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const local = 'http://127.0.0.1:' + server.address().port + '/api/summarize';
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.equal(url, endpoint('gemini-3.5-flash-lite'));
      calls++;
      return reply(sample);
    });
    const post = (body) => realFetch(local, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    const response = await post(JSON.stringify({ text: source }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), sample);
    assert.equal((await post('{bad')).status, 400);
    assert.equal((await realFetch(local)).status, 405);
    assert.equal(calls, 1);
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
