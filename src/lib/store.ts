import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import type { ParsedNode, ParsedEdge, SearchResult } from './types.js';
import { TERMINAL_STATUSES } from './types.js';

// ---------------------------------------------------------------------------
// ManifestEntry — tracks per-file content hashes for reconcile()
// ---------------------------------------------------------------------------
export interface ManifestEntry {
  path: string;
  size: number;
  sha256: string;
  embedSha256: string; // sha256 of the text fed to the embedder
}

// ---------------------------------------------------------------------------
// ReconcileStats — returned by reconcile()
// ---------------------------------------------------------------------------
export interface ReconcileStats {
  deleted: number;
  renamed: number;
  reindexed: number;
  stubsPruned: number;
  communitiesDetected: number;
}

export class Store {
  db: Database.Database;

  constructor(dbPath: string) {
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    sqliteVec.load(this.db);
    this.createSchema();
    this.migrateSchema();
  }

  // -------------------------------------------------------------------------
  // Schema bootstrap (idempotent CREATE IF NOT EXISTS)
  // -------------------------------------------------------------------------
  private createSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        content TEXT,
        frontmatter TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS edges (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        context TEXT NOT NULL DEFAULT ''
      );

      CREATE INDEX IF NOT EXISTS idx_edges_source ON edges(source_id);
      CREATE INDEX IF NOT EXISTS idx_edges_target ON edges(target_id);

      CREATE TABLE IF NOT EXISTS communities (
        id INTEGER PRIMARY KEY,
        label TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        node_ids TEXT NOT NULL DEFAULT '[]'
      );

      CREATE TABLE IF NOT EXISTS sync (
        path TEXT PRIMARY KEY,
        mtime INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts
        USING fts5(title, content, content='nodes', content_rowid='rowid');

      CREATE VIRTUAL TABLE IF NOT EXISTS nodes_vec
        USING vec0(embedding float[384]);

      CREATE TABLE IF NOT EXISTS manifest (
        path        TEXT PRIMARY KEY,
        size        INTEGER NOT NULL,
        sha256      TEXT NOT NULL,
        embed_sha256 TEXT NOT NULL DEFAULT ''
      );
    `);
  }

  // -------------------------------------------------------------------------
  // Additive migrations — safe to run on existing DBs ("column already exists"
  // is caught and swallowed; every other error is re-thrown).
  // -------------------------------------------------------------------------
  private migrateSchema(): void {
    const migrations: string[] = [
      'ALTER TABLE nodes ADD COLUMN status TEXT NOT NULL DEFAULT ""',
      'ALTER TABLE nodes ADD COLUMN source_status TEXT NOT NULL DEFAULT ""',
      'ALTER TABLE nodes ADD COLUMN superseded_by TEXT NOT NULL DEFAULT ""',
    ];
    for (const sql of migrations) {
      try {
        this.db.exec(sql);
      } catch (err: any) {
        if (!err?.message?.includes('duplicate column name')) throw err;
      }
    }
    // Index on status for fast exclusion filter — idempotent
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_nodes_status ON nodes(status)'
    );
  }

  // -------------------------------------------------------------------------
  // Node CRUD
  // -------------------------------------------------------------------------
  upsertNode(node: ParsedNode): void {
    // FTS5 content-sync tables require manual delete-before-reinsert.
    const existing = this.db.prepare(
      'SELECT rowid, title, content FROM nodes WHERE id = ?'
    ).get(node.id) as { rowid: number; title: string; content: string } | undefined;

    if (existing) {
      this.db.prepare(
        "INSERT INTO nodes_fts(nodes_fts, rowid, title, content) VALUES('delete', ?, ?, ?)"
      ).run(existing.rowid, existing.title, existing.content);
    }

    const fm = node.frontmatter;
    const status       = typeof fm.status        === 'string' ? fm.status        : '';
    const sourceStatus = typeof fm.source_status === 'string' ? fm.source_status : '';
    const supersededBy = Array.isArray(fm.superseded_by)
      ? JSON.stringify(fm.superseded_by)
      : typeof fm.superseded_by === 'string'
        ? fm.superseded_by
        : '';

    this.db.prepare(`
      INSERT INTO nodes (id, title, content, frontmatter, status, source_status, superseded_by)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title          = excluded.title,
        content        = excluded.content,
        frontmatter    = excluded.frontmatter,
        status         = excluded.status,
        source_status  = excluded.source_status,
        superseded_by  = excluded.superseded_by
    `).run(
      node.id, node.title, node.content, JSON.stringify(node.frontmatter),
      status, sourceStatus, supersededBy,
    );

    const row = this.db.prepare(
      'SELECT rowid FROM nodes WHERE id = ?'
    ).get(node.id) as { rowid: number };

    this.db.prepare(
      'INSERT INTO nodes_fts(rowid, title, content) VALUES(?, ?, ?)'
    ).run(row.rowid, node.title, node.content);
  }

  getNode(id: string): (ParsedNode & { rowid: number; status: string; sourceStatus: string; supersededBy: string }) | undefined {
    const row = this.db.prepare(
      'SELECT rowid, id, title, content, frontmatter, status, source_status, superseded_by FROM nodes WHERE id = ?'
    ).get(id) as any;
    if (!row) return undefined;
    return {
      id:            row.id,
      title:         row.title,
      content:       row.content,
      frontmatter:   JSON.parse(row.frontmatter),
      rowid:         row.rowid,
      status:        row.status ?? '',
      sourceStatus:  row.source_status ?? '',
      supersededBy:  row.superseded_by ?? '',
    };
  }

  allNodeIds(): string[] {
    return this.db.prepare('SELECT id FROM nodes').all().map((r: any) => r.id);
  }

  insertEdge(edge: ParsedEdge): void {
    this.db.prepare(
      'INSERT INTO edges (source_id, target_id, context) VALUES (?, ?, ?)'
    ).run(edge.sourceId, edge.targetId, edge.context);
  }

  getEdgesFrom(nodeId: string): Array<ParsedEdge & { id: number }> {
    return this.db.prepare(
      'SELECT id, source_id, target_id, context FROM edges WHERE source_id = ?'
    ).all(nodeId).map((r: any) => ({
      id:       r.id,
      sourceId: r.source_id,
      targetId: r.target_id,
      context:  r.context,
    }));
  }

  getEdgesTo(nodeId: string): Array<ParsedEdge & { id: number }> {
    return this.db.prepare(
      'SELECT id, source_id, target_id, context FROM edges WHERE target_id = ?'
    ).all(nodeId).map((r: any) => ({
      id:       r.id,
      sourceId: r.source_id,
      targetId: r.target_id,
      context:  r.context,
    }));
  }

  countEdgesFrom(nodeId: string): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) as cnt FROM edges WHERE source_id = ?'
    ).get(nodeId) as { cnt: number };
    return row.cnt;
  }

  countEdgesTo(nodeId: string): number {
    const row = this.db.prepare(
      'SELECT COUNT(*) as cnt FROM edges WHERE target_id = ?'
    ).get(nodeId) as { cnt: number };
    return row.cnt;
  }

  getEdgeSummariesFrom(nodeId: string): Array<{ nodeId: string; title: string }> {
    return this.db.prepare(`
      SELECT DISTINCT e.target_id, n.title
      FROM edges e
      LEFT JOIN nodes n ON n.id = e.target_id
      WHERE e.source_id = ?
    `).all(nodeId).map((r: any) => ({
      nodeId: r.target_id,
      title:  r.title ?? r.target_id,
    }));
  }

  getEdgeSummariesTo(nodeId: string): Array<{ nodeId: string; title: string }> {
    return this.db.prepare(`
      SELECT DISTINCT e.source_id, n.title
      FROM edges e
      LEFT JOIN nodes n ON n.id = e.source_id
      WHERE e.target_id = ?
    `).all(nodeId).map((r: any) => ({
      nodeId: r.source_id,
      title:  r.title ?? r.source_id,
    }));
  }

  deleteNode(id: string): void {
    // FTS5 delete requires actual old values, not empty strings
    const row = this.db.prepare(
      'SELECT rowid, title, content FROM nodes WHERE id = ?'
    ).get(id) as { rowid: number; title: string; content: string } | undefined;

    if (row) {
      this.db.prepare(
        "INSERT INTO nodes_fts(nodes_fts, rowid, title, content) VALUES('delete', ?, ?, ?)"
      ).run(row.rowid, row.title, row.content);
      // sqlite-vec requires BigInt rowids via better-sqlite3
      this.db.prepare('DELETE FROM nodes_vec WHERE rowid = ?').run(BigInt(row.rowid));
    }

    this.db.prepare('DELETE FROM nodes WHERE id = ?').run(id);
    this.db.prepare('DELETE FROM edges WHERE source_id = ? OR target_id = ?').run(id, id);
    this.db.prepare('DELETE FROM sync WHERE path = ?').run(id);
    this.db.prepare('DELETE FROM manifest WHERE path = ?').run(id);
  }

  deleteAllEdgesFrom(nodeId: string): void {
    this.db.prepare('DELETE FROM edges WHERE source_id = ?').run(nodeId);
  }

  // -------------------------------------------------------------------------
  // Status-aware search
  // includeTerminal=false (default) excludes nodes whose status OR source_status
  // is in TERMINAL_STATUSES ('superseded', 'retracted').
  // -------------------------------------------------------------------------

  private terminalExclusionClause(): string {
    // Build: status NOT IN ('superseded','retracted') AND source_status NOT IN (...)
    const vals = [...TERMINAL_STATUSES].map(s => `'${s}'`).join(',');
    return `(n.status = '' OR n.status NOT IN (${vals})) AND (n.source_status = '' OR n.source_status NOT IN (${vals}))`;
  }

  searchFullText(query: string, includeTerminal = false): SearchResult[] {
    const filter = includeTerminal ? '' : `AND ${this.terminalExclusionClause()}`;
    return this.db.prepare(`
      SELECT n.id, n.title, rank, n.status, n.superseded_by,
        snippet(nodes_fts, 1, '>>>', '<<<', '...', 40) as excerpt
      FROM nodes_fts f
      JOIN nodes n ON n.rowid = f.rowid
      WHERE nodes_fts MATCH ? ${filter}
      ORDER BY rank
      LIMIT 20
    `).all(query).map((r: any) => ({
      nodeId:       r.id,
      title:        r.title,
      score:        -r.rank,
      excerpt:      r.excerpt ?? '',
      status:       r.status || undefined,
      supersededBy: r.superseded_by || undefined,
    }));
  }

  upsertEmbedding(nodeId: string, embedding: Float32Array): void {
    const node = this.getNode(nodeId);
    if (!node) return;
    // sqlite-vec requires BigInt rowids via better-sqlite3
    this.db.prepare('DELETE FROM nodes_vec WHERE rowid = ?').run(BigInt(node.rowid));
    this.db.prepare(
      'INSERT INTO nodes_vec(rowid, embedding) VALUES (?, ?)'
    ).run(BigInt(node.rowid), Buffer.from(embedding.buffer));
  }

  searchVector(embedding: Float32Array, limit = 20, includeTerminal = false): SearchResult[] {
    // sqlite-vec KNN cannot push an arbitrary WHERE into the ANN scan, so we
    // over-fetch and post-filter when terminal nodes need to be excluded.
    const fetchLimit = includeTerminal ? limit : limit * 4;
    const rows = this.db.prepare(`
      SELECT v.rowid, v.distance, n.id, n.title, n.content, n.status, n.superseded_by
      FROM nodes_vec v
      JOIN nodes n ON n.rowid = v.rowid
      WHERE embedding MATCH ? AND k = ?
      ORDER BY distance
    `).all(Buffer.from(embedding.buffer), fetchLimit) as any[];

    const termSet = TERMINAL_STATUSES;
    const filtered = includeTerminal
      ? rows
      : rows.filter(r => !termSet.has(r.status) && !termSet.has(r.source_status ?? ''));

    return filtered.slice(0, limit).map((r: any) => ({
      nodeId:       r.id,
      title:        r.title,
      score:        1 - r.distance,
      excerpt:      firstParagraph(r.content ?? '', 200),
      status:       r.status || undefined,
      supersededBy: r.superseded_by || undefined,
    }));
  }

  // -------------------------------------------------------------------------
  // Sync table (mtime-based, used by legacy `index` command)
  // -------------------------------------------------------------------------
  upsertSync(path: string, mtime: number): void {
    this.db.prepare(`
      INSERT INTO sync (path, mtime, indexed_at) VALUES (?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET mtime = excluded.mtime, indexed_at = excluded.indexed_at
    `).run(path, mtime, Date.now());
  }

  getSyncMtime(path: string): number | undefined {
    const row = this.db.prepare(
      'SELECT mtime FROM sync WHERE path = ?'
    ).get(path) as { mtime: number } | undefined;
    return row?.mtime;
  }

  getAllSyncPaths(): Set<string> {
    return new Set(
      this.db.prepare('SELECT path FROM sync').all().map((r: any) => r.path)
    );
  }

  // -------------------------------------------------------------------------
  // Manifest table (sha256-based, used by reconcile())
  // -------------------------------------------------------------------------
  upsertManifest(entry: ManifestEntry): void {
    this.db.prepare(`
      INSERT INTO manifest (path, size, sha256, embed_sha256)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        size         = excluded.size,
        sha256       = excluded.sha256,
        embed_sha256 = excluded.embed_sha256
    `).run(entry.path, entry.size, entry.sha256, entry.embedSha256);
  }

  getManifestEntry(path: string): ManifestEntry | undefined {
    const row = this.db.prepare(
      'SELECT path, size, sha256, embed_sha256 FROM manifest WHERE path = ?'
    ).get(path) as any;
    if (!row) return undefined;
    return { path: row.path, size: row.size, sha256: row.sha256, embedSha256: row.embed_sha256 };
  }

  getAllManifestEntries(): ManifestEntry[] {
    return (this.db.prepare(
      'SELECT path, size, sha256, embed_sha256 FROM manifest'
    ).all() as any[]).map(r => ({
      path:        r.path,
      size:        r.size,
      sha256:      r.sha256,
      embedSha256: r.embed_sha256,
    }));
  }

  deleteManifestEntry(path: string): void {
    this.db.prepare('DELETE FROM manifest WHERE path = ?').run(path);
  }

  // -------------------------------------------------------------------------
  // Communities
  // -------------------------------------------------------------------------
  upsertCommunity(community: { id: number; label: string; summary: string; nodeIds: string[] }): void {
    this.db.prepare(`
      INSERT INTO communities (id, label, summary, node_ids) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        label    = excluded.label,
        summary  = excluded.summary,
        node_ids = excluded.node_ids
    `).run(community.id, community.label, community.summary, JSON.stringify(community.nodeIds));
  }

  clearCommunities(): void {
    this.db.prepare('DELETE FROM communities').run();
  }

  getAllCommunities(): Array<{ id: number; label: string; summary: string; nodeIds: string[] }> {
    return this.db.prepare('SELECT * FROM communities').all().map((r: any) => ({
      id:      r.id,
      label:   r.label,
      summary: r.summary,
      nodeIds: JSON.parse(r.node_ids),
    }));
  }

  // -------------------------------------------------------------------------
  // Citation containment check
  // Returns true when claimText is literally present in the note body under
  // light normalization: lowercase + collapse whitespace runs to single space.
  // -------------------------------------------------------------------------
  verifyCitation(claimText: string, notePath: string): boolean {
    const node = this.getNode(notePath);
    if (!node) return false;
    const normalize = (s: string) => s.toLowerCase().replace(/\s+/g, ' ').trim();
    return normalize(node.content).includes(normalize(claimText));
  }

  // -------------------------------------------------------------------------
  // Static hash helpers (exposed for use by IndexPipeline / ReconcilePipeline)
  // -------------------------------------------------------------------------
  static sha256File(absPath: string): { size: number; sha256: string } {
    const buf = readFileSync(absPath);
    return {
      size:   buf.byteLength,
      sha256: createHash('sha256').update(buf).digest('hex'),
    };
  }

  static sha256Text(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex');
  }

  close(): void {
    this.db.close();
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------
function firstParagraph(content: string, maxLen: number): string {
  const para = content.split(/\n\n+/).find(p => p.trim().length > 0 && !p.startsWith('#'));
  if (!para) return '';
  const trimmed = para.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) + '...' : trimmed;
}
