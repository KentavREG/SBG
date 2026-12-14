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
  if (!response.ok) {
    const error = new Error(payload?.message || 'Ошибка запроса');
    error.status = response.status;
    throw error;
  }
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
    action(event.submitter, async () => {
      try {
        await request('login', Object.fromEntries(new FormData(login)));
      } catch (error) {
        if (error.status === 428) {
          $('#login-otp').hidden = false;
          $('#login-otp input').focus();
        }
        throw error;
      }
    });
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

function openedAt(item) {
  const started = Date.parse(item.start);
  return Number.isFinite(started) ? started : (item.sbgFirstSeen || 0) * 1000;
}

function sortConnections(items, order) {
  return [...items].sort((a, b) => {
    const byTime = openedAt(b) - openedAt(a);
    const byActivity = (b.sbgActivity || 0) - (a.sbgActivity || 0);
    const stable = String(a.id).localeCompare(String(b.id));
    if (order === 'active') return byActivity || byTime || stable;
    if (order === 'oldest') return -byTime || stable;
    return byTime || stable;
  });
}

function dashboard() {
  const admin = document.body.dataset.role === 'admin';
  if (!admin) $('[data-action=traffic-reset]').hidden = true;
  const sections = [...document.querySelectorAll('section')]
    .filter((section) => admin || ['overview', 'metrics', 'security'].includes(section.id));
  const links = [...document.querySelectorAll('nav a')];
  for (const link of links) link.hidden = !sections.some((section) => '#' + section.id === link.hash);
  let tab = 'overview';
  let proxies = {};
  let connections = [];
  let subscriptions = [];
  let connectionsReady = false;
  let previous;
  let busy = false;
  let metricsRequest = 0;
  let lastMetricsRequest = 0;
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

  function activeServer(overview) {
    const current = proxies.proxy?.now;
    const active = current === 'auto' ? proxies.auto?.now : current;
    const label = displayServer(overview ? overview.active : active);
    for (const id of ['selected', 'servers-active']) {
      const field = $('#' + id);
      const key = label.code + ':' + label.name;
      if (field.dataset.label !== key) {
        field.replaceChildren();
        appendServerLabel(field, label);
        field.dataset.label = key;
      }
    }
    $('#active-node').textContent = (overview ? overview.automatic : current === 'auto') ? 'Автовыбор' : '';
  }

  function renderTraffic(totals) {
    for (const key of ['total', 'proxy', 'direct']) {
      $('#' + key + '-traffic').textContent = bytes(totals?.[key]);
    }
  }

  function go() {
    tab = sections.find((part) => '#' + part.id === location.hash)?.id || 'overview';
    for (const section of document.querySelectorAll('section')) section.hidden = section.id !== tab;
    for (const link of document.querySelectorAll('nav a')) {
      if (link.hash === '#' + tab) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    announce('');
    if (admin && !['logs', 'security'].includes(tab)) loadSettings().catch((e) => announce(e.message, true));
    if (tab === 'logs') loadLogs().catch((e) => announce(e.message, true));
    if (tab === 'metrics') loadMetrics();
    if (tab === 'security') loadSecurity().catch((e) => announce(e.message, true));
    if (admin || tab === 'overview') refresh();
  }

  async function loadSettings(fill = true) {
    const data = await request('settings');
    subscriptions = data.subscriptions || [];
    renderSubscriptions();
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

  const reportLabels = {
    source: 'Источник', destination: 'Назначение', server: 'Сервер', route: 'Маршрут',
    protocol: 'Протокол', minute: 'Минута', hour: 'Час', day: 'День (UTC)',
    connections: 'Подключения', download: 'Приём', upload: 'Передача', total: 'Всего байт',
    proxy: 'Передано Proxy', direct: 'Передано Direct'
  };
  const timeFormatter = new Intl.DateTimeFormat('ru', {
    hour: '2-digit', minute: '2-digit', second: '2-digit'
  });
  const reportForm = $('#report-form');
  let currentReport;
  let account;
  let reportArgs;

  function reportControls() {
    const custom = $('#metrics-period').value === 'custom';
    for (const label of document.querySelectorAll('[data-custom-period]')) label.hidden = !custom;
    const measures = new FormData(reportForm).getAll('measure');
    const select = $('#metrics-sort');
    const old = select.value;
    select.replaceChildren(...measures.map((key) => {
      const option = element('option', reportLabels[key]);
      option.value = key;
      return option;
    }));
    select.value = measures.includes(old) ? old : measures.includes('total') ? 'total' : measures[0] || '';
  }

  function gatherReport() {
    const data = new FormData(reportForm);
    return {
      period: $('#metrics-period').value,
      start: $('#metrics-start').value,
      end: $('#metrics-end').value,
      source: data.get('source'),
      groups: [data.get('time'), ...data.getAll('group')].filter(Boolean),
      measures: data.getAll('measure'),
      sort: data.get('sort')
    };
  }

  function reportValue(key, value, csv = false) {
    if (key === 'server' && !['Direct', 'Другие', 'Не определено'].includes(value)) return displayServer(value).name;
    if (key === 'day') return new Date(value * 1000).toISOString().slice(0, 10);
    if (key === 'minute' || key === 'hour') return new Date(value * 1000).toLocaleString('ru');
    if (!csv && ['download', 'upload', 'total', 'proxy', 'direct'].includes(key)) return bytes(value);
    return value;
  }

  function updateSources(sources, requested) {
    const select = $('#metrics-source');
    const selected = select.value || requested || '';
    const options = ['', ...sources];
    if (selected && !options.includes(selected)) options.push(selected);
    if (options.join('\n') !== [...select.options].map((option) => option.value).join('\n')) {
      select.replaceChildren(...options.map((source) => {
        const option = element('option', source || 'Все источники');
        option.value = source;
        return option;
      }));
      select.value = selected;
    }
  }

  function reportHeader(keys) {
    const head = element('thead', '');
    const headings = element('tr', '');
    for (const key of keys) {
      const col = element('th', reportLabels[key] || key);
      col.scope = 'col';
      headings.append(col);
    }
    head.append(headings);
    return head;
  }

  function reportRow(keys, values) {
    const row = element('tr', '');
    values.forEach((value, i) => {
      const td = element('td', '');
      if (keys[i] === 'server' && !['Direct', 'Другие', 'Не определено'].includes(value)) {
        appendServerLabel(td, displayServer(value));
      } else {
        td.textContent = reportValue(keys[i], value);
      }
      row.append(td);
    });
    return row;
  }

  function reportDetails(row, values, query, index) {
    const holder = element('tr', '');
    holder.id = 'report-details-' + index;
    holder.hidden = true;
    const cell = element('td', '');
    cell.colSpan = row.cells.length + 1;
    const control = element('button', 'Раскрыть');
    control.type = 'button';
    control.className = 'secondary';
    control.setAttribute('aria-expanded', 'false');
    control.setAttribute('aria-controls', holder.id);
    row.insertCell(0).append(control);
    const wrap = element('div', '');
    wrap.className = 'table-wrap report-detail-table';
    const table = element('table', '');
    const message = element('p', '');
    message.setAttribute('role', 'status');
    const more = element('button', 'Следующие 100 записей');
    more.type = 'button';
    more.className = 'secondary';
    more.hidden = true;
    wrap.append(table);
    cell.append(message, wrap, more);
    holder.append(cell);
    const params = new URLSearchParams(query);
    params.set('values', JSON.stringify(values));
    let cursor = null;
    let loaded = false;
    let busy = false;

    async function readDetails() {
      if (busy) return;
      busy = true;
      more.disabled = true;
      message.textContent = 'Загрузка…';
      try {
        if (cursor) params.set('after', JSON.stringify(cursor));
        const data = await request('report-details?' + params);
        const keys = [...data.dimensions, ...data.measures];
        if (!loaded) {
          table.append(reportHeader(keys), element('tbody', ''));
        }
        table.tBodies[0].append(...data.rows.map((item) => reportRow(keys, item)));
        loaded = true;
        cursor = data.next;
        more.hidden = !cursor;
        message.textContent = table.tBodies[0].rows.length ? 'Поминутные записи группы' : 'Записей нет.';
      } catch (error) {
        message.textContent = error.message;
      } finally {
        busy = false;
        more.disabled = false;
      }
    }

    more.addEventListener('click', readDetails);
    control.addEventListener('click', () => {
      holder.hidden = !holder.hidden;
      control.setAttribute('aria-expanded', String(!holder.hidden));
      control.textContent = holder.hidden ? 'Раскрыть' : 'Свернуть';
      if (!holder.hidden && !loaded) readDetails();
    });
    return holder;
  }

  async function loadMetrics(args = reportArgs || gatherReport()) {
    const serial = ++metricsRequest;
    lastMetricsRequest = Date.now();
    const now = Math.floor(Date.now() / 1000);
    const start = args.period === 'custom' ? Date.parse(args.start) / 1000 : now - Number(args.period) * 60;
    const end = args.period === 'custom' ? Date.parse(args.end) / 1000 : now;
    const state = $('#metrics-state');
    if (!args.measures.length || !Number.isFinite(start) || !Number.isFinite(end) || start >= end) {
      state.textContent = 'Укажите начало и конец периода и выберите хотя бы один показатель.';
      return;
    }
    const query = new URLSearchParams({start, end, sort: args.sort});
    if (args.source) query.set('source', args.source);
    for (const group of args.groups.length ? args.groups : ['all']) query.append('group', group);
    for (const measure of args.measures) query.append('measure', measure);
    try {
      const data = await request('report?' + query);
      if (serial !== metricsRequest || tab !== 'metrics') return;
      currentReport = data;
      reportArgs = args;
      $('#metrics-active').textContent = data.active ?? '—';
      $('#metrics-connections').textContent = data.summary.connections;
      $('#metrics-download').textContent = bytes(data.summary.download);
      $('#metrics-upload').textContent = bytes(data.summary.upload);
      $('#metrics-proxy').textContent = bytes(data.summary.proxy);
      $('#metrics-direct').textContent = bytes(data.summary.direct);
      updateSources(data.sources, args.source);
      state.textContent = data.limited ? 'Показано 500 строк. Уточните период или группировку.' : '';
      $('#report-export').disabled = !data.rows.length;
      const keys = [...data.dimensions, ...data.measures];
      const head = reportHeader(['Детали', ...keys]);
      const body = element('tbody', '');
      for (const [index, values] of data.rows.entries()) {
        const row = reportRow(keys, values);
        const details = reportDetails(row, values.slice(0, data.dimensions.length), query, index);
        body.append(row, details);
      }
      if (!data.rows.length) {
        const row = element('tr', '');
        const message = element('td', 'За этот период данных нет.');
        message.colSpan = keys.length + 1;
        row.append(message);
        body.append(row);
      }
      $('#metric-report').replaceChildren(head, body);
    } catch (error) {
      if (serial === metricsRequest && tab === 'metrics') state.textContent = error.message;
    }
  }

  function exportReport() {
    if (!currentReport) return;
    const keys = [...currentReport.dimensions, ...currentReport.measures];
    function cell(value) {
      const asText = String(value);
      const safe = typeof value === 'string' && /^[\s]*[=+@-]/.test(asText) ? "'" + asText : asText;
      return '"' + safe.replaceAll('"', '""') + '"';
    }
    const csv = [keys.map((key) => cell(reportLabels[key])), ...currentReport.rows.map((row) =>
      row.map((value, i) => cell(reportValue(keys[i], value, true))))].map((row) => row.join(';')).join('\r\n');
    const url = URL.createObjectURL(new Blob(['\ufeff', csv], {type: 'text/csv;charset=utf-8'}));
    const link = element('a', '');
    link.href = url;
    link.download = 'sbg-report.csv';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function loadSecurity() {
    account = await request('account');
    $('#account-identity').textContent = account.username + ' · ' + (admin ? 'Администратор' : 'Пользователь');
    $('#totp-status').textContent = account.totp ? 'Включена' : 'Выключена';
    $('#totp-action').textContent = account.totp ? 'Отключить 2FA' : 'Начать настройку';
    for (const field of document.querySelectorAll('[data-code-required]')) {
      field.hidden = !account.totp;
      field.querySelector('input').required = account.totp;
    }
    if (!admin) return;
    const {users} = await request('users');
    $('#users-card').hidden = false;
    $('#users-list').replaceChildren(...users.map((user) => {
      const row = element('tr', '');
      const setup = element('td', '');
      if (user.username !== 'admin' && user.username !== account.username) {
        const remove = element('button', 'Удалить');
        remove.className = 'secondary';
        remove.addEventListener('click', () => action(remove, async () => {
          if (!confirm('Удалить пользователя ' + user.username + '?')) return;
          announce((await request('user-delete', {username: user.username})).message);
          await loadSecurity();
        }));
        setup.append(remove);
      }
      row.append(element('td', user.username), element('td', user.role === 'admin' ? 'Администратор' : 'Пользователь'),
                 element('td', user.totp ? 'Включена' : 'Выключена'), setup);
      return row;
    }));
  }

  function secureForm(selector, handler) {
    const form = $(selector);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      action(event.submitter, async () => {
        await handler(Object.fromEntries(new FormData(form)));
        form.reset();
      });
    });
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
    $('#count').textContent = data.connectionCount ?? connections.length;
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

  function subscriptionDeleteButton(source) {
    const button = element('button', 'Удалить подписку');
    button.type = 'button';
    button.className = 'secondary';
    button.setAttribute('aria-label', 'Удалить подписку «' + source.name + '»');
    button.addEventListener('click', () => action(button, async () => {
      if (!confirm('Удалить подписку «' + source.name + '» и её узлы?')) return;
      const result = await request('subscription-delete', {id: source.id});
      await loadSettings(false);
      announce(result.message);
      refresh();
    }));
    return button;
  }

  function renderSubscriptions() {
    $('#subscription-empty').hidden = subscriptions.length > 0;
    $('#subscription-list').replaceChildren(...subscriptions.map((source) => {
      const row = element('li', '');
      const details = element('div', '');
      details.append(element('strong', source.name));
      details.append(element('p', 'Узлов: ' + (source.entries?.length || 0)));
      if (source.error) details.append(element('p', source.error));
      row.append(details, subscriptionDeleteButton(source));
      return row;
    }));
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
      title.append(toggle, subscriptionDeleteButton(source));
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
    for (const item of sortConnections(connections, $('#connection-sort').value)) {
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
                 element('td', openedAt(item) ? timeFormatter.format(openedAt(item)) : '—'),
                 element('td', Number.isFinite(item.sbgActivity) ? bytes(item.sbgActivity) + '/с' : '—'),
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
      empty.colSpan = 8;
      row.append(empty);
      rows.push(row);
    }
    tbody.replaceChildren(...rows);
  }

  function clearOverviewTraffic() {
    previous = undefined;
    for (const id of ['count', 'down', 'up']) $('#' + id).textContent = '—';
    renderTraffic();
  }

  async function refresh() {
    if (busy) return;
    busy = true;
    try {
      if (!admin) {
        const summary = await request('overview');
        $('#status').textContent = summary.online ? 'Активно' : 'Clash API недоступен';
        $('#status').classList.toggle('online', summary.online);
        activeServer(summary);
        if (summary.traffic) traffic(summary.traffic);
        else clearOverviewTraffic();
        return;
      }
      const [nodes, active] = await Promise.allSettled([request('proxies'), request('connections')]);
      const online = nodes.status === 'fulfilled';
      $('#status').textContent = online ? 'Активно' : 'Clash API недоступен';
      $('#status').classList.toggle('online', online);
      proxies = online ? nodes.value.proxies || {} : {};
      activeServer();
      connectionsReady = active.status === 'fulfilled';
      connections = connectionsReady ? active.value.connections || [] : [];
      if (connectionsReady) traffic(active.value);
      else clearOverviewTraffic();
      if (tab === 'connections') renderConnections();
      if (tab === 'servers') renderServers();
    } catch (error) {
      $('#status').textContent = 'Данные недоступны';
      $('#status').classList.remove('online');
      clearOverviewTraffic();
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
  $('#connection-sort').addEventListener('change', renderConnections);
  reportForm.addEventListener('change', reportControls);
  $('#metrics-source').addEventListener('change', () => loadMetrics(gatherReport()));
  reportForm.addEventListener('submit', (event) => {
    event.preventDefault();
    loadMetrics(gatherReport());
  });
  reportControls();
  $('#report-export').addEventListener('click', exportReport);
  secureForm('#password-form', async (data) => announce((await request('password', data)).message));
  secureForm('#user-add-form', async (data) => {
    announce((await request('user-add', data)).message);
    await loadSecurity();
  });
  secureForm('#totp-password-form', async (data) => {
    const result = await request(account?.totp ? 'totp-disable' : 'totp-start', data);
    if (result.secret) {
      $('#totp-secret').textContent = result.secret;
      $('#totp-uri').href = result.uri;
      $('#totp-confirm-form').hidden = false;
    } else {
      announce(result.message);
      await loadSecurity();
    }
  });
  secureForm('#totp-confirm-form', async (data) => {
    announce((await request('totp-confirm', data)).message);
    $('#totp-confirm-form').hidden = true;
    $('#totp-secret').textContent = '';
    $('#totp-uri').removeAttribute('href');
    await loadSecurity();
  });
  window.addEventListener('hashchange', go);
  window.addEventListener('resize', chart);
  setInterval(() => {
    if (document.hidden) return;
    if (admin || tab === 'overview') refresh();
    if (tab === 'metrics' && reportArgs?.period !== 'custom'
        && !$('#metric-report [aria-expanded=true]') && Date.now() - lastMetricsRequest >= 5000) loadMetrics();
  }, 1000);
  go();
}
