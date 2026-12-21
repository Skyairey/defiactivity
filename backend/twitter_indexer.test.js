const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const script = fs.readFileSync(path.join(__dirname, "twitter_indexer.js"), "utf8");
const post = {
  author: { id: "1", userName: "alice", name: "Alice" },
  text: "First post", createdAt: "2024-01-01T00:00:00Z", likeCount: 3, retweetCount: 2,
};

async function run(env, data, args = ["--blipbird-once"]) {
  const calls = [], writes = [], timers = [], errors = [];
  const process = { env: { COMMUNITY_ID: "42", ...env }, argv: ["node", "twitter_indexer.js", ...args],
    exit(code) { this.exitCode = code; throw new Error("exit"); } };
  const mocks = {
    path,
    dotenv: { config() {} },
    fs: { existsSync: () => true, writeFileSync: (name, text) => writes.push(JSON.parse(text)) },
    axios: { async get(url, options) {
      calls.push({ url, ...options });
      if (data instanceof Error) throw data;
      return { data };
    } },
  };
  try {
    vm.runInNewContext(script, {
      process, __dirname, require: (id) => mocks[id], setInterval: (fn) => timers.push(fn),
      console: { log() {}, error: (...args) => errors.push(args.join(" ")) },
    });
  } catch (error) {
    if (error.message !== "exit") throw error;
  }
  await new Promise(setImmediate);
  return { calls, writes, timers, errors, code: process.exitCode };
}

test("default still uses the old key, limit and schedule even with both keys set", async () => {
  const { calls, timers } = await run({ API_KEY: "old", BLIPBIRD_API_KEY: "new" }, { tweets: [post] }, []);
  assert.equal(calls[0].url, "https://api.twitterapi.io/twitter/community/tweets");
  assert.equal(calls[0].headers["X-API-Key"], "old");
  assert.equal(calls[0].params.limit, 40);
  assert.equal(timers.length, 1);
});

test("a manual refresh scores one page without following cursors or scheduling another call", async () => {
  const { calls, timers, writes } = await run({ API_KEY: "old", BLIPBIRD_API_KEY: "new" },
    { status: "success", tweets: [post], has_next_page: true, next_cursor: "next" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.blipbird.com/twitter/community/tweets");
  assert.equal(calls[0].headers["X-API-Key"], "new");
  assert.equal(calls[0].params.community_id, "42");
  assert.equal(calls[0].params.limit, undefined);
  assert.equal(calls[0].maxRedirects, 0);
  assert.equal(timers.length, 0);
  assert.equal(writes[0][0].handle, "@alice");
  assert.equal(writes[0][0].score, 12);
});

test("the two keys cannot substitute for each other", async () => {
  assert.equal((await run({ API_KEY: "old" })).calls.length, 0);
  assert.equal((await run({ BLIPBIRD_API_KEY: "new" }, null, [])).calls.length, 0);
});

test("failed or unusable responses keep the last fallback and signal failure", async () => {
  for (const data of [{ status: "error", tweets: [] }, { status: "success", tweets: [] },
    { status: "success", tweets: [{ author: null }] }, new Error("sensitive")]) {
    const { calls, writes, code, errors } = await run({ BLIPBIRD_API_KEY: "new" }, data);
    assert.equal(calls.length, 1);
    assert.equal(writes.length, 0);
    assert.equal(code, 1);
    assert.doesNotMatch(errors.join(" "), /sensitive/);
  }
});
