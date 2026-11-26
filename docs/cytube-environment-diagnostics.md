\# CyTube diagnostics



Результаты экспериментальной диагностики `tv.2ch.su`.



\## 1. Тестовая среда



\- Комната: `test`

\- URL: https://tv.2ch.su/r/test

\- Браузерный пользователь: `testoviy11`

\- Бот: `\_testbot`

\- Socket.IO namespace: `/`

\- Транспорт браузера: `websocket`



\## 2. Подключение и авторизация бота



Подтверждена последовательность подключения:



1\. `joinChannel` с `{ name: "test" }`.

2\. `login` с именем бота.

3\. Сервер запрашивает пароль комнаты.

4\. Бот отправляет `channelPassword`.

5\. Сервер отправляет `cancelNeedPassword`.

6\. Бот получает начальные данные комнаты.

7\. Авторизация завершается успешно.



После первоначального подключения ранг бота был `-1`, после входа — `1`.



Адрес сервера ранее получен через:



`https://tv.2ch.su/socketconfig/random.json`



Пример ответа:



```json

{

&#x20; "servers": \[

&#x20;   {

&#x20;     "url": "https://tv.2ch.su:443",

&#x20;     "secure": false

&#x20;   }

&#x20; ]

}

```



\## 3. Состояние пользователей и комнаты



В браузере доступны глобальные объекты `CLIENT`, `CHANNEL`, `USEROPTS`.



Проверенный пользователь:



```javascript

{

&#x20; name: "testoviy11",

&#x20; rank: 1,

&#x20; logged\_in: true,

&#x20; leader: false

}

```



При начальной синхронизации бот получил `userlist`:



| Пользователь | Ранг |

|---|---:|

| Adm | 999 |

| testoviy11 | 1 |

| \_console | 3 |



После входа бота сервер прислал `addUser`:



```javascript

{

&#x20; name: "\_testbot",

&#x20; rank: 1

}

```



Подтверждены события пользователей:

\- `userlist`

\- `addUser`

\- `userLeave`

\- `setUserRank`

\- `usercount`



Состояние тестовой комнаты:



```javascript

{

&#x20; locked: false,

&#x20; openqueue: true

}

```



\## 4. Разрешения комнаты



Полученный снимок разрешений:



```javascript

{

&#x20; seeplaylist: -1,



&#x20; playlistadd: 1.5,

&#x20; playlistnext: 1.5,

&#x20; playlistmove: 1.5,

&#x20; playlistdelete: 2,

&#x20; playlistjump: 1.5,

&#x20; playlistaddlist: 1.5,



&#x20; oplaylistadd: -1,

&#x20; oplaylistnext: 1.5,

&#x20; oplaylistmove: 1.5,

&#x20; oplaylistdelete: 2,

&#x20; oplaylistjump: 1.5,

&#x20; oplaylistaddlist: 1.5,



&#x20; playlistaddcustom: 3,

&#x20; playlistaddrawfile: 2,

&#x20; playlistaddlive: 1.5,



&#x20; addnontemp: 2,

&#x20; settemp: 2,



&#x20; playlistshuffle: 2,

&#x20; playlistclear: 2,

&#x20; playlistlock: 2,



&#x20; exceedmaxlength: 2,

&#x20; exceedmaxitems: 2,

&#x20; exceedmaxdurationperuser: 2

}

```



Пользователь `testoviy11` с рангом `1` успешно добавил видео типа `cm` с `temp: true`.







\## 5. Авторизация через PM



Из браузера успешно отправлено:



```javascript

window.socket.emit("pm", {

&#x20; to: "\_testbot",

&#x20; msg: "BROWSER\_PM\_DIAG\_20261126\_A",

&#x20; meta: {}

});

```



Бот получил:



```javascript

{

&#x20; username: "testoviy11",

&#x20; msg: "BROWSER\_PM\_DIAG\_20261126\_A",

&#x20; meta: {},

&#x20; time: 1795684069123,

&#x20; to: "\_testbot"

}

```



\*\*Подтверждено:\*\* сервер передаёт боту имя отправителя в поле `username`.



Дополнительные наблюдения:

\- PM вызывает всплывающее окно у пользователя.

\- Бот получает собственное эхо PM.

\- PM подходит для одноразового подтверждения личности, но неудобен для обычной синхронизации.



\## 6. Начальная синхронизация плейлиста



Подтверждены события:

\- `playlist`

\- `setCurrent`

\- `changeMedia`

\- `mediaUpdate`

\- `setPlaylistMeta`



Событие `playlist` содержит массив элементов. Структура элемента:



```javascript

{

&#x20; media: {

&#x20;   id: "...",

&#x20;   title: "...",

&#x20;   seconds: 123,

&#x20;   duration: "...",

&#x20;   type: "...",

&#x20;   meta: {}

&#x20; },

&#x20; uid: 12,

&#x20; temp: true,

&#x20; queueby: "testoviy11"

}

```



Другие подтверждённые форматы:



```javascript

// setCurrent

10



// mediaUpdate

{

&#x20; currentTime: 123,

&#x20; paused: false

}



// setPlaylistMeta

{

&#x20; count: 7,

&#x20; rawTime: 13060,

&#x20; time: "03:37:40"

}

```







\## 7. Добавление видео в очередь



\*\*Операция успешно проверена через браузер.\*\*



При добавлении видео в конец очереди браузер отправил:



```javascript

socket.emit("queue", {

&#x20; id: "<media-id>",

&#x20; type: "cm",

&#x20; pos: "end",

&#x20; temp: true

});

```



После обработки сервер разослал:



```javascript

{

&#x20; item: {

&#x20;   media: {

&#x20;     id: "<media-id>",

&#x20;     title: "Душа (2020) ...",

&#x20;     seconds: 6031,

&#x20;     duration: "01:40:31",

&#x20;     type: "cm",

&#x20;     meta: {

&#x20;       textTracks: \[],

&#x20;       direct: {}

&#x20;     }

&#x20;   },

&#x20;   uid: 12,

&#x20;   temp: true,

&#x20;   queueby: "testoviy11"

&#x20; },

&#x20; after: 5

}

```



Подтверждённые факты:



\- Браузер передаёт `id`, `type`, `pos`, `temp`.

\- Сервер возвращает нормализованный объект `item`.

\- Сервер назначает элементу `uid`.

\- Сервер указывает автора в `queueby`.

\- Сервер передаёт поле `after`.

\- После добавления приходит `setPlaylistMeta`.



В эксперименте `uid` нового элемента равнялся `12`, `after` — `5`.



Бот также получил входящие события:



```text

IN event: queue

IN event: setPlaylistMeta

```



\## 8. Удаление элемента



Наблюдалось входящее событие:



```javascript

{

&#x20; uid: 9

}

```



Название события: `delete`.



В соответствующем фрагменте браузерного журнала исходящего `delete` не было. Инициатор и причина удаления не установлены.



\## 9. Ещё не проверенные операции





\## 10. Источники результатов



Эксперименты проведены через:

\- браузерную консоль DevTools;

\- Network → WS → Messages;

\- Node.js Socket.IO-бота;

\- журналы входящих и исходящих событий бота.



Перемещение



Клиентское событие: moveMedia с { from, after }.



Серверное событие: moveVideo с { from, after }.



Проверено перемещение UID 5 в конец (after: "append") и восстановление после UID 4.



Обе операции подтверждены серверными событиями.



Итоговый порядок восстановлен.



Временность



Клиентское событие: setTemp с { uid, temp }.



Серверное событие: setTemp с теми же полями.



Для UID 1 проверены переключения false → true → false дважды.



Исходное значение восстановлено.



Переходы воспроизведения



Получены события setCurrent с UID 4, 5 и 0.



После переключений приходили соответствующие changeMedia.



Переходы между элементами работают.





Блокировка очереди



Клиентское событие: togglePlaylistLock.



Серверное событие: setPlaylistLocked.



Проверены переключения false → true → false дважды.



Итоговое состояние: locked: false.



Воспроизведение



Проверены реальные элементы типов cm, fi, yt, tw.



changeMedia содержит title, type, seconds.



mediaUpdate содержит currentTime, paused и приходит примерно раз в пять секунд.



\### Удаление элемента

\- Клиент самостоятельно отправил `socket.emit("delete", 12)` для проверки протокола удаления.

\- Сервер подтвердил удаление событием `delete: { uid: 12 }`.

\- После удаления пришёл `setPlaylistMeta` с `count: 6`.

\- Затем текущим стал UID 1, пришёл `changeMedia`.

\- Команда удаления успешно обработана сервером.

