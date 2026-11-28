//примеры кода:



// connector/handlers.js — ВХОД: сообщение 'event:create' от браузера


/**
 * Обрабатывает запрос на создание события и преобразует ошибки в ответ протокола.
 * @param {object} socket Подключение клиента, от имени которого выполняется запрос.
 * @param {object} payload Полученные от клиента данные события.
 * @returns {Promise<object>} Результат создания события или нормализованная ошибка после завершения операции.
 */
async function handleEventCreate(socket, payload) {

  try {

    const input = validateCreateInput(payload);              // шаг 1: форма данных

    const actor = requireActor(socket.id);                   // шаг 2: кто это

    const event = await scheduler.create(actor, input);      // шаги 3–7 внутри (ниже)

    return { ok: true, event };                              // РЕЗУЛЬТАТ

  } catch (err) {

    return toErrorResult(err);                               // единственное место ловли

  }

}



// scheduler/events.js — продолжение конвейера, шаги читаются сверху вниз


/**
 * Проверяет права, подготавливает и сохраняет событие, затем уведомляет клиентов.
 * @param {object} actor Подтверждённый пользователь, создающий событие.
 * @param {object} input Проверенные данные нового события.
 * @returns {Promise<object>} Сохранённое событие после завершения записи и уведомления.
 * @throws {Error} Ошибка fail() с кодом и сообщением проверки прав, если создание запрещено.
 */
async function createEvent(actor, input) {

  checkCreateRights(actor, input);                  // шаг 3: права

  const media = resolveMedia(input);                // шаг 4: ссылка → {type, id} или команда

  checkTimeAndLimits(actor, input);                 // шаг 5: время и лимиты

  const saved = await db.insertEvent({ ...input, ...media, created_by: actor.username }); // шаг 6

  notifyChanged(saved);                             // шаг 7: рассылка

  return saved;

}



/**
 * Проверяет разрешение пользователя на создание события.
 * @param {object} actor Подтверждённый пользователь, для которого проверяются права.
 * @param {object} input Данные события, учитываемые при проверке прав.
 * @returns {void} Ничего не возвращает при наличии права.
 * @throws {Error} Ошибка fail() с кодом и сообщением verdict, если право отсутствует.
 */
function checkCreateRights(actor, input) {

  const verdict = can(actor, 'create', input);

  if (!verdict.ok) throw fail(verdict.code, verdict.message);

}
