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

function serverLabel(value) {
  const clean = value.replace(/^(?:legacy|[0-9a-f]{12}) · /, '').trim();
  const flag = clean.match(/[\u{1F1E6}-\u{1F1FF}]{2}/u);
  const text = flag ? clean.replace(flag[0], '').trim() : clean;
  const match = text.match(/^(?:\[([A-Za-z]{2})\]|\(([A-Za-z]{2})\)|([A-Z]{2}))(?=[\s_|·—-])/)
    || text.match(/(?:[\s_|·—-]+)(?:\[([A-Za-z]{2})\]|\(([A-Za-z]{2})\)|([A-Z]{2}))$/);
  let name = text;
  let code = '';
  if (match) {
    const candidate = (match[1] || match[2] || match[3]).toUpperCase();
    const region = candidate === 'UK' ? 'GB' : candidate;
    const countries = new Intl.DisplayNames(['ru'], {type: 'region', fallback: 'none'});
    if (countries.of(region)) {
      code = region;
      name = text.replace(match[0], '').replace(/^[\s_|·—-]+/, '').trim();
    }
  }
  if (flag) {
    code = [...flag[0]].map((letter) => String.fromCharCode(letter.codePointAt(0) - 127397)).join('');
  }
  return {name: name || code, code: code.toLowerCase()};
}

function appendServerLabel(parent, label) {
  if (label.code) {
    const icon = document.createElement('img');
    icon.className = 'server-flag';
    icon.src = '/flags/' + label.code + '.png';
    icon.alt = '';
    icon.width = 20;
    icon.height = 15;
    icon.addEventListener('error', () => icon.remove(), {once: true});
    parent.append(icon);
  }
  parent.append(document.createTextNode(label.name || '—'));
}

function savedValues(key) {
  try {
    const values = JSON.parse(localStorage.getItem(key) || '[]');
    return new Set(Array.isArray(values) ? values : []);
  } catch {
    return new Set();
  }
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
  const collapsed = savedValues('sbg-collapsed-subscriptions');
  const hiddenServers = savedValues('sbg-hidden-servers');
  let showHidden = false;

  function setPreference(values, key, value, enabled) {
    if (enabled) values.add(value);
    else values.delete(value);
    try {
      localStorage.setItem(key, JSON.stringify([...values]));
    } catch {
      // The preference remains available for this page.
    }
  }

  function displayServer(tag) {
    const entry = subscriptions.flatMap((source) => source.entries || []).find((item) => item.tag === tag);
    return serverLabel(entry?.label || tag || '');
  }

  function activeServer() {
    const current = proxies.proxy?.now;
    const active = current === 'auto' ? proxies.auto?.now : current;
    const label = displayServer(active);
    for (const id of ['selected', 'servers-active']) {
      const field = $('#' + id);
      const key = label.code + ':' + label.name;
      if (field.dataset.label !== key) {
        field.replaceChildren();
        appendServerLabel(field, label);
        field.dataset.label = key;
      }
    }
    $('#active-node').textContent = current === 'auto' ? 'Автовыбор' : '';
  }

  function renderTraffic(totals) {
    for (const key of ['total', 'proxy', 'direct']) {
      $('#' + key + '-traffic').textContent = bytes(totals?.[key]);
    }
  }

  function go() {
    tab = sections.find((part) => '#' + part.id === location.hash)?.id || 'overview';
    for (const section of sections) section.hidden = section.id !== tab;
    for (const link of document.querySelectorAll('nav a')) {
      if (link.hash === '#' + tab) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    announce('');
    if (tab !== 'logs') loadSettings().catch((e) => announce(e.message, true));
    if (tab === 'logs') loadLogs().catch((e) => announce(e.message, true));
    refresh();
  }

  async function loadSettings(fill = true) {
    const data = await request('settings');
    subscriptions = data.subscriptions || [];
    $('#subscription-state').textContent = 'Подписок: ' + subscriptions.length;
    renderGroups();
    renderServers();
    activeServer();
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
        const x = width * (60 - samples.length + i) / 59;
        const y = height - 8 - value[column] / max * (height - 16);
        if (i) ctx.lineTo(x, y);
        else ctx.moveTo(x, y);
      });
      ctx.stroke();
    });
  }

  function traffic(data) {
    const now = data.sbgSample ?? performance.now() / 1000;
    $('#count').textContent = connections.length;
    renderTraffic(data.sbgTraffic);
    if (previous?.now === now) {
      chart();
      return;
    }
    if (previous && now - previous.now < 10
        && data.downloadTotal >= previous.down && data.uploadTotal >= previous.up) {
      const elapsed = now - previous.now;
      const down = (data.downloadTotal - previous.down) / elapsed;
      const up = (data.uploadTotal - previous.up) / elapsed;
      samples.push([down, up]);
      if (samples.length > 60) samples.shift();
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
      const body = element('div', '');
      body.className = 'server-group-body';
      body.hidden = collapsed.has(source.id);
      body.id = 'server-group-' + source.id;
      const toggle = element('button', source.name);
      toggle.className = 'secondary group-toggle';
      toggle.setAttribute('aria-controls', body.id);
      const syncToggle = () => {
        toggle.setAttribute('aria-expanded', String(!body.hidden));
      };
      syncToggle();
      toggle.addEventListener('click', () => {
        body.hidden = !body.hidden;
        setPreference(collapsed, 'sbg-collapsed-subscriptions', source.id, body.hidden);
        syncToggle();
      });
      const remove = element('button', 'Удалить подписку');
      remove.className = 'secondary';
      remove.addEventListener('click', () => action(remove, async () => {
        if (!confirm('Удалить подписку «' + source.name + '» и её узлы?')) return;
        const result = await request('subscription-delete', {id: source.id});
        await loadSettings(false);
        announce(result.message);
        refresh();
      }));
      title.append(toggle, remove);
      group.append(title, body);
      if (source.error) body.append(element('p', source.error));
      if (!source.entries?.length) body.append(element('p', 'Рабочих узлов пока нет.'));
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
          activeServer();
          announce('Сервер выбран.');
        }));
        const owner = owners.get(name);
        select.classList.add('select-server');
        const label = element('strong', '');
        appendServerLabel(label, name === 'auto' ? {name: 'Автовыбор'} : serverLabel(owner?.label || name));
        row.append(label, element('small', ''), test, select);
        if (name !== 'auto') {
          const hide = element('button', '');
          hide.className = 'secondary hide-server';
          hide.addEventListener('click', () => {
            setPreference(hiddenServers, 'sbg-hidden-servers', name, !hiddenServers.has(name));
            renderServers();
          });
          row.append(hide);
        }
        const box = owner ? document.getElementById('server-group-' + owner.source) : null;
        (box || $(name === 'auto' ? '#server-auto' : '#server-unassigned')).append(row);
      }
      const history = proxies[name]?.history || [];
      const delayValue = delays.get(name) ?? history.at(-1)?.delay;
      row.querySelector('small').textContent = typeof delayValue === 'number' && delayValue > 0
        ? delayValue + ' мс' : typeof delayValue === 'string' ? delayValue : '—';
      row.classList.toggle('chosen', group.now === name);
      row.querySelector('.select-server').textContent = group.now === name ? 'Выбран' : 'Выбрать';
      const hide = row.querySelector('.hide-server');
      const hidden = hiddenServers.has(name);
      row.hidden = hidden && !showHidden;
      if (hide) hide.textContent = hidden ? 'Показать' : 'Скрыть';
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
    const filters = Object.fromEntries([...document.querySelectorAll('[data-filter]')]
      .map((input) => [input.dataset.filter, input.value.toLowerCase().trim()]));
    const tbody = $('#connection-list');
    const rows = [];
    let matched = 0;
    for (const item of connections) {
      const meta = item.metadata || {};
      const route = item.sbgRoute || '';
      const dest = meta.host || meta.destinationIP || '';
      const source = meta.sourceIP || '';
      const server = displayServer(item.sbgServer);
      if (filters.destination && ![dest, meta.destinationIP].join(' ').toLowerCase().includes(filters.destination)) continue;
      if (!source.toLowerCase().includes(filters.source)) continue;
      if (filters.route && route.toLowerCase() !== filters.route) continue;
      if (![server.name, server.code].join(' ').toLowerCase().includes(filters.server)) continue;
      if (filters.download && (item.download || 0) < Number(filters.download) * 1024) continue;
      if (filters.upload && (item.upload || 0) < Number(filters.upload) * 1024) continue;
      matched++;
      if (rows.length >= 300) continue;
      const proxyWithServer = route === 'Proxy' && server.name;
      const row = element('tr', '');
      const routeCell = element('td', proxyWithServer ? 'Proxy · ' : route || '—');
      if (proxyWithServer) appendServerLabel(routeCell, server);
      row.append(element('td', dest || '—'), element('td', source || '—'), routeCell,
                 element('td', bytes(item.download)), element('td', bytes(item.upload)));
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

    }
    $('#connection-count').textContent = connectionsReady ? `Показано ${rows.length} из ${matched} · всего ${connections.length}` : '';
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
      $('#status').textContent = online ? 'Активно' : 'Clash API недоступен';
      $('#status').classList.toggle('online', online);
      proxies = online ? nodes.value.proxies || {} : {};
      activeServer();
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
      if (op === 'show-hidden') {
        showHidden = !showHidden;
        button.textContent = showHidden ? 'Убрать скрытые' : 'Показать скрытые';
        button.setAttribute('aria-pressed', String(showHidden));
        renderServers();
        return;
      }
      if (op === 'traffic-reset') {
        renderTraffic(await request(op, {}));
        announce('Статистика сброшена.');
        return;
      }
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
        const names = (proxies.proxy?.all || []).filter((name) => name !== 'auto' && (showHidden || !hiddenServers.has(name)));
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
  $('.connection-filters').addEventListener('input', renderConnections);
  window.addEventListener('hashchange', go);
  window.addEventListener('resize', chart);
  setInterval(() => { if (!document.hidden) refresh(); }, 1000);
  go();
}
