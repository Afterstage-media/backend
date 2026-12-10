# Instagram publication idempotency

The panel publish endpoint, `publicar_nota_instagram`, and the scheduled publisher all use the same durable content claim. A claim changes the content status atomically before any remote publish call, so concurrent requests across service instances cannot publish the same normal item at once.

Before calling Meta's `media_publish`, the backend persists `instagramPublicationState: "attempting"`. A confirmed response persists the Instagram media ID and marks the state `published`. A timeout, connection loss, or process exit after the attempt begins is treated as uncertain. The normal publisher, manual publish action, and scheduler must not retry it. An operator must inspect the Instagram account and reconcile the result before another action. Older failed or scheduled Instagram items with a saved `containerId` and no publication state are also treated as uncertain because an earlier version may already have called Meta.

Reprogramming the schedule of an already published item is rejected. A deliberate new share is a separate product action: HTTP `POST /api/content/:id/repost/instagram` or MCP `recompartir_nota_instagram`. It requires `instagram:publish`, rights already approved, and an idempotency key. Retrying the same key returns the recorded operation result; a different key represents a new intentional share. A pending repost for the same content blocks concurrent repost requests across service instances.

Tests use fake publishers and a fake Meta fetch. They do not contact Instagram or change production content.
