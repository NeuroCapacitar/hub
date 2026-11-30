import { describe, expect, it } from "vitest";
import type { ProseMirrorJson } from "./lesson-content";
import {
  calculateLessonDurationBreakdown,
  countTextWords,
  estimateReadingDurationSeconds,
  preserveSyncedVideoDuration,
} from "./lesson-duration";

const document: ProseMirrorJson = {
  type: "doc",
  content: [
    {
      type: "heading",
      attrs: { level: 2 },
      content: [{ type: "text", text: "Introducao ao modulo" }],
    },
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Leia este conteudo com atencao." },
        { type: "hardBreak" },
        { type: "text", text: "Depois revise os principais conceitos." },
      ],
    },
  ],
};

describe("lesson duration estimation", () => {
  it("counts words from a Tiptap JSON document", () => {
    expect(countTextWords(document)).toBe(13);
  });

  it("estimates reading duration at 260 words per minute without minute rounding", () => {
    expect(estimateReadingDurationSeconds(0)).toBe(0);
    expect(estimateReadingDurationSeconds(1)).toBe(1);
    expect(estimateReadingDurationSeconds(13)).toBe(3);
    expect(estimateReadingDurationSeconds(260)).toBe(60);
    expect(estimateReadingDurationSeconds(261)).toBe(60);
  });

  it("sums video duration and estimated text duration into the lesson total", () => {
    expect(
      calculateLessonDurationBreakdown({
        textDocument: document,
        videoDurationSeconds: 125,
      })
    ).toEqual({
      textDurationSeconds: 3,
      textWordCount: 13,
      totalDurationSeconds: 128,
      videoDurationSeconds: 125,
    });
  });
});

describe("synced JMVStream video duration", () => {
  const submitted = {
    textDurationSeconds: 30,
    textWordCount: 130,
    totalDurationSeconds: 30,
    videoDurationSeconds: 0,
  };

  it("keeps the stored provider length when a stale form submits zero", () => {
    expect(
      preserveSyncedVideoDuration({
        breakdown: submitted,
        current: { video_duration_seconds: 312, video_external_id: "video-1" },
        videoExternalId: "video-1",
      })
    ).toEqual({
      textDurationSeconds: 30,
      textWordCount: 130,
      totalDurationSeconds: 342,
      videoDurationSeconds: 312,
    });
  });

  it("uses the submitted length when the Lesson changes video", () => {
    expect(
      preserveSyncedVideoDuration({
        breakdown: submitted,
        current: { video_duration_seconds: 312, video_external_id: "video-1" },
        videoExternalId: "video-2",
      })
    ).toBe(submitted);
  });

  it("uses the submitted length before any sync and for manual links", () => {
    expect(
      preserveSyncedVideoDuration({
        breakdown: submitted,
        current: { video_duration_seconds: 0, video_external_id: "video-1" },
        videoExternalId: "video-1",
      })
    ).toBe(submitted);
    expect(
      preserveSyncedVideoDuration({
        breakdown: submitted,
        current: { video_duration_seconds: 312, video_external_id: null },
        videoExternalId: null,
      })
    ).toBe(submitted);
    expect(
      preserveSyncedVideoDuration({
        breakdown: submitted,
        current: undefined,
        videoExternalId: "video-1",
      })
    ).toBe(submitted);
  });
});
