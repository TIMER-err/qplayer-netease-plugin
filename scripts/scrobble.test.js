"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const {createRequire} = require("node:module");
const test = require("node:test");
const vm = require("node:vm");
const entry = require.resolve("../src/main");
const source = fs.readFileSync(entry, "utf8");

function plugin(signedIn) {
  const cookies = {deviceId: "test-device", _ntes_nuid: "test-nuid"};
  if (signedIn) cookies.MUSIC_U = "test-session";
  const events = [];
  const sandbox = {module: {exports: {}}, require: createRequire(entry), qplayer: {
    call: async method => {
      assert.equal(method, "credentials.get");
      return JSON.stringify(cookies);
    }
  }};
  vm.runInNewContext(source, sandbox, {filename: entry});
  sandbox.eapi = async (path, body) => {
    assert.equal(path, "/api/feedback/weblog");
    events.push(...JSON.parse(body.logs));
    return {code: 200};
  };
  return {scrobble: sandbox.module.exports.handlers.scrobble, events};
}

test("zero-millisecond start and subsequent finish each send only their own event", async () => {
  const {scrobble, events} = plugin(true);
  await scrobble({id: "42", playedMs: 0, phase: "start"});
  assert.deepEqual(events.map(e => e.action), ["startplay"]);
  assert.equal(events[0].json.id, 42);
  await scrobble({id: "42", playedMs: 6020, completed: true, phase: "finish"});
  assert.deepEqual(events.map(e => e.action), ["startplay", "play"]);
  assert.equal(events[1].json.time, 6);
  assert.equal(events[1].json.end, "playend");
});

test("legacy hosts still report both events at the end, but short or signed-out finishes do not send", async () => {
  const {scrobble, events} = plugin(true);
  await scrobble({id: "18", playedMs: 2999, phase: "finish"});
  assert.equal(events.length, 0);
  await scrobble({id: "18", playedMs: 3000, completed: false});
  assert.deepEqual(events.map(e => e.action), ["startplay", "play"]);
  assert.equal(events[1].json.end, "ui");
  const guest = plugin(false);
  await guest.scrobble({id: "18", playedMs: 0, phase: "start"});
  assert.equal(guest.events.length, 0);
});
