const { OPCUAClient } = require('../build/Release/addon_opcua');
const util = require('util');

const client = new OPCUAClient((event, data) => {
    if (event === 'data') {
        console.log(`\n[SUB DATA] Изменение значения! Item: ${data.monitoredItemId}, Value:`, util.inspect(data.value));
    } else {
        console.log(`\n[Event] ${event}:`, util.inspect(data));
    }
});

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

async function main() {
    try {
        console.log("=== Подключение к серверу IntraSCADA ===");
        
        client.connect({
            url: "opc.tcp://127.0.0.1:4334"
        });

        console.log("✅ Успешно подключено!");

        // 1. Чтение значения
        console.log("\n=== Чтение значения ===");
        const value = client.read("ns=1;s=Devices|_414_BI030B02A.PV");
        console.log("Результат чтения:", util.inspect(value));

        // 2. Запись значения
        console.log("\n=== WRITE ===");
        try {
            const writeOk = client.write("ns=1;s=Devices|_414_BI030B02A.PV", 45);
            console.log("Write result:", writeOk ? "OK" : "FAILED");
        } catch (e) { console.error("Write error:", e.message); }

        // 3. Подписка на изменения
        console.log("\n=== SUBSCRIBE ===");
        try {
            const subId = client.subscribe("ns=1;s=Devices|_414_BI030B02A.PV");
            console.log("Subscribed, ID:", subId);
            console.log("Ожидание изменений...");
        } catch (e) { console.error("Subscribe error:", e.message); }

        // 4. Рекурсивное сканирование с красивым выводом
        console.log("\n=== ПОЛНОЕ ДЕРЕВО АДРЕСНОГО ПРОСТРАНСТВА (Глубина 2) ===");
        try {
            // Начинаем с RootFolder (ns=0;i=84)
            // Глубина 2 позволит увидеть Objects, Types, Views и их прямых потомков
            const tree = client.browseRecursive("ns=0;i=84", 2); 
            printTree(tree);
        } catch (e) { console.error("BrowseRecursive error:", e.message); }

        // 5. Чтение истории (исправлен вывод даты)
        console.log("\n=== HISTORY READ (За последние 15 минут) ===");
        try {
            const history = client.readHistory("ns=1;s=Devices|_414_BI030B02A.PV");
            
            console.log(`History records: ${history.length}`);
            // Выводим последние 5 записей для примера
            history.slice(-5).forEach(item => {                
                const date = new Date(item.timestamp).toLocaleString('ru-RU');
                console.log(`  ${date} -> ${item.value}`);
            });
        } catch (e) { 
            console.error("History error:", e.message); 
        }

        // Держим процесс активным
        await new Promise(() => {});

    } catch (e) {
        console.error("\n❌ Ошибка выполнения:", e.message || e);
    }
}

main();