const util = require('util');

(async () => {
  let plugin;
  try {
    const opt = getOptFromArgs();
    const pluginapi = opt && opt.pluginapi ? opt.pluginapi : 'ih-plugin-api';
    plugin = require(pluginapi + '/index.js')();
    plugin.opt = opt;
    plugin.log('Plugin opcua-multi (C++ addon) has started.', 0);

    plugin.params.data = await plugin.params.get();

    // Диагностика: какие методы есть
    plugin.log(`Available: nodes=${typeof plugin.nodes}, channels=${typeof plugin.channels}, devhard=${typeof plugin.devhard}`, 1);

    // Первичная загрузка
    try {
      if (plugin.channels && plugin.channels.get) {
        plugin.channels.data = await plugin.channels.get();
        plugin.log(`Initial channels: ${plugin.channels.data.length} records`, 1);
      }
    } catch (e) {
      plugin.log(`channels.get() error: ${e.message}`, 1);
    }

    const app = require('./app');
    await app(plugin);

  } catch (err) {
    const msg = `Error: ${util.inspect(err)}`;
    if (plugin) plugin.exit(8, msg);
    else { console.error(msg); process.exit(8); }
  }
})();

function getOptFromArgs() {
  let opt;
  try { opt = JSON.parse(process.argv[2]); } catch (e) { opt = {}; }
  return opt;
}