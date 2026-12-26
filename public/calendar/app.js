// public/calendar/app.js — календарь, Socket.IO CRUD и авторизация через CyTube PM.
// Общается с connector либо защищённым admin API; не исполняет HTML из событий.

const AUTH_WAIT_MS = 55_000;
const WRITE_ACK_TIMEOUT_MS = 12_000;
// Повторная синхронизация часов выполняется раз в 60 секунд; значение задано в миллисекундах.
const CLOCK_SYNC_INTERVAL_MS = 60_000;
// Шаг поля datetime-local в форме — 1 минута; используется для округления серверного времени к началу текущей минуты.
const MINUTE_MS = 60_000;
const DEFAULT_EVENT_DURATION_MS = 60 * 60 * 1000;
const CALENDAR_SLOT_MS = 15 * 60 * 1000;
// Отступ начальной прокрутки: текущее время сервера попадает примерно на треть видимой сетки; единица — минуты.
const INITIAL_SCROLL_LEAD_MINUTES = 60;
// Минимальная высота события в полном календаре, чтобы одна строка текста не обрезалась; единица — px.
const FULL_EVENT_MIN_HEIGHT_PX = 26;
// Порог однострочного отображения события (время и название в ряд); две строки требуют ~40px; единица — px.
const FULL_EVENT_SHORT_HEIGHT_PX = 40;
// Штатная минимальная высота FullCalendar для компактной недели, чтобы не менять её раскладку; единица — px.
const COMPACT_EVENT_MIN_HEIGHT_PX = 15;
// Ширина скользящей недели в компактном и полном календаре от текущей даты; единица — дни.
const ROLLING_WEEK_DAYS = 7;
// Длительность плавной прокрутки слайдера малого календаря при сдвиге недели; единица — миллисекунды.
const COMPACT_SLIDE_DURATION_MS = 360;
// Запас времени сверх анимации слайдера на случай пропуска transitionend в фоновой вкладке; единица — миллисекунды.
const COMPACT_SLIDE_CLEANUP_BUFFER_MS = 60;
// Порог минимального ранга для редактирования по умолчанию; сервер уточняет значение через config.
const DEFAULT_MIN_CREATE_RANK = 1.5;
// Минимальный ранг пользователя CyTube по умолчанию для кнопки «Админ»; сервер уточняет значение через config/settings.
const DEFAULT_MIN_ADMIN_RANK = 3;
// Максимум отображаемых жанров в шапке Кинопоиска (одна строка с overflow: hidden).
const MAX_KINOPOISK_GENRES = 5;
// Максимум стран и режиссёров в компактной строке метаданных шапки Кинопоиска.
const MAX_KINOPOISK_COUNTRIES = 3;
const MAX_KINOPOISK_DIRECTORS = 2;
// Пороги цветовой индикации оценок Кинопоиска и IMDb (зелёный >= 7.0, жёлтый >= 5.0).
const RATING_HIGH_THRESHOLD = 7;
const RATING_MID_THRESHOLD = 5;
const SVG_NS = 'http://www.w3.org/2000/svg';
const isAdminCalendar = /^\/admin\/calendar\/?$/.test(window.location.pathname);
const isEmbeddedCalendar = new URLSearchParams(window.location.search).has('embed');
const initialCompactMode = !isAdminCalendar && new URLSearchParams(window.location.search).get('view') !== 'full';
const EVENT_STATUS_LABELS = {
  scheduled: 'Запланировано',
  processing: 'Выполняется',
  command_sent: 'Команда отправлена',
  completed: 'Выполнено',
  watched: 'Смотрели',
  failed: 'Ошибка выполнения',
  missed: 'Пропущено',
};
const FULL_HEADER_TOOLBAR = {
  left: 'prev,today,next',
  center: 'dayGridMonth,timeGridWeek,timeGridDay',
  right: 'createEvent',
};
const adminApiBase = isAdminCalendar
    ? '/admin/api'
    : '';
const state = {
  socket: null,
  calendar: null,
  actor: null,
  minCreateRank: DEFAULT_MIN_CREATE_RANK,
  minAdminRank: DEFAULT_MIN_ADMIN_RANK,
  cytubeOrigin: null,
  posterSettings: { showChipPosters: true, showDialogPosters: true },
  placeholderSettings: { skipPlaceholder: true },
  isPlaceholderStateLoaded: false,
  isTogglingPlaceholderSkip: false,
  events: new Map(),
  kinopoiskInfoCache: new Map(),
  botOnline: false,
  pendingAuthorization: null,
  selectedEvent: null,
  eventDialogOpenSeq: 0,
  isSaving: false,
  isCompactMode: initialCompactMode,
  canOpenAdmin: false,
  compactSlide: null,
  adminApiBase,
  serverClockOffsetMs: 0,
  isClockSynchronized: false,
};

const statusElement = document.querySelector('#calendar-status');
const botStatusElement = document.querySelector('#bot-status');
const calendarStage = document.querySelector('.calendar-stage');
const compactPrevWeekButton = document.querySelector('#compact-prev-week');
const compactNextWeekButton = document.querySelector('#compact-next-week');
// Ссылка на кнопку раскрытия хранится вне DOM-запросов: при сдвиге недели FullCalendar пересоздаёт ячейки шапки
// и отсоединяет вложенную кнопку от document; повторный querySelector вернул бы null и сорвал раскрытие календаря.
const expandCalendarButton = document.querySelector('#expand-calendar');
// Элементы правого блока тулбара переносятся внутрь .fc-header-toolbar и возвращаются в скрытый док в компактном режиме.
const calendarToolbarDock = document.querySelector('#calendar-toolbar-dock');
const youtubeFilterLabel = document.querySelector('.youtube-filter');
const showYouTubeCheckbox = document.querySelector('#show-youtube');
const mineFilterLabel = document.querySelector('.mine-filter');
const mineOnlyCheckbox = document.querySelector('#mine-only');
const openAdminButton = document.querySelector('#open-admin');
const collapseCalendarButton = document.querySelector('#collapse-calendar');
const collapseCalendarBottomButton = document.querySelector('#collapse-calendar-bottom');
const adminFrameOverlay = document.querySelector('#admin-frame-overlay');
const adminFrame = document.querySelector('#admin-frame');
const closeAdminFrameButton = document.querySelector('#close-admin-frame');
const calendarDialog = document.querySelector('#event-dialog');
const compactEventDialog = document.querySelector('#compact-event-dialog');
const compactEventTime = document.querySelector('#compact-event-time');
const compactEventText = document.querySelector('#compact-event-text');
const eventErrorPanel = document.querySelector('#event-error-panel');
const eventErrorPanelText = document.querySelector('#event-error-panel-text');
const eventForm = document.querySelector('#event-form');
const eventError = document.querySelector('#event-error');
const eventFormHeader = document.querySelector('#event-form-header');
const eventKpSection = document.querySelector('#event-kp-section');
const eventKpHeroBg = document.querySelector('#event-kp-hero-bg');
const eventKpHeroBgBlur = document.querySelector('#event-kp-hero-bg-blur');
const eventKpHero = document.querySelector('#event-kp-hero');
const eventKpPoster = document.querySelector('#event-kp-poster');
const eventKpLogo = document.querySelector('#event-kp-logo');
const eventKpTitle = document.querySelector('#event-kp-title');
const eventKpOriginalTitle = document.querySelector('#event-kp-original-title');
const eventKpMeta = document.querySelector('#event-kp-meta');
const eventKpDirector = document.querySelector('#event-kp-director');
const eventKpRatings = document.querySelector('#event-kp-ratings');
const eventKpSummary = document.querySelector('#event-kp-summary');
const eventKpGenres = document.querySelector('#event-kp-genres');
const eventKpShortDescription = document.querySelector('#event-kp-short-description');
const eventKpAboutToggle = document.querySelector('#event-kp-about-toggle');
const eventKpAboutPanel = document.querySelector('#event-kp-about-panel');
const eventKpDescription = document.querySelector('#event-kp-description');
const eventKpCastSection = document.querySelector('#event-kp-cast-section');
const eventKpCastList = document.querySelector('#event-kp-cast-list');
const eventKpAwardsSection = document.querySelector('#event-kp-awards-section');
const eventKpAwardsHeading = document.querySelector('#event-kp-awards-heading');
const eventKpAwardsList = document.querySelector('#event-kp-awards-list');
const eventKpFactsSection = document.querySelector('#event-kp-facts-section');
const eventKpFactsToggle = document.querySelector('#event-kp-facts-toggle');
const eventKpFactsHeading = document.querySelector('#event-kp-facts-heading');
const eventKpFactsList = document.querySelector('#event-kp-facts-list');

/**
 * Настраивает календарь, подключение и форму события.
 * @returns {Promise<void>} Завершается после настройки календаря и подключения.
 * @throws {Error} Может отклонить Promise, если создание календаря или подключение выбрасывает ошибку.
 */
async function initializeCalendarPage() {
  document.body.classList.toggle('embedded', isEmbeddedCalendar);
  setCalendarStatus('');
  registerCalendarControls();
  try {
    await synchronizeServerClock();
  } catch (error) {
    setCalendarStatus(`Не удалось синхронизировать часы с сервером; календарь доступен только для чтения: ${error.message}`);
  }
  createCalendar();
  updateCalendarEditingState();
  window.setInterval(() => {
    void synchronizeServerClock().catch((error) => {
      setCalendarStatus(`Не удалось обновить время сервера; используется последнее измерение: ${error.message}`);
    });
  }, CLOCK_SYNC_INTERVAL_MS);
  if (isAdminCalendar) {
    void loadAdminCalendar();
    return;
  }
  connectCalendarSocket();
}

/**
 * Регистрирует действия панели и формы события.
 * @returns {void} Подключает обработчики кнопок и полей.
 */
function registerCalendarControls() {
  compactPrevWeekButton.addEventListener('click', () => shiftCompactCalendar(-ROLLING_WEEK_DAYS));
  compactNextWeekButton.addEventListener('click', () => shiftCompactCalendar(ROLLING_WEEK_DAYS));
  expandCalendarButton.addEventListener('click', () => setCompactMode(false));
  openAdminButton?.addEventListener('click', openAdminFrame);
  closeAdminFrameButton?.addEventListener('click', closeAdminFrame);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && adminFrameOverlay && !adminFrameOverlay.hidden) {
      closeAdminFrame();
    }
  });
  collapseCalendarButton.addEventListener('click', handleCollapseCalendarClick);
  collapseCalendarBottomButton.addEventListener('click', handleCollapseCalendarClick);
  document.querySelector('#calendar').addEventListener('click', handleCompactCalendarClick);
  window.addEventListener('resize', () => {
    if (state.compactSlide) finishCompactSlide();
    if (state.isCompactMode) notifyParentCalendarMode(true);
  });
  document.querySelector('#close-compact-dialog').addEventListener('click', () => compactEventDialog.close());
  compactEventDialog.addEventListener('click', (event) => {
    if (event.target === compactEventDialog) compactEventDialog.close();
  });
  document.querySelector('#close-dialog').addEventListener('click', () => calendarDialog.close());
  document.querySelector('#close-event-dialog').addEventListener('click', () => calendarDialog.close());
  let isEventDialogBackdropPress = false;
  calendarDialog.addEventListener('pointerdown', (event) => {
    isEventDialogBackdropPress = event.target === calendarDialog;
  });
  calendarDialog.addEventListener('click', (event) => {
    if (isEventDialogBackdropPress && event.target === calendarDialog) {
      calendarDialog.close();
    }
    isEventDialogBackdropPress = false;
  });
  calendarDialog.addEventListener('close', () => {
    state.eventDialogOpenSeq += 1;
    clearEventKinopoiskView();
  });
  eventKpHeroBg.addEventListener('error', handleEventKinopoiskHeroBgError);
  eventKpPoster.addEventListener('error', () => {
    eventKpPoster.hidden = true;
  });
  eventKpLogo.addEventListener('error', () => {
    eventKpLogo.hidden = true;
    eventKpTitle.hidden = false;
  });
  eventKpAboutToggle.addEventListener('click', toggleEventKinopoiskAbout);
  eventKpFactsToggle.addEventListener('click', toggleEventKinopoiskFacts);
  document.querySelector('#event-action').addEventListener('click', () => void performSelectedEventAction());
  document.querySelector('#event-error-action').addEventListener('click', openSelectedEventError);
  document.querySelector('#event-skip-current').addEventListener('change', updateSkipWarning);
  document.querySelector('#event-kind').addEventListener('change', () => updateEventKindFields());
  document.querySelector('#event-media-url').addEventListener('input', () => syncEventDialogHeader());
  document.querySelector('#event-title').addEventListener('input', () => syncEventDialogHeader());
  showYouTubeCheckbox.addEventListener('change', applyCalendarFilters);
  mineOnlyCheckbox.addEventListener('change', applyCalendarFilters);
  if (isAdminCalendar) {
    window.addEventListener('message', handleAdminPosterSettingsMessage);
  } else if (isEmbeddedCalendar) {
    window.addEventListener('message', handleRoomBridgeMessage);
    requestParentAdminAccess();
  } else {
    syncAdminAccessState();
  }
  eventForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void saveFormEvent();
  });
}

/**
 * Создаёт FullCalendar с портом Vibey, русской локалью и сеткой демо.
 * @returns {void} Создаёт и отображает календарь.
 */
function createCalendar() {
  document.documentElement.classList.add('dark');
  document.querySelector('#calendar').classList.add('vibey-demo');
  applyCompactModeClasses();
  const plugins = [
    FullCalendar.Interaction.default,
    FullCalendar.DayGrid.default,
    FullCalendar.TimeGrid.default,
    FullCalendar.List.default,
  ];
  state.calendar = new FullCalendar.Calendar(document.querySelector('#calendar'), {
    plugins,
    themeSystem: 'standard',
    locale: 'ru',
    firstDay: 1,
    initialView: state.isCompactMode ? 'compactWeek' : 'timeGridWeek',
    views: {
      // Скользящее 7-дневное окно без привязки к понедельнику: текущая дата всегда в крайней левой колонке,
      // при этом firstDay: 1 сохраняет привычный порядок дней в представлении месяца (dayGridMonth).
      timeGridWeek: {
        type: 'timeGrid',
        duration: { days: ROLLING_WEEK_DAYS },
        buttonText: 'Неделя',
      },
      compactWeek: {
        type: 'timeGrid',
        duration: { days: ROLLING_WEEK_DAYS },
        slotDuration: '04:00:00',
        slotLabelInterval: '04:00:00',
        slotLabelFormat: {
          hour: '2-digit',
          hour12: false,
        },
        displayEventTime: true,
        displayEventEnd: false,
        nowIndicator: true,
        eventMinHeight: COMPACT_EVENT_MIN_HEIGHT_PX,
      },
    },
    slotLabelFormat: {
      hour: '2-digit',
      hour12: false,
    },
    slotLabelInterval: '01:00:00',
    eventTimeFormat: {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    },
    displayEventEnd: false,
    headerToolbar: state.isCompactMode ? false : FULL_HEADER_TOOLBAR,
    customButtons: {
      createEvent: {
        text: 'Добавить',
        click: () => openEventForm(null),
      },
    },
    slotDuration: '01:00:00',
    snapDuration: '00:15:00',
    eventMinHeight: FULL_EVENT_MIN_HEIGHT_PX,
    eventShortHeight: FULL_EVENT_SHORT_HEIGHT_PX,
    scrollTime: resolveInitialScrollTime(),
    allDaySlot: false,
    nowIndicator: true,
    height: state.isCompactMode ? 'auto' : '100%',
    stickyHeaderDates: true,
    selectable: !state.isCompactMode,
    editable: !state.isCompactMode,
    eventDurationEditable: !state.isCompactMode,
    now: getServerNow,
    timeZone: 'local',
    // Явно сохраняет прежнее поведение: слот можно выбрать поверх события; missed не занимает интервал.
    selectOverlap: true,
    selectAllow: (selection) => !state.isCompactMode
        && canEditCalendar()
        && selection.start.getTime() >= getServerNow().getTime(),
    /**
     * Разрешает перенос только scheduled и проверяет готовность бота и времени.
     * @param {object} dropInfo Данные перемещения события от FullCalendar.
     * @param {import('@fullcalendar/core').EventApi} draggedEvent Перемещаемое событие.
     * @returns {boolean} Признак допустимости переноса по состоянию бота и времени.
     */
    eventAllow: (dropInfo, draggedEvent) => !state.isCompactMode
        && draggedEvent.extendedProps.status === 'scheduled'
        && canEditCalendar()
        && dropInfo.start.getTime() >= getServerNow().getTime(),
    select: (selection) => openEventForm(null, selection.start, selection.end),
    eventClick: (clickInfo) => handleCalendarEventClick(clickInfo.event.extendedProps.source),
    eventDrop: (changeInfo) => void saveChangedTime(changeInfo.event, changeInfo.revert),
    eventResize: (changeInfo) => void saveChangedTime(changeInfo.event, changeInfo.revert),
    dayHeaderContent: renderDayHeaderContent,
    eventContent: renderEventContent,
    eventDidMount: (mountInfo) => applyEventChipAppearance(
      mountInfo.el,
      mountInfo.event.extendedProps.source,
      mountInfo.view.type,
    ),
    datesSet: updateVibeyDateBadge,
  });
  state.calendar.render();
  mountCompactExpandButton();
  mountFullToolbarControls();
  notifyParentCalendarMode(state.isCompactMode);
}

/**
 * Переключает календарь между компактным видом недели и полным режимом редактирования.
 * При раскрытии компактного вида запускает проверку прав через challenge.
 * @param {boolean} compact Признак включения компактного вида.
 * @returns {void} Обновляет представление FullCalendar, кнопки, размер встроенного iframe и инициирует авторизацию при раскрытии.
 */
function setCompactMode(compact) {
  if (isAdminCalendar) return;
  if (state.compactSlide) finishCompactSlide();
  const wasCompact = state.isCompactMode;
  state.isCompactMode = Boolean(compact);
  if (!state.isCompactMode && compactEventDialog.open) {
    compactEventDialog.close();
  }
  if (state.isCompactMode) {
    closeAdminFrame();
  }
  mountCompactExpandButton();
  mountFullToolbarControls();
  applyCompactModeClasses();
  if (state.calendar) {
    state.calendar.setOption('headerToolbar', state.isCompactMode ? false : FULL_HEADER_TOOLBAR);
    state.calendar.setOption('height', state.isCompactMode ? 'auto' : '100%');
    state.calendar.changeView(state.isCompactMode ? 'compactWeek' : 'timeGridWeek', getServerNow());
    if (!state.isCompactMode) {
      state.calendar.scrollToTime(resolveInitialScrollTime());
    }
    state.calendar.updateSize();
  }
  mountCompactExpandButton();
  mountFullToolbarControls();
  updateCalendarEditingState();
  if (state.calendar && state.events.size > 0) {
    rerenderCalendarEvents();
  } else {
    applyCalendarFilters();
  }
  notifyParentCalendarMode(state.isCompactMode);
  if (wasCompact && !state.isCompactMode) {
    requestExpandAuthorization();
    if (isEmbeddedCalendar) {
      requestParentAdminAccess();
    }
  }
}

/**
 * Запускает проверку прав через challenge при раскрытии компактного календаря.
 * @returns {void} Инициирует auth-flow в фоне и выводит ошибку статуса при отказе.
 */
function requestExpandAuthorization() {
  // Без подключённого сокета и готового бота challenge не сможет быть подтверждён через PM и зависнет до таймаута.
  if (!state.socket?.connected || !state.botOnline) return;
  void requestAuthorization().catch((error) => {
    setCalendarStatus(error.message);
  });
}

/**
 * Размещает кнопку раскрытия в правом верхнем углу компактного календаря либо возвращает её в контейнер.
 * @returns {void} Монтирует кнопку поверх слайдера во время прокрутки, в ячейку последнего дня в покое или в контейнер.
 */
function mountCompactExpandButton() {
  if (!expandCalendarButton || !calendarStage) return;
  if (!state.isCompactMode) {
    if (expandCalendarButton.parentElement !== calendarStage) calendarStage.append(expandCalendarButton);
    return;
  }
  // Во время анимации слайдера держим кнопку в корне #calendar поверх маски, иначе она попадёт в DOM-клоны
  // кадров недели и одновременно обрежется clip-path живого представления.
  if (state.compactSlide) {
    const calendarElement = document.querySelector('#calendar');
    if (calendarElement && expandCalendarButton.parentElement !== calendarElement) {
      calendarElement.append(expandCalendarButton);
    }
    return;
  }
  const headerCells = document.querySelectorAll('#calendar .fc-view-harness .fc-scrollgrid-section-header .fc-col-header-cell');
  const lastDayCell = headerCells[headerCells.length - 1];
  const cornerContainer = lastDayCell?.querySelector('.fc-scrollgrid-sync-inner') || lastDayCell;
  if (cornerContainer && expandCalendarButton.parentElement !== cornerContainer) {
    cornerContainer.append(expandCalendarButton);
  }
}

/**
 * Размещает фильтры и кнопки в правом блоке тулбара FullCalendar и помечает кнопку месяца как calendar-mode.
 * @returns {void} Переносит элементы в .fc-header-toolbar в полном режиме либо возвращает их в скрытый док в компактном.
 */
function mountFullToolbarControls() {
  if (!calendarToolbarDock || !youtubeFilterLabel || !mineFilterLabel || !collapseCalendarButton) return;
  if (state.isCompactMode) {
    if (youtubeFilterLabel.parentElement !== calendarToolbarDock) calendarToolbarDock.append(youtubeFilterLabel);
    if (mineFilterLabel.parentElement !== calendarToolbarDock) calendarToolbarDock.append(mineFilterLabel);
    if (openAdminButton && openAdminButton.parentElement !== calendarToolbarDock) {
      calendarToolbarDock.append(openAdminButton);
    }
    if (collapseCalendarButton.parentElement !== calendarToolbarDock) calendarToolbarDock.append(collapseCalendarButton);
    return;
  }
  const headerToolbar = document.querySelector('#calendar .fc-header-toolbar');
  if (!headerToolbar) return;
  const dayGridMonthButton = headerToolbar.querySelector('.fc-dayGridMonth-button');
  if (dayGridMonthButton) {
    dayGridMonthButton.classList.add('calendar-mode');
    dayGridMonthButton.dataset.calendarMode = 'true';
  }
  const chunks = headerToolbar.querySelectorAll('.fc-toolbar-chunk');
  const rightChunk = chunks[chunks.length - 1];
  if (!rightChunk) return;
  const createEventButton = rightChunk.querySelector('.fc-createEvent-button');
  if (createEventButton) {
    rightChunk.insertBefore(youtubeFilterLabel, createEventButton);
    rightChunk.insertBefore(mineFilterLabel, createEventButton);
    if (openAdminButton) {
      createEventButton.after(openAdminButton, collapseCalendarButton);
    } else {
      createEventButton.after(collapseCalendarButton);
    }
    return;
  }
  if (openAdminButton) {
    rightChunk.append(youtubeFilterLabel, mineFilterLabel, openAdminButton, collapseCalendarButton);
  } else {
    rightChunk.append(youtubeFilterLabel, mineFilterLabel, collapseCalendarButton);
  }
}

/**
 * Синхронизирует CSS-классы и видимость элементов управления компактного и полного режимов.
 * @returns {void} Обновляет классы body/#calendar, стрелки сдвига недели и кнопки переключения режима.
 */
function applyCompactModeClasses() {
  document.body.classList.toggle('compact-mode', state.isCompactMode);
  document.querySelector('#calendar').classList.toggle('vibey-compact', state.isCompactMode);
  compactPrevWeekButton.hidden = !state.isCompactMode;
  compactNextWeekButton.hidden = !state.isCompactMode;
  expandCalendarButton.hidden = !state.isCompactMode;
  const shouldHideCollapse = state.isCompactMode || isAdminCalendar;
  collapseCalendarButton.hidden = shouldHideCollapse;
  collapseCalendarBottomButton.hidden = shouldHideCollapse;
  syncAdminAccessState();
}

/**
 * Разбирает список имён пользователей из строки (через запятую), массива или Set в нижний регистр.
 * @param {unknown} rawUsers Значение глобальной переменной sheduler_contrebutors.
 * @returns {Set<string> | null} Непустое множество имён в нижнем регистре либо null.
 */
function parseContributorNames(rawUsers) {
  if (rawUsers == null) return null;
  const items = typeof rawUsers === 'string'
      ? rawUsers.split(',')
      : (Array.isArray(rawUsers) || rawUsers instanceof Set ? Array.from(rawUsers) : []);
  const names = new Set();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const normalized = item.trim().toLowerCase();
    if (normalized) names.add(normalized);
  }
  return names.size > 0 ? names : null;
}

/**
 * Проверяет доступ к кнопке «Админ» по рангу (>= minAdminRank) или глобальной переменной sheduler_contrebutors (вне iframe CyTube).
 * @returns {boolean} True, если ранг пользователя >= state.minAdminRank либо его имя указано в sheduler_contrebutors.
 */
function resolveLocalAdminAccess() {
  if (isAdminCalendar) return false;
  const userRank = typeof window.CLIENT?.rank === 'number'
      ? window.CLIENT.rank
      : (typeof state.actor?.rank === 'number' ? state.actor.rank : null);
  if (userRank !== null && userRank >= state.minAdminRank) return true;
  /* global sheduler_contrebutors */
  const rawContributors = typeof window.sheduler_contrebutors !== 'undefined'
      ? window.sheduler_contrebutors
      : (typeof sheduler_contrebutors !== 'undefined' ? sheduler_contrebutors : null);
  const contributors = parseContributorNames(rawContributors);
  if (!contributors) return false;
  const rawUserName = typeof window.CLIENT?.name === 'string'
      ? window.CLIENT.name
      : (typeof state.actor?.username === 'string' ? state.actor.username : '');
  const normalizedUser = rawUserName.trim().toLowerCase();
  return Boolean(normalizedUser) && contributors.has(normalizedUser);
}

/**
 * Синхронизирует видимость кнопки «Админ» и закрывает оверлей при потере доступа.
 * @returns {void} Обновляет hidden кнопки #open-admin и при необходимости закрывает фрейм /admin.
 */
function syncAdminAccessState() {
  if (!isEmbeddedCalendar) {
    state.canOpenAdmin = resolveLocalAdminAccess();
  }
  const shouldShowAdmin = !state.isCompactMode && !isAdminCalendar && state.canOpenAdmin;
  if (openAdminButton) {
    openAdminButton.hidden = !shouldShowAdmin;
  }
  if (!shouldShowAdmin && adminFrameOverlay && !adminFrameOverlay.hidden) {
    closeAdminFrame();
  }
}

/**
 * Запрашивает у родительской страницы CyTube проверку текущего пользователя по рангу и sheduler_contrebutors.
 * @returns {void} Отправляет postMessage родительскому окну комнаты, если известен его origin.
 */
function requestParentAdminAccess() {
  if (isAdminCalendar) return;
  const parentOrigin = resolveEmbeddedParentOrigin();
  if (!parentOrigin) return;
  window.parent.postMessage({ type: 'request-admin-access' }, parentOrigin);
}

/**
 * Применяет обновлённый минимальный ранг для кнопки «Админ» и синхронизирует его с родительским loader.
 * @param {number | undefined} nextMinAdminRank Новое значение min_admin_rank с сервера.
 * @returns {void} Обновляет state.minAdminRank, уведомляет родительское окно и пересчитывает видимость кнопки.
 */
function applyMinAdminRank(nextMinAdminRank) {
  if (typeof nextMinAdminRank !== 'number' || !Number.isFinite(nextMinAdminRank)) return;
  state.minAdminRank = nextMinAdminRank;
  if (isEmbeddedCalendar && !isAdminCalendar) {
    const parentOrigin = resolveEmbeddedParentOrigin();
    if (parentOrigin) {
      window.parent.postMessage({ type: 'admin-rank-setting', minAdminRank: nextMinAdminRank }, parentOrigin);
    }
  }
  syncAdminAccessState();
}

/**
 * Открывает оверлей с фреймом /admin поверх раскрытого календаря.
 * @returns {void} Загружает /admin во фрейм и переводит фокус на кнопку закрытия.
 */
function openAdminFrame() {
  if (isAdminCalendar || state.isCompactMode || !state.canOpenAdmin) return;
  if (!adminFrameOverlay || !adminFrame) return;
  adminFrame.src = '/admin';
  adminFrameOverlay.hidden = false;
  closeAdminFrameButton?.focus();
}

/**
 * Закрывает оверлей админки и выгружает фрейм /admin, чтобы остановить его фоновые запросы.
 * @returns {void} Скрывает оверлей и возвращает фокус кнопке «Админ».
 */
function closeAdminFrame() {
  if (!adminFrameOverlay || adminFrameOverlay.hidden) return;
  adminFrameOverlay.hidden = true;
  if (adminFrame) {
    adminFrame.src = 'about:blank';
  }
  if (openAdminButton && !openAdminButton.hidden) {
    openAdminButton.focus();
  }
}

/**
 * Сворачивает полный календарь в компактный недельный режим.
 * @param {MouseEvent} event DOM-событие клика по кнопке сворачивания.
 * @returns {void} Переключает режим без всплытия клика на контейнер календаря.
 */
function handleCollapseCalendarClick(event) {
  event.stopPropagation();
  setCompactMode(true);
}

/**
 * Геометрия сетки малого календаря для расчёта окна слайдера без оси времени.
 * @typedef {Object} CompactSliderGeometry
 * @property {number} calendarWidth Полная ширина контейнера #calendar в пикселях.
 * @property {number} axisOffset Ширина левой оси часов от левого края #calendar в пикселях.
 * @property {number} daysWidth Ширина полотна из семи колонок дней в пикселях.
 */

/**
 * Активная сессия плавной горизонтальной прокрутки недель в малом календаре.
 * @typedef {Object} CompactSlideSession
 * @property {HTMLElement} calendarElement Корневой контейнер #calendar.
 * @property {HTMLElement} viewport Неподвижное окно-маска области дней поверх живого представления.
 * @property {HTMLElement} track Движущаяся лента с карточками-слепками недель.
 * @property {Array<HTMLElement>} panes Упорядоченные карточки недель внутри ленты слева направо.
 * @property {number} targetIndex Индекс карточки в panes, к которой сейчас движется лента.
 * @property {number} calendarWidth Полная ширина контейнера #calendar в пикселях.
 * @property {number} axisOffset Ширина левой оси часов в пикселях.
 * @property {number} daysWidth Ширина области семи колонок дней в пикселях.
 * @property {number} cleanupTimerId Идентификатор страховочного таймера очистки оверлея.
 */

// Конвейер плавной прокрутки малого календаря:
// 1. shouldAnimateCompactSlide — проверить системное предпочтение анимации.
// 2. measureCompactSliderGeometry — измерить ширину оси часов и полотна семи дней.
// 3. pinExpandButtonToCalendar — вынести кнопку раскрытия поверх слайдера до клонирования.
// 4. createCompactWeekPane / createCompactSliderSession — снять слепок текущей недели и открыть ленту.
// 5. incrementDate + createCompactWeekPane — переключить дату FullCalendar и снять слепок новой недели.
// 6. stepCompactSliderSession — расширить или развернуть ленту без рывка при повторных кликах.
// 7. animateCompactSliderTrack -> finishCompactSlide — плавно прокрутить ленту и убрать маску.

/**
 * Плавно прокручивает видимый диапазон компактного календаря как ленточный слайдер на заданное число дней.
 * @param {number} dayOffset Смещение диапазона в днях (отрицательное — влево/назад, положительное — вправо/вперёд).
 * @returns {void} Переключает даты FullCalendar и анимирует горизонтальное скольжение колонок недели.
 */
function shiftCompactCalendar(dayOffset) {
  if (!state.isCompactMode || !state.calendar || !dayOffset) return;
  const calendarElement = document.querySelector('#calendar');
  if (!calendarElement || !shouldAnimateCompactSlide()) {
    applyInstantCompactShift(dayOffset);
    return;
  }
  const geometry = state.compactSlide || measureCompactSliderGeometry(calendarElement);
  if (!geometry) {
    applyInstantCompactShift(dayOffset);
    return;
  }
  if (!state.compactSlide) {
    const liveViewBefore = calendarElement.querySelector('.fc-view-harness > .fc-view');
    if (!liveViewBefore) {
      applyInstantCompactShift(dayOffset);
      return;
    }
    pinExpandButtonToCalendar(calendarElement);
    const beforePane = createCompactWeekPane(liveViewBefore, geometry);
    state.compactSlide = createCompactSliderSession(calendarElement, geometry, beforePane);
  }
  const session = state.compactSlide;
  const currentTranslateX = readTrackTranslateX(session.track);
  state.calendar.incrementDate({ days: dayOffset });
  const liveViewAfter = calendarElement.querySelector('.fc-view-harness > .fc-view');
  if (!liveViewAfter) {
    finishCompactSlide();
    return;
  }
  const nextPane = createCompactWeekPane(liveViewAfter, session);
  const direction = dayOffset > 0 ? 1 : -1;
  const transitionRange = stepCompactSliderSession(session, direction, nextPane, currentTranslateX);
  animateCompactSliderTrack(session, transitionRange.startTranslateX, transitionRange.targetTranslateX);
}

/**
 * Проверяет, разрешена ли плавная анимация слайдера настройками доступности браузера.
 * @returns {boolean} True, если пользователь не включил prefers-reduced-motion: reduce.
 */
function shouldAnimateCompactSlide() {
  return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Измеряет ширину оси часов и полотна дней, чтобы прокручивать только дни и не дублировать шкалу времени.
 * @param {HTMLElement} calendarElement Контейнер #calendar.
 * @returns {CompactSliderGeometry | null} Геометрия в пикселях либо null, если сетка ещё не отрисована.
 */
function measureCompactSliderGeometry(calendarElement) {
  const liveView = calendarElement.querySelector('.fc-view-harness > .fc-view');
  const axisCell = liveView?.querySelector('.fc-timegrid-axis');
  if (!liveView || !axisCell) return null;
  const calendarRect = calendarElement.getBoundingClientRect();
  const axisRect = axisCell.getBoundingClientRect();
  // Используем дробные координаты getBoundingClientRect без округления: при системном масштабе 125%/150%
  // Math.round создал бы субпиксельную щель между неподвижной осью часов и маской слайдера.
  const calendarWidth = calendarRect.width;
  const axisOffset = Math.max(0, axisRect.right - calendarRect.left);
  const daysWidth = calendarWidth - axisOffset;
  if (calendarWidth <= 0 || daysWidth <= 0) return null;
  return { calendarWidth, axisOffset, daysWidth };
}

/**
 * Переключает неделю компактного календаря мгновенно без анимации (фолбэк и prefers-reduced-motion).
 * @param {number} dayOffset Смещение диапазона в днях.
 * @returns {void} Сбрасывает активный слайд, сдвигает дату и возвращает кнопку раскрытия в шапку.
 */
function applyInstantCompactShift(dayOffset) {
  if (state.compactSlide) finishCompactSlide();
  // Возвращаем кнопку раскрытия в контейнер до смены недели, чтобы Preact не удалил её вместе со старой ячейкой шапки.
  if (expandCalendarButton && calendarStage && expandCalendarButton.parentElement !== calendarStage) {
    calendarStage.append(expandCalendarButton);
  }
  state.calendar.incrementDate({ days: dayOffset });
  mountCompactExpandButton();
}

/**
 * Переносит кнопку раскрытия в корень #calendar перед клонированием представления.
 * @param {HTMLElement} calendarElement Контейнер #calendar.
 * @returns {void} Оставляет кнопку неподвижной поверх правого верхнего угла слайдера на время анимации.
 */
function pinExpandButtonToCalendar(calendarElement) {
  if (!expandCalendarButton) return;
  if (expandCalendarButton.parentElement !== calendarElement) {
    calendarElement.append(expandCalendarButton);
  }
}

/**
 * Создаёт карточку-слепок семи колонок дней из текущего DOM-представления FullCalendar со сдвигом оси часов за край.
 * @param {HTMLElement} viewElement Живой узел .fc-view компактного календаря.
 * @param {CompactSliderGeometry} geometry Измеренная геометрия календаря в пикселях.
 * @returns {HTMLElement} Готовая панель .compact-slider-pane шириной в область дней.
 */
function createCompactWeekPane(viewElement, geometry) {
  const pane = document.createElement('div');
  pane.className = 'compact-slider-pane';
  pane.style.width = `${geometry.daysWidth}px`;
  const clonedView = viewElement.cloneNode(true);
  clonedView.setAttribute('aria-hidden', 'true');
  for (const nodeWithId of clonedView.querySelectorAll('[id]')) {
    nodeWithId.removeAttribute('id');
  }
  clonedView.style.width = `${geometry.calendarWidth}px`;
  clonedView.style.marginLeft = `-${geometry.axisOffset}px`;
  pane.append(clonedView);
  return pane;
}

/**
 * Открывает сессию слайдера: монтирует окно-маску поверх области дней и скрывает дни живого календаря через CSS clip-path.
 * @param {HTMLElement} calendarElement Контейнер #calendar.
 * @param {CompactSliderGeometry} geometry Измеренная геометрия календаря в пикселях.
 * @param {HTMLElement} initialPane Слепок исходной недели до переключения даты.
 * @returns {CompactSlideSession} Созданная сессия слайдера.
 */
function createCompactSliderSession(calendarElement, geometry, initialPane) {
  const viewport = document.createElement('div');
  viewport.className = 'compact-slider-viewport';
  viewport.setAttribute('aria-hidden', 'true');
  viewport.style.left = `${geometry.axisOffset}px`;
  viewport.style.width = `${geometry.daysWidth}px`;

  const track = document.createElement('div');
  track.className = 'compact-slider-track';
  track.append(initialPane);
  viewport.append(track);

  calendarElement.style.setProperty('--compact-days-width', `${geometry.daysWidth}px`);
  calendarElement.classList.add('compact-sliding');
  calendarElement.append(viewport);

  const session = {
    calendarElement,
    viewport,
    track,
    panes: [initialPane],
    targetIndex: 0,
    calendarWidth: geometry.calendarWidth,
    axisOffset: geometry.axisOffset,
    daysWidth: geometry.daysWidth,
    cleanupTimerId: 0,
  };
  track.addEventListener('transitionend', (event) => {
    if (event.target === track && event.propertyName === 'transform') {
      finishCompactSlide();
    }
  });
  return session;
}

/**
 * Считывает текущее горизонтальное смещение ленты из вычисленной CSS-матрицы для бесшовного подхвата повторных кликов.
 * @param {HTMLElement} trackElement Движущаяся лента .compact-slider-track.
 * @returns {number} Текущее смещение ленты по оси X в пикселях.
 */
function readTrackTranslateX(trackElement) {
  const computedTransform = window.getComputedStyle(trackElement).transform;
  if (!computedTransform || computedTransform === 'none') return 0;
  const matrix = new window.DOMMatrixReadOnly(computedTransform);
  return Number.isFinite(matrix.m41) ? matrix.m41 : 0;
}

/**
 * Добавляет или обновляет целевую неделю в ленте и вычисляет координаты плавного продолжения движения без рывка.
 * @param {CompactSlideSession} session Активная сессия слайдера.
 * @param {1 | -1} direction Направление листания: 1 — вперёд (лента влево), -1 — назад (лента вправо).
 * @param {HTMLElement} nextPane Слепок новой целевой недели.
 * @param {number} currentTranslateX Фактическое текущее смещение ленты в пикселях.
 * @returns {{startTranslateX: number, targetTranslateX: number}} Стартовая и целевая координаты по оси X в пикселях.
 */
function stepCompactSliderSession(session, direction, nextPane, currentTranslateX) {
  if (direction > 0) {
    const nextIndex = session.targetIndex + 1;
    if (nextIndex < session.panes.length) {
      session.panes[nextIndex].replaceWith(nextPane);
      session.panes[nextIndex] = nextPane;
    } else {
      session.track.append(nextPane);
      session.panes.push(nextPane);
    }
    session.targetIndex = nextIndex;
    return {
      startTranslateX: currentTranslateX,
      targetTranslateX: -session.targetIndex * session.daysWidth,
    };
  }
  if (session.targetIndex > 0) {
    const previousIndex = session.targetIndex - 1;
    session.panes[previousIndex].replaceWith(nextPane);
    session.panes[previousIndex] = nextPane;
    session.targetIndex = previousIndex;
    return {
      startTranslateX: currentTranslateX,
      targetTranslateX: -session.targetIndex * session.daysWidth,
    };
  }
  // Вставка карточки слева сдвигает все существующие панели в потоке на +daysWidth; компенсируем старт на -daysWidth
  // в том же кадре до включения transition, чтобы видимый участок ленты не дёрнулся ни на пиксель.
  session.track.prepend(nextPane);
  session.panes.unshift(nextPane);
  session.targetIndex = 0;
  return {
    startTranslateX: currentTranslateX - session.daysWidth,
    targetTranslateX: 0,
  };
}

/**
 * Запускает CSS-переход ленты слайдера от стартовой координаты к целевой и взводит страховочный таймер очистки.
 * @param {CompactSlideSession} session Активная сессия слайдера.
 * @param {number} startTranslateX Стартовое смещение ленты по X в пикселях.
 * @param {number} targetTranslateX Целевое смещение ленты по X в пикселях.
 * @returns {void} Применяет transform с плавной кривой замедления.
 */
function animateCompactSliderTrack(session, startTranslateX, targetTranslateX) {
  window.clearTimeout(session.cleanupTimerId);
  if (Math.abs(targetTranslateX - startTranslateX) < 0.5) {
    finishCompactSlide();
    return;
  }
  session.track.style.transition = 'none';
  session.track.style.transform = `translate3d(${startTranslateX}px, 0, 0)`;
  // Чтение offsetWidth синхронно фиксирует стартовый transform до включения transition, иначе браузер склеит оба кадра.
  void session.track.offsetWidth;
  session.track.style.transition = `transform ${COMPACT_SLIDE_DURATION_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`;
  session.track.style.transform = `translate3d(${targetTranslateX}px, 0, 0)`;
  session.cleanupTimerId = window.setTimeout(
      finishCompactSlide,
      COMPACT_SLIDE_DURATION_MS + COMPACT_SLIDE_CLEANUP_BUFFER_MS,
  );
}

/**
 * Завершает прокрутку слайдера, удаляет временную маску и возвращает живое представление и кнопку раскрытия в штатный вид.
 * @returns {void} Очищает DOM-оверлей, CSS-переменные маски и состояние compactSlide.
 */
function finishCompactSlide() {
  const session = state.compactSlide;
  if (!session) return;
  window.clearTimeout(session.cleanupTimerId);
  session.viewport.remove();
  session.calendarElement.classList.remove('compact-sliding');
  session.calendarElement.style.removeProperty('--compact-days-width');
  state.compactSlide = null;
  mountCompactExpandButton();
}

/**
 * Раскрывает полный календарь при клике по любой области компактного вида, кроме чипсов событий.
 * @param {MouseEvent} event DOM-событие клика внутри контейнера календаря.
 * @returns {void} Переключает календарь в полный режим либо игнорирует клик.
 */
function handleCompactCalendarClick(event) {
  if (!state.isCompactMode) return;
  if (!(event.target instanceof Element)) return;
  // Клик по чипсу открывает компактный попап события; кнопки раскрытия и сворачивания обрабатывают клик сами.
  if (event.target.closest('.fc-event, #expand-calendar, #collapse-calendar, #collapse-calendar-bottom')) return;
  setCompactMode(false);
}

/**
 * Открывает краткое всплывающее окно в компактном виде или полную карточку события.
 * @param {object} event Сохранённое событие календаря.
 * @returns {void} Показывает соответствующий диалог.
 */
function handleCalendarEventClick(event) {
  if (state.isCompactMode) {
    openCompactEventPopup(event);
    return;
  }
  openEventForm(event);
}

/**
 * Показывает короткое всплывающее окно чипса: дата/время, «название by username» и крестик закрытия.
 * @param {object} event Сохранённое событие календаря.
 * @returns {void} Заполняет и открывает компактный диалог.
 */
function openCompactEventPopup(event) {
  if (!event) return;
  state.selectedEvent = event;
  compactEventTime.textContent = formatCompactEventTime(event.start_at);
  compactEventText.textContent = `${event.title} by ${event.created_by || '—'}`;
  if (compactEventDialog.open) compactEventDialog.close();
  compactEventDialog.showModal();
}

/**
 * Форматирует дату и время начала события для компактного всплывающего окна.
 * @param {string} isoTimestamp Время начала события в ISO UTC.
 * @returns {string} Локальная дата и время в формате ru-RU (24 часа).
 */
function formatCompactEventTime(isoTimestamp) {
  const date = new Date(isoTimestamp);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

/**
 * Сообщает родительскому loader в MOTD о смене режима и точной высоте компактного календаря.
 * @param {boolean} compact Признак активного компактного вида.
 * @returns {void} Отправляет postMessage родительскому окну, если календарь встроен.
 */
function notifyParentCalendarMode(compact) {
  if (!isEmbeddedCalendar || window.parent === window) return;
  let parentOrigin;
  try {
    parentOrigin = new URL(document.referrer).origin;
  } catch {
    return;
  }
  const send = () => {
    const mainElement = document.querySelector('main');
    const measuredHeight = compact && mainElement
        ? Math.ceil(mainElement.getBoundingClientRect().height)
        : null;
    window.parent.postMessage(
        { type: 'calendar-mode', compact: Boolean(compact), height: measuredHeight },
        parentOrigin,
    );
  };
  window.requestAnimationFrame(send);
}

/**
 * Вычисляет стартовую прокрутку сетки: время сервера минус отступ, но не раньше начала дня.
 * @returns {string} Время в формате HH:MM:SS для опции scrollTime FullCalendar.
 */
function resolveInitialScrollTime() {
  const serverNow = getServerNow();
  const minutesSinceMidnight = serverNow.getHours() * 60 + serverNow.getMinutes();
  const scrollMinutes = Math.max(0, minutesSinceMidnight - INITIAL_SCROLL_LEAD_MINUTES);
  const scrollHours = String(Math.floor(scrollMinutes / 60)).padStart(2, '0');
  const scrollMinutePart = String(scrollMinutes % 60).padStart(2, '0');
  return `${scrollHours}:${scrollMinutePart}:00`;
}

/**
 * Разделяет подпись дня недели и краткую дату в шапке колонки, чтобы уменьшить шрифт даты через CSS.
 * @param {import('@fullcalendar/core').DayHeaderContentArg} headerArg Данные заголовка колонки FullCalendar.
 * @returns {string | {domNodes: Array<Node>}} Исходный текст либо узлы дня недели и даты.
 */
function renderDayHeaderContent(headerArg) {
  const match = /^(\S+)\s+(.+)$/.exec(headerArg.text || '');
  if (!match) return headerArg.text;
  const weekday = document.createElement('span');
  weekday.className = 'fc-day-header-weekday';
  weekday.textContent = match[1];
  const date = document.createElement('span');
  date.className = 'fc-day-header-date';
  date.textContent = match[2];
  return { domNodes: [weekday, document.createTextNode(' '), date] };
}

/**
 * Показывает дату активного представления в компактном Vibey date badge.
 * @param {import('@fullcalendar/core').DatesSetArg} dateInfo Данные текущего диапазона FullCalendar.
 * @returns {void} Обновляет месяц, число и год в заголовке календаря.
 */
function updateVibeyDateBadge(dateInfo) {
  mountCompactExpandButton();
  mountFullToolbarControls();
  if (state.isCompactMode) {
    notifyParentCalendarMode(true);
    return;
  }
  const headerToolbar = document.querySelector('#calendar .fc-header-toolbar');
  if (!headerToolbar) {
    return;
  }

  let dateBadge = headerToolbar.querySelector('.vibey-date-badge');
  if (!dateBadge) {
    dateBadge = document.createElement('span');
    dateBadge.className = 'vibey-date-badge';
    dateBadge.setAttribute('aria-hidden', 'true');

    const monthLabel = document.createElement('span');
    monthLabel.className = 'vibey-date-badge-month';
    const dayLabel = document.createElement('span');
    dayLabel.className = 'vibey-date-badge-day';
    const yearLabel = document.createElement('span');
    yearLabel.className = 'vibey-date-badge-year';
    dateBadge.append(monthLabel, dayLabel, yearLabel);
    headerToolbar.prepend(dateBadge);
  }

  const currentDate = dateInfo.view.calendar.getDate();
  const monthLabel = dateBadge.querySelector('.vibey-date-badge-month');
  const dayLabel = dateBadge.querySelector('.vibey-date-badge-day');
  const yearLabel = dateBadge.querySelector('.vibey-date-badge-year');
  monthLabel.textContent = new Intl.DateTimeFormat('ru-RU', { month: 'short' })
      .format(currentDate)
      .replace('.', '')
      .toLocaleUpperCase('ru-RU');
  dayLabel.textContent = String(currentDate.getDate());
  yearLabel.textContent = String(currentDate.getFullYear());
}

/**
 * Подключает пользовательский realtime-сокет и подписывается на состояние календаря.
 * @returns {void} Устанавливает Socket.IO-обработчики.
 */
function connectCalendarSocket() {
  state.socket = window.io();
  state.socket.on('connect', () => setCalendarStatus(''));
  state.socket.on('disconnect', () => {
    state.actor = null;
    resolvePendingAuthorization(new Error('Соединение с сервером календаря прервано'));
    updateCalendarEditingState();
  });
  state.socket.on('connect_error', (error) => setCalendarStatus(`Ошибка подключения: ${error.message}`));
  state.socket.on('events:list', (events) => replaceCalendarEvents(events));
  state.socket.on('events:changed', (change) => applyCalendarChange(change));
  state.socket.on('bot:state', (botState) => updateBotStatus(botState?.online));
  state.socket.on('config', (config) => applyServerConfig(config));
  state.socket.on('settings:changed', (payload) => applySettingsUpdate(payload));
  state.socket.on('edit:challenge', (challenge) => forwardChallengeToRoom(challenge?.code));
  state.socket.on('edit:granted', (grant) => {
    state.actor = grant?.actor || null;
    updateCalendarEditingState();
    setCalendarStatus('');
    resolvePendingAuthorization(null, state.actor);
    applyCalendarFilters();
  });
  state.socket.on('edit:denied', (denial) => {
    state.actor = null;
    updateCalendarEditingState();
    const message = denial?.message || 'Личность не подтверждена';
    setCalendarStatus(message);
    resolvePendingAuthorization(new Error(message));
  });
}

/**
 * Загружает состояние календаря через административный API.
 * @returns {Promise<void>} Завершается после первой загрузки событий и состояния бота.
 */
async function loadAdminCalendar() {
  try {
    const [eventResult, status, posterSettings] = await Promise.all([
      fetchAdminApi('/events'),
      fetchAdminApi('/status'),
      fetchAdminApi('/settings/posters'),
    ]);
    applyPosterSettings(posterSettings);
    replaceCalendarEvents(eventResult.events || []);
    updateBotStatus(status.bot?.online);
    state.actor = {
      username: 'admin',
      isAdmin: true,
      canCreateEvents: true,
      canDeleteNonScheduledEvents: true,
    };
    updateCalendarEditingState();
    setCalendarStatus('');
  } catch (error) {
    setCalendarStatus(`Не удалось загрузить календарь: ${error.message}`);
  }
}

/**
 * Получает JSON из секретного admin API и проверяет код ответа.
 * @param {string} resource Путь ресурса относительно административного API.
 * @param {RequestInit} [options={}] Параметры запроса Fetch.
 * @returns {Promise<object>} Ответ API после проверки статуса.
 * @throws {Error} Если сервер вернул ошибку HTTP или JSON не удалось разобрать.
 */
async function fetchAdminApi(resource, options = {}) {
  const response = await fetch(`${state.adminApiBase}${resource}`, {
    ...options,
    credentials: 'same-origin',
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json', 'X-Admin-Action': '1' } : {}),
      ...options.headers,
    },
  });
  const result = await readAdminApiResponse(response);
  if (!response.ok) throw new Error(result.error?.message || `HTTP ${response.status}`);
  return result;
}

/**
 * Разбирает JSON-ответ либо возвращает безопасную ошибку для Basic challenge.
 * @param {Response} response Ответ admin API.
 * @returns {Promise<object>} JSON-объект или пустой объект для не-JSON ошибки.
 * @throws {Error} Если успешный ответ содержит некорректный JSON.
 */
async function readAdminApiResponse(response) {
  if (!response.headers.get('content-type')?.includes('application/json')) return {};
  return response.json();
}

/**
 * Заменяет календарные записи списком с сервера.
 * @param {Array<object>} events События календаря.
 * @returns {void} Обновляет FullCalendar и индекс событий.
 */
function replaceCalendarEvents(events) {
  state.events.clear();
  state.calendar.removeAllEvents();
  for (const event of events) {
    state.events.set(event.id, event);
    state.calendar.addEvent(toCalendarEvent(event));
  }
  applyCalendarFilters();
}

/**
 * Применяет одиночное realtime-изменение к календарю.
 * @param {{type: string, event: object}} change Изменение от connector.
 * @returns {void} Добавляет, обновляет или удаляет событие.
 */
function applyCalendarChange(change) {
  if (!change?.event?.id) return;
  const event = change.event;
  state.events.set(event.id, event);
  const existing = state.calendar.getEventById(event.id);
  if (change.type === 'remove') {
    state.events.delete(event.id);
    existing?.remove();
    if (state.selectedEvent?.id === event.id) {
      state.selectedEvent = null;
      if (calendarDialog.open) calendarDialog.close();
      if (compactEventDialog.open) compactEventDialog.close();
    }
    return;
  }
  if (existing) existing.remove();
  state.calendar.addEvent(toCalendarEvent(event));
  applyCalendarFilters();
  if (state.selectedEvent?.id === event.id) {
    state.selectedEvent = event;
    renderEventFormTitle(event, true);
    renderEventKpid(event);
    applyEventFormAccessState(event, false);
    syncEventDialogHeader();
    if (!eventErrorPanel.hidden && event.error_message) {
      eventErrorPanelText.textContent = event.error_message;
    }
  }
}

/**
 * Проверяет, должен ли чипс события отображаться с постер-фоном в текущем режиме календаря.
 * @param {object | null | undefined} event Событие календаря.
 * @returns {boolean} True при включённой настройке и валидном URL постера (в полном и компактном календаре).
 */
function shouldShowChipPoster(event) {
  return state.posterSettings.showChipPosters
      && Boolean(parseSafeHttpUrl(event?.poster));
}

/**
 * Преобразует сохранённое событие в безопасную модель FullCalendar.
 * Класс fc-event--has-poster задаётся в модели события, чтобы перерисовки FullCalendar не сбрасывали его.
 * @param {object} event Событие из Socket.IO или admin API.
 * @returns {object} Данные FullCalendar; только scheduled можно перетаскивать или менять по длительности.
 */
function toCalendarEvent(event) {
  const hasPoster = shouldShowChipPoster(event);
  const classNames = [`fc-event--${event.status}`];
  if (hasPoster) classNames.push('fc-event--has-poster');
  return {
    id: event.id,
    title: event.title,
    start: event.start_at,
    end: event.end_at,
    classNames,
    backgroundColor: hasPoster ? '#141414' : eventColor(event.status),
    borderColor: hasPoster ? 'rgba(255, 255, 255, 0.22)' : eventColor(event.status),
    editable: event.status === 'scheduled',
    durationEditable: event.status === 'scheduled',
    extendedProps: { status: event.status, source: event, created_by: event.created_by },
  };
}

/**
 * Возвращает цвет по текущему статусу события.
 * @param {string} status Статус планировщика.
 * @returns {string} CSS-цвет события.
 */
function eventColor(status) {
  const colors = {
    scheduled: '#6da3c3',
    processing: '#bf8700',
    command_sent: '#57606a',
    completed: '#1a7f37',
    watched: '#1a7f37',
    failed: '#cf222e',
    missed: '#8250df',
  };
  return colors[status] || '#57606a';
}

/**
 * Формирует содержимое чипсов Недели и Дня полного календаря в порядке «название → время → точка статуса».
 * DOM-порядок и точка статуса задаются через eventContent, иначе Preact-рендер FullCalendar
 * затирает или переставляет узлы, добавленные в eventDidMount, при первом раскрытии и перерисовках.
 * Для просмотренных событий (watched) точка статуса не добавляется.
 * Для компактного вида и Месяца возвращает true (штатная разметка FullCalendar).
 * @param {import('@fullcalendar/core').EventContentArg} contentArg Данные отрисовки события от FullCalendar.
 * @returns {true | {domNodes: Array<HTMLElement>}} True для штатного рендера либо DOM-каркас с названием, временем и точкой статуса.
 */
function renderEventContent(contentArg) {
  if (state.isCompactMode) return true;
  if (contentArg.view.type !== 'timeGridWeek' && contentArg.view.type !== 'timeGridDay') return true;
  const frame = document.createElement('div');
  frame.className = 'fc-event-main-frame';
  const titleContainer = document.createElement('div');
  titleContainer.className = 'fc-event-title-container';
  const title = document.createElement('div');
  title.className = 'fc-event-title fc-sticky';
  title.textContent = contentArg.event.title || '\u00A0';
  titleContainer.append(title);
  frame.append(titleContainer);
  if (contentArg.timeText) {
    const time = document.createElement('div');
    time.className = 'fc-event-time';
    time.textContent = contentArg.timeText;
    frame.append(time);
  }
  if (shouldShowChipStatusDot(contentArg.event.extendedProps?.source)) {
    frame.append(createChipStatusDot());
  }
  return { domNodes: [frame] };
}

/**
 * Применяет цвет статуса или заблюренный постер-фон с точкой статуса к узлу события FullCalendar.
 * У просмотренных событий (watched) круглая точка статуса не отображается.
 * Работает одинаково в полном и компактном календаре.
 * @param {HTMLElement} element Узел события FullCalendar.
 * @param {object | null | undefined} sourceEvent Исходная запись события.
 * @param {string} viewType Имя активного представления FullCalendar.
 * @returns {void} Оформляет фон, границу и индикатор статуса чипса.
 */
function applyEventChipAppearance(element, sourceEvent, viewType) {
  const status = sourceEvent?.status;
  if (!shouldShowChipPoster(sourceEvent)) {
    setEventColor(element, status);
    return;
  }
  const posterUrl = parseSafeHttpUrl(sourceEvent?.poster);
  const color = eventColor(status);
  element.classList.add('fc-event--has-poster');
  element.style.removeProperty('background-color');
  element.style.removeProperty('border-color');
  element.style.setProperty('--event-poster-url', formatCssUrl(posterUrl));
  element.style.setProperty('--event-status-color', color);
  if (!shouldShowChipStatusDot(sourceEvent)) {
    element.querySelector('.fc-event-status-dot')?.remove();
    return;
  }
  if (viewType !== 'timeGridWeek' && viewType !== 'timeGridDay') {
    mountChipStatusDot(element);
  }
}

/**
 * Проверяет, должна ли на чипсе с постер-фоном отображаться круглая точка статуса.
 * @param {object | null | undefined} event Событие календаря.
 * @returns {boolean} True для чипсов с постером всех статусов, кроме watched («Смотрели»).
 */
function shouldShowChipStatusDot(event) {
  return shouldShowChipPoster(event) && event?.status !== 'watched';
}

/**
 * Создаёт DOM-элемент круглой точки статуса для чипса с постер-фоном.
 * @returns {HTMLSpanElement} Элемент span.fc-event-status-dot.
 */
function createChipStatusDot() {
  const dot = document.createElement('span');
  dot.className = 'fc-event-status-dot';
  dot.setAttribute('aria-hidden', 'true');
  return dot;
}

/**
 * Добавляет в конец строки чипса с постер-фоном круглую точку цвета текущего статуса (для Месяца и компактной недели).
 * В Неделе и Дне полного календаря точка создаётся непосредственно в renderEventContent, чтобы не зависеть от порядка монтирования domNodes.
 * @param {HTMLElement} element Узел события FullCalendar.
 * @returns {void} Вставляет точку в конец .fc-event-main-frame (block-event / compactWeek) или корня чипса (dot-event).
 */
function mountChipStatusDot(element) {
  if (element.querySelector('.fc-event-status-dot')) return;
  const dot = createChipStatusDot();
  const mainFrame = element.querySelector('.fc-event-main-frame');
  if (mainFrame) {
    mainFrame.append(dot);
    return;
  }
  const mainContainer = element.querySelector('.fc-event-main');
  if (mainContainer) {
    mainContainer.append(dot);
    return;
  }
  element.append(dot);
}

/**
 * Применяет цвет статуса к узлу события после создания DOM FullCalendar.
 * @param {HTMLElement} element Узел события FullCalendar.
 * @param {string} status Статус сохранённого события.
 * @returns {void} Устанавливает CSS-цвет.
 */
function setEventColor(element, status) {
  element.style.backgroundColor = eventColor(status);
  element.style.borderColor = eventColor(status);
}

/**
 * Форматирует проверенный HTTP(S) URL для безопасной подстановки в CSS-переменную url("...").
 * @param {string} safeUrl Проверенный URL изображения.
 * @returns {string} Строка значения CSS url("...").
 */
function formatCssUrl(safeUrl) {
  return `url("${safeUrl.replace(/["\\]/g, '\\$&')}")`;
}

/**
 * Разворачивает или сворачивает текст ошибки выбранного события внутри формы.
 * @returns {void} Ничего не возвращает; без выбранного события молча выходит.
 */
function openSelectedEventError() {
  const button = document.querySelector('#event-error-action');
  if (!state.selectedEvent) return;
  const isExpanded = !eventErrorPanel.hidden;
  if (isExpanded) {
    eventErrorPanel.hidden = true;
    button.setAttribute('aria-expanded', 'false');
    return;
  }
  eventErrorPanelText.textContent = state.selectedEvent.error_message ?? 'Ошибка не сохранена';
  eventErrorPanel.hidden = false;
  button.setAttribute('aria-expanded', 'true');
}

// Конвейер открытия карточки события: заполнение полей → загрузка метаданных Кинопоиска (при наличии kpid,
// до showModal чтобы исключить мелькание старого вида) → единый рендер шапки → открытие диалога.
/**
 * Открывает форму создания или редактирования выбранного события.
 * @param {object | null} event Сохранённое событие либо null для создания.
 * @param {Date | null} [selectedStart=null] Начало диапазона выбранного слота.
 * @param {Date | null} [selectedEnd=null] Конец диапазона выбранного слота.
 * @param {boolean} [readOnly=false] Открывает событие только для просмотра.
 * @returns {Promise<void>} Завершается после рендера шапки и открытия модального диалога.
 */
async function openEventForm(event, selectedStart = null, selectedEnd = null, readOnly = false) {
  const openSeq = ++state.eventDialogOpenSeq;
  const isEditing = Boolean(event);
  state.selectedEvent = event;
  eventForm.reset();
  eventError.hidden = true;
  eventErrorPanel.hidden = true;
  document.querySelector('#event-error-action').setAttribute('aria-expanded', 'false');
  renderEventFormTitle(event, isEditing);
  document.querySelector('#event-title').value = event?.title || '';
  document.querySelector('#event-media-url').value = resolveEventLinkValue(event);
  document.querySelector('#event-command-query').value = event?.command_query || '';
  document.querySelector('#event-skip-current').checked = event?.skip_current === true;
  const start = event ? new Date(event.start_at) : selectedStart || getSuggestedStart();
  const end = event ? new Date(event.end_at) : selectedEnd || new Date(start.getTime() + DEFAULT_EVENT_DURATION_MS);
  document.querySelector('#event-start').value = toLocalInputValue(start);
  document.querySelector('#event-end').value = toLocalInputValue(end);
  syncEventKindSelect(event, isEditing);
  renderEventKpid(event);
  applyEventFormAccessState(event, readOnly);
  updateSkipWarning();
  updateEventKindFields({ skipHeaderSync: true });
  clearEventKinopoiskView();
  let kinopoiskInfo = null;
  if (event?.id && parseSafeHttpUrl(event?.kpid)) {
    kinopoiskInfo = await fetchEventKinopoiskInfo(event.id);
    if (state.eventDialogOpenSeq !== openSeq || state.selectedEvent?.id !== event.id) return;
  }
  syncEventDialogHeader(kinopoiskInfo);
  if (calendarDialog.open) calendarDialog.close();
  calendarDialog.showModal();
  // В режиме просмотра поля выше disabled, и showModal() переводит автофокус на ссылку Кинопоиска.
  const kpidLink = document.querySelector('#event-kpid-link');
  if (document.activeElement === kpidLink) {
    kpidLink.blur();
  }
}

/**
 * Сбрасывает hero-шапку и раскрывающийся блок «О фильме» к базовому заголовку карточки события.
 * @returns {void} Скрывает hero-секцию, сворачивает спойлеры и возвращает стандартный заголовок.
 */
function clearEventKinopoiskView() {
  eventFormHeader.hidden = false;
  eventKpSection.hidden = true;
  eventKpHero.classList.remove('event-kp-hero--media');
  setEventKinopoiskHeroBackdropImages(null, false, '');
  eventKpPoster.hidden = true;
  eventKpPoster.classList.remove('event-kp-poster--wide');
  eventKpPoster.removeAttribute('src');
  eventKpLogo.hidden = true;
  eventKpLogo.removeAttribute('src');
  eventKpTitle.hidden = true;
  eventKpTitle.textContent = '';
  eventKpOriginalTitle.hidden = true;
  eventKpOriginalTitle.textContent = '';
  eventKpMeta.hidden = true;
  eventKpMeta.replaceChildren();
  eventKpDirector.hidden = true;
  eventKpDirector.textContent = '';
  eventKpRatings.hidden = true;
  eventKpRatings.replaceChildren();
  eventKpSummary.hidden = true;
  eventKpGenres.hidden = true;
  eventKpGenres.replaceChildren();
  eventKpShortDescription.hidden = true;
  eventKpShortDescription.textContent = '';
  eventKpAboutToggle.hidden = true;
  eventKpAboutToggle.setAttribute('aria-expanded', 'false');
  eventKpAboutPanel.hidden = true;
  eventKpDescription.hidden = true;
  eventKpDescription.textContent = '';
  eventKpCastSection.hidden = true;
  eventKpCastList.replaceChildren();
  eventKpAwardsSection.hidden = true;
  eventKpAwardsList.replaceChildren();
  eventKpFactsSection.hidden = true;
  eventKpFactsToggle.setAttribute('aria-expanded', 'false');
  eventKpFactsList.hidden = true;
  eventKpFactsList.replaceChildren();
}

/**
 * Переключает видимость блока «О фильме» под шапкой Кинопоиска.
 * @returns {void} Раскрывает или сворачивает #event-kp-about-panel.
 */
function toggleEventKinopoiskAbout() {
  const isExpanded = !eventKpAboutPanel.hidden;
  eventKpAboutPanel.hidden = isExpanded;
  eventKpAboutToggle.setAttribute('aria-expanded', String(!isExpanded));
}

/**
 * Переключает видимость списка интересных фактов и киноляпов (по умолчанию скрыт).
 * @returns {void} Раскрывает или сворачивает #event-kp-facts-list.
 */
function toggleEventKinopoiskFacts() {
  const isExpanded = !eventKpFactsList.hidden;
  eventKpFactsList.hidden = isExpanded;
  eventKpFactsToggle.setAttribute('aria-expanded', String(!isExpanded));
}

// Конвейер загрузки метаданных Кинопоиска: чтение кеша → fetch /calendar/api/events/:id/kinopoisk → сохранение в кеш.
/**
 * Загружает сохранённые метаданные Кинопоиска для события по его идентификатору с кешированием в памяти.
 * @param {string} eventId Идентификатор события в БД.
 * @returns {Promise<object | null>} Объект kinopoisk_info либо null при отсутствии данных или сетевой ошибке.
 */
async function fetchEventKinopoiskInfo(eventId) {
  if (state.kinopoiskInfoCache.has(eventId)) {
    return state.kinopoiskInfoCache.get(eventId);
  }
  try {
    const response = await fetch(`/calendar/api/events/${encodeURIComponent(eventId)}/kinopoisk`, {
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return null;
    const payload = await response.json();
    const kinopoiskInfo = payload?.kinopoiskInfo ?? null;
    state.kinopoiskInfoCache.set(eventId, kinopoiskInfo);
    return kinopoiskInfo;
  } catch {
    // Сетевой сбой загрузки метаданных не мешает просмотру и редактированию самого события.
    return null;
  }
}

/**
 * Синхронизирует шапку карточки события в едином hero-стиле для Кинопоиска, YouTube и событий с постером.
 * @param {object | null} [kinopoiskInfo=null] Явно переданный снимок kinopoisk_info (иначе берётся из кеша).
 * @returns {void} Отрисовывает hero-шапку либо возвращает базовый заголовок.
 */
function syncEventDialogHeader(kinopoiskInfo = null) {
  const event = state.selectedEvent;
  const resolvedKinopoiskInfo = kinopoiskInfo
      || (event?.id && state.kinopoiskInfoCache.has(event.id) ? state.kinopoiskInfoCache.get(event.id) : null);
  if (resolvedKinopoiskInfo?.film && event) {
    renderEventKinopoiskView(event, resolvedKinopoiskInfo);
    return;
  }
  const posterUrl = resolveEventDialogPosterUrl();
  if (posterUrl) {
    renderEventPosterHero(event, posterUrl);
    return;
  }
  clearEventKinopoiskView();
}

// Конвейер отрисовки карточки Кинопоиска: сброс → шапка hero → жанры (до 5 в 1 строку) →
// короткое описание → блок «О фильме» (описание, актёры, награды, скрытые факты) → показ hero-секции.
/**
 * Заполняет расширенную шапку Кинопоиска и блок «О фильме» для открытого события.
 * @param {object} event Выбранное событие календаря.
 * @param {object} kinopoiskInfo Снимок метаданных из kinopoisk_info.
 * @returns {void} Обновляет DOM карточки и включает hero-секцию Кинопоиска.
 */
function renderEventKinopoiskView(event, kinopoiskInfo) {
  const film = kinopoiskInfo.film;
  if (!film || typeof film !== 'object') return;
  clearEventKinopoiskView();
  renderEventKinopoiskHero(event, film, kinopoiskInfo.staff);
  renderEventKinopoiskGenres(film);
  renderEventKinopoiskShortDescription(film);
  renderEventKinopoiskAbout(kinopoiskInfo);
  eventKpSummary.hidden = eventKpGenres.hidden && eventKpShortDescription.hidden && eventKpAboutToggle.hidden;
  eventFormHeader.hidden = true;
  eventKpSection.hidden = false;
}

/**
 * Отрисовывает единую hero-шапку для YouTube и событий с постером без метаданных Кинопоиска.
 * В качестве фона используется постер (сверху чёткий, снизу заблюренный) с тем же голубоватым тинтом.
 * @param {object | null} event Выбранное событие календаря либо null при создании.
 * @param {string} posterUrl Проверенный URL постера или миниатюры YouTube.
 * @returns {void} Обновляет DOM внутри #event-kp-section.
 */
function renderEventPosterHero(event, posterUrl) {
  clearEventKinopoiskView();
  const mediaUrl = event?.media_url || document.querySelector('#event-media-url').value;
  const isYouTube = isYouTubePosterUrl(posterUrl) || Boolean(extractYouTubeVideoId(mediaUrl));
  const titleText = String(event?.title || document.querySelector('#event-title').value || 'Новое событие').trim();
  eventKpHero.classList.toggle('event-kp-hero--media', isYouTube);
  renderEventKinopoiskHeroBackdrop(null, posterUrl);
  eventKpPoster.classList.toggle('event-kp-poster--wide', isYouTube);
  eventKpPoster.src = posterUrl;
  eventKpPoster.alt = titleText;
  eventKpPoster.hidden = false;
  eventKpTitle.textContent = titleText;
  eventKpTitle.hidden = false;
  renderEventPosterMeta(event, isYouTube);
  eventFormHeader.hidden = true;
  eventKpSection.hidden = false;
}

/**
 * Заполняет строку метаданных hero-шапки для YouTube и событий с постером: статус события и бейдж YouTube.
 * @param {object | null} event Выбранное событие календаря либо null при создании.
 * @param {boolean} isYouTube Признак видео с YouTube.
 * @returns {void} Обновляет #event-kp-meta.
 */
function renderEventPosterMeta(event, isYouTube) {
  eventKpMeta.replaceChildren();
  if (event?.status) {
    const statusText = document.createElement('span');
    statusText.textContent = EVENT_STATUS_LABELS[event.status] || event.status;
    if (event.status === 'failed') {
      statusText.className = 'event-kp-status--error';
    }
    eventKpMeta.append(statusText);
  }
  if (isYouTube) {
    eventKpMeta.append(createKinopoiskBadge('YouTube'));
  }
  eventKpMeta.hidden = eventKpMeta.childNodes.length === 0;
}

/**
 * Отрисовывает hero-шапку Кинопоиска: фон, постер, логотип/название, метаданные, режиссёра и рейтинги.
 * @param {object} event Событие календаря.
 * @param {object} film Объект film из ответа Кинопоиска.
 * @param {*} staff Список участников из /staff.
 * @returns {void} Заполняет узлы внутри #event-kp-hero.
 */
function renderEventKinopoiskHero(event, film, staff) {
  const filmTitle = String(film.nameRu || film.nameOriginal || film.nameEn || event.title || '').trim();
  const posterUrl = parseSafeHttpUrl(film.posterUrlPreview || film.posterUrl || event.poster);
  const backdropPosterUrl = parseSafeHttpUrl(film.posterUrl || film.posterUrlPreview || event.poster);
  const coverUrl = parseSafeHttpUrl(film.coverUrl);
  renderEventKinopoiskHeroBackdrop(coverUrl, backdropPosterUrl);
  if (posterUrl) {
    eventKpPoster.src = posterUrl;
    eventKpPoster.alt = filmTitle;
    eventKpPoster.hidden = false;
  }
  renderEventKinopoiskTitle(film, filmTitle);
  renderEventKinopoiskMeta(film);
  renderEventKinopoiskDirector(staff);
  renderEventKinopoiskRatings(film);
}

/**
 * Синхронизирует оба слоя подложки hero-шапки (чёткий сверху и заблюренный альфа-градиентом снизу) по URL.
 * @param {string | null} imageUrl Безопасный URL изображения либо null для скрытия обоих слоёв.
 * @param {string} fallbackPoster Запасной URL постера при ошибке загрузки coverUrl.
 * @returns {void} Обновляет #event-kp-hero-bg и #event-kp-hero-bg-blur.
 */
function setEventKinopoiskHeroBackdropImages(imageUrl, fallbackPoster) {
  if (!imageUrl) {
    eventKpHeroBg.hidden = true;
    eventKpHeroBg.dataset.fallbackPoster = '';
    eventKpHeroBg.removeAttribute('src');
    eventKpHeroBgBlur.hidden = true;
    eventKpHeroBgBlur.removeAttribute('src');
    return;
  }
  eventKpHeroBg.dataset.fallbackPoster = fallbackPoster;
  eventKpHeroBg.src = imageUrl;
  eventKpHeroBg.hidden = false;
  eventKpHeroBgBlur.src = imageUrl;
  eventKpHeroBgBlur.hidden = false;
}

/**
 * Устанавливает подложку hero-шапки: сверху чёткое изображение (coverUrl или фолбек-постер), снизу заблюренный слой.
 * Использует тег <img> вместо CSS background-image, чтобы ошибка загрузки coverUrl гарантированно переключала фон на постер.
 * @param {string | null} coverUrl Безопасный URL обложки фильма (coverUrl) либо null.
 * @param {string | null} posterUrl Безопасный URL постера для фолбек-фона.
 * @returns {void} Обновляет #event-kp-hero-bg и #event-kp-hero-bg-blur с учётом настройки showDialogPosters.
 */
function renderEventKinopoiskHeroBackdrop(coverUrl, posterUrl) {
  if (!state.posterSettings.showDialogPosters) {
    setEventKinopoiskHeroBackdropImages(null, '');
    return;
  }
  if (coverUrl) {
    setEventKinopoiskHeroBackdropImages(coverUrl, posterUrl || '');
    return;
  }
  if (posterUrl) {
    setEventKinopoiskHeroBackdropImages(posterUrl, '');
    return;
  }
  setEventKinopoiskHeroBackdropImages(null, '');
}

/**
 * Переключает оба слоя подложки hero-шапки на постер, если coverUrl не загрузился.
 * @returns {void} Подставляет fallback-постер либо скрывает подложку.
 */
function handleEventKinopoiskHeroBgError() {
  const fallbackPoster = eventKpHeroBg.dataset.fallbackPoster || '';
  if (fallbackPoster) {
    setEventKinopoiskHeroBackdropImages(fallbackPoster, '');
    return;
  }
  setEventKinopoiskHeroBackdropImages(null, '');
}

/**
 * Заполняет логотип (или текстовый заголовок) и оригинальное название фильма.
 * @param {object} film Объект film из ответа Кинопоиска.
 * @param {string} filmTitle Основное отображаемое название.
 * @returns {void} Обновляет #event-kp-logo, #event-kp-title и #event-kp-original-title.
 */
function renderEventKinopoiskTitle(film, filmTitle) {
  const logoUrl = parseSafeHttpUrl(film.logoUrl);
  eventKpTitle.textContent = filmTitle;
  if (logoUrl) {
    eventKpLogo.src = logoUrl;
    eventKpLogo.alt = filmTitle;
    eventKpLogo.hidden = false;
    eventKpTitle.hidden = true;
  } else {
    eventKpLogo.hidden = true;
    eventKpTitle.hidden = !filmTitle;
  }
  const originalTitle = String(film.nameOriginal || film.nameEn || '').trim();
  if (originalTitle && originalTitle !== filmTitle) {
    eventKpOriginalTitle.textContent = originalTitle;
    eventKpOriginalTitle.hidden = false;
  } else {
    eventKpOriginalTitle.hidden = true;
  }
}

/**
 * Формирует строку «год • страны • длительность» и бейджи возраста/формата (0+, 3D, IMAX).
 * @param {object} film Объект film из ответа Кинопоиска.
 * @returns {void} Заполняет #event-kp-meta.
 */
function renderEventKinopoiskMeta(film) {
  eventKpMeta.replaceChildren();
  const parts = [];
  const yearLabel = formatKinopoiskYear(film);
  if (yearLabel) parts.push(yearLabel);
  const countries = (Array.isArray(film.countries) ? film.countries : [])
      .map((item) => item?.country)
      .filter(Boolean)
      .slice(0, MAX_KINOPOISK_COUNTRIES);
  if (countries.length > 0) parts.push(countries.join(', '));
  const lengthLabel = formatKinopoiskLength(film.filmLength);
  if (lengthLabel) parts.push(lengthLabel);
  if (parts.length > 0) {
    const text = document.createElement('span');
    text.className = 'event-kp-meta-text';
    text.textContent = parts.join(' • ');
    eventKpMeta.append(text);
  }
  const ageLabel = formatAgeLimit(film.ratingAgeLimits);
  if (ageLabel) eventKpMeta.append(createKinopoiskBadge(ageLabel));
  if (film.has3D) eventKpMeta.append(createKinopoiskBadge('3D'));
  if (film.hasImax) eventKpMeta.append(createKinopoiskBadge('IMAX'));
  eventKpMeta.hidden = eventKpMeta.childElementCount === 0;
}

/**
 * Выводит строку с режиссёрами фильма из списка участников staff.
 * @param {*} staff Список участников из /staff.
 * @returns {void} Заполняет #event-kp-director.
 */
function renderEventKinopoiskDirector(staff) {
  const directors = extractStaffByProfession(staff, 'DIRECTOR')
      .map((person) => person.nameRu || person.nameEn)
      .filter(Boolean)
      .slice(0, MAX_KINOPOISK_DIRECTORS);
  if (directors.length === 0) {
    eventKpDirector.hidden = true;
    return;
  }
  eventKpDirector.textContent = `• Реж. ${directors.join(', ')}`;
  eventKpDirector.hidden = false;
}

/**
 * Выводит плашки рейтингов КП, IMDb и процента положительных рецензий.
 * @param {object} film Объект film из ответа Кинопоиска.
 * @returns {void} Заполняет #event-kp-ratings.
 */
function renderEventKinopoiskRatings(film) {
  eventKpRatings.replaceChildren();
  if (typeof film.ratingKinopoisk === 'number') {
    const votes = formatVoteCount(film.ratingKinopoiskVoteCount);
    const label = votes ? `КП • ${votes}` : 'КП';
    eventKpRatings.append(createRatingPill(film.ratingKinopoisk.toFixed(1), label, resolveRatingToneClass(film.ratingKinopoisk)));
  }
  if (typeof film.ratingImdb === 'number') {
    const votes = formatVoteCount(film.ratingImdbVoteCount);
    const label = votes ? `IMDb • ${votes}` : 'IMDb';
    eventKpRatings.append(createRatingPill(film.ratingImdb.toFixed(1), label, resolveRatingToneClass(film.ratingImdb)));
  }
  if (typeof film.ratingGoodReview === 'number') {
    eventKpRatings.append(createRatingPill(`${Math.round(film.ratingGoodReview)}%`, 'рецензий', 'event-kp-rating-score--neutral'));
  }
  eventKpRatings.hidden = eventKpRatings.childElementCount === 0;
}

/**
 * Выводит до пяти жанров фильма в одну строку с обрезкой по переполнению (overflow: hidden).
 * @param {object} film Объект film из ответа Кинопоиска.
 * @returns {void} Заполняет #event-kp-genres.
 */
function renderEventKinopoiskGenres(film) {
  eventKpGenres.replaceChildren();
  const genres = (Array.isArray(film.genres) ? film.genres : [])
      .map((item) => item?.genre)
      .filter(Boolean)
      .slice(0, MAX_KINOPOISK_GENRES);
  for (const genre of genres) {
    const chip = document.createElement('span');
    chip.className = 'event-kp-genre-chip';
    chip.textContent = genre;
    eventKpGenres.append(chip);
  }
  eventKpGenres.hidden = genres.length === 0;
}

/**
 * Выводит короткое описание (лид) под строкой жанров.
 * @param {object} film Объект film из ответа Кинопоиска.
 * @returns {void} Заполняет #event-kp-short-description.
 */
function renderEventKinopoiskShortDescription(film) {
  const shortText = normalizeKinopoiskText(film.shortDescription || film.slogan || '');
  if (!shortText) {
    eventKpShortDescription.hidden = true;
    return;
  }
  eventKpShortDescription.textContent = shortText;
  eventKpShortDescription.hidden = false;
}

/**
 * Заполняет сворачиваемый блок «О фильме»: полное описание, актёры, награды и скрытые по умолчанию факты.
 * @param {object} kinopoiskInfo Снимок метаданных из kinopoisk_info.
 * @returns {void} Заполняет #event-kp-about-panel и показывает кнопку «О фильме» при наличии данных.
 */
function renderEventKinopoiskAbout(kinopoiskInfo) {
  const hasDescription = renderEventKinopoiskDescription(kinopoiskInfo.film);
  const hasCast = renderEventKinopoiskCast(kinopoiskInfo.staff);
  const hasAwards = renderEventKinopoiskAwards(kinopoiskInfo.awards);
  const hasFacts = renderEventKinopoiskFacts(kinopoiskInfo.facts);
  const hasAnyAbout = hasDescription || hasCast || hasAwards || hasFacts;
  eventKpAboutToggle.hidden = !hasAnyAbout;
  eventKpAboutToggle.setAttribute('aria-expanded', 'false');
  eventKpAboutPanel.hidden = true;
}

/**
 * Заполняет полное описание фильма в блоке «О фильме».
 * @param {object} film Объект film из ответа Кинопоиска.
 * @returns {boolean} True, если описание присутствует.
 */
function renderEventKinopoiskDescription(film) {
  const description = normalizeKinopoiskText(film?.description || '');
  if (!description) {
    eventKpDescription.hidden = true;
    return false;
  }
  eventKpDescription.textContent = description;
  eventKpDescription.hidden = false;
  return true;
}

/**
 * Заполняет секцию «В ролях и озвучке» кружочками аватаров, именами и ролями актёров.
 * @param {*} staff Список участников из /staff.
 * @returns {boolean} True, если найден хотя бы один актёр.
 */
function renderEventKinopoiskCast(staff) {
  eventKpCastList.replaceChildren();
  const actors = extractStaffByProfession(staff, 'ACTOR');
  for (const person of actors) {
    eventKpCastList.append(createCastCard(person));
  }
  eventKpCastSection.hidden = actors.length === 0;
  return actors.length > 0;
}

/**
 * Заполняет секцию «Награды и номинации (N)» карточками премий.
 * @param {*} awardsData Ответ эндпоинта /awards.
 * @returns {boolean} True, если есть хотя бы одна награда или номинация.
 */
function renderEventKinopoiskAwards(awardsData) {
  eventKpAwardsList.replaceChildren();
  const awards = extractItemsArray(awardsData);
  eventKpAwardsHeading.textContent = `Награды и номинации (${awards.length})`;
  for (const award of awards) {
    eventKpAwardsList.append(createAwardCard(award));
  }
  eventKpAwardsSection.hidden = awards.length === 0;
  return awards.length > 0;
}

/**
 * Заполняет секцию «Интересные факты и киноляпы (N)»; список фактов скрыт по умолчанию до клика по тогглеру.
 * @param {*} factsData Ответ эндпоинта /facts.
 * @returns {boolean} True, если есть хотя бы один факт или киноляп.
 */
function renderEventKinopoiskFacts(factsData) {
  eventKpFactsList.replaceChildren();
  const facts = extractItemsArray(factsData);
  eventKpFactsHeading.textContent = `Интересные факты и киноляпы (${facts.length})`;
  for (const fact of facts) {
    const cleanText = stripHtmlToText(fact?.text || '');
    if (!cleanText) continue;
    eventKpFactsList.append(createFactCard(fact.type, cleanText));
  }
  const hasFacts = eventKpFactsList.childElementCount > 0;
  eventKpFactsSection.hidden = !hasFacts;
  eventKpFactsToggle.setAttribute('aria-expanded', 'false');
  eventKpFactsList.hidden = true;
  return hasFacts;
}

/**
 * Создаёт карточку одного актёра/актёра озвучки с круглым фото, именем и ролью.
 * @param {object} person Запись участника из /staff.
 * @returns {HTMLDivElement} Элемент карточки актёра.
 */
function createCastCard(person) {
  const card = document.createElement('div');
  card.className = 'event-kp-cast-card';
  const nameText = String(person.nameRu || person.nameEn || '').trim();
  const avatarWrap = document.createElement('div');
  avatarWrap.className = 'event-kp-cast-avatar';
  const photoUrl = parseSafeHttpUrl(person.posterUrl);
  if (photoUrl) {
    const img = document.createElement('img');
    img.src = photoUrl;
    img.alt = nameText;
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      img.remove();
      avatarWrap.textContent = nameText.slice(0, 1).toUpperCase();
    });
    avatarWrap.append(img);
  } else {
    avatarWrap.textContent = nameText.slice(0, 1).toUpperCase();
  }
  const name = document.createElement('div');
  name.className = 'event-kp-cast-name';
  name.textContent = nameText;
  card.append(avatarWrap, name);
  const roleText = String(person.description || '').trim();
  if (roleText) {
    const role = document.createElement('div');
    role.className = 'event-kp-cast-role';
    role.textContent = roleText;
    card.append(role);
  }
  return card;
}

/**
 * Создаёт карточку одной награды или номинации с иконкой премии.
 * @param {object} award Запись награды из /awards.
 * @returns {HTMLDivElement} Элемент карточки награды.
 */
function createAwardCard(award) {
  const card = document.createElement('div');
  card.className = 'event-kp-award-card';
  const icon = createAwardIcon(award?.name, Boolean(award?.win));
  const body = document.createElement('div');
  body.className = 'event-kp-award-body';
  const title = document.createElement('div');
  title.className = 'event-kp-award-title';
  const awardName = String(award?.name || 'Премия').trim();
  title.textContent = award?.year ? `${awardName} (${award.year})` : awardName;
  body.append(title);
  const nominationText = String(award?.nominationName || '').trim();
  if (nominationText) {
    const nomination = document.createElement('div');
    nomination.className = 'event-kp-award-nomination';
    nomination.textContent = nominationText;
    body.append(nomination);
  }
  card.append(icon, body);
  return card;
}

/**
 * Создаёт векторную иконку награды (статуэтка для «Оскара», кубок для прочих премий).
 * @param {string | undefined} awardName Название премии.
 * @param {boolean} isWin Признак победы (золотой оттенок) или номинации (серебряный).
 * @returns {SVGSVGElement} Встроенный SVG-элемент иконки.
 */
function createAwardIcon(awardName, isWin) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '26');
  svg.setAttribute('height', '26');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('event-kp-award-icon', isWin ? 'event-kp-award-icon--win' : 'event-kp-award-icon--nomination');
  const isOscar = /оскар|oscar/i.test(String(awardName || ''));
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('fill', 'currentColor');
  path.setAttribute(
    'd',
    isOscar
      ? 'M12 2a2.2 2.2 0 1 1 0 4.4A2.2 2.2 0 0 1 12 2Zm-2.4 5.4h4.8c.5 0 .9.4.9.9v2.9l-.9 1.6-.6 6.7h1.4v1.5H8.8v-1.5h1.4l-.6-6.7-.9-1.6V8.3c0-.5.4-.9.9-.9Z'
      : 'M6 3h12v2h3v3a4 4 0 0 1-4 4h-.5A5.5 5.5 0 0 1 13 14.9V18h3v2H8v-2h3v-3.1A5.5 5.5 0 0 1 7.5 12H7a4 4 0 0 1-4-4V5h3V3Zm-1 4v1a2 2 0 0 0 2 2h.1A5.5 5.5 0 0 1 6.5 7H5Zm14 0h-1.5a5.5 5.5 0 0 1-.6 3H17a2 2 0 0 0 2-2V7Z',
  );
  svg.append(path);
  return svg;
}

/**
 * Создаёт карточку одного факта или киноляпа с цветным бейджем типа.
 * @param {string} type Тип записи Кинопоиска ('BLOOPER' или 'FACT').
 * @param {string} text Очищенный от HTML-тегов текст факта.
 * @returns {HTMLDivElement} Элемент карточки факта.
 */
function createFactCard(type, text) {
  const card = document.createElement('div');
  card.className = 'event-kp-fact-card';
  const isBlooper = String(type || '').toUpperCase() === 'BLOOPER';
  const badge = document.createElement('span');
  badge.className = `event-kp-fact-badge ${isBlooper ? 'event-kp-fact-badge--blooper' : 'event-kp-fact-badge--fact'}`;
  badge.textContent = isBlooper ? 'КИНОЛЯП' : 'ФАКТ';
  const paragraph = document.createElement('p');
  paragraph.className = 'event-kp-fact-text';
  paragraph.textContent = text;
  card.append(badge, paragraph);
  return card;
}

/**
 * Создаёт компактный бейдж возраста или формата (0+, 3D, IMAX) в строке метаданных.
 * @param {string} text Подпись бейджа.
 * @returns {HTMLSpanElement} Элемент span.event-kp-badge.
 */
function createKinopoiskBadge(text) {
  const badge = document.createElement('span');
  badge.className = 'event-kp-badge';
  badge.textContent = text;
  return badge;
}

/**
 * Создаёт плашку рейтинга с цветным значением и подписью источника/голосов.
 * @param {string} scoreText Форматированная оценка (например, '7.5' или '86%').
 * @param {string} labelText Подпись источника (например, 'КП • 179K').
 * @param {string} scoreToneClass CSS-класс цвета оценки.
 * @returns {HTMLDivElement} Элемент плашки рейтинга.
 */
function createRatingPill(scoreText, labelText, scoreToneClass) {
  const pill = document.createElement('div');
  pill.className = 'event-kp-rating-pill';
  const score = document.createElement('span');
  score.className = `event-kp-rating-score ${scoreToneClass}`;
  score.textContent = scoreText;
  const label = document.createElement('span');
  label.className = 'event-kp-rating-label';
  label.textContent = labelText;
  pill.append(score, label);
  return pill;
}

/**
 * Выбирает CSS-класс цвета числового рейтинга по стандартным порогам Кинопоиска.
 * @param {number} score Числовая оценка от 0 до 10.
 * @returns {string} Имя CSS-класса оттенка оценки.
 */
function resolveRatingToneClass(score) {
  if (score >= RATING_HIGH_THRESHOLD) return 'event-kp-rating-score--high';
  if (score >= RATING_MID_THRESHOLD) return 'event-kp-rating-score--mid';
  return 'event-kp-rating-score--low';
}

/**
 * Форматирует год или диапазон лет выхода фильма/сериала.
 * @param {object} film Объект film из ответа Кинопоиска.
 * @returns {string} Строка года либо пустая строка.
 */
function formatKinopoiskYear(film) {
  if (film.serial && film.startYear) {
    if (film.endYear && film.endYear !== film.startYear) return `${film.startYear}–${film.endYear}`;
    return film.completed ? String(film.startYear) : `${film.startYear}–...`;
  }
  return film.year ? String(film.year) : '';
}

/**
 * Переводит длительность фильма из минут в строку вида «1 ч 36 мин».
 * @param {number | null | undefined} minutes Длительность в минутах.
 * @returns {string} Человекочитаемая длительность либо пустая строка.
 */
function formatKinopoiskLength(minutes) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return '';
  const hours = Math.floor(minutes / 60);
  const mins = Math.round(minutes % 60);
  if (hours > 0 && mins > 0) return `${hours} ч ${mins} мин`;
  if (hours > 0) return `${hours} ч`;
  return `${mins} мин`;
}

/**
 * Преобразует возрастной рейтинг Кинопоиска вида 'age0' в '0+'.
 * @param {string | null | undefined} rawAgeLimits Значение поля ratingAgeLimits.
 * @returns {string} Строка вида '0+' либо пустая строка.
 */
function formatAgeLimit(rawAgeLimits) {
  const match = String(rawAgeLimits || '').match(/^age(\d+)$/i);
  return match ? `${match[1]}+` : '';
}

/**
 * Сокращает счётчик голосов до формата '179K' или '1.2M'.
 * @param {number | null | undefined} count Количество оценок.
 * @returns {string} Сокращённая строка либо пустая строка.
 */
function formatVoteCount(count) {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return '';
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}K`;
  return String(count);
}

/**
 * Выбирает участников фильма с указанной ролью (DIRECTOR, ACTOR и т.д.).
 * @param {*} staff Массив или объект { items } из /staff.
 * @param {string} professionKey Ключ профессии Кинопоиска.
 * @returns {Array<object>} Отфильтрованный список участников.
 */
function extractStaffByProfession(staff, professionKey) {
  const list = extractItemsArray(staff);
  return list.filter((person) => person && person.professionKey === professionKey);
}

/**
 * Извлекает массив элементов из ответа API формата [...] или { items: [...] }.
 * @param {*} collection Сырое значение раздела kinopoisk_info.
 * @returns {Array<object>} Массив элементов (пустой при отсутствии данных).
 */
function extractItemsArray(collection) {
  if (Array.isArray(collection)) return collection;
  if (Array.isArray(collection?.items)) return collection.items;
  return [];
}

/**
 * Нормализует пробелы и переносы в текстовых описаниях Кинопоиска.
 * @param {string} rawText Исходная строка описания.
 * @returns {string} Очищенная строка.
 */
function normalizeKinopoiskText(rawText) {
  return String(rawText || '').replace(/\s+/g, ' ').trim();
}

/**
 * Безопасно извлекает чистый текст из HTML-фрагмента факта Кинопоиска без вставки HTML в DOM.
 * DOMParser разбирает строку в изолированном документе без выполнения скриптов и загрузки ресурсов,
 * декодируя HTML-сущности (&#171;, &mdash; и др.) и убирая ссылки/теги.
 * @param {string} rawHtml Строка факта из API Кинопоиска.
 * @returns {string} Чистый текст для безопасной записи в textContent.
 */
function stripHtmlToText(rawHtml) {
  if (typeof rawHtml !== 'string' || !rawHtml.trim()) return '';
  const parsed = new DOMParser().parseFromString(rawHtml, 'text/html');
  return normalizeKinopoiskText(parsed.body?.textContent || '');
}

/**
 * Вычисляет URL постера для открытой карточки #event-dialog с учётом настройки и live-ввода YouTube.
 * @returns {string | null} Проверенный URL постера либо null.
 */
function resolveEventDialogPosterUrl() {
  if (!state.posterSettings.showDialogPosters) return null;
  const event = state.selectedEvent;
  if (event && event.status !== 'scheduled') {
    return parseSafeHttpUrl(event.poster);
  }
  const kind = document.querySelector('#event-kind').value;
  if (kind === 'media') {
    const youtubeId = extractYouTubeVideoId(document.querySelector('#event-media-url').value);
    if (youtubeId) return `https://i.ytimg.com/vi/${youtubeId}/mqdefault.jpg`;
    return event?.kpid ? parseSafeHttpUrl(event.poster) : null;
  }
  return event?.kpid ? parseSafeHttpUrl(event.poster) : null;
}

/**
 * Проверяет, принадлежит ли URL миниатюре YouTube (горизонтальное соотношение 16:9).
 * @param {string | null} posterUrl URL постера.
 * @returns {boolean} True для доменов миниатюр YouTube.
 */
function isYouTubePosterUrl(posterUrl) {
  if (!posterUrl) return false;
  try {
    const host = new URL(posterUrl).hostname.replace(/^www\./, '');
    return host === 'i.ytimg.com' || host === 'img.youtube.com';
  } catch {
    return false;
  }
}

/**
 * Извлекает 11-символьный идентификатор видео YouTube из ссылки формы для live-превью постера.
 * @param {string} rawUrl Значение поля ссылки #event-media-url.
 * @returns {string | null} Идентификатор видео YouTube либо null.
 */
function extractYouTubeVideoId(rawUrl) {
  const safeUrl = parseSafeHttpUrl(rawUrl);
  if (!safeUrl) return null;
  const parsedUrl = new URL(safeUrl);
  const host = parsedUrl.hostname.replace(/^www\./, '').replace(/^m\./, '');
  if (host === 'youtu.be') {
    const id = parsedUrl.pathname.slice(1).split('/')[0];
    return /^[\w-]{11}$/.test(id) ? id : null;
  }
  if (host !== 'youtube.com') return null;
  const videoParam = parsedUrl.searchParams.get('v');
  if (videoParam && /^[\w-]{11}$/.test(videoParam)) return videoParam;
  const pathMatch = parsedUrl.pathname.match(/^\/(?:shorts|embed|live)\/([\w-]{11})/);
  return pathMatch ? pathMatch[1] : null;
}

/**
 * Показывает или скрывает кликабельную ссылку kpid в карточке события.
 * @param {object | null} event Выбранное событие или null при создании.
 * @returns {void} Обновляет href, textContent и видимость блока ссылки.
 */
function renderEventKpid(event) {
  const kpidField = document.querySelector('#event-kpid-field');
  const kpidLink = document.querySelector('#event-kpid-link');
  const safeUrl = parseSafeHttpUrl(event?.kpid);
  if (!safeUrl) {
    kpidLink.removeAttribute('href');
    kpidLink.textContent = '';
    kpidField.hidden = true;
    return;
  }
  kpidLink.href = safeUrl;
  kpidLink.target = '_blank';
  kpidLink.rel = 'noopener noreferrer';
  kpidLink.textContent = String(event.kpid).trim();
  kpidField.hidden = false;
}

/**
 * Проверяет, что строка является абсолютной ссылкой со схемой http: или https:.
 * @param {*} rawUrl Проверяемое значение поля kpid.
 * @returns {string | null} Безопасный URL для атрибута href либо null.
 */
function parseSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const parsedUrl = new URL(rawUrl.trim());
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') return null;
    return parsedUrl.href;
  } catch {
    return null;
  }
}

/**
 * Переключает поля и кнопки карточки события между режимом редактирования и «только чтение».
 * В режиме «только чтение» скрывает поле «Название», так как оно уже показано в заголовке карточки.
 * @param {object | null} event Сохранённое событие либо null при создании.
 * @param {boolean} [forceReadOnly=false] Принудительно включает режим только для чтения.
 * @returns {void} Обновляет disabled у всех полей формы, видимость поля «Название» и кнопок действий.
 */
function applyEventFormAccessState(event, forceReadOnly = false) {
  const isReadOnly = forceReadOnly
      || !canEditCalendar()
      || !state.isClockSynchronized
      || Boolean(event && event.status !== 'scheduled');
  const isEditing = Boolean(event);
  document.querySelector('#event-kind').disabled = isEditing || isReadOnly;
  document.querySelector('#event-title').disabled = isReadOnly;
  document.querySelector('#event-title-field').hidden = isReadOnly;
  document.querySelector('#event-media-url').disabled = isReadOnly;
  document.querySelector('#event-command-query').disabled = isReadOnly;
  document.querySelector('#event-skip-current').disabled = isReadOnly;
  document.querySelector('#event-start').disabled = isReadOnly;
  document.querySelector('#event-end').disabled = isReadOnly;
  document.querySelector('#save-event').hidden = isReadOnly;
  updateEventAction(event, isReadOnly);
}

/**
 * Показывает заголовок формы с русским названием статуса; для failed выделяет его красным.
 * @param {object | null} event Выбранное событие или null при создании.
 * @param {boolean} isEditing Признак открытия существующего события.
 * @returns {void} Ничего не возвращает.
 */
function renderEventFormTitle(event, isEditing) {
  const title = document.querySelector('#event-form-title');
  title.replaceChildren();
  if (!isEditing) {
    title.textContent = 'Новое событие';
    return;
  }
  title.append(`${event.title} — `);
  const statusLabel = document.createElement('span');
  statusLabel.textContent = EVENT_STATUS_LABELS[event.status] || event.status;
  if (event.status === 'failed') {
    statusLabel.className = 'event-status-label--error';
  }
  title.append(statusLabel);
}

/**
 * Показывает единственное допустимое действие выбранного события и кнопку лога/ошибки.
 * @param {object | null} event Выбранная запись расписания.
 * @param {boolean} isReadOnly Признак запрета редактирования scheduled-события.
 * @returns {void} Выставляет подпись, стиль и видимость кнопок действия и лога.
 */
function updateEventAction(event, isReadOnly) {
  const eventAction = document.querySelector('#event-action');
  const errorAction = document.querySelector('#event-error-action');
  const errorActionLabel = document.querySelector('#event-error-action-label');
  const hasDeletePermission = hasPlaylistDeletePermission();
  const canCancelScheduledEvent = Boolean(
      event
      && event.status === 'scheduled'
      && hasDeletePermission
      && !isReadOnly,
  );
  const canDeletePast = canDeleteNonScheduledEvent(event);
  eventAction.hidden = !canCancelScheduledEvent && !canDeletePast;
  eventAction.textContent = event?.status === 'scheduled' ? 'Отменить событие' : 'Удалить событие';
  const isCommandSentLog = event?.status === 'command_sent' && Boolean(event.error_message);
  const isFailedError = event?.status === 'failed' && Boolean(event.error_message);
  errorAction.hidden = !isCommandSentLog && !isFailedError;
  errorAction.classList.toggle('error-button', Boolean(isFailedError));
  eventErrorPanel.classList.toggle('event-error-panel--neutral', Boolean(isCommandSentLog));
  if (errorActionLabel) {
    errorActionLabel.textContent = isCommandSentLog ? 'Лог бота' : 'Ошибка выполнения';
  }
  if (errorAction.hidden) {
    eventErrorPanel.hidden = true;
    errorAction.setAttribute('aria-expanded', 'false');
  }
}

/**
 * Возвращает серверное время, округлённое вверх до 15-минутного слота.
 * @returns {Date} Время на ближайшем будущем четвертьчасовом слоте по оценке часов сервера.
 */
function getSuggestedStart() {
  const nowMs = getServerNow().getTime();
  const nextSlotMs = Math.ceil((nowMs + CALENDAR_SLOT_MS) / CALENDAR_SLOT_MS) * CALENDAR_SLOT_MS;
  return new Date(nextSlotMs);
}

/**
 * Форматирует локальную дату для input datetime-local без смещения UTC.
 * @param {Date} date Дата в часовом поясе браузера.
 * @returns {string} Значение формата YYYY-MM-DDTHH:mm.
 */
function toLocalInputValue(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Сохраняет новое событие или изменение формы с одной повторной авторизацией.
 * @returns {Promise<void>} Завершается после ответа сервера и обновления календаря.
 */
async function saveFormEvent() {
  if (state.isSaving || !canEditCalendar()) return;
  const input = readEventForm();
  if (!input) return;
  state.isSaving = true;
  setSaveButtonDisabled(true);
  try {
    const saved = state.selectedEvent
        ? await updateEvent(state.selectedEvent, input)
        : await createEvent(input);
    applyCalendarChange({ type: 'upsert', event: saved });
    calendarDialog.close();
    setCalendarStatus('');
  } catch (error) {
    showEventError(error.message);
  } finally {
    state.isSaving = false;
    setSaveButtonDisabled(false);
  }
}

/**
 * Читает и проверяет значения формы относительно серверного времени.
 * @returns {object | null} Поля события либо null при некорректной форме или несинхронизированных часах.
 */
function readEventForm() {
  const startAt = new Date(document.querySelector('#event-start').value);
  const endAt = new Date(document.querySelector('#event-end').value);
  const kind = document.querySelector('#event-kind').value;
  if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime()) || endAt <= startAt) {
    showEventError('Укажите корректные начало и окончание.');
    return null;
  }
  if (!state.isClockSynchronized) {
    showEventError('Часы ещё синхронизируются с сервером, попробуйте через секунду.');
    return null;
  }
  const currentMinuteStartMs = Math.floor(getServerNow().getTime() / MINUTE_MS) * MINUTE_MS;
  if (startAt.getTime() < currentMinuteStartMs) {
    showEventError('Начало не может быть раньше текущей минуты по времени сервера.');
    return null;
  }
  if (kind === 'command') {
    const commandQuery = document.querySelector('#event-command-query').value;
    if (!commandQuery) {
      showEventError('Введите текст команды для бота.');
      return null;
    }
    return buildFormEventPayload('command', { command_query: commandQuery }, startAt, endAt);
  }
  const linkField = kind === 'moovieapi' ? 'rezka_url' : 'media_url';
  return buildFormEventPayload(kind, { [linkField]: document.querySelector('#event-media-url').value }, startAt, endAt);
}

/**
 * Возвращает ссылку события для поля «Ссылка»: rezka_url для moovieapi или media_url для медиа.
 * @param {object | null | undefined} event Событие календаря.
 * @returns {string} URL для поля #event-media-url.
 */
function resolveEventLinkValue(event) {
  if (event?.kind === 'moovieapi') return event.rezka_url || '';
  return event?.media_url || '';
}

/**
 * Синхронизирует селект типа события, показывая опцию «Ссылка на резку» только для событий moovieapi.
 * @param {object | null} event Выбранное событие или null при создании.
 * @param {boolean} isEditing Признак открытия существующего события.
 * @returns {void} Выставляет видимость опции moovieapi и текущее значение селекта.
 */
function syncEventKindSelect(event, isEditing) {
  const kindSelect = document.querySelector('#event-kind');
  const moovieApiOption = kindSelect.querySelector('option[value="moovieapi"]');
  if (moovieApiOption) {
    moovieApiOption.hidden = event?.kind !== 'moovieapi';
  }
  kindSelect.value = isEditing ? (event.kind || 'media') : 'command';
}

/**
 * Собирает общие поля payload из формы события календаря.
 * @param {string} kind Тип события ('command', 'media' или 'moovieapi').
 * @param {object} extraFields Поля конкретного типа события.
 * @param {Date} startAt Время начала события.
 * @param {Date} endAt Время окончания события.
 * @returns {object} Готовый объект для createEvent или updateEvent.
 */
function buildFormEventPayload(kind, extraFields, startAt, endAt) {
  return {
    kind,
    title: document.querySelector('#event-title').value,
    ...extraFields,
    start_at: startAt.toISOString(),
    end_at: endAt.toISOString(),
    skip_current: document.querySelector('#event-skip-current').checked,
  };
}

/**
 * Создаёт событие через пользовательский socket или защищённый admin API.
 * @param {object} input Проверенные поля формы.
 * @returns {Promise<object>} Сохранённая запись события.
 */
async function createEvent(input) {
  if (isAdminCalendar) return (await fetchAdminApi('/events', jsonRequest('POST', input))).event;
  return writeWithAuthorization('event:create', input);
}

/**
 * Изменяет время и поля события с использованием версии из сервера.
 * @param {object} existing Сохранённая версия события.
 * @param {object} input Новые поля формы.
 * @returns {Promise<object>} Сохранённая запись события.
 */
async function updateEvent(existing, input) {
  const payload = { ...input, id: existing.id, version: existing.version };
  if (isAdminCalendar) {
    return (await fetchAdminApi(`/events/${encodeURIComponent(existing.id)}`, jsonRequest('PUT', payload))).event;
  }
  return writeWithAuthorization('event:update', payload);
}

/**
 * Создаёт параметры JSON-запроса admin API.
 * @param {string} method HTTP-метод.
 * @param {object} body Тело JSON-запроса.
 * @returns {RequestInit} Параметры запроса.
 */
function jsonRequest(method, body) {
  return { method, body: JSON.stringify(body) };
}

/**
 * Отправляет Socket.IO-запись и проходит auth-flow ровно один раз после not_authorized.
 * @param {string} eventName Имя операции записи connector.
 * @param {object} payload Данные операции.
 * @returns {Promise<object>} Сохранённое событие из ack.
 * @throws {Error} Если сервер отклонил запрос либо challenge не был подтверждён.
 */
async function writeWithAuthorization(eventName, payload) {
  const result = await emitAuthorizedAction(eventName, payload);
  return result.event;
}

/**
 * Отправляет защищённое действие Socket.IO, при необходимости один раз запрашивая PM-авторизацию.
 * @param {string} eventName Имя события connector.
 * @param {object} payload Данные операции.
 * @returns {Promise<object>} Полный успешный ответ ack от сервера.
 * @throws {Error} Если сервер отклонил операцию либо PM-challenge не подтверждён.
 */
async function emitAuthorizedAction(eventName, payload) {
  let result = await emitWrite(eventName, payload);
  if (!result.ok && result.code === 'not_authorized') {
    await requestAuthorization();
    result = await emitWrite(eventName, payload);
  }
  if (!result.ok) throw new Error(result.message || 'Операцию выполнить не удалось');
  return result;
}

/**
 * Ожидает ack Socket.IO с ограничением времени.
 * @param {string} eventName Имя события connector.
 * @param {object} payload Данные операции.
 * @returns {Promise<object>} Результат ack.
 * @throws {Error} Если сокет отключён или не ответил вовремя.
 */
function emitWrite(eventName, payload) {
  return new Promise((resolve, reject) => {
    if (!state.socket?.connected) {
      reject(new Error('Нет подключения к серверу календаря'));
      return;
    }
    const timeout = window.setTimeout(
        /**
         * Отказывает, когда сервер не прислал ack вовремя.
         * @returns {void} Отклоняет ожидание операции.
         */
        () => reject(new Error('Сервер не подтвердил операцию вовремя')),
        WRITE_ACK_TIMEOUT_MS,
    );
    state.socket.emit(eventName, payload, (result) => {
      window.clearTimeout(timeout);
      resolve(result || { ok: false, code: 'invalid', message: 'Пустой ответ сервера' });
    });
  });
}

/**
 * Запрашивает новый grant и передаёт challenge loader-мосту.
 * @returns {Promise<object>} Подтверждённый actor.
 * @throws {Error} Если сокет отключён, сервер отказал или grant не получен за TTL.
 */
function requestAuthorization() {
  if (state.pendingAuthorization) return state.pendingAuthorization;
  if (!state.socket?.connected) return Promise.reject(new Error('Нет подключения к серверу календаря'));

  state.pendingAuthorization = new Promise((resolve, reject) => {
    const timeout = window.setTimeout(
        /**
         * Завершает ожидание, если пользователь не подтвердил challenge.
         * @returns {void} Отклоняет ожидание grant.
         */
        () => resolvePendingAuthorization(new Error('Подтверждение не получено; откройте календарь из комнаты CyTube')),
        AUTH_WAIT_MS,
    );
    state.pendingAuthorizationCleanup = () => window.clearTimeout(timeout);
    state.pendingAuthorizationResolve = resolve;
    state.pendingAuthorizationReject = reject;
    state.socket.emit('edit:request', (result) => {
      if (!result?.ok) resolvePendingAuthorization(new Error(result?.message || 'Не удалось запросить подтверждение'));
      else setCalendarStatus('');
    });
  });
  return state.pendingAuthorization;
}

/**
 * Завершает текущий auth-flow и очищает его ссылки.
 * @param {Error | null} error Причина отказа или null при получении grant.
 * @param {object} [actor=null] Подтверждённый пользователь.
 * @returns {void} Разрешает либо отклоняет ожидающий Promise.
 */
function resolvePendingAuthorization(error, actor = null) {
  if (!state.pendingAuthorization) return;
  state.pendingAuthorizationCleanup?.();
  const resolve = state.pendingAuthorizationResolve;
  const reject = state.pendingAuthorizationReject;
  state.pendingAuthorization = null;
  state.pendingAuthorizationCleanup = null;
  state.pendingAuthorizationResolve = null;
  state.pendingAuthorizationReject = null;
  if (error) reject(error);
  else resolve(actor);
}

/**
 * Передаёт только challenge ожидаемого формата родительской странице CyTube.
 * @param {string} challenge Код challenge от серверного auth-модуля.
 * @returns {void} Отправляет типизированное сообщение или показывает отсутствие моста.
 */
function forwardChallengeToRoom(challenge) {
  if (!/^[0-9a-f]{32}$/.test(challenge || '')) return;
  if (window.parent === window) {
    setCalendarStatus('Чтобы редактировать, откройте календарь кнопкой в комнате CyTube.');
    return;
  }
  const parentOrigin = resolveEmbeddedParentOrigin();
  if (!parentOrigin) {
    setCalendarStatus('Не удалось определить комнату CyTube для подтверждения.');
    return;
  }
  window.parent.postMessage({ type: 'send-proof', challenge }, parentOrigin);
}

/**
 * Сохраняет перенос или изменение длительности, откатывая календарь при отказе сервера.
 * @param {import('@fullcalendar/core').EventApi} event Изменённое событие.
 * @param {() => void} revert Возвращает событие к прежнему времени.
 * @returns {Promise<void>} Завершается после ответа сервера.
 */
async function saveChangedTime(event, revert) {
  const existing = state.events.get(event.id);
  if (!existing) {
    revert();
    return;
  }
  try {
    const changed = await updateEvent(existing, {
      kind: existing.kind,
      title: existing.title,
      media_url: existing.media_url,
      rezka_url: existing.rezka_url,
      command_query: existing.command_query,
      start_at: event.start.toISOString(),
      end_at: event.end?.toISOString() || new Date(event.start.getTime() + DEFAULT_EVENT_DURATION_MS).toISOString(),
      skip_current: existing.skip_current === true,
    });
    applyCalendarChange({ type: 'upsert', event: changed });
  } catch (error) {
    revert();
    showEventError(error.message);
  }
}

/**
 * Отменяет запланированное событие безвозвратным удалением через нужный транспорт.
 * @returns {Promise<void>} Завершается после ответа сервера и обновления календаря.
 */
async function cancelSelectedEvent() {
  const event = state.selectedEvent;
  if (!event || !window.confirm(`Удалить событие «${event.title}»? Оно исчезнет из календаря.`)) return;
  try {
    let deleted;
    if (isAdminCalendar) {
      deleted = (await fetchAdminApi(
          `/events/${encodeURIComponent(event.id)}/cancel`,
          jsonRequest('POST', { version: event.version }),
      )).event;
    } else {
      deleted = await writeWithAuthorization('event:cancel', { id: event.id, version: event.version });
    }
    applyCalendarChange({ type: 'remove', event: deleted });
    calendarDialog.close();
    setCalendarStatus('');
  } catch (error) {
    showEventError(error.message);
  }
}

/**
 * Выполняет отмену scheduled-события или hard delete любого другого статуса.
 * @returns {Promise<void>} Завершается после серверного действия и синхронизации календаря.
 */
async function performSelectedEventAction() {
  const event = state.selectedEvent;
  if (!event) return;
  if (event.status === 'scheduled') {
    await cancelSelectedEvent();
    return;
  }
  await deleteSelectedEvent();
}

/**
 * Удаляет выбранное несcheduled событие (включая watched) для админа или обладателя playlistdelete.
 * @returns {Promise<void>} Завершается после hard delete и синхронизации календаря.
 */
async function deleteSelectedEvent() {
  const event = state.selectedEvent;
  if (!canDeleteNonScheduledEvent(event)) {
    showEventError('Удаление доступно только администратору или пользователю с правом playlistdelete.');
    return;
  }
  let warning = '';
  if (event.status === 'processing') {
    warning = '\n\nВыполнение уже началось, удаление не гарантирует отмену действия в CyTube.';
  }
  if (!window.confirm(`Удалить событие «${event.title}» без возможности восстановления?${warning}`)) return;

  try {
    const deleted = isAdminCalendar
        ? (await fetchAdminApi(`/events/${encodeURIComponent(event.id)}`, jsonRequest('DELETE', {}))).event
        : await writeWithAuthorization('event:deletePast', { id: event.id });
    applyCalendarChange({ type: 'remove', event: deleted });
    calendarDialog.close();
    setCalendarStatus('');
  } catch (error) {
    showEventError(error.message);
  }
}

/**
 * Проверяет клиентскую видимость hard delete для событий вне scheduled (включая watched); сервер повторно проверяет права.
 * @param {object | null} event Выбранное событие календаря.
 * @returns {boolean} True, если админ или пользователь с правом playlistdelete открыл несcheduled событие.
 */
function canDeleteNonScheduledEvent(event) {
  return Boolean(
      event
      && event.status !== 'scheduled'
      && hasPlaylistDeletePermission(),
  );
}

/**
 * Определяет наличие роли администратора или права комнаты playlistdelete у текущего пользователя.
 * @returns {boolean} True для HTTP Basic администратора либо подтверждённого участника с правом playlistdelete.
 */
function hasPlaylistDeletePermission() {
  if (isAdminCalendar) return Boolean(state.actor?.isAdmin);
  return Boolean(state.actor?.isAdmin || state.actor?.canDeleteNonScheduledEvents);
}

/**
 * Показывает предупреждение о прерывании текущего элемента.
 * @returns {void} Синхронизирует текст с checkbox skip_current.
 */
function updateSkipWarning() {
  document.querySelector('#skip-warning').hidden = !document.querySelector('#event-skip-current').checked;
}

/**
 * Переключает поля медиа и команды и синхронизирует обязательность полей формы.
 * @param {{skipHeaderSync?: boolean}} [options] Опции обновления; skipHeaderSync подавляет промежуточный рендер шапки.
 * @returns {void} Показывает только раздел выбранного типа.
 */
function updateEventKindFields(options = {}) {
  const isCommand = document.querySelector('#event-kind').value === 'command';
  document.querySelector('#media-fields').hidden = isCommand;
  document.querySelector('#command-fields').hidden = !isCommand;
  document.querySelector('#event-media-url').required = !isCommand;
  document.querySelector('#event-command-query').required = isCommand;
  if (!options.skipHeaderSync) {
    syncEventDialogHeader();
  }
}

/**
 * Применяет серверную конфигурацию календаря, включая порог MIN_CREATE_RANK и настройки постеров.
 * @param {{commands?: Array<object>, minCreateRank?: number, posterSettings?: {showChipPosters?: boolean, showDialogPosters?: boolean}} | null} config Конфигурация из события config.
 * @returns {void} Сохраняет порог ранга, настройки постеров и пересчитывает доступность редактирования.
 */
function applyServerConfig(config) {
  if (typeof config?.minCreateRank === 'number' && Number.isFinite(config.minCreateRank)) {
    state.minCreateRank = config.minCreateRank;
  }
  if (typeof config?.cytubeOrigin === 'string' && config.cytubeOrigin) {
    state.cytubeOrigin = config.cytubeOrigin;
    if (isEmbeddedCalendar && !isAdminCalendar) {
      requestParentAdminAccess();
    }
  }
  if (typeof config?.minAdminRank === 'number' && Number.isFinite(config.minAdminRank)) {
    applyMinAdminRank(config.minAdminRank);
  }
  if (config?.posterSettings) {
    applyPosterSettings(config.posterSettings);
  }
  if (config?.placeholderSettings) {
    applyPlaceholderSettings(config.placeholderSettings);
  }
  populateCommandOptions(config?.commands || []);
  updateCalendarEditingState();
}

/**
 * Применяет пакет обновлённых настроек из события settings:changed.
 * @param {{posterSettings?: object, placeholderSettings?: {skipPlaceholder?: boolean}} | null | undefined} payload Пакет настроек.
 * @returns {void} Обновляет настройки постеров и состояние кнопки автоскипа видео-заглушки.
 */
function applySettingsUpdate(payload) {
  if (payload?.posterSettings) {
    applyPosterSettings(payload.posterSettings);
  }
  if (payload?.placeholderSettings) {
    applyPlaceholderSettings(payload.placeholderSettings);
  }
  if (typeof payload?.minAdminRank === 'number' && Number.isFinite(payload.minAdminRank)) {
    applyMinAdminRank(payload.minAdminRank);
  }
}

/**
 * Обновляет локальное состояние автоскипа видео-заглушки и синхронизирует кнопку ⏭ в комнате CyTube.
 * @param {{skipPlaceholder?: boolean} | null | undefined} nextSettings Настройки видео-заглушки с сервера.
 * @returns {void} Сохраняет флаг и отправляет его родительскому окну комнаты.
 */
function applyPlaceholderSettings(nextSettings) {
  if (typeof nextSettings?.skipPlaceholder !== 'boolean') return;
  state.placeholderSettings = { skipPlaceholder: nextSettings.skipPlaceholder };
  state.isPlaceholderStateLoaded = true;
  notifyParentPlaceholderSkipState();
}

/**
 * Определяет origin родительской страницы комнаты CyTube по document.referrer или серверному cytubeOrigin.
 * @returns {string | null} Origin родительского окна либо null, если календарь не встроен.
 */
function resolveEmbeddedParentOrigin() {
  if (!isEmbeddedCalendar || window.parent === window) return null;
  if (document.referrer) {
    try {
      return new URL(document.referrer).origin;
    } catch {
      // Переходим к резервному origin из серверного config, если браузер обрезал Referer.
    }
  }
  return state.cytubeOrigin || null;
}

/**
 * Передаёт актуальное состояние автоскипа видео-заглушки кнопке ⏭ в #plcontrol родительской комнаты CyTube.
 * @param {string} [errorMessage=''] Сообщение об ошибке последней попытки переключения.
 * @returns {void} Отправляет postMessage родительскому окну комнаты.
 */
function notifyParentPlaceholderSkipState(errorMessage = '') {
  const parentOrigin = resolveEmbeddedParentOrigin();
  if (!parentOrigin) return;
  window.parent.postMessage(
      {
        type: 'placeholder-skip-state',
        skipPlaceholder: state.placeholderSettings.skipPlaceholder,
        loaded: state.isPlaceholderStateLoaded,
        pending: state.isTogglingPlaceholderSkip,
        error: errorMessage,
      },
      parentOrigin,
  );
}

/**
 * Обрабатывает команды кнопки ⏭ из #plcontrol родительской страницы комнаты CyTube.
 * @param {MessageEvent} messageEvent Сообщение postMessage от родительского окна комнаты.
 * @returns {void} Отправляет текущее состояние или запускает переключение автоскипа.
 */
function handleRoomBridgeMessage(messageEvent) {
  const parentOrigin = resolveEmbeddedParentOrigin();
  if (!parentOrigin || messageEvent.source !== window.parent || messageEvent.origin !== parentOrigin) {
    return;
  }
  const messageType = messageEvent.data?.type;
  if (messageType === 'admin-access-state') {
    state.canOpenAdmin = Boolean(messageEvent.data?.allowed);
    syncAdminAccessState();
    return;
  }
  if (messageType === 'request-placeholder-skip-state') {
    notifyParentPlaceholderSkipState();
    return;
  }
  if (messageType === 'toggle-placeholder-skip') {
    void togglePlaceholderSkipFromRoom();
  }
}

/**
 * Переключает автоскип прикреплённого видео-заглушки по нажатию кнопки ⏭ модератором в комнате CyTube.
 * Если пользователь ещё не авторизован (не кликал на календарь), сначала проходит тот же PM-challenge
 * авторизации, что и при клике на календарь, после чего сразу выполняет переключение кнопки.
 * @returns {Promise<void>} Завершается после ответа сервера и уведомления родительского окна.
 */
async function togglePlaceholderSkipFromRoom() {
  if (state.isTogglingPlaceholderSkip || !state.isPlaceholderStateLoaded) return;
  if (!state.socket?.connected) {
    notifyParentPlaceholderSkipState('Нет подключения к серверу календаря');
    return;
  }
  if (!state.botOnline) {
    notifyParentPlaceholderSkipState('Бот не готов к работе');
    return;
  }
  const nextSkipPlaceholder = !state.placeholderSettings.skipPlaceholder;
  state.isTogglingPlaceholderSkip = true;
  notifyParentPlaceholderSkipState();
  try {
    if (!state.actor) {
      await requestAuthorization();
    }
    const result = await emitAuthorizedAction('settings:placeholderSkip', {
      skipPlaceholder: nextSkipPlaceholder,
    });
    const confirmedSkip = typeof result?.placeholderSettings?.skipPlaceholder === 'boolean'
        ? result.placeholderSettings.skipPlaceholder
        : nextSkipPlaceholder;
    state.placeholderSettings = { skipPlaceholder: confirmedSkip };
    state.isPlaceholderStateLoaded = true;
    state.isTogglingPlaceholderSkip = false;
    notifyParentPlaceholderSkipState();
  } catch (error) {
    state.isTogglingPlaceholderSkip = false;
    notifyParentPlaceholderSkipState(error?.message || 'Не удалось переключить автоскип');
  }
}

/**
 * Применяет флаги отображения постер-фона для чипсов и карточки #event-dialog.
 * @param {{showChipPosters?: boolean, showDialogPosters?: boolean} | null | undefined} nextSettings Новые флаги постеров.
 * @returns {void} Перерисовывает чипсы и обновляет открытую карточку при изменении настроек.
 */
function applyPosterSettings(nextSettings) {
  if (!nextSettings || typeof nextSettings !== 'object') return;
  const nextShowChipPosters = typeof nextSettings.showChipPosters === 'boolean'
      ? nextSettings.showChipPosters
      : state.posterSettings.showChipPosters;
  const nextShowDialogPosters = typeof nextSettings.showDialogPosters === 'boolean'
      ? nextSettings.showDialogPosters
      : state.posterSettings.showDialogPosters;
  const chipsChanged = nextShowChipPosters !== state.posterSettings.showChipPosters;
  state.posterSettings = {
    showChipPosters: nextShowChipPosters,
    showDialogPosters: nextShowDialogPosters,
  };
  if (chipsChanged && state.calendar && state.events.size > 0) {
    rerenderCalendarEvents();
  }
  if (calendarDialog.open) {
    syncEventDialogHeader();
  }
}

/**
 * Перерисовывает события в FullCalendar, чтобы применить смену флага постер-фона чипсов.
 * @returns {void} Обновляет DOM всех событий без потери локального индекса state.events.
 */
function rerenderCalendarEvents() {
  state.calendar.batchRendering(() => {
    state.calendar.removeAllEvents();
    for (const event of state.events.values()) {
      state.calendar.addEvent(toCalendarEvent(event));
    }
  });
  applyCalendarFilters();
}

/**
 * Принимает same-origin сообщение об изменении настроек постеров от родительской страницы админки.
 * @param {MessageEvent} messageEvent Сообщение postMessage из вкладки «Настройки» админки.
 * @returns {void} Применяет обновлённые флаги к встроенному /admin/calendar.
 */
function handleAdminPosterSettingsMessage(messageEvent) {
  if (messageEvent.origin !== window.location.origin) return;
  if (messageEvent.data?.type !== 'admin-poster-settings') return;
  applyPosterSettings(messageEvent.data.posterSettings);
}

/**
 * Обработчик серверной конфигурации (оставлен для совместимости с событием config).
 * @returns {void} Ничего не делает в режиме прямой отправки текста в PM.
 */
function populateCommandOptions() {
  // Выбор шаблонов отключён: команда вводится в текстовое поле и уходит в PM как есть.
}

/**
 * Проверяет, относится ли событие календаря к видео с YouTube.
 * @param {object | null | undefined} sourceEvent Исходная запись события.
 * @returns {boolean} True, если тип медиа, ссылка или постер принадлежат YouTube.
 */
function isYouTubeCalendarEvent(sourceEvent) {
  if (!sourceEvent) return false;
  if (sourceEvent.media_type === 'yt') return true;
  if (extractYouTubeVideoId(sourceEvent.media_url)) return true;
  return isYouTubePosterUrl(sourceEvent.poster);
}

/**
 * Применяет фильтры шапки полного календаря (показ YouTube-видео и «Мои события»).
 * @returns {void} Скрывает или показывает события в зависимости от состояния фильтров и режима.
 */
function applyCalendarFilters() {
  const onlyMine = !state.isCompactMode && mineOnlyCheckbox.checked;
  const hideYouTube = !state.isCompactMode && !showYouTubeCheckbox.checked;
  for (const event of state.calendar.getEvents()) {
    const isMine = String(event.extendedProps.created_by || '').toLowerCase()
        === String(state.actor?.username || '').toLowerCase();
    const isYouTube = isYouTubeCalendarEvent(event.extendedProps?.source);
    const isHidden = (onlyMine && !isMine) || (hideYouTube && isYouTube);
    const nextDisplay = isHidden ? 'none' : 'auto';
    if (event.display !== nextDisplay) {
      event.setProp('display', nextDisplay);
    }
  }
}

/**
 * Отображает ошибку доступности CyTube-бота; когда бот готов, скрывает статус.
 * @param {boolean} online Признак готовности бота.
 * @returns {void} Обновляет индикатор состояния.
 */
function updateBotStatus(online) {
  state.botOnline = Boolean(online);
  const message = getBotStatusMessage(state.botOnline);
  botStatusElement.textContent = message;
  botStatusElement.hidden = !message;
  botStatusElement.classList.toggle('online', state.botOnline);
  botStatusElement.classList.toggle('offline', !state.botOnline);
  updateCalendarEditingState();
  if (state.botOnline && !isAdminCalendar && !state.isCompactMode && !state.actor && window.parent !== window) {
    requestExpandAuthorization();
  }
}

/**
 * Формирует текст ошибки недоступности бота; при готовности возвращает пустую строку.
 * @param {boolean} online Признак готовности бота.
 * @returns {string} Текст ошибки или пустая строка, если бот готов.
 */
function getBotStatusMessage(online) {
  if (online) return '';
  if (isAdminCalendar) return 'Бот недоступен: расписание можно менять, выполнение ждёт подключения';
  return 'Бот недоступен: календарь доступен только для чтения';
}

/**
 * Синхронизирует часы браузера с сервером, который проверяет время события.
 * @returns {Promise<void>} Завершается после получения корректной серверной метки времени из `/state`.
 * @throws {Error} Если endpoint состояния недоступен или возвращает некорректное время.
 */
async function synchronizeServerClock() {
  const requestStartedAt = Date.now();
  const performanceStartedAt = performance.now();
  const response = await fetch('/state', { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const serverState = await response.json();
  const serverTimeMs = Date.parse(serverState.timestamp);
  if (!Number.isFinite(serverTimeMs)) throw new Error('В ответе сервера отсутствует корректное время');
  const requestDurationMs = performance.now() - performanceStartedAt;
  const clientMidpointMs = requestStartedAt + requestDurationMs / 2;
  const wasSynchronized = state.isClockSynchronized;
  state.serverClockOffsetMs = serverTimeMs - clientMidpointMs;
  state.isClockSynchronized = true;
  if (!wasSynchronized) setCalendarStatus('');
  updateCalendarEditingState();
}

/**
 * Возвращает оценку текущего времени сервера.
 * @returns {Date} Current time adjusted by the measured server/browser clock offset.
 */
function getServerNow() {
  return new Date(Date.now() + state.serverClockOffsetMs);
}

/**
 * Обновляет доступность календарной записи и открытой карточки с учётом прав пользователя, бота и часов.
 * @returns {void} Обновляет доступность создания, переноса, выбора интервала и полей открытой формы.
 */
function updateCalendarEditingState() {
  const canEdit = !state.isCompactMode && canEditCalendar();
  const createEventButton = document.querySelector('#calendar .fc-createEvent-button');
  if (createEventButton) {
    createEventButton.disabled = !canEdit;
  }
  state.calendar?.setOption('editable', canEdit);
  state.calendar?.setOption('selectable', canEdit);
  state.calendar?.setOption('eventDurationEditable', canEdit);
  if (calendarDialog.open) {
    applyEventFormAccessState(state.selectedEvent, false);
  }
  syncAdminAccessState();
}

/**
 * Проверяет право пользователя на редактирование календаря по роли админа или порогу MIN_CREATE_RANK.
 * @returns {boolean} True для администратора либо подтверждённого пользователя с рангом не ниже MIN_CREATE_RANK.
 */
function hasEventWriteRights() {
  if (isAdminCalendar) return Boolean(state.actor?.isAdmin);
  if (!state.actor) return false;
  if (typeof state.actor.canCreateEvents === 'boolean') return state.actor.canCreateEvents;
  return typeof state.actor.rank === 'number' && state.actor.rank >= state.minCreateRank;
}

/**
 * Разрешает запись при наличии прав пользователя, готовности бота (в room-режиме) и синхронизированных часах.
 * @returns {boolean} True при доступной авторизации, достаточном ранге и синхронизированном времени.
 */
function canEditCalendar() {
  const hasRequiredAuthority = isAdminCalendar
      ? hasEventWriteRights()
      : state.botOnline && hasEventWriteRights();
  return hasRequiredAuthority && state.isClockSynchronized;
}

/**
 * Блокирует кнопку сохранения на время сетевого изменения.
 * @param {boolean} disabled Признак блокировки.
 * @returns {void} Обновляет состояние кнопки.
 */
function setSaveButtonDisabled(disabled) {
  document.querySelector('#save-event').disabled = disabled;
}

/**
 * Показывает ошибку в диалоге без вставки HTML.
 * @param {string} message Текст отказа или конфликта.
 * @returns {void} Обновляет доступное для чтения сообщение.
 */
function showEventError(message) {
  eventError.textContent = message;
  eventError.hidden = false;
}

/**
 * Показывает ошибку статуса календаря; при пустом сообщении скрывает блок.
 * @param {string} message Текст ошибки либо пустая строка для очистки.
 * @returns {void} Обновляет область role=status.
 */
function setCalendarStatus(message) {
  const text = message || '';
  statusElement.textContent = text;
  statusElement.hidden = !text;
}

void initializeCalendarPage();
