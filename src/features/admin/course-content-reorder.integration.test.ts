import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, describe, expect, it, vi } from "vitest";
import { withVerifiedSslMode } from "@/db/connection-url";

const databaseUrl = process.env.CERTIFICATE_CONCURRENCY_DATABASE_URL;
if (!databaseUrl) {
  throw new Error(
    "CERTIFICATE_CONCURRENCY_DATABASE_URL is required for integration tests."
  );
}

vi.mock("server-only", () => ({}));

import {
  reorderDraftLessons,
  reorderDraftModules,
} from "./course-content-reorder";

const pool = new Pool({
  application_name: "course-content-reorder-integration",
  connectionString: withVerifiedSslMode(databaseUrl),
  max: 2,
});

afterAll(async () => {
  await pool.end();
});

const createDraftCourse = async () => {
  const courseId = randomUUID();
  const publicationId = randomUUID();
  const moduleIds = [randomUUID(), randomUUID()] as const;
  const lessonIds = [randomUUID(), randomUUID(), randomUUID()] as const;

  await pool.query(
    `insert into courses (id, slug, title)
     values ($1, $2, 'Reorder integration course')`,
    [courseId, `reorder-${randomUUID()}`]
  );
  await pool.query(
    `insert into course_publications (id, course_id, publication_number, title_snapshot)
     values ($1, $2, 1, 'Reorder integration course')`,
    [publicationId, courseId]
  );
  for (const [index, moduleId] of moduleIds.entries()) {
    await pool.query(
      `insert into modules (id, course_id, course_publication_id, title, sort_order, status)
       values ($1, $2, $3, $4, $5, 'draft')`,
      [moduleId, courseId, publicationId, `Módulo ${index + 1}`, index + 1]
    );
  }
  const lessonPlacement = [
    { lessonId: lessonIds[0], moduleId: moduleIds[0], sortOrder: 1 },
    { lessonId: lessonIds[1], moduleId: moduleIds[0], sortOrder: 2 },
    { lessonId: lessonIds[2], moduleId: moduleIds[1], sortOrder: 1 },
  ];
  for (const { lessonId, moduleId, sortOrder } of lessonPlacement) {
    await pool.query(
      `insert into lessons (
         id, module_id, course_publication_id, curriculum_key, title, sort_order, status, is_published
       ) values ($1, $2, $3, $4, $5, $6, 'draft', false)`,
      [
        lessonId,
        moduleId,
        publicationId,
        randomUUID(),
        `Aula ${lessonId.slice(0, 4)}`,
        sortOrder,
      ]
    );
  }

  return { courseId, lessonIds, moduleIds };
};

const withTransaction = async <Result>(
  run: (client: import("pg").PoolClient) => Promise<Result>
): Promise<Result> => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
};

const readModuleOrder = async (courseId: string): Promise<string[]> =>
  (
    await pool.query<{ id: string }>(
      "select id from modules where course_id = $1 order by sort_order",
      [courseId]
    )
  ).rows.map(({ id }) => id);

const readLessonPlacement = async (
  moduleIds: readonly string[]
): Promise<{ id: string; module_id: string; sort_order: number }[]> =>
  (
    await pool.query<{ id: string; module_id: string; sort_order: number }>(
      `select l.id, l.module_id, l.sort_order
       from lessons l join modules m on m.id = l.module_id
       where l.module_id = any($1::uuid[])
       order by m.sort_order, l.sort_order`,
      [moduleIds]
    )
  ).rows;

describe("course content reorder on PostgreSQL", () => {
  it("swaps modules despite the unique sort order per publication", async () => {
    const { courseId, moduleIds } = await createDraftCourse();
    try {
      const outcome = await withTransaction((client) =>
        reorderDraftModules(client, {
          courseId,
          orderedModuleIds: [moduleIds[1], moduleIds[0]],
          previousModuleIds: [moduleIds[0], moduleIds[1]],
        })
      );

      expect(outcome).toEqual({
        after: ["Módulo 2", "Módulo 1"],
        before: ["Módulo 1", "Módulo 2"],
        status: "saved",
      });
      expect(await readModuleOrder(courseId)).toEqual([
        moduleIds[1],
        moduleIds[0],
      ]);
    } finally {
      await pool.query("delete from courses where id = $1", [courseId]);
    }
  });

  it("refuses a module order based on a stale view", async () => {
    const { courseId, moduleIds } = await createDraftCourse();
    try {
      const outcome = await withTransaction((client) =>
        reorderDraftModules(client, {
          courseId,
          orderedModuleIds: [moduleIds[0], moduleIds[1]],
          previousModuleIds: [moduleIds[1], moduleIds[0]],
        })
      );

      expect(outcome).toEqual({ status: "stale" });
      expect(await readModuleOrder(courseId)).toEqual([
        moduleIds[0],
        moduleIds[1],
      ]);
    } finally {
      await pool.query("delete from courses where id = $1", [courseId]);
    }
  });

  it("moves a lesson to another module and renumbers both", async () => {
    const { courseId, lessonIds, moduleIds } = await createDraftCourse();
    try {
      const outcome = await withTransaction((client) =>
        reorderDraftLessons(client, {
          courseId,
          groups: [
            {
              lessonIds: [lessonIds[1]],
              moduleId: moduleIds[0],
              previousLessonIds: [lessonIds[0], lessonIds[1]],
            },
            {
              lessonIds: [lessonIds[0], lessonIds[2]],
              moduleId: moduleIds[1],
              previousLessonIds: [lessonIds[2]],
            },
          ],
        })
      );

      expect(outcome.status).toBe("saved");
      expect(await readLessonPlacement(moduleIds)).toEqual([
        { id: lessonIds[1], module_id: moduleIds[0], sort_order: 1 },
        { id: lessonIds[0], module_id: moduleIds[1], sort_order: 1 },
        { id: lessonIds[2], module_id: moduleIds[1], sort_order: 2 },
      ]);
    } finally {
      await pool.query("delete from courses where id = $1", [courseId]);
    }
  });

  it("refuses a lesson order based on a stale view", async () => {
    const { courseId, lessonIds, moduleIds } = await createDraftCourse();
    try {
      const outcome = await withTransaction((client) =>
        reorderDraftLessons(client, {
          courseId,
          groups: [
            {
              lessonIds: [lessonIds[0], lessonIds[1]],
              moduleId: moduleIds[0],
              previousLessonIds: [lessonIds[1], lessonIds[0]],
            },
          ],
        })
      );

      expect(outcome).toEqual({ status: "stale" });
      expect(await readLessonPlacement([moduleIds[0]])).toEqual([
        { id: lessonIds[0], module_id: moduleIds[0], sort_order: 1 },
        { id: lessonIds[1], module_id: moduleIds[0], sort_order: 2 },
      ]);
    } finally {
      await pool.query("delete from courses where id = $1", [courseId]);
    }
  });
});
