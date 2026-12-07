// Drives server.ts the way the app does: real JSON messages in through a fake
// WebSocket, replies and IINA calls checked on the way out. Node runs the
// TypeScript source directly by stripping its types.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

const TOKEN = "secret";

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
};

// Imported after the global exists: server.ts reads `iina` at load time.
const { startServer, PROTOCOL_VERSION } = await import("../src/server.ts");

startServer(TOKEN, () => {});
fake.handlers.state("ready");

const connect = (conn) => fake.handlers.connection(conn, { path: "/" });
const send = (conn, body) =>
  fake.handlers.message(conn, { text: () => JSON.stringify(body) });
const sentTo = (conn) => fake.sent.filter((s) => s.conn === conn).map((s) => s.message);
const lastReply = (conn) => sentTo(conn).at(-1);

beforeEach(() => {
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

describe("on connect", () => {
  test("sends hello first, then the title, subtitles and playback", () => {
    connect("c1");
    const [hello, title, subtitles, playback] = sentTo("c1");
    assert.deepEqual(hello, { type: "hello", protocolVersion: PROTOCOL_VERSION });
    assert.deepEqual(title, { type: "title", title: "Movie.mkv" });
    assert.equal(subtitles.type, "subtitles");
    assert.equal(playback.type, "playback");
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
  test("rejects a wrong token without acting", () => {
    send("c1", { command: "setSubtitle", subtitleId: 2, token: "wrong" });
    assert.deepEqual(lastReply("c1"), { ok: false, error: "Invalid token" });
    assert.equal(fake.core.subtitle.id, 0);
  });

  test("rejects malformed JSON", () => {
    fake.handlers.message("c1", { text: () => "not json" });
    assert.deepEqual(lastReply("c1"), { ok: false, error: "Invalid message" });
  });

  test("rejects an unknown command", () => {
    send("c1", { command: "rewind", token: TOKEN });
    assert.deepEqual(lastReply("c1"), { ok: false, error: "Unknown command" });
  });

  test("setSubtitle switches the track", () => {
    send("c1", { command: "setSubtitle", subtitleId: 2, token: TOKEN });
    assert.deepEqual(lastReply("c1"), { ok: true });
    assert.equal(fake.core.subtitle.id, 2);
  });

  test("setSubtitle with 0 turns subtitles off", () => {
    fake.core.subtitle.id = 1;
    send("c1", { command: "setSubtitle", subtitleId: 0, token: TOKEN });
    assert.equal(fake.core.subtitle.id, 0);
  });

  for (const subtitleId of [undefined, "2", 1.5]) {
    test(`setSubtitle rejects subtitleId ${JSON.stringify(subtitleId)}`, () => {
      send("c1", { command: "setSubtitle", subtitleId, token: TOKEN });
      assert.deepEqual(lastReply("c1"), { ok: false, error: "Invalid subtitle track" });
      assert.equal(fake.core.subtitle.id, 0);
    });
  }

  test("seekTo seeks exactly by default", () => {
    send("c1", { command: "seekTo", position: 125.25, token: TOKEN });
    assert.deepEqual(fake.mpvCommands, [["seek", "125.25", "absolute+exact"]]);
    assert.deepEqual(lastReply("c1"), { ok: true });
  });

  test("seekTo with exact false seeks to a keyframe", () => {
    send("c1", { command: "seekTo", position: 30, exact: false, token: TOKEN });
    assert.deepEqual(fake.mpvCommands, [["seek", "30", "absolute+keyframes"]]);
  });

  for (const position of [undefined, "30", -1, null]) {
    test(`seekTo rejects position ${JSON.stringify(position)}`, () => {
      send("c1", { command: "seekTo", position, token: TOKEN });
      assert.deepEqual(lastReply("c1"), { ok: false, error: "Invalid position" });
      assert.deepEqual(fake.mpvCommands, []);
    });
  }

  test("subtitleLarger and subtitleSmaller step sub-scale by 0.1", () => {
    send("c1", { command: "subtitleLarger", token: TOKEN });
    send("c1", { command: "subtitleSmaller", token: TOKEN });
    assert.deepEqual(fake.mpvCommands, [
      ["add", "sub-scale", "0.1"],
      ["add", "sub-scale", "-0.1"],
    ]);
    assert.deepEqual(lastReply("c1"), { ok: true });
  });
});
