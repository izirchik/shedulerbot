//примеры кода:



// connector/handlers.js — ВХОД: сообщение 'event:create' от браузера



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



async function createEvent(actor, input) {

  checkCreateRights(actor, input);                  // шаг 3: права

  const media = resolveMedia(input);                // шаг 4: ссылка → {type, id} или команда

  checkTimeAndLimits(actor, input);                 // шаг 5: время и лимиты

  const saved = await db.insertEvent({ ...input, ...media, created_by: actor.username }); // шаг 6

  notifyChanged(saved);                             // шаг 7: рассылка

  return saved;

}



function checkCreateRights(actor, input) {

  const verdict = can(actor, 'create', input);

  if (!verdict.ok) throw fail(verdict.code, verdict.message);

}
