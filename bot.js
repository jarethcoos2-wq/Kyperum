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
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  PermissionFlagsBits,
  ChannelType,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder
} = require("discord.js");

const fs = require("fs");
const path = require("path");
const axios = require("axios");

// ==================== SINGLE BOT CONFIG ====================
// Kyperum intentionally runs one Discord bot instance only.
const BOTS = [];
if (process.env.BOT_TOKEN || process.env.BOT_TOKEN_1) {
  BOTS.push({
    id: "1",
    name: "Kyperum Bot",
    token: process.env.BOT_TOKEN || process.env.BOT_TOKEN_1,
    clientId: process.env.DISCORD_CLIENT_ID || process.env.DISCORD_CLIENT_ID_1 || "1545625902585487370"
  });
}
if (BOTS.length === 0) {
  console.error("❌ FATAL: Set BOT_TOKEN (or BOT_TOKEN_1) for the single Discord bot!");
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
console.log("🚀 Single-bot mode: one Discord bot will be started");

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

function applyGuildAppearance(embed, guildId) {
  if (!embed || !guildId) return embed;
  const appearance = readConfig()[String(guildId)]?.appearance;
  if (!appearance || typeof appearance !== "object") return embed;

  const name = String(appearance.name || "").trim().slice(0, 80);
  let iconURL = "";
  try {
    const url = new URL(String(appearance.avatarUrl || ""));
    if (url.protocol === "https:") iconURL = url.toString();
  } catch {}
  if (name || iconURL) {
    const author = { name: name || "Kyperum" };
    if (iconURL) author.iconURL = iconURL;
    if (typeof embed.setAuthor === "function") embed.setAuthor(author);
    else embed.author = author;
  }

  const descriptionOwnerId = String(appearance.descriptionOwnerId || "");
  const description = String(appearance.description || "").trim().slice(0, 500);
  if (description && descriptionOwnerId && isUltraLocal(descriptionOwnerId)) {
    const fields = embed.data?.fields || embed.fields || [];
    if (!fields.some(field => field.name === "Server description") && fields.length < 25) {
      if (typeof embed.addFields === "function") embed.addFields({ name: "Server description", value: description });
      else embed.fields = [...fields, { name: "Server description", value: description }];
    }
  }
  return embed;
}

function brandInteractionEmbeds(interaction) {
  const guildId = interaction?.guildId;
  if (!guildId) return;
  for (const method of ["reply", "editReply", "followUp", "update"]) {
    const original = interaction[method];
    if (typeof original !== "function") continue;
    interaction[method] = function(options, ...args) {
      if (options && typeof options === "object" && Array.isArray(options.embeds)) {
        options = { ...options, embeds: options.embeds.map(embed => applyGuildAppearance(embed, guildId)) };
      }
      return original.call(this, options, ...args);
    };
  }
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
    .setTitle("⚡ Ultra Premium Feature")
    .setDescription(
      `The command \`/${commandName}\` is only available for **Kyperum Ultra Premium** users.\n\n` +
      `**Why upgrade to Ultra?**\n` +
      `• 📜 **10 scripts** (Free: 2)\n` +
      `• 🎛️ \`/panel\` — up to **10 panels** (Free: 3 · Ultra: unlimited)\n` +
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
    .setColor(0xFFD700)
    .setFooter({ text: "Kyperum 👑" });

  if (extraNote) embed.addFields({ name: "ℹ️ Note", value: extraNote });

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setLabel("⚡ Buy Ultra Premium")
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

function findPanelForScriptInGuild(guildId, scriptId) {
  const sid = String(scriptId);
  const g = readConfig()[String(guildId)] || {};
  const panel = g.panels && g.panels[sid];
  if (panel && panel.channelId) {
    return { guildId: String(guildId), scriptId: sid, channelId: String(panel.channelId) };
  }
  if (String(g.panelScriptId || "") === sid && g.panelChannelId) {
    return { guildId: String(guildId), scriptId: sid, channelId: String(g.panelChannelId) };
  }
  return null;
}

/** Does this script have a panel set up anywhere? */
function scriptHasPanel(scriptId) {
  return !!findPanelForScript(scriptId);
}

/** Save / update a panel for a script in a guild */
function savePanel(guildId, scriptId, channelId, ownerId) {
  const cfg = readConfig();
  if (!cfg[guildId]) cfg[guildId] = {};
  if (!cfg[guildId].panels) cfg[guildId].panels = {};
  cfg[guildId].panels[scriptId] = {
    channelId: String(channelId),
    ownerId: String(ownerId),
    updatedAt: new Date().toISOString()
  };
  // Keep legacy fields in sync with the latest panel (backwards compatible)
  cfg[guildId].panelScriptId = String(scriptId);
  cfg[guildId].panelChannelId = String(channelId);
  cfg[guildId].panelOwnerId = String(ownerId);
  writeConfig(cfg);
}

function describeAxiosError(err) {
  if (err.response) return `HTTP ${err.response.status} — ${JSON.stringify(err.response.data)}`;
  if (err.request) return `No response from server: ${err.code || err.message}`;
  return err.message;
}

function cookieGameFailureMessage(err) {
  const code = String(err?.code ?? err?.rawError?.code ?? err?.status ?? "");
  if (code === "50013") {
    return "❌ Discord rechazó el envío (50013: Missing Permissions). Revisa los permisos del bot Kyperum en este canal; los permisos de quien ejecuta el comando son independientes.";
  }
  if (code === "50001") {
    return "❌ Discord denegó el acceso al canal (50001: Missing Access). Comprueba que Kyperum vea este canal y que no sea un hilo privado al que el bot no pertenece.";
  }
  const detail = String(err?.message || err?.name || "Error desconocido").replace(/\s+/g, " ").slice(0, 180);
  return `❌ No se pudo crear el Cookie Game. Error${code ? ` ${code}` : ""}: ${detail}.`;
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
    const max = premium ? 10 : 3;
    return { count, max, premium, remaining: Math.max(0, max - count), canCreate: count < max, replacing: false };
  }
}

// ==================== TEMP DATA ====================
const panelTempData = new Map();
const buyerRoleTempData = new Map();
const freeModeTempData = new Map();
const cooldownTempData = new Map();
const resetHwidUserTempData = new Map();
const cookieGames = new Map();

// ==================== SINGLE CLIENT ====================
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
    hasPermission, getScriptsByOwner, fetchScriptById, getGuildPanelScript, findPanelForScriptInGuild,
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
      .toJSON(),
    new SlashCommandBuilder()
      .setName("unwhitelist")
      .setDescription("Remove a user's access to one of your scripts")
      .addUserOption(o => o.setName("user").setDescription("User to remove access from").setRequired(true))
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
    const panelInfo = findPanelForScriptInGuild(interaction.guildId, scriptId);
    if (!panelInfo || !panelInfo.channelId) {
      return `❌ **${scriptInfo.name}** has no panel yet.\nRun \`/panel\` for this script first before whitelisting.`;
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
        userId: String(targetId), username, scriptId, guildId: String(interaction.guildId), source: "whitelist",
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
        userId: String(member.id), username: member.user.username, scriptId, guildId: String(interaction.guildId), source: "whitelist",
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
          .setColor(plan === "ultra" ? 0xA855F7 : 0xFFD700)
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
        candidates = candidates.filter(s => findPanelForScriptInGuild(interaction.guildId, s.id));

        if (candidates.length === 0) {
          // Maybe staff using panel on this server only
          const panel = getGuildPanelScript(interaction.guildId);
          if (panel?.scriptId && findPanelForScriptInGuild(interaction.guildId, panel.scriptId)) {
            const info = await fetchScriptById(panel.scriptId);
            if (info) candidates = [info];
          }
        }

        if (candidates.length === 0) {
          await interaction.editReply({
            content: "❌ No scripts with a panel found.\nUpload a script on the website, then run `/panel` for it before using `/whitelist`."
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

      // ---------- /unwhitelist ----------
      if (interaction.isChatInputCommand() && interaction.commandName === "unwhitelist") {
        if (!interaction.guild || !hasPermission(interaction.member, interaction.guildId)) {
          await interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
          return true;
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});

        const targetUser = interaction.options.getUser("user", true);
        let candidates = (await getScriptsByOwner(interaction.user.id)).filter(s => findPanelForScriptInGuild(interaction.guildId, s.id));
        if (candidates.length === 0) {
          const panel = getGuildPanelScript(interaction.guildId);
          if (panel?.scriptId && findPanelForScriptInGuild(interaction.guildId, panel.scriptId)) {
            const info = await fetchScriptById(panel.scriptId);
            if (info) candidates = [info];
          }
        }
        if (candidates.length === 0) {
          await interaction.editReply({
            content: "❌ No scripts with a panel found. Set up a panel before using `/unwhitelist`."
          }).catch(() => {});
          return true;
        }

        const select = new StringSelectMenuBuilder()
          .setCustomId(`unwhitelist_pick:${interaction.user.id}:${targetUser.id}`)
          .setPlaceholder("Select the script...")
          .addOptions(scriptOptions(candidates));
        await interaction.editReply({
          content: `Select the script from which <@${targetUser.id}> should lose access:`,
          components: [new ActionRowBuilder().addComponents(select)],
          allowedMentions: { parse: [] }
        }).catch(() => {});
        return true;
      }

      // ---------- /unwhitelist script picker ----------
      if (interaction.isStringSelectMenu() && interaction.customId.startsWith("unwhitelist_pick:")) {
        await interaction.deferUpdate().catch(() => {});
        if (!interaction.guild || !hasPermission(interaction.member, interaction.guildId)) {
          await interaction.editReply({ content: "❌ No permission.", components: [] }).catch(() => {});
          return true;
        }

        const [, invokerId, targetUserId] = interaction.customId.split(":");
        if (String(interaction.user.id) !== String(invokerId)) {
          await interaction.editReply({ content: "❌ This selector belongs to another user. Run `/unwhitelist` yourself.", components: [] }).catch(() => {});
          return true;
        }
        const scriptId = interaction.values[0];
        let allowedScripts = (await getScriptsByOwner(invokerId)).filter(s => findPanelForScriptInGuild(interaction.guildId, s.id));
        if (allowedScripts.length === 0) {
          const panel = getGuildPanelScript(interaction.guildId);
          if (panel?.scriptId && findPanelForScriptInGuild(interaction.guildId, panel.scriptId)) {
            const info = await fetchScriptById(panel.scriptId);
            if (info) allowedScripts = [info];
          }
        }
        const script = allowedScripts.find(s => String(s.id) === String(scriptId));
        if (!script) {
          await interaction.editReply({ content: "❌ Script not found or not permitted.", components: [] }).catch(() => {});
          return true;
        }

        const keys = readKeys();
        const remainingKeys = keys.filter(k =>
          !(String(k.userId) === String(targetUserId) && String(k.scriptId) === String(scriptId)
            && String(k.guildId || "") === String(interaction.guildId))
        );
        const removed = keys.length - remainingKeys.length;
        if (removed > 0) writeKeys(remainingKeys);

        if (removed > 0) {
          const embed = new EmbedBuilder()
            .setTitle("🚫 Whitelist")
            .setDescription(`<@${targetUserId}> removed from the script **${script.name}**`)
            .setColor(0xE74C3C);
          await interaction.editReply({ embeds: [embed], content: "", components: [], allowedMentions: { parse: [] } }).catch(() => {});
        } else {
          await interaction.editReply({
            content: `<@${targetUserId}> had no access keys for **${script.name}**.`,
            components: [],
            allowedMentions: { parse: [] }
          }).catch(() => {});
        }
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

        if (!findPanelForScriptInGuild(interaction.guildId, scriptId)) {
          await interaction.editReply({
            content: "❌ That script has no panel. Run `/panel` for it first.",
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
      console.error("❌ kyperum-extras error:", err);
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
  hasPermission, getScriptsByOwner, fetchScriptById, getGuildPanelScript, findPanelForScriptInGuild,
  generateKey, parseDuration, formatDuration, describeAxiosError
});

const commands = [
  new SlashCommandBuilder()
    .setName("panel")
    .setDescription("Setup panel embed with script selection (Free: 3 · Premium: 10 · Ultra: unlimited)")
    .addStringOption(o => o.setName("title").setDescription("Title").setRequired(true))
    .addStringOption(o => o.setName("description").setDescription("Description").setRequired(true)),

  new SlashCommandBuilder()
    .setName("whitelistrole")
    .setDescription("Set admin role")
    .addRoleOption(o => o.setName("role").setDescription("Role").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("rolebuyer")
    .setDescription("Set buyer role for specific script")
    .addRoleOption(o => o.setName("role").setDescription("Role").setRequired(true))
    .setDefaultMemberPermissions(PermissionFlagsBits.Administrator),

  new SlashCommandBuilder()
    .setName("generate-key")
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
    .setDescription("Blacklist a role from using scripts")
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
    .setDescription("[ULTRA PREMIUM] Enable or disable free mode for a script"),

  new SlashCommandBuilder()
    .setName("resethwid")
    .setDescription("Reset HWID for user")
    .addUserOption(o => o.setName("user").setDescription("User").setRequired(true)),

  new SlashCommandBuilder()
    .setName("resethwiduser")
    .setDescription("[ULTRA PREMIUM] Reset HWID for a specific user on a specific script")
    .addUserOption(o => o.setName("user").setDescription("Target user").setRequired(true)),

  new SlashCommandBuilder()
    .setName("cooldownhwid")
    .setDescription("[ULTRA PREMIUM] Set custom HWID reset cooldown for a script")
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
    .setDescription("Start Cookie Game by selecting one of your scripts")
    .addStringOption(o =>
      o.setName("duration")
        .setDescription("Winner access: 1m, 1h, 1d, 1mo, 1y (optional = permanent)")
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName("dropkey")
    .setDescription("Start a timed key drop for one of your scripts")
    .addStringOption(o =>
      o.setName("duration")
        .setDescription("Access duration: 1m, 1h, 1d, 1mo, 1y (optional = permanent)")
        .setRequired(false)
    ),

  new SlashCommandBuilder()
    .setName("logs")
    .setDescription("Create #kyperum-registro for script execution logs"),
].map(c => c.toJSON());

commands.push(...extras.commands);
const commandsToRegister = commands.filter(command => !["premiumwhitelist", "keypremium"].includes(command.name));

// ==================== ATTACH HANDLERS TO A CLIENT ====================
function attachClientHandlers(client, botConfig) {
  client.once("ready", async () => {
    const rest = new REST({ version: "10" }).setToken(botConfig.token);
    try {
      await rest.put(Routes.applicationCommands(botConfig.clientId), { body: commandsToRegister });
      console.log(`👑 [${botConfig.name}] Bot ready: ${client.user.tag}`);
      console.log(`🔗 API_BASE: ${CONFIG.apiBase}`);
      console.log(`💎 Premium: ${PREMIUM_INFO.priceIDR} / ${PREMIUM_INFO.priceUSD}`);
      console.log(`📢 Discord: ${PREMIUM_INFO.discord}`);
      console.log(`🔐 Owner ID: ${OWNER_ID}`);
      console.log(`🆔 Client ID: ${botConfig.clientId}`);
      await updateGuildsList(client, botConfig);
      setInterval(() => updateGuildsList(client, botConfig), 60 * 1000);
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
    await updateGuildsList(client, botConfig);
  });

  // Attach shared interaction handler
  client.on("interactionCreate", handleInteraction);
}

// ==================== PANEL EMBED ====================
async function sendPanelEmbed(channel, title, description, scriptId, scriptName, ownerId, guildId) {
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(description)
    .setColor(0x2ECC71)
    .setFooter({ text: `Kyperum 👑 • ${scriptName}` })
    .setTimestamp();
  applyGuildAppearance(embed, guildId);

  const row1 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId("redeem_key").setLabel("Redeem Key").setEmoji("🔑").setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(`get_script:${ownerId}:${scriptId}`).setLabel("Get Script").setEmoji("📜").setStyle(ButtonStyle.Primary)
  );
  const row2 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`get_role:${scriptId}`).setLabel("Get Role").setEmoji("👤").setStyle(ButtonStyle.Primary),
    new ButtonBuilder().setCustomId(`reset_hwid:${scriptId}`).setLabel("Reset HWID").setEmoji("⚙️").setStyle(ButtonStyle.Secondary)
  );
  const row3 = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`get_stats:${scriptId}`).setLabel("Stats").setEmoji("📊").setStyle(ButtonStyle.Secondary)
  );

  await channel.send({ embeds: [embed], components: [row1, row2, row3] });
  savePanel(guildId, scriptId, channel.id, ownerId);
}

async function restrictedAccessReply(interaction, ownerId, expired = false, foreignGuildKey = false) {
  const panelTitle = interaction.message?.embeds?.[0]?.title || interaction.guild?.name || "Kyperum Panel";
  const title = `Restricted access · ${panelTitle}`.slice(0, 256);
  const description = [
    foreignGuildKey
      ? "🔑 **This key belongs to a different Discord server.** Use the panel where the key was generated."
      : expired ? "🔑 **Your key has expired.** Redeem a valid key below." : "🔑 **You have a key?** Redeem it using the button below.",
    "📋 **You are on the whitelist?** Use **Get Script** in this panel to receive your loader.",
    `❓ **No access?** Ask the creator <@${String(ownerId || "")}>.`,
  ].join("\n\n");
  const embed = new EmbedBuilder()
    .setTitle(title)
    .setDescription(description)
    .setColor(0xE74C3C)
    .setFooter({ text: "Kyperum • Restricted access" });
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId("redeem_key")
      .setLabel("Redeem Key")
      .setEmoji("🔑")
      .setStyle(ButtonStyle.Success)
  );
  return interaction.editReply({ embeds: [embed], components: [row], allowedMentions: { parse: [] } }).catch(() => {});
}

// ==================== SMALL UI HELPER ====================
function scriptSelectOptions(scripts) {
  return [...scripts].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 25).map(s =>
    new StringSelectMenuOptionBuilder()
      .setLabel(s.name.length > 50 ? s.name.slice(0, 47) + "..." : s.name)
      .setValue(s.id)
  );
}

function buildCookieGameScriptPicker(scripts, page, durationMs) {
  const sortedScripts = [...scripts].sort((a, b) => a.name.localeCompare(b.name));
  const totalPages = Math.max(1, Math.ceil(sortedScripts.length / 25));
  const currentPage = Math.min(Math.max(Number(page) || 0, 0), totalPages - 1);
  const pageScripts = sortedScripts.slice(currentPage * 25, (currentPage + 1) * 25);
  const durationValue = durationMs || 0;
  const select = new StringSelectMenuBuilder()
    .setCustomId(`cookiegame_select:${durationValue}`)
    .setPlaceholder("Selecciona uno de tus scripts...")
    .addOptions(scriptSelectOptions(pageScripts));
  const components = [new ActionRowBuilder().addComponents(select)];

  if (totalPages > 1) {
    components.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`cookiegame_page:${Math.max(0, currentPage - 1)}:${durationValue}`)
        .setLabel("⬅️ Anterior")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(currentPage === 0),
      new ButtonBuilder()
        .setCustomId(`cookiegame_page:${Math.min(totalPages - 1, currentPage + 1)}:${durationValue}`)
        .setLabel("Siguiente ➡️")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(currentPage >= totalPages - 1)
    ));
  }

  return {
    content: `🍪 Selecciona cuál de tus scripts quieres usar en este Cookie Game${totalPages > 1 ? ` (página ${currentPage + 1} de ${totalPages})` : ""}:`,
    components
  };
}

function buildDropKeyScriptPicker(scripts, page, durationMs) {
  const sortedScripts = [...scripts].sort((a, b) => a.name.localeCompare(b.name));
  const totalPages = Math.max(1, Math.ceil(sortedScripts.length / 25));
  const currentPage = Math.min(Math.max(Number(page) || 0, 0), totalPages - 1);
  const pageScripts = sortedScripts.slice(currentPage * 25, (currentPage + 1) * 25);
  const durationValue = durationMs || 0;
  const select = new StringSelectMenuBuilder()
    .setCustomId(`dropkey_select:${durationValue}`)
    .setPlaceholder("Selecciona uno de tus scripts...")
    .addOptions(scriptSelectOptions(pageScripts));
  const components = [new ActionRowBuilder().addComponents(select)];

  if (totalPages > 1) {
    components.push(new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(`dropkey_page:${Math.max(0, currentPage - 1)}:${durationValue}`)
        .setLabel("⬅️ Anterior")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(currentPage === 0),
      new ButtonBuilder()
        .setCustomId(`dropkey_page:${Math.min(totalPages - 1, currentPage + 1)}:${durationValue}`)
        .setLabel("Siguiente ➡️")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(currentPage >= totalPages - 1)
    ));
  }

  return {
    content: `🔑 Selecciona cuál de tus scripts recibirá la key${totalPages > 1 ? ` (página ${currentPage + 1} de ${totalPages})` : ""}:`,
    components
  };
}

async function getOrCreateLogChannel(guild) {
  const existing = guild.channels.cache.find(c => c.type === ChannelType.GuildText && c.name === "kyperum-registro");
  if (existing) return existing;
  return guild.channels.create({
    name: "kyperum-registro",
    type: ChannelType.GuildText,
    reason: "Kyperum execution log channel"
  });
}

function parseCookieDuration(input) {
  const raw = String(input || "").trim().toLowerCase();
  if (!raw) return null;
  const match = raw.match(/^(\d+)\s*(mo|m|h|d|y)$/);
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isSafeInteger(value) || value < 1) return undefined;
  const unitMs = { m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000, mo: 30 * 24 * 60 * 60 * 1000, y: 365 * 24 * 60 * 60 * 1000 };
  return value * unitMs[match[2]];
}

function formatCookieDuration(durationMs) {
  if (!durationMs) return "permanent";
  const units = [[365 * 24 * 60 * 60 * 1000, "year(s)"], [30 * 24 * 60 * 60 * 1000, "month(s)"], [24 * 60 * 60 * 1000, "day(s)"], [60 * 60 * 1000, "hour(s)"], [60 * 1000, "minute(s)"]];
  const unit = units.find(([ms]) => durationMs % ms === 0) || units[units.length - 1];
  return `${Math.round(durationMs / unit[0])} ${unit[1]}`;
}

async function runDropKeyCountdown(channel, script, ownerId, durationMs, panelInfo) {
  let keySaved = false;
  try {
    for (let remaining = 10; remaining >= 1; remaining -= 1) {
      await channel.send({ content: String(remaining), allowedMentions: { parse: [] } });
      if (remaining > 1) await new Promise(resolve => setTimeout(resolve, 1000));
    }
    await new Promise(resolve => setTimeout(resolve, 1000));

    const keys = readKeys();
    let key;
    do { key = generateKey(); }
    while (keys.some(entry => String(entry.key || "").toLowerCase() === key));

    const dropTime = new Date();
    const createdAt = dropTime.toISOString();
    const expiry = durationMs === null ? null : new Date(dropTime.getTime() + durationMs).toISOString();
    keys.push({
      key,
      hwid: null,
      userId: null,
      username: null,
      scriptId: String(script.id),
      guildId: String(panelInfo.guildId),
      redeemedAt: null,
      expiry,
      createdAt,
      createdBy: String(ownerId),
      source: "dropkey"
    });
    await writeKeys(keys);
    keySaved = true;

    const durationText = durationMs === null ? "permanente" : formatCookieDuration(durationMs);
    const result = `# GOOO!!\n\n🔑 Key para **${script.name}**: \`${key}\`\n\nAcceso: **${durationText}**, desde este momento.\nCanjéala con **Redeem Key** en el panel <#${panelInfo.channelId}>. La primera persona que la canjee obtiene el acceso; solo se usa una vez.`;
    await channel.send({ content: result, allowedMentions: { parse: [] } });
  } catch (err) {
    console.error(`❌ dropkey countdown failed: ${describeAxiosError(err)}`);
    const failure = keySaved
      ? "❌ La key se generó, pero no se pudo publicar. Contacta al administrador del servidor."
      : "❌ No se pudo completar el drop de key. No se publicó ninguna key.";
    await channel.send({ content: failure, allowedMentions: { parse: [] } }).catch(() => {});
  }
}

async function createDropKeyFromInteraction(interaction, script, durationMs) {
  const panelInfo = findPanelForScriptInGuild(interaction.guildId, script.id);
  if (!panelInfo) {
    return interaction.editReply({
      content: `❌ **${script.name}** todavía no tiene un panel en este servidor. Ejecuta \`/panel\` para crear uno antes de iniciar el drop.`,
      components: []
    }).catch(() => {});
  }

  let channel = interaction.channel;
  if (!channel || typeof channel.send !== "function") {
    if (!interaction.channelId) throw new Error("No se pudo resolver el canal de la interacción.");
    channel = await interaction.client.channels.fetch(interaction.channelId);
  }
  if (!channel || typeof channel.send !== "function") throw new Error("El canal de la interacción no admite mensajes.");

  await channel.send({ content: "# KEY DROP !!", allowedMentions: { parse: [] } });
  await interaction.editReply({ content: `✅ Drop de key iniciado para **${script.name}** en <#${channel.id}>.`, components: [] }).catch(() => {});
  void runDropKeyCountdown(channel, script, interaction.user.id, durationMs, panelInfo);
}

async function startCookieGame(channel, script, ownerId, durationMs, panelInfo) {
  const embed = new EmbedBuilder()
    .setTitle("🍪 Cookie Game")
    .setDescription(`**(10-0) una cuenta regresiva**\n**Click the cookie first for win (${script.name})**`)
    .setColor(0x2ECC71)
    .setFooter({ text: `Kyperum • ${script.name}` });
  applyGuildAppearance(embed, channel.guildId);
  const message = await channel.send({ embeds: [embed] });
  const game = { messageId: message.id, channelId: channel.id, panelChannelId: String(panelInfo.channelId), guildId: String(panelInfo.guildId), scriptId: String(script.id), scriptName: script.name, ownerId: String(ownerId), durationMs: durationMs || null, ready: false, claiming: false, winner: null };
  cookieGames.set(message.id, game);

  let remaining = 10;
  const timer = setInterval(async () => {
    remaining -= 1;
    if (!cookieGames.has(message.id)) return clearInterval(timer);
    if (remaining > 0) {
      const countdownEmbed = new EmbedBuilder().setTitle("🍪 Cookie Game").setDescription(`**(${remaining}-0) una cuenta regresiva**\n**Click the cookie first for win (${script.name})**`).setColor(0x2ECC71).setFooter({ text: `Kyperum • ${script.name}` });
      applyGuildAppearance(countdownEmbed, channel.guildId);
      await message.edit({ embeds: [countdownEmbed] }).catch(() => {});
      return;
    }
    clearInterval(timer);
    game.ready = true;
    const readyEmbed = new EmbedBuilder().setTitle("🍪 Cookie Game").setDescription(`**Click the cookie first for win (${script.name})**`).setColor(0x2ECC71).setFooter({ text: `Kyperum • ${script.name}` });
    applyGuildAppearance(readyEmbed, channel.guildId);
    await message.edit({
      embeds: [readyEmbed],
      components: [new ActionRowBuilder().addComponents(new ButtonBuilder().setCustomId(`cookiegame:${message.id}`).setLabel("🍪").setEmoji("🍪").setStyle(ButtonStyle.Success))]
    }).catch(() => {});
  }, 1000);
  return message;
}

async function handleCookieGameClick(interaction) {
  await interaction.deferReply({ ephemeral: true }).catch(() => {});
  const messageId = String(interaction.customId || "").split(":")[1];
  const game = cookieGames.get(messageId);
  if (!game) return interaction.editReply({ content: "❌ This Cookie Game is no longer active." }).catch(() => {});
  if (!game.ready) return interaction.editReply({ content: "⏳ Wait until the countdown finishes." }).catch(() => {});
  if (game.claiming || game.winner) return interaction.editReply({ content: `🔒 The cookie is already locked. Winner: <@${game.winner}>.` }).catch(() => {});
  game.claiming = true;

  try {
    const keys = readKeys();
    let awardKey;
    do { awardKey = generateKey(); }
    while (keys.some(entry => String(entry.key || "").toLowerCase() === awardKey));
    const createdAt = new Date().toISOString();
    const expiry = game.durationMs === null ? null : new Date(Date.now() + game.durationMs).toISOString();
    keys.push({
      key: awardKey,
      hwid: null,
      userId: String(interaction.user.id),
      username: String(interaction.user.username || "Unknown"),
      scriptId: String(game.scriptId),
      guildId: String(game.guildId),
      redeemedAt: createdAt,
      expiry,
      createdAt,
      createdBy: String(game.ownerId),
      source: "cookiegame"
    });
    await writeKeys(keys);
    game.winner = interaction.user.id;
    cookieGames.delete(messageId);

    const channel = await interaction.client.channels.fetch(game.channelId).catch(() => null);
    if (channel) {
      const resultEmbed = new EmbedBuilder().setTitle("🍪 Cookie Game").setDescription(`**${interaction.user.username} ganó ${game.scriptName}**`).setColor(0x2ECC71).setFooter({ text: `Acceso: ${formatCookieDuration(game.durationMs)}` });
      applyGuildAppearance(resultEmbed, interaction.guildId);
      await channel.messages.edit(messageId, {
        embeds: [resultEmbed],
        components: []
      }).catch(() => {});
    }

    return interaction.editReply({
      content: `🏆 Ganaste **${game.scriptName}**.\nAcceso: **${formatCookieDuration(game.durationMs)}**\n\n✅ Tu acceso quedó vinculado únicamente a este script. Abre el panel existente en <#${game.panelChannelId}> y usa sus botones. No se creó un loader aparte.`
    }).catch(() => {});
  } catch (err) {
    game.claiming = false;
    console.error(`❌ Cookie Game grant failed: ${describeAxiosError(err)}`);
    return interaction.editReply({ content: "❌ No se pudo conceder el acceso. Inténtalo otra vez." }).catch(() => {});
  }
}

async function createCookieGameFromInteraction(interaction, script, durationMs) {
  const panelInfo = findPanelForScriptInGuild(interaction.guildId, script.id);
  if (!panelInfo) {
    return interaction.editReply({ content: `❌ **${script.name}** todavía no tiene un panel en este servidor. Ejecuta `/panel` para este script antes de crear el Cookie Game.` }).catch(() => {});
  }
  let channel = interaction.channel;
  if (!channel || typeof channel.send !== "function") {
    if (!interaction.channelId) throw new Error("No se pudo resolver el canal de la interacción.");
    channel = await interaction.client.channels.fetch(interaction.channelId);
  }
  if (!channel || typeof channel.send !== "function") {
    throw new Error("El canal de la interacción no admite mensajes.");
  }
  const message = await startCookieGame(channel, script, interaction.user.id, durationMs, panelInfo);
  return interaction.editReply({ content: `✅ Cookie Game creado para **${script.name}**. La cuenta regresiva comenzó en el canal.` }).catch(() => {});
}

// ==================== INTERACTION HANDLER ====================
// Shared interaction handler (akan di-attach ke setiap bot)
async function handleInteraction(interaction) {
  brandInteractionEmbeds(interaction);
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

    if (interaction.isButton() && String(interaction.customId || "").startsWith("cookiegame_page:")) {
      await interaction.deferUpdate().catch(() => {});
      try {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.editReply({ content: "❌ No tienes permiso.", components: [] }).catch(() => {});
        }
        const [, pageRaw, durationRaw] = interaction.customId.split(":");
        const myScripts = await getScriptsByOwner(interaction.user.id);
        if (myScripts.length === 0) {
          return interaction.editReply({ content: "❌ No tienes scripts creados para seleccionar.", components: [] }).catch(() => {});
        }
        return interaction.editReply(buildCookieGameScriptPicker(myScripts, Number(pageRaw), Number(durationRaw) || null)).catch(() => {});
      } catch (err) {
        console.error(`❌ cookiegame page failed: ${describeAxiosError(err)}`);
        return interaction.editReply({ content: "❌ No se pudo cargar la lista de scripts. Inténtalo de nuevo.", components: [] }).catch(() => {});
      }
    }

    if (interaction.isButton() && String(interaction.customId || "").startsWith("dropkey_page:")) {
      await interaction.deferUpdate().catch(() => {});
      try {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.editReply({ content: "❌ No tienes permiso.", components: [] }).catch(() => {});
        }
        const [, pageRaw, durationRaw] = interaction.customId.split(":");
        const myScripts = await getScriptsByOwner(interaction.user.id);
        if (myScripts.length === 0) {
          return interaction.editReply({ content: "❌ No tienes scripts creados para seleccionar.", components: [] }).catch(() => {});
        }
        return interaction.editReply(buildDropKeyScriptPicker(myScripts, Number(pageRaw), Number(durationRaw) || null)).catch(() => {});
      } catch (err) {
        console.error(`❌ dropkey page failed: ${describeAxiosError(err)}`);
        return interaction.editReply({ content: "❌ No se pudo cargar la lista de scripts. Inténtalo de nuevo.", components: [] }).catch(() => {});
      }
    }

    if (interaction.isButton() && String(interaction.customId || "").startsWith("cookiegame:")) {
      return handleCookieGameClick(interaction);
    }

    if ((interaction.isButton() || interaction.isModalSubmit() || interaction.isStringSelectMenu()) && interaction.guild) {
      let sid = null;
      const cid = interaction.customId || "";
      if (cid.startsWith("get_script:")) sid = cid.split(":")[2] || null;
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
            const loaderCode = `loadstring(game:HttpGet("${CONFIG.apiBase}/api/loader/${scriptId}.lua?guildId=${interaction.guildId}"))()`;
            return interaction.editReply({ content: `\`\`\`lua\n${loaderCode}\n\`\`\`` }).catch(() => {});
          }

          const keys = readKeys();
          const matchingKeys = keys.filter(k =>
            String(k.userId) === String(interaction.user.id) && String(k.scriptId) === String(scriptId)
          );
          const currentGuildKeys = matchingKeys.filter(k => !k.guildId || String(k.guildId) === String(interaction.guildId));
          const foreignGuildKey = matchingKeys.some(k => k.guildId && String(k.guildId) !== String(interaction.guildId));
          const now = Date.now();
          const activeKeys = currentGuildKeys.filter(k => !k.expiry || new Date(k.expiry).getTime() >= now);
          const validKey = activeKeys.find(k => k.source === "cookiegame") || activeKeys[0];

          if (!validKey) {
            return restrictedAccessReply(interaction, parts[1], currentGuildKeys.length > 0, foreignGuildKey);
          }

          if (!validKey.guildId) {
            validKey.guildId = String(interaction.guildId);
            writeKeys(keys);
          }
          const loaderCode = `script_key = "${validKey.key}"\nloadstring(game:HttpGet("${CONFIG.apiBase}/api/loader/${validKey.scriptId}.lua?guildId=${interaction.guildId}"))()`;
          return interaction.editReply({ content: `\`\`\`lua\n${loaderCode}\n\`\`\`` }).catch(() => {});
        } catch (err) {
          console.error("Get script error:", err);
          return interaction.editReply({ content: "❌ Failed to get script. Please try again." }).catch(() => {});
        }
      }

      if (customId.startsWith("cookie_get_script:")) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const token = customId.slice("cookie_get_script:".length);
          const access = await axios.get(`${CONFIG.apiBase}/api/cookiegame/access`, {
            params: { token, userId: interaction.user.id, guildId: interaction.guildId }, headers: internalHeaders, timeout: 8000
          });
          if (!access.data?.valid) return interaction.editReply({ content: "❌ Tu acceso Cookie Game expiró o no es válido." }).catch(() => {});
          const loaderUrl = `${CONFIG.apiBase}/api/loader/${access.data.scriptId}.lua?cookie=${encodeURIComponent(token)}&guildId=${interaction.guildId}`;
          return interaction.editReply({ content: `📜 **Get Script**\n\n\`\`\`lua\nloadstring(game:HttpGet("${loaderUrl}"))()\n\`\`\`` }).catch(() => {});
        } catch (err) {
          console.error(`❌ cookie_get_script failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ No se pudo obtener el script con tu acceso Cookie Game." }).catch(() => {});
        }
      }

      if (customId.startsWith("cookie_get_stats:")) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const token = customId.slice("cookie_get_stats:".length);
          const access = await axios.get(`${CONFIG.apiBase}/api/cookiegame/access`, {
            params: { token, userId: interaction.user.id, guildId: interaction.guildId }, headers: internalHeaders, timeout: 8000
          });
          if (!access.data?.valid) return interaction.editReply({ content: "❌ Tu acceso Cookie Game expiró o no es válido." }).catch(() => {});
          const expiry = access.data.expiry ? new Date(access.data.expiry).toLocaleString() : "Permanente";
          return interaction.editReply({ content: `📊 **Stats**\n\n• Script: **${access.data.scriptName || access.data.scriptId}**\n• Acceso: ✅ Activo\n• Expira: **${expiry}**\n• Key: No requerida (Cookie Game)` }).catch(() => {});
        } catch (err) {
          console.error(`❌ cookie_get_stats failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ No se pudieron obtener las estadísticas del acceso." }).catch(() => {});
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
          const now = Date.now();
          const userKeys = keys.filter(k =>
            String(k.userId) === String(interaction.user.id)
            && String(k.guildId || "") === String(interaction.guildId)
            && (!k.expiry || new Date(k.expiry).getTime() >= now)
          );
          if (userKeys.length === 0) return interaction.editReply({ content: "❌ You don't have a key!" }).catch(() => {});

          if (scriptId) {
            const validKey = userKeys.find(k => String(k.scriptId) === String(scriptId));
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
            { userId: interaction.user.id, scriptId, guildId: interaction.guildId },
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
          const userKeys = keys.filter(k => String(k.userId) === String(interaction.user.id)
            && String(k.guildId || "") === String(interaction.guildId));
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

        if (keyData.expiry && new Date(keyData.expiry).getTime() < Date.now()) {
          return interaction.editReply({ content: "❌ This key has expired." }).catch(() => {});
        }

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

      if (interaction.customId.startsWith("cooldownhwid_select:")) {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const [, ownerId, guildId] = interaction.customId.split(":");
          if (String(interaction.user.id) !== String(ownerId) || String(interaction.guildId) !== String(guildId)) {
            return interaction.editReply({ content: "❌ This selection belongs to another user or server." }).catch(() => {});
          }
          const scriptId = interaction.values[0];
          const temp = cooldownTempData.get(interaction.user.id);
          if (!temp) return interaction.editReply({ content: "❌ Session expired. Run /cooldownhwid again." }).catch(() => {});
          if (String(temp.guildId) !== String(interaction.guildId)) {
            cooldownTempData.delete(interaction.user.id);
            return interaction.editReply({ content: "❌ This cooldown selection belongs to another server." }).catch(() => {});
          }
          cooldownTempData.delete(interaction.user.id);

          const myScripts = await getScriptsByOwner(interaction.user.id);
          const s = myScripts.find(x => String(x.id) === String(scriptId));
          if (!s) return interaction.editReply({ content: "❌ You can only set cooldown for a script you created." }).catch(() => {});

          await axios.post(`${CONFIG.apiBase}/api/cooldown/set`,
            { scriptId, userId: interaction.user.id, cooldownMs: temp.ms },
            { headers: internalHeaders, timeout: 8000 }
          );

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

      if (interaction.customId === "panel_select") {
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

      if (interaction.customId === "rolebuyer_select") {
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

      if (interaction.customId.startsWith("cookiegame_select:")) {
        await interaction.deferUpdate().catch(() => {});
        try {
          const durationValue = Number(interaction.customId.split(":")[1] || 0);
          const myScripts = await getScriptsByOwner(interaction.user.id);
          const scriptId = interaction.values[0];
          const script = myScripts.find(s => String(s.id) === String(scriptId));
          if (!script) return interaction.editReply({ content: "❌ Ese script no existe o no te pertenece." }).catch(() => {});
          return await createCookieGameFromInteraction(interaction, script, durationValue || null);
        } catch (err) {
          console.error(`❌ cookiegame_select failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: cookieGameFailureMessage(err) }).catch(() => {});
        }
      }

      if (interaction.customId.startsWith("dropkey_select:")) {
        await interaction.deferUpdate().catch(() => {});
        try {
          if (!hasPermission(interaction.member, interaction.guildId)) {
            return interaction.editReply({ content: "❌ No tienes permiso.", components: [] }).catch(() => {});
          }
          const durationValue = Number(interaction.customId.split(":")[1] || 0);
          const myScripts = await getScriptsByOwner(interaction.user.id);
          const scriptId = interaction.values[0];
          const script = myScripts.find(item => String(item.id) === String(scriptId));
          if (!script) return interaction.editReply({ content: "❌ Ese script no existe o no te pertenece.", components: [] }).catch(() => {});
          return await createDropKeyFromInteraction(interaction, script, durationValue || null);
        } catch (err) {
          console.error(`❌ dropkey_select failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ No se pudo iniciar el drop de key. Inténtalo de nuevo.", components: [] }).catch(() => {});
        }
      }

      if (interaction.customId === "logs_select") {
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const scriptId = interaction.values[0];
          const myScripts = await getScriptsByOwner(interaction.user.id);
          const selectedScript = myScripts.find(s => s.id === scriptId);
          if (!selectedScript) return interaction.editReply({ content: "❌ Script not found or not yours." }).catch(() => {});

          const logChannel = await getOrCreateLogChannel(interaction.guild);
          await axios.post(`${CONFIG.apiBase}/api/logchannel/set`,
            { scriptId, channelId: logChannel.id, guildId: interaction.guildId },
            { headers: internalHeaders, timeout: 8000 }
          );

          return interaction.editReply({
            content: `✅ Execution logs for **${selectedScript.name}** will be sent to ${logChannel}.`
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ logs_select failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to create or configure #kyperum-registro." }).catch(() => {});
        }
      }

      if (interaction.customId.startsWith("generate-key_select:")) {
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
              guildId: String(interaction.guildId),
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
              .setColor(0xFFD700)
              .addFields(
                { name: "👤 User", value: `<@${targetUser.id}>`, inline: true },
                { name: "🆔 ID", value: targetUser.id, inline: true },
                { name: "⏱️ Duration", value: durationLabel, inline: true },
                { name: "📅 Expiry", value: expiry ? new Date(expiry).toLocaleString() : "♾️ Lifetime", inline: false },
                { name: "🔄 Status", value: isNew ? "🆕 New Premium" : "🔁 Extended", inline: true }
              )
              .setFooter({ text: "Kyperum 👑" })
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
              .setColor(isExpired ? 0xFF4D4D : 0xFFD700)
              .addFields(
                { name: "👤 User", value: `<@${targetUser.id}>`, inline: true },
                { name: "🆔 ID", value: targetUser.id, inline: true },
                { name: "📊 Status", value: isExpired ? "❌ Expired" : "✅ Active", inline: true },
                { name: "📅 Since", value: entry.since ? new Date(entry.since).toLocaleString() : "Unknown", inline: false },
                { name: "⏱️ Expiry", value: entry.expiry ? new Date(entry.expiry).toLocaleString() : "♾️ Lifetime", inline: false }
              )
              .setFooter({ text: "Kyperum 👑" })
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
            `**Unlock Ultra Premium features:**\n` +
            `• 📜 **10 scripts** (Free: 2)\n` +
            `• 🎛️ \`/panel\` — up to **10 panels** (Free: 3 · Ultra: unlimited)\n` +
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
          .setColor(0xFFD700)
          .setFooter({ text: "Kyperum 👑" })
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

      if (commandName === "rolebuyer") {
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
            .setCustomId("rolebuyer_select").setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: `Select a script to assign buyer role **${role.name}**:`,
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error("setbuyerrole error:", err);
          return interaction.editReply({ content: "❌ Failed to set buyer role. Make sure you picked a real server role." }).catch(() => {});
        }
      }

      if (commandName === "panel") {
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});

        const limitInfo = await checkPanelLimit(interaction.user.id, interaction.guildId);
        if (!limitInfo.canCreate) {
          return interaction.editReply({
            content:
              `❌ **Panel limit reached!**\n\n` +
              `You currently have **${limitInfo.count}/${limitInfo.max}** panels.\n` +
              `Your tier: **${limitInfo.ultra ? "⚡ Ultra" : limitInfo.premium ? "👑 Premium" : "🆓 Free"}**\n\n` +
              (limitInfo.ultra
                ? `Ultra is unlimited. Try replacing an existing panel for this script.`
                : limitInfo.premium
                  ? `Premium users can create up to **${limitInfo.max} panels**. Re-run \`/panel\` for a script that already has a panel to replace it.`
                  : `Free users can create up to **${limitInfo.max} panels**.\nUpgrade to Premium (10) or Ultra (unlimited).`),
            components: limitInfo.premium ? [] : [new ActionRowBuilder().addComponents(
              new ButtonBuilder().setLabel("💎 Buy Premium / Ultra").setStyle(ButtonStyle.Link).setURL(PREMIUM_INFO.discord)
            )]
          }).catch(() => {});
        }

        try {
          const title = interaction.options.getString("title");
          const description = interaction.options.getString("description");
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ You don't have any scripts yet." }).catch(() => {});

          if (myScripts.length === 1) {
            await sendPanelEmbed(interaction.channel, title, description, myScripts[0].id, myScripts[0].name, interaction.user.id, interaction.guildId);
            const used0 = limitInfo.replacing ? limitInfo.count : Math.min(limitInfo.count + 1, limitInfo.max);
            return interaction.editReply({
              content: `✅ Panel ${limitInfo.replacing ? "updated" : "created"} with script: **${myScripts[0].name}**!\nPanel usage: **${used0}/${limitInfo.max}**`
            }).catch(() => {});
          }

          panelTempData.set(interaction.user.id, { title, description });
          setTimeout(() => panelTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const select = new StringSelectMenuBuilder()
            .setCustomId("panel_select").setPlaceholder("Select a script for this panel...").addOptions(scriptSelectOptions(myScripts));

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

        const isUltra = await checkUltra(interaction.user.id);
        if (!isUltra) {
          return interaction.reply(premiumRequiredReply("freemode", "Only Ultra Premium users can use `/freemode`.")).catch(() => {});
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
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No permission.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const rawDuration = interaction.options.getString("duration");
          const durationMs = parseCookieDuration(rawDuration);
          if (durationMs === undefined) {
            return interaction.editReply({ content: "❌ Duración inválida. Usa `1m`, `1h`, `1d`, `1mo` o `1y`. Sin duración = permanente." }).catch(() => {});
          }
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ No tienes scripts creados para seleccionar." }).catch(() => {});
          return interaction.editReply(buildCookieGameScriptPicker(myScripts, 0, durationMs)).catch(() => {});
        } catch (err) {
          console.error(`❌ cookiegame failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: cookieGameFailureMessage(err) }).catch(() => {});
        }
      }

      if (commandName === "dropkey") {
        if (!interaction.guild) {
          return interaction.reply({ content: "❌ Usa este comando dentro de un servidor.", ephemeral: true }).catch(() => {});
        }
        if (!hasPermission(interaction.member, interaction.guildId)) {
          return interaction.reply({ content: "❌ No tienes permiso.", ephemeral: true }).catch(() => {});
        }
        await interaction.deferReply({ ephemeral: true }).catch(() => {});
        try {
          const durationMs = parseCookieDuration(interaction.options.getString("duration"));
          if (durationMs === undefined) {
            return interaction.editReply({ content: "❌ Duración inválida. Usa `1m`, `1h`, `1d`, `1mo` o `1y`. Sin duración = permanente." }).catch(() => {});
          }
          const myScripts = await getScriptsByOwner(interaction.user.id);
          if (myScripts.length === 0) return interaction.editReply({ content: "❌ No tienes scripts creados para seleccionar." }).catch(() => {});
          return interaction.editReply(buildDropKeyScriptPicker(myScripts, 0, durationMs)).catch(() => {});
        } catch (err) {
          console.error(`❌ dropkey failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ No se pudo iniciar el drop de key. Inténtalo de nuevo." }).catch(() => {});
        }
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
            const logChannel = await getOrCreateLogChannel(interaction.guild);
            await axios.post(`${CONFIG.apiBase}/api/logchannel/set`,
              { scriptId: myScripts[0].id, channelId: logChannel.id, guildId: interaction.guildId },
              { headers: internalHeaders, timeout: 8000 }
            );
            return interaction.editReply({
              content: `✅ Execution logs for **${myScripts[0].name}** will be sent to ${logChannel}.`
            }).catch(() => {});
          }

          const select = new StringSelectMenuBuilder()
            .setCustomId("logs_select").setPlaceholder("Select a script...").addOptions(scriptSelectOptions(myScripts));

          return interaction.editReply({
            content: "Select the script whose execution logs should go to #kyperum-registro:",
            components: [new ActionRowBuilder().addComponents(select)]
          }).catch(() => {});
        } catch (err) {
          console.error(`❌ logs failed: ${describeAxiosError(err)}`);
          return interaction.editReply({ content: "❌ Failed to create or configure #kyperum-registro." }).catch(() => {});
        }
      }

      if (commandName === "cooldownhwid") {
        if (!interaction.guild) {
          return interaction.reply({ content: "❌ This command can only be used in a Discord server.", ephemeral: true }).catch(() => {});
        }
        const ultra = await checkUltra(interaction.user.id);
        if (!ultra) {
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

          cooldownTempData.set(interaction.user.id, { ms, guildId: interaction.guildId });
          setTimeout(() => cooldownTempData.delete(interaction.user.id), 5 * 60 * 1000);

          const select = new StringSelectMenuBuilder()
            .setCustomId(`cooldownhwid_select:${interaction.user.id}:${interaction.guildId}`)
            .setPlaceholder("Select one of your scripts...")
            .addOptions(scriptSelectOptions(myScripts));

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
        const ultra = await checkUltra(interaction.user.id);
        if (!ultra) {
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

      if (commandName === "generate-key") {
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
              keys.push({ key, hwid: null, userId: null, username: null, scriptId, guildId: String(interaction.guildId), redeemedAt: null, expiry, createdAt: new Date().toISOString(), createdBy: interaction.user.id });
              generated.push(key);
            }
            writeKeys(keys);
            return interaction.editReply({
              content: `✅ **${amount} key(s)** generated for **${myScripts[0].name}**!\n\n${generated.map(k => `\`${k}\``).join("\n")}`
            }).catch(() => {});
          }

          const select = new StringSelectMenuBuilder()
            .setCustomId(`generate-key_select:${days}:${amount}:${interaction.user.id}`)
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
            .setColor(0xFFD700)
            .addFields(
              { name: "📛 User", value: `<@${targetUser.id}>`, inline: true },
              { name: "🆔 ID", value: targetUser.id, inline: true },
              { name: "🚫 Blacklist", value: isBlacklisted(targetUser.id) ? "❌ Yes" : "✅ No", inline: true },
              { name: "👑 Premium", value: userIsPrem ? "✅ Yes" : "🆓 Free", inline: true },
              { name: "🎭 Buyer Role", value: hasBuyerRole ? "✅ Has" : "❌ Doesn't have", inline: true },
              { name: "🔑 Key Count", value: String(userKeys.length), inline: true },
              { name: "🖥️ HWID", value: userKeys.some(k => k.hwid) ? "🔒 Bound" : "🔓 Not bound", inline: true }
            )
            .setFooter({ text: "Kyperum 👑" })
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
  console.log("🚀 Starting the single Discord bot...");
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
  }, 30 * 1000);

  const botConfig = BOTS[0];
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]
  });
  clients.push(client);
  attachClientHandlers(client, botConfig);
  client.login(botConfig.token).catch(err => {
    console.error(`❌ [${botConfig.name}] Login failed:`, err.message);
  });
}

// Note: interactionCreate is still attached later; we will fix that next.
startBot();
