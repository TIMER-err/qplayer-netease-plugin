"use strict";

var assert = require("node:assert/strict");
var fs = require("node:fs");
var createRequire = require("node:module").createRequire;
var test = require("node:test");
var vm = require("node:vm");

var entry = require.resolve("../src/main");

function plugin(cookies, responses) {
  var requests = [];
  var payload;
  var sandbox = {
    module: {exports: {}},
    require: createRequire(entry),
    qplayer: {
      call: async function (method, args) {
        if (method === "credentials.get") return JSON.stringify(cookies);
        if (method === "crypto.aes") {
          if (args.data !== "mock ciphertext") payload = JSON.parse(args.data);
          return "mock ciphertext";
        }
        if (method === "crypto.random") return "00".repeat(16);
        if (method === "crypto.modPow") return "mock key";
        assert.equal(method, "http.request");
        requests.push({url: args.url, payload: payload});
        assert.ok(responses.length, "unexpected network request");
        return {status: 200, body: JSON.stringify(responses.shift())};
      }
    }
  };
  vm.runInNewContext(fs.readFileSync(entry, "utf8"), sandbox, {filename: entry});
  return {handlers: sandbox.module.exports.handlers, requests: requests};
}

var signedIn = {MUSIC_U: "test-session", deviceId: "test-device", _ntes_nuid: "test-nuid"};

test("saved albums paginate with album IDs that open existing album details", async function () {
  var fake = plugin(signedIn, [
    {code: 200, hasMore: true, data: [
      {id: 123, name: "First album", picUrl: "http://p1.music.126.net/cover.jpg",
        size: 1, artists: [{id: 9, name: "Artist"}]},
      {name: "Incomplete album"}
    ]},
    {code: 200, hasMore: false, data: [{id: 456, name: "Second album"}]},
    {code: 200, album: {id: 123, name: "First album"}, songs: [{id: 789, name: "First song"}]}
  ]);
  var first = await fake.handlers.savedAlbums({limit: 2});
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].id, "123");
  assert.equal(first.items[0].artists[0].name, "Artist");
  assert.equal(first.items[0].artworkUrl, "https://p1.music.126.net/cover.jpg");
  assert.equal(first.nextCursor, "2");
  var second = await fake.handlers.savedAlbums({cursor: first.nextCursor, limit: 2});
  assert.equal(second.items[0].id, "456");
  assert.equal(second.nextCursor, "");
  var detail = await fake.handlers.albumDetails({id: first.items[0].id});
  assert.equal(detail.songs[0].id, "789");
  assert.deepEqual(fake.requests.map(function (request) { return request.url; }), [
    "https://music.163.com/weapi/album/sublist",
    "https://music.163.com/weapi/album/sublist",
    "https://music.163.com/weapi/v1/album/123"
  ]);
  assert.deepEqual(fake.requests.slice(0, 2).map(function (request) { return request.payload; }), [
    {limit: 2, offset: 0, total: true, csrf_token: ""},
    {limit: 2, offset: 2, total: true, csrf_token: ""}
  ]);
});

test("saved albums distinguish an unsigned session, empty collection, and API failure", async function () {
  var signedOut = plugin({deviceId: "test-device", _ntes_nuid: "test-nuid"}, []);
  assert.equal((await signedOut.handlers.savedAlbums({})).items.length, 0);
  assert.equal(signedOut.requests.length, 0);
  var fake = plugin(signedIn, [{code: 200, hasMore: false, data: []}, {code: 400, message: "load failed"}]);
  assert.equal((await fake.handlers.savedAlbums({})).items.length, 0);
  await assert.rejects(fake.handlers.savedAlbums({}), /load failed/);
});

test("album subscription status and removal use the same album ID", async function () {
  var fake = plugin(signedIn, [{code: 200, isSub: true}, {code: 200}, {code: 200, isSub: false},
    {code: 400, message: "removal rejected"}]);
  var args = {id: "123", operation: "status"};
  assert.equal(await fake.handlers.albumSubscription(args), true);
  assert.equal(await fake.handlers.albumSubscription({id: args.id, operation: "unsubscribe"}), true);
  assert.equal(await fake.handlers.albumSubscription(args), false);
  await assert.rejects(fake.handlers.albumSubscription({id: args.id, operation: "unsubscribe"}),
    /removal rejected/);
  assert.deepEqual(fake.requests.map(function (request) { return request.url; }), [
    "https://music.163.com/weapi/album/detail/dynamic",
    "https://music.163.com/weapi/album/unsub",
    "https://music.163.com/weapi/album/detail/dynamic",
    "https://music.163.com/weapi/album/unsub"
  ]);
  assert.ok(fake.requests.every(function (request) { return request.payload.id === "123"; }));
});

test("albumSubscribe saves the album for the signed-in account", async function () {
  var fake = plugin(signedIn, [{code: 200}, {code: 400, message: "save rejected"}]);
  assert.equal(await fake.handlers.albumSubscribe({id: "123"}), true);
  await assert.rejects(fake.handlers.albumSubscribe({id: "123"}), /save rejected/);
  assert.deepEqual(fake.requests[0], {
    url: "https://music.163.com/weapi/album/sub",
    payload: {id: "123", csrf_token: ""}
  });
  var signedOut = plugin({deviceId: "test-device", _ntes_nuid: "test-nuid"}, []);
  assert.equal(await signedOut.handlers.albumSubscribe({id: "123"}), false);
  assert.equal(signedOut.requests.length, 0);
});
