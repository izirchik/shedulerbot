// public/admin/admin.js — отображение состояния сервисов и административные действия.
// Общается только с API относительного секретного URL; значения сервера выводит через textContent.

// Интервал обновления статуса и событий — 15 секунд для умеренной нагрузки на административную страницу.
const ADMIN_REFRESH_INTERVAL_MS = 15_000;
const adminBasePath = window.location.pathname.replace(/\/+$/, '');
const adminApiBase = `${adminBasePath}/api`;
let currentEvents = [];

/**
 * Настраивает вкладки и кнопки, затем загружает состояние админки.
 * @returns {void} Запускает начальное обновление и последующие refresh.
 */
function initializeAdminPage() {
  document.querySelector('#admin-calendar-frame').src = `${adminBasePath}/calendar`;
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.addEventListener('click', () => showAdminTab(button.dataset.tab));
  }
  document.querySelector('#refresh-admin').addEventListener('click', () => void refreshAdminPage());
  document.querySelector('#reconnect-bot').addEventListener('click', () => void reconnectBot());
  document.querySelector('#event-status-filter').addEventListener('change', renderAdminEvents);
  void refreshAdminPage();
  window.setInterval(() => void refreshAdminPage(), ADMIN_REFRESH_INTERVAL_MS);
}

/**
 * Показывает одну административную вкладку.
 * @param {string} tabName Ключ вкладки.
 * @returns {void} Обновляет видимость разделов и aria-selected.
 */
function showAdminTab(tabName) {
  for (const panel of document.querySelectorAll('.tab-panel')) {
    panel.hidden = panel.id !== `tab-${tabName}`;
  }
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.setAttribute('aria-selected', String(button.dataset.tab === tabName));
  }
}

/**
 * Загружает состояние системы и список событий через защищённый API.
 * @returns {Promise<void>} Завершается после обновления всех разделов.
 */
async function refreshAdminPage() {
  try {
    const [status, events] = await Promise.all([
      fetchAdminApi('/status'),
      fetchAdminApi('/events'),
    ]);
    renderAdminStatus(status);
    currentEvents = Array.isArray(events.events) ? events.events : [];
    renderAdminEvents();
    document.querySelector('#admin-status').textContent = `Обновлено ${new Date(status.serverTime).toLocaleString()}`;
    document.querySelector('#admin-logs').textContent = (status.logs || [])
      .map((entry) => JSON.stringify(entry))
      .join('\n');
  } catch (error) {
    document.querySelector('#admin-status').textContent = `Ошибка загрузки: ${error.message}`;
  }
}

/**
 * Выполняет запрос к admin API и проверяет HTTP-ответ.
 * @param {string} resource Путь ресурса относительно административного API.
 * @param {RequestInit} [options={}] Параметры запроса Fetch.
 * @returns {Promise<object>} Разобранный JSON-ответ.
 * @throws {Error} Если API вернул ошибку HTTP или некорректный ответ.
 */
async function fetchAdminApi(resource, options = {}) {
  const isMutation = options.method && options.method !== 'GET';
  const response = await fetch(`${adminApiBase}${resource}`, {
    ...options,
    credentials: 'same-origin',
    headers: {
      ...(isMutation ? { 'Content-Type': 'application/json', 'X-Admin-Action': '1' } : {}),
      ...options.headers,
    },
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message || `HTTP ${response.status}`);
  return result;
}

/**
 * Отображает состояние сервиса, БД и планировщика без проверки доступности БД.
 * @param {object} status Снимок административного состояния.
 * @returns {void} Строит карточки состояния в DOM.
 */
function renderAdminStatus(status) {
  const details = document.querySelector('#status-details');
  details.replaceChildren();
  const databaseStatus = {
    not_checked: 'не проверялось',
    checking: 'проверяется',
    ready: 'здоровый',
    error: 'ошибка',
  }[status.database?.status] || 'неизвестно';
  const lastAccess = status.database?.lastAccessAt
    ? new Date(status.database.lastAccessAt).toLocaleString()
    : 'ещё не было';
  const lastReason = formatDatabaseReason(status.database?.lastReason);
  const postgresqlValue = status.database?.lastAccessAt
    ? `${databaseStatus} — ${lastReason} — ${lastAccess}`
    : databaseStatus;
  const values = [
    ['PostgreSQL', postgresqlValue],
    ['Последнее обращение к БД', lastAccess],
    ['Причина обращения к БД', lastReason],
    ['Ошибка последнего обращения', status.database?.errorSummary || 'нет'],
    ['Бот подключён', status.bot?.connected ? 'да' : 'нет'],
    ['Реестр комнаты', status.bot?.online ? 'свежий' : 'не готов'],
    ['Ранг бота', status.bot?.self?.rank ?? 'неизвестен'],
    ['Плейлист заблокирован', status.bot?.playlistLocked ? 'да' : 'нет'],
    ['Планировщик', status.scheduler?.running ? 'работает' : 'остановлен'],
    ['Время сервера', new Date(status.serverTime).toLocaleString()],
    ['Время работы', `${status.uptimeSeconds} с`],
  ];
  for (const [label, value] of values) {
    const card = document.createElement('div');
    card.className = 'status-card';
    const term = document.createElement('dt');
    term.textContent = label;
    const description = document.createElement('dd');
    description.textContent = String(value);
    card.append(term, description);
    details.append(card);
  }
  renderRoom(status.room);
}

/**
 * Преобразует техническую причину SQL-операции в понятное действие админки.
 * @param {string | null | undefined} reason Техническое название последней SQL-операции.
 * @returns {string} Понятное описание действия или признак отсутствия обращения.
 */
function formatDatabaseReason(reason) {
  const reasons = {
    'create table': 'проверка схемы таблицы',
    'create index': 'проверка индекса',
    'acquire leader lock': 'получение leader-lock',
    'load scheduler state': 'загрузка состояния планировщика',
    'mark missed events': 'переход просроченных событий',
    'fail interrupted events': 'восстановление прерванных событий',
    'claim event before execution': 'закрепление события перед запуском',
    'mark completed': 'переход события в completed',
    'mark failed': 'переход события в failed',
    'requeue event': 'повторная постановка события',
    'insert event': 'создание события',
    'update event': 'изменение события',
    'cancel event': 'отмена события',
    'admin retry failed event': 'повтор failed-события',
    'query': 'общий SQL-запрос',
  };
  return reasons[reason] || reason || 'ещё не было';
}

/**
 * Отображает snapshot прав и список участников комнаты.
 * @param {object} room Снимок directory бота.
 * @returns {void} Заполняет раздел комнаты без HTML-интерпретации.
 */
function renderRoom(room) {
  document.querySelector('#room-permissions').textContent = JSON.stringify({
    fresh: room?.fresh,
    playlistLocked: room?.playlistLocked,
    openqueue: room?.openqueue,
    self: room?.self,
    permissions: room?.permissions,
  }, null, 2);
  const rows = document.querySelector('#room-users');
  rows.replaceChildren();
  for (const user of room?.users || []) {
    const row = document.createElement('tr');
    const name = document.createElement('td');
    const rank = document.createElement('td');
    name.textContent = String(user.name);
    rank.textContent = String(user.rank);
    row.append(name, rank);
    rows.append(row);
  }
}

/**
 * Рисует список событий с учётом выбранного статуса.
 * @returns {void} Заменяет строки таблицы безопасными DOM-узлами.
 */
function renderAdminEvents() {
  const statusFilter = document.querySelector('#event-status-filter').value;
  const rows = document.querySelector('#admin-events');
  rows.replaceChildren();
  const filteredEvents = currentEvents.filter((event) => !statusFilter || event.status === statusFilter);
  for (const event of filteredEvents) {
    rows.append(createEventRow(event));
  }
}

/**
 * Создаёт строку события и допустимые для его статуса административные действия.
 * @param {object} event Событие календаря.
 * @returns {HTMLTableRowElement} Строка таблицы с текстовыми ячейками и кнопками.
 */
function createEventRow(event) {
  const row = document.createElement('tr');
  const start = createTextCell(new Date(event.start_at).toLocaleString());
  const title = createTextCell(event.title);
  const creator = createTextCell(event.created_by);
  const kind = createTextCell(event.kind);
  const status = createTextCell(event.status);
  const actions = document.createElement('td');

  if (event.status === 'scheduled') {
    actions.append(createActionButton('Отменить', 'cancel-action', () => void cancelEvent(event)));
  }
  if (event.status === 'failed' && event.kind === 'media') {
    actions.append(createActionButton('Повторить', '', () => void retryEvent(event)));
  }
  if (!actions.childElementCount) actions.textContent = '—';
  row.append(start, title, creator, kind, status, actions);
  return row;
}

/**
 * Создаёт текстовую ячейку таблицы.
 * @param {*} value Значение для отображения.
 * @returns {HTMLTableCellElement} Ячейка с textContent.
 */
function createTextCell(value) {
  const cell = document.createElement('td');
  cell.textContent = value == null ? '' : String(value);
  return cell;
}

/**
 * Создаёт кнопку действия с заданным обработчиком.
 * @param {string} label Текст кнопки.
 * @param {string} className Дополнительный CSS-класс.
 * @param {() => void} action Действие при активации.
 * @returns {HTMLButtonElement} Настроенная кнопка.
 */
function createActionButton(label, className, action) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  if (className) button.className = className;
  button.addEventListener('click', action);
  return button;
}

/**
 * Отменяет запланированное событие с сохранённой версией.
 * @param {object} event Отменяемое событие.
 * @returns {Promise<void>} Завершается после подтверждения API.
 */
async function cancelEvent(event) {
  if (!window.confirm(`Отменить «${event.title}»?`)) return;
  await runEventAction(
    `/events/${encodeURIComponent(event.id)}/cancel`,
    { version: event.version },
  );
}

/**
 * Перезапускает failed-медиа с серверной задержкой 15 секунд.
 * @param {object} event Повторяемое событие.
 * @returns {Promise<void>} Завершается после ответа API.
 */
async function retryEvent(event) {
  if (!window.confirm(`Повторно поставить «${event.title}» через 15 секунд?`)) return;
  await runEventAction(
    `/events/${encodeURIComponent(event.id)}/retry`,
    { version: event.version },
  );
}

/**
 * Выполняет администраторское действие над событием и обновляет таблицу.
 * @param {string} resource Путь действия.
 * @param {object} body JSON-поля действия.
 * @returns {Promise<void>} Завершается после обновления состояния.
 */
async function runEventAction(resource, body) {
  const error = document.querySelector('#admin-event-error');
  error.hidden = true;
  try {
    await fetchAdminApi(resource, { method: 'POST', body: JSON.stringify(body) });
    await refreshAdminPage();
  } catch (actionError) {
    error.textContent = actionError.message;
    error.hidden = false;
  }
}

/**
 * Запрашивает переподключение бота и обновляет статус.
 * @returns {Promise<void>} Завершается после принятия запроса сервером.
 */
async function reconnectBot() {
  const button = document.querySelector('#reconnect-bot');
  button.disabled = true;
  try {
    await fetchAdminApi('/bot/reconnect', { method: 'POST', body: '{}' });
    document.querySelector('#admin-status').textContent = 'Запрошено переподключение бота.';
    await refreshAdminPage();
  } catch (error) {
    document.querySelector('#admin-status').textContent = `Переподключение не выполнено: ${error.message}`;
  } finally {
    button.disabled = false;
  }
}

initializeAdminPage();
