//примеры кода:



// connector/handlers.js — ВХОД: сообщение 'event:create' от браузера



async function handleEventCreate(socket, payload) {

&#x20; try {

&#x20;   const input = validateCreateInput(payload);              // шаг 1: форма данных

&#x20;   const actor = requireActor(socket.id);                   // шаг 2: кто это

&#x20;   const event = await scheduler.create(actor, input);      // шаги 3–6 внутри (ниже)

&#x20;   return { ok: true, event };                              // РЕЗУЛЬТАТ

&#x20; } catch (err) {

&#x20;   return toErrorResult(err);                               // единственное место ловли

&#x20; }

}



// scheduler/events.js — продолжение конвейера, шаги читаются сверху вниз



async function createEvent(actor, input) {

&#x20; checkCreateRights(actor, input);                  // шаг 3: права

&#x20; const media = resolveMedia(input);                // шаг 4: ссылка → {type, id} или команда

&#x20; checkTimeAndLimits(actor, input);                 // шаг 5: время и лимиты

&#x20; const saved = await db.insertEvent({ ...input, ...media, created\_by: actor.username }); // шаг 6

&#x20; notifyChanged(saved);                             // шаг 7: рассылка

&#x20; return saved;

}



function checkCreateRights(actor, input) {

&#x20; const verdict = can(actor, 'create', input);

&#x20; if (!verdict.ok) throw fail(verdict.code, verdict.message);

}

