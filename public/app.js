(() => {
  const $ = (id) => document.getElementById(id);
  const form = $('form');
  const input = $('meeting');
  const submit = $('submit');
  const MAX_CHARS = 30000;
  let busy = false;
  let current = null;
  let processedText = '';

  const examples = [
    'Договорились выпустить первую версию личного кабинета в пятницу. Аня подготовит макеты до среды, Борис проверит форму восстановления пароля. Нужно также обновить инструкцию для службы поддержки.',
    'На встрече рассказали, как пользователи оценивают новый поиск по каталогу. Большинству понравилась скорость работы. Никаких изменений не планируем, следующие шаги не назначали.'
  ];

  function show(state) {
    for (const name of ['empty', 'loading', 'failure', 'result']) $(name).hidden = name !== state;
    $('actions').hidden = state !== 'result';
    $('result-panel').setAttribute('aria-busy', String(state === 'loading'));
  }

  function setInputError(message) {
    $('input-error').textContent = message;
    $('input-error').hidden = !message;
    if (message) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  function updateInput() {
    $('count').textContent = `${input.value.length.toLocaleString('ru-RU')} / ${MAX_CHARS.toLocaleString('ru-RU')}`;
    $('count').classList.toggle('over', input.value.length > MAX_CHARS);
    $('clear').hidden = !input.value.length;
    if (current) $('stale').hidden = input.value.trim() === processedText;
  }

  function setBusy(value) {
    busy = value;
    submit.disabled = value;
    input.readOnly = value;
    $('clear').disabled = value;
    $('retry').disabled = value;
    document.querySelectorAll('[data-example]').forEach((button) => { button.disabled = value; });
    $('submit-label').textContent = value ? 'Обрабатываем…' : 'Подвести итоги';
  }

  function addMeta(parent, label, detail) {
    if (!detail) return;
    const span = document.createElement('span');
    span.className = 'tag ' + (label === 'Ответственный' ? 'tag-person' : 'tag-date');
    span.textContent = `${label}: ${detail.value}`;
    span.title = `Из текста встречи: ${detail.quote}`;
    parent.append(span);
  }

  function validDetail(d) {
    return d === null || (d && typeof d.value === 'string' && typeof d.quote === 'string');
  }

  function render(data) {
    if (!data || typeof data.summary !== 'string' || !Array.isArray(data.tasks) ||
        data.tasks.some((t) => !t || typeof t.title !== 'string' || !validDetail(t.assignee) || !validDetail(t.due))) {
      throw new Error('Сервер вернул некорректный ответ. Попробуйте ещё раз.');
    }
    current = data;
    $('summary').textContent = data.summary;
    const list = $('tasks');
    list.replaceChildren();
    for (const task of data.tasks) {
      const li = document.createElement('li');
      const title = document.createElement('p');
      title.className = 'task-title';
      title.textContent = task.title;
      li.append(title);
      if (task.assignee || task.due) {
        const meta = document.createElement('div');
        meta.className = 'task-meta';
        addMeta(meta, 'Ответственный', task.assignee);
        addMeta(meta, 'Срок', task.due);
        li.append(meta);
      }
      list.append(li);
    }
    $('task-count').textContent = String(data.tasks.length);
    $('no-tasks').hidden = data.tasks.length > 0;
    $('copy').textContent = 'Скопировать';
    updateInput();
    show('result');
    $('announcement').textContent = 'Итоги встречи готовы.';
  }

  async function processMeeting() {
    if (busy) return;
    const text = input.value.trim();
    if (!text) {
      setInputError('Введите текст встречи.');
      input.focus();
      return;
    }
    if (input.value.length > MAX_CHARS) {
      setInputError(`Слишком длинный текст. Максимум ${MAX_CHARS.toLocaleString('ru-RU')} символов, сократите его или разделите на части.`);
      input.focus();
      return;
    }
    setInputError('');
    current = null;
    setBusy(true);
    show('loading');
    $('announcement').textContent = 'Идёт обработка встречи.';
    if (window.matchMedia('(max-width: 850px)').matches) {
      $('result-panel').scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 65000);
    try {
      let response;
      try {
        response = await fetch('/api/summarize', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: controller.signal,
        });
      } catch (error) {
        if (error.name === 'AbortError') throw new Error('Сервер не ответил вовремя. Попробуйте ещё раз.');
        throw new Error('Нет связи с сервером. Проверьте подключение к интернету и повторите запрос.');
      }
      let data;
      try {
        data = await response.json();
      } catch (error) {
        if (error.name === 'AbortError') throw new Error('Сервер не ответил вовремя. Попробуйте ещё раз.');
        throw new Error('Сервер вернул некорректный ответ. Попробуйте ещё раз.');
      }
      if (!response.ok) throw new Error(data?.error || 'Не удалось обработать текст. Попробуйте ещё раз.');
      processedText = text;
      render(data);
    } catch (error) {
      $('failure-message').textContent = error.message;
      show('failure');
    } finally {
      clearTimeout(timer);
      setBusy(false);
    }
  }

  function asText() {
    const lines = ['Краткое резюме', current.summary, '', 'Задачи'];
    if (!current.tasks.length) lines.push('На встрече не обсуждали задачи.');
    current.tasks.forEach((task, i) => {
      const details = [];
      if (task.assignee) details.push(`ответственный: ${task.assignee.value}`);
      if (task.due) details.push(`срок: ${task.due.value}`);
      lines.push(`${i + 1}. ${task.title}${details.length ? ` (${details.join('; ')})` : ''}`);
    });
    return lines.join('\n');
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    return processMeeting();
  });
  input.addEventListener('input', () => {
    setInputError('');
    updateInput();
  });
  input.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      processMeeting();
    }
  });
  $('retry').addEventListener('click', processMeeting);
  document.querySelectorAll('[data-example]').forEach((button) => {
    button.addEventListener('click', () => {
      input.value = examples[Number(button.dataset.example)];
      setInputError('');
      updateInput();
      input.focus();
    });
  });
  $('clear').addEventListener('click', () => {
    input.value = '';
    current = null;
    processedText = '';
    setInputError('');
    updateInput();
    show('empty');
    input.focus();
  });
  $('copy').addEventListener('click', async () => {
    if (!current) return;
    try {
      await navigator.clipboard.writeText(asText());
      $('copy').textContent = 'Скопировано';
      $('announcement').textContent = 'Итоги скопированы.';
    } catch {
      $('copy').textContent = 'Не удалось скопировать';
    }
  });
  updateInput();
})();
