"use strict";

var assert = require("node:assert/strict");
var fs = require("node:fs");
var createRequire = require("node:module").createRequire;
var test = require("node:test");
var vm = require("node:vm");

var entry = require.resolve("../src/main");
var source = fs.readFileSync(entry, "utf8");
var signedOut = {deviceId: "test-device", _ntes_nuid: "test-nuid"};
var signedIn = Object.assign({MUSIC_U: "test-session", __csrf: "test-csrf"}, signedOut);
var album = {id: 123, name: "First album", picUrl: "http://p1.music.126.net/cover.jpg",
  size: 1, artists: [{id: 9, name: "Artist"}]};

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
        var response = responses.shift();
        if (response instanceof Error) throw response;
        return {status: 200, body: JSON.stringify(response)};
      }
    }
  };
  vm.runInNewContext(source, sandbox, {filename: entry});
  return {handlers: sandbox.module.exports.handlers, requests: requests};
}

function page(albums, hasMore) {
  return {code: 200, hasMore: !!hasMore, data: albums};
}

test("saved albums paginate over raw rows and open the same native album ID", async function () {
  var fake = plugin(signedIn, [page([album, {name: "Incomplete album"}], true),
    page([{id: 456, name: "Second album"}]),
    {code: 200, album: album, songs: [{id: 789, name: "First song"}]}]);
  var first = await fake.handlers.savedAlbums({cursor: "", limit: 3});
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].id, "123");
  assert.equal(first.items[0].artists[0].name, "Artist");
  assert.equal(first.items[0].artworkUrl, "https://p1.music.126.net/cover.jpg");
  assert.equal(first.nextCursor, "2");
  var second = await fake.handlers.savedAlbums({cursor: first.nextCursor, limit: 3});
  assert.equal(second.items[0].id, "456");
  assert.equal(second.nextCursor, "");
  var detail = await fake.handlers.albumDetails({id: first.items[0].id});
  assert.equal(detail.songs[0].id, "789");
  assert.deepEqual(fake.requests, [
    {url: "https://music.163.com/weapi/album/sublist",
      payload: {limit: 3, offset: 0, total: true, csrf_token: "test-csrf"}},
    {url: "https://music.163.com/weapi/album/sublist",
      payload: {limit: 3, offset: 2, total: true, csrf_token: "test-csrf"}},
    {url: "https://music.163.com/weapi/v1/album/123", payload: {csrf_token: "test-csrf"}}
  ]);
});

test("empty pages stop pagination but malformed responses and failures reject", async function () {
  var fake = plugin(signedIn, [page([], true), {code: 200}, {code: 400, message: "load failed"},
    new Error("network unavailable")]);
  var empty = await fake.handlers.savedAlbums({cursor: "2"});
  assert.equal(empty.items.length, 0);
  assert.equal(empty.nextCursor, "");
  await assert.rejects(fake.handlers.savedAlbums({}), /无法读取收藏的专辑/);
  await assert.rejects(fake.handlers.savedAlbums({}), /load failed/);
  await assert.rejects(fake.handlers.savedAlbums({}), /network unavailable/);
});

test("subscribe and unsubscribe are reflected in refreshed status and saved albums", async function () {
  var fake = plugin(signedIn, [page([]), {code: 200, isSub: false}, {code: 200},
    {code: 200, isSub: true}, page([album]), {code: 200}, {code: 200, isSub: false}, page([])]);
  var args = {id: "123", operation: "status"};
  assert.equal((await fake.handlers.savedAlbums({})).items.length, 0);
  assert.equal(await fake.handlers.albumSubscription(args), false);
  assert.equal(await fake.handlers.albumSubscribe({id: args.id}), true);
  assert.equal(await fake.handlers.albumSubscription(args), true);
  var refreshed = await fake.handlers.savedAlbums({});
  assert.equal(refreshed.items[0].id, args.id);
  assert.equal(await fake.handlers.albumSubscription({id: refreshed.items[0].id, operation: "unsubscribe"}), true);
  assert.equal(await fake.handlers.albumSubscription(args), false);
  assert.equal((await fake.handlers.savedAlbums({})).items.length, 0);
  assert.deepEqual(fake.requests.filter(function (request) { return "id" in request.payload; }),
    ["detail/dynamic", "sub", "detail/dynamic", "unsub", "detail/dynamic"].map(function (path) {
      return {url: "https://music.163.com/weapi/album/" + path,
        payload: {id: "123", csrf_token: "test-csrf"}};
    }));
});

test("failed mutations and ambiguous status do not masquerade as success or unsaved state", async function () {
  var fake = plugin(signedIn, [{code: 400, message: "save rejected"},
    {code: 400, message: "removal rejected"}, {code: 200}, {code: 401, msg: "session expired"}]);
  var args = {id: "123", operation: "status"};
  await assert.rejects(fake.handlers.albumSubscribe({id: args.id}), /save rejected/);
  await assert.rejects(fake.handlers.albumSubscription({id: args.id, operation: "unsubscribe"}), /removal rejected/);
  await assert.rejects(fake.handlers.albumSubscription(args), /无法读取专辑收藏状态/);
  await assert.rejects(fake.handlers.albumSubscription(args), /session expired/);
});

test("signed-out album handlers do not use the network", async function () {
  var fake = plugin(signedOut, []);
  var saved = await fake.handlers.savedAlbums({});
  assert.equal(saved.items.length, 0);
  assert.equal(saved.nextCursor, "");
  assert.equal(await fake.handlers.albumSubscription({id: "123", operation: "status"}), false);
  assert.equal(await fake.handlers.albumSubscribe({id: "123"}), false);
  assert.equal(await fake.handlers.albumSubscription({id: "123", operation: "unsubscribe"}), false);
  assert.equal(fake.requests.length, 0);
});
