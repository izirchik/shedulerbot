// Запускает HTTP-сервер и обслуживает статические страницы и endpoint состояния.
// Endpoint не обращается к БД; защищённый admin API использует bot/scheduler.
// Не владеет состоянием бизнес-модулей и не исполняет их бизнес-логику.

import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createLogger, runWithTraceId } from './logger.js';
import { createAdminRouter } from './admin/index.js';
import { createWebhookRouter } from './webhook/index.js';

const log = createLogger('web');
const TEST_PAGE_DIR = fileURLToPath(new URL('../public/test', import.meta.url));
const CALENDAR_DIR = fileURLToPath(new URL('../public/calendar', import.meta.url));
const ADMIN_DIR = fileURLToPath(new URL('../public/admin', import.meta.url));
const FULLCALENDAR_DIR = fileURLToPath(new URL('../node_modules/@fullcalendar', import.meta.url));
// Проверка UUID идентификатора события для точечного чтения kinopoisk_info без ошибки приведения типов в PostgreSQL.
const EVENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Время кеширования неизменяемых метаданных Кинопоиска в браузере (5 минут, в секундах).
const KINOPOISK_CACHE_MAX_AGE_SECONDS = 300;
// Статический мост не содержит конфигурацию; секреты и адрес бота встраиваются после JSON-экранирования.
/* global window, document, MutationObserver, requestAnimationFrame, Node, sheduler_contrebutors */
/**
 * Встраивает календарь в плейсхолдер #motd #calendar и оставляет ограниченный мост подтверждения личности.
 * Функция не вызывается на сервере — её исходный код сериализуется через `.toString()` для `/loader.js`.
 * @param {{serviceOrigin: string, calendarUrl: string, botName: string}} settings Настройки загрузчика.
 * @returns {void} Ничего не возвращает; повторный запуск скрипта игнорируется.
 */
const LOADER_SCRIPT_TEMPLATE = (settings) => {
  'use strict';
  const FRAME_ID = 'cytube-scheduler-frame';
  const SKIP_BUTTON_ID = 'cytube-scheduler-skip-placeholder-btn';
  // Начальная и запасная высота компактного iframe календаря в MOTD до замера изнутри; единица — px.
  const FRAME_COMPACT_HEIGHT = '198px';
  // Минимальная высота развёрнутого календаря в MOTD (совпадает с min-height #calendar); единица — px.
  const FRAME_FULL_MIN_HEIGHT_PX = 360;
  // Доля высоты окна браузера для развёрнутого iframe календаря (половина экрана).
  const FRAME_FULL_VIEWPORT_RATIO = 0.5;
  const FRAME_STYLE = 'width:100%;height:198px;border:0;display:block;border-radius:8px;background:#0a0a0a;transition:height 160ms ease';
  const HIDDEN_BRIDGE_FRAME_STYLE = 'display:none;width:0;height:0;border:0';
  // Порог ранга модератора в CyTube (Rank.Moderator = 2).
  const MODERATOR_RANK = 2;
  // Значение минимального ранга CyTube по умолчанию для кнопки «Админ» (3 — Rank.Admin).
  const DEFAULT_ADMIN_BUTTON_MIN_RANK = 3;
  // CLIENT появляется только после логина, поэтому ждём его короткими шагами; единица — миллисекунды.
  const FEATURE_FLAG_POLL_MS = 500;
  // Максимальное время ожидания всплывающего окна PM после отправки challenge; единица — миллисекунды.
  const CHALLENGE_PM_CLOSE_TIMEOUT_MS = 5000;
  // Страховочный таймаут разблокировки кнопки ⏭ при обрыве ответа iframe (поверх AUTH_WAIT_MS); единица — миллисекунды.
  const SKIP_TOGGLE_TIMEOUT_MS = 60000;
  if (window.__cytubeSchedulerLoader) return;
  window.__cytubeSchedulerLoader = true;
  let activeFrame = null;
  let isCompactMode = true;
  let isObservingRoom = false;
  let syncScheduled = false;
  let stopChallengePmWatcher = null;
  let skipPlaceholderEnabled = null;
  let isSkipPlaceholderPending = false;
  let toggleQueuedOnLoad = false;
  let skipPlaceholderError = '';
  let skipToggleTimeoutId = null;
  let boundCyTubeSocket = null;
  let lastObservedRank = null;
  let lastObservedAdminAccess = null;
  let minAdminRank = typeof settings.minAdminRank === 'number' && Number.isFinite(settings.minAdminRank)
      ? settings.minAdminRank
      : DEFAULT_ADMIN_BUTTON_MIN_RANK;

  /**
   * Вычисляет высоту iframe развёрнутого календаря в половину высоты окна браузера.
   * @returns {string} CSS-значение высоты (px или max(..., 50vh)).
   */
  function resolveFullFrameHeight() {
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight || 0;
    if (viewportHeight <= 0) {
      return `max(${FRAME_FULL_MIN_HEIGHT_PX}px, ${FRAME_FULL_VIEWPORT_RATIO * 100}vh)`;
    }
    const targetHeight = Math.max(
        FRAME_FULL_MIN_HEIGHT_PX,
        Math.round(viewportHeight * FRAME_FULL_VIEWPORT_RATIO),
    );
    return `${targetHeight}px`;
  }

  /**
   * Создаёт iframe календаря с текущими настройками.
   * @returns {HTMLIFrameElement} Готовый iframe.
   */
  function createFrame() {
    const frame = document.createElement('iframe');
    frame.id = FRAME_ID;
    frame.title = 'Календарь расписания';
    frame.src = settings.calendarUrl;
    frame.referrerPolicy = 'origin';
    frame.style.cssText = FRAME_STYLE;
    frame.addEventListener('load', notifyFrameAdminAccess);
    return frame;
  }

  /**
   * Встраивает календарь в плейсхолдер MOTD, если тот появился или был перерисован.
   * Если ранее для кнопки ⏭ был создан скрытый мост-iframe, переносит его в MOTD и делает видимым.
   * @returns {void} Ничего не возвращает; без плейсхолдера или при выключенном флаге не монтирует в MOTD.
   */
  function syncCalendar() {
    if (!isFeatureEnabled()) return;
    const placeholder = document.querySelector('#motd #calendar');
    if (!placeholder) return;
    if (activeFrame && activeFrame.isConnected && placeholder.contains(activeFrame)) return;
    activeFrame = document.getElementById(FRAME_ID) || createFrame();
    if (activeFrame.dataset.bridgeOnly === '1') {
      delete activeFrame.dataset.bridgeOnly;
      activeFrame.hidden = false;
      activeFrame.style.cssText = FRAME_STYLE;
      activeFrame.style.height = isCompactMode ? FRAME_COMPACT_HEIGHT : resolveFullFrameHeight();
    }
    placeholder.replaceChildren(activeFrame);
  }

  /**
   * Проверяет, обладает ли текущий пользователь комнаты CyTube рангом модератора (>= 2).
   * @returns {boolean} True для модераторов, администраторов канала и владельцев.
   */
  function isRoomModerator() {
    const client = window.CLIENT;
    if (!client || typeof client.rank !== 'number') return false;
    const requiredRank = typeof window.Rank?.Moderator === 'number'
        ? window.Rank.Moderator
        : MODERATOR_RANK;
    return client.rank >= requiredRank;
  }

  /**
   * Гарантирует наличие подключённого iframe-моста к серверу для работы кнопки ⏭,
   * даже если в MOTD комнаты нет плейсхолдера #calendar или календарь скрыт флагом CALENDAR_USERS.
   * @returns {void} Создаёт скрытый iframe при отсутствии активного видимого календаря.
   */
  function ensureBridgeFrame() {
    if (activeFrame && activeFrame.isConnected) return;
    activeFrame = document.getElementById(FRAME_ID) || createFrame();
    if (activeFrame.isConnected) return;
    activeFrame.dataset.bridgeOnly = '1';
    activeFrame.hidden = true;
    activeFrame.style.cssText = HIDDEN_BRIDGE_FRAME_STYLE;
    document.body.appendChild(activeFrame);
  }

  /**
   * Запрашивает у встроенного iframe текущее состояние переключателя автоскипа видео-заглушки.
   * @returns {void} Отправляет postMessage в iframe сервиса, если он уже доступен.
   */
  function requestPlaceholderSkipState() {
    if (!activeFrame || !activeFrame.contentWindow) return;
    activeFrame.contentWindow.postMessage(
        { type: 'request-placeholder-skip-state' },
        settings.serviceOrigin,
    );
  }

  /**
   * Сообщает встроенному iframe календаря, доступна ли текущему пользователю кнопка «Админ».
   * @returns {void} Отправляет postMessage с флагом доступа в iframe сервиса.
   */
  function notifyFrameAdminAccess() {
    if (!activeFrame || !activeFrame.contentWindow) return;
    const allowed = canAccessAdminButton();
    lastObservedAdminAccess = allowed;
    activeFrame.contentWindow.postMessage(
        { type: 'admin-access-state', allowed },
        settings.serviceOrigin,
    );
  }

  /**
   * Отправляет обновлённый флаг доступа к админке при смене пользователя, ранга или списка sheduler_contrebutors.
   * @returns {void} Уведомляет iframe только при изменении вычисленного флага.
   */
  function syncAdminAccessState() {
    const currentAccess = canAccessAdminButton();
    if (currentAccess === lastObservedAdminAccess) return;
    lastObservedAdminAccess = currentAccess;
    notifyFrameAdminAccess();
  }

  /**
   * Запускает страховочный таймер ожидания ответа от iframe при переключении кнопки ⏭.
   * @returns {void} Сбрасывает флаг ожидания при превышении лимита времени.
   */
  function armSkipToggleTimeout() {
    if (skipToggleTimeoutId !== null) window.clearTimeout(skipToggleTimeoutId);
    skipToggleTimeoutId = window.setTimeout(() => {
      skipToggleTimeoutId = null;
      if (!isSkipPlaceholderPending) return;
      isSkipPlaceholderPending = false;
      toggleQueuedOnLoad = false;
      skipPlaceholderError = 'превышено время ожидания ответа';
      updateSkipPlaceholderButton();
    }, SKIP_TOGGLE_TIMEOUT_MS);
  }

  /**
   * Обрабатывает нажатие модератора на кнопку ⏭ в #plcontrol и отправляет команду переключения в iframe-мост.
   * Если состояние с сервера ещё загружается, ставит клик в очередь и выполняет его сразу после загрузки моста.
   * @returns {void} Блокирует кнопку на время challenge/сохранения и инициирует переключение.
   */
  function handleSkipPlaceholderClick() {
    if (!isRoomModerator()) return;
    ensureBridgeFrame();
    if (!activeFrame || !activeFrame.contentWindow || isSkipPlaceholderPending) return;
    isSkipPlaceholderPending = true;
    skipPlaceholderError = '';
    updateSkipPlaceholderButton();
    armSkipToggleTimeout();
    if (skipPlaceholderEnabled === null) {
      toggleQueuedOnLoad = true;
      requestPlaceholderSkipState();
      return;
    }
    activeFrame.contentWindow.postMessage(
        { type: 'toggle-placeholder-skip' },
        settings.serviceOrigin,
    );
  }

  /**
   * Создаёт кнопку ⏭ для панели управления плейлистом #plcontrol.
   * @returns {HTMLButtonElement} Кнопка переключения автоскипа видео-заглушки.
   */
  function createSkipPlaceholderButton() {
    const button = document.createElement('button');
    button.id = SKIP_BUTTON_ID;
    button.type = 'button';
    button.textContent = '⏭';
    button.addEventListener('click', handleSkipPlaceholderClick);
    return button;
  }

  /**
   * Обновляет визуальное состояние, доступность и подсказку кнопки ⏭ в #plcontrol.
   * @param {HTMLButtonElement | null} [targetButton=null] Элемент кнопки либо null для поиска по id.
   * @returns {void} Синхронизирует классы Bootstrap и title кнопки с серверным состоянием.
   */
  function updateSkipPlaceholderButton(targetButton = null) {
    const button = targetButton || document.getElementById(SKIP_BUTTON_ID);
    if (!button) return;
    if (skipPlaceholderEnabled === null) {
      button.className = 'btn btn-sm btn-default';
      button.disabled = isSkipPlaceholderPending;
      button.setAttribute('aria-pressed', 'false');
      button.title = isSkipPlaceholderPending
          ? 'Автоскип видео-заглушки: авторизация и переключение…'
          : 'Автоскип видео-заглушки: нажмите для переключения';
      return;
    }
    const isEnabled = skipPlaceholderEnabled === true;
    button.className = isEnabled ? 'btn btn-sm btn-success active' : 'btn btn-sm btn-default';
    button.disabled = isSkipPlaceholderPending;
    button.setAttribute('aria-pressed', String(isEnabled));
    if (isSkipPlaceholderPending) {
      button.title = 'Автоскип видео-заглушки: авторизация и сохранение…';
      return;
    }
    if (skipPlaceholderError) {
      const stateLabel = isEnabled ? 'включён' : 'выключен';
      button.title = 'Автоскип видео-заглушки (' + stateLabel + ') — ' + skipPlaceholderError;
      return;
    }
    button.title = isEnabled
        ? 'Автоскип видео-заглушки: включён (нажмите, чтобы выключить)'
        : 'Автоскип видео-заглушки: выключен (нажмите, чтобы включить)';
  }

  /**
   * Монтирует кнопку ⏭ в #plcontrol для модераторов комнаты и удаляет её для остальных пользователей.
   * @returns {void} Синхронизирует наличие кнопки в #plcontrol и мост-iframe.
   */
  function syncModeratorSkipControl() {
    const plControl = document.getElementById('plcontrol');
    const existingButton = document.getElementById(SKIP_BUTTON_ID);
    if (!plControl || !isRoomModerator()) {
      if (existingButton) existingButton.remove();
      if (!isRoomModerator() && activeFrame && activeFrame.dataset.bridgeOnly === '1') {
        activeFrame.remove();
        activeFrame = null;
      }
      return;
    }
    ensureBridgeFrame();
    const button = existingButton || createSkipPlaceholderButton();
    const isNewMount = !plControl.contains(button);
    if (isNewMount) {
      plControl.appendChild(button);
      requestPlaceholderSkipState();
    }
    updateSkipPlaceholderButton(button);
  }

  /**
   * Подписывается на смену ранга и логина в сокете комнаты CyTube, чтобы сразу показать или скрыть кнопку ⏭.
   * @returns {void} Однократно привязывает слушатели к текущему экземпляру window.socket.
   */
  function bindCyTubeRankEvents() {
    const roomSocket = window.socket;
    if (!roomSocket || roomSocket === boundCyTubeSocket || typeof roomSocket.on !== 'function') return;
    boundCyTubeSocket = roomSocket;
    roomSocket.on('rank', scheduleSync);
    roomSocket.on('login', scheduleSync);
  }

  /**
   * Выполняет одну отложенную синхронизацию календаря в MOTD и кнопки ⏭ в #plcontrol.
   * @returns {void} Ничего не возвращает.
   */
  function flushSync() {
    syncScheduled = false;
    bindCyTubeRankEvents();
    syncCalendar();
    syncModeratorSkipControl();
    syncAdminAccessState();
  }

  /**
   * Планирует одну синхронизацию на кадр, чтобы не реагировать на каждое сообщение чата.
   * @returns {void} Ничего не возвращает.
   */
  function scheduleSync() {
    if (syncScheduled) return;
    syncScheduled = true;
    requestAnimationFrame(flushSync);
  }

  /**
   * Следит за DOM комнаты: MOTD и #plcontrol могут появляться или перерисовываться после входа.
   * @returns {void} Ничего не возвращает.
   */
  function observeRoom() {
    if (isObservingRoom) {
      scheduleSync();
      return;
    }
    isObservingRoom = true;
    // MutationObserver — встроенный DOM API, а не класс проекта: без него не поймать поздний MOTD.
    const observer = new MutationObserver(scheduleSync);
    observer.observe(document.body, {childList: true, subtree: true});
    window.addEventListener('load', scheduleSync);
    scheduleSync();
  }
  /**
   * Извлекает имя собеседника из заголовка PM-панели без текста дочерних кнопок.
   * @param {Element} heading Элемент .panel-heading окна PM.
   * @returns {string} Имя пользователя в заголовке в нижнем регистре.
   */
  function getPmHeadingName(heading) {
    let text = '';
    for (const node of heading.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) text += node.textContent || '';
    }
    return text.trim().toLowerCase();
  }

  /**
   * Ищет видимую кнопку закрытия всплывающего окна PM с настроенным ботом через jQuery.
   * @returns {object | null} jQuery-объект кнопки закрытия либо null.
   */
  function findVisibleBotPmCloseButton() {
    const jq = window.jQuery || window.$;
    if (typeof jq !== 'function') return null;
    const botName = String(settings.botName || '').trim().toLowerCase();
    if (!botName) return null;
    let found = null;
    jq('.panel-heading').each((_, heading) => {
      if (getPmHeadingName(heading) !== botName) return;
      const closeButton = jq(heading).find('button.close');
      if (closeButton.length && closeButton.is(':visible')) {
        found = closeButton.first();
        return false;
      }
      return undefined;
    });
    return found;
  }

  /**
   * Одноразово отслеживает появление окна PM бота после отправки challenge и закрывает его через jQuery click.
   * @returns {void} Ничего не возвращает; уже открытое пользователем окно PM не трогает.
   */
  function watchChallengePmPopup() {
    if (stopChallengePmWatcher) stopChallengePmWatcher();
    // Если окно PM с ботом уже видимо до отправки challenge, не закрываем его.
    if (findVisibleBotPmCloseButton()) return;
    if (!document.body) return;
    const closeIfAppeared = () => {
      const closeButton = findVisibleBotPmCloseButton();
      if (!closeButton) return;
      if (stopChallengePmWatcher) stopChallengePmWatcher();
      // Отложенный jQuery click даёт CyTube завершить синхронную навеску обработчиков на кнопку закрытия.
      window.setTimeout(() => closeButton.click(), 0);
    };
    const observer = new MutationObserver(closeIfAppeared);
    const timeoutId = window.setTimeout(() => {
      if (stopChallengePmWatcher) stopChallengePmWatcher();
    }, CHALLENGE_PM_CLOSE_TIMEOUT_MS);
    stopChallengePmWatcher = () => {
      observer.disconnect();
      window.clearTimeout(timeoutId);
      stopChallengePmWatcher = null;
    };
    // Следим и за style/class: CyTube может переиспользовать скрытую PM-панель вместо создания новой.
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class'],
    });
  }

  /**
   * Проверяет origin, источник и challenge перед отправкой единственного разрешённого PM.
   * @param {MessageEvent} event Сообщение от iframe календаря.
   * @returns {void} Отправляет AUTH challenge только аккаунту настроенного бота.
   */
  window.addEventListener('message', (event) => {
    if (!activeFrame || event.origin !== settings.serviceOrigin || event.source !== activeFrame.contentWindow) return;
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'calendar-mode' && typeof message.compact === 'boolean') {
      isCompactMode = message.compact;
      if (activeFrame.dataset.bridgeOnly === '1') return;
      if (message.compact && typeof message.height === 'number' && message.height >= 120 && message.height <= 900) {
        activeFrame.style.height = Math.ceil(message.height) + 'px';
      } else {
        activeFrame.style.height = message.compact ? FRAME_COMPACT_HEIGHT : resolveFullFrameHeight();
      }
      return;
    }
    if (message.type === 'request-admin-access') {
      notifyFrameAdminAccess();
      return;
    }
    if (message.type === 'admin-rank-setting'
      && typeof message.minAdminRank === 'number'
      && Number.isFinite(message.minAdminRank)) {
      minAdminRank = message.minAdminRank;
      syncAdminAccessState();
      return;
    }
    if (message.type === 'placeholder-skip-state') {
      const isStateLoaded = typeof message.skipPlaceholder === 'boolean' && message.loaded !== false;
      if (isStateLoaded) {
        skipPlaceholderEnabled = message.skipPlaceholder;
      }
      if (isStateLoaded && toggleQueuedOnLoad && activeFrame && activeFrame.contentWindow) {
        toggleQueuedOnLoad = false;
        isSkipPlaceholderPending = true;
        updateSkipPlaceholderButton();
        activeFrame.contentWindow.postMessage(
            { type: 'toggle-placeholder-skip' },
            settings.serviceOrigin,
        );
        return;
      }
      if (!toggleQueuedOnLoad) {
        isSkipPlaceholderPending = Boolean(message.pending);
      }
      if (!isSkipPlaceholderPending && skipToggleTimeoutId !== null) {
        window.clearTimeout(skipToggleTimeoutId);
        skipToggleTimeoutId = null;
      }
      skipPlaceholderError = typeof message.error === 'string' ? message.error : '';
      updateSkipPlaceholderButton();
      return;
    }
    if (message.type !== 'send-proof' || typeof message.challenge !== 'string') return;
    if (!/^[0-9a-f]{32}$/.test(message.challenge)) return;
    const socket = window.socket;
    if (!socket || typeof socket.emit !== 'function') return;
    watchChallengePmPopup();
    socket.emit('pm', {
      to: settings.botName,
      msg: 'Авторизация для редактирования календаря. Key: ' + message.challenge,
      meta: {},
    });
  });

  window.addEventListener('resize', () => {
    if (!isCompactMode && activeFrame && activeFrame.isConnected && activeFrame.dataset.bridgeOnly !== '1') {
      activeFrame.style.height = resolveFullFrameHeight();
    }
  });

  /**
   * Разбирает список имён пользователей из строки (через запятую), массива или Set.
   * @param {unknown} rawUsers Сырое значение глобальной переменной списка пользователей.
   * @param {boolean} [lowerCase=false] Приводить ли имена к нижнему регистру.
   * @returns {Set<string> | null} Непустое множество имён либо null.
   */
  function parseUserNameList(rawUsers, lowerCase = false) {
    if (rawUsers == null) return null;
    const items = typeof rawUsers === 'string'
        ? rawUsers.split(',')
        : (Array.isArray(rawUsers) || rawUsers instanceof Set ? Array.from(rawUsers) : []);
    const allowedUsers = new Set();
    for (const item of items) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      const userName = lowerCase ? trimmed.toLowerCase() : trimmed;
      if (userName) allowedUsers.add(userName);
    }
    return allowedUsers.size > 0 ? allowedUsers : null;
  }

  /**
   * Извлекает список разрешённых пользователей из window.CALENDAR_USERS.
   * @returns {Set<string> | null} Множество имён пользователей или null, если ограничение не задано.
   */
  function getAllowedUserNames() {
    return parseUserNameList(window.CALENDAR_USERS, false);
  }

  /**
   * Извлекает список пользователей с доступом к кнопке админки из глобальной переменной sheduler_contrebutors.
   * @returns {Set<string> | null} Множество имён в нижнем регистре либо null, если переменная не задана.
   */
  function getSchedulerContributorNames() {
    // Проверяем как свойство window, так и глобальную лексическую область (const/let в Channel JS).
    const rawContributors = typeof window.sheduler_contrebutors !== 'undefined'
        ? window.sheduler_contrebutors
        : (typeof sheduler_contrebutors !== 'undefined' ? sheduler_contrebutors : null);
    return parseUserNameList(rawContributors, true);
  }

  /**
   * Проверяет, указан ли текущий пользователь CyTube в глобальной переменной sheduler_contrebutors.
   * @returns {boolean} True, если имя пользователя присутствует в списке sheduler_contrebutors.
   */
  function isSchedulerContributor() {
    const contributors = getSchedulerContributorNames();
    if (!contributors) return false;
    const userName = typeof window.CLIENT?.name === 'string' ? window.CLIENT.name.trim().toLowerCase() : '';
    return Boolean(userName) && contributors.has(userName);
  }

  /**
   * Проверяет, имеет ли текущий пользователь CyTube ранг не ниже текущего порога minAdminRank.
   * @returns {boolean} True для пользователей с рангом не ниже minAdminRank.
   */
  function hasAdminButtonRank() {
    const client = window.CLIENT;
    return Boolean(client) && typeof client.rank === 'number' && client.rank >= minAdminRank;
  }

  /**
   * Определяет, доступна ли текущему пользователю кнопка «Админ» (ранг >= 3 или список sheduler_contrebutors).
   * @returns {boolean} True, если пользователь имеет право открывать оверлей /admin.
   */
  function canAccessAdminButton() {
    return hasAdminButtonRank() || isSchedulerContributor();
  }

  /**
   * Проверяет feature-флаг по window.CALENDAR_USERS и имени текущего пользователя CyTube.
   * @returns {boolean} Признак, что календарь разрешено показывать.
   */
  function isFeatureEnabled() {
    const allowedUsers = getAllowedUserNames();
    if (!allowedUsers) return true;
    const client = window.CLIENT;
    return Boolean(client) && allowedUsers.has(client.name);
  }

  /**
   * Запускает наблюдение за комнатой и отслеживает появление/смену CLIENT.rank после логина.
   * @returns {void} Подключает DOM-наблюдатель для календаря или кнопки ⏭ модератора.
   */
  function startWhenEnabled() {
    if (isFeatureEnabled() || isRoomModerator()) {
      observeRoom();
    }
    window.setInterval(() => {
      const currentRank = typeof window.CLIENT?.rank === 'number' ? window.CLIENT.rank : null;
      if (currentRank !== lastObservedRank) {
        lastObservedRank = currentRank;
        if (isObservingRoom) {
          scheduleSync();
        }
      }
      if (!isObservingRoom && (isFeatureEnabled() || isRoomModerator())) {
        observeRoom();
      }
      syncAdminAccessState();
    }, FEATURE_FLAG_POLL_MS);
  }

  if (document.body) {
    startWhenEnabled();
  } else {
    document.addEventListener('DOMContentLoaded', startWhenEnabled);
  }
};

/**
 * Создаёт HTTP-приложение и запускает его на заданном порту.
 * Шаги: собрать Express-приложение → подключить middleware и маршруты → слушать порт.
 * @param {object} config Настройки HTTP-сервера и диагностики.
 * @param {object | null} [bot=null] Фасад CyTube-бота или null до его запуска.
 * @param {object | null} [scheduler=null] Фасад планировщика или null до его запуска.
 * @param {object | null} [db=null] Фасад БД для чтения cached телеметрии без SQL.
 * @param {object | null} [moovieApi=null] Клиент сервиса moovieapi для проксирования логов в админке.
 * @returns {{app: object, server: object}} Express-приложение и запущенный HTTP-сервер.
 * @throws {Error} Если Express не может создать или запустить HTTP-сервер.
 */
function startWeb(config, bot = null, scheduler = null, db = null, moovieApi = null) {
  log.info({ port: config.port }, 'Запуск HTTP-сервера');
  const app = buildApp(config, bot, scheduler, db, moovieApi);
  const server = listen(app, config.port);
  return { app, server };
}

/**
 * Собирает middleware и маршруты HTTP-приложения.
 * @param {object} config Настройки HTTP-приложения.
 * @param {object | null} bot Фасад CyTube-бота или null до его запуска.
 * @param {object | null} scheduler Фасад планировщика или null до его запуска.
 * @param {object | null} db Фасад БД для чтения cached телеметрии без SQL.
 * @param {object | null} [moovieApi=null] Клиент сервиса moovieapi или null для создания из config.
 * @returns {object} Готовое Express-приложение.
 */
function buildApp(config, bot, scheduler, db, moovieApi = null) {
  const app = express();
  app.disable('x-powered-by');
  app.use(createHttpLogger());
  app.use('/test', express.static(path.join(TEST_PAGE_DIR)));
  app.use('/calendar', setCalendarHeaders(config));
  app.get('/calendar/api/events/:id/kinopoisk', createEventKinopoiskHandler(db));
  app.use('/calendar', express.static(CALENDAR_DIR, { index: 'index.html' }));
  app.get('/loader.js', createLoaderHandler(config, scheduler));
  app.use('/vendor/fullcalendar', express.static(FULLCALENDAR_DIR, { fallthrough: false, maxAge: '1d' }));

  /**
   * Формирует ответ состояния без запроса к БД.
   * @param {object} request HTTP-запрос.
   * @param {object} response HTTP-ответ.
   * @returns {void} Отправляет JSON-ответ со статусом HTTP 200.
   */
  function respondToState(request, response) {
    handleState(request, response, config, bot, scheduler);
  }

  app.get('/state', respondToState);
  if (hasAdminConfiguration(config) && bot && scheduler && db) {
    const requireAdminAuth = createAdminBasicAuth(config);
    app.use('/admin-assets', requireAdminAuth);
    app.get('/admin-assets/admin.css', setPrivatePageHeaders, sendAdminStylesheet);
    app.get('/admin-assets/admin.js', setPrivatePageHeaders, sendAdminScript);
    mountAdminRoutes(app, config, bot, scheduler, db, moovieApi, requireAdminAuth);
  }
  if (config.webhookSecret && scheduler) {
    app.use(
      '/api/webhook',
      express.json({ limit: '200kb', strict: true }),
      createWebhookRouter({ config, scheduler }),
    );
  }
  return app;
}

/**
 * Подключает страницы и API админки по фиксированным URL с обязательным HTTP Basic.
 * @param {object} app Express-приложение.
 * @param {object} config Настройки публичного origin.
 * @param {object} bot Фасад CyTube-бота.
 * @param {object} scheduler Фасад планировщика.
 * @param {object} db Фасад БД для чтения cached телеметрии.
 * @param {object | null} moovieApi Клиент сервиса moovieapi или null.
 * @param {import('express').RequestHandler} requireAdminAuth Проверяет HTTP Basic credentials.
 * @returns {void} Регистрирует закрытые страницы и API-маршруты.
 */
function mountAdminRoutes(app, config, bot, scheduler, db, moovieApi, requireAdminAuth) {
  app.use('/admin', requireAdminAuth);
  app.get('/admin', setAdminPageHeaders(config), sendAdminPage);
  app.get('/admin/calendar', setCalendarHeaders(config), setPrivatePageHeaders, sendCalendarPage);
  app.use(
      '/admin/api',
      setPrivatePageHeaders,
      express.json({ limit: '64kb', strict: true }),
      createAdminRouter({ config, bot, scheduler, db, moovieApi }),
  );
}

/**
 * Проверяет наличие пары credentials перед монтированием админки.
 * @param {object} config Настройки административного доступа.
 * @returns {boolean} True, если обе Basic credentials заданы.
 */
function hasAdminConfiguration(config) {
  return Boolean(config.adminUser && config.adminPassword);
}

/**
 * Создаёт HTTP Basic middleware с fail-closed challenge для всей админ-поверхности.
 * @param {{adminUser: string, adminPassword: string}} config Учетные данные из окружения.
 * @returns {import('express').RequestHandler} Middleware с проверкой Authorization.
 */
function createAdminBasicAuth(config) {
  return (request, response, next) => {
    const credentials = readBasicCredentials(request.get('authorization'));
    if (credentials && matchesAdminCredentials(credentials, config)) {
      next();
      return;
    }

    response.set({
      'WWW-Authenticate': 'Basic realm="Scheduler admin", charset="UTF-8"',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.status(401).type('text/plain').send('Authentication required');
  };
}

/**
 * Разбирает строго сформированный Basic-заголовок и UTF-8 пару user:password.
 * @param {string | undefined} authorization Значение HTTP Authorization.
 * @returns {{username: string, password: string} | null} Credentials либо null при malformed header.
 */
function readBasicCredentials(authorization) {
  if (typeof authorization !== 'string') return null;
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/i.exec(authorization);
  if (!match) return null;

  const encodedCredentials = match[1];
  const credentialBytes = Buffer.from(encodedCredentials, 'base64');
  if (credentialBytes.toString('base64') !== encodedCredentials) return null;

  let decodedCredentials;
  try {
    decodedCredentials = new TextDecoder('utf-8', { fatal: true }).decode(credentialBytes);
  } catch {
    return null;
  }

  const separatorIndex = decodedCredentials.indexOf(':');
  if (separatorIndex < 1) return null;
  return {
    username: decodedCredentials.slice(0, separatorIndex),
    password: decodedCredentials.slice(separatorIndex + 1),
  };
}

/**
 * Сверяет обе Basic credentials через сравнение фиксированных по длине SHA-256 digests.
 * @param {{username: string, password: string}} credentials Полученные от клиента credentials.
 * @param {{adminUser: string, adminPassword: string}} config Ожидаемые credentials.
 * @returns {boolean} True только при совпадении имени и пароля.
 */
function matchesAdminCredentials(credentials, config) {
  const usernameMatches = matchesCredentialDigest(credentials.username, config.adminUser);
  const passwordMatches = matchesCredentialDigest(credentials.password, config.adminPassword);
  return (Number(usernameMatches) & Number(passwordMatches)) === 1;
}

/**
 * Выполняет constant-time сравнение двух UTF-8 значений одинакового digest-размера.
 * @param {string} supplied Значение из Basic-заголовка.
 * @param {string} expected Значение из конфигурации.
 * @returns {boolean} Результат constant-time сравнения SHA-256.
 */
function matchesCredentialDigest(supplied, expected) {
  const suppliedDigest = createHash('sha256').update(supplied, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(suppliedDigest, expectedDigest);
}

/**
 * Отправляет исходный файл административного интерфейса.
 * @param {import('express').Request} _request HTTP-запрос.
 * @param {import('express').Response} response HTTP-ответ.
 * @returns {void} Передаёт HTML админки.
 */
function sendAdminPage(_request, response) {
  response.sendFile(path.join(ADMIN_DIR, 'index.html'));
}

/**
 * Отправляет публичный файл стилей административной страницы.
 * @param {import('express').Request} _request HTTP-запрос.
 * @param {import('express').Response} response HTTP-ответ.
 * @returns {void} Передаёт CSS админки.
 */
function sendAdminStylesheet(_request, response) {
  response.sendFile(path.join(ADMIN_DIR, 'admin.css'));
}

/**
 * Отправляет публичный клиентский скрипт административной страницы.
 * @param {import('express').Request} _request HTTP-запрос.
 * @param {import('express').Response} response HTTP-ответ.
 * @returns {void} Передаёт JavaScript админки.
 */
function sendAdminScript(_request, response) {
  response.sendFile(path.join(ADMIN_DIR, 'admin.js'));
}

/**
 * Отправляет общий интерфейс календаря для защищённого admin URL.
 * @param {import('express').Request} _request HTTP-запрос.
 * @param {import('express').Response} response HTTP-ответ.
 * @returns {void} Передаёт HTML календаря.
 */
function sendCalendarPage(_request, response) {
  response.sendFile(path.join(CALENDAR_DIR, 'index.html'));
}

/**
 * Устанавливает CSP, разрешающий встраивание календаря только комнатой CyTube и самим сервисом.
 * @param {object} config Настройки публичного и CyTube origin.
 * @returns {import('express').RequestHandler} Middleware заголовков безопасности календаря.
 */
function setCalendarHeaders(config) {
  const serviceOrigin = new URL(config.publicBaseUrl).origin;
  const cytubeOrigin = new URL(config.cytubeOrigin).origin;
  const socketProtocol = serviceOrigin.startsWith('https:') ? 'wss:' : 'ws:';
  return (_request, response, next) => {
    response.set({
      'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: https:",
        "font-src 'self' data:",
        `connect-src 'self' ${socketProtocol}//${new URL(serviceOrigin).host}`,
        "frame-src 'self'",
        `frame-ancestors 'self' ${cytubeOrigin}`,
        "base-uri 'self'",
        "object-src 'none'",
        "form-action 'self'",
      ].join('; '),
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    next();
  };
}

/**
 * Запрещает кеширование приватной страницы и отправку URL в Referer.
 * @param {import('express').Request} _request HTTP-запрос.
 * @param {import('express').Response} response HTTP-ответ.
 * @param {import('express').NextFunction} next Следующий обработчик Express.
 * @returns {void} Устанавливает защитные заголовки.
 */
function setPrivatePageHeaders(_request, response, next) {
  response.set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
  });
  next();
}

/**
 * Устанавливает CSP админки, разрешая встраивание только самим сервисом и комнатой CyTube (для оверлея в календаре).
 * @param {object} config Настройки публичного и CyTube origin.
 * @returns {import('express').RequestHandler} Middleware заголовков безопасности страницы админки.
 */
function setAdminPageHeaders(config) {
  const cytubeOrigin = new URL(config.cytubeOrigin).origin;
  return (_request, response, next) => {
    response.set({
      'Content-Security-Policy': [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self'",
        "frame-src 'self'",
        `frame-ancestors 'self' ${cytubeOrigin}`,
        "base-uri 'self'",
        "object-src 'none'",
        "form-action 'self'",
      ].join('; '),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
      'X-Content-Type-Options': 'nosniff',
    });
    next();
  };
}

/**
 * Создаёт middleware HTTP-трассировки с маскированием Basic credentials.
 * @returns {import('express').RequestHandler} Middleware с безопасными журналируемыми полями.
 */
function createHttpLogger() {
  return (request, response, next) => logHttpRequests(request, response, next);
}

/**
 * Создаёт HTTP-обработчик выдачи сохранённых метаданных Кинопоиска одного события для карточки календаря.
 * @param {object | null} db Фасад БД с методом getEventKinopoiskInfo().
 * @returns {import('express').RequestHandler} Асинхронный обработчик GET /calendar/api/events/:id/kinopoisk.
 */
function createEventKinopoiskHandler(db) {
  return async (request, response) => {
    const eventId = String(request.params.id || '').trim();
    if (!EVENT_ID_PATTERN.test(eventId)) {
      response.status(400).json({ error: 'invalid_event_id' });
      return;
    }
    if (!db?.getEventKinopoiskInfo) {
      response.json({ kinopoiskInfo: null });
      return;
    }
    try {
      const kinopoiskInfo = await db.getEventKinopoiskInfo(eventId);
      response.set('Cache-Control', `private, max-age=${KINOPOISK_CACHE_MAX_AGE_SECONDS}`);
      response.json({ kinopoiskInfo: kinopoiskInfo ?? null });
    } catch (err) {
      log.warn({ err, eventId }, 'Не удалось загрузить kinopoisk_info события');
      response.status(500).json({ error: 'kinopoisk_load_failed' });
    }
  };
}

/**
 * Создаёт обработчик динамического loader.js.
 * @param {object} config Настройки публичного адреса и аккаунта бота.
 * @param {object | null} [scheduler=null] Фасад планировщика для чтения актуального min_admin_rank из RAM-кеша.
 * @returns {import('express').RequestHandler} HTTP-обработчик динамического JavaScript.
 */
function createLoaderHandler(config, scheduler = null) {
  return (_request, response) => {
    response
        .type('application/javascript')
        .set('Cache-Control', 'no-store')
        .send(buildLoaderScript(config, scheduler));
  };
}

/**
 * Определяет действующий min_admin_rank: приоритет у значения в БД (через scheduler), иначе .env (config).
 * @param {object} config Конфигурация приложения.
 * @param {object | null} scheduler Фасад планировщика или null до инициализации.
 * @returns {number} Действующий минимальный ранг для кнопки «Админ».
 */
function resolveLoaderMinAdminRank(config, scheduler) {
  if (scheduler?.getMinAdminRank) {
    try {
      const rank = scheduler.getMinAdminRank();
      if (typeof rank === 'number' && Number.isFinite(rank)) return rank;
    } catch {
      // До завершения scheduler.initialize() используем значение из .env.
    }
  }
  return typeof config?.minAdminRank === 'number' && Number.isFinite(config.minAdminRank)
    ? config.minAdminRank
    : 3;
}

/**
 * Строит Channel JS loader с мостом, допускающим только challenge ожидаемого iframe.
 * @param {object} config Настройки адреса календаря и имени CyTube-бота.
 * @param {object | null} [scheduler=null] Фасад планировщика для чтения актуального min_admin_rank.
 * @returns {string} JavaScript-код для динамического `/loader.js`.
 */
function buildLoaderScript(config, scheduler = null) {
  const serviceOrigin = new URL(config.publicBaseUrl).origin;
  const settings = safeJavaScriptLiteral({
    serviceOrigin,
    calendarUrl: `${serviceOrigin}/calendar/?embed=1`,
    botName: config.cytubeUser,
    minAdminRank: resolveLoaderMinAdminRank(config, scheduler),
  });
  return `(${LOADER_SCRIPT_TEMPLATE.toString()})(${settings});\n`;
}

/**
 * Кодирует настройки loader как безопасные литералы JavaScript.
 * @param {object} value Значения, передаваемые в динамический скрипт.
 * @returns {string} JSON-литерал без символа `<`, способного завершить HTML script.
 */
function safeJavaScriptLiteral(value) {
  return JSON.stringify(value).replaceAll('<', '\\u003c');
}

/**
 * Логирует HTTP-запрос и ответ в контексте traceId без Basic credentials.
 * @param {object} request Входящий HTTP-запрос.
 * @param {object} response Формируемый HTTP-ответ.
 * @param {() => void} next Продолжает обработку запроса в Express.
 * @returns {void} Передаёт запрос следующему middleware.
 */
function logHttpRequests(request, response, next) {
  /**
   * Выполняет логирование внутри контекста одного HTTP-запроса.
   * @returns {void} Завершает синхронную настройку логирования запроса.
   */
  return runWithTraceId('http-request', () => {
    const startedAt = Date.now();
    const rawRequest = {
      method: request.method,
      url: request.originalUrl,
      headers: redactAuthenticationHeaders(request.headers),
      body: request.body,
    };
    log.trace({ method: request.method, url: rawRequest.url, raw: rawRequest }, 'Получен HTTP-запрос');

    /**
     * Записывает метаданные ответа после завершения отправки клиенту.
     * @returns {void} Добавляет запись в trace-журнал.
     */
    response.on('finish', () => {
      log.trace({
        method: request.method,
        url: rawRequest.url,
        statusCode: response.statusCode,
        durationMs: Date.now() - startedAt,
        raw: { request: rawRequest, responseHeaders: response.getHeaders() },
      }, 'HTTP-ответ отправлен');
    });
    next();
  });
}

/**
 * Копирует HTTP-заголовки, маскируя credentials авторизации.
 * @param {object} headers Входящие HTTP-заголовки.
 * @returns {object} Безопасная для журналирования копия заголовков.
 */
function redactAuthenticationHeaders(headers) {
  const safeHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (['authorization', 'proxy-authorization', 'x-webhook-secret', 'x-logs-token', 'x-api-key'].includes(name.toLowerCase())) {
      safeHeaders[name] = '[redacted]';
      continue;
    }
    safeHeaders[name] = Array.isArray(value)
        ? value.map(String)
        : String(value);
  }
  return safeHeaders;
}

/**
 * Начинает принимать HTTP-соединения на порту приложения.
 * @param {object} app Настроенное Express-приложение.
 * @param {number} port Номер TCP-порта для HTTP-сервера.
 * @returns {object} Запущенный HTTP-сервер.
 */
function listen(app, port) {
  /**
   * Сообщает, что HTTP-сервер начал принимать соединения.
   * @returns {void} Записывает порт в журнал.
   */
  const server = app.listen(port, () => {
    log.info({ port }, 'HTTP-сервер слушает порт');
  });
  return server;
}

/**
 * Возвращает состояние сервисов без обращения к PostgreSQL.
 * @param {object} _request HTTP-запрос.
 * @param {object} response HTTP-ответ.
 * @param {object} config Настройки endpoint состояния.
 * @param {object | null} bot Фасад CyTube-бота или null до его запуска.
 * @param {object | null} scheduler Фасад планировщика или null до его запуска.
 * @returns {void} Отправляет JSON-ответ с HTTP 200.
 */
function handleState(_request, response, config, bot, scheduler) {
  const body = {
    status: 'ok',
    timestamp: new Date().toISOString(),
    services: {
      db: 'not_checked',
      bot: resolveBotStatus(bot),
      scheduler: resolveSchedulerStatus(scheduler),
    },
  };

  addRegistrySnapshot(body, config, bot);
  log.trace({ services: body.services, raw: body }, 'Сформирован ответ /state');
  response.status(200).json(body);
}

/**
 * Добавляет отладочный снимок состояния бота и оставляет статус БД непроверенным.
 * @param {object} body Формируемый ответ состояния.
 * @param {object} config Настройки включения снимка реестра.
 * @param {object | null} bot Фасад CyTube-бота или null до его запуска.
 * @returns {void} Изменяет ответ только при включённой отладке и доступном боте.
 */
function addRegistrySnapshot(body, config, bot) {
  if (!(config.debugRegistry || config.debug === '1') || !bot) return;
  const botState = bot.getState();
  body.registry = {
    ...bot.directory.snapshot(),
    db: body.services.db,
    botConnected: botState.connected,
    synced: botState.online,
    playlistLocked: botState.playlistLocked,
  };
  log.trace({ raw: body.registry }, 'Снимок реестра добавлен в /state');
}

/**
 * Определяет доступность фасада CyTube-бота по его текущему состоянию.
 * @param {object | null} bot Фасад CyTube-бота или null до его запуска.
 * @returns {string} Статус бота: not_started, ready, kicked или connecting.
 */
function resolveBotStatus(bot) {
  if (!bot) return 'not_started';
  if (bot.isReady()) return 'ready';
  if (bot.getState().kicked) return 'kicked';
  return 'connecting';
}

/**
 * Определяет состояние фасада планировщика.
 * @param {object | null} scheduler Фасад планировщика или null до его запуска.
 * @returns {string} Статус планировщика: not_started, running или stopped.
 */
function resolveSchedulerStatus(scheduler) {
  if (!scheduler) return 'not_started';
  return scheduler.isRunning() ? 'running' : 'stopped';
}

/**
 * Закрывает HTTP-сервер и сообщает об ошибке завершения через отклонённый Promise.
 * @param {object} server HTTP-сервер, который необходимо закрыть.
 * @returns {Promise<void>} Завершается после закрытия сервера.
 * @throws {Error} Отклоняет Promise при ошибке закрытия HTTP-сервера.
 */
function closeServer(server) {
  /**
   * Закрывает listener и передаёт вызывающему коду результат операции.
   * @param {(value: void) => void} resolve Завершает Promise при успешном закрытии.
   * @param {(reason: Error) => void} reject Отклоняет Promise при ошибке закрытия.
   * @returns {void} Завершает Promise либо передаёт ошибку закрытия.
   */
  return new Promise((resolve, reject) => {
    log.info({}, 'Закрытие HTTP-сервера');
    /**
     * Завершает обработку результата закрытия сервера.
     * @param {Error | undefined} err Ошибка закрытия или undefined при успехе.
     * @returns {void} Завершает Promise закрытия.
     */
    server.close((err) => {
      if (err) {
        log.error({ err }, 'Ошибка закрытия HTTP-сервера');
        reject(err);
        return;
      }
      log.info({}, 'HTTP-сервер закрыт');
      resolve();
    });
  });
}

export { startWeb, closeServer };
