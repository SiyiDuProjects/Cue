const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadConnection, saveConnection, validateConnection } = require("./desktop-connection.cjs");

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cue-connection-test-"));
  t.after(() => { for (const name of ["connection.bin", "connection.bin.tmp"]) {
    const file = path.join(directory, name); if (fs.existsSync(file)) fs.unlinkSync(file);
  } fs.rmdirSync(directory); });
  let protectedValue;
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async value => { protectedValue = value; return Buffer.from("synthetic-encrypted"); },
    decryptStringAsync: async () => ({ result: protectedValue, shouldReEncrypt: false }),
  };
  return { directory, storage };
}
test("connection is stored encrypted and only desktop fields are restored", async t => {
  const { directory, storage } = fixture(t);
  await saveConnection(directory, storage, { apiBaseUrl: "https://example.test", accessToken: "fixture-token", OPENAI_API_KEY: "never-store" });
  assert.equal(fs.readFileSync(path.join(directory, "connection.bin"), "utf8"), "synthetic-encrypted");
  const env = {};
  assert.equal(await loadConnection(directory, storage, env), true);
  assert.deepEqual(env, { CUE_API_BASE_URL: "https://example.test", CUE_ACCESS_TOKEN: "fixture-token" });
});
test("saved credentials cannot be redirected to a different server", async t => {
  const { directory, storage } = fixture(t);
  await saveConnection(directory, storage, { apiBaseUrl: "https://example.test", accessToken: "fixture-token" });
  const env = { CUE_API_BASE_URL: "https://other.test" };
  await assert.rejects(loadConnection(directory, storage, env), /连接配置/);
  assert.equal(env.CUE_ACCESS_TOKEN, undefined);
  env.CUE_ACCESS_TOKEN = "explicit-other-token";
  assert.equal(await loadConnection(directory, storage, env), false);
  assert.equal(env.CUE_ACCESS_TOKEN, "explicit-other-token");
});
test("obsolete CLI and documents settings are discarded without touching personal files", async t => {
  const { directory, storage } = fixture(t);
  const workspace = path.join(directory, "personal"), binary = path.join(directory, "codex.exe");
  await saveConnection(directory, storage, { accessToken: "fixture-token", codexWorkspace: workspace,
    codexBin: binary, OPENAI_API_KEY: "not-stored" });
  const env = {};
  await loadConnection(directory, storage, env);
  assert.deepEqual(env, { CUE_API_BASE_URL: "https://cue.siyidu.com", CUE_ACCESS_TOKEN: "fixture-token" });
  assert.deepEqual(validateConnection({ accessToken: "fixture", codexWorkspace: "relative/path", materialsWorkspace: workspace }),
    { apiBaseUrl: "https://cue.siyidu.com", accessToken: "fixture" });
});
test("existing encrypted production login is upgraded once to the same site's Cue domain", async t => {
  const { directory, storage } = fixture(t);
  await saveConnection(directory, storage, { apiBaseUrl: "https://interview.siyidu.com", accessToken: "existing-login" });
  const encrypt = storage.encryptStringAsync;
  let writes = 0;
  storage.encryptStringAsync = async value => { writes++; return encrypt(value); };
  const env = {};
  await loadConnection(directory, storage, env);
  assert.deepEqual(env, { CUE_API_BASE_URL: "https://cue.siyidu.com", CUE_ACCESS_TOKEN: "existing-login" });
  assert.equal(writes, 1);
  assert.deepEqual(JSON.parse((await storage.decryptStringAsync()).result),
    { apiBaseUrl: "https://cue.siyidu.com", accessToken: "existing-login" });
  await loadConnection(directory, storage, {});
  assert.equal(writes, 1);
});
test("failed connection migration preserves the encrypted login and exports nothing", async t => {
  const { directory, storage } = fixture(t);
  await saveConnection(directory, storage, { apiBaseUrl: "https://interview.siyidu.com", accessToken: "existing-login" });
  const before = fs.readFileSync(path.join(directory, "connection.bin"));
  storage.encryptStringAsync = async () => { throw new Error("synthetic encryption failure"); };
  const env = {};
  await assert.rejects(loadConnection(directory, storage, env), /连接配置/);
  assert.deepEqual(env, {});
  assert.deepEqual(fs.readFileSync(path.join(directory, "connection.bin")), before);
});
test("unavailable encryption preserves previous encrypted connection", async t => {
  const { directory, storage } = fixture(t);
  await saveConnection(directory, storage, { accessToken: "fixture-token" });
  storage.isAsyncEncryptionAvailable = async () => false;
  await assert.rejects(saveConnection(directory, storage, { accessToken: "replacement" }), /安全存储/);
  assert.equal(fs.readFileSync(path.join(directory, "connection.bin"), "utf8"), "synthetic-encrypted");
});
test("rejects insecure remote URLs and missing tokens", () => {
  for (const url of ["http://remote.test", "https://user:password@example.test", "https://example.test/?token=secret", "file:///private"]) {
    assert.throws(() => validateConnection({ apiBaseUrl: url, accessToken: "fixture" }));
  }
  assert.throws(() => validateConnection({ apiBaseUrl: "https://example.test" }));
  assert.equal(validateConnection({ apiBaseUrl: "http://127.0.0.1:8000", accessToken: "fixture" }).apiBaseUrl, "http://127.0.0.1:8000");
});

test("migration reaches the same saved login after any number of earlier encryption failures", async t => {
  for (const failures of [0, 1, 2, 3]) {
    for (const repeat of [1, 3]) {
      const { directory, storage } = fixture(t);
      await saveConnection(directory, storage, {
        apiBaseUrl: "https://interview.siyidu.com", accessToken: "synthetic-login",
      });
      const file = path.join(directory, "connection.bin");
      const original = fs.readFileSync(file);
      const encrypt = storage.encryptStringAsync;
      let writes = 0;
      storage.encryptStringAsync = async value => {
        if (++writes <= failures) throw Error("temporary failure");
        return encrypt(value);
      };
      for (let i = 0; i < failures; i++) {
        const env = {};
        await assert.rejects(loadConnection(directory, storage, env));
        assert.deepEqual(env, {});
        assert.deepEqual(fs.readFileSync(file), original);
      }
      for (let i = 0; i < repeat; i++) {
        const env = {};
        await loadConnection(directory, storage, env);
        assert.deepEqual(env, { CUE_API_BASE_URL: "https://cue.siyidu.com", CUE_ACCESS_TOKEN: "synthetic-login" });
      }
      assert.equal(writes, failures + 1);
    }
  }
});
