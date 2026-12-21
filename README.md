# OPC UA Multi-Client Plugin for IntraSCADA

Плагин для **IntraSCADA v5**, реализующий мульти-клиент OPC UA. Поддерживает несколько независимых подключений к разным OPC UA-серверам одновременно, с аутентификацией по логину/паролю и по X.509 сертификату, шифрованием канала, подписками на изменения, чтением истории, вызовом методов и обходом адресного пространства.

---

## ✨ Возможности

- ✅ **Мульти-клиент**: несколько независимых подключений к разным OPC UA серверам в одном плагине.
- ✅ **Аутентификация**:
  - `Anonymous` — анонимное подключение
  - `UserName` — логин / пароль
  - `Certificate` — X.509 сертификат клиента
- ✅ **Шифрование канала**:
  - Политики: `None`, `Basic128Rsa15`, `Basic256`, `Basic256Sha256`, `Aes128_Sha256_RsaOaep`, `Aes256_Sha256_RsaPss`
  - Режимы: `None`, `Sign`, `SignAndEncrypt`
- ✅ **Подписки на изменения данных** (DataChange) — с настраиваемыми параметрами подписки и мониторинга.
- ✅ **Чтение истории** (`HistoryRead`) — за произвольный диапазон времени.
- ✅ **Вызов методов** (`CallMethod`) — с типизированными аргументами.
- ✅ **Обход адресного пространства**: `Browse` (с автоматическим обходом continuation points) и `BrowseRecursive` для рекурсивного дерева.
- ✅ **Резервирование** (redundancy) — автоматическое переключение на резервный сервер и обратно.
- ✅ **Сканирование** адресного пространства через UI IntraSCADA (с «ленивой» загрузкой детей узла).
- ✅ **Автогенерация PKI** и сертификата клиента через OpenSSL CLI (не требуется node-opcua).
- ✅ **Нативная реализация на C++** — Node.js addon через N-API (`ih-libopcua-node`), с prebuilt-бинарниками для Windows / Linux / macOS (x64, arm, arm64).
- ✅ **Динамическое добавление/удаление узлов** через UI.
- ✅ **Настраиваемые тайминги подписок**: publishing interval, lifetime count, keep-alive count, priority, sampling interval, queue size, discard policy.
- ✅ **`chstatus`** (индикация качества канала) и привязка к `devpropname`.

---

## 🖥️ Поддерживаемые платформы

| ОС | Архитектуры | TLS-бэкенд |
|---|---|---|
| Windows | x64 | mbedtls |
| Linux | x64, arm, arm64 | mbedtls |
| macOS | x64 | OpenSSL |
| macOS | arm64 | mbedtls |

---

## 📦 Установка

### Требования

- **IntraSCADA v5.18+**
- **Node.js 20.x** (обычно уже есть в IntraSCADA)
- **OpenSSL CLI** в `PATH` (для `certmanager.js` — автогенерации PKI)
- Prebuilt-бинарники `ih-libopcua-node` (устанавливаются автоматически через npm)

### Способ 1 — через дашборд IntraSCADA

1. Откройте **Project Manager → вкладка Плагины**.
2. Нажмите **Проверить обновления**.
3. Найдите `opcua-multi` в списке.
4. Нажмите **Установить**.

### Способ 2 — вручную (для разработки)

```bash
cd /var/lib/intrascada/plugins/
git clone https://github.com/intrahouseio/ih-v5-opcua-multi-plugin.git opcua-multi
cd opcua-multi
npm install
```

---

## ⚙️ Конфигурация

Каждый OPC UA сервер настраивается в виде **папки-узла** (fields в `manifest.json → default_channel_node_folder`):

| Поле | Описание |
|---|---|
| `title` | Название узла |
| `endpointUrl` | URL сервера (например `opc.tcp://192.168.0.106:4334`) |
| `use_redundancy` | Включить резервирование (0/1) |
| `redundancy_endpointUrl` | URL резервного сервера |
| `auth_type` | `Anonymous` \| `UserName` \| `Certificate` |
| `userName`, `password` | Учётные данные (для `UserName`) |
| `securityPolicy` | `None`, `Basic256Sha256`, … |
| `messageSecurityMode` | `None`, `Sign`, `SignAndEncrypt` |
| `trust_server_cert` | Доверять сертификату сервера (dev/staging) |
| `applicationUri` | ApplicationURI клиента (должен совпадать с сертификатом) |
| `maxVariablesSub` | Макс. переменных в подписке |
| `requestedPublishingInterval` | Период публикации (мс) |
| `requestedLifetimeCount` | Lifetime count |
| `requestedMaxKeepAliveCount` | Max keep-alive count |
| `maxNotificationsPerPublish` | Уведомлений на публикацию |
| `priority` | Приоритет подписки |
| `maxVariablesMon` | Макс. переменных в группе мониторинга |
| `samplingInterval` | Период опроса (мс) |
| `queueSize` | Размер очереди monitored item |
| `discardOldest` | Отбрасывать самое старое значение |

Общие параметры плагина (вкладка **Common**):

| Поле | Описание |
|---|---|
| `buffertime` | Время буферизации перед отправкой в IntraSCADA (мс, по умолчанию 500) |
| `use_system_ts` | Использовать системное время для ts (0/1) |

---

## 📖 Пример использования

### Чтение, запись и подписка (фрагмент `app.js`)

```javascript
const util = require('util');
const { OPCUAClient } = require('ih-libopcua-node');

module.exports = async function (plugin) {
    const clients = {};
    const subMap = {};
    let toSend = [];

    // Колбэк для подписки
    function createClientCallback(nodeId) {
        return (event, data) => {
            if (event === 'data') {
                const { monitoredItemId, value } = data;
                const mapItems = subMap[monitoredItemId] || [];
                mapItems.forEach(item => {
                    toSend.push({
                        chanId: item.chanId,
                        id: item.id,
                        value: typeof value === 'boolean' ? (value ? 1 : 0) : value,
                        chstatus: 0,
                        quality: 0,
                        ts: Date.now()
                    });
                });
            }
        };
    }

    // Подключение узла
    async function connectNode(node) {
        if (clients[node.id]) return clients[node.id];
        const connParams = {
            url: node.endpointUrl,
            username: node.auth_type === 'UserName' ? node.userName : undefined,
            password: node.auth_type === 'UserName' ? node.password : undefined,
            securityMode: node.messageSecurityMode,
            securityPolicy: node.securityPolicy
                ? `http://opcfoundation.org/UA/SecurityPolicy#${node.securityPolicy}`
                : undefined,
            trustServerCert: node.trust_server_cert == 1,
            applicationUri: node.applicationUri
        };
        const client = new OPCUAClient(createClientCallback(node.id));
        client.connect(connParams);
        clients[node.id] = client;
        return client;
    }

    // Первичная инициализация узлов
    const initialData = await plugin.nodes.get();
    const initialNodes = (initialData || []).filter(n => n.foldertype === 'node');

    for (const node of initialNodes) {
        await connectNode(node);
    }

    // Буферизованная отправка
    setInterval(() => {
        if (toSend.length > 0) {
            plugin.sendData(toSend);
            toSend = [];
        }
    }, plugin.params.data.buffertime || 500);
};
```

### Сканирование через UI

Плагин поддерживает **пошаговое раскрытие узлов** (`onScanexpand`): при клике на папку в UI IntraSCADA выполняется `browse` соответствующего OPC UA узла, а дочерние элементы добавляются в дерево. Пока идёт обход — заголовок папки меняется на `«Loading...»`.

---

## 🗂️ Структура плагина

```
opcua-multi/
├── app.js                      # Основная логика (подключения, подписки, сканирование)
├── index.js                    # Точка входа (загружает plugin API и запускает app)
├── manifest.json               # Описание плагина для IntraSCADA
├── opcua.ih                    # Метаданные (id, версия)
├── package.json                # Зависимости и скрипты
├── lib/
│   ├── certmanager.js          # Автогенерация PKI + сертификата через OpenSSL CLI
│   ├── connectionManager.js    # (legacy, node-opcua) — управление соединениями
│   └── scanner.js              # (legacy, node-opcua) — обход адресного пространства
├── locale/
│   ├── en.json                 # Локализация (English)
│   └── ru.json                 # Локализация (Русский)
└── v5/
    ├── formPluginCommon.json   # Форма «Common» (buffertime, use_system_ts)
    ├── formPluginChannelsTable.json
    ├── channelform.json        # Форма канала (r/w, calc, calc_out, test write)
    └── channelfolder.json      # Доп. поля для папки-узла
```

---

## 🛠️ Сборка из исходников (для `ih-libopcua-node`)

Если вам нужно пересобрать нативный аддон:

```bash
git clone https://github.com/Amigo909090/ih-opcua-node.git
cd ih-opcua-node
npm install
npm run configure
npm run build
npm run prebuild   # опционально — prebuilt-бинарники
```

Требования:
- **Python 3.11+**
- Компилятор C++: `gcc`/`g++` (Linux), `MSVC` (Windows), `clang` (macOS)
- Статические **mbedtls** (Linux/Windows/macOS arm64) или **OpenSSL** (macOS x64)

---

## 🤝 Contributing

1. Форкните репозиторий.
2. Создайте ветку под фичу/фикс.
3. Отправьте Pull Request с описанием изменений.

---

## 📜 Лицензия

Проект лицензирован под **MIT License** — см. файл [LICENSE](LICENSE).

---

## 💬 Поддержка

Вопросы, баги и фиче-реквесты — в [GitHub Issues](https://github.com/intrahouseio/ih-v5-opcua-multi-plugin/issues).