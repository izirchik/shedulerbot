// src/bot/playlist-state.js — локальная копия плейлиста комнаты CyTube (очередь элементов + текущий uid).
// Обновляется только через apply*-методы из обработчиков событий сокета в bot/client.js (через registry).
// Не знает о сокете, БД и планировщике; не отправляет команды в CyTube.

import { createLogger } from '../logger.js';

const log = createLogger('bot/playlist-state');

/**
 * @typedef {Object} PlaylistMedia
 * @property {string} id Идентификатор медиа в CyTube.
 * @property {string} title Название медиа.
 * @property {number} seconds Длительность в секундах.
 * @property {string} duration Длительность в формате ЧЧ:ММ:СС.
 * @property {string} type Тип медиа CyTube (yt, vi, fi и т. п.).
 * @property {object} meta Дополнительные данные CyTube.
 */

/**
 * @typedef {Object} PlaylistItem
 * @property {number} uid Уникальный идентификатор элемента плейлиста в комнате.
 * @property {boolean} temp Признак временного элемента (удаляется после проигрывания).
 * @property {string} queueby Ник пользователя, добавившего элемент.
 * @property {PlaylistMedia} media Данные медиа.
 */

/**
 * @typedef {Object} PlaylistSnapshot
 * @property {Array<PlaylistItem>} items Элементы в порядке очереди.
 * @property {number | null} currentUid uid текущего элемента или null.
 */

/**
 * Создаёт пустую локальную копию плейлиста и методы её синхронизации и чтения.
 * @returns {object} Методы apply* для событий CyTube, reset() и методы доступа getPlaylist/getCurrentItem/getItemByUid.
 */
function createPlaylistState() {
  const state = { items: [], currentUid: null };
  return {
    applyPlaylist: (items) => replaceItems(state, items),
    applyQueue: (data) => insertItem(state, data),
    applyDelete: (data) => deleteItem(state, data),
    applyMoveVideo: (data) => moveItem(state, data),
    applySetTemp: (data) => setItemTemp(state, data),
    applySetCurrent: (uid) => setCurrentUid(state, uid),
    reset: () => resetPlaylist(state),
    getPlaylist: () => snapshotPlaylist(state),
    getCurrentItem: () => copyItem(findItem(state.items, state.currentUid)),
    getItemByUid: (uid) => copyItem(findItem(state.items, normalizeUid(uid))),
  };
}

/**
 * Полностью заменяет элементы плейлиста по событию `playlist`.
 * @param {{items: Array<PlaylistItem>, currentUid: number | null}} state Состояние копии плейлиста.
 * @param {Array<object>} items Полный список элементов от CyTube.
 * @returns {void} Ничего не возвращает.
 */
function replaceItems(state, items) {
  const validItems = Array.isArray(items) ? items.map(normalizeItem).filter(Boolean) : [];
  state.items = validItems;
  log.debug({ itemCount: validItems.length, currentUid: state.currentUid }, 'Плейлист синхронизирован полностью');
}

/**
 * Вставляет элемент по событию `queue` после элемента с uid `after`.
 * `after` может быть uid, строкой "prepend" (в начало) или отсутствовать/не находиться (в конец).
 * @param {{items: Array<PlaylistItem>, currentUid: number | null}} state Состояние копии плейлиста.
 * @param {{item: object, after: number | string}} data Payload события queue.
 * @returns {void} Ничего не возвращает.
 */
function insertItem(state, data) {
  const item = normalizeItem(data?.item);
  if (!item) {
    log.warn({}, 'Пропущено событие queue без корректного элемента');
    return;
  }
  removeByUid(state.items, item.uid);
  const position = resolveInsertPosition(state.items, data?.after);
  state.items.splice(position, 0, item);
  log.debug({ uid: item.uid, after: data?.after, position, itemCount: state.items.length }, 'Элемент добавлен в плейлист');
}

/**
 * Удаляет элемент по событию `delete`.
 * @param {{items: Array<PlaylistItem>, currentUid: number | null}} state Состояние копии плейлиста.
 * @param {{uid: number}} data Payload события delete.
 * @returns {void} Ничего не возвращает.
 */
function deleteItem(state, data) {
  const uid = normalizeUid(data?.uid);
  const existed = removeByUid(state.items, uid);
  log.debug({ uid, existed, itemCount: state.items.length }, 'Элемент удалён из плейлиста');
}

/**
 * Перемещает элемент по событию `moveVideo` после элемента с uid `after`.
 * `after` может быть uid, "prepend" (в начало) или "append" (в конец).
 * @param {{items: Array<PlaylistItem>, currentUid: number | null}} state Состояние копии плейлиста.
 * @param {{from: number, after: number | string}} data Payload события moveVideo.
 * @returns {void} Ничего не возвращает.
 */
function moveItem(state, data) {
  const uid = normalizeUid(data?.from);
  const item = findItem(state.items, uid);
  if (!item) {
    log.warn({ uid, after: data?.after }, 'moveVideo для неизвестного элемента плейлиста');
    return;
  }
  removeByUid(state.items, uid);
  const position = resolveInsertPosition(state.items, data?.after);
  state.items.splice(position, 0, item);
  log.debug({ uid, after: data?.after, position }, 'Элемент плейлиста перемещён');
}

/**
 * Меняет признак временного элемента по событию `setTemp`.
 * @param {{items: Array<PlaylistItem>, currentUid: number | null}} state Состояние копии плейлиста.
 * @param {{uid: number, temp: boolean}} data Payload события setTemp.
 * @returns {void} Ничего не возвращает.
 */
function setItemTemp(state, data) {
  const item = findItem(state.items, normalizeUid(data?.uid));
  if (!item) return;
  item.temp = Boolean(data?.temp);
  log.trace({ uid: item.uid, temp: item.temp }, 'Изменён признак temp элемента плейлиста');
}

/**
 * Запоминает uid текущего элемента по событиям `setCurrent` или `jumpTo`.
 * @param {{items: Array<PlaylistItem>, currentUid: number | null}} state Состояние копии плейлиста.
 * @param {number | string | {uid?: number | string}} payload uid текущего элемента или объект с полем uid.
 * @returns {void} Ничего не возвращает.
 */
function setCurrentUid(state, payload) {
  const rawUid = typeof payload === 'object' && payload !== null ? payload.uid : payload;
  state.currentUid = normalizeUid(rawUid);
  log.debug({ currentUid: state.currentUid }, 'Изменён текущий элемент плейлиста');
}

/**
 * Очищает копию плейлиста при разрыве соединения с CyTube.
 * @param {{items: Array<PlaylistItem>, currentUid: number | null}} state Состояние копии плейлиста.
 * @returns {void} Ничего не возвращает.
 */
function resetPlaylist(state) {
  log.debug({ previousItemCount: state.items.length }, 'Копия плейлиста очищена');
  state.items = [];
  state.currentUid = null;
}

/**
 * Возвращает независимую копию плейлиста для внешних модулей.
 * @param {{items: Array<PlaylistItem>, currentUid: number | null}} state Состояние копии плейлиста.
 * @returns {PlaylistSnapshot} Элементы в порядке очереди и uid текущего элемента.
 */
function snapshotPlaylist(state) {
  return { items: state.items.map(copyItem), currentUid: state.currentUid };
}

/**
 * Вычисляет индекс вставки по полю `after` из событий queue/moveVideo.
 * Неизвестный uid даёт вставку в конец: так копия не теряет элемент, а следующий `playlist` её исправит.
 * @param {Array<PlaylistItem>} items Текущие элементы без вставляемого.
 * @param {number | string | undefined} after uid предыдущего элемента, "prepend" или "append".
 * @returns {number} Индекс вставки.
 */
function resolveInsertPosition(items, after) {
  if (after === 'prepend') return 0;
  if (after === 'append' || after === undefined || after === null) return items.length;
  const afterUid = normalizeUid(after);
  const afterIndex = items.findIndex((item) => item.uid === afterUid);
  return afterIndex === -1 ? items.length : afterIndex + 1;
}

/**
 * Приводит элемент CyTube к внутреннему виду или отбрасывает некорректный.
 * @param {object} rawItem Элемент из payload CyTube.
 * @returns {PlaylistItem | null} Нормализованный элемент или null без uid/media.
 */
function normalizeItem(rawItem) {
  const uid = normalizeUid(rawItem?.uid);
  if (uid === null || !rawItem?.media) return null;
  return {
    uid,
    temp: Boolean(rawItem.temp),
    queueby: typeof rawItem.queueby === 'string' ? rawItem.queueby : '',
    media: { ...rawItem.media },
  };
}

/**
 * Приводит uid CyTube к числу.
 * @param {*} uid uid из payload CyTube.
 * @returns {number | null} Числовой uid или null для некорректного значения.
 */
function normalizeUid(uid) {
  if (uid === null || uid === undefined || uid === '') return null;
  const numericUid = Number(uid);
  return Number.isFinite(numericUid) ? numericUid : null;
}

/**
 * Ищет элемент по uid.
 * @param {Array<PlaylistItem>} items Элементы плейлиста.
 * @param {number | null} uid Искомый uid.
 * @returns {PlaylistItem | null} Найденный элемент (не копия) или null.
 */
function findItem(items, uid) {
  if (uid === null) return null;
  return items.find((item) => item.uid === uid) || null;
}

/**
 * Удаляет элемент по uid из массива на месте.
 * @param {Array<PlaylistItem>} items Элементы плейлиста.
 * @param {number | null} uid uid удаляемого элемента.
 * @returns {boolean} Признак того, что элемент был найден и удалён.
 */
function removeByUid(items, uid) {
  const index = items.findIndex((item) => item.uid === uid);
  if (index === -1) return false;
  items.splice(index, 1);
  return true;
}

/**
 * Создаёт копию элемента, чтобы внешний код не менял локальную копию плейлиста.
 * @param {PlaylistItem | null} item Элемент плейлиста.
 * @returns {PlaylistItem | null} Копия элемента или null.
 */
function copyItem(item) {
  if (!item) return null;
  return { ...item, media: { ...item.media } };
}

export { createPlaylistState };
