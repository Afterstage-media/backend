import { createApp } from "../interfaces/http/app.js";
import { createManagers } from "../infrastructure/persistence/mongo.js";
import { log } from "../interfaces/http/logger.js";
import { schedulerRun } from "../application/ops.js";
import { prepareInstagramEditorial } from "../application/instagram-editorial.js";
import { argentinaParts, scheduleDueRecurringStories } from "../application/recurring-story-publisher.js";
import { refreshInstagramLoginToken } from "../application/instagram-token-refresher.js";
import { isEditorialJobDue } from "../application/editorial-scheduler.js";
import { dispatchPendingMcpEvents } from "../application/mcp-event-dispatcher.js";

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
);

app.listen(port, () => log("info", "server_started", { port }));

const interval = Number(process.env.SCHEDULER_INTERVAL_MS ?? 30_000);
let weeklyNewsCheckDate = "";
let weeklyNewsAttemptsDate = "";
let weeklyNewsAttempts = 0;
let dailyNewsStoryCheckDate = "";
let editorialDay = "";
let metricsHour = "";
const mcpEventScanState: { cursor?: string } = {};
const recentEditorialContent = async () => {
  const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
  return (await manager.store.list())
    .filter(
      (item) =>
        item.updatedAt >= since && ["review", "approved", "scheduled", "publishing", "published"].includes(item.status),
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
        isEditorialJobDue(argentinaNow.getHours(), argentinaNow.getMinutes(), 9) &&
        weeklyNewsCheckDate !== dateKey
      ) {
        if (weeklyNewsAttemptsDate !== dateKey) {
          weeklyNewsAttemptsDate = dateKey;
          weeklyNewsAttempts = 0;
        }
        const template = await socialTemplates.findBySlug("noticia-musical");
        if (!template || template.outputType !== "post" || template.status !== "published") {
          log("warn", "ai_news_feed_template_unavailable", { correlationId: `editorial-news:${dateKey}` });
          weeklyNewsCheckDate = dateKey;
        } else {
          let imageStatus = "not-generated";
          try {
            log("info", "ai_news_feed_job_started", {
              correlationId: `editorial-news:${dateKey}`,
              attempt: weeklyNewsAttempts + 1,
              timeZone: "America/Argentina/Buenos_Aires",
            });
            const result = await aiNews.runWeeklyDrafts(
              async (input) => {
                imageStatus = input.imageStatus;
                const notes = [
                  "Borrador automático de Gemini. Requiere revisión editorial; no está programado ni publicado.",
                  input.photo
                    ? "Imagen de prensa adjunta con crédito y procedencia; autenticidad y derechos siguen pendientes de revisión."
                    : "Foto real, afiche oficial o tapa pendiente. El carrusel no se puede aprobar ni publicar hasta adjuntar y revisar un original válido.",
                  input.suggestedImageUrl ? "Imagen sugerida (revisar crédito y uso): " + input.suggestedImageUrl : "",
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
                      tags: [...input.tags, "Derechos pendientes de revisión"],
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
                const pending = await manager.prepareEditorialGraphic(
                  template,
                  {
                    title: input.title,
                    summary: input.summary,
                    instagramCopy: input.instagramCopy,
                    tags: [...input.tags, "Foto real pendiente"],
                    source: input.source,
                    notes,
                    idempotencyKey: input.idempotencyKey,
                  },
                  input.carouselSlides.map((slide, index) => ({
                    eyebrow: index === 0 ? "EL DATO" : "CONTEXTO",
                    title: slide.title,
                    body: slide.body,
                  })),
                  "jpeg",
                  true,
                );
                return { id: pending.id, title: pending.title };
              },
              `editorial-news:${dateKey}`,
              new Date(),
              recentEditorialContent,
            );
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
            weeklyNewsCheckDate = dateKey;
          } catch (error) {
            weeklyNewsAttempts += 1;
            log("warn", "ai_news_feed_job_failed", {
              correlationId: `editorial-news:${dateKey}`,
              attempt: weeklyNewsAttempts,
              exhausted: weeklyNewsAttempts >= 3,
              errorType: error instanceof Error ? error.name : "UnknownError",
            });
            if (weeklyNewsAttempts >= 3) weeklyNewsCheckDate = dateKey;
          }
        }
      }
      if (
        aiNews &&
        socialTemplates &&
        isEditorialJobDue(argentinaNow.getHours(), argentinaNow.getMinutes(), 9, 30) &&
        dailyNewsStoryCheckDate !== dateKey
      ) {
        dailyNewsStoryCheckDate = dateKey;
        const template = await socialTemplates.findBySlug("noticia-musical-historia");
        if (!template || template.outputType !== "story" || template.status !== "published") {
          log("warn", "ai_news_story_template_unavailable", { correlationId: `daily-news-story:${dateKey}` });
        } else {
          const result = await aiNews.runDailyStoryDraft(
            async (input) => {
              const story = await manager.prepareEditorialStoryDraft(template, input);
              return { id: story.id, title: story.title };
            },
            `daily-news-story:${dateKey}`,
            new Date(),
            recentEditorialContent,
          );
          if (result.ran)
            log("info", "ai_news_daily_story_draft_created", {
              correlationId: `daily-news-story:${dateKey}`,
              day: result.day,
              count: result.drafts.length,
              timeZone: "America/Argentina/Buenos_Aires",
            });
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

const mediaMaintenanceInterval = Number(process.env.MEDIA_MAINTENANCE_INTERVAL_MS ?? 7 * 24 * 60 * 60 * 1000);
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
