import { createApp } from "../interfaces/http/app.js";
import { createManagers } from "../infrastructure/persistence/mongo.js";
import { log } from "../interfaces/http/logger.js";
import { schedulerRun } from "../application/ops.js";
import { prepareInstagramEditorial } from "../application/instagram-editorial.js";
import { argentinaParts, scheduleDueRecurringStories } from "../application/recurring-story-publisher.js";
import { refreshInstagramLoginToken } from "../application/instagram-token-refresher.js";
import {
  dailyStoryLimit,
  dailyStoryWindowFor,
  isEditorialJobDue,
  rejectedDailyEditorialFallback,
} from "../application/editorial-scheduler.js";
import { dailyEditorialStoryLaneFor } from "../application/editorial-lanes.js";
import { dispatchPendingMcpEvents } from "../application/mcp-event-dispatcher.js";
import { hasVerifiedDailyOriginalVisual } from "../application/content-manager.js";

const port = Number(process.env.PORT ?? 8787);
const {
  persistence,
  manager,
  press,
  platform,
  users,
  directory,
  monetization,
  mcpOAuth,
  instagramConnections,
  editorialVoice,
  mail,
  media,
  socialTemplates,
  socialSeries,
  instagramTrustedCollaborators,
  aiNews,
  bugReports,
  editorialCatalog: editorialCatalogStore,
} = await createManagers();
const app = await createApp(
  manager,
  press,
  undefined,
  users,
  directory,
  monetization,
  mcpOAuth,
  instagramConnections,
  editorialVoice,
  mail,
  undefined,
  media,
  platform,
  socialTemplates,
  instagramTrustedCollaborators,
  socialSeries,
  aiNews,
  bugReports,
  editorialCatalogStore,
);

app.listen(port, () => log("info", "server_started", { port }));

const interval = Number(process.env.SCHEDULER_INTERVAL_MS ?? 30_000);
const completedFeedSlots = new Set<string>();
let weeklyNewsAttemptsDate = "";
let weeklyNewsAttempts = 0;
const completedStoryWindows = new Set<string>();
let editorialDay = "";
let metricsHour = "";
const mcpEventScanState: { cursor?: string } = {};
const recentEditorialContent = async () => {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  return (await manager.store.list())
    .filter(
      (item) =>
        item.status === "published" ||
        (item.updatedAt >= since && ["draft", "review", "approved", "scheduled", "publishing"].includes(item.status)),
    )
    .map((item) => ({
      title: item.title,
      summary: item.summary,
      sourceUrls: item.source?.match(/https:\/\/[^\s<>;,)]+/g) ?? [],
    }));
};
const timer = setInterval(
  () =>
    void schedulerRun(async () => {
      await manager.publishDue();
      if (process.env.MCP_EVENTS_ENABLED === "true" && persistence?.mcpOAuth) {
        try {
          const result = await dispatchPendingMcpEvents(manager.store, persistence.mcpOAuth, {
            enabled: true,
            scanState: mcpEventScanState,
            pageSize: 100,
          });
          if (result.status === "ran" && (result.delivered > 0 || result.retried > 0 || result.obsolete > 0))
            log("info", "mcp_event_delivery_cycle", {
              delivered: result.delivered,
              retried: result.retried,
              obsolete: result.obsolete,
            });
        } catch (error) {
          log("warn", "mcp_event_delivery_cycle_failed", {
            errorType: error instanceof Error ? error.name : "UnknownError",
          });
        }
      }
      const argentinaNow = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Argentina/Buenos_Aires" }));
      const dateKey = new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Argentina/Buenos_Aires",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date());
      if (
        aiNews &&
        socialTemplates &&
        (dateKey === "2026-12-20" || isEditorialJobDue(argentinaNow.getHours(), argentinaNow.getMinutes(), 9)) &&
        !completedFeedSlots.has(dateKey)
      ) {
        const occupant = await manager.dailyInstagramOccupant(dateKey);
        if (occupant) {
          log("info", "ai_news_daily_quota_occupied", {
            correlationId: `editorial-news:${dateKey}`,
            contentId: occupant.id,
            status: occupant.status,
          });
          if (occupant.status === "published" || occupant.instagramPublicationState === "published")
            completedFeedSlots.add(dateKey);
        } else {
          const template = await socialTemplates.findBySlug("noticia-musical");
          if (!template || template.outputType !== "post" || template.status !== "published") {
            log("warn", "ai_news_feed_template_unavailable", { correlationId: `editorial-news:${dateKey}` });
            completedFeedSlots.add(dateKey);
          } else {
            const slots = [
              // One real rollout-day cycle uses the same daily claim and queue.
              { time: dateKey === "2026-12-20" ? "00:00" : "09:00", retry: undefined },
              { time: "09:15", retry: "0915" as const },
              { time: "14:15", retry: "1415" as const },
            ];
            const time = argentinaParts(new Date()).time;
            for (const slot of slots) {
              const slotKey = `${dateKey}:${slot.time}`;
              if (time < slot.time || completedFeedSlots.has(slotKey)) continue;
              if (weeklyNewsAttemptsDate !== slotKey) {
                weeklyNewsAttemptsDate = slotKey;
                weeklyNewsAttempts = 0;
              }
              let imageStatus = "not-generated";
              try {
                log("info", "ai_news_feed_job_started", {
                  correlationId: `editorial-news:${dateKey}`,
                  attempt: weeklyNewsAttempts + 1,
                  timeZone: "America/Argentina/Buenos_Aires",
                });
                const existing = await manager.store.findByIdempotencyKey(`weekly-news:${dateKey}`);
                const existingIsEligible = existing ? hasVerifiedDailyOriginalVisual(existing) : false;
                if (existingIsEligible && existing && !existing.remoteIds.instagram) {
                  const runs = await aiNews.weeklyAutomationStatus();
                  if (runs?.some((run) => run.week === dateKey && run.status === "running")) break;
                }
                const result =
                  existingIsEligible && existing
                    ? {
                        ran: false,
                        reason: "existing-daily-item",
                        week: dateKey,
                        drafts: [{ id: existing.id, title: existing.title }],
                      }
                    : await aiNews
                        .runWeeklyDrafts(
                          async (input) => {
                            imageStatus = input.imageStatus;
                            const notes = [
                              "Pieza diaria generada con Gemini para publicación automática en Instagram.",
                              `Estándares editoriales usados: revisión ${input.publicationStandardsRevision}.`,
                              input.photo
                                ? "Imagen de prensa adjunta con crédito, procedencia y política de uso documentada."
                                : "Foto real, afiche oficial o tapa pendiente. El carrusel no se puede aprobar ni publicar hasta adjuntar y revisar un original válido.",
                              input.suggestedImageUrl
                                ? "Imagen sugerida (revisar crédito y uso): " + input.suggestedImageUrl
                                : "",
                              input.pressKitUrl ? "Material de prensa original: " + input.pressKitUrl : "",
                            ]
                              .filter(Boolean)
                              .join(" ");
                            if (input.photo) {
                              const post = await manager.prepareEditorialPressGraphic(
                                template,
                                {
                                  title: input.title,
                                  summary: input.summary,
                                  body: input.body,
                                  instagramCopy: input.instagramCopy,
                                  tags: input.tags,
                                  source: input.source,
                                  sourceLabel: input.sourceLabel,
                                  notes,
                                  idempotencyKey: input.idempotencyKey,
                                  carouselSlides: input.carouselSlides,
                                },
                                input.photo,
                                input.additionalPhotos,
                              );
                              return { id: post.id, title: post.title };
                            }
                            throw new Error("La noticia diaria necesita un formato editorial válido");
                          },
                          `editorial-news:${dateKey}`,
                          new Date(),
                          recentEditorialContent,
                          slot.retry,
                        )
                        .catch((error: unknown) => {
                          log("warn", "ai_news_source_cycle_failed", {
                            correlationId: `editorial-news:${dateKey}`,
                            errorType: error instanceof Error ? error.name : "UnknownError",
                          });
                          return { ran: false, reason: "source-cycle-failed", week: dateKey, drafts: [] };
                        });
                if (!result.drafts.length && result.reason === "already-claimed") {
                  const runs = await aiNews.weeklyAutomationStatus();
                  if (runs?.some((run) => run.week === dateKey && run.status === "running")) break;
                }
                const note = result.drafts[0];
                if (note) {
                  const published = await manager.publishDailyEditorial(note.id, dateKey);
                  log("info", "ai_news_daily_publication", {
                    correlationId: `editorial-news:${dateKey}`,
                    contentId: published.id,
                    status: published.status,
                    mediaId: published.remoteIds.instagram ?? null,
                  });
                  if (published.status === "published" && published.remoteIds.instagram)
                    completedFeedSlots.add(dateKey);
                }
                completedFeedSlots.add(slotKey);
                if (result.ran)
                  log("info", "ai_news_editorial_draft_created", {
                    correlationId: `editorial-news:${dateKey}`,
                    date: result.week,
                    count: result.drafts.length,
                    imageStatus,
                    outcome: "outcome" in result ? result.outcome : result.reason,
                    rejectedCandidates:
                      "rejectionCounts" in result
                        ? Object.values(result.rejectionCounts).reduce<number>((sum, count) => sum + count, 0)
                        : 0,
                    timeZone: "America/Argentina/Buenos_Aires",
                  });
              } catch (error) {
                weeklyNewsAttempts += 1;
                log("warn", "ai_news_feed_job_failed", {
                  correlationId: `editorial-news:${dateKey}`,
                  attempt: weeklyNewsAttempts,
                  exhausted: weeklyNewsAttempts >= 3,
                  errorType: error instanceof Error ? error.name : "UnknownError",
                });
                if (weeklyNewsAttempts >= 3) completedFeedSlots.add(slotKey);
                break;
              }
              if (completedFeedSlots.has(dateKey)) break;
            }
          }
        }
      }
      if (process.env.EDITORIAL_AI_REVIEW_ENABLED === "true") {
        const accepted = await manager.dailyEditorialReviewCandidates(dateKey);
        const feed = accepted.find((item) => item.type !== "story");
        if (feed && feed.status !== "published") {
          try {
            const published = await manager.publishDailyEditorial(feed.id, dateKey);
            if (published.status === "published" && published.remoteIds.instagram) {
              completedFeedSlots.add(dateKey);
              log("info", "ai_news_daily_reviewed_feed_published", {
                correlationId: `editorial-news:${dateKey}`,
                contentId: published.id,
                mediaId: published.remoteIds.instagram,
              });
            }
          } catch (error) {
            log("warn", "ai_news_daily_reviewed_feed_publish_failed", {
              correlationId: `editorial-news:${dateKey}`,
              contentId: feed.id,
              errorType: error instanceof Error ? error.name : "UnknownError",
            });
          }
        }
        for (const story of accepted
          .filter((item) => item.type === "story" && item.status !== "published")
          .slice(0, dailyStoryLimit())) {
          try {
            const published = await manager.publishDailyEditorialStory(story.id, dateKey);
            if (published.status === "published" && published.remoteIds.instagram)
              log("info", "ai_news_daily_reviewed_story_published", {
                correlationId: story.idempotencyKey ?? `daily-news-story:${dateKey}`,
                contentId: published.id,
                mediaId: published.remoteIds.instagram,
              });
          } catch (error) {
            log("warn", "ai_news_daily_reviewed_story_publish_failed", {
              correlationId: story.idempotencyKey ?? `daily-news-story:${dateKey}`,
              contentId: story.id,
              errorType: error instanceof Error ? error.name : "UnknownError",
            });
          }
        }

        const reviewQueue = await manager.listDailyEditorialReviewQueue(100);
        const feedFallback = rejectedDailyEditorialFallback(
          reviewQueue,
          dateKey,
          "feed",
          accepted.filter((item) => item.type !== "story").length,
        );
        if (feedFallback && aiNews && socialTemplates) {
          const template = await socialTemplates.findBySlug("noticia-musical");
          if (template?.outputType === "post" && template.status === "published") {
            try {
              const retrySlot = `review-${feedFallback.retryToken}` as const;
              const runKey = `${dateKey}:feed-${retrySlot}`;
              const priorRun = (await aiNews.weeklyAutomationStatus())?.find((run) => run.week === runKey);
              if (priorRun?.status !== "completed") {
                const result = await aiNews.runWeeklyDrafts(
                  async (input) => {
                    const post = await manager.prepareEditorialPressGraphic(
                      template,
                      {
                        title: input.title,
                        summary: input.summary,
                        body: input.body,
                        instagramCopy: input.instagramCopy,
                        tags: input.tags,
                        source: input.source,
                        sourceLabel: input.sourceLabel,
                        notes: `Alternativa diaria tras rechazo editorial. Estándares: revisión ${input.publicationStandardsRevision}.`,
                        idempotencyKey: input.idempotencyKey,
                        carouselSlides: input.carouselSlides,
                      },
                      input.photo,
                      input.additionalPhotos,
                    );
                    return { id: post.id, title: post.title };
                  },
                  `editorial-news:${dateKey}:review-fallback:${feedFallback.retryToken}`,
                  new Date(),
                  recentEditorialContent,
                  retrySlot,
                );
                log("info", "ai_news_feed_review_fallback", {
                  correlationId: `editorial-news:${dateKey}:review-fallback:${feedFallback.retryToken}`,
                  rejectedContentId: feedFallback.rejectedCandidateId,
                  draftsCreated: result.drafts.length,
                  outcome: "outcome" in result ? result.outcome : result.reason,
                });
              }
            } catch (error) {
              log("warn", "ai_news_feed_review_fallback_failed", {
                correlationId: `editorial-news:${dateKey}:review-fallback:${feedFallback.retryToken}`,
                rejectedContentId: feedFallback.rejectedCandidateId,
                errorType: error instanceof Error ? error.name : "UnknownError",
              });
            }
          }
        }

        const storyFallback = rejectedDailyEditorialFallback(
          reviewQueue,
          dateKey,
          "story",
          accepted.filter((item) => item.type === "story").length,
        );
        if (storyFallback && aiNews && socialTemplates) {
          const template = await socialTemplates.findBySlug("noticia-musical-historia");
          if (template?.outputType === "story" && template.status === "published") {
            try {
              const runKey = `${dateKey}:story:review-${storyFallback.retryToken}`;
              const priorRun = (await aiNews.weeklyAutomationStatus())?.find((run) => run.week === runKey);
              if (priorRun?.status !== "completed") {
                const result = await aiNews.runDailyStoryDraft(
                  async (input) => {
                    const story = await manager.prepareEditorialStoryDraft(template, input);
                    return { id: story.id, title: story.title };
                  },
                  `daily-news-story:${dateKey}:review-fallback`,
                  new Date(),
                  recentEditorialContent,
                  1,
                  2,
                  storyFallback.retryToken,
                );
                log("info", "ai_news_story_review_fallback", {
                  correlationId: `daily-news-story:${dateKey}:review-fallback:${storyFallback.retryToken}`,
                  rejectedContentId: storyFallback.rejectedCandidateId,
                  draftsCreated: result.drafts.length,
                });
              }
            } catch (error) {
              log("warn", "ai_news_story_review_fallback_failed", {
                correlationId: `daily-news-story:${dateKey}:review-fallback:${storyFallback.retryToken}`,
                rejectedContentId: storyFallback.rejectedCandidateId,
                errorType: error instanceof Error ? error.name : "UnknownError",
              });
            }
          }
        }
      }
      if (
        aiNews &&
        socialTemplates &&
        (argentinaNow.getHours() > 9 || (argentinaNow.getHours() === 9 && argentinaNow.getMinutes() >= 30))
      ) {
        const template = await socialTemplates.findBySlug("noticia-musical-historia");
        if (template?.outputType === "story" && template.status === "published") {
          const teaser = await manager.prepareDailyFeedTeaserStory(template, dateKey);
          if (teaser)
            log("info", "ai_news_daily_feed_teaser_draft_created", {
              correlationId: teaser.idempotencyKey ?? `daily-news-story:${dateKey}:teaser`,
              contentId: teaser.id,
              status: teaser.status,
            });
        }
      }
      const storyWindow = dailyStoryWindowFor(argentinaNow.getHours(), argentinaNow.getMinutes());
      const storyWindowRunId = storyWindow ? `${dateKey}:${storyWindow.key}` : "";
      if (aiNews && socialTemplates && storyWindow && !completedStoryWindows.has(storyWindowRunId)) {
        completedStoryWindows.add(storyWindowRunId);
        const template = await socialTemplates.findBySlug("noticia-musical-historia");
        if (template?.outputType === "story" && template.status === "published") {
          const currentCount = (await manager.store.list()).filter(
            (item) => dailyEditorialStoryLaneFor(item) === `daily-news-story:${dateKey}`,
          ).length;
          if (currentCount < dailyStoryLimit()) {
            try {
              const result = await aiNews.runDailyStoryDraft(
                async (input) => {
                  const story = await manager.prepareEditorialStoryDraft(template, input);
                  return { id: story.id, title: story.title };
                },
                `daily-news-story:${dateKey}:${storyWindow.key}`,
                new Date(),
                recentEditorialContent,
                1,
                currentCount,
                undefined,
                storyWindow.key,
              );
              if (result.ran)
                log("info", "ai_news_daily_story_draft_created", {
                  correlationId: `daily-news-story:${dateKey}:${storyWindow.key}`,
                  day: result.day,
                  count: result.drafts.length,
                  timeZone: "America/Argentina/Buenos_Aires",
                });
            } catch (error) {
              log("warn", "ai_news_daily_story_window_failed", {
                correlationId: `daily-news-story:${dateKey}:${storyWindow.key}`,
                errorType: error instanceof Error ? error.name : "UnknownError",
              });
            }
          }
        }
      }
      if (socialSeries && socialTemplates) {
        const scheduledStories = await scheduleDueRecurringStories(manager, socialSeries, socialTemplates);
        if (scheduledStories) {
          log("info", "recurring_instagram_stories_scheduled", {
            count: scheduledStories,
            timeZone: "America/Argentina/Buenos_Aires",
          });
        }
      }
      try {
        const now = new Date();
        const { day, time } = argentinaParts(now);
        const hour = now.toISOString().slice(0, 13);
        if (hour !== metricsHour) {
          metricsHour = hour;
          const refreshed = await manager.refreshRecentInstagramMetrics(+now);
          if (refreshed.refreshed || refreshed.failed || refreshed.accountStatus === "failed")
            log(
              refreshed.failed || refreshed.accountStatus === "failed" ? "warn" : "info",
              "instagram_metrics_refreshed",
              {
                correlationId: `instagram-metrics:${now.toISOString()}`,
                ...refreshed,
              },
            );
        }
        if (socialTemplates && editorialDay !== day && time >= "10:00") {
          const result = await prepareInstagramEditorial(manager, press, socialTemplates, now);
          editorialDay = day;
          if (result.result !== "no_slot")
            log("info", "instagram_editorial_slot", { correlationId: `instagram-editorial:${day}`, ...result });
        }
      } catch (error) {
        log("error", "instagram_editorial_job_failed", {
          correlationId: `instagram-editorial:${argentinaParts(new Date()).day}`,
          errorType: (error as Error).name,
        });
      }
      if (process.env.PRESS_AUTO_FOLLOWUP === "true") await press.sendDueFollowups(false);
    }).catch((error) => log("error", "scheduler_failed", { error: (error as Error).message })),
  interval,
);
timer.unref();

const mediaMaintenanceInterval = Number(process.env.MEDIA_MAINTENANCE_INTERVAL_MS ?? 24 * 60 * 60 * 1000);
const mediaTimer = setInterval(
  () =>
    void schedulerRun(async () => {
      if (!media) return;
      await media.cleanup();
      await media.reconcile();
    }).catch((error) => log("error", "media_maintenance_failed", { error: (error as Error).message })),
  mediaMaintenanceInterval,
);
mediaTimer.unref();

const tokenRefreshInterval = 12 * 60 * 60 * 1000;
const refreshInstagramToken = () =>
  void schedulerRun(async () => {
    if (!instagramConnections) return;
    const refreshed = await refreshInstagramLoginToken(instagramConnections);
    if (refreshed) log("info", "instagram_access_token_refreshed", { provider: "instagram_login" });
  }).catch((error) => log("error", "instagram_access_token_refresh_failed", { error: (error as Error).message }));
const tokenTimer = setInterval(refreshInstagramToken, tokenRefreshInterval);
tokenTimer.unref();
refreshInstagramToken();

const collabTimer = setInterval(
  () =>
    void schedulerRun(async () => {
      if (!instagramTrustedCollaborators) return;
      const facebookConnection = await instagramConnections?.getDefault();
      if (
        facebookConnection?.apiHost !== "facebook" &&
        (!process.env.META_ACCESS_TOKEN || !process.env.META_INSTAGRAM_ACCOUNT_ID)
      )
        return;
      const { InstagramCommunity } = await import("../infrastructure/integrations/instagram-community.js");
      const result = await new InstagramCommunity(
        instagramTrustedCollaborators,
        instagramConnections,
      ).acceptTrustedCollaborationInvites();
      if (result.accepted.length) log("info", "instagram_collaboration_invites_accepted", result);
    }).catch((error) =>
      log("error", "instagram_collaboration_auto_accept_failed", { error: (error as Error).message }),
    ),
  5 * 60_000,
);
collabTimer.unref();

const shutdown = async () => {
  clearInterval(timer);
  clearInterval(mediaTimer);
  clearInterval(tokenTimer);
  clearInterval(collabTimer);
  await persistence?.client.close();
  process.exit(0);
};
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
