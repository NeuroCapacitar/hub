import type { ClientRect, CollisionDescriptor } from "@dnd-kit/core";
import { describe, expect, it } from "vitest";
import {
  courseBuilderCollisionDetection,
  getAffectedLessonReorderGroups,
} from "./course-builder-reorder";

describe("getAffectedLessonReorderGroups", () => {
  it("renumbers both modules when an admin moves a lesson between them", () => {
    const previousLessons = [
      { id: "lesson-1", moduleId: "module-a" },
      { id: "lesson-2", moduleId: "module-a" },
      { id: "lesson-3", moduleId: "module-b" },
    ];
    const currentLessons = [
      { id: "lesson-1", moduleId: "module-a" },
      { id: "lesson-3", moduleId: "module-b" },
      { id: "lesson-2", moduleId: "module-b" },
    ];

    expect(
      getAffectedLessonReorderGroups({
        activeLessonId: "lesson-2",
        currentLessons,
        previousLessons,
      })
    ).toEqual([
      {
        lessonIds: ["lesson-1"],
        moduleId: "module-a",
        previousLessonIds: ["lesson-1", "lesson-2"],
      },
      {
        lessonIds: ["lesson-3", "lesson-2"],
        moduleId: "module-b",
        previousLessonIds: ["lesson-3"],
      },
    ]);
  });

  it("returns only the current module for an in-module reorder", () => {
    const lessons = [
      { id: "lesson-2", moduleId: "module-a" },
      { id: "lesson-1", moduleId: "module-a" },
    ];

    expect(
      getAffectedLessonReorderGroups({
        activeLessonId: "lesson-1",
        currentLessons: lessons,
        previousLessons: [...lessons].reverse(),
      })
    ).toEqual([
      {
        lessonIds: ["lesson-2", "lesson-1"],
        moduleId: "module-a",
        previousLessonIds: ["lesson-1", "lesson-2"],
      },
    ]);
  });

  it("returns nothing when the lesson ends where it started", () => {
    const lessons = [
      { id: "lesson-1", moduleId: "module-a" },
      { id: "lesson-2", moduleId: "module-a" },
    ];

    expect(
      getAffectedLessonReorderGroups({
        activeLessonId: "lesson-1",
        currentLessons: lessons,
        previousLessons: lessons,
      })
    ).toEqual([]);
  });
});

const rectAt = (top: number): ClientRect => ({
  bottom: top + 40,
  height: 40,
  left: 0,
  right: 400,
  top,
  width: 400,
});

const droppable = (id: string, type: "lesson" | "module") => ({
  data: { current: { type } },
  disabled: false,
  id,
  key: id,
  node: { current: null },
  rect: { current: null },
});

describe("courseBuilderCollisionDetection", () => {
  const droppableContainers = [
    droppable("module-a", "module"),
    droppable("lesson-1", "lesson"),
    droppable("module-b", "module"),
  ];
  const droppableRects = new Map([
    ["module-a", rectAt(0)],
    ["lesson-1", rectAt(300)],
    ["module-b", rectAt(600)],
  ]);
  const collide = (type: "lesson" | "module"): CollisionDescriptor[] =>
    courseBuilderCollisionDetection({
      active: {
        data: { current: { type } },
        id: "active",
        rect: { current: { initial: null, translated: null } },
      },
      collisionRect: rectAt(310),
      droppableContainers,
      droppableRects,
      pointerCoordinates: null,
    } as unknown as Parameters<
      typeof courseBuilderCollisionDetection
    >[0]) as CollisionDescriptor[];

  it("resolves a dragged module only against other modules", () => {
    expect(collide("module")[0]?.id).toBe("module-b");
  });

  it("lets a dragged lesson land on the nearest lesson", () => {
    expect(collide("lesson")[0]?.id).toBe("lesson-1");
  });
});
