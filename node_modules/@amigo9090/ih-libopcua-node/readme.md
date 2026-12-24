# ih-libopcua-node

A cross-platform Node.js native addon for **OPC UA (IEC 62541)**, providing a robust OPC UA client built on top of [open62541](https://open62541.org/). Designed for industrial automation, SCADA integration, and secure data exchange with OPC UA servers — including support for encrypted connections, user authentication, subscriptions, and historical data access.

---

## ✨ Features

- **Full OPC UA Client Support**: Implements the OPC UA binary protocol with strong security features via `open62541`.
- **Multiple Authentication Modes**:
  - Anonymous
  - Username / Password
  - X.509 Client Certificate
- **Security Policies**: `None`, `Basic128Rsa15`, `Basic256`, `Basic256Sha256`, `Aes128_Sha256_RsaOaep`, `Aes256_Sha256_RsaPss` (mode: `None`, `Sign`, `SignAndEncrypt`).
- **Subscriptions**: Data-change monitored items with configurable publishing and sampling intervals, queue size, and discard policy.
- **Historical Data**: `ReadHistory` for raw historical values over a time range.
- **Address Space Navigation**: `Browse` (with automatic continuation-point handling) and `BrowseRecursive` for full-tree traversal.
- **Method Calls**: `CallMethod` with typed input/output arguments.
- **Cross-Platform Compatibility**: Supports Windows, Linux, and macOS with prebuilt binaries for x64, arm, and arm64.
- **Prebuilt Binaries**: Includes precompiled binaries for Node.js v20 (N-API v11), so no local compilation is required in most cases.
- **N-API Native**: Built with `node-addon-api`, forward-compatible with future Node.js versions.

---

## 🖥️ Supported Platforms

| Operating System | Architectures       | TLS backend |
|------------------|---------------------|-------------|
| Windows          | x64                 | mbedtls     |
| Linux            | x64, arm, arm64     | mbedtls     |
| macOS            | x64                 | OpenSSL     |
| macOS            | arm64               | mbedtls     |

---

## 🚀 Installation

1. Ensure you have **Node.js v20** (or newer) installed.
2. Install the package via npm:

   ```bash
   npm install @amigo9090/ih-libopcua-node --ignore-scripts
   ```

3. Prebuilt binaries are bundled in the tarball for all supported platforms/architectures — no compilation step is required.
   If you need to rebuild locally (e.g., for a custom Node.js version), you will need:
   - **Python 3.11+**
   - A compatible C++ compiler:
     - `gcc` / `g++` on Linux
     - `MSVC` on Windows
     - `clang` on macOS
   - Static **mbedtls** (Linux/Windows/macOS arm64) or **OpenSSL** (macOS x64)

---

## 📖 Usage

Below is a minimal example of connecting to an OPC UA server, reading a variable, calling a method, and subscribing to data changes.

```javascript
const { OPCUAClient } = require('@amigo9090/ih-libopcua-node');
const util = require('util');
const os = require('os');

// Создаём клиент с обработчиком событий
const client = new OPCUAClient((event, data) => {
    if (event === 'data') {
        console.log(`[SUB DATA] Item: ${data.monitoredItemId}, Value:`, util.inspect(data.value));
    } else if (event === 'conn' && data.event === 'opened') {
        console.log('=== Соединение установлено ===');

        // Чтение переменной
        try {
            const value = client.read("ns=1;s=Devices|FAN_001.state");
            console.log("Read:", util.inspect(value));
        } catch (e) {
            console.error("Read error:", e.message);
        }

        // Запись переменной
        try {
            const ok = client.write("ns=1;s=Devices|FAN_001.state", true);
            console.log("Write:", ok ? "OK" : "FAILED");
        } catch (e) {
            console.error("Write error:", e.message);
        }

        // Вызов метода
        try {
            const result = client.callMethod(
                "ns=1;s=Devices|FAN_001",     // objectId
                "ns=1;s=Devices|FAN_001.on",  // methodId
                []                            // inputArguments
            );
            console.log("CallMethod result:", result);
        } catch (e) {
            console.error("CallMethod error:", e.message);
        }

        // Подписка на изменения значения
        try {
            const subId = client.subscribe("ns=1;s=Devices|FAN_001.state", {
                publishingInterval: 1000,      // мс — период публикации
                samplingInterval:   100,       // мс — период опроса
                queueSize:          1,
                discardOldest:      true
            });
            console.log("Subscribed, monitoredItemId =", subId);
        } catch (e) {
            console.error("Subscribe error:", e.message);
        }
    } else {
        console.log(`[Event] ${event}:`, util.inspect(data));
    }
});

// Подключение (с сертификатом + логином/паролем)
client.connect({
    url: "opc.tcp://192.168.0.106:4334",

    // --- Аутентификация ---
    username: "admin",
    password: "password",

    // --- Клиентский сертификат (X.509) ---
    certPath: "./client_certificates/certs/OPCUA-Client_cert.pem",
    keyPath:  "./client_certificates/private/OPCUA-Client_key.pem",

    // --- Доверие сертификату сервера ---
    // true  → принимать любой сертификат сервера (dev/staging)
    // false → строгая проверка по serverCertPath / trust list
    trustServerCert: true,

    // --- Безопасность канала ---
    securityMode:   "SignAndEncrypt",   // "None" | "Sign" | "SignAndEncrypt"
    securityPolicy: "Basic256Sha256",

    // --- Уникальный URI приложения-клиента ---
    applicationUri: `urn:${os.hostname()}:NodeOPCUA-Client`
});

// Аккуратное завершение работы
process.on('SIGINT', () => {
    console.log('\n🛑 Завершение работы...');
    client.disconnect();
    process.exit(0);
});

// Держим процесс живым для приёма событий подписки
setInterval(() => {}, 1000);
```

### Пример: работа с историей

```javascript
// Последние 15 минут (по умолчанию)
const history = client.readHistory("ns=1;s=Devices|FAN_001.state");

// Или явный диапазон: [startMs, endMs] — Unix-время в миллисекундах
const startMs = Date.now() - 60 * 60 * 1000;  // 1 час назад
const endMs   = Date.now();
const history2 = client.readHistory("ns=1;s=Devices|FAN_001.state", startMs, endMs);

console.log(history2);  // [{ timestamp: 1700000000000, value: 42.5 }, ...]
```

### Пример: обход адресного пространства

```javascript
// Рекурсивный обход от RootFolder (ns=0;i=84), глубина 2
const tree = client.browseRecursive("ns=0;i=84", 2);

// Плоский список потомков конкретного узла
const children = client.browse("ns=1;s=Devices");
```

---

## 📚 API Reference (кратко)

| Метод | Описание |
|---|---|
| `connect(options)` | Устанавливает сессию с OPC UA сервером |
| `disconnect()` | Закрывает сессию и освобождает ресурсы |
| `read(nodeId)` | Читает атрибут `Value` узла |
| `write(nodeId, value)` | Пишет значение в узел (тип выводится из JS-значения) |
| `callMethod(objectId, methodId, args[])` | Вызывает OPC UA метод |
| `browse(nodeId)` | Возвращает прямых потомков узла (с авто-обходом continuation points) |
| `browseRecursive(nodeId, maxDepth)` | Рекурсивный обход дерева |
| `subscribe(nodeId, options?)` | Создаёт подписку на `DataChange` |
| `readHistory(nodeId, startMs?, endMs?)` | Читает историю (`HistoryRead`) |
| `getStatus()` | Возвращает `{ connected: boolean }` |

---

## 🛠️ Building from Source

To build the addon from source:

1. Clone the repository:

   ```bash
   git clone https://github.com/Amigo909090/ih-opcua-node.git
   cd ih-opcua-node
   ```

2. Install dependencies:

   ```bash
   npm install
   ```

3. Configure and build:

   ```bash
   npm run configure
   npm run build
   ```

4. Optionally, generate prebuilt binaries:

   ```bash
   npm run prebuild
   ```

---

## 🤝 Contributing

Contributions are welcome! To contribute:

1. Fork the repository.
2. Create a new branch for your feature or bug fix.
3. Submit a pull request with a clear description of your changes.

---

## 📜 License

This project is licensed under the **GNU General Public License v3.0** — see the [LICENSE](LICENSE) file for details.

Note: The bundled [`open62541`](https://open62541.org/) library is distributed under the [Mozilla Public License 2.0](https://www.mozilla.org/en-US/MPL/2.0/). Its headers and prebuilt static libraries are included in `lib/` for convenience; see `lib/src/open62541/` for the original notices.

---

## 💬 Support

For issues, questions, or feature requests, please open an issue on the [GitHub repository](https://github.com/Amigo909090/ih-opcua-node/issues).