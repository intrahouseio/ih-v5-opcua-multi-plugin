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
// ФОРМИРОВАНИЕ УЗЛА
// =====================================================================
function formatNode(item, deviceId, parentId) {
    const realNodeId = item.nodeId;
    const uniqueId = `${deviceId}_${realNodeId}`;

    const isVariable = (item.nodeClass === 2);
    const isMethod   = (item.nodeClass === 4);
    const isFolder   = (item.nodeClass === 1 || item.nodeClass === 8 || item.nodeClass === 16);
    const isStructVar = isVariable && (item.baseDataType === 'Structure');

    const child = {
        id: uniqueId,
        title: item.browseName || item.displayName || realNodeId,
        nodeClass: item.nodeClass,
        parentId,
        nodeId: realNodeId,
        deviceId
    };

    if (isFolder || isStructVar) child.children = [];

    if (isVariable || isMethod) {
        let dt = item.baseDataType || item.dataType || 'Unknown';
        if (isMethod) dt = 'Method';
        else if (['Int16','Int32','UInt16','UInt32','Int64','UInt64','SByte','Byte'].includes(dt)) dt = 'Integer';
        else if (['Float','Double'].includes(dt)) dt = 'Float';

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
// ПЛАГИН
// =====================================================================
module.exports = async function (plugin) {
    let toSend = [];
    let T1;
    const params = plugin.params.data || {};
    const { buffertime, use_system_ts } = params;

    const clients = {};              // nodeId → OPCUAClient
    const nodeSubscriptions = {};    // nodeId → [{subId, groups:[...]}]
    const connectionStatusChannels = {}; // nodeId → { id, chan }
    const ensuringStatus = {};
    const subMap = {};               // `${nodeId}_${monId}` → { id, chanId, dataType }
    const sentNodes = new Set();

    async function addChannelRecord(channel) {
        // 1) если API умеет add
        if (plugin.channels && typeof plugin.channels.add === 'function') {
            try {
                await plugin.channels.add(channel);
                return true;
            } catch (e) {
                plugin.log(`channels.add error: ${e.message}`, 2);
            }
        }

        // 2) стандартный для v5 путь: get -> push -> set(array)
        if (plugin.channels && typeof plugin.channels.set === 'function') {
            try {
                const raw = (await plugin.channels.get()) || [];
                const arr = Array.isArray(raw) ? raw.slice() : [];
                if (!arr.some(c => (c._id || c.id) === (channel.id))) {
                    arr.push(channel);
                    await plugin.channels.set(arr);
                }
                return true;
            } catch (e1) {
                plugin.log(`channels.set(array) error: ${e1.message}`, 2);
                // fallback: вдруг set принимает один объект
                try {
                    await plugin.channels.set(channel);
                    return true;
                } catch (e2) {
                    plugin.log(`channels.set(single) error: ${e2.message}`, 2);
                }
            }
        }

        // 3) fallback через IPC
        try {
            plugin.send({ type: 'channels', op: 'add', data: [channel] });
            return true;
        } catch (e) {
            plugin.log(`channels add fallback error: ${e.message}`, 2);
        }
        return false;
    }

        async function ensureConnectionStatusChannel(node) {
        if (!node || !node.id) return null;
        if (ensuringStatus[node.id]) return ensuringStatus[node.id];

        ensuringStatus[node.id] = (async () => {
            const channelId = `${node.id}_ConnectionStatus`;
            const channelChan = channelId; // уникальный chan, не начинается с ns= — в OPC UA подписки не попадёт

            const data = await getCurrentData();
            const channels = findChannels(data);

            const existing = channels.find(ch =>
                ch.parent === node.id &&
                (ch.id === channelId ||
                 (ch.title === 'Connection Status' && ch.devpropname === 'Connection Status'))
            );

            if (existing) {
                connectionStatusChannels[node.id] = {
                    id: existing.id,
                    chan: existing.chan || existing.id
                };
                return connectionStatusChannels[node.id];
            }

            const newChannel = {
                id: channelId,
                title: 'Connection Status',
                chan: channelChan,
                devpropname: 'Connection Status',
                dataType: 'Integer',   // 1/0
                r: 1,
                w: 0,
                parent: node.id,
                did: node.id,
                deviceId: node.id,
                chstatus: 0
            };

            // важно: сохранить маппинг до set, чтобы onChange/события не потеряли его
            connectionStatusChannels[node.id] = { id: channelId, chan: channelChan };

            const ok = await addChannelRecord(newChannel);
            if (ok) plugin.log(`Node ${node.id}: system channel 'Connection Status' added`, 1);
            else    plugin.log(`Node ${node.id}: failed to add Connection Status channel`, 2);

            return connectionStatusChannels[node.id];
        })();

        try { return await ensuringStatus[node.id]; }
        finally { delete ensuringStatus[node.id]; }
    }

    function sendConnectionStatus(nodeId, connected) {
        const ch = connectionStatusChannels[nodeId];
        if (!ch) return;
        toSend.push({
            chanId: ch.chan,
            id: ch.id,
            value: connected ? 1 : 0,
            chstatus: 0,
            quality: 0,
            ts: Date.now()
        });
    }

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
            if (item.browseName === 'FolderType' || item.browseName === 'BaseObjectType' || item.browseName === 'PropertyType') continue;
            if (item.nodeClass === 8) continue;
            if (seen.has(item.nodeId)) continue;
            seen.add(item.nodeId);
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

    // =====================================================================
    // ПОДПИСКИ (новый механизм: subscription → monitoredGroup → items)
    // =====================================================================
    function createClientCallback(nodeId) {
        return (event, data) => {
            try {
                if (event === 'conn') {
                    if (data.event === 'opened') {
                        plugin.log(`Node ${nodeId}: connected`, 2);
                        sendConnectionStatus(nodeId, true);
                    } else if (data.event === 'reconnected') {
                        plugin.log(`Node ${nodeId}: RECONNECTED — rebuilding subscriptions`, 1);
                        sendConnectionStatus(nodeId, true);

                        nodeSubscriptions[nodeId] = [];
                        for (const key of Object.keys(subMap)) {
                            if (key.startsWith(`${nodeId}_`)) delete subMap[key];
                        }
                        (async () => {
                            try {
                                const curData = await getCurrentData();
                                const node = findNodes(curData).find(n => n.id === nodeId);
                                if (node) await setupSubscriptionsForNode(node);
                            } catch (e) {
                                plugin.log(`Reconnect rebuild error for ${nodeId}: ${e.message}`, 2);
                            }
                        })();
                    } else if (data.event === 'closed') {
                        plugin.log(`Node ${nodeId}: disconnected`, 2);
                        sendConnectionStatus(nodeId, false);
                    } else if (data.event === 'error') {
                        plugin.log(`Node ${nodeId}: error ${data.reason}`, 2);
                        sendConnectionStatus(nodeId, false);
                    }
                } else if (event === 'data') {
                    const { monitoredItemId, value, ts, quality, chstatus } = data;
                    const mapKey = `${nodeId}_${monitoredItemId}`;
                    const item = subMap[mapKey];
                    if (!item) return;

                    let val = value;
                    if (typeof val === 'boolean') val = val ? 1 : 0;

                    const finalTs       = use_system_ts ? Date.now() : (ts != null ? ts : Date.now());
                    const finalQuality  = quality  != null ? quality  : 0;
                    const finalChstatus = chstatus != null ? chstatus : 0;

                    toSend.push({
                        chanId:    item.chanId,
                        id:        item.id,
                        value:     val,
                        chstatus:  finalChstatus,
                        quality:   finalQuality,
                        ts:        finalTs
                    });
                }
            } catch (e) {
                plugin.log(`Callback error (node ${nodeId}): ${e.message}`, 2);
            }
        };
    }  

    async function destroySubscriptions(nodeId) {
        const list = nodeSubscriptions[nodeId] || [];
        const client = clients[nodeId];
        if (client) {
            for (const s of list) {
                try { client.deleteSubscription(s.subId); } catch (e) { /* ignore */ }
            }
        }
        // очистим subMap для этого nodeId
        for (const key of Object.keys(subMap)) {
            if (key.startsWith(`${nodeId}_`)) delete subMap[key];
        }
        nodeSubscriptions[nodeId] = [];
    }

    function unsubscribeItems(nodeId, monIds) {
        const client = clients[nodeId];
        if (!client || !monIds || monIds.length === 0) return [];

        // Найти subId, к которому относятся эти monIds
        // (в нашем случае — все monIds принадлежат конкретной subscription;
        //  если у вас несколько подписок — нужно сгруппировать по subId)
        const subscriptions = nodeSubscriptions[nodeId] || [];
        const results = [];

        // Если все monIds из одной подписки — можно вызвать одним batch-запросом
        for (const sub of subscriptions) {
            // subMap: key = `${nodeId}_${monId}`
            const idsForSub = monIds.filter(monId => {
                const key = `${nodeId}_${monId}`;
                return subMap[key];  // грубая проверка — если мы не храним subId в subMap
            });

            if (idsForSub.length === 0) continue;

            try {
                const res = client.unsubscribe(sub.subId, idsForSub);
                plugin.log(`Node ${nodeId}: unsubscribed ${res.length} items from sub ${sub.subId}`, 1);

                // Очищаем subMap
                for (const monId of idsForSub) {
                    delete subMap[`${nodeId}_${monId}`];
                }
                results.push(...res);
            } catch (e) {
                plugin.log(`Node ${nodeId}: unsubscribe error (sub ${sub.subId}): ${e.message}`, 2);
            }
        }

        return results;
    }

    async function setupSubscriptionsForNode(node) {
        const client = clients[node.id];
        if (!client) return;

        // Убить старые подписки (например, при переподключении/смене каналов)
        await destroySubscriptions(node.id);

        const data = await getCurrentData();
        const channels = findChannels(data).filter(ch => ch.parent === node.id);

        if (channels.length === 0) {
            plugin.log(`Node ${node.id}: no channels — subscriptions not created`, 1);
            return;
        }

        // Параметры: сначала per-node (из manifest share_node_folder_fields), потом plugin.params.data, потом дефолты
        const P = plugin.params.data || {};
        const maxVariablesSub = node.maxVariablesSub || P.maxVariablesSub || 4000;
        const maxVariablesMon = node.maxVariablesMon || P.maxVariablesMon || 100;
        const requestedPublishingInterval = node.requestedPublishingInterval || P.requestedPublishingInterval || 1000;
        const requestedLifetimeCount      = node.requestedLifetimeCount      || P.requestedLifetimeCount      || 100;
        const requestedMaxKeepAliveCount  = node.requestedMaxKeepAliveCount  || P.requestedMaxKeepAliveCount  || 10;
        const maxNotificationsPerPublish  = node.maxNotificationsPerPublish  || P.maxNotificationsPerPublish  || 100;
        const priority                    = node.priority                    || P.priority                    || 10;
        const defaultSamplingInterval     = node.samplingInterval            || P.samplingInterval            || 100;
        const defaultQueueSize            = node.queueSize                   || P.queueSize                   || 10;
        const defaultDiscardOldest        = node.discardOldest != null ? node.discardOldest : (P.discardOldest != null ? P.discardOldest : 1);

        // Собрать items
        const itemsToSub = [];
        for (const ch of channels) {
            const opcNodeId = extractNodeId(ch);
            if (!opcNodeId) continue;
            if (ch.dataType === 'Method' || ch.r == 0) continue;

            const samplingInterval = ch.parentsamplingInterval || defaultSamplingInterval;
            const queueSize        = ch.parentqueueSize        || defaultQueueSize;
            const discardOldestRaw = (ch.parentdiscardOldest != null) ? ch.parentdiscardOldest : defaultDiscardOldest;
            const discardOldest    = (discardOldestRaw == 1 || discardOldestRaw === true);

            itemsToSub.push({
                id: ch.id,
                chanId: opcNodeId,
                dataType: ch.dataType,
                samplingInterval,
                queueSize,
                discardOldest
            });
        }

        if (itemsToSub.length === 0) {
            plugin.log(`Node ${node.id}: nothing to subscribe (no readable channels)`, 1);
            return;
        }

        plugin.log(`Node ${node.id}: subscribe ${itemsToSub.length} items (maxSub=${maxVariablesSub}, maxMon=${maxVariablesMon})`, 1);

        // Разбиваем на подписки
        for (let si = 0; si < itemsToSub.length; si += maxVariablesSub) {
            const subItems = itemsToSub.slice(si, si + maxVariablesSub);

            let subId;
            try {
                subId = client.createSubscription({
                    publishingInterval: requestedPublishingInterval,
                    lifetimeCount:      requestedLifetimeCount,
                    maxKeepAliveCount:  requestedMaxKeepAliveCount,
                    maxNotificationsPerPublish,
                    priority
                });
                plugin.log(`Node ${node.id}: subscription ${subId} created (${subItems.length} items)`, 1);
            } catch (e) {
                plugin.log(`Node ${node.id}: createSubscription error: ${e.message}`, 2);
                continue;
            }

            const subscription = { subId, groups: [] };
            nodeSubscriptions[node.id].push(subscription);

            // Разбиваем на monitoredGroup
            for (let gi = 0; gi < subItems.length; gi += maxVariablesMon) {
                const groupItems = subItems.slice(gi, gi + maxVariablesMon);

                const requestItems = groupItems.map(it => ({
                    nodeId:           it.chanId,
                    samplingInterval: it.samplingInterval,
                    queueSize:        it.queueSize,
                    discardOldest:    it.discardOldest
                }));

                let results;
                try {
                    results = client.addMonitoredItems(subId, requestItems);
                } catch (e) {
                    plugin.log(`Node ${node.id}: addMonitoredItems error (sub ${subId}, group ${gi / maxVariablesMon}): ${e.message}`, 2);
                    continue;
                }

                let success = 0;
                for (let k = 0; k < results.length; k++) {
                    const res = results[k];
                    if (res.statusCode !== 0) {
                        plugin.log(`Node ${node.id}: monitored item ${res.nodeId} failed: 0x${(res.statusCode >>> 0).toString(16)}`, 2);
                        continue;
                    }
                    const srcItem = groupItems[k];
                    const mapKey = `${node.id}_${res.monitoredItemId}`;
                    subMap[mapKey] = {
                        id:        srcItem.id,
                        chanId:    srcItem.chanId,
                        dataType:  srcItem.dataType
                    };
                    success++;
                }

                subscription.groups.push({
                    groupIndex: gi / maxVariablesMon,
                    total:      groupItems.length,
                    success
                });

                plugin.log(`Node ${node.id}: monitoredGroup #${gi / maxVariablesMon} in sub ${subId}: ${success}/${groupItems.length} added`, 1);
            }
        }

        plugin.log(`Node ${node.id}: subscriptions ready (${nodeSubscriptions[node.id].length} sub(s))`, 1);
    }
    

    // =====================================================================
    // КЛИЕНТ
    // =====================================================================
    async function connectNode(node) {
        if (clients[node.id]) return clients[node.id];
        if (!node.endpointUrl) return null;

        const connParams = { url: String(node.endpointUrl) };

        if (node.auth_type === 'UserName' && node.userName) {
            connParams.username = String(node.userName);
            connParams.password = String(node.password || '');
        }

        const mode = String(node.messageSecurityMode || 'None');
        connParams.securityMode = mode;
        if (node.securityPolicy && node.securityPolicy !== 'None') {
            connParams.securityPolicy = `http://opcfoundation.org/UA/SecurityPolicy#${node.securityPolicy}`;
        } else {
            connParams.securityPolicy = 'http://opcfoundation.org/UA/SecurityPolicy#None';
        }

        if (node.trust_server_cert !== undefined) {
            connParams.trustServerCert = (node.trust_server_cert == 1 || node.trust_server_cert === true);
        }

        if (node.applicationUri && String(node.applicationUri).trim() !== '') {
            connParams.applicationUri = String(node.applicationUri);
        }

        const needsClientCert =
            node.auth_type === 'UserName' ||
            node.auth_type === 'Certificate' ||
            (node.messageSecurityMode && node.messageSecurityMode !== 'None');

        if (needsClientCert) {
            try {
                const pluginbasepath = (plugin.opt.pluginbasepath && plugin.opt.pluginbasepath !== 'undefined')
                    ? plugin.opt.pluginbasepath + '/' + (plugin.opt.id || 'unit')
                    : path.dirname(__filename);
                const cm = await certmanager.start(plugin, pluginbasepath);
                connParams.certPath = cm.certificateFile;
                connParams.keyPath  = cm.privateKeyFile;
                const autoUri = `urn:${os.hostname()}:NodeOPCUA-Client`;
                connParams.applicationUri =
                    (node.applicationUri && String(node.applicationUri).trim() !== '')
                        ? String(node.applicationUri)
                        : autoUri;
                plugin.log(`[connect] applicationUri = ${connParams.applicationUri}`, 2);
                plugin.log(`[certmanager] Using PKI at ${pluginbasepath}/pki`, 2);
            } catch (e) {
                plugin.log(`certmanager error: ${e.message}`, 2);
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

    async function connectAndSubscribe(node) {
        await ensureConnectionStatusChannel(node);

        const client = await connectNode(node);
        if (!client) {
            sendConnectionStatus(node.id, false);
            return null;
        }
        sendConnectionStatus(node.id, true);

        if (!nodeSubscriptions[node.id] || nodeSubscriptions[node.id].length === 0) {
            try {
                await setupSubscriptionsForNode(node);
            } catch (e) {
                plugin.log(`Node ${node.id}: setupSubscriptionsForNode error: ${e.message}`, 2);
            }
        }
        return client;
    }

    // =====================================================================
    // ПЕРВИЧНЫЙ СТАРТ
    // =====================================================================
    const initialData = await getCurrentData();
    const initialNodes = findNodes(initialData);
    const initialChannels = findChannels(initialData);
    plugin.log(`Initial nodes: ${initialNodes.length}, channels: ${initialChannels.length}`, 1);

    for (const node of initialNodes) {
        await connectAndSubscribe(node);
    }

    // =====================================================================
    // БУФЕРИЗОВАННАЯ ОТПРАВКА
    // =====================================================================
    function sendNext() {
        if (toSend.length > 0) {
            plugin.sendData(toSend);
            toSend = [];
        }
        T1 = setTimeout(sendNext, buffertime || 500);
    }
    sendNext();

    // =====================================================================
    // ЗАПИСЬ
    // =====================================================================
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
    // СКАНИРОВАНИЕ
    // =====================================================================
    plugin.onScan(async (scanObj) => {
        if (!scanObj || scanObj.stop) return;
        plugin.log(`Scan requested: subnode=${scanObj.subnode}, uuid=${scanObj.uuid}`, 1);

        const currentData = await getCurrentData();
        const currentNodes = findNodes(currentData);

        sentNodes.clear();

        for (const node of currentNodes) {
            await connectNode(node);
        }

        const targetNode = currentNodes.find(n => n.id === scanObj.subnode);

        if (!targetNode) {
            const root = {
                id: 'RootFolder',
                title: 'OPC UA Servers',
                nodeClass: 1,
                parentId: '',
                children: currentNodes.map(n => ({
                    id: n.id,
                    title: n.title || n.endpointUrl || n.id,
                    nodeClass: 1,
                    parentId: 'RootFolder',
                    foldertype: 'node',
                    nodeId: 'ns=0;i=84',
                    deviceId: n.id,
                    children: []
                }))
            };
            plugin.send({ type: 'scan', op: 'list', data: [root], uuid: scanObj.uuid });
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

    if (plugin.onScanexpand) {
        plugin.onScanexpand(async (scanObj) => {
            if (!scanObj || !scanObj.parent) return;

            const parentId = scanObj.parent.id;
            const originalTitle = scanObj.parent.title;
            let realNodeId = scanObj.parent.nodeId;
            let deviceId   = scanObj.parent.deviceId;

            // Fallback: вывести из parentId, если IntraSCADA не сохранила кастомные поля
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

            const client = clients[deviceId];
            if (!client) return;

            plugin.send({
                type: 'scan', op: 'update',
                data: { [parentId]: { title: originalTitle + ' (Loading...)' } },
                scanid: 'root'
            });

            try {
                const rawNodes = client.browse(realNodeId);
                const children = processRawNodes(rawNodes, deviceId, parentId);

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
        });
    }

    // =====================================================================
    // ПЕРЕСОЗДАНИЕ ПОДПИСОК ПРИ СМЕНЕ КАНАЛОВ
    // =====================================================================
    if (plugin.channels && plugin.channels.onChange) {
        plugin.channels.onChange(async () => {
            plugin.log('Channels changed, rebuilding subscriptions', 1);
            const data = await getCurrentData();
            const nodes = findNodes(data);
            for (const node of nodes) {
                await ensureConnectionStatusChannel(node);
                await connectNode(node);
                await setupSubscriptionsForNode(node);
            }
        });
    }

    if (plugin.nodes && plugin.nodes.onChange) {
        plugin.nodes.onChange(async () => {
            plugin.log('Nodes changed', 1);
            const data = await getCurrentData();
            const nodes = findNodes(data);
            for (const node of nodes) {
                await connectAndSubscribe(node);
            }
        });
    }

    if (plugin.devhard && plugin.devhard.onChange) {
        plugin.devhard.onChange(async () => {
            plugin.log('Devhard changed', 1);
            const data = await getCurrentData();
            const nodes = findNodes(data);
            for (const node of nodes) {
                await connectAndSubscribe(node);
            }
        });
    }

    process.on("SIGTERM", async () => {
        if (T1) clearTimeout(T1);
        for (const nodeId in clients) {
            try {
                await destroySubscriptions(nodeId);
                clients[nodeId].disconnect();
            } catch (e) { /* ignore */ }
        }
        plugin.exit();
    });
};