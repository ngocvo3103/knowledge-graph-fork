/**
 * ReconcilePipeline — content-hash-based index correctness sweep.
 *
 * Algorithm:
 * 1. Walk the vault and collect every .md file with its sha256.
 * 2. For each path in the manifest that no longer exists on disk → delete node.
 * 3. For each on-disk file whose manifest path is missing but whose sha256 matches
 *    an existing manifest entry → rename (update path, recompute inbound edges).
 * 4. For each file whose sha256 differs from the manifest → re-index (re-embed only
 *    when the embedding input text also changed).
 * 5. Prune orphan stub nodes (no inbound edges AND not referenced from any edge source).
 * 6. Re-run community detection if anything changed.
 * 7. Update the manifest.
 */
import { join } from 'path';
import { parseVault } from './parser.js';
import { Store, type ReconcileStats } from './store.js';
import { Embedder } from './embedder.js';
import { KnowledgeGraph } from './graph.js';

export class ReconcilePipeline {
  constructor(
    private store: Store,
    private embedder: Embedder,
  ) {}

  async reconcile(vaultPath: string, resolution = 1.0): Promise<ReconcileStats> {
    const stats: ReconcileStats = {
      deleted:            0,
      renamed:            0,
      reindexed:          0,
      stubsPruned:        0,
      communitiesDetected: 0,
    };

    // --- Parse vault to get current on-disk state (nodes + edges) ---
    const { nodes, edges, stubIds } = await parseVault(vaultPath);

    // Build a map: sha256 → disk path (for rename detection)
    const diskBySha256 = new Map<string, string>();
    const diskSha256ByPath = new Map<string, { sha256: string; size: number }>();
    for (const node of nodes) {
      const absPath = join(vaultPath, node.id);
      const { sha256, size } = Store.sha256File(absPath);
      diskBySha256.set(sha256, node.id);
      diskSha256ByPath.set(node.id, { sha256, size });
    }
    const diskPathSet = new Set(nodes.map(n => n.id));

    // --- Step 1: detect deletes and renames using manifest ---
    const manifestEntries = this.store.getAllManifestEntries();
    for (const entry of manifestEntries) {
      if (diskPathSet.has(entry.path)) continue; // still exists at same path

      // Not at the old path — check if it moved (sha256 match at a new path)
      const newPath = diskBySha256.get(entry.sha256);
      if (newPath && newPath !== entry.path) {
        // Rename: update node id (best-effort via delete + re-upsert)
        const oldNode = this.store.getNode(entry.path);
        if (oldNode) {
          // Repoint edges that target the old path
          this.store.db.prepare(
            'UPDATE edges SET target_id = ? WHERE target_id = ?'
          ).run(newPath, entry.path);
          this.store.db.prepare(
            'UPDATE edges SET source_id = ? WHERE source_id = ?'
          ).run(newPath, entry.path);

          // Re-insert the node under the new id (deleteNode cascades the old one)
          const newNode = nodes.find(n => n.id === newPath)!;
          this.store.deleteNode(entry.path);
          this.store.upsertNode(newNode);

          // Re-embed (embedding text might differ due to title/content change)
          const tags = Array.isArray(newNode.frontmatter.tags) ? newNode.frontmatter.tags : [];
          const text = Embedder.buildEmbeddingText(newNode.title, tags as string[], newNode.content);
          const embedSha256 = Store.sha256Text(text);
          const embedding = await this.embedder.embed(text);
          this.store.upsertEmbedding(newPath, embedding);

          // Update manifest
          const { sha256, size } = diskSha256ByPath.get(newPath)!;
          this.store.upsertManifest({ path: newPath, size, sha256, embedSha256 });
          this.store.upsertSync(newPath, Date.now());
        }
        stats.renamed++;
      } else {
        // Pure delete — file gone and sha256 not seen elsewhere
        this.store.deleteNode(entry.path);
        stats.deleted++;
      }
    }

    // --- Step 2: detect dirty files (sha256 changed) and new files ---
    for (const node of nodes) {
      const disk = diskSha256ByPath.get(node.id)!;
      const manifestEntry = this.store.getManifestEntry(node.id);

      const isNew   = !manifestEntry;
      const isDirty = manifestEntry && manifestEntry.sha256 !== disk.sha256;

      if (!isNew && !isDirty) continue;

      this.store.upsertNode(node);

      const tags = Array.isArray(node.frontmatter.tags) ? node.frontmatter.tags : [];
      const text = Embedder.buildEmbeddingText(node.title, tags as string[], node.content);
      const embedSha256 = Store.sha256Text(text);

      // Re-embed only when embedding input changed
      if (!manifestEntry || manifestEntry.embedSha256 !== embedSha256) {
        const embedding = await this.embedder.embed(text);
        this.store.upsertEmbedding(node.id, embedding);
      }

      // Rebuild edges from this node
      this.store.deleteAllEdgesFrom(node.id);
      for (const edge of edges.filter(e => e.sourceId === node.id)) {
        this.store.insertEdge(edge);
      }

      this.store.upsertSync(node.id, Date.now());
      this.store.upsertManifest({ path: node.id, size: disk.size, sha256: disk.sha256, embedSha256 });
      stats.reindexed++;
    }

    // --- Step 3: upsert stub nodes for new unresolved links ---
    for (const stubId of stubIds) {
      if (!this.store.getNode(stubId)) {
        this.store.upsertNode({
          id: stubId,
          title: stubId.replace('_stub/', '').replace('.md', ''),
          content: '',
          frontmatter: { _stub: true },
        });
      }
    }

    // --- Step 4: prune orphan stub nodes ---
    const allIds = this.store.allNodeIds();
    for (const id of allIds) {
      if (!id.startsWith('_stub/')) continue;
      // A stub is orphaned when nothing points to it AND it points nowhere
      if (this.store.countEdgesTo(id) === 0 && this.store.countEdgesFrom(id) === 0) {
        this.store.deleteNode(id);
        stats.stubsPruned++;
      }
    }

    // --- Step 5: re-run community detection if anything changed ---
    if (stats.deleted > 0 || stats.renamed > 0 || stats.reindexed > 0 || stats.stubsPruned > 0) {
      const kg = KnowledgeGraph.fromStore(this.store);
      const communities = kg.detectCommunities(resolution);
      this.store.clearCommunities();
      for (const c of communities) {
        this.store.upsertCommunity(c);
      }
      stats.communitiesDetected = communities.length;
    }

    return stats;
  }
}
