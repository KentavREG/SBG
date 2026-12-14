'use strict';

const $ = (selector) => document.querySelector(selector);
const notice = $('.notice');
const login = $('#login');

function announce(message, error = false) {
  notice.textContent = message;
  notice.hidden = !message;
  notice.classList.toggle('error', error);
}

async function request(endpoint, data) {
  const options = data === undefined ? {} : {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-SBG-Request': '1'},
    body: JSON.stringify(data)
  };
  const response = await fetch('/api/' + endpoint, options);
  if (response.redirected) {
    location.assign('/');
    return null;
  }
  if (response.status === 401 && !login) {
    location.assign('/');
    throw new Error('Сеанс завершён.');
  }
  const payload = response.status === 204 ? null : await response.json();
  if (!response.ok) throw new Error(payload?.message || 'Ошибка запроса');
  return payload;
}

async function action(button, handler) {
  button.disabled = true;
  try {
    await handler();
  } catch (error) {
    announce(error.message, true);
  } finally {
    button.disabled = false;
  }
}

if (login) {
  login.addEventListener('submit', (event) => {
    event.preventDefault();
    action(event.submitter, () => request('login', Object.fromEntries(new FormData(login))));
  });
} else {
  dashboard();
}

function element(tag, value) {
  const node = document.createElement(tag);
  node.textContent = value;
  return node;
}

function bytes(value) {
  if (!Number.isFinite(value)) return '—';
  const unit = Math.min(4, Math.floor(Math.log(Math.max(1, value)) / Math.log(1024)));
  return (value / 1024 ** unit).toLocaleString('ru', {maximumFractionDigits: unit ? 1 : 0})
    + ' ' + ['Б', 'КиБ', 'МиБ', 'ГиБ', 'ТиБ'][unit];
}

function dashboard() {
  const sections = [...document.querySelectorAll('section')];
  let tab = 'overview';
  let proxies = {};
  let connections = [];
  let subscriptions = [];
  let connectionsReady = false;
  let previous;
  let busy = false;
  const samples = [];
  const delays = new Map();

  function go() {
    tab = sections.find((part) => '#' + part.id === location.hash)?.id || 'overview';
    for (const section of sections) section.hidden = section.id !== tab;
    for (const link of document.querySelectorAll('nav a')) {
      if (link.hash === '#' + tab) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    announce('');
    if (['rules', 'subscription', 'servers'].includes(tab)) loadSettings().catch((e) => announce(e.message, true));
    if (tab === 'logs') loadLogs().catch((e) => announce(e.message, true));
    refresh();
  }

  async function loadSettings(fill = true) {
    const data = await request('settings');
    subscriptions = data.subscriptions || [];
    $('#subscription-state').textContent = 'Подписок: ' + subscriptions.length;
    renderGroups();
    renderServers();
    if (fill && tab === 'rules') {
      $('[name=proxy]').value = data.proxy;
      $('[name=direct]').value = data.direct;
    }
    const rules = data.rules.map(({outbound, action: ruleAction, ...match}) => {
      const pairs = Object.entries(match)
        .map(([key, value]) => key + ' = ' + (Array.isArray(value) ? value.join(', ') : value));
      return element('li', [pairs.join(' · '), outbound || ruleAction].filter(Boolean).join(' → '));
    });
    $('#rule-list').replaceChildren(...(rules.length ? rules : [element('li', 'Конфигурация ещё не собрана.')]));
  }

  async function loadLogs() {
    const logs = await request('logs');
    $('#service-log').textContent = logs.service || 'Записей пока нет.';
    $('#update-log').textContent = logs.update || 'Записей пока нет.';
  }

  function chart() {
    const canvas = $('#traffic');
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = width * ratio;
    canvas.height = height * ratio;
    const ctx = canvas.getContext('2d');
    ctx.scale(ratio, ratio);
    const max = Math.max(1, ...samples.flat());
    $('#scale').textContent = samples.length ? 'Шкала до ' + bytes(max) + '/с' : 'Ожидание данных';
    for (let i = 0; i <= 4; i++) {
      const y = 8 + (height - 16) * i / 4;
      ctx.fillStyle = '#dce7e2';
      ctx.fillRect(0, y, width, 1);
    }
    ['#14856f', '#7658b4'].forEach((color, column) => {
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      samples.forEach((value, i) => {
        const x = width * (30 - samples.length + i) / 29;
        const y = height - 8 - value[column] / max * (height - 16);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      });
      ctx.stroke();
    });
  }

  function traffic(data) {
    const now = performance.now() / 1000;
    $('#count').textContent = connections.length;
    for (const [label, total] of [['down', 'downloadTotal'], ['up', 'uploadTotal']]) {
      $('#' + label + '-total').textContent = 'Всего ' + bytes(data[total]);
    }
    if (previous && now - previous.now < 10
        && data.downloadTotal >= previous.down && data.uploadTotal >= previous.up) {
      const elapsed = now - previous.now;
      const down = (data.downloadTotal - previous.down) / elapsed;
      const up = (data.uploadTotal - previous.up) / elapsed;
      samples.push([down, up]);
      if (samples.length > 30) samples.shift();
      $('#down').textContent = bytes(down) + '/с';
      $('#up').textContent = bytes(up) + '/с';
    }
    previous = {now, down: data.downloadTotal, up: data.uploadTotal};
    chart();
  }

  function renderGroups() {
    const list = $('#server-list');
    list.replaceChildren();
    const auto = element('div', '');
    auto.className = 'server-group';
    auto.id = 'server-auto';
    list.append(auto);
    for (const source of subscriptions) {
      const group = element('div', '');
      group.className = 'server-group';
      group.dataset.source = source.id;
      const title = element('div', '');
      title.className = 'row';
      const remove = element('button', 'Удалить подписку');
      remove.className = 'secondary';
      remove.addEventListener('click', () => action(remove, async () => {
        if (!confirm('Удалить подписку «' + source.name + '» и её узлы?')) return;
        const result = await request('subscription-delete', {id: source.id});
        await loadSettings(false);
        announce(result.message);
        refresh();
      }));
      title.append(element('h3', source.name), remove);
      group.append(title);
      if (source.error) group.append(element('p', source.error));
      if (!source.entries?.length) group.append(element('p', 'Рабочих узлов пока нет.'));
      list.append(group);
    }
    const fallback = element('div', '');
    fallback.className = 'server-group';
    fallback.id = 'server-unassigned';
    list.append(fallback);
  }

  function renderServers() {
    if (!$('#server-auto')) renderGroups();
    const list = $('#server-list');
    const group = proxies.proxy;
    const options = (group?.all || []).filter((name) =>
      !subscriptions.some((source) => /приложение не поддерживается/i.test(source.error || '')) ||
      !/приложение не поддерживается|unsupported application|application not supported|поддержка:|бот:/i.test(name));
    const rows = new Map([...list.querySelectorAll('.server')].map((row) => [row.dataset.name, row]));
    const owners = new Map(subscriptions.flatMap((source) =>
      (source.entries || []).map((entry) => [entry.tag, {source: source.id, label: entry.label}])));
    for (const [name, row] of rows) {
      if (!options.includes(name)) row.remove();
    }
    for (const name of options) {
      let row = rows.get(name);
      if (!row) {
        row = element('div', '');
        row.className = 'server';
        row.dataset.name = name;
        const test = element('button', 'Тест');
        test.className = 'secondary';
        test.addEventListener('click', () => action(test, () => delay(name)));
        const select = element('button', '');
        select.className = 'secondary';
        select.addEventListener('click', () => action(select, async () => {
          await request('select', {name});
          proxies = (await request('proxies')).proxies || {};
          renderServers();
          announce('Сервер выбран.');
        }));
        const owner = owners.get(name);
        row.append(element('strong', name === 'auto' ? 'Автовыбор' : owner?.label || name),
                   element('small', ''), test, select);
        const box = owner ? list.querySelector('[data-source="' + owner.source + '"]') : null;
        (box || $(name === 'auto' ? '#server-auto' : '#server-unassigned')).append(row);
      }
      const history = proxies[name]?.history || [];
      const delayValue = delays.get(name) ?? history.at(-1)?.delay;
      row.querySelector('small').textContent = typeof delayValue === 'number' && delayValue > 0
        ? delayValue + ' мс' : typeof delayValue === 'string' ? delayValue : '—';
      row.classList.toggle('chosen', group.now === name);
      row.lastChild.textContent = group.now === name ? 'Выбран' : 'Выбрать';
    }
  }

  async function delay(name) {
    try {
      const data = await request('delay', {name});
      delays.set(name, data?.delay || 'Нет ответа');
    } catch {
      delays.set(name, 'Нет ответа');
    }
    renderServers();
  }

  function renderConnections() {
    const filter = $('#filter').value.toLowerCase().trim();
    const tbody = $('#connection-list');
    const rows = [];
    for (const item of connections) {
      const meta = item.metadata || {};
      const route = [item.rule, ...(Array.isArray(item.chains) ? item.chains : [])].filter(Boolean).join(' → ');
      const dest = meta.host || meta.destinationIP || '';
      const source = meta.sourceIP || '';
      if (filter && ![dest, source, route, meta.destinationIP].join(' ').toLowerCase().includes(filter)) continue;
      const row = element('tr', '');
      for (const value of [dest, source, route, bytes(item.download), bytes(item.upload)]) {
        row.append(element('td', value || '—'));
      }
      const operation = element('td', '');
      const close = element('button', 'Закрыть');
      close.className = 'secondary';
      close.addEventListener('click', () => action(close, async () => {
        await request('disconnect', {name: item.id});
        connections = connections.filter((other) => other.id !== item.id);
        renderConnections();
      }));
      operation.append(close);
      row.append(operation);
      rows.push(row);
      if (rows.length === 300) break;
    }
    if (!rows.length) {
      const row = element('tr', '');
      const empty = element('td', connectionsReady ? 'Подключений по этому запросу нет.' : 'Данные соединений недоступны.');
      empty.colSpan = 6;
      row.append(empty);
      rows.push(row);
    }
    tbody.replaceChildren(...rows);
  }

  async function refresh() {
    if (busy) return;
    busy = true;
    try {
      const [nodes, active] = await Promise.allSettled([request('proxies'), request('connections')]);
      const online = nodes.status === 'fulfilled';
      $('#status').textContent = online ? 'sing-box доступен' : 'Clash API недоступен';
      $('#status').classList.toggle('online', online);
      proxies = online ? nodes.value.proxies || {} : {};
      const current = proxies.proxy?.now;
      $('#selected').textContent = current === 'auto' ? 'Автовыбор' : current || '—';
      $('#active-node').textContent = current === 'auto' ? proxies.auto?.now || '' : '';
      connectionsReady = active.status === 'fulfilled';
      connections = connectionsReady ? active.value.connections || [] : [];
      if (connectionsReady) traffic(active.value);
      else {
        previous = undefined;
        for (const id of ['count', 'down', 'up']) $('#' + id).textContent = '—';
      }
      if (tab === 'connections') renderConnections();
      if (tab === 'servers') renderServers();
    } finally {
      busy = false;
    }
  }

  for (const form of document.querySelectorAll('form[data-endpoint]')) {
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      action(event.submitter, async () => {
        const result = await request(form.dataset.endpoint, Object.fromEntries(new FormData(form)));
        if (form.dataset.endpoint === 'subscription') form.reset();
        announce(result.message);
        await loadSettings(false);
        refresh();
      });
    });
  }
  for (const button of document.querySelectorAll('[data-action]')) {
    button.addEventListener('click', () => action(button, async () => {
      const op = button.dataset.action;
      if (op === 'logs') return loadLogs();
      if (op === 'disconnect-all') {
        if (!connectionsReady || !connections.length || !confirm('Закрыть все активные соединения sing-box?')) return;
        await request(op, {});
        connections = [];
        renderConnections();
        announce('Соединения закрыты.');
        refresh();
        return;
      }
      if (op === 'test-all') {
        const names = (proxies.proxy?.all || []).filter((name) => name !== 'auto');
        for (let i = 0; i < names.length; i += 4) {
          await Promise.all(names.slice(i, i + 4).map(delay));
        }
        if (names.length) announce('Проверка задержки завершена.');
        return;
      }
      const result = await request(op, {});
      if (result) announce(result.message);
      if (op === 'update') await loadSettings(false);
      refresh();
    }));
  }
  $('#filter').addEventListener('input', renderConnections);
  window.addEventListener('hashchange', go);
  window.addEventListener('resize', chart);
  setInterval(() => { if (!document.hidden) refresh(); }, 2000);
  go();
}
