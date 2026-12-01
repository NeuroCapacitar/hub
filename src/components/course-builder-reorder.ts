import { type CollisionDetection, closestCenter } from "@dnd-kit/core";
import type { LessonReorderGroup } from "@/features/admin/course-content-reorder";

export interface CourseBuilderLesson {
  id: string;
  moduleId: string;
}

const getModuleLessonIds = (
  lessons: readonly CourseBuilderLesson[],
  moduleId: string
): string[] =>
  lessons
    .filter((lesson) => lesson.moduleId === moduleId)
    .map((lesson) => lesson.id);

const hasTheSameOrder = (
  left: readonly string[],
  right: readonly string[]
): boolean =>
  left.length === right.length &&
  left.every((id, index) => id === right[index]);

/**
 * Compares the arrangement at the end of a drag with the one at its start and
 * returns the modules the moved lesson left and entered. The result is empty
 * when nothing changed, so the caller saves only real moves, whichever item
 * happened to be under the pointer on drop.
 */
export const getAffectedLessonReorderGroups = ({
  activeLessonId,
  currentLessons,
  previousLessons,
}: {
  activeLessonId: string;
  currentLessons: readonly CourseBuilderLesson[];
  previousLessons: readonly CourseBuilderLesson[];
}): LessonReorderGroup[] => {
  const previousLesson = previousLessons.find(
    (lesson) => lesson.id === activeLessonId
  );
  const currentLesson = currentLessons.find(
    (lesson) => lesson.id === activeLessonId
  );

  if (!(previousLesson && currentLesson)) {
    return [];
  }

  const groups = Array.from(
    new Set([previousLesson.moduleId, currentLesson.moduleId]),
    (moduleId) => ({
      lessonIds: getModuleLessonIds(currentLessons, moduleId),
      moduleId,
      previousLessonIds: getModuleLessonIds(previousLessons, moduleId),
    })
  );

  const hasChanged = groups.some(
    (group) => !hasTheSameOrder(group.lessonIds, group.previousLessonIds)
  );
  return hasChanged ? groups : [];
};

/**
 * Modules and their lessons share one drag context. A dragged module must only
 * collide with other modules: otherwise the lessons of an expanded module win
 * the closest-center test and the drop resolves to a lesson id.
 */
export const courseBuilderCollisionDetection: CollisionDetection = (args) => {
  if (args.active.data.current?.type !== "module") {
    return closestCenter(args);
  }

  return closestCenter({
    ...args,
    droppableContainers: args.droppableContainers.filter(
      (container) => container.data.current?.type === "module"
    ),
  });
};
