const { OPCUAClient } = require('../build/Release/addon_opcua');
const util = require('util');
const path = require('path');
const fs = require('fs');
const os = require('os');

// --- Конфигурация подключения ---
const SERVER_URL = "opc.tcp://192.168.0.106:4334";

// Учётные данные для логин/пароль
const USERNAME = "admin";
const PASSWORD = "password";

// Пути к сертификатам клиента (DER формат!)
const CERT_PATH = path.join(__dirname, "client_certificates/certs/OPCUA-Client_cert.der");
const KEY_PATH = path.join(__dirname, "client_certificates/private/OPCUA-Client_key.der");

// Функция для красивого вывода дерева в консоль
function printTree(nodes, prefix = '', isRoot = true) {
    if (!nodes || nodes.length === 0) return;
    
    nodes.forEach((node, index) => {
        const isLast = index === nodes.length - 1;
        
        // Рисуем ветки
        const connector = isRoot ? '' : (isLast ? '└── ' : '├── ');
        
        // Определяем тип узла для информативности
        let typeStr = '';
        if (node.nodeClass === 1) typeStr = '[Объект]';
        else if (node.nodeClass === 2) typeStr = '[Переменная]';
        else if (node.nodeClass === 4) typeStr = '[Метод]';
        
        console.log(`${prefix}${connector}${node.browseName} (${node.nodeId}) ${typeStr}`);
        
        // Если есть дети, рекурсивно вызываем функцию
        if (node.children && node.children.length > 0) {
            const newPrefix = isRoot ? '' : prefix + (isLast ? '    ' : '│   ');
            printTree(node.children, newPrefix, false);
        }
    });
}

// --- Инициализация клиента ---
const client = new OPCUAClient((event, data) => {
    if (event === 'data') {
        console.log(`\n[SUB DATA] Item: ${data.monitoredItemId}, Value:`, util.inspect(data.value));
    } else if (event === 'conn' && data.event === 'opened') {
        // 👇 ВЫПОЛНЯЕМ ВСЁ ТОЛЬКО ПОСЛЕ ТОГО, КАК СЕССИЯ АКТИВИРОВАНА
        console.log("\n=== Подключение установлено, начинаем работу ===");
        
        // 1. Чтение
        try {
            const value = client.read("ns=1;s=Devices|FAN_001.state");
            console.log("Результат чтения:", util.inspect(value));
        } catch (e) {
            console.error("Read error:", e.message);
        }

        // 2. Запись
        try {
            const writeOk = client.write("ns=1;s=Devices|FAN_001.state", 1);
            console.log("Write result:", writeOk ? "OK" : "FAILED");
        } catch (e) { 
            console.error("Write error:", e.message); 
        }

        try {
            const result = client.callMethod(
                "ns=1;s=Devices|FAN_001",     // objectId (Объект, которому принадлежит метод)
                "ns=1;s=Devices|FAN_001.on",  // methodId (Сам метод)
                []                            // Аргументы (если нужны)
            );
            console.log("Метод on() выполнен. Ответ сервера:", result);
        } catch (e) {
            console.error("CallMethod error:", e.message);
        }

        // 3. Подписка (она же будет держать сессию живой, отправляя Publish-запросы)
        try {
            const subId = client.subscribe("ns=1;s=Devices|FAN_001.state");
            console.log("Subscribed, ID:", subId);
            console.log("Ожидание изменений... (измените значение в IntraSCADA)");
        } catch (e) { 
            console.error("Subscribe error:", e.message); 
        }

        console.log("\n=== ПОЛНОЕ ДЕРЕВО АДРЕСНОГО ПРОСТРАНСТВА (Глубина 2) ===");
        try {
            // Начинаем с RootFolder (ns=0;i=84)
            // Глубина 2 позволит увидеть Objects, Types, Views и их прямых потомков
            const tree = client.browseRecursive("ns=0;i=84", 2); 
            printTree(tree);
        } catch (e) { console.error("BrowseRecursive error:", e.message); }
    } else {
        console.log(`\n[Event] ${event}:`, util.inspect(data));
    }
});

// --- Проверка существования файлов (только для режима сертификатов) ---
function checkCertFiles() {
    const missing = [];
    if (!fs.existsSync(CERT_PATH)) missing.push(CERT_PATH);
    if (!fs.existsSync(KEY_PATH)) missing.push(KEY_PATH);
    
    if (missing.length > 0) {
        throw new Error(
            `Не найдены файлы сертификатов:\n  ${missing.join('\n  ')}\n\n` +
            `Запустите:\n` +
            `  1) cd examples && ./generate_client_cert.sh\n` +
            `  2) openssl rsa -in ./client_certificates/private/OPCUA-Client_key.pem \\\n` +
            `       -outform DER -out ./client_certificates/private/OPCUA-Client_key.der`
        );
    }
}

async function main() {
    try {
        // ===================================================================
        // ВАРИАНТ 1: Анонимное подключение (без аутентификации)
        // ===================================================================
        // Работает, если в IntraSCADA в настройках OPC UA Server снят
        // флаг "Использовать учетную запись Администратора"
        // ===================================================================
        /*console.log("=== Подключение (АНОНИМНО) ===");
        client.connect({
            url: SERVER_URL,
            endpointMustExist: false
        });*/

        // ===================================================================
        // ВАРИАНТ 2: Логин / Пароль
        // ===================================================================
        // Работает, если в IntraSCADA включена учётная запись Администратора
        // ===================================================================
           
        /*client.connect({
            url: SERVER_URL,
            username: "admin",
            password: "password",
            certPath: "./client_certificates/certs/OPCUA-Client_cert.pem",
            keyPath:  "./client_certificates/private/OPCUA-Client_key.pem",
            securityMode: "SignAndEncrypt", // или "Sign", если сервер принимает только подпись
            securityPolicy: "http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256",            

            applicationUri: `urn:${os.hostname()}:NodeOPCUA-Client`             
        });*/
        

        // ===================================================================
        // ВАРИАНТ 3: По сертификату (X.509)
        // ===================================================================
        // Требования:
        //   1) В IntraSCADA включён сертификат сервера
        //   2) Включён флаг "Автоматически доверять клиентам при подключении
        //      с помощью сертификата" ИЛИ сертификат клиента добавлен вручную
        //   3) Политика безопасности сервера: Basic256Sha256
        // ===================================================================
        
        console.log("=== Подключение (СЕРТИФИКАТ) ===");
        //checkCertFiles();
        client.connect({
            url: SERVER_URL,
            certPath: "./client_certificates/certs/OPCUA-Client_cert.pem",
            keyPath:  "./client_certificates/private/OPCUA-Client_key.pem",
            applicationUri: `urn:${os.hostname()}:NodeOPCUA-Client`,
            // Опционально: если IntraSCADA требует логин/пароль поверх сертификата,
            // можно добавить username и password одновременно:
            //username: "admin",
            //password: "password"
        });
        

        console.log("✅ Успешно подключено!");
        console.log(`   Режим: ${
            fs.existsSync(CERT_PATH) ? 'CERT' : 
            USERNAME ? 'USER/PASS' : 'ANONYMOUS'
        }`);

        
        // Держим процесс активным для получения событий подписки
        await new Promise(() => {});

        process.on('SIGINT', () => {
        console.log('\n🛑 Завершение работы, закрываем соединение...');
        if (client && typeof client.disconnect === 'function') {
            client.disconnect(); // Если у вас есть такой метод в C++
        }
        process.exit(0); // Принудительно закрываем Node.js
    });

    // Держим процесс активным (это стандартный пустой таймер)
    setInterval(() => {}, 1000);

    } catch (e) {
        console.error("\n❌ Ошибка выполнения:", e.message || e);
    }
}

main();