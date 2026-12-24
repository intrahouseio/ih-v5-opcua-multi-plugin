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

// --- Инициализация клиента ---
const client = new OPCUAClient((event, data) => {
    if (event === 'data') {
        console.log(`\n[SUB DATA] Item: ${data.monitoredItemId}, Value:`, util.inspect(data.value));
    } else if (event === 'conn' && data.event === 'opened') {
        // 👇 ВЫПОЛНЯЕМ ВСЁ ТОЛЬКО ПОСЛЕ ТОГО, КАК СЕССИЯ АКТИВИРОВАНА
        console.log("\n=== Подключение установлено, начинаем работу ===");
        
        // 1. Чтение
        try {
            const value = client.read("ns=1;s=Devices|_414_BI030B02A.PV");
            console.log("Результат чтения:", util.inspect(value));
        } catch (e) {
            console.error("Read error:", e.message);
        }

        // 2. Запись
        try {
            const writeOk = client.write("ns=1;s=Devices|_414_BI030B02A.PV", 46);
            console.log("Write result:", writeOk ? "OK" : "FAILED");
        } catch (e) { 
            console.error("Write error:", e.message); 
        }

        // 3. Подписка (она же будет держать сессию живой, отправляя Publish-запросы)
        try {
            const subId = client.subscribe("ns=1;s=Devices|_414_BI030B02A.PV", {
                // Subscription Parameters
                publishingInterval: 1000,
                lifetimeCount: 100,
                maxKeepAliveCount: 10,
                maxNotificationsPerPublish: 100,
                priority: 10,
                
                // MonitoredItem Parameters
                samplingInterval: 100,
                queueSize: 10,
                discardOldest: true,

                // Limits
                maxVariablesPerSubscription: 4000,
                maxVariablesPerMonitorGroup: 100
            });            
            console.log("Subscribed, ID:", subId);
            console.log("Ожидание изменений... (измените значение в IntraSCADA)");
        } catch (e) { 
            console.error("Subscribe error:", e.message); 
        }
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

            applicationUri: `urn:${os.hostname()}:NodeOPCUA-Client` ,
            
            securityPolicy: "http://opcfoundation.org/UA/SecurityPolicy#Aes128_Sha256_RsaOaep"
        });*/

        client.connect({
            url: SERVER_URL,
            username: "admin",
            password: "password",
            certPath: "./client_certificates/certs/OPCUA-Client_cert.pem",
            keyPath:  "./client_certificates/private/OPCUA-Client_key.pem",
            securityMode: "Sign", // или "Sign", если сервер принимает только подпись
            securityPolicy: "http://opcfoundation.org/UA/SecurityPolicy#Basic256Sha256",
            serverCertPath: "./certificate.pem", // путь к файлу сертификата сервера

            applicationUri: `urn:${os.hostname()}:NodeOPCUA-Client` 

            //applicationUri: `urn:${os.hostname()}:NodeOPCUA-Client`
            //securityPolicy: "http://opcfoundation.org/UA/SecurityPolicy#Aes128_Sha256_RsaOaep"
        });
        /*client.connect({
            url: "opc.tcp://127.0.0.1:4334",
            username: "admin",
            password: "password",
            securityMode: "None"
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
        
        /*console.log("=== Подключение (СЕРТИФИКАТ) ===");
        //checkCertFiles();
        client.connect({
            url: SERVER_URL,
            certPath: "./client_certificates/certs/OPCUA-Client_cert.pem",
            keyPath:  "./client_certificates/private/OPCUA-Client_key.pem",
            applicationUri: `urn:${os.hostname()}:NodeOPCUA-Client`,
            // Опционально: если IntraSCADA требует логин/пароль поверх сертификата,
            // можно добавить username и password одновременно:
            username: "admin",
            password: "password"
        });*/
        

        console.log("✅ Успешно подключено!");
        console.log(`   Режим: ${
            fs.existsSync(CERT_PATH) ? 'CERT' : 
            USERNAME ? 'USER/PASS' : 'ANONYMOUS'
        }`);

        // ===================================================================
        // Тестовая нагрузка (работает во всех режимах)
        // ===================================================================
        
        // 1. Чтение
        /*console.log("\n=== Чтение значения ===");
        const value = client.read("ns=1;s=Devices|_414_BI030B02A.PV");
        console.log("Результат:", util.inspect(value));

        // 2. Запись
        console.log("\n=== Запись значения ===");
        try {
            const writeOk = client.write("ns=1;s=Devices|_414_BI030B02A.PV", 46);
            console.log("Write result:", writeOk ? "OK" : "FAILED");
        } catch (e) { 
            console.error("Write error:", e.message); 
        }

        // 3. Подписка
        console.log("\n=== Подписка ===");
        try {
            const subId = client.subscribe("ns=1;s=Devices|_414_BI030B02A.PV");
            console.log("Subscribed, ID:", subId);
            console.log("Ожидание изменений... (измените значение в IntraSCADA)");
        } catch (e) { 
            console.error("Subscribe error:", e.message); 
        }*/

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