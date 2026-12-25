const util = require("util");
const certmanager = require('./lib/certmanager');
const os = require('os');
const path = require('path');

let OPCUAClient;
try {
    ({ OPCUAClient } = require('@amigo9090/ih-libopcua-node'));
} catch (err) {
    throw new Error(`Failed to load native addon 'ih-libopcua-node': ${err.message}`);
}

// =====================================================================
// ФУНКЦИЯ ФОРМИРОВАНИЯ УЗЛА ДЛЯ INTRASCADA
// =====================================================================

/*function formatNode(item, deviceId, parentId) {
    const realNodeId = item.nodeId;
    const uniqueId = `${deviceId}_${realNodeId}`;
    
    const isVariable = (item.nodeClass === 2);
    const isMethod = (item.nodeClass === 4);
    const isFolder = (item.nodeClass === 1 || item.nodeClass === 8 || item.nodeClass === 16);
    
    const child = {
        id: uniqueId,
        title: item.browseName || item.displayName || realNodeId,
        nodeClass: item.nodeClass,
        parentId: parentId,
        nodeId: realNodeId,
        deviceId: deviceId
    };

    if (isFolder) child.children = [];

    if (isVariable || isMethod) {
        // ⚠️ Приоритет — baseDataType (String, Integer, Boolean, ...)
        let dt = item.baseDataType || item.dataType || 'Unknown';
        
        if (isMethod) dt = 'Method';
        else if (['Int16', 'Int32', 'UInt16', 'UInt32', 'Int64', 'UInt64', 'SByte', 'Byte'].includes(dt)) dt = 'Integer';
        else if (['Float', 'Double'].includes(dt)) dt = 'Float';
        // String, Boolean, DateTime, Guid, ByteString, Method, Unknown — оставляем как есть

        child.chan = realNodeId;
        child.r = isVariable ? 1 : 0;
        child.w = 1;
        child.dataType = dt;
        child.devpropname = child.title;

        child.channel = {
            chan: realNodeId,
            title: child.title,
            devpropname: child.title,
            dataType: dt,   
            r: child.r,
            w: child.w
        };
    }

    return child;
}*/

function formatNode(item, deviceId, parentId) {
    const realNodeId = item.nodeId;
    const uniqueId = `${deviceId}_${realNodeId}`;
    
    const isVariable = (item.nodeClass === 2);
    const isMethod = (item.nodeClass === 4);
    const isFolder = (item.nodeClass === 1 || item.nodeClass === 8 || item.nodeClass === 16);
    
    // ⚠️ Структура — это переменная, но у неё могут быть дочерние поля
    const isStructVar = isVariable && (item.baseDataType === 'Structure');

    const child = {
        id: uniqueId,
        title: item.browseName || item.displayName || realNodeId,
        nodeClass: item.nodeClass,
        parentId: parentId,
        nodeId: realNodeId,
        deviceId: deviceId
    };

    // ⚠️ Добавляем children и папкам, и структурам
    if (isFolder || isStructVar) {
        child.children = [];
    }

    if (isVariable || isMethod) {
        let dt = item.baseDataType || item.dataType || 'Unknown';
        if (isMethod) dt = 'Method';
        else if (['Int16', 'Int32', 'UInt16', 'UInt32', 'Int64', 'UInt64', 'SByte', 'Byte'].includes(dt)) dt = 'Integer';
        else if (['Float', 'Double'].includes(dt)) dt = 'Float';

        child.chan = realNodeId;
        child.r = isVariable ? 1 : 0;
        child.w = 1;
        child.dataType = dt;
        child.devpropname = child.title;

        child.channel = {
            chan: realNodeId,
            title: child.title,
            devpropname: child.title,
            dataType: dt,
            r: child.r,
            w: child.w
        };
    }

    return child;
}
// =====================================================================
// ФУНКЦИЯ ФИЛЬТРАЦИИ И ДЕДУПЛИКАЦИИ
// =====================================================================



module.exports = async function (plugin) {
    let toSend = [];
    let T1;
    const params = plugin.params.data || {};
    const { buffertime, use_system_ts } = params;

    const clients = {};
    const subMap = {};   
    const sentNodes = new Set();

    async function getCurrentData() {
        const results = { nodes: [], channels: [], devhard: [] };
        if (plugin.nodes && plugin.nodes.get) {
            try { results.nodes = (await plugin.nodes.get()) || []; } catch (e) { plugin.log(`nodes.get() ${e.message}`, 2); }
        }
        if (plugin.channels && plugin.channels.get) {
            try { results.channels = (await plugin.channels.get()) || []; } catch (e) { plugin.log(`channels.get() ${e.message}`, 2); }
        }
        if (plugin.devhard && plugin.devhard.get) {
            try { results.devhard = (await plugin.devhard.get()) || []; } catch (e) { plugin.log(`devhard.get() ${e.message}`, 2); }
        }
        return results;
    }

function processRawNodes(rawNodes, deviceId, parentId) {
    const seen = new Set();
    const result = [];
    
    for (const item of rawNodes) {
        // 1. Игнорируем только системные типы (ObjectType = 8)
        if (item.browseName === 'FolderType' || item.browseName === 'BaseObjectType' || item.browseName === 'PropertyType') continue;
        
        // ⚠️ Разрешаем Методы (4) и Переменные (2), запрещаем только Типы (8)
        if (item.nodeClass === 8) continue; 
        
        // 2. Дедупликация внутри текущего ответа сервера
        if (seen.has(item.nodeId)) continue;
        seen.add(item.nodeId);
        
        // 3. Глобальная дедупликация (чтобы не дублировать при повторном раскрытии)
        const uniqueId = `${deviceId}_${item.nodeId}`;
        if (sentNodes.has(uniqueId)) continue;
        sentNodes.add(uniqueId);
        
        result.push(formatNode(item, deviceId, parentId));
    }
    return result;
}

    function findNodes(dataSources) {
        const all = [...dataSources.nodes, ...dataSources.devhard];
        const seen = new Set();
        const nodes = [];
        for (const item of all) {
            if (!item || item.foldertype !== 'node') continue;
            const id = item._id || item.id;
            if (!id || seen.has(id)) continue;
            seen.add(id);
            nodes.push({ ...item, id });
        }
        return nodes;
    }

    function findChannels(dataSources) {
        const all = [...dataSources.channels, ...dataSources.devhard];
        const seen = new Set();
        const channels = [];
        for (const item of all) {
            if (!item || item.foldertype === 'node') continue;
            if (!item.chan) continue;
            if (item.chan === 'ALL') continue;
            const id = item._id || item.id;
            if (!id || seen.has(id)) continue;
            seen.add(id);
            channels.push({ ...item, id });
        }
        return channels;
    }

    function extractNodeId(ch) {
        const candidates = [ch.chan, ch.address, ch.nodeId, ch.topic, ch.title];
        for (const v of candidates) {
            if (typeof v === 'string' && v.startsWith('ns=')) return v;
        }
        return null;
    }

    function subscribeChannel(nodeId, ch) {
        const client = clients[nodeId];
        if (!client) return;

        const opcNodeId = extractNodeId(ch);
        if (!opcNodeId) return;
        
        // Не подписываемся на методы (0x80350000)
        if (ch.dataType === 'Method' || ch.r == 0) return;

        for (const monId in subMap) {
            if (subMap[monId].some(s => s.id === ch.id)) return;
        }

        try {
            const monId = client.subscribe(opcNodeId);
            if (!subMap[monId]) subMap[monId] = [];
            subMap[monId].push({ id: ch.id, chanId: opcNodeId });
            plugin.log(`Node ${nodeId}: subscribed ${opcNodeId}, monId=${monId}`, 1);
        } catch (e) {
            plugin.log(`Subscribe error ${opcNodeId} (node ${nodeId}): ${e.message}`, 2);
        }
    }

    function createClientCallback(nodeId) {
        return (event, data) => {
            try {
                if (event === 'conn') {
                    if (data.event === 'opened') plugin.log(`Node ${nodeId}: connected`, 2);
                    if (data.event === 'closed') plugin.log(`Node ${nodeId}: disconnected`, 2);
                    if (data.event === 'error') plugin.log(`Node ${nodeId}: error ${data.reason}`, 2);
                }
                else if (event === 'data') {
                    const { monitoredItemId, value } = data;
                    const mapItems = subMap[monitoredItemId];
                    if (!mapItems) return;
                    let val = value;
                    if (typeof val === 'boolean') val = val ? 1 : 0;
                    mapItems.forEach(item => {
                        toSend.push({
                            chanId: item.chanId,
                            id: item.id,
                            value: val,
                            chstatus: 0,
                            quality: 0,
                            ts: use_system_ts ? Date.now() : Date.now()
                        });
                    });
                }
            } catch (e) {
                plugin.log(`Callback error (node ${nodeId}): ${e.message}`, 2);
            }
        };
    }

    /*function connectNode(node) {
        if (clients[node.id]) return clients[node.id];
        if (!node.endpointUrl) return null;

        const connParams = { url: String(node.endpointUrl) };
        if (node.auth_type === 'UserName' && node.userName) {
            connParams.username = String(node.userName);
            connParams.password = String(node.password || '');
        }
        if (node.certPath && node.keyPath) {
            connParams.certPath = String(node.certPath);
            connParams.keyPath = String(node.keyPath);
        }
        const mode = String(node.messageSecurityMode || 'None');
        connParams.securityMode = mode;
        if (mode !== 'None' && node.securityPolicy && node.securityPolicy !== 'None') {
            connParams.securityPolicy = `http://opcfoundation.org/UA/SecurityPolicy#${node.securityPolicy}`;
        }

        if (node.trust_server_cert !== undefined) {
            connParams.trustServerCert = (node.trust_server_cert == 1 || node.trust_server_cert === true);
        }

        if (node.applicationUri && String(node.applicationUri).trim() !== '') {
            connParams.applicationUri = String(node.applicationUri);
        }

        connParams.securityMode = node.messageSecurityMode || 'None';
        connParams.securityPolicy = node.securityPolicy || 'None';

        try {
            const client = new OPCUAClient(createClientCallback(node.id));
            client.connect(connParams);
            clients[node.id] = client;
            plugin.log(`Node ${node.id}: connected`, 1);
            return client;
        } catch (e) {
            plugin.log(`Connect error for node ${node.id}: ${e.message}`, 2);
            return null;
        }
    }*/

    async function connectNode(node) {
        if (clients[node.id]) return clients[node.id];
        if (!node.endpointUrl) return null;

        const connParams = { url: String(node.endpointUrl) };

        // --- Аутентификация ---
        if (node.auth_type === 'UserName' && node.userName) {
            connParams.username = String(node.userName);
            connParams.password = String(node.password || '');
        }

        // --- Security mode / policy ---
        const mode = String(node.messageSecurityMode || 'None');
        connParams.securityMode = mode;
        if (node.securityPolicy && node.securityPolicy !== 'None') {
            connParams.securityPolicy = `http://opcfoundation.org/UA/SecurityPolicy#${node.securityPolicy}`;
        } else {
            connParams.securityPolicy = 'http://opcfoundation.org/UA/SecurityPolicy#None';
        }

        // --- Trust server certificate ---
        if (node.trust_server_cert !== undefined) {
            connParams.trustServerCert = (node.trust_server_cert == 1 || node.trust_server_cert === true);
        }

        // --- ApplicationURI ---
        if (node.applicationUri && String(node.applicationUri).trim() !== '') {
            connParams.applicationUri = String(node.applicationUri);
            //connParams.applicationUri = `urn:${os.hostname()}:NodeOPCUA-Client`;
        }

        // --- АВТОГЕНЕРАЦИЯ PKI-структуры ---
        // Сертификат клиента нужен, когда:
        //   auth_type === UserName или Certificate, ИЛИ
        //   messageSecurityMode !== None (для шифрованного канала)
        const needsClientCert = 
            node.auth_type === 'UserName' ||
            node.auth_type === 'Certificate' ||
            (node.messageSecurityMode && node.messageSecurityMode !== 'None');

        if (needsClientCert) {
            try {
                //const pluginbasepath = (plugin.opt.pluginbasepath || '') + '/' + (plugin.opt.id || 'unit');
                const pluginbasepath = (plugin.opt.pluginbasepath &&
                        plugin.opt.pluginbasepath !== 'undefined')
                        ? plugin.opt.pluginbasepath + '/' + (plugin.opt.id || 'unit')
                        : path.dirname(__filename);   // __filename = <plugin>/app.js, dirname = <plugin>
                const cm = await certmanager.start(plugin, pluginbasepath);
                connParams.certPath = cm.certificateFile;   // PEM (OpenSSL прочитает)
                connParams.keyPath = cm.privateKeyFile;     // PEM
                const autoUri = `urn:${os.hostname()}:NodeOPCUA-Client`;
                connParams.applicationUri = (node.applicationUri && String(node.applicationUri).trim() !== '') ? String(node.applicationUri) : autoUri;
                plugin.log(`[connect] applicationUri = ${connParams.applicationUri}`, 2);
                plugin.log(`[certmanager] Using PKI at ${pluginbasepath}/pki`, 2);
            } catch (e) {
                plugin.log(`certmanager error: ${e.message}`, 2);
                // Даже если не удалось — пробуем подключиться без сертификата (может, анонимно)
            }
        }

        plugin.log(`Connecting node ${node.id} (${node.title}) → ${node.endpointUrl} [auth=${node.auth_type}, mode=${mode}]`, 1);

        try {
            const client = new OPCUAClient(createClientCallback(node.id));
            client.connect(connParams);
            clients[node.id] = client;
            plugin.log(`Node ${node.id}: connected`, 1);
            return client;
        } catch (e) {
            plugin.log(`Connect error for node ${node.id}: ${e.message}`, 2);
            return null;
        }
    }

    // --- Первичное подключение ---
    const initialData = await getCurrentData();
    const initialNodes = findNodes(initialData);
    const initialChannels = findChannels(initialData);
    plugin.log(`Initial nodes: ${initialNodes.length}, channels: ${initialChannels.length}`, 1);

    for (const node of initialNodes) {
        await connectNode(node);
        initialChannels
            .filter(ch => ch.parent === node.id)
            .forEach(ch => subscribeChannel(node.id, ch));
    }

    // --- Буферизованная отправка ---
    function sendNext() {
        if (toSend.length > 0) {
            plugin.sendData(toSend);
            toSend = [];
        }
        T1 = setTimeout(sendNext, buffertime || 500);
    }
    sendNext();

    // --- Запись ---
    async function performWrite(nodeId, chan, value, dataType, calcOut) {
        const client = clients[nodeId];
        if (!client) return false;

        let finalValue = value;
        
        if (calcOut) {
            try {
                const calcFunc = new Function('value', `return ${calcOut};`);
                finalValue = calcFunc(finalValue);
            } catch (e) {
                plugin.log(`Formula error for ${chan}: ${e.message}`, 2);
                return false;
            }
        }

        try {
            if (dataType === 'Method') {
                if (finalValue == 1 || finalValue === true || finalValue === 'true') {
                    let objectId = nodeId;
                    if (!objectId || !objectId.startsWith('ns=')) {
                        const lastDot = chan.lastIndexOf('.');
                        if (lastDot > 0) objectId = chan.substring(0, lastDot);
                    }
                    const result = client.callMethod(objectId, chan, []);
                    plugin.log(`Метод ${chan} вызван. Ответ: ${JSON.stringify(result)}`, 1);
                }
                return true;
            }

            if (dataType === 'Boolean' || dataType === 'Bool') {
                finalValue = (finalValue == 1 || finalValue === true || finalValue === 'true');
            }
            
            client.write(chan, finalValue);
            return true;
        } catch (err) {
            plugin.log(`Operation ERROR on ${chan}: ${err.message}`, 2);
            return false;
        }
    }

    plugin.onAct(async (data) => {
        try {
            const arr = Array.isArray(data) ? data : (data && data.data) || [];
            for (const element of arr) {
                const nodeId = element.parentnodefolder;
                const success = await performWrite(nodeId, element.chan, element.value, element.dataType, element.calc_out);
                if (success && element.wresult) {
                    plugin.sendData([{ id: element.id, value: element.value, chstatus: 0, quality: 0, ts: Date.now() }]);
                }
            }
        } catch (e) {
            plugin.log(`onAct error: ${e.message}`, 2);
        }
    });

    if (plugin.onCommand) {
        plugin.onCommand(async (message) => {
            if (message.command === 'writetochannel' && message.param === 'write') {
                try {
                    const nodeId = message.data.parentnodefolder;
                    const chan = message.data.chan;
                    const testValue = message.data.testValue;
                    const dataType = message.data.dataType;
                    const success = await performWrite(nodeId, chan, testValue, dataType, null);
                    
                    if (success) {
                        plugin.sendResponse(Object.assign({ payload: { success: true } }, message), 1);
                    } else {
                        plugin.sendResponse(Object.assign({ payload: { error: "Write failed" } }, message), 0);
                    }
                } catch (e) {
                    plugin.sendResponse(Object.assign({ payload: { error: e.message } }, message), 0);
                }
            }
            
            if (message.command === 'syncHistory') {
                try {
                    const nodeId = message.data.nodeId;
                    const client = clients[nodeId];
                    if (!client) throw new Error(`No client for node ${nodeId}`);
                    const history = client.readHistory(
                        message.data.chanarr[0].chan,
                        message.data.startTime,
                        message.data.endTime
                    );
                    const dataToSend = history.map(h => ({
                        id: message.data.chanarr[0].id,
                        value: h.value,
                        ts: h.timestamp
                    }));
                    if (dataToSend.length > 0) plugin.sendArchive(dataToSend);
                    plugin.sendResponse(Object.assign({ payload: { success: true } }, message), 1);
                } catch (err) {
                    plugin.sendResponse(Object.assign({ payload: { error: err.message } }, message), 0);
                }
            }
        });
    }

    // =====================================================================
    // 1. ПЕРВИЧНОЕ СКАНИРОВАНИЕ (КОРЕНЬ)
    // =====================================================================
    plugin.onScan(async (scanObj) => {
        if (!scanObj || scanObj.stop) return;
        plugin.log(`Scan requested: subnode=${scanObj.subnode}, uuid=${scanObj.uuid}`, 1);

        tryRegisterExpand();
        plugin.log(`onScanexpand currently available: ${!!plugin.onScanexpand}, registered: ${expandRegistered}`, 1);

        const currentData = await getCurrentData();
        const currentNodes = findNodes(currentData);

        sentNodes.clear();
        
        for (const node of currentNodes) {
            await connectNode(node);
        }

        const targetNode = currentNodes.find(n => n.id === scanObj.subnode);
        
        // targetNode найден
        plugin.log(`onScan: targetNode=${targetNode ? targetNode.id : 'none'} (subnode=${scanObj.subnode})`, 1);

            if (!targetNode) {
        const serverNodes = [];
        for (const n of currentNodes) {
            let children = [];
            const client = clients[n.id];
            if (client) {
                try {
                    const rawNodes = client.browse('ns=0;i=84');
                    children = processRawNodes(rawNodes, n.id, n.id);
                    plugin.log(`onScan: preloaded ${children.length} children for server ${n.id}`, 1);
                } catch (e) {
                    plugin.log(`onScan: preload error for ${n.id}: ${e.message}`, 2);
                }
            }
            serverNodes.push({
                id: n.id,
                title: n.title || n.endpointUrl || n.id,
                nodeClass: 1,
                parentId: 'RootFolder',
                foldertype: 'node',
                nodeId: 'ns=0;i=84',
                deviceId: n.id,
                children: children   // ← предзагруженные дети!
            });
        }

        const root = {
            id: 'RootFolder',
            title: 'OPC UA Servers',
            nodeClass: 1,
            parentId: '',
            children: serverNodes
        };
        plugin.send({ type: 'scan', op: 'list', data: [root], uuid: scanObj.uuid });
        plugin.log(`onScan: sent RootFolder with ${serverNodes.length} server(s), preloaded`, 1);
        return;
    }

        const client = clients[targetNode.id];
        if (!client) { plugin.log(`Scan: no client for node ${targetNode.id}`, 1); return; }

        try {
            const rawNodes = client.browse("ns=0;i=84");
            const deviceRootId = `${targetNode.id}_Root`;
            
            const deviceRoot = {
                id: deviceRootId,
                title: 'RootFolder',
                nodeClass: 1,
                parentId: '',
                children: processRawNodes(rawNodes, targetNode.id, deviceRootId)
            };

            plugin.send({ type: 'scan', op: 'list', data: [deviceRoot], uuid: scanObj.uuid });
        } catch (err) {
            plugin.log(`Scan error: ${err.message || err}`, 2);
        }
    });

    // =====================================================================
    // 2. РАСКРЫТИЕ УЗЛА (С ИНДИКАТОРОМ LOADING)
    // =====================================================================
    if (plugin.onScanexpand) {
        plugin.log(`plugin.onScanexpand type = ${typeof plugin.onScanexpand}`, 1);
        if (plugin.onScanexpand) {
            plugin.onScanexpand(async (scanObj) => {
                let expandRegistered = false;
                const expandHandler = async (scanObj) => {
                plugin.log(`onScanexpand called: parent=${JSON.stringify(scanObj && scanObj.parent ? scanObj.parent.id : null)}`, 1);
                if (!scanObj || !scanObj.parent) return;

                const parentId = scanObj.parent.id;
                const originalTitle = scanObj.parent.title;
                let realNodeId = scanObj.parent.nodeId;
                let deviceId = scanObj.parent.deviceId;

                // Fallback: вывести deviceId и realNodeId из parentId
                if (!deviceId && parentId) {
                    if (realNodeId && parentId.endsWith('_' + realNodeId)) {
                        deviceId = parentId.slice(0, -(realNodeId.length + 1));
                    } else if (parentId.includes('_ns=')) {
                        const idx = parentId.indexOf('_ns=');
                        deviceId = parentId.substring(0, idx);
                        if (!realNodeId) realNodeId = parentId.substring(idx + 1);
                    } else {
                        deviceId = parentId;
                        if (!realNodeId) realNodeId = 'ns=0;i=84';
                    }
                }
                if (!realNodeId) realNodeId = 'ns=0;i=84';

                plugin.log(`onScanexpand resolved: realNodeId=${realNodeId}, deviceId=${deviceId}`, 1);

                const client = clients[deviceId];
                if (!client) { plugin.log(`onScanexpand: no client for ${deviceId}`, 2); return; }

                plugin.send({
                    type: 'scan', op: 'update',
                    data: { [parentId]: { title: originalTitle + ' (Loading...)' } },
                    scanid: 'root'
                });
                try {
                    const rawNodes = client.browse(realNodeId);
                    plugin.log(`onScanexpand: browse(${realNodeId}) → ${rawNodes ? rawNodes.length : 0} refs`, 1);
                    const children = processRawNodes(rawNodes, deviceId, parentId);
                    plugin.log(`onScanexpand: sending ${children.length} children to ${parentId}`, 1);

                    plugin.send({
                        type: 'scan', op: 'update',
                        data: { [parentId]: { title: originalTitle } },
                        scanid: 'root'
                    });
                    plugin.send({
                        type: 'scan', op: 'add',
                        data: children,
                        parentid: parentId,
                        scanid: 'root'
                    });
                } catch (err) {
                    plugin.log(`Expand error for ${realNodeId}: ${err.message || err}`, 2);
                    plugin.send({
                        type: 'scan', op: 'update',
                        data: { [parentId]: { title: originalTitle } },
                        scanid: 'root'
                    });
                }
            }
        });            
        } else {
            plugin.log('WARNING: plugin.onScanexpand is not defined — lazy expand will not work on this IntraSCADA version', 2);
        }
    }

    if (plugin.channels && plugin.channels.onChange) {
        plugin.channels.onChange(async () => {
            plugin.log('Channels changed, re-subscribing', 1);
            const data = await getCurrentData();
            const nodes = findNodes(data);
            const channels = findChannels(data);
            for (const node of nodes) {
                await connectNode(node);
                channels
                    .filter(ch => ch.parent === node.id)
                    .forEach(ch => subscribeChannel(node.id, ch));
            }
        });
    }

    process.on("SIGTERM", async () => {
        if (T1) clearTimeout(T1);
        for (const nodeId in clients) {
            try { clients[nodeId].disconnect(); } catch (e) { }
        }
        plugin.exit();
    });
};