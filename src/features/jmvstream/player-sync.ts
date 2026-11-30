import "server-only";
import {
  expireStaleJmvstreamUploads,
  getJmvstreamLessonVideo,
  getPendingJmvstreamPlayerLessons,
  markJmvstreamAssetInGallery,
  markJmvstreamAssetMovePending,
  markJmvstreamUploadFailed,
  recordJmvstreamAssetMoveFailure,
  recordJmvstreamReadyPlayer,
  touchJmvstreamProcessingAsset,
} from "@/features/jmvstream/asset-persistence";
import { getConfiguredJmvstreamClient } from "@/features/jmvstream/auth";
import { getJmvstreamThumbnailUrlFromPlayerHtml } from "@/features/jmvstream/client";
import { requireJmvstreamCourseFolder } from "@/features/jmvstream/course-folders";
import {
  getJmvstreamVideoPlacement,
  isJmvstreamJobNotFoundError,
  isJmvstreamVideoNotFoundError,
} from "@/features/jmvstream/provider-mapper";
import { isJmvstreamPlayerUrl } from "@/features/videos/jmvstream";
import {
  JMVSTREAM_REQUEST_TIMEOUT_MS,
  readBoundedJmvstreamResponse,
} from "./response-limits";

export interface JmvstreamPlayerSyncResult {
  playerUrl: null | string;
  ready: boolean;
  thumbnailUrl: null | string;
}

export interface JmvstreamPlayerSyncSummary {
  checked: number;
  deadlineReached: boolean;
  failed: number;
  leaseLost: boolean;
  pending: number;
  ready: number;
}

export const resolveJmvstreamPlayerThumbnailUrl = async (
  playerUrl: string | null
): Promise<string | null> => {
  if (!(playerUrl && isJmvstreamPlayerUrl(playerUrl))) {
    return null;
  }

  try {
    const response = await fetch(playerUrl, {
      headers: { "User-Agent": "Mozilla/5.0" },
      redirect: "error",
      signal: AbortSignal.timeout(JMVSTREAM_REQUEST_TIMEOUT_MS),
    });

    if (!response.ok) {
      return null;
    }

    return getJmvstreamThumbnailUrlFromPlayerHtml(
      await readBoundedJmvstreamResponse(response)
    );
  } catch {
    return null;
  }
};

export const syncJmvstreamLessonPlayer = async (
  lessonId: string
): Promise<JmvstreamPlayerSyncResult> => {
  const lessonVideo = await getJmvstreamLessonVideo(lessonId);

  if (!lessonVideo) {
    return { playerUrl: null, ready: false, thumbnailUrl: null };
  }

  const { courseId, videoHash } = lessonVideo;
  const client = await getConfiguredJmvstreamClient();
  const video = await client.getVideo(videoHash).catch(() => null);
  const playerUrl = video?.playerUrl ?? null;
  const galleryUuid = await requireJmvstreamCourseFolder(courseId);

  await moveJmvstreamVideoToCourseFolder({
    client,
    galleryUuid,
    video,
    videoHash,
  });

  if (!(playerUrl && isJmvstreamPlayerUrl(playerUrl))) {
    const jobStatus = await readJmvstreamJobStatus(client, videoHash);

    if (jobStatus === "ERROR") {
      await markJmvstreamUploadFailed({
        lastError: "A JMVStream nao conseguiu processar este video.",
        videoHash,
      });
    } else {
      await touchJmvstreamProcessingAsset(videoHash);
    }

    return { playerUrl: null, ready: false, thumbnailUrl: null };
  }

  const thumbnailUrl = await resolveJmvstreamPlayerThumbnailUrl(playerUrl);
  await recordJmvstreamReadyPlayer({
    courseId,
    durationSeconds: video?.durationSeconds ?? null,
    lessonId,
    playerUrl,
    thumbnailUrl,
    videoHash,
  });

  return { playerUrl, ready: true, thumbnailUrl };
};

export const syncPendingJmvstreamPlayers = async (
  limit = 20,
  deadlineAt = Number.POSITIVE_INFINITY,
  shouldContinue: () => Promise<boolean> = async () => true
): Promise<JmvstreamPlayerSyncSummary> => {
  const summary: JmvstreamPlayerSyncSummary = {
    checked: 0,
    deadlineReached: false,
    failed: 0,
    leaseLost: false,
    pending: 0,
    ready: 0,
  };

  if (Date.now() >= deadlineAt) {
    summary.deadlineReached = true;
    return summary;
  }
  if (!(await shouldContinue())) {
    summary.leaseLost = true;
    return summary;
  }
  await expireStaleJmvstreamUploads();
  if (Date.now() >= deadlineAt) {
    summary.deadlineReached = true;
    return summary;
  }
  if (!(await shouldContinue())) {
    summary.leaseLost = true;
    return summary;
  }
  const lessonIds = await getPendingJmvstreamPlayerLessons(limit);

  for (const lessonId of lessonIds) {
    if (Date.now() >= deadlineAt) {
      summary.deadlineReached = true;
      break;
    }
    if (!(await shouldContinue())) {
      summary.leaseLost = true;
      break;
    }

    summary.checked += 1;
    try {
      const result = await syncJmvstreamLessonPlayer(lessonId);

      if (result.ready) {
        summary.ready += 1;
      } else {
        summary.pending += 1;
      }
    } catch {
      summary.failed += 1;
    }
  }

  return summary;
};

const readJmvstreamJobStatus = async (
  client: Awaited<ReturnType<typeof getConfiguredJmvstreamClient>>,
  videoHash: string
): Promise<string | null> => {
  try {
    return await client.getVideoJobStatus(videoHash);
  } catch (error) {
    if (isJmvstreamJobNotFoundError(error)) {
      return null;
    }

    throw error;
  }
};

export const moveJmvstreamVideoToCourseFolder = async ({
  client,
  galleryUuid,
  video,
  videoHash,
}: {
  client: Awaited<ReturnType<typeof getConfiguredJmvstreamClient>>;
  galleryUuid: string;
  video?: { folderUuid: string | null } | null;
  videoHash: string;
}): Promise<void> => {
  const placement = getJmvstreamVideoPlacement({
    galleryUuid,
    video: video ?? null,
  });

  if (placement === "missing") {
    await markJmvstreamAssetMovePending({ videoHash });
    return;
  }

  if (placement === "already_in_gallery") {
    await markJmvstreamAssetInGallery({ galleryUuid, videoHash });
    return;
  }

  try {
    await client.moveVideo(videoHash, galleryUuid);
    await markJmvstreamAssetInGallery({ galleryUuid, videoHash });
  } catch (error) {
    if (isJmvstreamVideoNotFoundError(error)) {
      await markJmvstreamAssetMovePending({ videoHash });
      return;
    }

    await recordJmvstreamAssetMoveFailure({
      lastError:
        error instanceof Error
          ? `Video pronto, mas ainda nao foi movido para a galeria do curso: ${error.message}`
          : "Video pronto, mas ainda nao foi movido para a galeria do curso.",
      videoHash,
    });
  }
};
