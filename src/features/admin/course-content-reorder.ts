import "server-only";

import type { PoolClient } from "pg";
import {
  parseAuthoringUuid,
  parseAuthoringUuidList,
} from "@/features/admin/authoring-input";

/**
 * One module whose lessons the admin renumbered. `previousLessonIds` is the
 * order the admin saw when the drag started; the server refuses the change
 * when the draft no longer has that order, so a stale tab cannot overwrite a
 * newer arrangement.
 */
export interface LessonReorderGroup {
  lessonIds: string[];
  moduleId: string;
  previousLessonIds: string[];
}

export type CourseContentReorderResult =
  | { ok: true }
  | { message: string; ok: false; reason: "failed" | "stale" };

export type CourseContentReorderOutcome =
  | { after: string[]; before: string[]; status: "saved" }
  | { status: "stale" };

type ReorderClient = Pick<PoolClient, "query">;

const MAX_POSTGRES_INTEGER = 2_147_483_647;

export const hasExactlyTheSameIds = (
  actualIds: string[],
  expectedIds: string[]
): boolean =>
  actualIds.length === expectedIds.length &&
  new Set(actualIds).size === actualIds.length &&
  actualIds.every((id) => expectedIds.includes(id));

const hasTheSameOrder = (
  actualIds: readonly string[],
  expectedIds: readonly string[]
): boolean =>
  actualIds.length === expectedIds.length &&
  actualIds.every((id, index) => id === expectedIds[index]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export const parseLessonReorderGroups = (
  value: unknown
): LessonReorderGroup[] => {
  if (!Array.isArray(value)) {
    throw new Error("Invalid lesson order.");
  }

  return value.map((group, index) => {
    if (!isRecord(group)) {
      throw new Error("Invalid lesson order.");
    }

    return {
      lessonIds: parseAuthoringUuidList(
        group.lessonIds,
        `reorderGroups[${index}].lessonIds`
      ),
      moduleId: parseAuthoringUuid(
        group.moduleId,
        `reorderGroups[${index}].moduleId`
      ),
      previousLessonIds: parseAuthoringUuidList(
        group.previousLessonIds,
        `reorderGroups[${index}].previousLessonIds`
      ),
    };
  });
};

/**
 * Sort orders are unique per parent and PostgreSQL checks the index row by
 * row, so the new order is written in two statements: first to a free range
 * above every current value, then to the final 1..n positions.
 */
const getTemporaryPositiveOrderBase = (
  currentOrders: readonly number[],
  itemCount: number
): number => {
  const currentMaximum = currentOrders.reduce(
    (maximum, order) => Math.max(maximum, order),
    0
  );
  const base = currentMaximum + itemCount + 1;
  if (base + Math.max(0, itemCount - 1) > MAX_POSTGRES_INTEGER) {
    throw new Error("A ordem do conteúdo excede o limite suportado.");
  }
  return base;
};

export const reorderDraftModules = async (
  client: ReorderClient,
  {
    courseId,
    orderedModuleIds,
    previousModuleIds,
  }: {
    courseId: string;
    orderedModuleIds: string[];
    previousModuleIds: string[];
  }
): Promise<CourseContentReorderOutcome> => {
  const currentModules = await client.query<{
    id: string;
    sort_order: number;
    title: string;
  }>(
    `
      select m.id, m.title, m.sort_order
      from modules m
      inner join course_publications cp on cp.id = m.course_publication_id
      where m.course_id = $1 and cp.status = 'draft'
      order by m.sort_order
      for update
    `,
    [courseId]
  );
  const currentModuleIds = currentModules.rows.map((module) => module.id);

  if (!hasTheSameOrder(currentModuleIds, previousModuleIds)) {
    return { status: "stale" };
  }
  if (!hasExactlyTheSameIds(orderedModuleIds, currentModuleIds)) {
    throw new Error("Invalid module order.");
  }

  const temporaryOrderBase = getTemporaryPositiveOrderBase(
    currentModules.rows.map((module) => module.sort_order),
    orderedModuleIds.length
  );
  await client.query(
    `
      update modules m
      set sort_order = $3::integer + o.item_order::integer - 1
      from unnest($1::uuid[]) with ordinality as o(id, item_order)
      where m.id = o.id and m.course_id = $2
    `,
    [orderedModuleIds, courseId, temporaryOrderBase]
  );
  await client.query(
    `
      update modules m
      set sort_order = o.item_order::integer, updated_at = now()
      from unnest($1::uuid[]) with ordinality as o(id, item_order)
      where m.id = o.id and m.course_id = $2
    `,
    [orderedModuleIds, courseId]
  );

  const moduleTitleById = new Map(
    currentModules.rows.map((module) => [module.id, module.title])
  );
  return {
    after: orderedModuleIds.map(
      (moduleId) => moduleTitleById.get(moduleId) ?? moduleId
    ),
    before: currentModules.rows.map((module) => module.title),
    status: "saved",
  };
};

export const reorderDraftLessons = async (
  client: ReorderClient,
  { courseId, groups }: { courseId: string; groups: LessonReorderGroup[] }
): Promise<CourseContentReorderOutcome> => {
  const moduleIds = groups.map((group) => group.moduleId);
  const orderedLessonIds = groups.flatMap((group) => group.lessonIds);

  if (
    moduleIds.length === 0 ||
    new Set(moduleIds).size !== moduleIds.length ||
    new Set(orderedLessonIds).size !== orderedLessonIds.length
  ) {
    throw new Error("Invalid lesson order.");
  }

  const modules = await client.query<{
    course_publication_id: string;
    id: string;
    title: string;
  }>(
    `
      select m.id, m.course_publication_id, m.title
      from modules m
      inner join course_publications cp on cp.id = m.course_publication_id
      where m.course_id = $1 and m.id = any($2::uuid[]) and cp.status = 'draft'
      for update
    `,
    [courseId, moduleIds]
  );

  if (modules.rows.length !== moduleIds.length) {
    throw new Error("Invalid lesson module.");
  }

  const coursePublicationId = modules.rows[0]?.course_publication_id;
  if (
    !coursePublicationId ||
    modules.rows.some(
      (module) => module.course_publication_id !== coursePublicationId
    )
  ) {
    throw new Error("Invalid lesson publication.");
  }

  const currentLessons = await client.query<{
    id: string;
    module_id: string;
    module_title: string;
    sort_order: number;
    title: string;
  }>(
    `
      select l.id, l.module_id, l.title, l.sort_order, m.title as module_title
      from lessons l
      join modules m on m.id = l.module_id
      where l.module_id = any($1::uuid[])
      order by m.sort_order, l.sort_order
      for update of l
    `,
    [moduleIds]
  );

  const isStale = groups.some(
    (group) =>
      !hasTheSameOrder(
        currentLessons.rows
          .filter((lesson) => lesson.module_id === group.moduleId)
          .map((lesson) => lesson.id),
        group.previousLessonIds
      )
  );
  if (isStale) {
    return { status: "stale" };
  }
  if (
    !hasExactlyTheSameIds(
      orderedLessonIds,
      currentLessons.rows.map((lesson) => lesson.id)
    )
  ) {
    throw new Error("Invalid lesson order.");
  }

  const temporaryOrderBase = getTemporaryPositiveOrderBase(
    currentLessons.rows.map((lesson) => lesson.sort_order),
    orderedLessonIds.length
  );
  await client.query(
    `
      update lessons l
      set sort_order = $2::integer + o.item_order::integer - 1
      from unnest($1::uuid[]) with ordinality as o(id, item_order)
      where l.id = o.id
    `,
    [orderedLessonIds, temporaryOrderBase]
  );

  const finalPlacement = groups.flatMap((group) =>
    group.lessonIds.map((lessonId, index) => ({
      lessonId,
      moduleId: group.moduleId,
      position: index + 1,
    }))
  );
  await client.query(
    `
      update lessons l
      set sort_order = o.item_order, module_id = o.module_id, updated_at = now()
      from unnest($1::uuid[], $2::uuid[], $3::integer[])
        as o(id, module_id, item_order)
      where l.id = o.id
    `,
    [
      finalPlacement.map((placement) => placement.lessonId),
      finalPlacement.map((placement) => placement.moduleId),
      finalPlacement.map((placement) => placement.position),
    ]
  );

  const lessonTitleById = new Map(
    currentLessons.rows.map((lesson) => [lesson.id, lesson.title])
  );
  const moduleTitleById = new Map(
    modules.rows.map((module) => [module.id, module.title])
  );
  return {
    after: finalPlacement.map(
      ({ lessonId, moduleId }) =>
        `${moduleTitleById.get(moduleId) ?? "Módulo"} · ${lessonTitleById.get(lessonId) ?? lessonId}`
    ),
    before: currentLessons.rows.map(
      (lesson) => `${lesson.module_title} · ${lesson.title}`
    ),
    status: "saved",
  };
};
