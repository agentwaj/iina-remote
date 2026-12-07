// The parts of details.ts that decide what to look up and which result to
// trust. The network and image steps are checked against IINA itself.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

const { parseFileName, pickMatch } = await import("../src/details.ts");

describe("parseFileName", () => {
  const cases = {
    "The.Bear.S02E05.1080p.WEB-DL.x265.mkv": { title: "The Bear", isEpisode: true },
    "the bear s02 e05.mkv": { title: "the bear", isEpisode: true },
    "Succession 2x05 Retired Janitors.mp4": { title: "Succession", isEpisode: true },
    "[SubsPlease] Frieren - 05 (1080p) [ABCD1234].mkv": { title: "Frieren", isEpisode: true },
    "The.Matrix.1999.2160p.UHD.BluRay.mkv": { title: "The Matrix", year: 1999, isEpisode: false },
    "The Matrix (1999).mkv": { title: "The Matrix", year: 1999, isEpisode: false },
    "1917.2019.1080p.mkv": { title: "1917", year: 2019, isEpisode: false },
    "Blade.Runner.2049.2017.1080p.mkv": { title: "Blade Runner 2049", year: 2017, isEpisode: false },
    // 2049 is too far ahead to be a release year.
    "Blade Runner 2049.mkv": { title: "Blade Runner 2049", isEpisode: false },
    "Heat.mkv": { title: "Heat", isEpisode: false },
    "Some_Home_Video.MOV": { title: "Some Home Video", isEpisode: false },
  };
  for (const [fileName, expected] of Object.entries(cases)) {
    test(fileName, () => assert.deepEqual(parseFileName(fileName), expected));
  }

  test("gives nothing when no title is left", () => {
    assert.equal(parseFileName("1080p.mkv"), undefined);
    assert.equal(parseFileName("[group].mkv"), undefined);
  });
});

describe("pickMatch", () => {
  const suggestions = [
    { id: "tt0133093", title: "The Matrix", year: 1999, kind: "movie" },
    { id: "in0000304", title: "The Matrix", year: undefined, kind: undefined },
    { id: "tt0234215", title: "The Matrix Reloaded", year: 2003, kind: "movie" },
    { id: "tt7660850", title: "Succession", year: 2018, kind: "tvSeries" },
    { id: "tt0254490", title: "Succession", year: 1992, kind: "movie" },
  ];
  const pick = (parsed) => pickMatch(parsed, suggestions)?.id;

  test("takes the exact title from the right year", () => {
    assert.equal(pick({ title: "The Matrix", year: 1999, isEpisode: false }), "tt0133093");
    assert.equal(pick({ title: "Succession", year: 1992, isEpisode: false }), "tt0254490");
  });

  test("allows a year off by one", () => {
    assert.equal(pick({ title: "the matrix", year: 2000, isEpisode: false }), "tt0133093");
  });

  test("an episode only matches a series", () => {
    assert.equal(pick({ title: "Succession", isEpisode: true }), "tt7660850");
  });

  test("without a year, takes IMDb's first exact match", () => {
    assert.equal(pick({ title: "Succession", isEpisode: false }), "tt7660850");
  });

  test("refuses anything that isn't an exact title match", () => {
    assert.equal(pick({ title: "Matrix", isEpisode: false }), undefined);
    assert.equal(pick({ title: "The Matrix Re", isEpisode: false }), undefined);
  });

  test("refuses the right title from the wrong year", () => {
    assert.equal(pick({ title: "The Matrix", year: 2021, isEpisode: false }), undefined);
  });
});
