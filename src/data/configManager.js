const fs = require('fs');
const fsPromises = require('fs').promises;
const path = require('path');

const CONFIG_FILE = path.join(__dirname, 'wareco_config.json');

let configCache = null;

const loadConfig = () => {
  try {
    const data = fs.readFileSync(CONFIG_FILE, 'utf8');
    configCache = JSON.parse(data);
    return configCache;
  } catch (error) {
    console.error('[config] Erreur chargement configuration:', error);
    return getDefaultConfig();
  }
};

const getDefaultConfig = () => ({
  prices: {
    override_enabled: false,
    default_multiplier: 1.0
  },
  limits: {
    max_vehicles_per_order: 3,
    max_special_price: 200000,
    max_payment_validators: 2
  },
  parking: {
    image_path: 'assets/delivery_point.png',
    max_slots: 15
  },
  payment: {
    allow_special_payment: true,
    payment_message_count: 1,
    prevent_duplicate_validation: true
  }
});

const getConfig = () => {
  if (!configCache) loadConfig();
  return configCache || getDefaultConfig();
};

const saveConfig = async (newConfig) => {
  try {
    const tmpFile = `${CONFIG_FILE}.${Date.now()}.tmp`;
    await fsPromises.writeFile(tmpFile, JSON.stringify(newConfig, null, 2), 'utf8');
    await fsPromises.rename(tmpFile, CONFIG_FILE);
    configCache = newConfig;
    console.log('[config] Configuration sauvegardée avec succès');
    return true;
  } catch (error) {
    console.error('[config] Erreur sauvegarde configuration:', error);
    return false;
  }
};

const updateConfig = async (path, value) => {
  const config = getConfig();
  const keys = path.split('.');
  let current = config;
  for (let i = 0; i < keys.length - 1; i++) {
    if (!current[keys[i]]) current[keys[i]] = {};
    current = current[keys[i]];
  }
  current[keys[keys.length - 1]] = value;
  return await saveConfig(config);
};

const getConfigValue = (path, defaultValue = null) => {
  const config = getConfig();
  const keys = path.split('.');
  let current = config;
  for (const key of keys) {
    if (current && typeof current === 'object' && key in current) {
      current = current[key];
    } else {
      return defaultValue;
    }
  }
  return current;
};

module.exports = {
  loadConfig,
  getConfig,
  saveConfig,
  updateConfig,
  getConfigValue,
  getDefaultConfig
};
