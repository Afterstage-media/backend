import {
  editorialCatalog,
  editorialCandidateSchema,
  editorialFeedSchema,
  type EditorialCandidate,
  type EditorialCatalogRepository,
  type EditorialFeed,
} from "../../domain/content/editorial-catalog.js";

export class MemoryEditorialCatalogStore implements EditorialCatalogRepository {
  private readonly feeds = new Map<string, EditorialFeed>();
  private readonly candidates = new Map<string, EditorialCandidate>();
  async get() {
    return { catalog: editorialCatalog, feeds: [...this.feeds.values()] };
  }
  async saveFeed(input: EditorialFeed) {
    const feed = editorialFeedSchema.parse(input);
    this.feeds.set(feed.id, feed);
  }
  async removeFeed(id: string) {
    return this.feeds.delete(id);
  }
  async saveCandidates(inputs: EditorialCandidate[]) {
    for (const input of inputs) {
      const item = editorialCandidateSchema.parse(input);
      this.candidates.set(item.id, item);
    }
  }
  async listCandidates(limit = 100) {
    return [...this.candidates.values()]
      .sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""))
      .slice(0, limit);
  }
}
