import type { Details } from "./details";

const { ws, core, mpv, event } = iina;

// Bump whenever commands or messages change, and raise the app's
// minimumPluginProtocolVersion to match if the app depends on the change.
// 1: play/pause/seek and title (implicit: those plugins send no hello)
// 2: subtitle track selection and size
// 3: playback state and seekTo
// 4: auth message first; nothing is sent before it, and commands carry no token
// 5: details message (artwork and IMDb rating)
// 6: details carry the release year
export const PROTOCOL_VERSION = 6;

interface RemoteCommand {
  command:
    | "play"
    | "pause"
    | "forward"
    | "backward"
    | "seekTo"
    | "setSubtitle"
    | "subtitleLarger"
    | "subtitleSmaller";
  // Only for "setSubtitle". 0 turns subtitles off, matching IINA's own "None" track.
  subtitleId?: number;
  // Only for "seekTo", in seconds from the start.
  position?: number;
  // Only for "seekTo". false seeks to the nearest keyframe, which is much
  // faster: the app uses it for previews while the scrubber is dragged.
  exact?: boolean;
}

// The app's first message on a connection. Until it carries the right token,
// the connection is sent nothing and its commands are refused.
interface AuthMessage {
  type: "auth";
  token: string;
}

type CommandResponse = { ok: true } | { ok: false; error: string };

// Sent for a wrong token, a command before auth, and to every connection
// when the pairing is reset, so the app knows to ask for a new scan.
interface UnauthorizedMessage {
  type: "unauthorized";
}

// The first message on an authorized connection, so the app can tell whether
// this plugin build supports what it needs.
interface HelloMessage {
  type: "hello";
  protocolVersion: number;
}

interface TitleUpdate {
  type: "title";
  title: string;
}

interface SubtitleUpdate {
  type: "subtitles";
  tracks: { id: number; title: string }[];
  // 0 when subtitles are off.
  currentId: number;
}

// Sent whenever playback stops or starts advancing, or jumps (a seek, a new
// file). The app moves the position forward itself in between, at `rate`.
interface PlaybackUpdate {
  type: "playback";
  // The pause button's state: whether the user paused.
  paused: boolean;
  // Seconds. 0 when nothing is loaded.
  position: number;
  duration: number;
  // Seconds of video per second: 0 while paused, buffering or idle,
  // otherwise the playback speed.
  rate: number;
}

// Sent empty as soon as a new file loads, then again once its artwork and
// rating are found, which can take a few seconds.
interface DetailsUpdate extends Details {
  type: "details";
}

// An entry of mpv's `track-list` property.
interface MpvTrack {
  id: number;
  type: "video" | "audio" | "sub";
  title?: string;
  lang?: string;
  selected?: boolean;
}

// Connections that sent the right token. Only these get updates and can
// send commands.
const connections = new Set<string>();

const unauthorized: UnauthorizedMessage = { type: "unauthorized" };

// For the file playing, so newly connected apps get it without a new lookup.
const noDetails: DetailsUpdate = { type: "details", artwork: null, imdb: null, year: null };
let currentDetails = noDetails;
let detailsPath = "";

// Read on every auth rather than once, so a pairing reset (in any IINA
// window) takes effect for new connections straight away.
export const startServer = (
  getToken: () => string,
  findDetails: (path: string) => Promise<Details>,
  onSuccess: (port: number) => void,
) => {
  const maxPort = 9000;
  let currentPort = 8000;
  let attemptingPort = currentPort;
  let isActive = true;
  let pendingRetry = false;

  ws.onStateUpdate((state) => {
    if (!isActive) return;

    if (state === "ready") {
      isActive = false;
      setupHandlers(getToken, findDetails);
      onSuccess(attemptingPort);
    } else if ((state === "failed" || state === "cancelled") && !pendingRetry) {
      pendingRetry = true;
      currentPort++;
      if (currentPort <= maxPort) {
        setTimeout(() => {
          pendingRetry = false;
          tryPort();
        }, 50);
      } else {
        isActive = false;
      }
    }
  });

  const tryPort = () => {
    if (currentPort > maxPort || !isActive || pendingRetry) return;

    attemptingPort = currentPort;
    ws.createServer({ port: attemptingPort });
    ws.startServer();
  };

  tryPort();
};

const setupHandlers = (
  getToken: () => string,
  findDetails: (path: string) => Promise<Details>,
) => {
  ws.onMessage((connectionId, message) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message.text());
    } catch (error) {
      // Left undefined: reported as invalid below.
    }
    if (typeof parsed !== "object" || parsed === null) {
      sendResponse(connectionId, { ok: false, error: "Invalid message" });
      return;
    }

    if ("type" in parsed && parsed.type === "auth") {
      authorize(connectionId, (parsed as AuthMessage).token, getToken());
      return;
    }
    if (!connections.has(connectionId)) {
      send(connectionId, unauthorized);
      return;
    }
    sendResponse(connectionId, executeCommand(parsed as RemoteCommand));
  });

  ws.onConnectionStateUpdate((connectionId, state) => {
    if (state === "failed" || state === "cancelled") {
      connections.delete(connectionId);
    }
  });

  const broadcast = (
    message: TitleUpdate | SubtitleUpdate | PlaybackUpdate | DetailsUpdate,
  ) => {
    const text = JSON.stringify(message);
    connections.forEach((connectionId) => ws.sendText(connectionId, text));
  };

  // Looked up by path, not title: the title changes again once the file's
  // metadata is read, but it's the same file.
  const refreshDetails = async () => {
    const path = mpv.getString("path");
    if (path === detailsPath) return;
    detailsPath = path;
    currentDetails = noDetails;
    broadcast(currentDetails);
    if (!path) return;

    const details = await findDetails(path);
    // Another file may have loaded while this one was looked up.
    if (path !== detailsPath) return;
    currentDetails = { type: "details", ...details };
    broadcast(currentDetails);
  };

  const refreshDetailsReporting = () =>
    refreshDetails().catch((error) =>
      iina.console.error(`IINA Remote: couldn't find details for this file: ${error}`),
    );

  // Fires when a new file loads, or once its metadata title is read.
  event.on("mpv.media-title.changed", () => {
    broadcast(getTitleUpdate());
    refreshDetailsReporting();
  });
  // The file opened with the window has usually loaded before the server is
  // ready, so its title event came before anything was listening.
  refreshDetailsReporting();

  // Fires when the user switches tracks (from IINA or the remote), a subtitle
  // file is added, or a new file loads.
  const broadcastSubtitles = () => broadcast(getSubtitleUpdate());
  event.on("mpv.sid.changed", broadcastSubtitles);
  event.on("mpv.track-list.changed", broadcastSubtitles);

  // Not on every position change: that fires many times a second. These cover
  // everything the app can't predict. core-idle covers pausing, buffering and
  // reaching the end; playback-restart fires once a seek (from anywhere) lands.
  const broadcastPlayback = () => broadcast(getPlaybackUpdate());
  event.on("mpv.pause.changed", broadcastPlayback);
  event.on("mpv.core-idle.changed", broadcastPlayback);
  event.on("mpv.speed.changed", broadcastPlayback);
  event.on("mpv.duration.changed", broadcastPlayback);
  event.on("mpv.playback-restart", broadcastPlayback);
};

const authorize = (connectionId: string, token: unknown, expected: string) => {
  if (typeof token !== "string" || token !== expected) {
    connections.delete(connectionId);
    send(connectionId, unauthorized);
    return;
  }
  connections.add(connectionId);
  const hello: HelloMessage = { type: "hello", protocolVersion: PROTOCOL_VERSION };
  send(connectionId, hello);
  send(connectionId, getTitleUpdate());
  send(connectionId, getSubtitleUpdate());
  send(connectionId, getPlaybackUpdate());
  send(connectionId, currentDetails);
};

// For a pairing reset: this window's apps must scan again. IINA can't close a
// connection, so they're just told and then ignored until they re-auth.
export const revokeConnections = () => {
  connections.forEach((connectionId) => send(connectionId, unauthorized));
  connections.clear();
};

const send = (connectionId: string, message: object) =>
  ws.sendText(connectionId, JSON.stringify(message));

// The title IINA shows: the file's metadata title, else its file name.
const getTitleUpdate = (): TitleUpdate => ({
  type: "title",
  title: mpv.getString("media-title") || "No title",
});

// Read from mpv for the same reason as track-list below: IINA's cached
// status can lag behind the events that trigger this.
const getPlaybackUpdate = (): PlaybackUpdate => {
  // Unavailable properties (nothing loaded) don't come back as numbers.
  const number = (name: string) => {
    const value = mpv.getNumber(name);
    return Number.isFinite(value) ? value : 0;
  };
  return {
    type: "playback",
    paused: mpv.getFlag("pause"),
    position: number("time-pos"),
    duration: number("duration"),
    rate: mpv.getFlag("core-idle") ? 0 : number("speed"),
  };
};

// Read mpv's track-list directly instead of core.subtitle: IINA refreshes its
// cached track info asynchronously, so it can still be stale when these
// change events fire.
const getSubtitleUpdate = (): SubtitleUpdate => {
  const subtitles = (mpv.getNative<MpvTrack[]>("track-list") ?? []).filter(
    (track) => track.type === "sub",
  );
  return {
    type: "subtitles",
    tracks: subtitles.map((track) => ({
      id: track.id,
      title: formatTrackTitle(track),
    })),
    currentId: subtitles.find((track) => track.selected)?.id ?? 0,
  };
};

const formatTrackTitle = ({ id, title, lang }: MpvTrack) => {
  const language = lang && lang !== "und" ? `[${lang}]` : "";
  return [title, language].filter(Boolean).join(" ") || `Track ${id}`;
};

const executeCommand = (command: RemoteCommand): CommandResponse => {
  try {
    switch (command.command) {
      case "play":
        core.resume();
        break;
      case "pause":
        core.pause();
        break;
      case "forward":
        core.seek(5, true);
        break;
      case "backward":
        core.seek(-5, true);
        break;
      case "seekTo":
        if (!Number.isFinite(command.position) || command.position! < 0) {
          return { ok: false, error: "Invalid position" };
        }
        mpv.command("seek", [
          String(command.position),
          command.exact === false ? "absolute+keyframes" : "absolute+exact",
        ]);
        break;
      case "setSubtitle":
        if (!Number.isInteger(command.subtitleId)) {
          return { ok: false, error: "Invalid subtitle track" };
        }
        core.subtitle.id = command.subtitleId!;
        break;
      // Same step as IINA's default Shift+G / Shift+F bindings.
      case "subtitleLarger":
        mpv.command("add", ["sub-scale", "0.1"]);
        break;
      case "subtitleSmaller":
        mpv.command("add", ["sub-scale", "-0.1"]);
        break;

      default:
        return { ok: false, error: "Unknown command" };
    }

    return { ok: true };
  } catch (error) {
    return { ok: false, error: "Failed to execute command" };
  }
};

const sendResponse = (connectionId: string, response: CommandResponse) =>
  send(connectionId, response);
