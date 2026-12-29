const test = require("node:test");
const assert = require("node:assert/strict");
const {
  MERCURY_MAX_SOURCE_BYTES,
  MercuryApiError,
  normalizeMercuryPreset,
  obfuscateWithMercury,
} = require("../mercury");

test("Mercury sends source with a selectable preset and fixed Roblox target", async () => {
  let captured;
  const output = await obfuscateWithMercury("print('hello')", "standard", {
    apiKey: "test-only-secret",
    post: async (...args) => {
      captured = args;
      return { data: { ok: true, output: "-- protected", preset: "standard", target: "roblox" } };
    },
  });

  assert.equal(output, "-- protected");
  assert.equal(captured[0], "https://getmercury.it/api/v1/obfuscate");
  assert.deepEqual(captured[1], {
    code: "print('hello')",
    preset: "standard",
    target: "roblox",
  });
  assert.equal(captured[2].headers.Authorization, "Bearer test-only-secret");
});

test("Mercury preset validation allows only documented choices", () => {
  assert.equal(normalizeMercuryPreset("MAXIMUM"), "maximum");
  assert.throws(() => normalizeMercuryPreset("custom"), (error) => error instanceof MercuryApiError && error.status === 400);
});

test("Mercury rejects source larger than 1 MiB before making a request", async () => {
  let called = false;
  const source = "a".repeat(MERCURY_MAX_SOURCE_BYTES + 1);
  await assert.rejects(
    obfuscateWithMercury(source, "maximum", {
      apiKey: "test-only-secret",
      post: async () => { called = true; return { data: { output: "" } }; },
    }),
    (error) => error instanceof MercuryApiError && error.status === 413,
  );
  assert.equal(called, false);
});

test("Mercury refuses to call the API when no server key is configured", async () => {
  let called = false;
  await assert.rejects(
    obfuscateWithMercury("print('hello')", "maximum", {
      apiKey: "",
      post: async () => { called = true; return { data: { output: "" } }; },
    }),
    (error) => error instanceof MercuryApiError && error.status === 503,
  );
  assert.equal(called, false);
});

test("Mercury refuses non-official endpoints before sending the API key", async () => {
  let called = false;
  await assert.rejects(
    obfuscateWithMercury("print('hello')", "maximum", {
      apiKey: "test-only-secret",
      apiUrl: "https://example.com/api/v1/obfuscate",
      post: async () => { called = true; return { data: { output: "" } }; },
    }),
    (error) => error instanceof MercuryApiError && error.status === 500,
  );
  assert.equal(called, false);
});

test("Mercury authentication errors are sanitized", async () => {
  await assert.rejects(
    obfuscateWithMercury("print('hello')", "maximum", {
      apiKey: "test-only-secret",
      post: async () => { throw { response: { status: 401 }, message: "unauthorized" }; },
    }),
    (error) => {
      assert.ok(error instanceof MercuryApiError);
      assert.equal(error.status, 503);
      assert.equal(error.message.includes("test-only-secret"), false);
      return true;
    },
  );
});
