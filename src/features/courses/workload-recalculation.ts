import "server-only";
import type { PoolClient } from "pg";
import { deriveCourseWorkloadHours } from "@/features/courses/presentation";
import { resolveCourseWorkloadHours } from "@/features/courses/workload";

/**
 * Recalculates workload inside a caller-owned transaction. The caller must
 * already hold the Course content-release lock.
 */
export const recalculateCourseWorkloadHoursWithClient = async (
  client: PoolClient,
  courseId: string
): Promise<number> => {
  const course = await client.query<{
    workload_hours_override: number | null;
  }>("select workload_hours_override from courses where id = $1 limit 1", [
    courseId,
  ]);
  const workloadOverride = course.rows[0]?.workload_hours_override ?? null;
  const publications = await client.query<{
    id: string;
    workload_hours_snapshot: number;
    status: "draft" | "published";
  }>(
    `
      select id, status, workload_hours_snapshot
      from course_publications
      where course_id = $1 and status in ('draft', 'published')
      order by case status when 'draft' then 0 else 1 end, publication_number desc
    `,
    [courseId]
  );
  const draftPublication = publications.rows.find(
    (publication) => publication.status === "draft"
  );
  const publishedPublication = publications.rows.find(
    (publication) => publication.status === "published"
  );
  const coursePublication = draftPublication ?? publishedPublication;

  if (!coursePublication) {
    const effectiveWorkloadHours = resolveCourseWorkloadHours(
      0,
      workloadOverride
    );
    await client.query(
      "update courses set workload_hours = $1, updated_at = now() where id = $2",
      [effectiveWorkloadHours, courseId]
    );
    return effectiveWorkloadHours;
  }

  const { rows } = await client.query<{ duration_seconds: number }>(
    `
      select l.duration_seconds
      from lessons l
      join modules m on m.id = l.module_id
      where l.course_publication_id = $1
        and m.status = 'active'
        and l.status = 'active'
    `,
    [coursePublication.id]
  );
  const derivedWorkloadHours = deriveCourseWorkloadHours(
    rows.map((row) => row.duration_seconds)
  );

  await client.query(
    `
      update course_publications
      set workload_hours_snapshot = $1,
          updated_at = now()
      where id = $2
    `,
    [derivedWorkloadHours, coursePublication.id]
  );

  const publishedWorkloadHours =
    publishedPublication && publishedPublication.id !== coursePublication.id
      ? publishedPublication.workload_hours_snapshot
      : derivedWorkloadHours;
  const effectiveWorkloadHours = resolveCourseWorkloadHours(
    publishedWorkloadHours,
    workloadOverride
  );
  await client.query(
    `
      update courses
      set workload_hours = $1,
          updated_at = now()
      where id = $2
    `,
    [effectiveWorkloadHours, courseId]
  );
  return effectiveWorkloadHours;
};
