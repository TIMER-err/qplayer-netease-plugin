"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createRequire } = require("node:module");
const test = require("node:test");
const vm = require("node:vm");
const entry = require.resolve("../src/main");
const source = fs.readFileSync(entry, "utf8");

function plugin(signedIn) {
  const cookies = { deviceId: "test-device", _ntes_nuid: "test-nuid" };
  if (signedIn) cookies.MUSIC_U = "test-session";
  const events = [];
  const sandbox = {
    module: { exports: {} },
    require: createRequire(entry),
    qplayer: {
      call: async (method) => {
        assert.equal(method, "credentials.get");
        return JSON.stringify(cookies);
      },
    },
  };
  vm.runInNewContext(source, sandbox, { filename: entry });
  sandbox.eapi = async (path, body) => {
    assert.equal(path, "/api/feedback/weblog");
    events.push(...JSON.parse(body.logs));
    return { code: 200 };
  };
  return { scrobble: sandbox.module.exports.handlers.scrobble, events };
}

function networkPlugin(storedCookies, responder) {
  let vault = JSON.stringify(storedCookies);
  const httpRequests = [];
  let lastEncryptedPlain = "";
  const sandbox = {
    module: { exports: {} },
    require: createRequire(entry),
    qplayer: {
      call: async (method, args) => {
        if (method === "credentials.get") return vault;
        if (method === "credentials.put") {
          vault = args.value;
          return true;
        }
        if (method === "crypto.digest") return "0123456789abcdef0123456789abcdef";
        if (method === "crypto.random") return "00".repeat(16);
        if (method === "crypto.modPow") return "mock-rsa-key";
        if (method === "crypto.aes") {
          if (args.data && args.data !== "mock-first-aes") {
            lastEncryptedPlain = args.data;
          }
          return args.outputEncoding === "hex" ? "deadbeef" : "mock-first-aes";
        }
        if (method === "http.request") {
          const record = {
            url: args.url,
            headers: args.headers,
            plain: lastEncryptedPlain,
          };
          httpRequests.push(record);
          return responder(record);
        }
        throw new Error("unexpected host call: " + method);
      },
    },
  };
  vm.runInNewContext(source, sandbox, { filename: entry });
  return {
    handlers: sandbox.module.exports.handlers,
    httpRequests,
    getVault: () => JSON.parse(vault),
  };
}

test("zero-millisecond start and subsequent finish each send only their own event", async () => {
  const { scrobble, events } = plugin(true);
  await scrobble({ id: "42", playedMs: 0, phase: "start" });
  assert.deepEqual(
    events.map((e) => e.action),
    ["startplay"],
  );
  assert.equal(events[0].json.id, 42);
  assert.equal(events[0].json.content, "");
  await scrobble({ id: "42", playedMs: 6020, completed: true, phase: "finish" });
  assert.deepEqual(
    events.map((e) => e.action),
    ["startplay", "play"],
  );
  assert.equal(events[1].json.time, 6);
  assert.equal(events[1].json.end, "playend");
  assert.equal(events[1].json.content, "");
  assert.equal("sourceId" in events[1].json, false);
});

test("legacy hosts still report both events at the end, but short or signed-out finishes do not send", async () => {
  const { scrobble, events } = plugin(true);
  await scrobble({ id: "18", playedMs: 2999, phase: "finish" });
  assert.equal(events.length, 0);
  await scrobble({ id: "18", playedMs: 3000, completed: false });
  assert.deepEqual(
    events.map((e) => e.action),
    ["startplay", "play"],
  );
  assert.equal(events[1].json.end, "ui");
  const guest = plugin(false);
  await guest.scrobble({ id: "18", playedMs: 0, phase: "start" });
  assert.equal(guest.events.length, 0);
});

test("playlist and search contexts populate valid sourceId and full osx cookies without mutating stored cookies", async () => {
  const initialCookies = {
    deviceId: "DEV123",
    _ntes_nuid: "nuid123",
    MUSIC_U: "session-token",
    __csrf: "csrf-token",
  };
  const instance = networkPlugin(initialCookies, async (req) => {
    if (req.url.includes("/eapi/v6/playlist/detail")) {
      return {
        status: 200,
        body: JSON.stringify({
          code: 200,
          playlist: {
            id: 888999,
            name: "My List",
            trackCount: 1,
            tracks: [
              {
                id: 101,
                name: "Playlist Track",
                ar: [{ id: 1, name: "Singer" }],
                al: { id: 555, name: "Album A" },
                dt: 200000,
              },
            ],
            trackIds: [{ id: 101 }],
          },
        }),
      };
    }
    if (req.url.includes("/weapi/w/nuser/account/get")) {
      return {
        status: 200,
        body: JSON.stringify({
          code: 200,
          profile: { userId: 77, nickname: "Tester" },
        }),
      };
    }
    if (req.url.includes("/weapi/user/level")) {
      return {
        status: 200,
        body: JSON.stringify({ code: 200, data: { level: 9 } }),
      };
    }
    if (req.url.includes("/eapi/cloudsearch/pc")) {
      return {
        status: 200,
        body: JSON.stringify({
          code: 200,
          result: {
            songCount: 1,
            songs: [
              {
                id: 202,
                name: "Searched Song",
                ar: [{ id: 2, name: "Artist B" }],
                al: { id: 777666, name: "Album B" },
                dt: 180000,
              },
            ],
          },
        }),
      };
    }
    if (req.url === "https://clientlog.music.163.com/eapi/feedback/weblog") {
      return {
        status: 200,
        setCookies: ["os=polluted; Path=/"],
        body: JSON.stringify({ code: 200, data: "success" }),
      };
    }
    throw new Error("unexpected url: " + req.url);
  });

  await instance.handlers.playlistDetails({ id: "888999" });
  await instance.handlers.scrobble({ id: "101", playedMs: 0, phase: "start" });
  await instance.handlers.scrobble({
    id: "101",
    playedMs: 198500,
    durationMs: 200000,
    completed: true,
    phase: "finish",
  });

  await instance.handlers.searchSongs({ query: "Searched Song" });
  await instance.handlers.scrobble({
    id: "202",
    playedMs: 500000,
    durationMs: 180000,
    completed: false,
  });

  const logs = instance.httpRequests.filter(
    (r) => r.url === "https://clientlog.music.163.com/eapi/feedback/weblog",
  );
  assert.equal(logs.length, 4);

  // Full device fingerprint + osx identity cookies must be present on clientlog requests.
  const cookieHeader = logs[0].headers.Cookie;
  assert.match(cookieHeader, /_ntes_nuid=nuid123/);
  assert.match(cookieHeader, /WNMCID=/);
  assert.match(cookieHeader, /os=osx/);
  assert.match(cookieHeader, /MUSIC_U=session-token/);
  // Set-Cookie from clientlog must not pollute the persistent credential vault.
  assert.equal(instance.getVault().os, undefined);

  const parsedEvents = logs.map((entry) => {
    const parts = entry.plain.split("-36cd479b6b5-");
    const body = JSON.parse(parts[1]);
    return JSON.parse(body.logs)[0];
  });

  // Track 101 came from playlist 888999; completed duration calibrates to 200s.
  assert.equal(parsedEvents[0].action, "startplay");
  assert.equal(parsedEvents[0].json.content, "id=888999");
  assert.equal(parsedEvents[1].action, "play");
  assert.equal(parsedEvents[1].json.source, "list");
  assert.equal(parsedEvents[1].json.sourceId, "888999");
  assert.equal(parsedEvents[1].json.content, "id=888999");
  assert.equal(parsedEvents[1].json.time, 200);

  // Track 202 came from search -> falls back to its own album ID 777666; duration clamped to 180s.
  assert.equal(parsedEvents[2].action, "startplay");
  assert.equal(parsedEvents[2].json.content, "id=777666");
  assert.equal(parsedEvents[3].action, "play");
  assert.equal(parsedEvents[3].json.source, "album");
  assert.equal(parsedEvents[3].json.sourceId, "777666");
  assert.equal(parsedEvents[3].json.time, 180);
});

test("cold-start scrobble fetches songDetails for album fallback and orders finish after start", async () => {
  const events = [];
  let releaseStart;
  const startGate = new Promise((resolve) => {
    releaseStart = resolve;
  });
  let firstSend = true;

  const instance = networkPlugin(
    { deviceId: "DEV1", _ntes_nuid: "nuid1", MUSIC_U: "sess" },
    async (req) => {
      if (req.url.includes("/weapi/v3/song/detail")) {
        return {
          status: 200,
          body: JSON.stringify({
            code: 200,
            songs: [
              {
                id: 303,
                name: "Cold Start Track",
                ar: [{ id: 5, name: "Band" }],
                al: { id: 9090, name: "Cold Album" },
                dt: 120000,
              },
            ],
          }),
        };
      }
      if (req.url === "https://clientlog.music.163.com/eapi/feedback/weblog") {
        const parts = req.plain.split("-36cd479b6b5-");
        const event = JSON.parse(JSON.parse(parts[1]).logs)[0];
        if (firstSend) {
          firstSend = false;
          await startGate;
        }
        events.push(event);
        return { status: 200, body: JSON.stringify({ code: 200 }) };
      }
      throw new Error("unexpected url: " + req.url);
    },
  );

  const startCall = instance.handlers.scrobble({
    id: "303",
    playedMs: 0,
    phase: "start",
  });
  const finishCall = instance.handlers.scrobble({
    id: "303",
    playedMs: 45000,
    completed: false,
    phase: "finish",
  });
  setTimeout(releaseStart, 15);
  await Promise.all([startCall, finishCall]);

  assert.deepEqual(
    events.map((e) => e.action),
    ["startplay", "play"],
  );
  assert.equal(events[0].json.content, "id=9090");
  assert.equal(events[1].json.sourceId, "9090");
  assert.equal(events[1].json.source, "album");
});

test("recent handler clamps limit to NetEase 300 max and filters malformed rows", async () => {
  let capturedPayload = null;
  const instance = networkPlugin(
    { deviceId: "DEV1", _ntes_nuid: "nuid1", MUSIC_U: "sess", __csrf: "c1" },
    async (req) => {
      assert.equal(req.url, "https://music.163.com/weapi/play-record/song/list");
      capturedPayload = JSON.parse(req.plain);
      return {
        status: 200,
        body: JSON.stringify({
          code: 200,
          data: {
            list: [
              {
                playTime: 1700000000000,
                data: {
                  id: 501,
                  name: "Valid Track",
                  ar: [{ id: 8, name: "Singer" }],
                  al: { id: 601, name: "Album" },
                  dt: 200000,
                },
              },
              { playTime: 1700000000000, data: null },
              { playTime: 1700000000000, data: { id: 0, name: "" } },
            ],
          },
        }),
      };
    },
  );

  const songs = await instance.handlers.recent({ limit: 500 });
  assert.equal(capturedPayload.limit, 300);
  assert.equal(songs.length, 1);
  assert.equal(songs[0].id, "501");
});
