import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseResult, summarize, SYSTEM_PROMPT } from '../lib/summarizer.js';

test('preserves an agreed relative deadline supported by question and answer', () => {
  const source = ['Мария, ты успеешь закончить регресс до пятницы?', 'Мария: Да, к пятнице', 'сделаю.'].join(String.fromCharCode(10));
  const quote = 'Мария, ты успеешь закончить регресс до пятницы? Мария: Да, к пятнице сделаю.';
  const data = {
    summary: 'Мария согласилась закончить регресс к пятнице.',
    tasks: [{
      title: 'Закончить регресс',
      assignee: { value: 'Мария', quote },
      due: { value: 'к пятнице', quote },
    }],
  };
  assert.deepEqual(parseResult(JSON.stringify(data), source), data);
});

test('keeps explicit deadlines and drops invented or unsupported deadlines', () => {
  const source = 'Релиз в понедельник. Ирина пришлёт клиенту отчёт до понедельника. Дмитрий проверит уведомления.';
  const tasks = [
    { title: 'Прислать клиенту отчёт', assignee: { value: 'Ирина', quote: 'Ирина пришлёт клиенту отчёт до понедельника' }, due: { value: 'до понедельника', quote: 'Ирина пришлёт клиенту отчёт до понедельника' } },
    { title: 'Проверить уведомления', assignee: null, due: null },
    { title: 'Переписанный срок', assignee: null, due: { value: '4 января', quote: 'Релиз в понедельник' } },
    { title: 'Выдуманная цитата', assignee: null, due: { value: 'завтра', quote: 'Дмитрий проверит уведомления завтра' } },
    { title: 'Изменённая цитата', assignee: null, due: { value: 'до понедельника', quote: 'Ирина пришлёт... до понедельника' } },
  ];
  const result = parseResult(JSON.stringify({ summary: 'Итоги', tasks }), source);
  assert.deepEqual(result.tasks[0], tasks[0]);
  assert.deepEqual(result.tasks[1], tasks[1]);
  for (const task of result.tasks.slice(2)) assert.equal(task.due, null);
});

test('Gemini prompt distinguishes agreed relative deadlines from general release dates', async () => {
  await summarize('Релиз в понедельник.', {
    env: { LLM_PROVIDER: 'gemini', GEMINI_API_KEY: 'test-key' },
    fetchImpl: async (url, init) => {
      const prompt = JSON.parse(init.body).systemInstruction.parts[0].text;
      assert.equal(prompt, SYSTEM_PROMPT);
      assert.match(prompt, /Обязательно сохраняй в due каждый срок/);
      assert.match(prompt, /к пятнице/);
      assert.match(prompt, /релиз в понедельник.*сама по себе не задаёт срок/);
      assert.match(prompt, /Не угадывай ответственных и сроки/);
      assert.match(prompt, /одним непрерывным фрагментом/);
      return new Response(JSON.stringify({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify({ summary: 'Релиз в понедельник.', tasks: [] }) }] } }],
      }), { status: 200 });
    },
  });
});

