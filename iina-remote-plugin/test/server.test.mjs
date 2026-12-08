// Drives server.ts the way the app does: real JSON messages in through a fake
// WebSocket, replies and IINA calls checked on the way out. Node runs the
// TypeScript source directly by stripping its types.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

let token = "secret";

// A stand-in for IINA's `iina` global, recording what the plugin asks of it.
const fake = {
  handlers: {},
  events: {},
  sent: [],
  mpvCommands: [],
  trackList: [],
  // mpv properties read through getNumber / getFlag.
  props: {},
  core: {
    subtitle: { id: 0 },
    resume() {},
    pause() {},
    seek() {},
  },
};

globalThis.iina = {
  ws: {
    onStateUpdate: (cb) => (fake.handlers.state = cb),
    onMessage: (cb) => (fake.handlers.message = cb),
    onNewConnection: (cb) => (fake.handlers.connection = cb),
    onConnectionStateUpdate: (cb) => (fake.handlers.connectionState = cb),
    createServer() {},
    startServer() {},
    sendText: (conn, text) => fake.sent.push({ conn, message: JSON.parse(text) }),
  },
  core: fake.core,
  mpv: {
    getNative: (name) => (name === "track-list" ? fake.trackList : undefined),
    // Like mpv, unavailable properties come back as something other than a number.
    getNumber: (name) => fake.props[name] ?? NaN,
    getFlag: (name) => fake.props[name] ?? false,
    getString: (name) => fake.props[name] ?? "",
    command: (name, args) => fake.mpvCommands.push([name, ...args]),
  },
  event: { on: (name, cb) => (fake.events[name] = cb) },
  console: { error: (message) => fake.errors.push(message) },
};

// Stands in for details.ts: each lookup waits until the test resolves it.
fake.errors = [];
fake.lookups = [];
const findDetails = (path) =>
  new Promise((resolve, reject) => fake.lookups.push({ path, resolve, reject }));
// Lets awaited lookups finish before checking what was sent.
const settle = () => new Promise((resolve) => setImmediate(resolve));

// Imported after the global exists: server.ts reads `iina` at load time.
const { startServer, revokeConnections, PROTOCOL_VERSION } = await import(
  "../src/server.ts"
);

// As when IINA opens a file: it loads before the server is ready.
fake.props = { path: "/Movies/Opened With IINA.mkv" };
startServer(() => token, findDetails, () => {});
fake.handlers.state("ready");
const lookupsAtStartup = fake.lookups.map((lookup) => lookup.path);

const send = (conn, body) =>
  fake.handlers.message(conn, { text: () => JSON.stringify(body) });
// What the app does as soon as its socket opens.
const connect = (conn, withToken = token) => send(conn, { type: "auth", token: withToken });
const sentTo = (conn) => fake.sent.filter((s) => s.conn === conn).map((s) => s.message);
const lastReply = (conn) => sentTo(conn).at(-1);

beforeEach(() => {
  token = "secret";
  revokeConnections();
  fake.sent = [];
  fake.mpvCommands = [];
  fake.core.subtitle.id = 0;
  fake.props = {
    "media-title": "Movie.mkv",
    pause: false,
    "core-idle": false,
    "time-pos": 61.5,
    duration: 1440,
    speed: 1,
  };
  fake.trackList = [
    { id: 1, type: "video" },
    { id: 1, type: "sub", title: "English", lang: "eng", selected: true },
    { id: 2, type: "sub", title: "Signs & Songs", lang: "und" },
    { id: 3, type: "sub", lang: "jpn" },
    { id: 4, type: "sub" },
    { id: 1, type: "audio", lang: "eng", selected: true },
  ];
});

describe("auth", () => {
  test("sends nothing to a connection before it authenticates", () => {
    fake.handlers.connection?.("c1", { path: "192.168.1.5:50000" });
    fake.events["mpv.media-title.changed"]();
    fake.events["mpv.sid.changed"]();
    fake.events["mpv.pause.changed"]();
    assert.deepEqual(sentTo("c1"), []);
  });

  test("with the right token, sends hello first, then the title, subtitles, playback and details", () => {
    connect("c1");
    const [hello, title, subtitles, playback, details] = sentTo("c1");
    assert.deepEqual(hello, { type: "hello", protocolVersion: PROTOCOL_VERSION });
    assert.deepEqual(title, { type: "title", title: "Movie.mkv" });
    assert.equal(subtitles.type, "subtitles");
    assert.equal(playback.type, "playback");
    assert.equal(details.type, "details");
  });

  for (const wrong of ["wrong", "", undefined, 42]) {
    test(`with token ${JSON.stringify(wrong)}, says unauthorized and nothing else`, () => {
      // Sent directly: connect() would fill in the right token for undefined.
      send("c1", { type: "auth", token: wrong });
      fake.events["mpv.media-title.changed"]();
      assert.deepEqual(sentTo("c1"), [{ type: "unauthorized" }]);
    });
  }

  test("refuses commands from a connection that never authenticated", () => {
    send("c1", { command: "setSubtitle", subtitleId: 2 });
    assert.deepEqual(lastReply("c1"), { type: "unauthorized" });
    assert.equal(fake.core.subtitle.id, 0);
  });

  test("a failed re-auth revokes a connection that was authorized", () => {
    connect("c1");
    connect("c1", "wrong");
    fake.sent = [];
    send("c1", { command: "pause" });
    fake.events["mpv.pause.changed"]();
    assert.deepEqual(sentTo("c1"), [{ type: "unauthorized" }]);
  });

  test("checks against the current token, so a reset applies to new auths", () => {
    token = "new";
    connect("c1", "secret");
    assert.deepEqual(sentTo("c1"), [{ type: "unauthorized" }]);
    connect("c2", "new");
    assert.equal(sentTo("c2")[0].type, "hello");
  });

  test("revoking tells every authorized connection, then ignores them", () => {
    connect("c1");
    connect("c2");
    fake.sent = [];
    revokeConnections();
    assert.deepEqual(fake.sent.map((s) => s.conn).sort(), ["c1", "c2"]);
    assert.ok(fake.sent.every((s) => s.message.type === "unauthorized"));

    fake.sent = [];
    fake.events["mpv.media-title.changed"]();
    assert.deepEqual(fake.sent, []);
  });
});

describe("playback message", () => {
  const playbackFor = (conn) => sentTo(conn).findLast((m) => m.type === "playback");

  test("reports position, duration and rate while playing", () => {
    fake.props.speed = 1.5;
    connect("c1");
    assert.deepEqual(playbackFor("c1"), {
      type: "playback",
      paused: false,
      position: 61.5,
      duration: 1440,
      rate: 1.5,
    });
  });

  test("has rate 0 when paused", () => {
    fake.props.pause = true;
    fake.props["core-idle"] = true;
    connect("c1");
    assert.equal(playbackFor("c1").paused, true);
    assert.equal(playbackFor("c1").rate, 0);
  });

  test("has rate 0 but isn't paused while buffering", () => {
    fake.props["core-idle"] = true;
    connect("c1");
    assert.equal(playbackFor("c1").paused, false);
    assert.equal(playbackFor("c1").rate, 0);
  });

  test("reports zeros when nothing is loaded", () => {
    fake.props = { "core-idle": true };
    connect("c1");
    assert.deepEqual(playbackFor("c1"), {
      type: "playback",
      paused: false,
      position: 0,
      duration: 0,
      rate: 0,
    });
  });

  for (const name of [
    "mpv.pause.changed",
    "mpv.core-idle.changed",
    "mpv.speed.changed",
    "mpv.duration.changed",
    "mpv.playback-restart",
  ]) {
    test(`is broadcast on ${name}`, () => {
      connect("c1");
      fake.sent = [];
      fake.props["time-pos"] = 90;
      fake.events[name]();
      assert.equal(lastReply("c1").type, "playback");
      assert.equal(lastReply("c1").position, 90);
    });
  }
});

describe("title message", () => {
  test("is broadcast when the title changes", () => {
    connect("c1");
    fake.sent = [];
    fake.props["media-title"] = "Next Episode.mkv";
    fake.events["mpv.media-title.changed"]();
    assert.deepEqual(lastReply("c1"), { type: "title", title: "Next Episode.mkv" });
  });

  test("says No title when nothing is loaded", () => {
    fake.props = {};
    connect("c1");
    assert.deepEqual(sentTo("c1")[1], { type: "title", title: "No title" });
  });
});

describe("details message", () => {
  const found = { artwork: "base64", imdb: { rating: 8.5, votes: 331273 }, year: 2022 };
  const empty = { type: "details", artwork: null, imdb: null, year: null };
  const detailsFor = (conn) => sentTo(conn).filter((m) => m.type === "details");
  let fileNumber = 0;
  // A path no earlier test has loaded, since the plugin remembers the last one.
  const loadNewFile = () => {
    fake.props.path = `/Movies/File ${++fileNumber}.mkv`;
    fake.events["mpv.media-title.changed"]();
    return fake.lookups.at(-1);
  };

  beforeEach(() => {
    fake.lookups = [];
    fake.errors = [];
  });

  test("looks up the file that loaded before the server was ready", () => {
    assert.deepEqual(lookupsAtStartup, ["/Movies/Opened With IINA.mkv"]);
  });

  test("clears the old details as soon as a new file loads, then sends what's found", async () => {
    connect("c1");
    fake.sent = [];
    const lookup = loadNewFile();
    assert.equal(lookup.path, fake.props.path);
    assert.deepEqual(detailsFor("c1"), [empty]);

    lookup.resolve(found);
    await settle();
    assert.deepEqual(detailsFor("c1").at(-1), { type: "details", ...found });
  });

  test("doesn't look up the same file again when its title changes", () => {
    loadNewFile();
    fake.props["media-title"] = "Metadata Title";
    fake.events["mpv.media-title.changed"]();
    assert.equal(fake.lookups.length, 1);
  });

  test("drops a result that arrives after another file loaded", async () => {
    connect("c1");
    const first = loadNewFile();
    const second = loadNewFile();
    fake.sent = [];
    first.resolve(found);
    await settle();
    assert.deepEqual(detailsFor("c1"), []);

    second.resolve({ artwork: null, imdb: { rating: 7, votes: 10 }, year: 1999 });
    await settle();
    assert.equal(detailsFor("c1").at(-1).imdb.rating, 7);
  });

  test("sends the found details to apps that connect later", async () => {
    loadNewFile().resolve(found);
    await settle();
    connect("c2");
    assert.deepEqual(detailsFor("c2"), [{ type: "details", ...found }]);
  });

  test("logs a failed lookup and keeps the details empty", async () => {
    connect("c1");
    loadNewFile().reject(new Error("offline"));
    await settle();
    assert.equal(fake.errors.length, 1);
    assert.match(fake.errors[0], /offline/);
    assert.deepEqual(detailsFor("c1").at(-1), empty);
  });
});

describe("subtitle message", () => {
  test("lists only subtitle tracks, with readable titles", () => {
    connect("c1");
    const subtitles = sentTo("c1").find((m) => m.type === "subtitles");
    assert.deepEqual(subtitles, {
      type: "subtitles",
      tracks: [
        { id: 1, title: "English [eng]" },
        { id: 2, title: "Signs & Songs" }, // "und" (undetermined) is left out
        { id: 3, title: "[jpn]" },
        { id: 4, title: "Track 4" },
      ],
      currentId: 1,
    });
  });

  test("reports 0 when subtitles are off", () => {
    fake.trackList = fake.trackList.map((t) => ({ ...t, selected: t.type !== "sub" }));
    connect("c1");
    assert.equal(sentTo("c1").find((m) => m.type === "subtitles").currentId, 0);
  });

  test("is broadcast to open connections when the track changes", () => {
    connect("c1");
    connect("c2");
    connect("gone");
    fake.handlers.connectionState("gone", "cancelled");
    fake.sent = [];

    fake.events["mpv.sid.changed"]();

    assert.deepEqual(fake.sent.map((s) => s.conn).sort(), ["c1", "c2"]);
    assert.ok(fake.sent.every((s) => s.message.type === "subtitles"));
  });

  test("is broadcast when the track list changes", () => {
    connect("c1");
    fake.sent = [];
    fake.events["mpv.track-list.changed"]();
    assert.equal(lastReply("c1").type, "subtitles");
  });
});

describe("commands", () => {
  beforeEach(() => connect("c1"));

  for (const text of ["not json", "null", "5", '"auth"']) {
    test(`rejects ${text} as an invalid message`, () => {
      fake.handlers.message("c1", { text: () => text });
      assert.deepEqual(lastReply("c1"), { ok: false, error: "Invalid message" });
    });
  }

  test("rejects an unknown command", () => {
    send("c1", { command: "rewind" });
    assert.deepEqual(lastReply("c1"), { ok: false, error: "Unknown command" });
  });

  test("setSubtitle switches the track", () => {
    send("c1", { command: "setSubtitle", subtitleId: 2 });
    assert.deepEqual(lastReply("c1"), { ok: true });
    assert.equal(fake.core.subtitle.id, 2);
  });

  test("setSubtitle with 0 turns subtitles off", () => {
    fake.core.subtitle.id = 1;
    send("c1", { command: "setSubtitle", subtitleId: 0 });
    assert.equal(fake.core.subtitle.id, 0);
  });

  for (const subtitleId of [undefined, "2", 1.5]) {
    test(`setSubtitle rejects subtitleId ${JSON.stringify(subtitleId)}`, () => {
      send("c1", { command: "setSubtitle", subtitleId });
      assert.deepEqual(lastReply("c1"), { ok: false, error: "Invalid subtitle track" });
      assert.equal(fake.core.subtitle.id, 0);
    });
  }

  test("seekTo seeks exactly by default", () => {
    send("c1", { command: "seekTo", position: 125.25 });
    assert.deepEqual(fake.mpvCommands, [["seek", "125.25", "absolute+exact"]]);
    assert.deepEqual(lastReply("c1"), { ok: true });
  });

  test("seekTo with exact false seeks to a keyframe", () => {
    send("c1", { command: "seekTo", position: 30, exact: false });
    assert.deepEqual(fake.mpvCommands, [["seek", "30", "absolute+keyframes"]]);
  });

  for (const position of [undefined, "30", -1, null]) {
    test(`seekTo rejects position ${JSON.stringify(position)}`, () => {
      send("c1", { command: "seekTo", position });
      assert.deepEqual(lastReply("c1"), { ok: false, error: "Invalid position" });
      assert.deepEqual(fake.mpvCommands, []);
    });
  }

  test("subtitleLarger and subtitleSmaller step sub-scale by 0.1", () => {
    send("c1", { command: "subtitleLarger" });
    send("c1", { command: "subtitleSmaller" });
    assert.deepEqual(fake.mpvCommands, [
      ["add", "sub-scale", "0.1"],
      ["add", "sub-scale", "-0.1"],
    ]);
    assert.deepEqual(lastReply("c1"), { ok: true });
  });
});
