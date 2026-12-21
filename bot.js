const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionFlagsBits,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder
} = require("discord.js");

const fs = require("fs");
const path = require("path");
const axios = require("axios");

// ==================== SINGLE-BOT CONFIG ====================
// Configure one Discord application in Railway: BOT_TOKEN (or legacy BOT_TOKEN_1)
const BOT_CONFIG = {
  id: "1",
  name: "Kyperum",
  token: process.env.BOT_TOKEN || process.env.BOT_TOKEN_1,
  clientId: process.env.DISCORD_CLIENT_ID_1 || process.env.DISCORD_CLIENT_ID || "1545625902585487370"
};

if (!BOT_CONFIG.token) {
  console.error("❌ FATAL: Set BOT_TOKEN in Railway (legacy BOT_TOKEN_1 is also accepted).");
  process.exit(1);
}

const CONFIG = {
  apiBase: process.env.API_BASE,
  apiSecret: process.env.API_SECRET
};

const missing = [];
if (!CONFIG.apiBase) missing.push("API_BASE");
if (!CONFIG.apiSecret) missing.push("API_SECRET");
if (missing.length > 0) {
  console.error(`❌ FATAL: The following env vars are not set: ${missing.join(", ")}`);
  process.exit(1);
}

CONFIG.apiBase = CONFIG.apiBase.replace(/\/+$/, "");
console.log("🚀 Starting the Kyperum Discord bot...");

// Owner ID yang boleh pakai /premiumwhitelist dan /keypremium
const OWNER_ID = "1583985367835480278";

const DATA_DIR = path.join(__dirname, "data");
const KEYS_FILE = path.join(DATA_DIR, "keys.json");
const CONFIG_FILE = path.join(DATA_DIR, "botconfig.json");
const BLACKLIST_FILE = path.join(DATA_DIR, "blacklist.json");
const PREMIUM_FILE = path.join(DATA_DIR, "premium.json");
const HWID_COOLDOWN_FILE = path.join(DATA_DIR, "hwid_cooldowns.json");

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// ==================== PREMIUM HELPERS ====================
const PREMIUM_INFO = {
  discord: "https://discord.gg/q3y5zQdSK",
  priceIDR: "Rp 20.000",
  priceUSD: "$2",
  ultraPriceIDR: "Rp 50.000",
  ultraPriceUSD: "$5",
};

const internalHeaders = { "x-api-secret": CONFIG.apiSecret };

// ==================== DATA STORE (PostgreSQL via server API) ====================
// Source of truth is the web server. Local JSON files are migration-only.
const storeCache = {
  keys: [],
  botconfig: {},
  blacklist: [],
  premium: {},
  hwid_cooldowns: {},
};
let storeWriteChain = Promise.resolve();
/** true only after a successful load from the web server (PostgreSQL) */
let storeHydrated = false;

function localRead(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function isEmptyStore(data, fallback) {
  if (Array.isArray(fallback)) return !Array.isArray(data) || data.length === 0;
  return !data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).length === 0;
}

async function pullStore(name) {
  const res = await axios.get(`${CONFIG.apiBase}/api/internal/store/${name}`, {
    headers: internalHeaders,
    timeout: 20000,
  });
  return res.data;
}

async function pushStore(name, data) {
  await axios.post(
    `${CONFIG.apiBase}/api/internal/store/${name}`,
    { data },
    { headers: { ...internalHeaders, "Content-Type": "application/json" }, timeout: 20000 }
  );
}

function queuePush(name, data) {
  // Never push while not hydrated — prevents wiping PostgreSQL with empty cache on boot failure
  if (!storeHydrated) {
    console.warn(`⚠️  Skip persist ${name}: store not hydrated from server yet`);
    return Promise.resolve();
  }
  storeWriteChain = storeWriteChain
    .then(() => pushStore(name, data))
    .catch((err) => console.error(`❌ Failed to persist ${name}:`, err.response?.data || err.message));
  return storeWriteChain;
}

function readKeys() { return Array.isArray(storeCache.keys) ? storeCache.keys : []; }
function writeKeys(data) {
  const keys = Array.isArray(data) ? data.map((k) => ({
    ...k,
    key: String(k.key || "").toLowerCase().trim(),
    scriptId: k.scriptId != null ? String(k.scriptId) : k.scriptId,
    userId: k.userId != null ? String(k.userId) : k.userId,
  })) : [];
  storeCache.keys = keys;
  return queuePush("keys", keys);
}

function readConfig() {
  return storeCache.botconfig && typeof storeCache.botconfig === "object" ? storeCache.botconfig : {};
}
function writeConfig(data) {
  storeCache.botconfig = data && typeof data === "object" ? data : {};
  return queuePush("botconfig", storeCache.botconfig);
}

function readBlacklist() { return Array.isArray(storeCache.blacklist) ? storeCache.blacklist : []; }
function writeBlacklist(data) {
  storeCache.blacklist = Array.isArray(data) ? data : [];
  return queuePush("blacklist", storeCache.blacklist);
}

function readPremium() {
  return storeCache.premium && typeof storeCache.premium === "object" ? storeCache.premium : {};
}
function writePremium(data) {
  storeCache.premium = data && typeof data === "object" ? data : {};
  return queuePush("premium", storeCache.premium);
}

function readCooldowns() {
  return storeCache.hwid_cooldowns && typeof storeCache.hwid_cooldowns === "object"
    ? storeCache.hwid_cooldowns
    : {};
}
function writeCooldowns(data) {
  storeCache.hwid_cooldowns = data && typeof data === "object" ? data : {};
  return queuePush("hwid_cooldowns", storeCache.hwid_cooldowns);
}

async function initStoreFromServer() {
  const specs = [
    ["keys", KEYS_FILE, []],
    ["botconfig", CONFIG_FILE, {}],
    ["blacklist", BLACKLIST_FILE, []],
    ["premium", PREMIUM_FILE, {}],
    ["hwid_cooldowns", HWID_COOLDOWN_FILE, {}],
  ];

  const maxAttempts = 8;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      for (const [name, file, fallback] of specs) {
        let data = await pullStore(name);

        // One-time migrate local → PG only if server is empty and local has data
        if (isEmptyStore(data, fallback)) {
          const local = localRead(file, fallback);
          if (!isEmptyStore(local, fallback)) {
            console.log(`⬆️  Migrating local ${name} → PostgreSQL`);
            await pushStore(name, local);
            data = local;
          }
        }

        if (name === "keys" && Array.isArray(data)) {
          data = data.map((k) => ({
            ...k,
            key: String(k.key || "").toLowerCase().trim(),
            scriptId: k.scriptId != null ? String(k.scriptId) : k.scriptId,
            userId: k.userId != null ? String(k.userId) : k.userId,
          }));
        }
        storeCache[name] = data ?? fallback;
        console.log(`✅ Store loaded: ${name}`);
      }

      storeHydrated = true;
      console.log(`🔑 Keys ready: ${readKeys().length} | panels guilds: ${Object.keys(readConfig()).length}`);
      return;
    } catch (err) {
      console.error(`⚠️  Store load attempt ${attempt}/${maxAttempts} failed:`, err.response?.data || err.message);
      if (attempt < maxAttempts) {
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }

  // Last resort: local files for READ only — do NOT mark hydrated (blocks push wipe)
  console.error("❌ Could not hydrate store from server. Using local read-only fallback (writes disabled until restart succeeds).");
  for (const [name, file, fallback] of specs) {
    storeCache[name] = localRead(file, fallback);
  }
  storeHydrated = false;
}

function isPremiumLocal(userId) {
  const p = readPremium();
  const entry = p[String(userId)];
  if (!entry) return false;
  if (entry.expiry && new Date(entry.expiry) < new Date()) return false;
  return true;
}
function isUltraLocal(userId) {
  const p = readPremium();
  const entry = p[String(userId)];
  if (!entry) return false;
  if (entry.expiry && new Date(entry.expiry) < new Date()) return false;
  return String(entry.plan || "").toLowerCase() === "ultra";
}

async function checkPremium(userId) {
  try {
    const res = await axios.get(`${CONFIG.apiBase}/api/premium/status`, {
      headers: internalHeaders, params: { userId }, timeout: 8000
    });
    return res.data.premium === true;
  } catch {
    return isPremiumLocal(userId);
  }
}
async function checkUltra(userId) {
  try {
    const res = await axios.get(`${CONFIG.apiBase}/api/premium/status`, {
      headers: internalHeaders, params: { userId }, timeout: 8000
    });
    return res.data.ultra === true || res.data.plan === "ultra";
  } catch {
    return isUltraLocal(userId);
  }
}
async function getPlanInfo(userId) {
  try {
    const res = await axios.get(`${CONFIG.apiBase}/api/premium/status`, {
      headers: internalHeaders, params: { userId }, timeout: 8000
    });
    return {
      premium: !!res.data.premium,
      ultra: !!res.data.ultra || res.data.plan === "ultra",
      plan: res.data.plan || (res.data.premium ? "premium" : "free"),
    };
  } catch {
    const ultra = isUltraLocal(userId);
    const premium = isPremiumLocal(userId);
    return { premium, ultra, plan: ultra ? "ultra" : premium ? "premium" : "free" };
  }
}

function premiumRequiredReply(commandName, extraNote) {
  const embed = new EmbedBuilder()
    .setTitle("👑 Premium Feature")
    .setDescription(
      `The command \`/${commandName}\` is only available for **Kyperum Premium** users.\n\n` +
      `**Why upgrade?**\n` +
      `• 📜 **10 scripts** (Free: 2)\n` +
      `• 🎛️ \`/setuppanel\` — up to **10 panels** (Free: 3 · Ultra: unlimited)\n` +
      `• 🎮 \`/freemode\` — enable free mode on your scripts\n` +
      `• 🚫 \`/blacklistrole\` — blacklist roles\n` +
      `• 🔓 \`/unblacklist role\` — unblacklist roles\n` +
      `• ⏱️ \`/cooldownhwid\` — custom HWID reset cooldown\n` +
      `• 🔄 \`/resethwiduser\` — reset HWID for any user\n\n` +
      `**Price:**\n` +
      `🇮🇩 Premium ${PREMIUM_INFO.priceIDR} / Ultra ${PREMIUM_INFO.ultraPriceIDR}\n` +
      `🌍 Premium ${PREMIUM_INFO.priceUSD} / Ultra ${PREMIUM_INFO.ultraPriceUSD}\n\n` +
      `**How to buy:**\n` +
      `1. Join our Discord server\n` +
      `2. Open a **ticket** in the ticket channel\n` +
      `3. Pay and receive a **Premium key** from staff\n` +
      `4. Redeem it on the website: ${CONFIG.apiBase}/redeem`
    )
    .setColor(0x22C55E)
    .setFooter({ text: "Kyperum" });

  if (extraNote) embed.addFields({ name: "ℹ️ Note", value: extraNote });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel("💎 Buy Premium")
      .setStyle(ButtonStyle.Link)
      .setURL(PREMIUM_INFO.discord)
  );

  return { embeds: [embed], components: [row], ephemeral: true };
}

// ==================== DURATION HELPERS ====================
function parseDuration(str) {
  const m = String(str).trim().toLowerCase().match(/^(\d+)\s*(s|m|h|d|w)?$/);
  if (!m) return null;
  const n = parseInt(m[1]);
  const unit = (m[2] || "m").toLowerCase();
  const mult = { s: 1000, m: 60000, h: 3600000, d: 86400000, w: 604800000 }[unit];
  return n * mult;
}
function formatDuration(ms) {
  if (ms >= 604800000) return `${(ms / 604800000).toFixed(2)} week(s)`;
  if (ms >= 86400000) return `${(ms / 86400000).toFixed(2)} day(s)`;
  if (ms >= 3600000) return `${(ms / 3600000).toFixed(2)} hour(s)`;
  if (ms >= 60000) return `${(ms / 60000).toFixed(2)} minute(s)`;
  return `${(ms / 1000).toFixed(0)} second(s)`;
}

// ==================== BLACKLIST HELPERS ====================
function isBlacklisted(userId, scriptId = null) {
  return readBlacklist().some(b => {
    if (b.type === "role") return false;
    if (String(b.userId) !== String(userId)) return false;
    // Legacy global blacklist (no scriptId) blocks all scripts
    if (!b.scriptId) return true;
    // Per-script blacklist
    if (scriptId && String(b.scriptId) === String(scriptId)) return true;
    return false;
  });
}
function isRoleBlacklisted(roleId, scriptId = null) {
  return readBlacklist().some(b => {
    if (b.type !== "role") return false;
    if (String(b.roleId) !== String(roleId)) return false;
    if (!b.scriptId) return true;
    if (scriptId && String(b.scriptId) === String(scriptId)) return true;
    return false;
  });
}
async function checkUserBlacklisted(interaction, scriptId = null) {
  if (isBlacklisted(interaction.user.id, scriptId)) return "user";
  if (!interaction.guild) return null;
  // Skip expensive member fetch when no role blacklists exist for this script
  const hasRoleBl = readBlacklist().some((b) => {
    if (b.type !== "role") return false;
    if (!b.scriptId) return true;
    return scriptId && String(b.scriptId) === String(scriptId);
  });
  if (!hasRoleBl) return null;
  try {
    const member = interaction.member
      || await interaction.guild.members.fetch(interaction.user.id);
    const roles = member.roles?.cache || member.roles;
    for (const roleId of roles.keys()) {
      if (isRoleBlacklisted(roleId, scriptId)) return roleId;
    }
  } catch {}
  return null;
}

// ==================== MISC HELPERS ====================
function generateKey() {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  return Array.from({ length: 40 }, () => chars[Math.floor(Math.random() * chars.length)]).join("");
}

function hasPermission(member, guildId) {
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  const cfg = readConfig();
  const roleId = cfg[guildId]?.whitelistRole;
  if (!roleId) return false;
  return member.roles.cache.has(roleId);
}

/** Validate a role from slash options. Returns { ok, role, error }. */
function validateRoleOption(interaction, role, { allowEveryone = false } = {}) {
  if (!role || !role.id) {
    return { ok: false, role: null, error: "❌ Please select a valid role from **this server**." };
  }
  if (!allowEveryone && interaction.guild && String(role.id) === String(interaction.guildId)) {
    return { ok: false, role: null, error: "❌ You cannot use @everyone for this command." };
  }
  if (role.managed) {
    return { ok: false, role: null, error: "❌ That role is managed by a bot/integration and cannot be used." };
  }
  // Ensure role belongs to this guild when possible
  if (interaction.guild && role.guild && role.guild.id !== interaction.guild.id) {
    return { ok: false, role: null, error: "❌ That role is not from this server." };
  }
  return { ok: true, role, error: null };
}

function getGuildPanelScript(guildId) {
  // Legacy single-panel helper (first panel found)
  const cfg = readConfig()[guildId] || {};
  if (cfg.panels && typeof cfg.panels === "object") {
    const ids = Object.keys(cfg.panels);
    if (ids.length > 0) {
      const sid = ids[0];
      const p = cfg.panels[sid];
      return { scriptId: sid, ownerId: p.ownerId || null, channelId: p.channelId || null };
    }
  }
  const scriptId = cfg.panelScriptId;
  const ownerId = cfg.panelOwnerId;
  if (!scriptId) return null;
  return { scriptId, ownerId: ownerId || null, channelId: cfg.panelChannelId || null };
}

/** Find panel for a specific script across all guilds. Returns { guildId, channelId, ownerId, scriptId } or null */
function findPanelForScript(scriptId) {
  const cfg = readConfig();
  for (const guildId of Object.keys(cfg)) {
    const g = cfg[guildId];
    if (!g) continue;
    if (g.panels && g.panels[scriptId]) {
      const p = g.panels[scriptId];
      return { guildId, scriptId, channelId: p.channelId, ownerId: p.ownerId || null };
    }
    // Legacy single panel
    if (g.panelScriptId === scriptId && g.panelChannelId) {
      return { guildId, scriptId, channelId: g.panelChannelId, ownerId: g.panelOwnerId || null };
    }
  }
  return null;
}

/** Does this script have a panel set up anywhere? */
function scriptHasPanel(scriptId) {
  return !!findPanelForScript(scriptId);
}

/** Save / update a panel for a script in a guild */
function savePanel(guildId, scriptId, channelId, ownerId, messageId = null) {
  const cfg = readConfig();
  if (!cfg[guildId]) cfg[guildId] = {};
  if (!cfg[guildId].panels) cfg[guildId].panels = {};
  cfg[guildId].panels[scriptId] = {
    channelId: String(channelId),
    messageId: messageId ? String(messageId) : null,
    ownerId: String(ownerId),
    updatedAt: new Date().toISOString()
  };
  // Keep legacy fields in sync with the latest panel (backwards compatible)
  cfg[guildId].panelScriptId = String(scriptId);
  cfg[guildId].panelChannelId = String(channelId);
  cfg[guildId].panelOwnerId = String(ownerId);
  cfg[guildId].panelMessageId = messageId ? String(messageId) : null;
  writeConfig(cfg);
}

function describeAxiosError(err) {
  if (err.response) return `HTTP ${err.response.status} — ${JSON.stringify(err.response.data)}`;
  if (err.request) return `No response from server: ${err.code || err.message}`;
  return err.message;
}

async function fetchScriptById(scriptId) {
  try {
    const res = await axios.get(`${CONFIG.apiBase}/api/scripts/internal/${scriptId}`, {
      headers: internalHeaders, timeout: 8000
    });
    return res.data || null;
  } catch (err) {
    console.error(`❌ fetchScriptById(${scriptId}) failed: ${describeAxiosError(err)}`);
    return null;
  }
}

// ==================== CACHE ====================
const scriptCache = new Map();
const CACHE_TTL = 30000;

async function getScriptsByOwner(ownerId, { bypassCache = false } = {}) {
  const cacheKey = `scripts_${ownerId}`;
  const cached = scriptCache.get(cacheKey);
  if (!bypassCache && cached && (Date.now() - cached.timestamp) < CACHE_TTL) return cached.data;
  try {
    const res = await axios.get(`${CONFIG.apiBase}/api/scripts/internal`, {
      headers: internalHeaders, params: { ownerId }, timeout: 8000
    });
    const data = res.data || [];
    scriptCache.set(cacheKey, { data, timestamp: Date.now() });
    return data;
  } catch (err) {
    console.error(`❌ getScriptsByOwner(${ownerId}) failed: ${describeAxiosError(err)}`);
    if (cached) {
      console.warn(`⚠️  Using stale cache for ownerId ${ownerId}`);
      return cached.data;
    }
    return [];
  }
}

function clearCache(ownerId) {
  if (ownerId) scriptCache.delete(`scripts_${ownerId}`);
  else scriptCache.clear();
}

async function createScriptLogsChannel(interaction, script) {
  if (!interaction.guild || !script || String(script.ownerId) !== String(interaction.user.id)) {
    return interaction.editReply({ content: "❌ You can only create logs for your own scripts in a server." }).catch(() => {});
  }
  const botMember = interaction.guild.members.me || await interaction.guild.members.fetchMe();
  if (!botMember.permissions.has(PermissionFlagsBits.ManageChannels) || !botMember.permissions.has(PermissionFlagsBits.ManageWebhooks)) {
    return interaction.editReply({ content: "❌ Kyperum needs **Manage Channels** and **Manage Webhooks** permissions to set up private logs." }).catch(() => {});
  }

  const topic = `kyperum-logs:${interaction.guildId}:${interaction.user.id}:${script.id}`;
  let channel = interaction.guild.channels.cache.find(c =>
    c.type === ChannelType.GuildText && c.name === "kyperum-registro" && c.topic === topic
  );
  if (!channel) {
    channel = await interaction.guild.channels.create({
      name: "kyperum-registro",
      type: ChannelType.GuildText,
      topic,
      permissionOverwrites: [
        { id: interaction.guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
        { id: interaction.user.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory] },
        { id: botMember.id, allow: [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.ManageWebhooks] }
      ],
      reason: `Private execution logs for ${script.name} requested by ${interaction.user.tag}`
    });
  }

  const hooks = await channel.fetchWebhooks();
  let hook = hooks.find(h => h.name === "Kyperum Logs");
  if (!hook) hook = await channel.createWebhook({ name: "Kyperum Logs", reason: `Execution logs for ${script.name}` });
  await axios.post(`${CONFIG.apiBase}/api/webhook/set`,
    { scriptId: String(script.id), url: hook.url },
    { headers: internalHeaders, timeout: 8000 }
  );

  const cfg = readConfig();
  if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
  if (!cfg[interaction.guildId].logChannels) cfg[interaction.guildId].logChannels = {};
  cfg[interaction.guildId].logChannels[String(script.id)] = String(channel.id);
  writeConfig(cfg);
  return interaction.editReply({
    content: `✅ Private logs are ready in <#${channel.id}> for **${script.name}**. Every script execution will be posted there.`
  }).catch(() => {});
}

// ==================== PANEL LIMIT HELPER ====================
async function checkPanelLimit(ownerId, guildId = null, scriptId = null) {
  try {
    const params = { ownerId };
    if (guildId) params.guildId = guildId;
    if (scriptId) params.scriptId = scriptId;
    const res = await axios.get(`${CONFIG.apiBase}/api/panels/count`, {
      headers: internalHeaders, params, timeout: 8000
    });
    return res.data;
  } catch (err) {
    console.error(`❌ checkPanelLimit failed: ${describeAxiosError(err)}`);
    const cfg = readConfig();
    let count = 0;
    const seen = new Set();
    for (const gid of Object.keys(cfg)) {
      const g = cfg[gid];
      if (!g) continue;
      if (g.panels && typeof g.panels === "object") {
        for (const sid of Object.keys(g.panels)) {
          const p = g.panels[sid];
          if (p && String(p.ownerId) === String(ownerId) && !seen.has(sid)) {
            seen.add(sid);
            count++;
          }
        }
      } else if (g.panelScriptId && String(g.panelOwnerId) === String(ownerId) && !seen.has(g.panelScriptId)) {
        seen.add(g.panelScriptId);
        count++;
      }
    }
    const premium = isPremiumLocal(ownerId);
    const max = premium ? 10 : 2;
    return { count, max, premium, remaining: Math.max(0, max - count), canCreate: count < max, replacing: false };
  }
}

// ==================== TEMP DATA ====================
const panelTempData = new Map();
const buyerRoleTempData = new Map();
const freeModeTempData = new Map();
const cooldownTempData = new Map();
const resetHwidUserTempData = new Map();

// ==================== CLIENTS (multi-bot) ====================
const clients = []; // semua Client yang aktif

// ==================== GUILDS LIST ====================
async function updateGuildsList(client, botConfig = null) {
  if (!client) return;
  try {
    const guilds = client.guilds.cache.map(g => ({
      id: g.id, name: g.name, icon: g.icon, memberCount: g.memberCount
    }));
    const botId = botConfig?.id || "1";
    await axios.post(`${CONFIG.apiBase}/api/admin/guilds/update`,
      {
        guilds,
        botId,
        botName: client.user?.tag || botConfig?.name || null,
        clientId: botConfig?.clientId || null,
      },
      { headers: internalHeaders, timeout: 8000 }
    );
    console.log(`✅ [${client.user?.tag || "bot"}] Bot ${botId}: ${guilds.length} servers`);
  } catch (err) {
    console.error(`❌ Failed to update guilds list: ${describeAxiosError(err)}`);
  }
}

// ==================== EXTRAS (/keypremium + /whitelist dropdown) ====================
const createExtras = function createExtras(ctx) {
  const {
    CONFIG, OWNER_ID, internalHeaders,
    readKeys, writeKeys, readConfig,
    hasPermission, getScriptsByOwner, fetchScriptById, getGuildPanelScript,
    generateKey, parseDuration, formatDuration, describeAxiosError
  } = ctx;

  const commands = [
    new SlashCommandBuilder()
      .setName("keypremium")
      .setDescription("[ADMIN ONLY] Create Premium or Ultra Premium key(s)")
      .setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
      .addStringOption(o =>
        o.setName("plan")
          .setDescription("Which plan key to create")
          .setRequired(true)
          .addChoices(
            { name: "Premium (Rp 20k / $2)", value: "premium" },
            { name: "Ultra Premium (Rp 50k / $5) — unlimited", value: "ultra" },
          ))
      .addStringOption(o =>
        o.setName("duration")
          .setDescription("Duration, e.g. 7d, 30d, 12h, 1y, lifetime")
          .setRequired(true))
      .addIntegerOption(o =>
        o.setName("amount")
          .setDescription("Number of keys (1-20, default 1)")
          .setMinValue(1).setMaxValue(20)
          .setRequired(false))
      .toJSON()
  ];

  function parsePremiumDuration(input) {
    const s = String(input).trim().toLowerCase();
    if (["lifetime", "forever", "perm", "permanent", "0"].includes(s)) {
      return { ms: null, label: "Lifetime" };
    }
    if (/^\d+$/.test(s)) {
      const days = parseInt(s, 10);
      return { ms: days * 86400000, label: formatDuration(days * 86400000) };
    }
    const y = s.match(/^(\d+)\s*y$/);
    if (y) {
      const years = parseInt(y[1], 10);
      return { ms: years * 365 * 86400000, label: `${years} year(s)` };
    }
    const ms = parseDuration(s);
    if (!ms || ms < 60000) return null;
    return { ms, label: formatDuration(ms) };
  }

  function scriptOptions(scripts) {
    return [...scripts]
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 25)
      .map(s =>
        new StringSelectMenuOptionBuilder()
          .setLabel(s.name.length > 50 ? s.name.slice(0, 47) + "..." : s.name)
          .setValue(s.id)
      );
  }

  // ⭐ UPDATED: Whitelist publik dengan ping user/role + link panel
  async function doWhitelist(interaction, { targetType, targetId, days, scriptId }) {
    const scriptInfo = await fetchScriptById(scriptId);
    if (!scriptInfo) return "❌ That script no longer exists.";

    const owns = String(scriptInfo.ownerId) === String(interaction.user.id);
    if (!owns && !hasPermission(interaction.member, interaction.guildId)) {
      return "❌ You can only whitelist for your own scripts.";
    }

    // Script MUST have a panel set up
    const panelInfo = findPanelForScript(scriptId);
    if (!panelInfo || !panelInfo.channelId) {
      return `❌ **${scriptInfo.name}** has no panel yet.\nRun \`/setuppanel\` for this script first before whitelisting.`;
    }

    const keys = readKeys();
    const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
    const cfgPanelGuild = readConfig()[panelInfo.guildId] || {};
    const cfgHere = readConfig()[interaction.guildId] || {};
    const buyerRoleId =
      cfgPanelGuild.buyerRoles?.[scriptId] ||
      cfgHere.buyerRoles?.[scriptId] ||
      cfgPanelGuild.buyerRole ||
      cfgHere.buyerRole ||
      null;

    const hasActive = (uid) => keys.find(k =>
      String(k.userId) === String(uid) &&
      k.scriptId === scriptId &&
      !(k.expiry && new Date(k.expiry) < new Date())
    );

    // Only the channel LINK in the message changes (points to THIS script's panel)
    // The message itself is posted in the channel where the command was run.
    const panelMention = `<#${panelInfo.channelId}>`;
    const formatWhitelistMessage = (mention) =>
      `${mention}\nYou have been whitelisted for **${scriptInfo.name}**!\nYou can access the script via this message --> ${panelMention}`;

    if (targetType === "user") {
      if (hasActive(targetId)) return `❌ <@${targetId}> already has access to **${scriptInfo.name}**.`;

      let username = null;
      try { username = (await interaction.client.users.fetch(targetId)).username; } catch {}

      keys.push({
        key: generateKey(), hwid: null,
        userId: String(targetId), username, scriptId,
        redeemedAt: new Date().toISOString(), expiry,
        createdAt: new Date().toISOString(), createdBy: interaction.user.id
      });
      writeKeys(keys);

      if (buyerRoleId) {
        try {
          const guild = await interaction.client.guilds.fetch(panelInfo.guildId).catch(() => interaction.guild);
          const member = await guild.members.fetch(targetId);
          await member.roles.add(buyerRoleId);
        } catch {}
      }

      return formatWhitelistMessage(`<@${targetId}>`);
    }

    // role
    let role = null;
    try {
      role = await interaction.guild.roles.fetch(targetId);
    } catch (e) {
      return "❌ Role not found or invalid in this server.";
    }
    if (!role) return "❌ Role not found or invalid in this server.";

    await interaction.guild.members.fetch().catch(() => {});
    const members = role.members.filter(m => !m.user.bot);
    let added = 0, skipped = 0;

    for (const [, member] of members) {
      if (hasActive(member.id)) { skipped++; continue; }
      keys.push({
        key: generateKey(), hwid: null,
        userId: String(member.id), username: member.user.username, scriptId,
        redeemedAt: new Date().toISOString(), expiry,
        createdAt: new Date().toISOString(), createdBy: interaction.user.id
      });
      added++;
      if (buyerRoleId) {
        try { await member.roles.add(buyerRoleId); } catch {}
      }
    }
    writeKeys(keys);

    const note = skipped > 0 ? ` (${added} added, ${skipped} already had access)` : (added ? ` (${added} added)` : "");
    return formatWhitelistMessage(`<@&${targetId}>`) + note;
  }

  // ==================== HANDLER ====================
  async function handle(interaction) {
    try {
      // ---------- /keypremium ----------
      if (interaction.isChatInputCommand() && interaction.commandName === "keypremium") {
        // Only the admin user id from server.js (OWNER_ID)
        if (String(interaction.user.id) !== String(OWNER_ID)) {
          await interaction.reply({ content: "❌ This command is restricted to the Kyperum admin only.", ephemeral: true }).catch(() => {});
          return true;
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});

        const plan = String(interaction.options.getString("plan") || "premium").toLowerCase() === "ultra" ? "ultra" : "premium";
        const parsed = parsePremiumDuration(interaction.options.getString("duration"));
        if (!parsed) {
          await interaction.editReply({
            content: "❌ Invalid duration. Examples: `7d`, `30d`, `12h`, `1w`, `1y`, `lifetime`.\nA plain number is read as days."
          }).catch(() => {});
          return true;
        }
        const amount = interaction.options.getInteger("amount") || 1;

        let data;
        try {
          const res = await axios.post(`${CONFIG.apiBase}/api/premiumkey/create`,
            { durationMs: parsed.ms, amount, createdBy: interaction.user.id, plan },
            { headers: internalHeaders, timeout: 8000 });
          data = res.data;
        } catch (err) {
          console.error(`❌ keypremium failed: ${describeAxiosError(err)}`);
          await interaction.editReply({ content: "❌ Failed to create key(s). Check that the web server is online and API_SECRET matches." }).catch(() => {});
          return true;
        }

        const planTitle = plan === "ultra" ? "⚡ Ultra Premium" : "👑 Premium";
        const embed = new EmbedBuilder()
          .setTitle(`${planTitle} Key(s) Created`)
          .setColor(0x22C55E)
          .setDescription(data.keys.map(k => "`" + k + "`").join("\n"))
          .addFields(
            { name: "📦 Plan", value: plan === "ultra" ? "Ultra Premium (unlimited)" : "Premium", inline: true },
            { name: "⏱️ Duration", value: parsed.label, inline: true },
            { name: "🔑 Amount", value: String(data.keys.length), inline: true },
            { name: "🌐 Redeem at", value: `${CONFIG.apiBase}/redeem`, inline: false }
          )
          .setFooter({ text: "Each key can be redeemed once • Kyperum" })
          .setTimestamp();

        await interaction.editReply({ embeds: [embed] }).catch(() => {});
        return true;
      }

      // ---------- /whitelist ----------
      if (interaction.isChatInputCommand() && interaction.commandName === "whitelist") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          await interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
          return true;
        }
        // Private (ephemeral) for selection UI
        await interaction.deferReply({ ephemeral: true }).catch(() => {});

        const targetUser = interaction.options.getUser("user");
        const targetRole = interaction.options.getRole("role");
        const days = interaction.options.getInteger("days");

        if (!targetUser && !targetRole) {
          await interaction.editReply({ content: "❌ Select a **user** or a **role**!" }).catch(() => {});
          return true;
        }
        if (days === null || days < 0) {
          await interaction.editReply({ content: "❌ Days must be 0 (lifetime) or more." }).catch(() => {});
          return true;
        }

        if (targetRole) {
          const checked = validateRoleOption(interaction, targetRole);
          if (!checked.ok) {
            await interaction.editReply({ content: checked.error }).catch(() => {});
            return true;
          }
        }

        const targetType = targetUser ? "user" : "role";
        const targetId = targetUser ? targetUser.id : targetRole.id;

        // Only scripts owned by user that already have a panel
        let candidates = await getScriptsByOwner(interaction.user.id);
        candidates = candidates.filter(s => scriptHasPanel(s.id));

        if (candidates.length === 0) {
          // Maybe staff using panel on this server only
          const panel = getGuildPanelScript(interaction.guildId);
          if (panel && panel.scriptId && scriptHasPanel(panel.scriptId)) {
            const info = await fetchScriptById(panel.scriptId);
            if (info) candidates = [info];
          }
        }

        if (candidates.length === 0) {
          await interaction.editReply({
            content: "❌ No scripts with a panel found.\nUpload a script on the website, then run `/setuppanel` for it before using `/whitelist`."
          }).catch(() => {});
          return true;
        }

        if (candidates.length === 1) {
          const msg = await doWhitelist(interaction, { targetType, targetId, days, scriptId: candidates[0].id });
          // Post public whitelist message in the command channel; keep ephemeral reply as ack
          const isError = typeof msg === "string" && msg.startsWith("❌");
          if (!isError) {
            try { await interaction.channel.send({ content: msg }); } catch {}
            await interaction.editReply({ content: "✅ Whitelist done. Message posted in this channel." }).catch(() => {});
          } else {
            await interaction.editReply({ content: msg }).catch(() => {});
          }
          return true;
        }

        // Multiple scripts with panels → private dropdown
        const select = new StringSelectMenuBuilder()
          .setCustomId(`whitelist_pick:${targetType}:${targetId}:${days}`)
          .setPlaceholder("Select a script...")
          .addOptions(scriptOptions(candidates));

        await interaction.editReply({
          content: `Select the script to whitelist ${targetType === "user" ? `<@${targetId}>` : `<@&${targetId}>`} for (${days === 0 ? "lifetime" : days + " day(s)"}):\n_Only scripts with a panel are listed._`,
          components: [new ActionRowBuilder().addComponents(select)]
        }).catch(() => {});
        return true;
      }

      // ---------- dropdown pilih script untuk /whitelist ----------
      if (interaction.isStringSelectMenu() && interaction.customId.startsWith("whitelist_pick:")) {
        await interaction.deferUpdate().catch(() => {});

        if (!interaction.guild || !hasPermission(interaction.member, interaction.guildId)) {
          await interaction.editReply({ content: "❌ No permission.", components: [] }).catch(() => {});
          return true;
        }

        const [, targetType, targetId, daysStr] = interaction.customId.split(":");
        const days = parseInt(daysStr, 10);
        const scriptId = interaction.values[0];

        if (!scriptHasPanel(scriptId)) {
          await interaction.editReply({
            content: "❌ That script has no panel. Run `/setuppanel` for it first.",
            components: []
          }).catch(() => {});
          return true;
        }

        const msg = await doWhitelist(interaction, { targetType, targetId, days, scriptId });
        const isError = typeof msg === "string" && msg.startsWith("❌");
        if (!isError) {
          try { await interaction.channel.send({ content: msg }); } catch {}
          await interaction.editReply({ content: "✅ Whitelist done. Message posted in this channel.", components: [] }).catch(() => {});
        } else {
          await interaction.editReply({ content: msg, components: [] }).catch(() => {});
        }
        return true;
      }
    } catch (err) {
      console.error("❌ Kyperum-extras error:", err);
      try {
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ content: "❌ Something went wrong. Please try again.", components: [] });
        } else {
          await interaction.reply({ content: "❌ Something went wrong. Please try again.", ephemeral: true });
        }
      } catch {}
      return true;
    }
    return false;
  }

  return { commands, handle };
};

const extras = createExtras({
  CONFIG, OWNER_ID, internalHeaders,
  readKeys, writeKeys, readConfig,
  hasPermission, getScriptsByOwner, fetchScriptById, getGuildPanelScript,
  generateKey, parseDuration, formatDuration, describeAxiosError
});

const commands = [
  new SlashCommandBuilder()
    .setName("setuppanel")
    .setDescription("Setup panel embed with script selection (Free: 3 · Premium: 10 · Ultra: unlimited)")
    .addStringOption(o => o.setName("title").setDescription("Title").setRequired(true))
    .addStringOption(o => o.setName("description").setDescription("Description").setRequired(true)),

  new SlashCommandBuilder()
    .setName("whitelistrole")
    .setDescription("Set admin role")
    .addRoleOption(o => o.setName("role").setDescription("Role").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("setbuyerrole")
    .setDescription("Set buyer role for specific script")
    .addRoleOption(o => o.setName("role").setDescription("Role").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("genkey")
    .setDescription("Generate key")
    .addIntegerOption(o => o.setName("days").setDescription("Duration in days (0=lifetime)").setRequired(true))
    .addIntegerOption(o => o.setName("amount").setDescription("Number of keys").setRequired(false)),

  new SlashCommandBuilder()
    .setName("whitelist")
    .setDescription("Whitelist a user/role for one of your scripts")
    .addIntegerOption(o => o.setName("days").setDescription("Duration in days (0=lifetime)").setRequired(true))
    .addUserOption(o => o.setName("user").setDescription("User").setRequired(false))
    .addRoleOption(o => o.setName("role").setDescription("Role").setRequired(false)),

  new SlashCommandBuilder()
    .setName("blacklist")
    .setDescription("Blacklist user")
    .addUserOption(o => o.setName("user").setDescription("User").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason").setRequired(false)),

  new SlashCommandBuilder()
    .setName("blacklistrole")
    .setDescription("[PREMIUM] Blacklist a role from using scripts")
    .addRoleOption(o => o.setName("role").setDescription("Role to blacklist").setRequired(true))
    .addStringOption(o => o.setName("reason").setDescription("Reason").setRequired(false)),

  new SlashCommandBuilder()
    .setName("unblacklist")
    .setDescription("Unblacklist user or role (role is PREMIUM only)")
    .addUserOption(o => o.setName("user").setDescription("User").setRequired(false))
    .addRoleOption(o => o.setName("role").setDescription("Role (PREMIUM only)").setRequired(false)),

  new SlashCommandBuilder()
    .setName("revoke")
    .setDescription("Revoke key/user")
    .addStringOption(o => o.setName("key").setDescription("Key").setRequired(false))
    .addUserOption(o => o.setName("user").setDescription("User").setRequired(false)),

  new SlashCommandBuilder()
    .setName("listkeys")
    .setDescription("View all keys"),

  new SlashCommandBuilder()
    .setName("userinfo")
    .setDescription("View user info")
    .addUserOption(o => o.setName("user").setDescription("User").setRequired(true)),

  new SlashCommandBuilder()
    .setName("deletescript")
    .setDescription("Delete your script from Kyperum"),

  new SlashCommandBuilder()
    .setName("freemode")
    .setDescription("[PREMIUM] Enable or disable free mode for a script"),

  new SlashCommandBuilder()
    .setName("resethwid")
    .setDescription("Reset HWID for user")
    .addUserOption(o => o.setName("user").setDescription("User").setRequired(true)),

  new SlashCommandBuilder()
    .setName("resethwiduser")
    .setDescription("[PREMIUM] Reset HWID for a specific user on a specific script")
    .addUserOption(o => o.setName("user").setDescription("Target user").setRequired(true)),

  new SlashCommandBuilder()
    .setName("cooldownhwid")
    .setDescription("[PREMIUM] Set custom HWID reset cooldown for a script")
    .addStringOption(o =>
      o.setName("cooldown")
        .setDescription("Cooldown duration (e.g. 30m, 1h, 6h, 1d, 3d)")
        .setRequired(true)
    ),

  new SlashCommandBuilder()
    .setName("premiuminfo")
    .setDescription("View premium info, price, and how to buy"),

  new SlashCommandBuilder()
    .setName("premiumwhitelist")
    .setDescription("[OWNER ONLY] Grant or revoke Premium access for a user")
    .addSubcommand(sub =>
      sub.setName("add")
        .setDescription("Grant Premium access to a user")
        .addUserOption(o => o.setName("user").setDescription("User to grant Premium").setRequired(true))
        .addStringOption(o => o.setName("duration")
          .setDescription("Duration (e.g. 7d, 30d, 1y, lifetime)")
          .setRequired(true))
    )
    .addSubcommand(sub =>
      sub.setName("remove")
        .setDescription("Revoke Premium access from a user")
        .addUserOption(o => o.setName("user").setDescription("User to revoke Premium").setRequired(true))
    )
    .addSubcommand(sub =>
      sub.setName("list")
        .setDescription("List all Premium users")
    )
    .addSubcommand(sub =>
      sub.setName("check")
        .setDescription("Check Premium status of a user")
        .addUserOption(o => o.setName("user").setDescription("User to check").setRequired(true))
    ),

  new SlashCommandBuilder()
    .setName("clearcache")
    .setDescription("Clear script cache (admin only)")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("checkconnection")
    .setDescription("Check connection between bot and web dashboard (admin only)")
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("cookiegame")
    .setDescription("Start a cookie countdown game for one of your scripts")
    .addStringOption(o => o.setName("script").setDescription("Your script").setRequired(true).setAutocomplete(true))
    .addStringOption(o => o.setName("duration").setDescription("Winner's access: 1m, 1h, 1d, 1mo, 1y (optional)").setRequired(false)),

  new SlashCommandBuilder()
    .setName("logs")
    .setDescription("Create a private Discord channel for script execution logs"),
].map(c => c.toJSON());

commands.push(...extras.commands);

const cookieClaimed = new Set();
let secretAdminPolling = false;
async function pollSecretAdmins(client) {
  if (secretAdminPolling) return;
  secretAdminPolling = true;
  try {
    const {data} = await axios.get(`${CONFIG.apiBase}/api/internal/store/secret_admins`, {headers:internalHeaders,timeout:8000});
    const cfg = readConfig();
    const sendAll = async (payload) => {
      let ok = true;
      let recipients = 0;
      for (const guild of client.guilds.cache.values()) {
        const channelId = cfg[guild.id]?.kyperumRegistroChannelId;
        if (!channelId) continue;
        recipients++;
        try { const ch = await guild.channels.fetch(channelId); if (!ch || !ch.isTextBased()) throw new Error("channel unavailable"); await ch.send(payload); }
        catch (e) { ok = false; console.warn(`Notice send failed for guild ${guild.id}:`,e.message); }
      }
      return recipients > 0 && ok;
    };
    for (const b of (data.broadcasts || [])) if (!b.deliveredAt) {
      const payload = b.format === "embed" ? {embeds:[new EmbedBuilder().setColor(0x22C55E).setDescription(String(b.message).slice(0,4000))]} : {content:String(b.message).slice(0,2000)};
      if (await sendAll(payload)) await axios.post(`${CONFIG.apiBase}/api/internal/secret-admins/ack`,{kind:"broadcast",id:b.id},{headers:internalHeaders,timeout:8000});
    }
    const d=data.discount, now=Date.now();
    if (d && !d.announcedAt && new Date(d.startsAt).getTime()<=now && now<new Date(d.endsAt).getTime()) {
      const pct=Number(d.percent); const money=n=>`Rp ${Math.round(n*(1-pct/100)).toLocaleString("id-ID")}`;
      const embed=new EmbedBuilder().setColor(0x22C55E).setTitle("🎉 Kyperum Discount Alert").setDescription(`**${pct}% off** while this offer is active!`).addFields({name:"Premium",value:`Rp 20.000 → **${money(20000)}** · $2 → **$${(2*(1-pct/100)).toFixed(2)}**`,inline:false},{name:"Ultra",value:`Rp 50.000 → **${money(50000)}** · $5 → **$${(5*(1-pct/100)).toFixed(2)}**`,inline:false}).setTimestamp();
      if (await sendAll({embeds:[embed]})) await axios.post(`${CONFIG.apiBase}/api/internal/secret-admins/ack`,{kind:"discount",id:d.id},{headers:internalHeaders,timeout:8000});
    }
  } catch(e) { console.warn("Secret-admin poll failed:",e.response?.data||e.message); }
  finally { secretAdminPolling=false; }
}

const appliedBotAppearance = new Map();
let appearancePolling = false;
async function pollBotAppearances(client, botConfig) {
  if (appearancePolling) return;
  appearancePolling = true;
  try {
    const [config, premium] = await Promise.all([pullStore("botconfig"), pullStore("premium")]);
    if (!config || typeof config !== "object" || !premium || typeof premium !== "object") return;
    storeCache.botconfig = config;
    storeCache.premium = premium;
    for (const guild of client.guilds.cache.values()) {
      const key = `${botConfig.id}:${guild.id}`;
      const saved = config[guild.id]?.botAppearance;
      const ownerPlan = saved?.ownerId ? premium[String(saved.ownerId)] : null;
      const planActive = !!ownerPlan && (!ownerPlan.expiry || new Date(ownerPlan.expiry).getTime() > Date.now());
      const desired = saved && planActive ? saved : null;
      if (!desired && !appliedBotAppearance.has(key)) continue;

      const patch = {
        nick: desired?.nick || null,
        avatar: desired?.avatar || null,
        bio: desired?.bio || null
      };
      const signature = JSON.stringify(patch);
      if (appliedBotAppearance.get(key) === signature) continue;

      try {
        await axios.patch(`https://discord.com/api/v10/guilds/${guild.id}/members/@me`, patch, {
          headers: { Authorization: `Bot ${botConfig.token}`, "Content-Type": "application/json" },
          timeout: 12000
        });
        appliedBotAppearance.set(key, signature);
        console.log(`✅ Applied Kyperum server profile in ${guild.name} (${guild.id})`);
      } catch (err) {
        console.warn(`⚠️ Could not update Kyperum profile in ${guild.id}:`, err.response?.data || err.message);
      }
    }
  } catch (err) {
    console.warn("⚠️ Bot appearance poll failed:", err.response?.data || err.message);
  } finally {
    appearancePolling = false;
  }
}

// ==================== ATTACH HANDLERS TO A CLIENT ====================
function attachClientHandlers(client, botConfig) {
  client.once("ready", async () => {
    const rest = new REST({ version: "10" }).setToken(botConfig.token);
    try {
      await rest.put(Routes.applicationCommands(botConfig.clientId), { body: commands });
      console.log(`👑 [${botConfig.name}] Bot ready: ${client.user.tag}`);
      console.log(`🔗 API_BASE: ${CONFIG.apiBase}`);
      console.log(`💎 Premium: ${PREMIUM_INFO.priceIDR} / ${PREMIUM_INFO.priceUSD}`);
      console.log(`📢 Discord: ${PREMIUM_INFO.discord}`);
      console.log(`🔐 Owner ID: ${OWNER_ID}`);
      console.log(`🆔 Client ID: ${botConfig.clientId}`);
      await updateGuildsList(client, botConfig);
      await cleanupDuplicatePanels(client);
      await pollBotAppearances(client, botConfig);
      setInterval(() => updateGuildsList(client, botConfig), 60 * 1000);
      setInterval(() => pollSecretAdmins(client).catch(e => console.warn("Secret-admin poll failed:", e.message)), 30000);
      setInterval(() => pollBotAppearances(client, botConfig), 60 * 1000);
    } catch (err) {
      console.error(`❌ [${botConfig.name}] Failed to register commands:`, err);
    }
  });

  client.on("guildCreate", async (guild) => {
    console.log(`✅ [${botConfig.name}] Joined guild: ${guild.name} (${guild.id})`);
    await updateGuildsList(client, botConfig);
  });

  client.on("guildDelete", async (guild) => {
    console.log(`❌ [${botConfig.name}] Left guild: ${guild.name} (${guild.id})`);
    appliedBotAppearance.delete(`${botConfig.id}:${guild.id}`);
    await updateGuildsList(client, botConfig);
  });

  // Attach shared interaction handler
  client.on("interactionCreate", handleInteraction);
}

// ==================== PANEL EMBED ====================
const panelOperations = new Map();
function isFunctionPanelMessage(message, scriptId, botUserId) {
  if (!message || message.author?.id !== botUserId || !message.components?.length) return false;
  const customIds = message.components.flatMap(row => row.components.map(component => component.customId).filter(Boolean));
  return customIds.includes(`get_role:${scriptId}`) &&
    customIds.includes(`reset_hwid:${scriptId}`) &&
    customIds.includes(`get_stats:${scriptId}`);
}

async function cleanupDuplicatePanels(client) {
  const config = readConfig();
  let changed = false;
  for (const [guildId, guildConfig] of Object.entries(config || {})) {
    if (!guildConfig || !client.guilds.cache.has(String(guildId))) continue;
    const panelEntries = Object.entries(guildConfig.panels && typeof guildConfig.panels === "object" ? guildConfig.panels : {});
    if (guildConfig.panelScriptId && !panelEntries.some(([sid]) => String(sid) === String(guildConfig.panelScriptId))) {
      panelEntries.push([String(guildConfig.panelScriptId), {
        channelId: guildConfig.panelChannelId,
        messageId: guildConfig.panelMessageId,
        ownerId: guildConfig.panelOwnerId
      }]);
    }
    for (const [scriptId, panel] of panelEntries) {
      if (!panel?.channelId) continue;
      const channel = await client.channels.fetch(String(panel.channelId)).catch(() => null);
      if (!channel?.messages) continue;
      try {
        const messages = await channel.messages.fetch({ limit: 100 });
        const matches = [...messages.values()].filter(message => isFunctionPanelMessage(message, scriptId, client.user?.id));
        if (!matches.length) continue;
        const keep = matches.find(message => String(message.id) === String(panel.messageId)) ||
          matches.sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0];
        for (const duplicate of matches) {
          if (String(duplicate.id) !== String(keep.id)) {
            await duplicate.delete().catch(err => console.warn(`⚠️ Could not remove duplicate panel ${duplicate.id}:`, err.message));
          }
        }
        if (String(panel.messageId || "") !== String(keep.id)) {
          panel.messageId = String(keep.id);
          changed = true;
        }
      } catch (err) {
        console.warn(`⚠️ Could not clean panels in channel ${panel.channelId}:`, err.message);
      }
    }
  }
  if (changed) await writeConfig(config);
}

async function sendPanelEmbed(channel, title, description, scriptId, scriptName, ownerId, guildId) {
  const operationKey = `${guildId}:${scriptId}`;
  const previous = panelOperations.get(operationKey) || Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    const embed = new EmbedBuilder()
      .setTitle(title)
      .setDescription(description)
      .setColor(0x22C55E)
      .setFooter({ text: `Kyperum • ${scriptName}` })
      .setTimestamp();

    const row1 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId("redeem_key").setLabel("Redeem Key").setEmoji("🔑").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(`get_script:${ownerId}:${scriptId}`).setLabel("📜 Get Script").setStyle(ButtonStyle.Success)
    );
    const row2 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`get_role:${scriptId}`).setLabel("Get Role").setEmoji("👤").setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`reset_hwid:${scriptId}`).setLabel("Reset HWID").setEmoji("⚙️").setStyle(ButtonStyle.Secondary)
    );
    const row3 = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`get_stats:${scriptId}`).setLabel("📊 Stats").setStyle(ButtonStyle.Secondary)
    );
    const payload = { embeds: [embed], components: [row1, row2, row3] };

    const config = readConfig();
    const guildConfig = config[String(guildId)] || {};
    const savedPanel = guildConfig.panels?.[String(scriptId)] ||
      (String(guildConfig.panelScriptId) === String(scriptId)
        ? { channelId: guildConfig.panelChannelId, messageId: guildConfig.panelMessageId }
        : null);
    const channels = new Map([[String(channel.id), channel]]);
    if (savedPanel?.channelId && String(savedPanel.channelId) !== String(channel.id)) {
      const oldChannel = await channel.client.channels.fetch(String(savedPanel.channelId)).catch(() => null);
      if (oldChannel?.messages) channels.set(String(oldChannel.id), oldChannel);
    }

    const existingPanels = new Map();
    const botUserId = channel.client.user?.id;
    for (const candidateChannel of channels.values()) {
      try {
        const messages = await candidateChannel.messages.fetch({ limit: 100 });
        for (const message of messages.values()) {
          if (isFunctionPanelMessage(message, scriptId, botUserId)) existingPanels.set(String(message.id), message);
        }
      } catch (err) {
        console.warn(`⚠️ Could not inspect old panel messages in ${candidateChannel.id}:`, err.message);
      }
    }
    if (savedPanel?.messageId) {
      const savedChannel = channels.get(String(savedPanel.channelId || channel.id));
      if (savedChannel && !existingPanels.has(String(savedPanel.messageId))) {
        const savedMessage = await savedChannel.messages.fetch(String(savedPanel.messageId)).catch(() => null);
        if (isFunctionPanelMessage(savedMessage, scriptId, botUserId)) existingPanels.set(String(savedMessage.id), savedMessage);
      }
    }

    const inTargetChannel = [...existingPanels.values()].filter(message => String(message.channelId) === String(channel.id));
    const existingTarget = inTargetChannel.find(message => String(message.id) === String(savedPanel?.messageId)) ||
      inTargetChannel.sort((a, b) => b.createdTimestamp - a.createdTimestamp)[0];
    let panelMessage;
    if (existingTarget) {
      try {
        panelMessage = await existingTarget.edit(payload);
      } catch (err) {
        console.warn(`⚠️ Could not edit existing panel ${existingTarget.id}; creating a replacement:`, err.message);
        panelMessage = await channel.send(payload);
      }
    } else {
      panelMessage = await channel.send(payload);
    }

    await Promise.all([...existingPanels.values()]
      .filter(message => String(message.id) !== String(panelMessage.id))
      .map(message => message.delete().catch(err => {
        console.warn(`⚠️ Could not remove duplicate panel ${message.id}:`, err.message);
      })));
    savePanel(guildId, scriptId, channel.id, ownerId, panelMessage.id);
    return panelMessage;
  });
  panelOperations.set(operationKey, current);
  try {
    return await current;
  } finally {
    if (panelOperations.get(operationKey) === current) panelOperations.delete(operationKey);
  }
}

// ==================== SMALL UI HELPER ====================
function scriptSelectOptions(scripts) {
  return [...scripts].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 25).map(s =>
    new StringSelectMenuOptionBuilder()
      .setLabel(s.name.length > 50 ? s.name.slice(0, 47) + "..." : s.name)
      .setValue(s.id)
  );
}

// ==================== INTERACTION HANDLER ====================
// Shared interaction handler (akan di-attach ke setiap bot)
async function handleInteraction(interaction) {
  try {
    // ---- Acknowledge Discord within 3s (prevents "didn't respond in time") ----
    if (interaction.isButton()) {
      const cid0 = interaction.customId || "";
      if (
        cid0.startsWith("get_script:") ||
        cid0.startsWith("get_role:") ||
        cid0.startsWith("reset_hwid:") ||
        cid0.startsWith("get_stats:")
      ) {
        if (!interaction.deferred && !interaction.replied) {
          await interaction.deferReply({ ephemeral: true }).catch(() => {});
        }
      }
    }

    if (await extras.handle(interaction)) return;

    if ((interaction.isButton() || interaction.isModalSubmit() || interaction.isStringSelectMenu()) && interaction.guild) {
      let sid = null;
      const cid = interaction.customId || "";
      if (cid.startsWith("get_script:")) sid = cid.split(":")[2] || null;
      else if (cid.startsWith("mobile_copy:")) sid = cid.split(":")[1] || null;
      else if (cid.startsWith("cookie_claim:")) sid = cid.split(":")[1] || null;
      else if (cid.startsWith("get_role:")) sid = cid.split(":")[1] || null;
      else if (cid.startsWith("reset_hwid:")) sid = cid.split(":")[1] || null;
      else if (cid.startsWith("get_stats:")) sid = cid.split(":")[1] || null;

      const blCheck = await checkUserBlacklisted(interaction, sid);
      if (blCheck) {
        const msg = blCheck === "user"
          ? "❌ You have been blacklisted from this script by the owner."
          : `❌ Your role <@&${blCheck}> has been blacklisted from this script.`;
        if (interaction.deferred) return interaction.editReply({ content: msg }).catch(() => {});
        if (!interaction.replied) return interaction.reply({ content: msg, ephemeral: true }).catch(() => {});
        return;
      }
    }

    // ==================== BUTTONS ====================
    if (interaction.isButton() && interaction.customId.startsWith("cookie_claim:")) {
      const [, sid, ownerId, durationText] = interaction.customId.split(":");
      if (cookieClaimed.has(interaction.message.id)) return interaction.reply({content:"⌛ Someone already claimed this cookie.",ephemeral:true}).catch(()=>{});
      if (!interaction.message?.components?.length) return interaction.reply({content:"⌛ This game has expired.",ephemeral:true}).catch(()=>{});
      cookieClaimed.add(interaction.message.id);
      await interaction.deferUpdate().catch(()=>{});
      const info = await fetchScriptById(sid);
      if (!info || String(info.ownerId) !== ownerId) { cookieClaimed.delete(interaction.message.id); return interaction.followUp({content:"❌ Script ownership could not be verified.",ephemeral:true}).catch(()=>{}); }
      if (interaction.message?.components?.length === 0) return interaction.followUp({content:"⌛ This game has expired.",ephemeral:true}).catch(()=>{});
      const durationMs = Number(durationText);
      if (durationText && (!Number.isSafeInteger(durationMs) || durationMs < 0 || durationMs > 100 * 365.25 * 86400000)) { cookieClaimed.delete(interaction.message.id); return interaction.followUp({content:"❌ This game's access duration is invalid.",ephemeral:true}).catch(()=>{}); }
      const expiry = durationMs > 0 ? new Date(Date.now()+durationMs).toISOString() : null;
      const keys = readKeys();
      if (interaction.message?.components?.length === 0) return interaction.followUp({content:"⌛ This game has expired.",ephemeral:true}).catch(()=>{});
      keys.push({key:generateKey(),hwid:null,userId:String(interaction.user.id),username:interaction.user.username,scriptId:String(sid),redeemedAt:new Date().toISOString(),expiry,createdAt:new Date().toISOString(),createdBy:String(ownerId),directAccess:true});
      writeKeys(keys);
      const winnerName = interaction.member?.displayName || interaction.user.globalName || interaction.user.username;
      const winnerEmbed = interaction.message.embeds?.[0]
        ? EmbedBuilder.from(interaction.message.embeds[0])
        : new EmbedBuilder().setColor(0x22C55E).setTitle("🍪 Cookie Game");
      winnerEmbed
        .setDescription(`The first to click on **${info.name}** was **${winnerName}**.`)
        .setFooter({ text: `Cookie claimed • ${info.name}` })
        .setTimestamp();
      return interaction.message.edit({embeds:[winnerEmbed],components:[]}).catch(()=>{});
    }
    if (interaction.isButton() && interaction.customId.startsWith("mobile_copy:")) {
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      const scriptId = interaction.customId.split(":")[1];
      try {
        let freeMode = false;
        const info = await fetchScriptById(scriptId);
        if (!info || info.enabled === false) return interaction.editReply({ content: "❌ This script is unavailable." }).catch(() => {});
        try {
          const r = await axios.get(`${CONFIG.apiBase}/api/freemode/${interaction.guildId}/${scriptId}`, { headers: internalHeaders, timeout: 4000 });
          freeMode = r.data.freeMode === true;
        } catch { freeMode = !!(readConfig()[interaction.guildId]?.freeMode?.[scriptId]); }
        let loader;
        if (freeMode) loader = `loadstring(game:HttpGet("${CONFIG.apiBase}/api/loader/${scriptId}.lua"))()`;
        else {
          const access = readKeys().find(k => String(k.userId) === String(interaction.user.id) && String(k.scriptId) === String(scriptId) && (!k.expiry || new Date(k.expiry) >= new Date()));
          if (!access) return interaction.editReply({ content: "❌ You don't have access to this script." }).catch(() => {});
          loader = `script_key = "${access.key}"\nloadstring(game:HttpGet("${CONFIG.apiBase}/api/loader/${scriptId}.lua"))()`;
        }
        return interaction.editReply({ content: `📱 **Mobile script**\n\n${loader}` }).catch(() => {});
      } catch (e) { return interaction.editReply({ content: "❌ Failed to get script." }).catch(() => {}); }
    }
    if (interaction.isButton()) {
      const customId = interaction.customId;

      if (customId.startsWith("get_script:")) {
        if (!interaction.deferred && !interaction.replied) {
          await interaction.deferReply({ ephemeral: true }).catch(() => {});
        }
        try {
          const parts = customId.split(":");
          const scriptId = parts[2];

          let isFreeMode = false;
          try {
            const freeModeRes = await axios.get(`${CONFIG.apiBase}/api/freemode/${interaction.guildId}/${scriptId}`, {
              headers: internalHeaders, timeout: 4000
            });
            isFreeMode = freeModeRes.data.freeMode === true;
          } catch (err) {
            console.error(`❌ freemode check failed: ${describeAxiosError(err)}`);
            const cfg = readConfig()[interaction.guildId] || {};
            isFreeMode = cfg.freeMode && cfg.freeMode[scriptId] === true;
          }

          if (isFreeMode) {
            const loaderCode = `loadstring(game:HttpGet("${CONFIG.apiBase}/api/loader/${scriptId}.lua"))()`;
            return interaction.editReply({ content: `\`\`\`lua\n${loaderCode}\n\`\`\``, components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`mobile_copy:${scriptId}`).setLabel("📱 Mobile Copy").setStyle(ButtonStyle.Secondary))] }).catch(() => {});
          }

          const keys = readKeys();
          const validKey = keys.find(k => String(k.userId) === String(interaction.user.id) && String(k.scriptId) === String(scriptId) && (!k.expiry || new Date(k.expiry) >= new Date()));

          if (!validKey) {
            return interaction.editReply({ content: "❌ You don't have an active key for this script!" }).catch(() => {});
          }

          const loaderCode = `script_key = "${validKey.key}"\nloadstring(game:HttpGet("${CONFIG.apiBase}/api/loader/${validKey.scriptId}.lua"))()`;
          return interaction.editReply({ content: `\`\`\`lua\n${loaderCode}\n\`\`\``, components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`mobile_copy:${scriptId}`).setLabel("📱 Mobile Copy").setStyle(ButtonStyle.Secondary))] }).catch(() => {});
        } catch (err) {
          console.error("Get script error:", err);
          return interaction.editReply({ content: "❌ Failed to get script. Please try again." }).catch(() => {});
        }
      }

      if (customId === "redeem_key") {
        try {
          const modal = new ModalBuilder().setCustomId("modal_redeem").setTitle("Redeem Key");
          const keyInput = new TextInputBuilder()
            .setCustomId("input_key").setLabel("Key")
            .setPlaceholder("Enter your key here...").setStyle(TextInputStyle.Short).setRequired(true);
          modal.addComponents(new ActionRowBuilder().addComponents(keyInput));
          return interaction.showModal(modal).catch(() => {});
        } catch {
          return interaction.reply({ content: "❌ Failed to open modal.", ephemeral: true }).catch(() => {});
        }
      }

      if (customId.startsWith("get_role:") || customId === "get_role") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = customId.includes(":") ? customId.split(":")[1] : null;
          const cfg = readConfig()[interaction.guildId] || {};
          const buyerRoleId = scriptId && cfg.buyerRoles && cfg.buyerRoles[scriptId]
            ? cfg.buyerRoles[scriptId] : cfg.buyerRole;

          if (!buyerRoleId) return interaction.editReply({ content: "❌ Buyer role has not been set for this script!" }).catch(() => {});

          const keys = readKeys();
          const userKeys = keys.filter(k => String(k.userId) === String(interaction.user.id) && !k.directAccess);
          if (userKeys.length === 0) return interaction.editReply({ content: "❌ You don't have a key!" }).catch(() => {});

          if (scriptId) {
            const validKey = userKeys.find(k => k.scriptId === scriptId);
            if (!validKey) return interaction.editReply({ content: "❌ You don't have a key for this script!" }).catch(() => {});
          }

          const member = await interaction.guild.members.fetch(interaction.user.id);
          if (member.roles.cache.has(buyerRoleId)) return interaction.editReply({ content: "✅ You already have the buyer role!" }).catch(() => {});
          await member.roles.add(buyerRoleId);
          return interaction.editReply({ content: "✅ Buyer role has been assigned!" }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to assign role." }).catch(() => {});
        }
      }

      if (customId.startsWith("reset_hwid:") || customId === "reset_hwid") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = customId.includes(":") ? customId.split(":")[1] : null;
          if (!scriptId) {
            return interaction.editReply({ content: "❌ Invalid script reference." }).catch(() => {});
          }

          const result = await axios.post(`${CONFIG.apiBase}/api/hwid/reset-self`,
            { userId: interaction.user.id, scriptId },
            { headers: internalHeaders, timeout: 8000 }
          );

          const data = result.data;
          if (data.cooldown) {
            const remaining = formatDuration(data.remainingMs);
            const cooldownTotal = formatDuration(data.cooldownMs);
            return interaction.editReply({
              content: `⏳ You already reset your HWID recently.\n**Cooldown:** ${cooldownTotal}\n**Try again in:** ${remaining}`
            }).catch(() => {});
          }
          if (!data.success) {
            return interaction.editReply({ content: `❌ ${data.reason || "Failed to reset HWID"}` }).catch(() => {});
          }

          return interaction.editReply({
            content: `✅ HWID has been reset!\nYou can reset again in **${formatDuration(data.cooldownMs)}**.`
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ reset_hwid failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to reset HWID." }).catch(() => {});
        }
      }

      if (customId.startsWith("get_stats:") || customId === "get_stats") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = customId.includes(":") ? customId.split(":")[1] : null;
          const keys = readKeys();
          const userKeys = keys.filter(k => String(k.userId) === String(interaction.user.id) && !k.directAccess);
          if (userKeys.length === 0) return interaction.editReply({ content: "❌ You don't have any active key!" }).catch(() => {});

          const relevantKeys = scriptId ? userKeys.filter(k => k.scriptId === scriptId) : userKeys;
          let stats = `📊 **YOUR KEY STATUS**\n\n`;
          relevantKeys.forEach(k => {
            const isExpired = k.expiry && new Date(k.expiry) < new Date();
            stats += `• Status: ${isExpired ? "❌ Expired" : "✅ Active"}\n`;
            stats += `• HWID: ${k.hwid ? "🔒 Bound" : "🔓 Not bound"}\n`;
            stats += `• Expiry: ${k.expiry ? new Date(k.expiry).toLocaleDateString() : "♾️ Lifetime"}\n`;
            stats += `• Key: \`${k.key}\`\n\n`;
          });
          if (stats.length > 2000) stats = stats.slice(0, 1990) + "\n...";
          return interaction.editReply({ content: stats }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to get stats." }).catch(() => {});
        }
      }
    }

    // ==================== MODAL ====================
    if (interaction.isModalSubmit() && interaction.customId === "modal_redeem") {
      await interaction.deferReply({ ephemeral: true }).catch(() => {});
      try {
        const keyInput = interaction.fields.getTextInputValue("input_key").toLowerCase().trim();
        const keys = readKeys();
        const keyData = keys.find(k => k.key === keyInput);

        if (!keyData) return interaction.editReply({ content: "❌ Invalid key." }).catch(() => {});

        const existingKey = keys.find(k =>
          k.key !== keyInput &&
          String(k.userId) === String(interaction.user.id) &&
          k.scriptId === keyData.scriptId &&
          !(k.expiry && new Date(k.expiry) < new Date())
        );
        if (existingKey) {
          return interaction.editReply({
            content: "❌ You already have access to this script. You cannot redeem another key for it."
          }).catch(() => {});
        }

        if (keyData.userId && String(keyData.userId) !== String(interaction.user.id)) {
          return interaction.editReply({ content: "❌ This key is already used by another user." }).catch(() => {});
        }

        keyData.userId = String(interaction.user.id);
        keyData.username = interaction.user.username;
        keyData.redeemedAt = new Date().toISOString();
        writeKeys(keys);

        const cfg = readConfig()[interaction.guildId] || {};
        const buyerRoleId = cfg.buyerRoles && cfg.buyerRoles[keyData.scriptId]
          ? cfg.buyerRoles[keyData.scriptId] : cfg.buyerRole;

        if (buyerRoleId) {
          try {
            const member = await interaction.guild.members.fetch(interaction.user.id);
            await member.roles.add(buyerRoleId);
          } catch {}
        }

        return interaction.editReply({ content: "✅ Key redeemed successfully!" }).catch(() => {});
      } catch {
        return interaction.editReply({ content: "❌ Failed to redeem key." }).catch(() => {});
      }
    }

    // ==================== SELECT MENUS ====================
    if (interaction.isStringSelectMenu()) {

      if (interaction.customId === "deletescript_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          await axios.delete(`${CONFIG.apiBase}/api/scripts/internal/${scriptId}`, {
            headers: { ...internalHeaders, "x-owner-id": interaction.user.id }, timeout: 8000
          });
          const keys = readKeys();
          writeKeys(keys.filter(k => k.scriptId !== scriptId));
          // Clear any guild panels that pointed at this script (fixes stuck panel slots)
          const cfg = readConfig();
          let panelsCleared = 0;
          for (const gid of Object.keys(cfg)) {
            const g = cfg[gid];
            if (!g) continue;
            if (g.panels && g.panels[scriptId]) {
              delete g.panels[scriptId];
              panelsCleared++;
            }
            if (g.panelScriptId === scriptId) {
              delete g.panelScriptId;
              delete g.panelOwnerId;
              delete g.panelChannelId;
              panelsCleared++;
            }
          }
          if (panelsCleared > 0) writeConfig(cfg);
          clearCache(interaction.user.id);
          return interaction.editReply({
            content: `✅ Script and all its keys have been permanently deleted!` +
              (panelsCleared ? `\n🧹 Cleared **${panelsCleared}** panel slot(s) that used this script.` : "")
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ deletescript failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to delete script." }).catch(() => {});
        }
      }

      if (interaction.customId === "freemode_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const tempData = freeModeTempData.get(interaction.user.id);
          if (!tempData) return interaction.editReply({ content: "❌ Session expired. Please run /freemode again." }).catch(() => {});

          const { mode } = tempData;
          freeModeTempData.delete(interaction.user.id);

          const cfg = readConfig();
          if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
          if (!cfg[interaction.guildId].freeMode) cfg[interaction.guildId].freeMode = {};

          const enabled = mode === "enable";
          if (enabled) cfg[interaction.guildId].freeMode[scriptId] = true;
          else delete cfg[interaction.guildId].freeMode[scriptId];
          writeConfig(cfg);

          try {
            await axios.post(`${CONFIG.apiBase}/api/freemode/update`,
              { guildId: interaction.guildId, scriptId, enabled },
              { headers: internalHeaders, timeout: 8000 }
            );
          } catch (err) {
            console.error(`❌ freemode/update failed: ${describeAxiosError(err)}`);
          }

          return interaction.editReply({
            content: `✅ Free mode has been **${enabled ? "ENABLED" : "DISABLED"}**!`
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to update free mode." }).catch(() => {});
        }
      }

      if (interaction.customId === "freemode_mode_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const mode = interaction.values[0];
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          freeModeTempData.set(interaction.user.id, { mode });
          const select = new StringSelectMenuBuilder()
            .setCustomId("freemode_select").setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to ${mode} free mode:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to load scripts." }).catch(() => {});
        }
      }

      if (interaction.customId === "cooldownhwid_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const temp = cooldownTempData.get(interaction.user.id);
          if (!temp) return interaction.editReply({ content: "❌ Session expired. Run /cooldownhwid again." }).catch(() => {});
          cooldownTempData.delete(interaction.user.id);

          await axios.post(`${CONFIG.apiBase}/api/cooldown/set`,
            { scriptId, userId: interaction.user.id, cooldownMs: temp.ms },
            { headers: internalHeaders, timeout: 8000 }
          );

          const myScripts = await getScriptsByOwner(interaction.user.id);
          const s = myScripts.find(x => x.id === scriptId);
          return interaction.editReply({
            content: `✅ HWID reset cooldown for **${s?.name || scriptId}** set to **${formatDuration(temp.ms)}**.`
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ cooldownhwid_select failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to set cooldown." }).catch(() => {});
        }
      }

      if (interaction.customId === "resethwiduser_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const temp = resetHwidUserTempData.get(interaction.user.id);
          if (!temp) return interaction.editReply({ content: "❌ Session expired. Run /resethwiduser again." }).catch(() => {});
          resetHwidUserTempData.delete(interaction.user.id);

          await axios.post(`${CONFIG.apiBase}/api/hwid/reset`,
            { userId: temp.targetUserId, scriptId },
            { headers: internalHeaders, timeout: 8000 }
          );

          return interaction.editReply({
            content: `✅ HWID reset for <@${temp.targetUserId}>.`
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ resethwiduser_select failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to reset HWID." }).catch(() => {});
        }
      }

      
      if (interaction.isStringSelectMenu() && interaction.customId.startsWith("blacklist_pick:")) {
        await interaction.deferUpdate().catch(() => {});
        try {
          if (!hasPermission(interaction.member, interaction.guildId)) {
            return interaction.editReply({ content: "❌ No permission.", components: [] }).catch(() => {});
          }
          const parts = interaction.customId.split(":");
          const targetUserId = parts[1];
          const reasonB64 = parts[2] || "";
          let reason = "No reason provided";
          try { reason = Buffer.from(reasonB64, "base64url").toString("utf8") || reason; } catch {}
          const scriptId = interaction.values[0];

          const myScripts = await getScriptsByOwner(interaction.user.id);
          const script = myScripts.find(s => s.id === scriptId);
          if (!script) {
            return interaction.editReply({ content: "❌ Script not found or not yours.", components: [] }).catch(() => {});
          }

          const bl = readBlacklist();
          if (bl.some(b => b.type !== "role" && String(b.userId) === String(targetUserId) && String(b.scriptId || "") === String(scriptId))) {
            return interaction.editReply({
              content: `❌ <@${targetUserId}> is already blacklisted from **${script.name}**.`,
              components: []
            }).catch(() => {});
          }
          bl.push({
            type: "user",
            userId: String(targetUserId),
            username: null,
            scriptId: String(scriptId),
            reason,
            blacklistedBy: interaction.user.id,
            blacklistedAt: new Date().toISOString()
          });
          writeBlacklist(bl);
          writeKeys(readKeys().filter(k =>
            !(String(k.userId) === String(targetUserId) && String(k.scriptId) === String(scriptId))
          ));
          return interaction.editReply({
            content: `🚫 **<@${targetUserId}>** has been blacklisted from **${script.name}**.\nAccess to this script only has been revoked.`,
            components: []
          }).catch(() => {});
        } catch (err) {
          console.error("blacklist_pick error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist.", components: [] }).catch(() => {});
        }
      }

      if (interaction.customId.startsWith("blacklistrole_select:")) {
        await interaction.deferReply({ ephemeral: false }).catch(() => {});
        try {
          const parts = interaction.customId.split(":");
          const roleId = parts[1];
          const reason = parts.slice(2).join(":") || "No reason provided";

          const scriptId = interaction.values[0];
          const scriptInfo = await fetchScriptById(scriptId);

          if (!scriptInfo) {
            return interaction.editReply({ content: "❌ Script not found." }).catch(() => {});
          }

          const bl = readBlacklist();
          if (bl.some(b => b.type === "role" && String(b.roleId) === String(roleId))) {
            return interaction.editReply({ content: "❌ This role is already blacklisted!" }).catch(() => {});
          }

          bl.push({
            type: "role",
            roleId: String(roleId),
            scriptId: String(scriptId),
            reason,
            blacklistedBy: interaction.user.id,
            blacklistedAt: new Date().toISOString()
          });
          writeBlacklist(bl);

          return interaction.editReply({
            content: `🚫 **<@&${roleId}> has been blacklisted from script **${scriptInfo.name}**!**\nAll members with this role have been revoked from the script.`
          }).catch(() => {});
        } catch (err) {
          console.error("blacklistrole_select error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist role." }).catch(() => {});
        }
      }

      if (interaction.customId === "setuppanel_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const tempData = panelTempData.get(interaction.user.id);
          if (!tempData) return interaction.editReply({ content: "❌ Session expired." }).catch(() => {});
          const { title, description } = tempData;
          panelTempData.delete(interaction.user.id);

          const myScripts = await getScriptsByOwner(interaction.user.id);
          const selectedScript = myScripts.find(s => s.id === scriptId);
          const limitInfo = await checkPanelLimit(interaction.user.id, interaction.guildId, scriptId);
          if (!limitInfo.canCreate) {
            return interaction.editReply({
              content: `❌ **Panel limit reached!** (${limitInfo.count}/${limitInfo.max})\nYou can still update a panel for a script that already has one.`
            }).catch(() => {});
          }
          if (!selectedScript) return interaction.editReply({ content: "❌ Script not found or not yours!" }).catch(() => {});

          await sendPanelEmbed(interaction.channel, title, description, scriptId, selectedScript.name, interaction.user.id, interaction.guildId);
          const used1 = limitInfo.replacing ? limitInfo.count : Math.min(limitInfo.count + 1, limitInfo.max);
          return interaction.editReply({
            content: `✅ Panel ${limitInfo.replacing ? "updated" : "created"} with script: **${selectedScript.name}**!\nPanel usage: **${used1}/${limitInfo.max}**`
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to create panel." }).catch(() => {});
        }
      }

      if (interaction.customId === "setbuyerrole_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const tempData = buyerRoleTempData.get(interaction.user.id);
          if (!tempData) return interaction.editReply({ content: "❌ Session expired." }).catch(() => {});
          const { roleId } = tempData;
          buyerRoleTempData.delete(interaction.user.id);

          const cfg = readConfig();
          if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
          if (!cfg[interaction.guildId].buyerRoles) cfg[interaction.guildId].buyerRoles = {};
          cfg[interaction.guildId].buyerRoles[scriptId] = roleId;
          writeConfig(cfg);

          return interaction.editReply({ content: `✅ Buyer role <@&${roleId}> has been set!` }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to set buyer role." }).catch(() => {});
        }
      }

      if (interaction.customId.startsWith("logs_pick:")) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const [, requesterId] = interaction.customId.split(":");
          if (String(requesterId) !== String(interaction.user.id)) return interaction.editReply({ content: "❌ This script selection belongs to another user." }).catch(() => {});
          const scriptId = interaction.values[0];
          const myScripts = await getScriptsByOwner(interaction.user.id);
          const selectedScript = myScripts.find(s => s.id === scriptId);
          if (!selectedScript) return interaction.editReply({ content: "❌ Script not found or not yours." }).catch(() => {});
          return await createScriptLogsChannel(interaction, selectedScript);
        } catch (err) {
          console.error(`❌ logs selection failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to create the private logs channel. Check that Kyperum has Manage Channels and Manage Webhooks permissions." }).catch(() => {});
        }
      }

      if (interaction.customId.startsWith("genkey_select:")) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const parts = interaction.customId.split(":");
          const days = parseInt(parts[1]);
          const amount = parseInt(parts[2]);
          const adminId = parts[3];
          const scriptId = interaction.values[0];

          const myScripts = await getScriptsByOwner(adminId);
          const owned = myScripts.find(s => s.id === scriptId);
          if (!owned) return interaction.editReply({ content: "❌ This script is not yours." }).catch(() => {});

          const keys = readKeys();
          const generated = [];
          const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();

          for (let i = 0; i < amount; i++) {
            const key = generateKey();
            keys.push({
              key, hwid: null, userId: null, username: null, scriptId,
              redeemedAt: null, expiry,
              createdAt: new Date().toISOString(), createdBy: adminId
            });
            generated.push(key);
          }
          writeKeys(keys);

          const keyList = generated.map(k => `\`${k}\``).join("\n");
          return interaction.editReply({
            content: `✅ **${amount} key(s)** generated for script **${owned.name}**!\n\n${keyList}`
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to generate keys." }).catch(() => {});
        }
      }
    }

    // ==================== SLASH COMMANDS ====================
    if (interaction.isAutocomplete() && interaction.commandName === "cookiegame") {
      const scripts = await getScriptsByOwner(interaction.user.id);
      const q = interaction.options.getFocused().toLowerCase();
      await interaction.respond(scripts.filter(x => String(x.ownerId) === String(interaction.user.id) && x.name.toLowerCase().includes(q)).slice(0,25).map(x => ({name:x.name.slice(0,100), value:String(x.id)}))).catch(()=>{});
      return;
    }
    if (interaction.isChatInputCommand()) {
      const commandName = interaction.commandName;

      if (commandName === "premiumwhitelist") {
        if (interaction.user.id !== OWNER_ID) {
          return interaction.reply({
            content: "❌ This command is restricted to the bot owner only.",
            ephemeral: true
          }).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const sub = interaction.options.getSubcommand();

        try {
          if (sub === "add") {
            const targetUser = interaction.options.getUser("user");
            const durationInput = interaction.options.getString("duration").trim().toLowerCase();

            let expiry = null;
            let durationLabel = "Lifetime";

            if (durationInput !== "lifetime" && durationInput !== "forever" && durationInput !== "0") {
              const yearMatch = durationInput.match(/^(\d+)\s*y$/);
              if (yearMatch) {
                const years = parseInt(yearMatch[1]);
                expiry = new Date(Date.now() + years * 365 * 86400000).toISOString();
                durationLabel = `${years} year(s)`;
              } else {
                const ms = parseDuration(durationInput);
                if (!ms) {
                  return interaction.editReply({
                    content: "❌ Invalid duration format. Use `7d`, `30d`, `1y`, `12h`, or `lifetime`.\n\nSupported units: `m` (minutes), `h` (hours), `d` (days), `w` (weeks), `y` (years)."
                  }).catch(() => {});
                }
                expiry = new Date(Date.now() + ms).toISOString();
                durationLabel = formatDuration(ms);
              }
            }

            const premium = readPremium();
            const isNew = !premium[String(targetUser.id)];
            premium[String(targetUser.id)] = {
              expiry,
              since: premium[String(targetUser.id)]?.since || new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              grantedBy: interaction.user.id
            };
            writePremium(premium);

            try {
              await axios.post(`${CONFIG.apiBase}/api/premium/set`, {
                userId: targetUser.id,
                expiry
              }, { headers: internalHeaders, timeout: 8000 });
            } catch (err) {
              console.error(`⚠️ Failed to sync premium to server: ${describeAxiosError(err)}`);
            }

            const embed = new EmbedBuilder()
              .setTitle("👑 Premium Granted")
              .setDescription(`<@${targetUser.id}> has been granted **Kyperum Premium**!`)
              .setColor(0x22C55E)
              .addFields(
                { name: "👤 User", value: `<@${targetUser.id}>`, inline: true },
                { name: "🆔 ID", value: targetUser.id, inline: true },
                { name: "⏱️ Duration", value: durationLabel, inline: true },
                { name: "📅 Expiry", value: expiry ? new Date(expiry).toLocaleString() : "♾️ Lifetime", inline: false },
                { name: "🔄 Status", value: isNew ? "🆕 New Premium" : "🔁 Extended", inline: true }
              )
              .setFooter({ text: "Kyperum" })
              .setTimestamp();

            return interaction.editReply({ embeds: [embed] }).catch(() => {});
          }

          if (sub === "remove") {
            const targetUser = interaction.options.getUser("user");
            const premium = readPremium();

            if (!premium[String(targetUser.id)]) {
              return interaction.editReply({
                content: `❌ <@${targetUser.id}> is not a Premium user.`
              }).catch(() => {});
            }

            delete premium[String(targetUser.id)];
            writePremium(premium);

            try {
              await axios.post(`${CONFIG.apiBase}/api/premium/set`, {
                userId: targetUser.id,
                remove: true
              }, { headers: internalHeaders, timeout: 8000 });
            } catch (err) {
              console.error(`⚠️ Failed to sync premium removal: ${describeAxiosError(err)}`);
            }

            const embed = new EmbedBuilder()
              .setTitle("🚫 Premium Revoked")
              .setDescription(`<@${targetUser.id}>'s Premium access has been **removed**.`)
              .setColor(0xFF4D4D)
              .setTimestamp();

            return interaction.editReply({ embeds: [embed] }).catch(() => {});
          }

          if (sub === "list") {
            const premium = readPremium();
            const entries = Object.entries(premium);

            if (entries.length === 0) {
              return interaction.editReply({ content: "📭 No Premium users yet." }).catch(() => {});
            }

            let list = "👑 **PREMIUM USERS**\n\n";
            let activeCount = 0;
            let expiredCount = 0;

            const sorted = entries.sort((a, b) => {
              const aE = a[1].expiry ? new Date(a[1].expiry).getTime() : Infinity;
              const bE = b[1].expiry ? new Date(b[1].expiry).getTime() : Infinity;
              return aE - bE;
            });

            for (const [userId, data] of sorted.slice(0, 25)) {
              const isExpired = data.expiry && new Date(data.expiry) < new Date();
              if (isExpired) expiredCount++; else activeCount++;

              const statusIcon = isExpired ? "❌" : "✅";
              const expiryText = data.expiry
                ? (isExpired ? `Expired ${new Date(data.expiry).toLocaleDateString()}` : `Until ${new Date(data.expiry).toLocaleDateString()}`)
                : "♾️ Lifetime";

              list += `${statusIcon} <@${userId}>\n`;
              list += `   └ \`${userId}\` • ${expiryText}\n\n`;
            }

            list += `📊 **Total**: ${entries.length} | ✅ Active: ${activeCount} | ❌ Expired: ${expiredCount}`;
            if (entries.length > 25) list += `\n\n_Showing first 25 entries_`;
            if (list.length > 2000) list = list.slice(0, 1990) + "\n...";

            return interaction.editReply({ content: list }).catch(() => {});
          }

          if (sub === "check") {
            const targetUser = interaction.options.getUser("user");
            const premium = readPremium();
            const entry = premium[String(targetUser.id)];

            if (!entry) {
              return interaction.editReply({
                content: `🆓 <@${targetUser.id}> is **not** a Premium user.`
              }).catch(() => {});
            }

            const isExpired = entry.expiry && new Date(entry.expiry) < new Date();

            const embed = new EmbedBuilder()
              .setTitle("👑 Premium Status")
              .setColor(0x22C55E)
              .addFields(
                { name: "👤 User", value: `<@${targetUser.id}>`, inline: true },
                { name: "🆔 ID", value: targetUser.id, inline: true },
                { name: "📊 Status", value: isExpired ? "❌ Expired" : "✅ Active", inline: true },
                { name: "📅 Since", value: entry.since ? new Date(entry.since).toLocaleString() : "Unknown", inline: false },
                { name: "⏱️ Expiry", value: entry.expiry ? new Date(entry.expiry).toLocaleString() : "♾️ Lifetime", inline: false }
              )
              .setFooter({ text: "Kyperum" })
              .setTimestamp();

            return interaction.editReply({ embeds: [embed] }).catch(() => {});
          }

        } catch (err) {
          console.error("❌ premiumwhitelist error:", err);
          return interaction.editReply({ content: "❌ Failed to process command." }).catch(() => {});
        }
      }

      if (commandName === "premiuminfo") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        const premium = await checkPremium(interaction.user.id);
        const statusText = premium ? "✅ **You are Premium!**" : "🆓 You are currently on the Free plan.";

        const embed = new EmbedBuilder()
          .setTitle("👑 Kyperum Premium")
          .setDescription(
            `${statusText}\n\n` +
            `**Free plan:** 2 scripts, 2 panels, lifetime whitelist, key system & HWID lock.\n\n` +
            `**Unlock Premium features:**\n` +
            `• 📜 **10 scripts** (Free: 2)\n` +
            `• 🎛️ \`/setuppanel\` — up to **10 panels** (Free: 3 · Ultra: unlimited)\n` +
            `• 🎮 \`/freemode\` — Enable free mode on your scripts\n` +
            `• 🚫 \`/blacklistrole\` — Blacklist roles from using your scripts\n` +
            `• 🔓 \`/unblacklist role\` — Unblacklist roles\n` +
            `• ⏱️ \`/cooldownhwid\` — Set custom HWID reset cooldown (default is 1 day)\n` +
            `• 🔄 \`/resethwiduser\` — Reset HWID for any user on any of your scripts\n\n` +
            `**Price:**\n` +
            `🇮🇩 Indonesia: **${PREMIUM_INFO.priceIDR}**\n` +
            `🌍 International: **${PREMIUM_INFO.priceUSD}**\n\n` +
            `**How to buy:**\n` +
            `1. Join our Discord server (button below)\n` +
            `2. Open a **ticket** in the ticket channel\n` +
            `3. Pay and receive a **Premium key** from staff\n` +
            `4. Redeem it on the website: ${CONFIG.apiBase}/redeem`
          )
          .setColor(0x22C55E)
          .setFooter({ text: "Kyperum" })
          .setTimestamp();

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder()
            .setLabel("💎 Join & Buy")
            .setStyle(ButtonStyle.Link)
            .setURL(PREMIUM_INFO.discord),
          new ButtonBuilder()
            .setLabel("🔑 Redeem Key")
            .setStyle(ButtonStyle.Link)
            .setURL(`${CONFIG.apiBase}/redeem`)
        );

        return interaction.editReply({ embeds: [embed], components: [row] }).catch(() => {});
      }

      if (commandName === "clearcache") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        clearCache();
        return interaction.reply({ content: "✅ Cache cleared successfully!", ephemeral: true }).catch(() => {});
      }

      if (commandName === "checkconnection") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const start = Date.now();
          await axios.get(`${CONFIG.apiBase}/health`, { timeout: 8000 });
          const ms = Date.now() - start;

          let secretStatus = "❓ Not checked";
          try {
            await axios.get(`${CONFIG.apiBase}/api/scripts/internal`, {
              headers: internalHeaders, params: { ownerId: interaction.user.id }, timeout: 8000
            });
            secretStatus = "✅ API_SECRET matches";
          } catch (err) {
            secretStatus = err.response?.status === 403
              ? "❌ API_SECRET MISMATCH between bot and web"
              : `❌ Check failed: ${describeAxiosError(err)}`;
          }

          return interaction.editReply({
            content: `🔗 **Connection Check**\n\n• API_BASE: \`${CONFIG.apiBase}\`\n• Health check: ✅ OK (${ms}ms)\n• Secret check: ${secretStatus}`
          }).catch(() => {});
        } catch (err) {
          return interaction.editReply({
            content: `🔗 **Connection Check**\n\n• API_BASE: \`${CONFIG.apiBase}\`\n• Health check: ❌ FAILED — ${describeAxiosError(err)}`
          }).catch(() => {});
        }
      }

      if (commandName === "whitelistrole") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        const rawRole = interaction.options.getRole("role");
        const checked = validateRoleOption(interaction, rawRole);
        if (!checked.ok) {
          return interaction.reply({ content: checked.error, ephemeral: true }).catch(() => {});
        }
        const role = checked.role;
        const cfg = readConfig();
        if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
        cfg[interaction.guildId].whitelistRole = String(role.id);
        writeConfig(cfg);
        return interaction.reply({
          content: `✅ Role **${role.name}** is now the bot admin role.`,
          ephemeral: true
        }).catch(() => {});
      }

      if (commandName === "setbuyerrole") {
        if (!interaction.member.permissions.has(PermissionFlagsBits.Administrator)) {
          return interaction.reply({ content: "❌ Admin only.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const rawRole = interaction.options.getRole("role");
          const checked = validateRoleOption(interaction, rawRole);
          if (!checked.ok) {
            return interaction.editReply({ content: checked.error }).catch(() => {});
          }
          const role = checked.role;

          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          if (myScripts.length === 1) {
            const cfg = readConfig();
            if (!cfg[interaction.guildId]) cfg[interaction.guildId] = {};
            if (!cfg[interaction.guildId].buyerRoles) cfg[interaction.guildId].buyerRoles = {};
            cfg[interaction.guildId].buyerRoles[myScripts[0].id] = String(role.id);
            writeConfig(cfg);
            return interaction.editReply({
              content: `✅ Buyer role **${role.name}** (<@&${role.id}>) has been set for **${myScripts[0].name}**!`
            }).catch(() => interaction.editReply({
              content: `✅ Buyer role **${role.name}** has been set for **${myScripts[0].name}**!`
            }).catch(() => {}));
          }

          buyerRoleTempData.set(interaction.user.id, { roleId: String(role.id), roleName: role.name });
          const select = new StringSelectMenuBuilder()
            .setCustomId("setbuyerrole_select").setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to assign buyer role **${role.name}**:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error("setbuyerrole error:", err);
          return interaction.editReply({ content: "❌ Failed to set buyer role. Make sure you picked a real server role." }).catch(() => {});
        }
      }

      if (commandName === "setuppanel") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});

        try {
          const title = interaction.options.getString("title");
          const description = interaction.options.getString("description");
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          if (myScripts.length === 1) {
            const limitInfo = await checkPanelLimit(interaction.user.id, interaction.guildId, myScripts[0].id);
            if (!limitInfo.canCreate) {
              return interaction.editReply({
                content: `❌ **Panel limit reached!** (${limitInfo.count}/${limitInfo.max}). Choose a script that already has a panel to replace it, or upgrade your plan.`,
                components: limitInfo.premium ? [] : [new ActionRowBuilder().addComponents(
                  new ButtonBuilder().setLabel("💎 Buy Premium / Ultra").setStyle(ButtonStyle.Link).setURL(PREMIUM_INFO.discord)
                )]
              }).catch(() => {});
            }
            await sendPanelEmbed(interaction.channel, title, description, myScripts[0].id, myScripts[0].name, interaction.user.id, interaction.guildId);
            const used0 = limitInfo.replacing ? limitInfo.count : Math.min(limitInfo.count + 1, limitInfo.max);
            return interaction.editReply({
              content: `✅ Panel ${limitInfo.replacing ? "updated" : "created"} with script: **${myScripts[0].name}**!\nPanel usage: **${used0}/${limitInfo.max}**`
            }).catch(() => {});
          }

          const limitInfo = await checkPanelLimit(interaction.user.id, interaction.guildId);
          panelTempData.set(interaction.user.id, { title, description });
          setTimeout(() => panelTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const select = new StringSelectMenuBuilder()
            .setCustomId("setuppanel_select").setPlaceholder("Select a script for this panel...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select which script you want to use for this panel:\n_Panel usage: **${limitInfo.count}/${limitInfo.max}**_`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to create panel." }).catch(() => {});
        }
      }

      if (commandName === "deletescript") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          const select = new StringSelectMenuBuilder()
            .setCustomId("deletescript_select").setPlaceholder("Select a script to delete...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: "Select the script to delete permanently:",
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to load scripts." }).catch(() => {});
        }
      }

      if (commandName === "freemode") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }

        const isPrem = await checkPremium(interaction.user.id);
        if (!isPrem) {
          return interaction.reply(premiumRequiredReply("freemode", "Free users cannot use `/freemode`. Upgrade to Premium to enable free mode on your scripts.")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const options = [
            new StringSelectMenuOptionBuilder()
              .setLabel("Enable Free Mode").setDescription("Allow all users to use the script without a key")
              .setValue("enable").setEmoji("✅"),
            new StringSelectMenuOptionBuilder()
              .setLabel("Disable Free Mode").setDescription("Require a key to use the script")
              .setValue("disable").setEmoji("❌"),
          ];
          const select = new StringSelectMenuBuilder()
            .setCustomId("freemode_mode_select").setPlaceholder("Select mode...").addOptions(options);

          return interaction.editReply({
            content: "Select whether to enable or disable free mode:",
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to open free mode menu." }).catch(() => {});
        }
      }

      if (commandName === "cookiegame") {
        if (!interaction.guild || !interaction.channel) return interaction.reply({content:"❌ Use this command in a server channel.",ephemeral:true});
        const sid = interaction.options.getString("script");
        const info = await fetchScriptById(sid);
        if (!info || String(info.ownerId) !== String(interaction.user.id) || info.enabled === false) return interaction.reply({content:"❌ Choose an enabled script that you own.",ephemeral:true});
        const raw = (interaction.options.getString("duration") || "0").trim().toLowerCase();
        let ms = null;
        let durationLabel = "Lifetime";
        if (raw !== "0" && raw !== "lifetime") {
          const m = raw.match(/^(\d+)(mo|m|h|d|y)$/);
          if (!m || !Number.isSafeInteger(Number(m[1])) || Number(m[1]) < 1) return interaction.reply({content:"❌ Invalid duration. Use `1m` (minutes), `1h` (hours), `1d` (days), `1mo` (months), or `1y` (years). Leave it empty for lifetime access.",ephemeral:true});
          ms = Number(m[1]) * ({m:60000,h:3600000,d:86400000,mo:2592000000,y:31536000000}[m[2]]);
          if (!Number.isSafeInteger(ms) || ms > 100 * 365.25 * 86400000) return interaction.reply({content:"❌ Maximum access duration is 100 years.",ephemeral:true});
          durationLabel = `${m[1]} ${{m:"minute(s)",h:"hour(s)",d:"day(s)",mo:"month(s)",y:"year(s)"}[m[2]]}`;
        }
        await interaction.deferReply({ephemeral:true});
        const gameEmbed = (countdown = null) => {
          const embed = new EmbedBuilder()
            .setColor(0x22C55E)
            .setTitle("🍪 Cookie Game")
            .setDescription(countdown === null
              ? `Click on the cookie to win **${info.name}**!\nWinner gets access: **${durationLabel}**`
              : `**Script:** ${info.name}\n**Winner gets access:** ${durationLabel}\n\n## ${countdown === 0 ? "GO!" : countdown}`)
            .setFooter({text:countdown === null ? "First click wins • 🍪" : "Get ready…"})
            .setTimestamp();
          return embed;
        };
        const gameMsg = await interaction.channel.send({embeds:[gameEmbed(10)]});
        await interaction.editReply({content:"✅ Cookie game started."});
        for (let n=9;n>=0;n--) { await new Promise(r=>setTimeout(r,1000)); await gameMsg.edit({embeds:[gameEmbed(n)]}).catch(()=>{}); }
        const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`cookie_claim:${sid}:${interaction.user.id}:${ms || 0}`).setEmoji("🍪").setStyle(ButtonStyle.Success));
        await gameMsg.edit({embeds:[gameEmbed()],components:[row]}).catch(()=>{});
        return;
      }

      if (commandName === "logs") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          if (myScripts.length === 1) {
            return await createScriptLogsChannel(interaction, myScripts[0]);
          }
          const select = new StringSelectMenuBuilder()
            .setCustomId(`logs_pick:${interaction.user.id}`).setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));
          return interaction.editReply({
            content: "Select which of your scripts should send execution logs to a new private channel:",
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ /logs failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to create the private logs channel." }).catch(() => {});
        }
      }

      if (commandName === "cooldownhwid") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        const premium = await checkPremium(interaction.user.id);
        if (!premium) {
          return interaction.reply(premiumRequiredReply("cooldownhwid")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const input = interaction.options.getString("cooldown").trim().toLowerCase();
          const ms = parseDuration(input);
          if (!ms || ms < 60 * 1000) {
            return interaction.editReply({
              content: "❌ Invalid duration. Use format like `30m`, `1h`, `6h`, `1d`, `3d`, `1w`. Minimum 1 minute."
            }).catch(() => {});
          }

          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          }

          if (myScripts.length === 1) {
            await axios.post(`${CONFIG.apiBase}/api/cooldown/set`,
              { scriptId: myScripts[0].id, userId: interaction.user.id, cooldownMs: ms },
              { headers: internalHeaders, timeout: 8000 }
            );
            return interaction.editReply({
              content: `✅ HWID reset cooldown for **${myScripts[0].name}** set to **${formatDuration(ms)}**.`
            }).catch(() => {});
          }

          cooldownTempData.set(interaction.user.id, { ms });
          setTimeout(() => cooldownTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const select = new StringSelectMenuBuilder()
            .setCustomId("cooldownhwid_select").setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to set cooldown **${formatDuration(ms)}**:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ cooldownhwid failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to set cooldown." }).catch(() => {});
        }
      }

      if (commandName === "resethwiduser") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        const premium = await checkPremium(interaction.user.id);
        if (!premium) {
          return interaction.reply(premiumRequiredReply("resethwiduser")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          }

          const keys = readKeys();
          const myScriptIds = myScripts.map(s => s.id);
          const targetKeys = keys.filter(k =>
            String(k.userId) === String(targetUser.id) &&
            myScriptIds.includes(k.scriptId) &&
            k.hwid
          );

          if (targetKeys.length === 0) {
            return interaction.editReply({
              content: `❌ <@${targetUser.id}> doesn't have any HWID-bound keys for your scripts.`
            }).catch(() => {});
          }

          if (targetKeys.length === 1) {
            const tk = targetKeys[0];
            const scriptName = myScripts.find(s => s.id === tk.scriptId)?.name || tk.scriptId;
            await axios.post(`${CONFIG.apiBase}/api/hwid/reset`,
              { userId: targetUser.id, scriptId: tk.scriptId },
              { headers: internalHeaders, timeout: 8000 }
            );
            return interaction.editReply({
              content: `✅ HWID reset for <@${targetUser.id}> on script **${scriptName}**.`
            }).catch(() => {});
          }

          resetHwidUserTempData.set(interaction.user.id, { targetUserId: targetUser.id });
          setTimeout(() => resetHwidUserTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const options = targetKeys.slice(0, 25).map(k => {
            const scriptName = myScripts.find(s => s.id === k.scriptId)?.name || k.scriptId;
            return new StringSelectMenuOptionBuilder()
              .setLabel(scriptName.length > 50 ? scriptName.slice(0, 47) + "..." : scriptName)
              .setValue(k.scriptId);
          });
          const select = new StringSelectMenuBuilder()
            .setCustomId("resethwiduser_select").setPlaceholder("Select a script...").addOptions(options);

          return interaction.editReply({
            content: `Select which script's HWID to reset for <@${targetUser.id}>:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ resethwiduser failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to reset HWID." }).catch(() => {});
        }
      }

      if (commandName === "blacklist") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const reason = interaction.options.getString("reason") || "No reason provided";
          if (!targetUser) {
            return interaction.editReply({ content: "❌ Select a user to blacklist." }).catch(() => {});
          }

          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          }

          async function applyBlacklist(scriptId, scriptName) {
            const bl = readBlacklist();
            if (bl.some(b => b.type !== "role" && String(b.userId) === String(targetUser.id) && String(b.scriptId || "") === String(scriptId))) {
              return `❌ <@${targetUser.id}> is already blacklisted from **${scriptName}**.`;
            }
            bl.push({
              type: "user",
              userId: String(targetUser.id),
              username: targetUser.username,
              scriptId: String(scriptId),
              reason,
              blacklistedBy: interaction.user.id,
              blacklistedAt: new Date().toISOString()
            });
            writeBlacklist(bl);
            // Revoke keys only for this script
            writeKeys(readKeys().filter(k =>
              !(String(k.userId) === String(targetUser.id) && String(k.scriptId) === String(scriptId))
            ));
            return `🚫 **<@${targetUser.id}>** has been blacklisted from **${scriptName}**.\nAccess to this script only has been revoked.`;
          }

          if (myScripts.length === 1) {
            const msg = await applyBlacklist(myScripts[0].id, myScripts[0].name);
            return interaction.editReply({ content: msg }).catch(() => {});
          }

          // Private dropdown to pick which script
          const select = new StringSelectMenuBuilder()
            .setCustomId(`blacklist_pick:${targetUser.id}:${Buffer.from(reason).toString("base64url").slice(0, 60)}`)
            .setPlaceholder("Select a script to blacklist from...")
            .addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select which script to blacklist <@${targetUser.id}> from:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error("blacklist error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist user." }).catch(() => {});
        }
      }

      if (commandName === "blacklistrole") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        const isPrem = await checkPremium(interaction.user.id);
        if (!isPrem) {
          return interaction.reply(premiumRequiredReply("blacklistrole")).catch(() => {});
        }

        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const role = interaction.options.getRole("role");
          const reason = interaction.options.getString("reason") || "No reason provided";

          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) {
            return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});
          }

          if (myScripts.length === 1) {
            const scriptId = myScripts[0].id;
            const bl = readBlacklist();
            if (bl.some(b => b.type === "role" && String(b.roleId) === String(role.id))) {
              return interaction.editReply({ content: "❌ This role is already blacklisted!" }).catch(() => {});
            }
            bl.push({
              type: "role",
              roleId: String(role.id),
              scriptId: String(scriptId),
              reason,
              blacklistedBy: interaction.user.id,
              blacklistedAt: new Date().toISOString()
            });
            writeBlacklist(bl);
            return interaction.editReply({
              content: `🚫 **<@&${role.id}> has been blacklisted from script **${myScripts[0].name}**!**\nAll members with this role have been revoked from the script.`
            }).catch(() => {});
          }

          const select = new StringSelectMenuBuilder()
            .setCustomId(`blacklistrole_select:${role.id}:${reason}`.slice(0, 100))
            .setPlaceholder("Select a script...")
            .addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to blacklist role <@&${role.id}> from:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error("blacklistrole error:", err);
          return interaction.editReply({ content: "❌ Failed to blacklist role." }).catch(() => {});
        }
      }

      if (commandName === "unblacklist") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: false }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const targetRole = interaction.options.getRole("role");

          if (!targetUser && !targetRole) {
            return interaction.editReply({ content: "❌ Select a user or role to unblacklist!" }).catch(() => {});
          }

          if (targetRole) {
            const isPrem = await checkPremium(interaction.user.id);
            if (!isPrem) {
              return interaction.editReply({
                content: "❌ Unblacklisting **roles** is a Premium feature.\nYou can still unblacklist users on the Free plan.",
                components: [new ActionRowBuilder().addComponents(
                  new ButtonBuilder().setLabel("💎 Buy Premium").setStyle(ButtonStyle.Link).setURL(PREMIUM_INFO.discord)
                )]
              }).catch(() => {});
            }
          }

          const bl = readBlacklist();
          let removed = 0;

          if (targetUser) {
            const index = bl.findIndex(b => b.type !== "role" && String(b.userId) === String(targetUser.id));
            if (index !== -1) { bl.splice(index, 1); removed++; }
          }

          if (targetRole) {
            for (let i = bl.length - 1; i >= 0; i--) {
              if (bl[i].type === "role" && String(bl[i].roleId) === String(targetRole.id)) {
                bl.splice(i, 1);
                removed++;
              }
            }
          }

          if (removed === 0) {
            return interaction.editReply({ content: "❌ Nothing to unblacklist (user/role not found)." }).catch(() => {});
          }

          writeBlacklist(bl);

          const parts = [];
          if (targetUser) parts.push(`<@${targetUser.id}>`);
          if (targetRole) parts.push(`<@&${targetRole.id}>`);

          return interaction.editReply({
            content: `✅ ${parts.join(" & ")} has been unblacklisted!`
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to unblacklist." }).catch(() => {});
        }
      }

      if (commandName === "genkey") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const days = interaction.options.getInteger("days");
          const amount = interaction.options.getInteger("amount") || 1;
          if (amount > 50) return interaction.editReply({ content: "❌ Maximum 50 keys per generation." }).catch(() => {});

          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          if (myScripts.length === 1) {
            const scriptId = myScripts[0].id;
            const keys = readKeys();
            const generated = [];
            const expiry = days === 0 ? null : new Date(Date.now() + days * 86400000).toISOString();
            for (let i = 0; i < amount; i++) {
              const key = generateKey();
              keys.push({ key, hwid: null, userId: null, username: null, scriptId, redeemedAt: null, expiry, createdAt: new Date().toISOString(), createdBy: interaction.user.id });
              generated.push(key);
            }
            writeKeys(keys);
            return interaction.editReply({
              content: `✅ **${amount} key(s)** generated for **${myScripts[0].name}**!\n\n${generated.map(k => `\`${k}\``).join("\n")}`
            }).catch(() => {});
          }

          const select = new StringSelectMenuBuilder()
            .setCustomId(`genkey_select:${days}:${amount}:${interaction.user.id}`)
            .setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to generate ${amount} key(s) for:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to generate keys." }).catch(() => {});
        }
      }

      if (commandName === "revoke") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const key = interaction.options.getString("key");
          const targetUser = interaction.options.getUser("user");
          if (!key && !targetUser) return interaction.editReply({ content: "❌ Provide a key or user to revoke!" }).catch(() => {});

          const keys = readKeys();
          let removed = 0;

          if (key) {
            const newKeys = keys.filter(k => k.key !== key.toLowerCase().trim());
            removed = keys.length - newKeys.length;
            if (removed === 0) return interaction.editReply({ content: "❌ Key not found." }).catch(() => {});
            writeKeys(newKeys);
          } else {
            const newKeys = keys.filter(k => String(k.userId) !== String(targetUser.id));
            removed = keys.length - newKeys.length;
            writeKeys(newKeys);
          }

          return interaction.editReply({ content: `✅ Successfully revoked ${removed} key(s)!` }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to revoke." }).catch(() => {});
        }
      }

      if (commandName === "resethwid") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const keys = readKeys();
          const userKeys = keys.filter(k => String(k.userId) === String(targetUser.id));
          if (userKeys.length === 0) return interaction.editReply({ content: "❌ User doesn't have any key!" }).catch(() => {});

          let resetCount = 0;
          const updatedKeys = keys.map(k => {
            if (String(k.userId) === String(targetUser.id) && k.hwid) {
              resetCount++;
              return { ...k, hwid: null, lastHwidReset: new Date().toISOString() };
            }
            return k;
          });

          if (resetCount === 0) return interaction.editReply({ content: "ℹ️ No HWID is registered for this user." }).catch(() => {});
          writeKeys(updatedKeys);
          return interaction.editReply({ content: `✅ HWID has been reset for <@${targetUser.id}>! (${resetCount} key(s))` }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to reset HWID." }).catch(() => {});
        }
      }

      if (commandName === "listkeys") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const keys = readKeys();
          const myScripts = await getScriptsByOwner(interaction.user.id);
          const scriptMap = {};
          myScripts.forEach(s => { scriptMap[s.id] = s.name; });

          const myKeys = keys.filter(k => k.createdBy === interaction.user.id);
          if (myKeys.length === 0) return interaction.editReply({ content: "📭 You haven't generated any keys yet." }).catch(() => {});

          let list = "🔑 **YOUR GENERATED KEYS**\n\n";
          let used = 0, unused = 0;

          myKeys.sort((a, b) => (scriptMap[a.scriptId] || "").localeCompare(scriptMap[b.scriptId] || ""))
            .slice(0, 25).forEach(k => {
              const scriptName = scriptMap[k.scriptId] || "❓ Script deleted";
              if (k.userId) used++; else unused++;
              list += `**${scriptName}**\n`;
              list += `  • Key: \`${k.key}\`\n`;
              list += `  • Status: ${k.userId ? `✅ Used by <@${k.userId}>` : "⏳ Unused"}\n`;
              list += `  • HWID: ${k.hwid ? "🔒 Bound" : "🔓 Free"}\n`;
              list += `  • Expiry: ${k.expiry ? new Date(k.expiry).toLocaleDateString() : "♾️ Lifetime"}\n\n`;
            });

          list += `📊 **Total**: ${myKeys.length} | Used: ${used} | Unused: ${unused}`;
          if (list.length > 2000) list = list.slice(0, 1990) + "\n... (truncated)";

          return interaction.editReply({ content: list }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to list keys." }).catch(() => {});
        }
      }

      if (commandName === "userinfo") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const targetUser = interaction.options.getUser("user");
          const member = await interaction.guild.members.fetch(targetUser.id);
          const keys = readKeys();
          const userKeys = keys.filter(k => String(k.userId) === String(targetUser.id));
          const cfg = readConfig()[interaction.guildId] || {};
          const hasBuyerRole = member.roles.cache.some(r => {
            const buyerRoles = Object.values(cfg.buyerRoles || {});
            return buyerRoles.includes(r.id) || r.id === cfg.buyerRole;
          });

          const userIsPrem = await checkPremium(targetUser.id);

          const embed = new EmbedBuilder()
            .setTitle(`👤 User Info: ${targetUser.username}`)
            .setThumbnail(targetUser.displayAvatarURL())
            .setColor(0x22C55E)
            .addFields(
              { name: "📛 User", value: `<@${targetUser.id}>`, inline: true },
              { name: "🆔 ID", value: targetUser.id, inline: true },
              { name: "🚫 Blacklist", value: isBlacklisted(targetUser.id) ? "❌ Yes" : "✅ No", inline: true },
              { name: "👑 Premium", value: userIsPrem ? "✅ Yes" : "🆓 Free", inline: true },
              { name: "🎭 Buyer Role", value: hasBuyerRole ? "✅ Has" : "❌ Doesn't have", inline: true },
              { name: "🔑 Key Count", value: String(userKeys.length), inline: true },
              { name: "🖥️ HWID", value: userKeys.some(k => k.hwid) ? "🔒 Bound" : "🔓 Not bound", inline: true }
            )
            .setFooter({ text: "Kyperum" })
            .setTimestamp();

          return interaction.editReply({ embeds: [embed] }).catch(() => {});
        } catch {
          return interaction.editReply({ content: "❌ Failed to get user info." }).catch(() => {});
        }
      }
    }

  } catch (err) {
    console.error("❌ Unhandled interaction error:", err);
    try {
      if (interaction.deferred) await interaction.editReply({ content: "❌ An error occurred. Please try again later." });
      else if (!interaction.replied) await interaction.reply({ content: "❌ An error occurred. Please try again later.", ephemeral: true });
    } catch {}
  }
}

process.on("unhandledRejection", (error) => {
  console.error("❌ Unhandled rejection:", error);
});

// ==================== START SINGLE BOT ====================
async function startBot() {
  console.log("🚀 Starting one Discord bot...");
  console.log(`📦 Loading shared data from server (PostgreSQL)...`);
  await initStoreFromServer();
  // Soft refresh cache periodically (does not wipe — only replaces after successful pull)
  setInterval(async () => {
    if (!storeHydrated) {
      await initStoreFromServer();
      return;
    }
    try {
      for (const name of ["keys", "botconfig", "blacklist", "premium", "hwid_cooldowns"]) {
        const data = await pullStore(name);
        if (name === "keys" && Array.isArray(data)) {
          storeCache.keys = data.map((k) => ({
            ...k,
            key: String(k.key || "").toLowerCase().trim(),
            scriptId: k.scriptId != null ? String(k.scriptId) : k.scriptId,
            userId: k.userId != null ? String(k.userId) : k.userId,
          }));
        } else if (data != null) {
          storeCache[name] = data;
        }
      }
    } catch (e) {
      console.warn("Periodic store refresh failed:", e.message);
    }
  }, 5 * 60 * 1000);

  const botConfig = BOT_CONFIG;
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
  });
  clients.push(client);
  attachClientHandlers(client, botConfig);

  client.login(botConfig.token).catch(err => {
    console.error(`❌ [${botConfig.name}] Login failed:`, err.message);
  });
}

startBot();
