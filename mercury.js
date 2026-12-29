const axios = require("axios");

const MERCURY_API_URL = "https://getmercury.it/api/v1/obfuscate";
const MERCURY_MAX_SOURCE_BYTES = 1024 * 1024;
const MERCURY_PRESETS = new Set(["minimum", "standard", "maximum"]);
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

class MercuryApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "MercuryApiError";
    this.status = status;
  }
}

function normalizeMercuryPreset(preset) {
  const value = String(preset || "maximum").toLowerCase().trim();
  if (!MERCURY_PRESETS.has(value)) {
    throw new MercuryApiError(400, "Choose a valid Mercury preset: minimum, standard, or maximum.");
  }
  return value;
}

function resolveMercuryApiUrl(value) {
  const raw = String(value || MERCURY_API_URL).trim();
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new MercuryApiError(500, "Mercury API endpoint configuration is invalid.");
  }
  if (
    url.protocol !== "https:" ||
    url.hostname !== "getmercury.it" ||
    url.pathname !== "/api/v1/obfuscate" ||
    (url.port && url.port !== "443") ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  ) {
    throw new MercuryApiError(500, "Mercury API endpoint configuration is invalid.");
  }
  return url.toString();
}

async function obfuscateWithMercury(source, preset, options = {}) {
  const code = String(source || "");
  if (!code.trim()) throw new MercuryApiError(400, "Lua source is required.");
  if (Buffer.byteLength(code, "utf8") > MERCURY_MAX_SOURCE_BYTES) {
    throw new MercuryApiError(413, "Mercury supports source files up to 1 MB.");
  }

  const selectedPreset = normalizeMercuryPreset(preset);
  const apiKey = String(options.apiKey || process.env.MERCURY_API_KEY || "").trim();
  if (!apiKey) {
    throw new MercuryApiError(503, "Mercury is not configured on the server yet.");
  }
  const endpoint = resolveMercuryApiUrl(options.apiUrl || process.env.MERCURY_API_URL);
  const post = options.post || axios.post;

  try {
    const response = await post(endpoint, {
      code,
      preset: selectedPreset,
      target: "roblox",
    }, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      timeout: 60_000,
      maxBodyLength: MERCURY_MAX_SOURCE_BYTES + 16 * 1024,
      maxContentLength: MAX_RESPONSE_BYTES,
    });

    const data = response && response.data;
    if (data && data.ok === false) {
      throw new MercuryApiError(502, "Mercury could not process this source.");
    }
    if (!data || typeof data.output !== "string" || !data.output.trim()) {
      throw new MercuryApiError(502, "Mercury returned no obfuscated output.");
    }
    return data.output;
  } catch (error) {
    if (error instanceof MercuryApiError) throw error;
    const upstreamStatus = Number(error && error.response && error.response.status);
    if (upstreamStatus === 400) {
      throw new MercuryApiError(422, "Mercury rejected the source or selected preset.");
    }
    if (upstreamStatus === 401) {
      throw new MercuryApiError(503, "Mercury authentication failed; check the server's Mercury API key.");
    }
    if (upstreamStatus === 413) {
      throw new MercuryApiError(413, "Mercury supports source files up to 1 MB.");
    }
    if (upstreamStatus === 429) {
      throw new MercuryApiError(503, "Mercury is temporarily rate-limited. Please try again later.");
    }
    throw new MercuryApiError(502, "Mercury is temporarily unavailable. Please try again later.");
  }
}

module.exports = {
  MERCURY_API_URL,
  MERCURY_MAX_SOURCE_BYTES,
  MERCURY_PRESETS,
  MercuryApiError,
  normalizeMercuryPreset,
  obfuscateWithMercury,
};
