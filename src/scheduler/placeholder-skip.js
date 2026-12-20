// src/scheduler/placeholder-skip.js — автоскип прикреплённого видео-заглушки при появлении фильмов после него в плейлисте.
// Читает настройки из RAM-кеша планировщика и снимок плейлиста из фасада bot/, переключает воспроизведение через bot.playlist.play.
// Не обращается к PostgreSQL и не меняет состояние событий календаря.

import { parseMediaLink } from './media-link.js';
import { createLogger, runWithTraceId } from '../logger.js';

const log = createLogger('scheduler/placeholder-skip');
// Окно объединения пачки событий плейлиста и уступки приоритетному skip_current движка; единица — миллисекунды.
const AUTO_SKIP_DEBOUNCE_MS = 400;
// Защита от бесконечного цикла jumpTo, если следующий постоянный (temp=false) элемент битый и CyTube сразу возвращает заглушку; единица — миллисекунды.
const SAME_TARGET_COOLDOWN_MS = 15_000;

/**
 * @typedef {Object} PlaceholderMediaTarget
 * @property {string} type Тип медиа CyTube (yt, vi, dm или fi).
 * @property {string} id Идентификатор медиа CyTube.
 * @property {string} rawUrl Исходный обрезанный URL заглушки из настроек.
 */

/**
 * @typedef {Object} PlaceholderSkipCandidate
 * @property {PlaceholderMediaTarget} placeholderTarget Разобранное медиа видео-заглушки.
 * @property {object} currentItem Текущий проигрываемый элемент-заглушка.
 * @property {object} nextItem Первый элемент плейлиста после заглушки, на который нужно переключиться.
 */

/**
 * Возвращает текущее время для проверки паузы повторного перехода.
 * @returns {Date} Текущая дата.
 */
function getCurrentTime() {
  return new Date();
}

// Конвейер автоскипа: scheduleCheck → runPlaceholderCheck → resolveSkipCandidate
// (readPlaceholderTarget → findNextItemAfterPlaceholder → hasBotJumpPermission → isTargetInCooldown)
// → performPlaceholderSkip (bot.playlist.play с повторной проверкой isCandidateStillValid перед emit).
/**
 * Создаёт контроллер автоматического пропуска прикреплённого видео-заглушки на канале.
 * @param {{bot: object, getPlaceholderSettings: () => ({skipPlaceholder: boolean, placeholderUrl: string} | null), now?: () => Date, setTimer?: Function, clearTimer?: Function}} options Зависимости автоскипа.
 * @returns {{scheduleCheck: (reason?: string) => void, notifySettingsChanged: () => void, stop: () => void}} Управление проверками автоскипа.
 */
function createPlaceholderSkipper({
  bot,
  getPlaceholderSettings,
  now = getCurrentTime,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const runtime = {
    bot,
    getPlaceholderSettings,
    now,
    setTimer,
    clearTimer,
    debounceTimer: null,
    isStopped: false,
    isChecking: false,
    hasPendingRecheck: false,
    pendingReason: 'playlist',
    lastSkippedUid: null,
    lastSkippedAtMs: 0,
    hasLoggedMissingJumpPermission: false,
  };

  return {
    /**
     * Планирует отложенную проверку плейлиста на необходимость скипа видео-заглушки.
     * @param {string} [reason='playlist'] Причина постановки проверки для трассировки.
     * @returns {void} Ничего не возвращает.
     */
    scheduleCheck: (reason = 'playlist') => schedulePlaceholderCheck(runtime, reason),
    /**
     * Сбрасывает паузу повтора после ручного сохранения настроек в админке и запускает проверку.
     * @returns {void} Ничего не возвращает.
     */
    notifySettingsChanged: () => {
      runtime.lastSkippedUid = null;
      runtime.lastSkippedAtMs = 0;
      runtime.isStopped = false;
      schedulePlaceholderCheck(runtime, 'settings_changed');
    },
    /**
     * Останавливает отложенный таймер автоскипа при завершении работы планировщика.
     * @returns {void} Ничего не возвращает.
     */
    stop: () => stopPlaceholderSkipper(runtime),
  };
}

/**
 * Ставит или перезапускает debounce-таймер проверки плейлиста.
 * Короткая задержка объединяет серию событий queue при добавлении пачки серий и даёт движку
 * планировщика первым отправить штатный jumpTo для событий со включённым skip_current.
 * @param {object} runtime Внутреннее состояние контроллера автоскипа.
 * @param {string} reason Источник вызова проверки.
 * @returns {void} Ничего не возвращает.
 */
function schedulePlaceholderCheck(runtime, reason) {
  if (runtime.isStopped) return;
  runtime.pendingReason = reason;
  if (runtime.isChecking) {
    runtime.hasPendingRecheck = true;
    return;
  }
  if (runtime.debounceTimer !== null) {
    runtime.clearTimer(runtime.debounceTimer);
  }
  runtime.debounceTimer = runtime.setTimer(() => {
    runtime.debounceTimer = null;
    void runWithTraceId('placeholder-skip', () => runPlaceholderCheck(runtime));
  }, AUTO_SKIP_DEBOUNCE_MS);
}

/**
 * Отменяет активный debounce-таймер и блокирует новые проверки при остановке сервиса.
 * @param {object} runtime Внутреннее состояние контроллера автоскипа.
 * @returns {void} Ничего не возвращает.
 */
function stopPlaceholderSkipper(runtime) {
  runtime.isStopped = true;
  runtime.hasPendingRecheck = false;
  if (runtime.debounceTimer !== null) {
    runtime.clearTimer(runtime.debounceTimer);
    runtime.debounceTimer = null;
  }
}

/**
 * Проверяет текущее состояние комнаты и при необходимости переключает воспроизведение с заглушки на следующий фильм.
 * @param {object} runtime Внутреннее состояние контроллера автоскипа.
 * @returns {Promise<void>} Завершается после проверки и возможного вызова jumpTo.
 */
async function runPlaceholderCheck(runtime) {
  if (runtime.isStopped || runtime.isChecking) return;
  const triggerReason = runtime.pendingReason;
  const candidate = resolveSkipCandidate(runtime);
  if (!candidate) return;

  runtime.isChecking = true;
  try {
    await performPlaceholderSkip(runtime, candidate, triggerReason);
  } finally {
    runtime.isChecking = false;
    if (runtime.hasPendingRecheck && !runtime.isStopped) {
      runtime.hasPendingRecheck = false;
      schedulePlaceholderCheck(runtime, 'pending_recheck');
    }
  }
}

/**
 * Определяет, играет ли сейчас видео-заглушка и есть ли в плейлисте после неё доступный для перехода элемент.
 * @param {object} runtime Внутреннее состояние контроллера автоскипа.
 * @returns {PlaceholderSkipCandidate | null} Кандидат на переключение либо null, если скип не требуется.
 */
function resolveSkipCandidate(runtime) {
  const placeholderTarget = readPlaceholderTarget(runtime.getPlaceholderSettings);
  if (!placeholderTarget) return null;

  const { bot } = runtime;
  if (!bot?.isReady?.() || typeof bot.getPlaylist !== 'function' || !bot.playlist?.play) {
    return null;
  }

  const itemsPair = findNextItemAfterPlaceholder(bot.getPlaylist(), placeholderTarget);
  if (!itemsPair) return null;

  if (!hasBotJumpPermission(bot.directory)) {
    if (!runtime.hasLoggedMissingJumpPermission) {
      runtime.hasLoggedMissingJumpPermission = true;
      log.warn(
        { placeholderUid: itemsPair.currentItem.uid, nextUid: itemsPair.nextItem.uid },
        'Автоскип видео-заглушки пропущен: у бота нет права playlistjump в комнате',
      );
    }
    return null;
  }
  runtime.hasLoggedMissingJumpPermission = false;

  if (isTargetInCooldown(runtime, itemsPair.nextItem.uid)) {
    log.debug(
      { nextUid: itemsPair.nextItem.uid, cooldownMs: SAME_TARGET_COOLDOWN_MS },
      'Повторный автоскип на тот же элемент отложен окном защиты от зацикливания',
    );
    return null;
  }

  return {
    placeholderTarget,
    currentItem: itemsPair.currentItem,
    nextItem: itemsPair.nextItem,
  };
}

/**
 * Читает настройки видео-заглушки из RAM и преобразует URL в медиа-цель CyTube.
 * @param {() => ({skipPlaceholder: boolean, placeholderUrl: string} | null)} getPlaceholderSettings Чтение настроек из RAM.
 * @returns {PlaceholderMediaTarget | null} Разобранная цель заглушки либо null, если автоскип выключен или ссылка пуста.
 */
function readPlaceholderTarget(getPlaceholderSettings) {
  if (typeof getPlaceholderSettings !== 'function') return null;
  const settings = getPlaceholderSettings();
  if (!settings?.skipPlaceholder || typeof settings.placeholderUrl !== 'string') return null;
  const rawUrl = settings.placeholderUrl.trim();
  if (!rawUrl) return null;
  const parsed = parseMediaLink(rawUrl);
  if (!parsed) return null;
  return { type: parsed.type, id: parsed.id, rawUrl };
}

/**
 * Проверяет, что текущий элемент плейлиста совпадает с видео-заглушкой, и ищет первый фильм после него.
 * @param {{items: Array<object>, currentUid: number | null}} playlistSnapshot Снимок локальной копии плейлиста комнаты.
 * @param {PlaceholderMediaTarget} placeholderTarget Разобранное медиа видео-заглушки.
 * @returns {{currentItem: object, nextItem: object} | null} Пара текущего и следующего элементов либо null.
 */
function findNextItemAfterPlaceholder(playlistSnapshot, placeholderTarget) {
  const items = Array.isArray(playlistSnapshot?.items) ? playlistSnapshot.items : [];
  const currentUid = playlistSnapshot?.currentUid ?? null;
  if (currentUid === null || items.length < 2) return null;

  const currentIndex = items.findIndex((item) => item.uid === currentUid);
  if (currentIndex === -1) return null;

  const currentItem = items[currentIndex];
  if (!matchesPlaceholderMedia(currentItem?.media, placeholderTarget)) return null;

  for (let index = currentIndex + 1; index < items.length; index += 1) {
    const candidateItem = items[index];
    if (!matchesPlaceholderMedia(candidateItem?.media, placeholderTarget)) {
      return { currentItem, nextItem: candidateItem };
    }
  }
  return null;
}

/**
 * Сравнивает медиа элемента плейлиста с настроенным видео-заглушкой.
 * Для прямых URL (тип fi в parseMediaLink) сравнивает по идентификатору URL без привязки к типу,
 * чтобы поддерживать манифесты cm и потоки hl, у которых CyTube хранит URL в поле media.id.
 * @param {{type?: string, id?: string} | null | undefined} media Поле media элемента плейлиста CyTube.
 * @param {PlaceholderMediaTarget} placeholderTarget Разобранное медиа видео-заглушки.
 * @returns {boolean} Признак совпадения медиа с видео-заглушкой.
 */
function matchesPlaceholderMedia(media, placeholderTarget) {
  if (!media?.type || media?.id === undefined || media?.id === null) return false;
  const mediaId = String(media.id).trim();
  if (placeholderTarget.type === 'fi') {
    return mediaId === placeholderTarget.id || mediaId === placeholderTarget.rawUrl;
  }
  return media.type === placeholderTarget.type && mediaId === String(placeholderTarget.id);
}

/**
 * Проверяет наличие у бота права комнаты CyTube на переключение текущего видео (jumpTo).
 * Если справочник прав не подключён (минимальный тестовый стаб бота), переход не блокируется.
 * @param {object | undefined} directory Справочник реестра комнаты CyTube.
 * @returns {boolean} true, если бот может отправить jumpTo.
 */
function hasBotJumpPermission(directory) {
  if (!directory?.getPermissions || !directory?.self) return true;
  const permissions = directory.getPermissions();
  const botRank = directory.self().rank;
  if (directory.isOpenQueue?.() && typeof permissions.oplaylistjump === 'number' && botRank >= permissions.oplaylistjump) {
    return true;
  }
  if (typeof permissions.playlistjump === 'number') {
    return botRank >= permissions.playlistjump;
  }
  return true;
}

/**
 * Проверяет, не выполнялся ли только что автоскип на этот же uid, чтобы избежать цикла на битом видео.
 * @param {object} runtime Внутреннее состояние контроллера автоскипа.
 * @param {number} targetUid UID следующего элемента плейлиста.
 * @returns {boolean} true, если повторный переход на этот uid сейчас заблокирован паузой.
 */
function isTargetInCooldown(runtime, targetUid) {
  if (runtime.lastSkippedUid !== targetUid) return false;
  return runtime.now().getTime() - runtime.lastSkippedAtMs < SAME_TARGET_COOLDOWN_MS;
}

/**
 * Отправляет команду переключения с видео-заглушки на найденный следующий элемент плейлиста.
 * Ошибки перехода логируются без проброса наверх, чтобы сбой сокета не прерывал работу бота.
 * @param {object} runtime Внутреннее состояние контроллера автоскипа.
 * @param {PlaceholderSkipCandidate} candidate Подтверждённый кандидат для переключения.
 * @param {string} triggerReason Событие, инициировавшее проверку.
 * @returns {Promise<void>} Завершается после подтверждения перехода или логирования ошибки.
 */
async function performPlaceholderSkip(runtime, candidate, triggerReason) {
  const { currentItem, nextItem } = candidate;
  try {
    const confirmedUid = await runtime.bot.playlist.play(nextItem.uid, {
      shouldExecute: () => isCandidateStillValid(runtime, candidate),
    });
    if (confirmedUid === null) return;
    runtime.lastSkippedUid = nextItem.uid;
    runtime.lastSkippedAtMs = runtime.now().getTime();
    log.info({
      reason: triggerReason,
      placeholderUid: currentItem.uid,
      skippedToUid: nextItem.uid,
      nextTitle: nextItem.media?.title || '',
    }, 'Автоматический пропуск видео-заглушки выполнен');
  } catch (err) {
    runtime.lastSkippedUid = nextItem.uid;
    runtime.lastSkippedAtMs = runtime.now().getTime();
    log.warn({
      err,
      reason: triggerReason,
      placeholderUid: currentItem.uid,
      skippedToUid: nextItem.uid,
    }, 'Не удалось выполнить автоскип видео-заглушки');
  }
}

/**
 * Повторно проверяет актуальность автоскипа непосредственно перед отправкой jumpTo в сокет.
 * Если предшествующая операция в цепочке bot.playlist уже сменила текущее видео или удалила цель,
 * лишний jumpTo отменяется.
 * @param {object} runtime Внутреннее состояние контроллера автоскипа.
 * @param {PlaceholderSkipCandidate} candidate Исходный кандидат переключения.
 * @returns {boolean} true, если заглушка всё ещё играет и целевой элемент остаётся следующим за ней.
 */
function isCandidateStillValid(runtime, candidate) {
  if (runtime.isStopped || !runtime.bot?.isReady?.()) return false;
  const placeholderTarget = readPlaceholderTarget(runtime.getPlaceholderSettings);
  if (!placeholderTarget) return false;
  const currentPair = findNextItemAfterPlaceholder(runtime.bot.getPlaylist(), placeholderTarget);
  return Boolean(currentPair && currentPair.nextItem.uid === candidate.nextItem.uid);
}

export { createPlaceholderSkipper };
