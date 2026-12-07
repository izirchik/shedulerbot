\# CyTube diagnostics



диагностика работы с cytube `tv.2ch.su`.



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

 "servers": \[

   {

     "url": "https://tv.2ch.su:443",

     "secure": false

   }

 ]

}

```



\## 3. Состояние пользователей и комнаты



В браузере доступны глобальные объекты `CLIENT`, `CHANNEL`, `USEROPTS`.



Проверенный пользователь:



```javascript

{

 name: "testoviy11",

 rank: 1,

 logged\_in: true,

 leader: false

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

 name: "\_testbot",

 rank: 1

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

 locked: false,

 openqueue: true

}

```



\## 4. Разрешения комнаты



Полученный снимок разрешений:



```javascript

{

 seeplaylist: -1,



 playlistadd: 1.5,

 playlistnext: 1.5,

 playlistmove: 1.5,

 playlistdelete: 2,

 playlistjump: 1.5,

 playlistaddlist: 1.5,



 oplaylistadd: -1,

 oplaylistnext: 1.5,

 oplaylistmove: 1.5,

 oplaylistdelete: 2,

 oplaylistjump: 1.5,

 oplaylistaddlist: 1.5,



 playlistaddcustom: 3,

 playlistaddrawfile: 2,

 playlistaddlive: 1.5,



 addnontemp: 2,

 settemp: 2,



 playlistshuffle: 2,

 playlistclear: 2,

 playlistlock: 2,



 exceedmaxlength: 2,

 exceedmaxitems: 2,

 exceedmaxdurationperuser: 2

}

```



Пользователь `testoviy11` с рангом `1` успешно добавил видео типа `cm` с `temp: true`.







\## 5. Авторизация через PM



Из браузера успешно отправлено:



```javascript

window.socket.emit("pm", {

 to: "\_testbot",

 msg: "BROWSER\_PM\_DIAG\_20261126\_A",

 meta: {}

});

```



Бот получил:



```javascript

{

 username: "testoviy11",

 msg: "BROWSER\_PM\_DIAG\_20261126\_A",

 meta: {},

 time: 1795684069123,

 to: "\_testbot"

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

 media: {

   id: "...",

   title: "...",

   seconds: 123,

   duration: "...",

   type: "...",

   meta: {}

 },

 uid: 12,

 temp: true,

 queueby: "testoviy11"

}

```



Другие подтверждённые форматы:



```javascript

// setCurrent

10



// mediaUpdate

{

 currentTime: 123,

 paused: false

}



// setPlaylistMeta

{

 count: 7,

 rawTime: 13060,

 time: "03:37:40"

}

```







\## 7. Добавление видео в очередь



\*\*Операция успешно проверена через браузер.\*\*



При добавлении видео в конец очереди браузер отправил:



```javascript

socket.emit("queue", {

 id: "<media-id>",

 type: "cm",

 pos: "end",

 temp: true

});

```



После обработки сервер разослал:



```javascript

{

 item: {

   media: {

     id: "<media-id>",

     title: "Душа (2020) ...",

     seconds: 6031,

     duration: "01:40:31",

     type: "cm",

     meta: {

       textTracks: \[],

       direct: {}

     }

   },

   uid: 12,

   temp: true,

   queueby: "testoviy11"

 },

 after: 5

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

\- Клиент самостоятельно отправил `socket.emit("delete", 12)` для проверки протокола удаления.

\- Сервер подтвердил удаление событием `delete: { uid: 12 }`.

\- После удаления пришёл `setPlaylistMeta` с `count: 6`.

\- Затем текущим стал UID 1, пришёл `changeMedia`.

\- Команда удаления успешно обработана сервером.

Перемещение
Клиентское событие: moveMedia с ["moveVideo",{"from":ID,"after":ID}]
Серверное событие: moveVideo с ["moveVideo",{"from":ID,"after":ID}]
После переключений между элементами приходили соответствующие ["changeMedia", "ID"] и ["jumpTo", "ID"]
Проверены реальные элементы типов cm, fi, yt, tw.
changeMedia содержит title, type, seconds.
mediaUpdate содержит currentTime, paused и приходит примерно раз в пять секунд.



