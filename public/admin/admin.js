// public/admin/admin.js — отображение состояния сервисов, настроек исключений и административные действия.
// Общается с Basic-защищённым admin API; значения сервера выводит через textContent и свойства полей.

// Интервал обновления статуса и событий — 15 секунд для умеренной нагрузки на административную страницу.
const ADMIN_REFRESH_INTERVAL_MS = 15_000;
const adminApiBase = '/admin/api';
let currentEvents = [];
let isWatchedExclusionsDirty = false;
let isSavingPosterSettings = false;
let isPlaceholderUrlDirty = false;
let isSavingPlaceholderSettings = false;
let lastSavedPlaceholderSkip = true;
let isParserCookiesDirty = false;
let isSavingParserCookies = false;
let isMinAdminRankDirty = false;
let isSavingMinAdminRank = false;
let appSettingsSnapshot = null;
const dirtyAppSettingKeys = new Set();
// Задержка перед отправкой поискового запроса журнала MoovieAPI (мс), чтобы не спамить API на каждый символ.
const MOOVIEAPI_SEARCH_DEBOUNCE_MS = 300;
let moovieApiOffset = 0;
let moovieApiTotal = 0;
let moovieApiSearchTimer = null;
let moovieApiAutoRefreshTimer = null;
let isMoovieApiLoading = false;

/**
 * Настраивает вкладки, кнопки и форму настроек, затем загружает состояние админки.
 * @returns {void} Запускает начальное обновление и последующие refresh.
 */
function initializeAdminPage() {
  document.querySelector('#admin-calendar-frame').src = '/admin/calendar';
  for (const button of document.querySelectorAll('[data-tab]')) {
    button.addEventListener('click', () => showAdminTab(button.dataset.tab));
  }
  document.querySelector('#refresh-admin').addEventListener('click', () => void refreshAdminPage(true));
  document.querySelector('#reconnect-bot').addEventListener('click', () => void reconnectBot());
  document.querySelector('#event-status-filter').addEventListener('change', renderAdminEvents);
  registerSettingsControls();
  registerMoovieApiControls();
  void refreshAdminPage(true);
  window.setInterval(() => void refreshAdminPage(), ADMIN_REFRESH_INTERVAL_MS);
}

/**
 * Подключает обработчики всех элементов вкладки «Настройки».
 * @returns {void} Регистрирует события ввода и сохранения настроек.
 */
function registerSettingsControls() {
  document.querySelector('#watched-exclusions-input').addEventListener('input', handleWatchedExclusionsInput);
  document.querySelector('#save-watched-exclusions').addEventListener('click', () => void saveWatchedExclusions());
  document.querySelector('#poster-chips-toggle').addEventListener('change', () => void savePosterSettings());
  document.querySelector('#poster-dialog-toggle').addEventListener('change', () => void savePosterSettings());
  document.querySelector('#placeholder-skip-toggle').addEventListener('change', () => void savePlaceholderSettings());
  document.querySelector('#placeholder-url-input').addEventListener('input', handlePlaceholderUrlInput);
  document.querySelector('#placeholder-url-input').addEventListener('keydown', handlePlaceholderUrlKeydown);
  document.querySelector('#save-placeholder-settings').addEventListener('click', () => void savePlaceholderSettings());
  document.querySelector('#rezka-cookie-input').addEventListener('input', handleParserCookieInput);
  document.querySelector('#rezka-cookie-input').addEventListener('keydown', handleParserCookieKeydown);
  document.querySelector('#filmix-cookie-input').addEventListener('input', handleParserCookieInput);
  document.querySelector('#filmix-cookie-input').addEventListener('keydown', handleParserCookieKeydown);
  document.querySelector('#save-parser-cookies').addEventListener('click', () => void saveParserCookies());
  document.querySelector('#min-admin-rank-input').addEventListener('input', handleMinAdminRankInput);
  document.querySelector('#min-admin-rank-input').addEventListener('keydown', handleMinAdminRankKeydown);
  document.querySelector('#save-min-admin-rank').addEventListener('click', () => void saveMinAdminRank());
  document.querySelector('#app-settings-search').addEventListener('input', renderAppSettings);
  document.querySelector('#app-settings-reload').addEventListener('click', () => void loadAppSettings(true));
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
  if (tabName === 'settings') {
    void loadParserCookies(false);
    void loadAppSettings(false);
  }
  if (tabName === 'moovieapi') {
    void loadMoovieApiLogs();
    restartMoovieApiAutoRefresh();
  } else {
    stopMoovieApiAutoRefresh();
  }
}

/**
 * Загружает состояние системы, список событий и RAM-настройки через защищённый API.
 * Cookie стороннего парсера не хранятся в RAM и читаются из БД только при открытой вкладке «Настройки».
 * @param {boolean} [forceReloadSettings=false] Принудительно перезаписывает редактируемые поля при ручном обновлении.
 * @returns {Promise<void>} Завершается после обновления всех разделов.
 */
async function refreshAdminPage(forceReloadSettings = false) {
  try {
    const isSettingsTabOpen = !document.querySelector('#tab-settings').hidden;
    const [status, events, exclusions, posterSettings, placeholderSettings, adminRankSettings] = await Promise.all([
      fetchAdminApi('/status'),
      fetchAdminApi('/events'),
      fetchAdminApi('/settings/watched-exclusions'),
      fetchAdminApi('/settings/posters'),
      fetchAdminApi('/settings/placeholder'),
      fetchAdminApi('/settings/admin-rank'),
    ]);
    renderAdminStatus(status);
    currentEvents = Array.isArray(events.events) ? events.events : [];
    renderAdminEvents();
    renderWatchedExclusions(exclusions?.urls, forceReloadSettings);
    renderPosterSettings(posterSettings);
    renderPlaceholderSettings(placeholderSettings, forceReloadSettings);
    renderMinAdminRankSettings(adminRankSettings, forceReloadSettings);
    if (forceReloadSettings && isSettingsTabOpen) {
      await loadParserCookies(true);
      await loadAppSettings(true);
    }
    document.querySelector('#admin-status').textContent = `Обновлено ${new Date(status.serverTime).toLocaleString('ru-RU', { hour12: false })}`;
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
  const result = response.headers.get('content-type')?.includes('application/json')
    ? await response.json()
    : {};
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
  const database = status.database || {};
  const databaseStatus = getDatabaseStatusLabel(database.status);
  const databaseStatusCard = createDatabaseStatusCard(
    databaseStatus.label,
    databaseStatus.className,
    database,
  );
  details.append(databaseStatusCard);

  const values = [
    ['Бот подключён', status.bot?.connected ? 'да' : 'нет'],
    ['Реестр комнаты', status.bot?.online ? 'свежий' : 'не готов'],
    ['Ранг бота', status.bot?.self?.rank ?? 'неизвестен'],
    ['Плейлист заблокирован', status.bot?.playlistLocked ? 'да' : 'нет'],
    ['Планировщик', status.scheduler?.running ? 'работает' : 'остановлен'],
    ['Время сервера', new Date(status.serverTime).toLocaleString('ru-RU', { hour12: false })],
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
 * Преобразует состояние кэша базы в подпись и цвет метки.
 * @param {string | undefined} status Состояние последнего реального обращения к БД.
 * @returns {{label: string, className: string}} Текст и CSS-класс статуса.
 */
function getDatabaseStatusLabel(status) {
  const labels = {
    not_checked: { label: 'не проверялось', className: 'status-badge--neutral' },
    checking: { label: 'проверяется', className: 'status-badge--pending' },
    ready: { label: 'здоровый', className: 'status-badge--healthy' },
    error: { label: 'ошибка', className: 'status-badge--error' },
  };
  return labels[status] || { label: 'неизвестно', className: 'status-badge--neutral' };
}

/**
 * Создаёт карточку PostgreSQL с одной текстовой меткой статуса.
 * @param {string} label Текст статуса БД.
 * @param {string} statusClass Класс цветового оформления статуса.
 * @param {object} database Кэшированная телеметрия PostgreSQL из admin API.
 * @returns {HTMLDivElement} Карточка PostgreSQL со статусом и последним обращением.
 */
function createDatabaseStatusCard(label, statusClass, database) {
  const card = document.createElement('div');
  card.className = 'status-card status-card--postgresql';
  const term = document.createElement('dt');
  term.className = 'status-card__title';
  term.textContent = 'PostgreSQL';
  const description = document.createElement('dd');
  description.className = 'status-card__value';
  const badge = document.createElement('span');
  badge.className = `status-badge ${statusClass}`;
  badge.textContent = label;
  description.append(badge);
  const accessTerm = document.createElement('dt');
  accessTerm.className = 'status-card__access-label';
  accessTerm.textContent = 'Последнее обращение к БД';
  const accessDescription = document.createElement('dd');
  accessDescription.className = 'status-card__access-value';
  accessDescription.textContent = formatDatabaseAccess(database);
  card.append(term, description, accessTerm, accessDescription);
  return card;
}

/**
 * Формирует строку последнего обращения без SQL и параметров запроса.
 * @param {object} database Кэшированная телеметрия PostgreSQL из admin API.
 * @returns {string} Причина, локальное время и итог операции либо состояние отсутствия обращения.
 */
function formatDatabaseAccess(database) {
  if (!database.lastAccessAt) return 'Обращений к БД ещё не было';

  const reason = formatDatabaseReason(database.lastReason);
  const lastAccess = new Date(database.lastAccessAt).toLocaleString('ru-RU', { hour12: false });
  let result = 'выполняется';
  if (database.status === 'ready') {
    result = 'OK';
  } else if (database.status === 'error') {
    result = `ошибка: ${database.errorSummary || 'Ошибка PostgreSQL'}`;
  }
  return `${reason} — ${lastAccess} - ${result}`;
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
    'mark event completed': 'переход события в completed',
    'mark event command_sent': 'переход события в command_sent',
    'mark failed': 'переход события в failed',
    'mark event failed': 'переход события в failed',
    'requeue event': 'повторная постановка события',
    'insert event': 'создание события',
    'update event': 'изменение события',
    'cancel event': 'отмена события',
    'admin retry failed event': 'повтор failed-события',
    'get setting': 'чтение настройки',
    'save setting': 'сохранение настройки',
    'load parser cookies': 'загрузка cookie парсера',
    'save parser cookies': 'сохранение cookie парсера',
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
  const start = createTextCell(new Date(event.start_at).toLocaleString('ru-RU', { hour12: false }));
  const title = createTextCell(event.title);
  const creator = createTextCell(event.created_by);
  const kind = createTextCell(event.kind);
  const status = createTextCell(event.status);
  const failure = createTextCell(event.error_message);
  failure.className = 'event-error';
  const actions = document.createElement('td');

  if (event.status === 'scheduled') {
    actions.append(createActionButton('Удалить', 'danger-action', () => void deleteScheduledEvent(event)));
  }
  if (event.status === 'failed' && event.kind === 'media') {
    actions.append(createActionButton('Повторить', '', () => void retryEvent(event)));
  }
  if (event.status !== 'scheduled') {
    actions.append(createActionButton('Удалить', 'danger-action', () => void deleteEvent(event)));
  }
  if (!actions.childElementCount) actions.textContent = '—';
  row.append(start, title, creator, kind, status, failure, actions);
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
 * Удаляет запланированное событие через cancel-endpoint, который теперь удаляет запись.
 * @param {object} event Удаляемое событие.
 * @returns {Promise<void>} Завершается после подтверждения API.
 */
async function deleteScheduledEvent(event) {
  if (!window.confirm(`Удалить «${event.title}» без возможности восстановления?`)) return;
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
 * Удаляет несcheduled-событие с предупреждением об уже начавшемся processing.
 * @param {object} event Удаляемое событие.
 * @returns {Promise<void>} Завершается после ответа API и обновления таблицы.
 */
async function deleteEvent(event) {
  const processingWarning = event.status === 'processing'
    ? '\n\nВыполнение уже началось, удаление не гарантирует отмену действия в CyTube.'
    : '';
  if (!window.confirm(`Удалить событие «${event.title}» без возможности восстановления?${processingWarning}`)) return;
  await runEventAction(`/events/${encodeURIComponent(event.id)}`, {}, 'DELETE');
}

/**
 * Выполняет администраторское действие над событием и обновляет таблицу.
 * @param {string} resource Путь действия.
 * @param {object} body JSON-поля действия.
 * @param {string} [method='POST'] HTTP-метод административной операции.
 * @returns {Promise<void>} Завершается после обновления состояния.
 */
async function runEventAction(resource, body, method = 'POST') {
  const error = document.querySelector('#admin-event-error');
  error.hidden = true;
  try {
    await fetchAdminApi(resource, { method, body: JSON.stringify(body) });
    await refreshAdminPage();
  } catch (actionError) {
    error.textContent = actionError.message;
    error.hidden = false;
  }
}

/**
 * Отмечает поле URL-исключений изменённым, чтобы фоновый refresh не затёр несохранённый ввод.
 * @returns {void} Сбрасывает прошлый статус сохранения и ошибку.
 */
function handleWatchedExclusionsInput() {
  isWatchedExclusionsDirty = true;
  document.querySelector('#watched-exclusions-status').textContent = '';
  document.querySelector('#watched-exclusions-error').hidden = true;
}

/**
 * Заполняет textarea текущим списком URL-исключений, если администратор сейчас не редактирует поле.
 * @param {Array<string> | undefined} urls Массив URL-исключений с сервера.
 * @param {boolean} [forceOverwrite=false] Перезаписывает поле даже при несохранённых правках.
 * @returns {void} Обновляет значение поля через разделитель «, ».
 */
function renderWatchedExclusions(urls, forceOverwrite = false) {
  const input = document.querySelector('#watched-exclusions-input');
  if (!forceOverwrite && (isWatchedExclusionsDirty || document.activeElement === input)) {
    return;
  }
  input.value = formatWatchedExclusions(urls);
  isWatchedExclusionsDirty = false;
}

// Конвейер сохранения исключений: parseWatchedExclusionsInput → PUT /settings/watched-exclusions → formatWatchedExclusions.
/**
 * Сохраняет список URL-исключений автозаписи просмотров через защищённый admin API.
 * @returns {Promise<void>} Завершается после ответа сервера и обновления поля нормализованным списком.
 */
async function saveWatchedExclusions() {
  const input = document.querySelector('#watched-exclusions-input');
  const saveButton = document.querySelector('#save-watched-exclusions');
  const statusElement = document.querySelector('#watched-exclusions-status');
  const errorElement = document.querySelector('#watched-exclusions-error');
  const urls = parseWatchedExclusionsInput(input.value);
  saveButton.disabled = true;
  statusElement.textContent = '';
  errorElement.hidden = true;
  try {
    const result = await fetchAdminApi('/settings/watched-exclusions', {
      method: 'PUT',
      body: JSON.stringify({ urls }),
    });
    const savedUrls = Array.isArray(result.urls) ? result.urls : urls;
    input.value = formatWatchedExclusions(savedUrls);
    isWatchedExclusionsDirty = false;
    statusElement.textContent = `Сохранено (${savedUrls.length})`;
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
  } finally {
    saveButton.disabled = false;
  }
}

/**
 * Разбирает строку исключений по запятой, обрезает пробелы и отбрасывает пустые элементы.
 * @param {string} rawValue Содержимое textarea.
 * @returns {Array<string>} Очищенный список URL-исключений для отправки на сервер.
 */
function parseWatchedExclusionsInput(rawValue) {
  return String(rawValue || '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * Соединяет массив URL-исключений в строку для отображения в textarea.
 * @param {Array<string> | undefined} urls Список URL-исключений с сервера.
 * @returns {string} Строка значений, разделённых запятой с пробелом.
 */
function formatWatchedExclusions(urls) {
  if (!Array.isArray(urls)) return '';
  return urls.join(', ');
}

/**
 * Синхронизирует переключатели постер-фона с серверным состоянием, если сохранение не идёт прямо сейчас.
 * @param {{showChipPosters?: boolean, showDialogPosters?: boolean} | undefined} posterSettings Флаги с сервера.
 * @returns {void} Обновляет checked у обоих переключателей.
 */
function renderPosterSettings(posterSettings) {
  if (isSavingPosterSettings || !posterSettings) return;
  document.querySelector('#poster-chips-toggle').checked = posterSettings.showChipPosters !== false;
  document.querySelector('#poster-dialog-toggle').checked = posterSettings.showDialogPosters !== false;
}

/**
 * Сохраняет настройки отображения постер-фона и уведомляет встроенный админский календарь.
 * @returns {Promise<void>} Завершается после ответа admin API.
 */
async function savePosterSettings() {
  const chipsToggle = document.querySelector('#poster-chips-toggle');
  const dialogToggle = document.querySelector('#poster-dialog-toggle');
  const statusElement = document.querySelector('#poster-settings-status');
  const errorElement = document.querySelector('#poster-settings-error');
  const payload = {
    showChipPosters: chipsToggle.checked,
    showDialogPosters: dialogToggle.checked,
  };
  isSavingPosterSettings = true;
  chipsToggle.disabled = true;
  dialogToggle.disabled = true;
  statusElement.textContent = 'Сохранение…';
  errorElement.hidden = true;
  try {
    const saved = await fetchAdminApi('/settings/posters', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    chipsToggle.checked = saved.showChipPosters !== false;
    dialogToggle.checked = saved.showDialogPosters !== false;
    statusElement.textContent = 'Сохранено';
    notifyAdminCalendarPosterSettings(saved);
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
    statusElement.textContent = '';
  } finally {
    isSavingPosterSettings = false;
    chipsToggle.disabled = false;
    dialogToggle.disabled = false;
  }
}

/**
 * Передаёт обновлённые флаги постеров во встроенный iframe /admin/calendar (same-origin).
 * @param {{showChipPosters: boolean, showDialogPosters: boolean}} posterSettings Сохранённые флаги постеров.
 * @returns {void} Отправляет postMessage встроенному календарю администратора.
 */
function notifyAdminCalendarPosterSettings(posterSettings) {
  const frame = document.querySelector('#admin-calendar-frame');
  if (!frame?.contentWindow) return;
  frame.contentWindow.postMessage(
    { type: 'admin-poster-settings', posterSettings },
    window.location.origin,
  );
}

/**
 * Отмечает поле ссылок видео-заглушки изменённым, чтобы фоновый refresh не затёр несохранённый ввод.
 * @returns {void} Сбрасывает прошлый статус сохранения и скрывает ошибку.
 */
function handlePlaceholderUrlInput() {
  isPlaceholderUrlDirty = true;
  document.querySelector('#placeholder-settings-status').textContent = '';
  document.querySelector('#placeholder-settings-error').hidden = true;
}

/**
 * Сохраняет настройки видео-заглушки по сочетанию Ctrl+Enter / Cmd+Enter в многострочном поле ссылок.
 * @param {KeyboardEvent} keyboardEvent Событие нажатия клавиши в поле ссылок.
 * @returns {void} Запускает сохранение без перезагрузки страницы.
 */
function handlePlaceholderUrlKeydown(keyboardEvent) {
  if (keyboardEvent.key !== 'Enter' || (!keyboardEvent.ctrlKey && !keyboardEvent.metaKey)) return;
  keyboardEvent.preventDefault();
  void savePlaceholderSettings();
}

/**
 * Синхронизирует переключатель и поле ссылок видео-заглушки с состоянием сервера.
 * @param {{skipPlaceholder?: boolean, placeholderUrls?: Array<string>, placeholderUrl?: string} | undefined} placeholderSettings Настройки с сервера.
 * @param {boolean} [forceOverwrite=false] Принудительно перезаписывает поле ссылок даже при несохранённых правках.
 * @returns {void} Обновляет переключатель и, если поле не редактируется, список URL через запятую.
 */
function renderPlaceholderSettings(placeholderSettings, forceOverwrite = false) {
  if (isSavingPlaceholderSettings || !placeholderSettings) return;
  const skipToggle = document.querySelector('#placeholder-skip-toggle');
  const urlInput = document.querySelector('#placeholder-url-input');
  const skipEnabled = placeholderSettings.skipPlaceholder !== false;
  lastSavedPlaceholderSkip = skipEnabled;
  skipToggle.checked = skipEnabled;
  if (!forceOverwrite && (isPlaceholderUrlDirty || document.activeElement === urlInput)) {
    return;
  }
  urlInput.value = formatPlaceholderUrls(resolvePlaceholderUrlsFromSettings(placeholderSettings));
  isPlaceholderUrlDirty = false;
}

// Конвейер сохранения заглушек: parsePlaceholderUrlsInput → PUT /settings/placeholder → formatPlaceholderUrls.
/**
 * Сохраняет переключатель автоскипа и массив ссылок видео-заглушки через защищённый admin API.
 * @returns {Promise<void>} Завершается после ответа сервера и синхронизации контролов.
 */
async function savePlaceholderSettings() {
  const skipToggle = document.querySelector('#placeholder-skip-toggle');
  const urlInput = document.querySelector('#placeholder-url-input');
  const saveButton = document.querySelector('#save-placeholder-settings');
  const statusElement = document.querySelector('#placeholder-settings-status');
  const errorElement = document.querySelector('#placeholder-settings-error');
  const placeholderUrls = parsePlaceholderUrlsInput(urlInput.value);
  const payload = {
    skipPlaceholder: skipToggle.checked,
    placeholderUrls,
  };
  isSavingPlaceholderSettings = true;
  skipToggle.disabled = true;
  urlInput.disabled = true;
  saveButton.disabled = true;
  statusElement.textContent = 'Сохранение…';
  errorElement.hidden = true;
  try {
    const saved = await fetchAdminApi('/settings/placeholder', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    const skipEnabled = saved.skipPlaceholder !== false;
    const savedUrls = resolvePlaceholderUrlsFromSettings(saved, placeholderUrls);
    lastSavedPlaceholderSkip = skipEnabled;
    skipToggle.checked = skipEnabled;
    urlInput.value = formatPlaceholderUrls(savedUrls);
    isPlaceholderUrlDirty = false;
    statusElement.textContent = `Сохранено (${savedUrls.length})`;
  } catch (error) {
    skipToggle.checked = lastSavedPlaceholderSkip;
    errorElement.textContent = error.message;
    errorElement.hidden = false;
    statusElement.textContent = '';
  } finally {
    isSavingPlaceholderSettings = false;
    skipToggle.disabled = false;
    urlInput.disabled = false;
    saveButton.disabled = false;
  }
}

/**
 * Разбирает строку ссылок видео-заглушки по запятой, обрезает пробелы и отбрасывает пустые элементы.
 * @param {string} rawValue Содержимое поля ссылок видео-заглушки.
 * @returns {Array<string>} Очищенный массив URL видео-заглушки для отправки на сервер.
 */
function parsePlaceholderUrlsInput(rawValue) {
  return String(rawValue || '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/**
 * Соединяет массив ссылок видео-заглушки в строку через запятую с пробелом.
 * @param {Array<string> | undefined} urls Список ссылок видео-заглушки.
 * @returns {string} Строка значений для отображения в поле ввода.
 */
function formatPlaceholderUrls(urls) {
  if (!Array.isArray(urls)) return '';
  return urls.join(', ');
}

/**
 * Извлекает массив ссылок видео-заглушки из ответа сервера с поддержкой прежнего поля placeholderUrl.
 * @param {{placeholderUrls?: Array<string>, placeholderUrl?: string} | undefined} placeholderSettings Объект настроек.
 * @param {Array<string>} [fallbackUrls=[]] Запасной список ссылок, если сервер не вернул поле.
 * @returns {Array<string>} Нормализованный массив строк URL.
 */
function resolvePlaceholderUrlsFromSettings(placeholderSettings, fallbackUrls = []) {
  if (Array.isArray(placeholderSettings?.placeholderUrls)) {
    return placeholderSettings.placeholderUrls;
  }
  if (typeof placeholderSettings?.placeholderUrl === 'string') {
    return parsePlaceholderUrlsInput(placeholderSettings.placeholderUrl);
  }
  return fallbackUrls;
}

/**
 * Отмечает поля cookie сервиса-парсера изменёнными, чтобы фоновый refresh не затёр ввод администратора.
 * @returns {void} Сбрасывает прошлый статус сохранения и скрывает ошибку.
 */
function handleParserCookieInput() {
  isParserCookiesDirty = true;
  document.querySelector('#parser-cookies-status').textContent = '';
  document.querySelector('#parser-cookies-error').hidden = true;
}

/**
 * Сохраняет строки cookie сервиса-парсера по нажатию Enter в любом из полей cookie.
 * @param {KeyboardEvent} keyboardEvent Событие нажатия клавиши в поле cookie.
 * @returns {void} Запускает сохранение без перезагрузки страницы.
 */
function handleParserCookieKeydown(keyboardEvent) {
  if (keyboardEvent.key !== 'Enter') return;
  keyboardEvent.preventDefault();
  void saveParserCookies();
}

/**
 * Запрашивает текущие строки rezka_cookie и filmix_cookie напрямую из БД по требованию вкладки «Настройки».
 * @param {boolean} [forceOverwrite=false] Принудительно перезаписывает поля при ручном обновлении.
 * @returns {Promise<void>} Завершается после чтения значений или показа ошибки.
 */
async function loadParserCookies(forceOverwrite = false) {
  const errorElement = document.querySelector('#parser-cookies-error');
  try {
    const parserCookies = await fetchAdminApi('/settings/cookies');
    errorElement.hidden = true;
    renderParserCookies(parserCookies, forceOverwrite);
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
  }
}

/**
 * Заполняет поля rezka cookie и filmix cookie серверными значениями, если администратор сейчас их не редактирует.
 * @param {{rezkaCookie?: string, filmixCookie?: string} | undefined} parserCookies Значения cookie с сервера.
 * @param {boolean} [forceOverwrite=false] Принудительно перезаписывает поля при ручном обновлении страницы.
 * @returns {void} Обновляет значения обоих текстовых полей.
 */
function renderParserCookies(parserCookies, forceOverwrite = false) {
  if (isSavingParserCookies || !parserCookies) return;
  const rezkaInput = document.querySelector('#rezka-cookie-input');
  const filmixInput = document.querySelector('#filmix-cookie-input');
  const isEditing = document.activeElement === rezkaInput || document.activeElement === filmixInput;
  if (!forceOverwrite && (isParserCookiesDirty || isEditing)) {
    return;
  }
  rezkaInput.value = typeof parserCookies.rezkaCookie === 'string' ? parserCookies.rezkaCookie : '';
  filmixInput.value = typeof parserCookies.filmixCookie === 'string' ? parserCookies.filmixCookie : '';
  isParserCookiesDirty = false;
}

/**
 * Сохраняет строки rezka cookie и filmix cookie в таблицу settings через защищённый admin API.
 * @returns {Promise<void>} Завершается после ответа сервера и синхронизации текстовых полей.
 */
async function saveParserCookies() {
  const rezkaInput = document.querySelector('#rezka-cookie-input');
  const filmixInput = document.querySelector('#filmix-cookie-input');
  const saveButton = document.querySelector('#save-parser-cookies');
  const statusElement = document.querySelector('#parser-cookies-status');
  const errorElement = document.querySelector('#parser-cookies-error');
  const payload = {
    rezkaCookie: rezkaInput.value.trim(),
    filmixCookie: filmixInput.value.trim(),
  };
  isSavingParserCookies = true;
  rezkaInput.disabled = true;
  filmixInput.disabled = true;
  saveButton.disabled = true;
  statusElement.textContent = 'Сохранение…';
  errorElement.hidden = true;
  try {
    const saved = await fetchAdminApi('/settings/cookies', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    rezkaInput.value = typeof saved.rezkaCookie === 'string' ? saved.rezkaCookie : payload.rezkaCookie;
    filmixInput.value = typeof saved.filmixCookie === 'string' ? saved.filmixCookie : payload.filmixCookie;
    isParserCookiesDirty = false;
    statusElement.textContent = 'Сохранено';
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
    statusElement.textContent = '';
  } finally {
    isSavingParserCookies = false;
    rezkaInput.disabled = false;
    filmixInput.disabled = false;
    saveButton.disabled = false;
  }
}

/**
 * Отмечает поле min_admin_rank изменённым, чтобы фоновый refresh не перезаписал ввод.
 * @returns {void} Сбрасывает прошлый статус сохранения и скрывает ошибку.
 */
function handleMinAdminRankInput() {
  isMinAdminRankDirty = true;
  document.querySelector('#min-admin-rank-status').textContent = '';
  document.querySelector('#min-admin-rank-error').hidden = true;
}

/**
 * Сохраняет min_admin_rank по нажатию Enter в поле ввода.
 * @param {KeyboardEvent} keyboardEvent Событие нажатия клавиши.
 * @returns {void} Запускает сохранение без перезагрузки страницы.
 */
function handleMinAdminRankKeydown(keyboardEvent) {
  if (keyboardEvent.key !== 'Enter') return;
  keyboardEvent.preventDefault();
  void saveMinAdminRank();
}

/**
 * Синхронизирует поле min_admin_rank и подсказку источника (Supabase / .env) с состоянием сервера.
 * @param {{minAdminRank?: number, source?: string, envMinAdminRank?: number} | undefined} settings Настройки ранга с сервера.
 * @param {boolean} [forceOverwrite=false] Принудительно перезаписывает поле даже при несохранённых правках.
 * @returns {void} Обновляет поле ввода и статус источника.
 */
function renderMinAdminRankSettings(settings, forceOverwrite = false) {
  if (isSavingMinAdminRank || !settings) return;
  const input = document.querySelector('#min-admin-rank-input');
  const statusElement = document.querySelector('#min-admin-rank-status');
  if (!forceOverwrite && (isMinAdminRankDirty || document.activeElement === input)) {
    return;
  }
  if (typeof settings.minAdminRank === 'number' && Number.isFinite(settings.minAdminRank)) {
    input.value = String(settings.minAdminRank);
  }
  if (!isMinAdminRankDirty && statusElement.textContent !== 'Сохранено') {
    const sourceLabel = settings.source === 'database'
      ? `Источник: Supabase (в .env: ${settings.envMinAdminRank})`
      : 'Источник: .env';
    statusElement.textContent = sourceLabel;
  }
  isMinAdminRankDirty = false;
}

/**
 * Сохраняет min_admin_rank в таблицу settings через защищённый admin API.
 * @returns {Promise<void>} Завершается после ответа сервера и обновления поля.
 */
async function saveMinAdminRank() {
  const input = document.querySelector('#min-admin-rank-input');
  const saveButton = document.querySelector('#save-min-admin-rank');
  const statusElement = document.querySelector('#min-admin-rank-status');
  const errorElement = document.querySelector('#min-admin-rank-error');
  const rawValue = input.value.trim();
  const parsed = rawValue === '' ? NaN : Number(rawValue);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 255) {
    errorElement.textContent = 'Укажите число от 0 до 255';
    errorElement.hidden = false;
    statusElement.textContent = '';
    return;
  }
  isSavingMinAdminRank = true;
  input.disabled = true;
  saveButton.disabled = true;
  statusElement.textContent = 'Сохранение…';
  errorElement.hidden = true;
  try {
    const saved = await fetchAdminApi('/settings/admin-rank', {
      method: 'PUT',
      body: JSON.stringify({ minAdminRank: parsed }),
    });
    input.value = String(saved.minAdminRank);
    isMinAdminRankDirty = false;
    statusElement.textContent = 'Сохранено';
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
    statusElement.textContent = '';
  } finally {
    isSavingMinAdminRank = false;
    input.disabled = false;
    saveButton.disabled = false;
  }
}

/**
 * Регистрирует обработчики фильтров, автообновления, пагинации и очистки на вкладке «Парсер MoovieAPI».
 * @returns {void} Подключает события к элементам раздела #tab-moovieapi.
 */
function registerMoovieApiControls() {
  document.querySelector('#moovieapi-level-filter').addEventListener('change', () => {
    moovieApiOffset = 0;
    void loadMoovieApiLogs();
  });
  document.querySelector('#moovieapi-scope-filter').addEventListener('change', () => {
    moovieApiOffset = 0;
    void loadMoovieApiLogs();
  });
  document.querySelector('#moovieapi-limit-select').addEventListener('change', () => {
    moovieApiOffset = 0;
    void loadMoovieApiLogs();
  });
  document.querySelector('#moovieapi-search-input').addEventListener('input', handleMoovieApiSearchInput);
  document.querySelector('#moovieapi-refresh-select').addEventListener('change', restartMoovieApiAutoRefresh);
  document.querySelector('#moovieapi-refresh-btn').addEventListener('click', () => void loadMoovieApiLogs());
  document.querySelector('#moovieapi-clear-btn').addEventListener('click', () => void clearMoovieApiLogs());
  document.querySelector('#moovieapi-prev-btn').addEventListener('click', () => moveMoovieApiPage(-1));
  document.querySelector('#moovieapi-next-btn').addEventListener('click', () => moveMoovieApiPage(1));
}

/**
 * Запускает отложенную загрузку логов при вводе поисковой строки.
 * @returns {void} Сбрасывает смещение на первую страницу после паузы ввода.
 */
function handleMoovieApiSearchInput() {
  if (moovieApiSearchTimer !== null) window.clearTimeout(moovieApiSearchTimer);
  moovieApiSearchTimer = window.setTimeout(() => {
    moovieApiSearchTimer = null;
    moovieApiOffset = 0;
    void loadMoovieApiLogs();
  }, MOOVIEAPI_SEARCH_DEBOUNCE_MS);
}

/**
 * Перезапускает таймер автообновления журнала MoovieAPI, пока вкладка открыта.
 * @returns {void} Останавливает старый таймер и запускает новый согласно выбранному интервалу.
 */
function restartMoovieApiAutoRefresh() {
  stopMoovieApiAutoRefresh();
  const isTabVisible = !document.querySelector('#tab-moovieapi').hidden;
  if (!isTabVisible) return;
  const intervalSec = Number(document.querySelector('#moovieapi-refresh-select').value) || 0;
  if (intervalSec <= 0) return;
  moovieApiAutoRefreshTimer = window.setInterval(() => {
    if (!document.querySelector('#tab-moovieapi').hidden) {
      void loadMoovieApiLogs();
    }
  }, intervalSec * 1000);
}

/**
 * Останавливает таймер автообновления журнала MoovieAPI.
 * @returns {void} Сбрасывает активный интервал.
 */
function stopMoovieApiAutoRefresh() {
  if (moovieApiAutoRefreshTimer === null) return;
  window.clearInterval(moovieApiAutoRefreshTimer);
  moovieApiAutoRefreshTimer = null;
}

/**
 * Переключает страницу журнала MoovieAPI на шаг назад или вперёд.
 * @param {-1 | 1} direction Направление пагинации.
 * @returns {void} Обновляет смещение и запрашивает новую страницу.
 */
function moveMoovieApiPage(direction) {
  const limit = Number(document.querySelector('#moovieapi-limit-select').value) || 100;
  const nextOffset = Math.max(0, moovieApiOffset + direction * limit);
  if (nextOffset === moovieApiOffset || nextOffset >= moovieApiTotal) return;
  moovieApiOffset = nextOffset;
  void loadMoovieApiLogs();
}

/**
 * Собирает query-строку из текущих фильтров вкладки «Парсер MoovieAPI».
 * @returns {string} Query-параметры для GET /admin/api/moovieapi-logs.
 */
function buildMoovieApiLogsQuery() {
  const params = new URLSearchParams();
  const level = document.querySelector('#moovieapi-level-filter').value;
  const scope = document.querySelector('#moovieapi-scope-filter').value;
  const search = document.querySelector('#moovieapi-search-input').value.trim();
  const limit = Number(document.querySelector('#moovieapi-limit-select').value) || 100;

  if (level) params.set('level', level);
  if (scope) params.set('scope', scope);
  if (search) params.set('q', search);
  params.set('limit', String(limit));
  params.set('offset', String(moovieApiOffset));
  return params.toString();
}

/**
 * Загружает журнал ошибок сервиса MoovieAPI через защищённый прокси admin API.
 * @returns {Promise<void>} Завершается после отрисовки таблицы, счётчиков и пагинации.
 */
async function loadMoovieApiLogs() {
  if (isMoovieApiLoading) return;
  const statusElement = document.querySelector('#moovieapi-status');
  const errorElement = document.querySelector('#moovieapi-error');
  const refreshButton = document.querySelector('#moovieapi-refresh-btn');
  isMoovieApiLoading = true;
  refreshButton.disabled = true;
  errorElement.hidden = true;
  statusElement.textContent = 'Загрузка логов…';
  try {
    const data = await fetchAdminApi(`/moovieapi-logs?${buildMoovieApiLogsQuery()}`);
    renderMoovieApiLogs(data);
    const updatedAt = data.server_time
      ? new Date(data.server_time).toLocaleString('ru-RU', { hour12: false })
      : new Date().toLocaleString('ru-RU', { hour12: false });
    statusElement.textContent = `Обновлено ${updatedAt}`;
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
    statusElement.textContent = '';
  } finally {
    isMoovieApiLoading = false;
    refreshButton.disabled = false;
  }
}

/**
 * Отрисовывает счётчики, список модулей, таблицу записей и пагинацию журнала MoovieAPI.
 * @param {object} data Ответ GET /admin/api/moovieapi-logs.
 * @returns {void} Обновляет DOM безопасными текстовыми узлами.
 */
function renderMoovieApiLogs(data) {
  const counts = data?.counts || {};
  const countAll = Number(counts.all) || 0;
  const countError = Number(counts.error) || 0;
  const countWarn = Number(counts.warn) || 0;
  const items = Array.isArray(data?.items) ? data.items : [];
  moovieApiTotal = Number(data?.total) || 0;

  document.querySelector('#moovieapi-count-all').textContent = String(countAll);
  document.querySelector('#moovieapi-count-error').textContent = String(countError);
  document.querySelector('#moovieapi-count-warn').textContent = String(countWarn);
  updateMoovieApiTabBadge(countError);
  renderMoovieApiMeta(data);
  syncMoovieApiScopeOptions(data?.scopes);
  renderMoovieApiRows(items);
  renderMoovieApiPagination(items.length);
}

/**
 * Обновляет красный бейдж количества ошибок на кнопке вкладки «Парсер MoovieAPI».
 * @param {number} errorCount Число записей уровня error.
 * @returns {void} Показывает или скрывает бейдж.
 */
function updateMoovieApiTabBadge(errorCount) {
  const badge = document.querySelector('#moovieapi-tab-badge');
  badge.textContent = String(errorCount);
  badge.hidden = errorCount <= 0;
}

/**
 * Выводит сводку по хранилищу и политике хранения логов MoovieAPI.
 * @param {object} data Ответ прокси-маршрута логов.
 * @returns {void} Заполняет подзаголовок #moovieapi-meta.
 */
function renderMoovieApiMeta(data) {
  const parts = [];
  if (data?.storage) parts.push(`Хранилище: ${data.storage}`);
  if (data?.retention?.max_rows) parts.push(`макс. строк: ${data.retention.max_rows}`);
  if (data?.retention?.retention_days) parts.push(`хранение: ${data.retention.retention_days} дн.`);
  document.querySelector('#moovieapi-meta').textContent = parts.length > 0
    ? parts.join(' · ')
    : 'Журнал ошибок сервиса MoovieAPI';
}

/**
 * Синхронизирует выпадающий список модулей (scope) с ответом сервера, сохраняя текущий выбор.
 * @param {Array<string> | undefined} scopes Список доступных scope.
 * @returns {void} Перестраивает option-элементы #moovieapi-scope-filter.
 */
function syncMoovieApiScopeOptions(scopes) {
  const select = document.querySelector('#moovieapi-scope-filter');
  const currentValue = select.value;
  const availableScopes = Array.isArray(scopes) ? scopes.filter((scope) => typeof scope === 'string' && scope) : [];
  const options = [createScopeOption('', 'Все модули')];
  for (const scope of availableScopes) {
    options.push(createScopeOption(scope, scope));
  }
  if (currentValue && !availableScopes.includes(currentValue)) {
    options.push(createScopeOption(currentValue, currentValue));
  }
  select.replaceChildren(...options);
  select.value = currentValue;
}

/**
 * Создаёт элемент option для фильтра модулей MoovieAPI.
 * @param {string} value Значение параметра scope.
 * @param {string} label Подпись варианта.
 * @returns {HTMLOptionElement} Готовый элемент option.
 */
function createScopeOption(value, label) {
  const option = document.createElement('option');
  option.value = value;
  option.textContent = label;
  return option;
}

/**
 * Заполняет таблицу журнала ошибок MoovieAPI строками с безопасным textContent.
 * @param {Array<object>} items Записи лога из ответа сервера.
 * @returns {void} Обновляет #moovieapi-logs-body.
 */
function renderMoovieApiRows(items) {
  const tbody = document.querySelector('#moovieapi-logs-body');
  tbody.replaceChildren();
  if (items.length === 0) {
    const emptyRow = document.createElement('tr');
    const emptyCell = document.createElement('td');
    emptyCell.colSpan = 6;
    emptyCell.className = 'moovieapi-empty';
    emptyCell.textContent = 'Записи не найдены.';
    emptyRow.append(emptyCell);
    tbody.append(emptyRow);
    return;
  }
  for (const item of items) {
    tbody.append(createMoovieApiRow(item));
  }
}

/**
 * Создаёт одну строку таблицы для записи журнала ошибок MoovieAPI.
 * @param {object} item Объект записи журнала MoovieAPI.
 * @returns {HTMLTableRowElement} Строка таблицы с раскрываемыми details/stack.
 */
function createMoovieApiRow(item) {
  const row = document.createElement('tr');
  const createdAt = item.created_at
    ? new Date(item.created_at).toLocaleString('ru-RU', { hour12: false })
    : '—';
  const timeCell = createTextCell(createdAt);
  timeCell.className = 'moovieapi-time';

  const levelCell = document.createElement('td');
  const levelBadge = document.createElement('span');
  const level = item.level === 'warn' ? 'warn' : 'error';
  levelBadge.className = `status-badge ${level === 'warn' ? 'status-badge--warn' : 'status-badge--error'}`;
  levelBadge.textContent = level;
  levelCell.append(levelBadge);

  const scopeCell = createTextCell(item.scope || '—');
  const codeParts = [];
  if (item.code) codeParts.push(item.code);
  if (item.status !== undefined && item.status !== null && item.status !== '') codeParts.push(`HTTP ${item.status}`);
  const codeCell = createTextCell(codeParts.length > 0 ? codeParts.join(' · ') : '—');
  const requestParts = [];
  if (item.method) requestParts.push(item.method);
  if (item.path) requestParts.push(item.path);
  const requestCell = createTextCell(requestParts.length > 0 ? requestParts.join(' ') : '—');

  const messageCell = document.createElement('td');
  messageCell.className = 'moovieapi-message';
  const messageText = document.createElement('div');
  messageText.textContent = item.message || '';
  messageCell.append(messageText);
  appendMoovieApiExtraDetails(messageCell, item);

  row.append(timeCell, levelCell, scopeCell, codeCell, requestCell, messageCell);
  return row;
}

/**
 * Добавляет раскрывающийся блок details/stack к ячейке сообщения, если в записи есть дополнительные данные.
 * @param {HTMLTableCellElement} cell Ячейка сообщения.
 * @param {object} item Запись журнала MoovieAPI.
 * @returns {void} Добавляет элемент <details> при наличии details или stack.
 */
function appendMoovieApiExtraDetails(cell, item) {
  const hasDetails = item.details !== undefined && item.details !== null
    && (typeof item.details !== 'object' || Object.keys(item.details).length > 0);
  const hasStack = typeof item.stack === 'string' && item.stack.trim().length > 0;
  if (!hasDetails && !hasStack) return;

  const details = document.createElement('details');
  details.className = 'moovieapi-details';
  const summary = document.createElement('summary');
  summary.textContent = hasStack ? 'Подробности и стек' : 'Подробности';
  const pre = document.createElement('pre');
  const blocks = [];
  if (hasDetails) blocks.push(JSON.stringify(item.details, null, 2));
  if (hasStack) blocks.push(item.stack);
  pre.textContent = blocks.join('\n\n');
  details.append(summary, pre);
  cell.append(details);
}

/**
 * Обновляет текст диапазона и доступность кнопок пагинации журнала MoovieAPI.
 * @param {number} renderedCount Количество строк, показанных на текущей странице.
 * @returns {void} Синхронизирует кнопки «Назад» и «Вперёд».
 */
function renderMoovieApiPagination(renderedCount) {
  const limit = Number(document.querySelector('#moovieapi-limit-select').value) || 100;
  const info = document.querySelector('#moovieapi-page-info');
  if (moovieApiTotal === 0 || renderedCount === 0) {
    info.textContent = `Всего: ${moovieApiTotal}`;
  } else {
    const start = moovieApiOffset + 1;
    const end = moovieApiOffset + renderedCount;
    info.textContent = `Показано ${start}–${end} из ${moovieApiTotal}`;
  }
  document.querySelector('#moovieapi-prev-btn').disabled = moovieApiOffset <= 0;
  document.querySelector('#moovieapi-next-btn').disabled = moovieApiOffset + limit >= moovieApiTotal;
}

/**
 * Отправляет команду очистки логов MoovieAPI по текущему фильтру уровня.
 * @returns {Promise<void>} Завершается после очистки и перезагрузки списка.
 */
async function clearMoovieApiLogs() {
  const level = document.querySelector('#moovieapi-level-filter').value || 'all';
  const labels = {
    all: 'все записи журнала',
    error: 'все ошибки (error)',
    warn: 'все предупреждения (warn)',
  };
  if (!window.confirm(`Очистить ${labels[level] || level} в MoovieAPI?`)) return;

  const clearButton = document.querySelector('#moovieapi-clear-btn');
  const statusElement = document.querySelector('#moovieapi-status');
  const errorElement = document.querySelector('#moovieapi-error');
  clearButton.disabled = true;
  errorElement.hidden = true;
  statusElement.textContent = 'Очистка логов…';
  try {
    const result = await fetchAdminApi('/moovieapi-logs/clear', {
      method: 'POST',
      body: JSON.stringify({ level }),
    });
    moovieApiOffset = 0;
    const deleted = result?.deleted ?? 0;
    statusElement.textContent = `Очищено записей: ${deleted}`;
    await loadMoovieApiLogs();
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
    statusElement.textContent = '';
  } finally {
    clearButton.disabled = false;
  }
}

/**
 * Загружает полный реестр настроек приложения (Supabase > переменные окружения).
 * @param {boolean} [forceOverwrite=false] Перезаписывает несохранённые значения.
 * @returns {Promise<void>} Завершается после рендера групп настроек.
 */
async function loadAppSettings(forceOverwrite = false) {
  const statusElement = document.querySelector('#app-settings-status');
  const errorElement = document.querySelector('#app-settings-error');
  if (!forceOverwrite && dirtyAppSettingKeys.size > 0) return;
  try {
    const snapshot = await fetchAdminApi('/settings/app');
    appSettingsSnapshot = snapshot;
    if (forceOverwrite) dirtyAppSettingKeys.clear();
    errorElement.hidden = true;
    statusElement.textContent = '';
    renderAppSettings();
  } catch (error) {
    errorElement.textContent = error.message;
    errorElement.hidden = false;
  }
}

/**
 * Отрисовывает группы настроек приложения с фильтром поиска и индикацией источника значения.
 * @returns {void} Обновляет DOM внутри #app-settings-groups и #app-settings-bootstrap.
 */
function renderAppSettings() {
  const container = document.querySelector('#app-settings-groups');
  const bootstrapContainer = document.querySelector('#app-settings-bootstrap');
  if (!container || !appSettingsSnapshot) return;

  renderAppSettingsBootstrap(bootstrapContainer, appSettingsSnapshot.bootstrap);
  const query = (document.querySelector('#app-settings-search')?.value || '').trim().toLowerCase();
  const items = Array.isArray(appSettingsSnapshot.items) ? appSettingsSnapshot.items : [];
  const groups = Array.isArray(appSettingsSnapshot.groups) ? appSettingsSnapshot.groups : [];
  container.replaceChildren();

  for (const group of groups) {
    const groupItems = items.filter((item) => {
      if (item.groupId !== group.id) return false;
      if (!query) return true;
      const haystack = `${item.key} ${item.label} ${item.description}`.toLowerCase();
      return haystack.includes(query);
    });
    if (groupItems.length === 0) continue;

    const section = document.createElement('div');
    section.className = 'app-settings-group';
    const title = document.createElement('h4');
    title.textContent = group.title;
    const desc = document.createElement('p');
    desc.className = 'app-settings-group-desc';
    desc.textContent = group.description;
    section.append(title, desc);

    for (const item of groupItems) {
      section.append(createAppSettingRow(item));
    }
    container.append(section);
  }
}

/**
 * Отображает системные bootstrap-параметры, которые остаются только в окружении процесса.
 * @param {HTMLElement | null} container Контейнер плашек.
 * @param {{port?: number, nodeEnv?: string, databaseConfigured?: boolean} | undefined} bootstrap Сведения о запуске.
 * @returns {void} Обновляет плашки bootstrap-конфигурации.
 */
function renderAppSettingsBootstrap(container, bootstrap) {
  if (!container || !bootstrap) return;
  container.replaceChildren();
  const entries = [
    `DATABASE_URL: ${bootstrap.databaseConfigured ? 'подключён' : 'не задан'}`,
    `PORT: ${bootstrap.port ?? '—'}`,
    `NODE_ENV: ${bootstrap.nodeEnv || '—'}`,
  ];
  for (const text of entries) {
    const pill = document.createElement('span');
    pill.className = 'app-settings-pill';
    pill.textContent = text;
    container.append(pill);
  }
}

/**
 * Создаёт строку визуального редактора для одной настройки таблицы settings.
 * @param {object} item Описание и текущее значение настройки из GET /admin/api/settings/app.
 * @returns {HTMLDivElement} Элемент строки с подписью, контролом, бейджами и кнопкой сохранения.
 */
function createAppSettingRow(item) {
  const row = document.createElement('div');
  row.className = 'app-settings-row';
  row.dataset.settingKey = item.key;

  const meta = document.createElement('div');
  meta.className = 'app-settings-meta';
  const labelLine = document.createElement('div');
  labelLine.className = 'app-settings-label-line';
  const labelEl = document.createElement('strong');
  labelEl.textContent = item.label;
  const sourcePill = createSettingPill(formatSettingSourceLabel(item.source), `app-settings-pill--${item.source}`);
  const modePill = createSettingPill(formatApplyModeLabel(item.applyMode), `app-settings-pill--${item.applyMode}`);
  labelLine.append(labelEl, sourcePill, modePill);

  const keyEl = document.createElement('span');
  keyEl.className = 'app-settings-key';
  keyEl.textContent = `settings.${item.key}`;
  const descEl = document.createElement('span');
  descEl.className = 'app-settings-desc';
  descEl.textContent = item.description;
  meta.append(labelLine, keyEl, descEl);

  const controlWrap = document.createElement('div');
  controlWrap.className = 'app-settings-control';
  const rowStatus = document.createElement('span');
  rowStatus.className = 'app-settings-row-status';
  rowStatus.hidden = true;

  const input = buildSettingControlInput(item);
  const readValue = () => (item.type === 'boolean' ? Boolean(input.checked) : input.value);

  const markDirty = () => {
    dirtyAppSettingKeys.add(item.key);
    rowStatus.hidden = true;
  };
  input.addEventListener(item.type === 'boolean' || item.type === 'select' ? 'change' : 'input', markDirty);
  if (item.type !== 'boolean' && item.type !== 'select') {
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void saveSingleAppSetting(item.key, readValue(), saveButton, rowStatus);
      }
    });
  }
  controlWrap.append(input);

  if (item.type === 'secret') {
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'secondary';
    toggleBtn.textContent = 'Показать';
    toggleBtn.addEventListener('click', () => {
      const hidden = input.type === 'password';
      input.type = hidden ? 'text' : 'password';
      toggleBtn.textContent = hidden ? 'Скрыть' : 'Показать';
    });
    controlWrap.append(toggleBtn);
  }

  const actions = document.createElement('div');
  actions.className = 'app-settings-row-actions';
  const saveButton = document.createElement('button');
  saveButton.type = 'button';
  saveButton.textContent = 'Сохранить';
  saveButton.addEventListener('click', () => {
    void saveSingleAppSetting(item.key, readValue(), saveButton, rowStatus);
  });
  actions.append(saveButton);

  row.append(meta, controlWrap, actions, rowStatus);
  return row;
}

/**
 * Создаёт HTML-элемент ввода подходящего типа для одной настройки.
 * @param {object} item Описание настройки.
 * @returns {HTMLInputElement | HTMLSelectElement} Созданный элемент управления.
 */
function buildSettingControlInput(item) {
  if (item.type === 'select') {
    const select = document.createElement('select');
    for (const optionValue of item.options || []) {
      const option = document.createElement('option');
      option.value = optionValue;
      option.textContent = optionValue;
      if (String(item.value) === optionValue) option.selected = true;
      select.append(option);
    }
    return select;
  }

  const input = document.createElement('input');
  if (item.type === 'boolean') {
    input.type = 'checkbox';
    input.checked = Boolean(item.value);
    return input;
  }
  if (item.type === 'number') {
    input.type = 'number';
    if (item.min !== null) input.min = String(item.min);
    if (item.max !== null) input.max = String(item.max);
    if (item.step !== null) input.step = String(item.step);
  } else if (item.type === 'secret') {
    input.type = 'password';
    input.autocomplete = 'new-password';
  } else if (item.type === 'url') {
    input.type = 'url';
  } else {
    input.type = 'text';
  }
  input.value = item.value === null || item.value === undefined ? '' : String(item.value);
  input.placeholder = item.placeholder || '';
  input.spellcheck = false;
  return input;
}

/**
 * Создаёт компактный цветной бейдж источника или режима применения настройки.
 * @param {string} text Текст бейджа.
 * @param {string} modifier Дополнительный CSS-класс.
 * @returns {HTMLSpanElement} Готовый элемент бейджа.
 */
function createSettingPill(text, modifier) {
  const pill = document.createElement('span');
  pill.className = `app-settings-pill ${modifier || ''}`.trim();
  pill.textContent = text;
  return pill;
}

/**
 * Переводит машинный код источника настройки в понятную подпись.
 * @param {string} source Источник: 'database' | 'env' | 'default'.
 * @returns {string} Подпись для бейджа.
 */
function formatSettingSourceLabel(source) {
  if (source === 'database') return 'Supabase';
  if (source === 'env') return 'ENV';
  return 'default';
}

/**
 * Переводит режим применения настройки в короткую подпись.
 * @param {string} applyMode Режим: 'live' | 'reconnect' | 'restart'.
 * @returns {string} Подпись для бейджа.
 */
function formatApplyModeLabel(applyMode) {
  if (applyMode === 'reconnect') return 'переподключить бота';
  if (applyMode === 'restart') return 'перезапуск';
  return 'сразу';
}

/**
 * Сохраняет одну настройку в таблицу settings через PUT /admin/api/settings/app.
 * @param {string} key Ключ настройки.
 * @param {string | number | boolean} value Новое значение из UI.
 * @param {HTMLButtonElement} saveButton Кнопка «Сохранить» этой строки.
 * @param {HTMLElement} rowStatus Элемент статуса этой строки.
 * @returns {Promise<void>} Завершается после ответа сервера.
 */
async function saveSingleAppSetting(key, value, saveButton, rowStatus) {
  saveButton.disabled = true;
  rowStatus.hidden = false;
  rowStatus.className = 'app-settings-row-status';
  rowStatus.textContent = 'Сохранение…';
  try {
    const result = await fetchAdminApi('/settings/app', {
      method: 'PUT',
      body: JSON.stringify({ settings: { [key]: value } }),
    });
    appSettingsSnapshot = {
      groups: result.groups,
      items: result.items,
      bootstrap: result.bootstrap,
    };
    dirtyAppSettingKeys.delete(key);
    rowStatus.textContent = 'Сохранено в Supabase';
    const updatedItem = (result.items || []).find((entry) => entry.key === key);
    if (updatedItem) {
      const row = document.querySelector(`[data-setting-key="${CSS.escape(key)}"]`);
      const sourceBadge = row?.querySelector('.app-settings-pill--database, .app-settings-pill--env, .app-settings-pill--default');
      if (sourceBadge) {
        sourceBadge.className = 'app-settings-pill app-settings-pill--database';
        sourceBadge.textContent = 'Supabase';
      }
      if (key === 'min_admin_rank') {
        renderMinAdminRankSettings({ minAdminRank: updatedItem.value, source: 'database' }, true);
      }
    }
  } catch (error) {
    rowStatus.className = 'app-settings-row-status app-settings-row-status--error';
    rowStatus.textContent = error.message;
  } finally {
    saveButton.disabled = false;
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
