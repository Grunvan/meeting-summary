import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createServer } from '../server.js';
import { parseResult, summarize, AppError } from '../lib/summarizer.js';

const env = { LLM_PROVIDER: 'deepseek', DEEPSEEK_API_KEY: 'test-key' };
const source = 'Договорились выпустить первую версию в пятницу. Аня подготовит макет, Борис проверит форму.';
const sample = {
  summary: 'Команда договорилась выпустить первую версию в пятницу.',
  tasks: [
    { title: 'Подготовить макет', assignee: { value: 'Аня', quote: 'Аня подготовит макет' }, due: null },
    { title: 'Проверить форму', assignee: { value: 'Борис', quote: 'Борис проверит форму' }, due: null },
  ],
};
const reply = (data) => new Response(JSON.stringify({
  choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(data) } }],
}), { status: 200, headers: { 'content-type': 'application/json' } });

async function withServer(options, fn) {
  const server = createServer(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body) => fetch(base + '/api/summarize', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  try { await fn({ base, post }); }
  finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('serves frontend and does not expose server files', async () => {
  await withServer({}, async ({ base }) => {
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Текст встречи/);
    assert.equal((await fetch(base + '/.env')).status, 404);
    assert.equal((await fetch(base + '/lib/summarizer.js')).status, 404);
  });
});

test('rejects empty, invalid and oversized input without calling model', async () => {
  let calls = 0;
  await withServer({ processText: async () => { calls++; return sample; } }, async ({ post, base }) => {
    for (const body of [{ text: '' }, { text: ' \n\t ' }, { text: 5 }, {}, 'null', '{bad']) {
      assert.equal((await post(body)).status, 400);
    }
    assert.equal((await post({ text: 'a'.repeat(30001) })).status, 413);
    assert.equal((await fetch(base + '/api/summarize')).status, 405);
    assert.equal(calls, 0);
  });
});

test('returns summary and tasks through HTTP API', async () => {
  const processText = (text) => summarize(text, {
    env,
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://api.deepseek.com/chat/completions');
      const body = JSON.parse(init.body);
      assert.equal(JSON.parse(body.messages[1].content).meeting_text, source);
      return reply(sample);
    },
  });
  await withServer({ processText }, async ({ post }) => {
    const response = await post({ text: `  ${source}  ` });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), sample);
  });
});

test('supports meetings without tasks and explicit deadlines', () => {
  assert.deepEqual(parseResult(JSON.stringify({ summary: 'Обсудили новости.', tasks: [] }), 'Обсудили новости.').tasks, []);
  const text = 'Мария пришлёт отчёт до 5 января.';
  const data = { summary: text, tasks: [{
    title: 'Прислать отчёт',
    assignee: { value: 'Мария', quote: text },
    due: { value: 'до 5 января', quote: text },
  }] };
  assert.deepEqual(parseResult(JSON.stringify(data), text), data);
});

test('drops details that are not supported by the source', () => {
  const result = parseResult(JSON.stringify({
    summary: 'Итоги',
    tasks: [{
      title: 'Подготовить макет',
      assignee: { value: 'Иван', quote: 'Иван подготовит макет' },
      due: { value: 'завтра', quote: 'Аня подготовит макет' },
    }],
  }), source);
  assert.equal(result.tasks[0].assignee, null);
  assert.equal(result.tasks[0].due, null);
});

test('rejects malformed model output', () => {
  for (const content of ['', 'not json', '{}', '{"summary":"x","tasks":[{"title":"a"}]}']) {
    assert.throws(() => parseResult(content, source), (e) => e instanceof AppError && e.status === 502);
  }
});

test('handles upstream errors, timeouts and missing configuration', async (t) => {
  t.mock.method(console, 'error', () => {});
  await assert.rejects(summarize(source, { env: {} }), { status: 503 });
  await assert.rejects(summarize(source, { env, fetchImpl: async () => new Response('', { status: 429 }) }), { status: 503 });
  await assert.rejects(summarize(source, { env, fetchImpl: async () => new Response('', { status: 500 }) }), { status: 502 });
  await assert.rejects(summarize(source, { env, fetchImpl: async () => { throw new DOMException('timeout', 'TimeoutError'); } }), { status: 504 });
  await assert.rejects(summarize(source, { env, fetchImpl: async () => { throw new TypeError('network'); } }), { status: 502 });
  const truncated = async () => new Response(JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '{}' } }] }));
  await assert.rejects(summarize(source, { env, fetchImpl: truncated }), { status: 502 });
});

test('supports OpenAI and Anthropic adapters', async () => {
  for (const provider of ['openai', 'anthropic']) {
    const result = await summarize(source, {
      env: { LLM_PROVIDER: provider, LLM_MODEL: 'test-model', [`${provider.toUpperCase()}_API_KEY`]: 'test' },
      fetchImpl: async (url) => {
        if (provider === 'anthropic') {
          assert.match(url, /api.anthropic.com/);
          return new Response(JSON.stringify({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(sample) }] }));
        }
        assert.match(url, /api.openai.com/);
        return reply(sample);
      },
    });
    assert.deepEqual(result, sample);
  }
});

test('limits request rate and resets after a minute', async () => {
  let time = 0;
  await withServer({ processText: async () => sample, limit: 1, now: () => time }, async ({ post }) => {
    assert.equal((await post({ text: source })).status, 200);
    const limited = await post({ text: source });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '60');
    time = 60000;
    assert.equal((await post({ text: source })).status, 200);
  });
});

// Minimal DOM for testing client-side request behavior without additional dependencies.
async function client(fetchImpl) {
  class Element {
    constructor() {
      this.listeners = {};
      this.attrs = {};
      this.children = [];
      this.hidden = false;
      this.value = '';
      this.textContent = '';
      this.disabled = false;
      this.classList = { toggle() {} };
      this.dataset = {};
    }
    addEventListener(name, fn) { this.listeners[name] = fn; }
    setAttribute(k, v) { this.attrs[k] = v; }
    removeAttribute(k) { delete this.attrs[k]; }
    focus() {}
    scrollIntoView() {}
    append(child) { this.children.push(child); }
    replaceChildren() { this.children = []; }
  }
  const elements = new Map();
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const context = {
    document: { getElementById: get, querySelectorAll: () => [], createElement: () => new Element() },
    window: { matchMedia: () => ({ matches: false }) },
    fetch: fetchImpl, AbortController, setTimeout, clearTimeout, navigator: {},
  };
  vm.runInNewContext(await readFile(new URL('../public/app.js', import.meta.url), 'utf8'), context);
  return { get, submit: () => get('form').listeners.submit({ preventDefault() {} }) };
}

test('client does not send empty or whitespace-only text', async () => {
  let calls = 0;
  const ui = await client(async () => { calls++; });
  for (const value of ['', '  \n ']) {
    ui.get('meeting').value = value;
    await ui.submit();
    assert.equal(ui.get('input-error').textContent, 'Введите текст встречи.');
  }
  assert.equal(calls, 0);
});

test('client shows loading, preserves text on error and retries', async () => {
  let calls = 0;
  const ui = await client(() => {
    calls++;
    if (calls === 1) return Promise.reject(new TypeError('Failed to fetch'));
    return Promise.resolve(new Response(JSON.stringify(sample), { status: 200 }));
  });
  ui.get('meeting').value = source;
  const pending = ui.submit();
  assert.equal(ui.get('loading').hidden, false);
  assert.equal(ui.get('submit').disabled, true);
  await ui.submit();
  assert.equal(calls, 1);
  await pending;
  assert.equal(ui.get('failure').hidden, false);
  assert.equal(ui.get('meeting').value, source);

  await ui.get('retry').listeners.click();
  assert.equal(calls, 2);
  assert.equal(ui.get('result').hidden, false);
  assert.equal(ui.get('tasks').children.length, 2);
  assert.equal(ui.get('meeting').value, source);
});

test('client displays an explicit message when there are no tasks', async () => {
  const ui = await client(async () => new Response(JSON.stringify({ summary: 'Обсудили новости.', tasks: [] }), { status: 200 }));
  ui.get('meeting').value = 'Обсудили новости.';
  await ui.submit();
  assert.equal(ui.get('no-tasks').hidden, false);
});
