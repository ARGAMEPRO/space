/* Настройки «Пространства».

   Холст по умолчанию хранится в этом браузере (IndexedDB) — данные никуда не уходят.
   Чтобы холсты лежали на сервере и открывались у любого человека по ссылке,
   укажите адрес сервера одним из способов:

   1) в адресе:  index.html?api=https://space.example.com
   2) здесь:     api: 'https://space.example.com'

   Локальный сервер: node server/server.js → http://localhost:8787?api=http://localhost:8787 */
(function () {
  var param = new URLSearchParams(location.search).get('api');
  if (param) localStorage.setItem('space-api', param);
  var api = param || localStorage.getItem('space-api') || '';
  window.SPACE_CONFIG = { api: api };
})();
