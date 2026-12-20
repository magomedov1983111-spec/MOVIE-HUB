MOVIE HUB — загрузка на GitHub и Render

В корне репозитория должны лежать:
- index.html
- server.js
- package.json
- .env.example (образец переменных; секретных ключей здесь нет)

Render:
1. Создайте Web Service и подключите этот GitHub-репозиторий.
2. Runtime: Node.
3. Build Command: npm install
4. Start Command: npm start
5. В настройках Environment добавляйте API-ключи отдельно. Не загружайте настоящий .env в публичный репозиторий.

Требуется Node.js 18 или новее. Без API-ключей сайт и локальные функции могут открываться, но интернет-поиск и серверный ИИ не будут полноценно работать.
