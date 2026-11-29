// Запускает HTTP-сервер и обслуживает статические страницы и endpoint состояния.
// Endpoint не обращается к БД; защищённый admin API использует bot/scheduler.
// Не владеет состоянием бизнес-модулей и не исполняет их бизнес-логику.

import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createLogger, runWithTraceId } from './logger.js';
import { createAdminRouter } from './admin/index.js';

const log = createLogger('web');
const TEST_PAGE_DIR = fileURLToPath(new URL('../public/test', import.meta.url));
const CALENDAR_DIR = fileURLToPath(new URL('../public/calendar', import.meta.url));
const ADMIN_DIR = fileURLToPath(new URL('../public/admin', import.meta.url));
const FULLCALENDAR_DIR = fileURLToPath(new URL('../node_modules/@fullcalendar', import.meta.url));
// Статический мост не содержит конфигурацию; секреты и адрес бота встраиваются после JSON-экранирования.
const LOADER_SCRIPT_TEMPLATE = `/**
 * Добавляет кнопку календаря и ограниченный мост подтверждения личности.
 * @returns {void} Настраивает iframe и сообщение challenge.
 */
(() => {
  'use strict';
  const settings = __LOADER_SETTINGS__;
  if (window.__cytubeSchedulerLoader || document.getElementById('cytube-scheduler-button')) return;
  window.__cytubeSchedulerLoader = true;
  const style = document.createElement('style');
  style.textContent = '#cytube-scheduler-button{position:fixed;right:16px;bottom:16px;z-index:2147483000;padding:10px 14px;border:0;border-radius:6px;background:#238636;color:white;font:600 14px sans-serif;cursor:pointer}#cytube-scheduler-dialog{width:min(1100px,94vw);height:min(820px,92vh);padding:0;border:1px solid #57606a;border-radius:8px}#cytube-scheduler-dialog::backdrop{background:#0009}#cytube-scheduler-frame{width:100%;height:100%;border:0}#cytube-scheduler-close{position:absolute;right:8px;top:8px;z-index:1;border:0;border-radius:4px;padding:8px;background:#f6f8fa;color:#24292f;cursor:pointer}';
  document.head.append(style);
  const button = document.createElement('button');
  button.id = 'cytube-scheduler-button';
  button.type = 'button';
  button.textContent = 'Расписание';
  const dialog = document.createElement('dialog');
  dialog.id = 'cytube-scheduler-dialog';
  const close = document.createElement('button');
  close.id = 'cytube-scheduler-close';
  close.type = 'button';
  close.textContent = 'Закрыть';
  const frame = document.createElement('iframe');
  frame.id = 'cytube-scheduler-frame';
  frame.title = 'Календарь расписания';
  frame.src = settings.calendarUrl;
  frame.referrerPolicy = 'origin';
  dialog.append(close, frame);
  document.body.append(button, dialog);
  /**
   * Открывает модальное окно по кнопке loader.
   * @returns {void} Показывает окно календаря.
   */
  button.addEventListener('click', () => dialog.showModal());
  /**
   * Закрывает модальное окно по кнопке.
   * @returns {void} Закрывает диалог.
   */
  close.addEventListener('click', () => dialog.close());
  /**
   * Закрывает диалог, если клик пришёл по его backdrop.
   * @param {MouseEvent} event Событие мыши.
   * @returns {void} Закрывает только backdrop.
   */
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  /**
   * Проверяет origin, источник и challenge перед отправкой единственного разрешённого PM.
   * @param {MessageEvent} event Сообщение от iframe календаря.
   * @returns {void} Отправляет AUTH challenge только аккаунту настроенного бота.
   */
  window.addEventListener('message', (event) => {
    if (event.origin !== settings.serviceOrigin || event.source !== frame.contentWindow) return;
    const message = event.data;
    if (!message || message.type !== 'send-proof' || typeof message.challenge !== 'string') return;
    if (!/^[0-9a-f]{32}$/.test(message.challenge)) return;
    const socket = window.socket;
    if (!socket || typeof socket.emit !== 'function') return;
    socket.emit('pm', {to: settings.botName, msg: 'AUTH:' + message.challenge, meta: {}});
  });
})();`;

/**
 * Создаёт HTTP-приложение и запускает его на заданном порту.
 * Шаги: собрать Express-приложение → подключить middleware и маршруты → слушать порт.
 * @param {object} config Настройки HTTP-сервера и диагностики.
 * @param {object | null} [bot=null] Фасад CyTube-бота или null до его запуска.
 * @param {object | null} [scheduler=null] Фасад планировщика или null до его запуска.
 * @param {object | null} [db=null] Фасад БД для чтения cached телеметрии без SQL.
 * @returns {{app: object, server: object}} Express-приложение и запущенный HTTP-сервер.
 * @throws {Error} Если Express не может создать или запустить HTTP-сервер.
 */
function startWeb(config, bot = null, scheduler = null, db = null) {
  log.info({ port: config.port }, 'Запуск HTTP-сервера');
  const app = buildApp(config, bot, scheduler, db);
  const server = listen(app, config.port);
  return { app, server };
}

/**
 * Собирает middleware и маршруты HTTP-приложения.
 * @param {object} config Настройки HTTP-приложения.
 * @param {object | null} bot Фасад CyTube-бота или null до его запуска.
 * @param {object | null} scheduler Фасад планировщика или null до его запуска.
 * @param {object | null} db Фасад БД для чтения cached телеметрии без SQL.
 * @returns {object} Готовое Express-приложение.
 */
function buildApp(config, bot, scheduler, db) {
  const app = express();
  app.disable('x-powered-by');
  app.use(createHttpLogger());
  app.use('/test', express.static(path.join(TEST_PAGE_DIR)));
  app.use('/calendar', setCalendarHeaders(config));
  app.use('/calendar', express.static(CALENDAR_DIR, { index: 'index.html' }));
  app.get('/loader.js', createLoaderHandler(config));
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
    mountAdminRoutes(app, config, bot, scheduler, db, requireAdminAuth);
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
 * @param {import('express').RequestHandler} requireAdminAuth Проверяет HTTP Basic credentials.
 * @returns {void} Регистрирует закрытые страницы и API-маршруты.
 */
function mountAdminRoutes(app, config, bot, scheduler, db, requireAdminAuth) {
  app.use('/admin', requireAdminAuth);
  app.get('/admin', setAdminPageHeaders, sendAdminPage);
  app.get('/admin/calendar', setCalendarHeaders(config), setPrivatePageHeaders, sendCalendarPage);
  app.use(
    '/admin/api',
    setPrivatePageHeaders,
    express.json({ limit: '10kb', strict: true }),
    createAdminRouter({ config, bot, scheduler, db }),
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
        "img-src 'self' data:",
        "font-src 'self' data:",
        `connect-src 'self' ${socketProtocol}//${new URL(serviceOrigin).host}`,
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
 * Устанавливает CSP админки без разрешения встраивания посторонними страницами.
 * @param {import('express').Request} _request HTTP-запрос.
 * @param {import('express').Response} response HTTP-ответ.
 * @param {import('express').NextFunction} next Следующий обработчик Express.
 * @returns {void} Устанавливает заголовки страницы.
 */
function setAdminPageHeaders(_request, response, next) {
  response.set({
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
  });
  next();
}

/**
 * Создаёт middleware HTTP-трассировки с маскированием Basic credentials.
 * @returns {import('express').RequestHandler} Middleware с безопасными журналируемыми полями.
 */
function createHttpLogger() {
  return (request, response, next) => logHttpRequests(request, response, next);
}

/**
 * Создаёт обработчик динамического loader.js.
 * @param {object} config Настройки публичного адреса и аккаунта бота.
 * @returns {import('express').RequestHandler} HTTP-обработчик динамического JavaScript.
 */
function createLoaderHandler(config) {
  return (_request, response) => {
    response
      .type('application/javascript')
      .set('Cache-Control', 'no-store')
      .send(buildLoaderScript(config));
  };
}

/**
 * Строит Channel JS loader с мостом, допускающим только challenge ожидаемого iframe.
 * @param {object} config Настройки адреса календаря и имени CyTube-бота.
 * @returns {string} JavaScript-код для динамического `/loader.js`.
 */
function buildLoaderScript(config) {
  const serviceOrigin = new URL(config.publicBaseUrl).origin;
  const settings = safeJavaScriptLiteral({
    serviceOrigin,
    calendarUrl: `${serviceOrigin}/calendar/`,
    botName: config.cytubeUser,
  });
  return LOADER_SCRIPT_TEMPLATE.replace('__LOADER_SETTINGS__', settings);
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
    if (['authorization', 'proxy-authorization'].includes(name.toLowerCase())) {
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
