// Finds artwork and an IMDb rating for the file playing, with no API keys:
// a poster saved next to the file, else IMDb's search-box suggestions (an
// unofficial endpoint that also gives the IMDb ID), and the rating from
// IMDb's free ratings file, downloaded weekly and searched locally.
//
// Network and image work goes through curl, sips and base64 (all built into
// macOS) via utils.exec, as utils.ts does for its system tools.

export interface Details {
  // A JPEG, base64-encoded, at most 600 px on its longest side.
  artwork: string | null;
  imdb: { rating: number; votes: number } | null;
  // From the IMDb match, never guessed from the file name.
  year: number | null;
}

export interface ParsedName {
  title: string;
  year?: number;
  isEpisode: boolean;
}

interface Suggestion {
  id: string;
  title: string;
  year?: number;
  kind?: string;
  imageUrl?: string;
}

const ratingsUrl = "https://datasets.imdbws.com/title.ratings.tsv.gz";
const ratingsPath = "@data/title.ratings.tsv";
const ratingsMaxAge = 7 * 24 * 60 * 60; // seconds
const artworkSize = 600;

const seriesKinds = ["tvSeries", "tvMiniSeries"];
const movieKinds = ["movie", "tvMovie", "video", "tvSpecial", "short"];

// Where Plex, Kodi and Jellyfin look for a poster: named after the file, or
// for the whole folder. The parent folder covers "Show/Season 1/episode.mkv".
const posterNames = (base: string) => [
  `${base}-poster.jpg`,
  `${base}.jpg`,
  `${base}-poster.png`,
  `${base}.png`,
  "poster.jpg",
  "poster.png",
  "folder.jpg",
  "folder.png",
  "cover.jpg",
  "cover.png",
];
const parentPosterNames = ["poster.jpg", "poster.png", "folder.jpg", "folder.png"];

export const findDetails = async (path: string): Promise<Details> => {
  // Streams (YouTube and the like) aren't on IMDb and have no folder.
  if (!path || path.includes("://")) return { artwork: null, imdb: null, year: null };

  const fileName = path.split("/").pop() ?? "";
  const parsed = parseFileName(fileName);
  // Each part fails on its own, so being offline still shows a local poster.
  const match = parsed ? await reported("search IMDb", search(parsed)) : undefined;

  const localPoster = findLocalPoster(path);
  const [artwork, imdb] = await Promise.all([
    localPoster
      ? reported("read the poster", encodeArtwork(localPoster))
      : match?.imageUrl
        ? reported("download the poster", downloadArtwork(match.imageUrl))
        : null,
    match ? reported("look up the IMDb rating", lookUpRating(match.id)) : null,
  ]);
  return { artwork, imdb, year: match?.year ?? null };
};

// The app just shows no artwork or rating; the reason goes to IINA's log.
const reported = <T>(action: string, promise: Promise<T>) =>
  promise.catch((error) => {
    iina.console.error(`IINA Remote: couldn't ${action} for this file: ${error}`);
    return null;
  });

// --- File names ----------------------------------------------------------

const qualityTokens =
  /\b(2160p|1080p|720p|576p|480p|4k|uhd|hdr|hdr10|dv|web ?dl|webrip|web|bluray|blu ray|brrip|bdrip|dvdrip|hdtv|x264|x265|h ?26[45]|hevc|avc|aac|ac3|dts|remux|proper|repack|extended|unrated|imax|criterion)\b/i;
const episodeMarkers = [
  /\bs\d{1,2} ?e\d{1,3}\b/i, // S02E05, S02 E05
  /\b\d{1,2}x\d{2,3}\b/, // 2x05
  /\bseason \d+\b/i,
  / - \d{1,3}\b/, // anime: "Show - 05"
];

// "The.Bear.S02E05.1080p.WEB-DL.mkv" → { title: "The Bear", isEpisode: true }
export const parseFileName = (fileName: string): ParsedName | undefined => {
  const name = fileName
    .replace(/\.[a-z0-9]{2,4}$/i, "") // extension
    .replace(/\[[^\]]*\]|\{[^}]*\}/g, " ") // [group] {tags}
    .replace(/[._()]/g, " ")
    .replace(/\s+/g, " ");

  let cut = name.length;
  let isEpisode = false;
  for (const marker of episodeMarkers) {
    const index = name.search(marker);
    if (index >= 0 && index < cut) {
      cut = index;
      isEpisode = true;
    }
  }
  const quality = name.search(qualityTokens);
  if (quality >= 0 && quality < cut) cut = quality;

  // The last plausible year with something before it, so "1917 2019" is
  // 1917 from 2019, and "Blade Runner 2049 2017" keeps 2049 in the title.
  let year: number | undefined;
  const latestYear = new Date().getFullYear() + 1;
  for (const found of name.slice(0, cut).matchAll(/\b(19\d\d|20\d\d)\b/g)) {
    const value = Number(found[1]);
    if (value <= latestYear && found.index! > 0) {
      year = value;
      cut = found.index!;
    }
  }

  const title = name.slice(0, cut).replace(/[\s-]+$/, "").trim();
  if (!title) return undefined;
  return year ? { title, year, isEpisode } : { title, isEpisode };
};

// --- IMDb search ---------------------------------------------------------

const normalize = (title: string) =>
  title
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9 ]/g, "")
    .replace(/\s+/g, " ")
    .trim();

// Only an exact title match counts, and for movies the year too when the file
// name has one: a missing poster is better than another film's.
export const pickMatch = (
  parsed: ParsedName,
  suggestions: Suggestion[],
): Suggestion | undefined => {
  const wanted = normalize(parsed.title);
  const kinds = parsed.isEpisode ? seriesKinds : [...movieKinds, ...seriesKinds];
  const candidates = suggestions.filter(
    (s) =>
      s.id.startsWith("tt") &&
      s.kind !== undefined &&
      kinds.includes(s.kind) &&
      normalize(s.title) === wanted,
  );
  if (parsed.year && !parsed.isEpisode) {
    return candidates.find((s) => s.year && Math.abs(s.year - parsed.year!) <= 1);
  }
  // Without a year, IMDb's own ranking (popularity) decides.
  return candidates[0];
};

const search = async (parsed: ParsedName): Promise<Suggestion | undefined> => {
  const query = parsed.title.toLowerCase();
  const first = /^[a-z0-9]/.test(query) ? query[0] : "x";
  const url = `https://v2.sg.media-imdb.com/suggestion/${first}/${encodeURIComponent(query)}.json`;
  const { stdout } = await curl(["--max-time", "10", url]);

  const response = JSON.parse(stdout) as {
    d?: { id: string; l: string; y?: number; qid?: string; i?: { imageUrl?: string } }[];
  };
  const suggestions = (response.d ?? []).map((d) => ({
    id: d.id,
    title: d.l,
    year: d.y ?? undefined,
    kind: d.qid ?? undefined,
    imageUrl: d.i?.imageUrl,
  }));
  return pickMatch(parsed, suggestions);
};

// --- Ratings -------------------------------------------------------------

const lookUpRating = async (imdbId: string) => {
  if (!/^tt\d+$/.test(imdbId)) throw new Error(`Unexpected IMDb ID: ${imdbId}`);
  await ensureRatingsFile();

  // grep exits 1 when the title has no rating yet (too few votes).
  const path = iina.utils.resolvePath(ratingsPath);
  const result = await iina.utils.exec("/usr/bin/grep", ["-m1", `^${imdbId}\t`, path]);
  if (result.status === 1) return null;
  if (result.status !== 0) throw new Error(`Couldn't read IMDb ratings: ${result.stderr}`);

  const [, rating, votes] = result.stdout.trim().split("\t");
  return { rating: Number(rating), votes: Number(votes) };
};

// Waits for the first download; after that, a stale file is still used while
// a fresh one downloads, since ratings barely move in a week.
let ratingsRefresh: Promise<void> | undefined;

const ensureRatingsFile = async () => {
  const age = await ratingsAge();
  if (age !== undefined && age < ratingsMaxAge) return;

  ratingsRefresh ??= downloadRatings().finally(() => (ratingsRefresh = undefined));
  if (age === undefined) {
    await ratingsRefresh;
  } else {
    ratingsRefresh.catch((error) =>
      iina.console.error(`IINA Remote: couldn't refresh the IMDb ratings: ${error}`),
    );
  }
};

const ratingsAge = async () => {
  const path = iina.utils.resolvePath(ratingsPath);
  const result = await iina.utils.exec("/usr/bin/stat", ["-f", "%m", path]);
  if (result.status !== 0) return undefined;
  return Date.now() / 1000 - Number(result.stdout.trim());
};

// To a temporary name first: other IINA windows may be reading the old file,
// or downloading too.
const downloadRatings = async () => {
  const path = iina.utils.resolvePath(ratingsPath);
  const temporary = `${path}.${uniqueSuffix()}.gz`;
  await curl(["--max-time", "120", "--create-dirs", "-o", temporary, ratingsUrl]);
  await run("/usr/bin/gunzip", ["-f", temporary]);
  await run("/bin/mv", ["-f", temporary.replace(/\.gz$/, ""), path]);
};

// --- Artwork -------------------------------------------------------------

const findLocalPoster = (path: string) => {
  const parts = path.split("/");
  const fileName = parts.pop()!;
  const folder = parts.join("/");
  const parent = parts.slice(0, -1).join("/");
  const base = fileName.replace(/\.[^.]+$/, "");

  const candidates = [
    ...posterNames(base).map((name) => `${folder}/${name}`),
    ...(parent ? parentPosterNames.map((name) => `${parent}/${name}`) : []),
  ];
  return candidates.find((candidate) => iina.file.exists(candidate));
};

const downloadArtwork = async (imageUrl: string) => {
  // IMDb's image server resizes on request; the originals are ~2000 px.
  const sized = imageUrl.replace(/\._V1_.*\.jpg$/, `._V1_SX${artworkSize}.jpg`);
  const temporary = iina.utils.resolvePath(`@tmp/poster-${uniqueSuffix()}.jpg`);
  await curl(["--max-time", "15", "--create-dirs", "-o", temporary, sized]);
  try {
    return await encodeArtwork(temporary);
  } finally {
    await iina.utils.exec("/bin/rm", ["-f", temporary]);
  }
};

// Resized and re-encoded whatever its source, so the WebSocket message stays
// small (about 100 KB) and the app only ever gets a JPEG.
const encodeArtwork = async (source: string) => {
  const output = iina.utils.resolvePath(`@tmp/artwork-${uniqueSuffix()}.jpg`);
  try {
    // sips won't create the folder, and IINA may not have yet.
    await run("/bin/mkdir", ["-p", output.slice(0, output.lastIndexOf("/"))]);
    await run("/usr/bin/sips", [
      "-Z", String(artworkSize),
      "-s", "format", "jpeg",
      "-s", "formatOptions", "80",
      source,
      "--out", output,
    ]);
    const { stdout } = await run("/usr/bin/base64", ["-i", output]);
    return stdout.trim();
  } finally {
    await iina.utils.exec("/bin/rm", ["-f", output]);
  }
};

// --- Helpers -------------------------------------------------------------

const run = async (file: string, args: string[]) => {
  const result = await iina.utils.exec(file, args);
  if (result.status !== 0) {
    throw new Error(`${file.split("/").pop()} failed (${result.status}): ${result.stderr.trim()}`);
  }
  return result;
};

// -f makes HTTP errors fail instead of saving the error page.
const curl = (args: string[]) => run("/usr/bin/curl", ["-sSfL", ...args]);

let counter = 0;
const uniqueSuffix = () => `${Date.now()}-${counter++}-${Math.floor(Math.random() * 1e6)}`;
