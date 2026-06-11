/**
 * Tests for the manifest table and reconcile pipeline.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { join } from 'path';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { Store } from '../src/lib/store.js';
import { Embedder } from '../src/lib/embedder.js';
import { ReconcilePipeline } from '../src/lib/reconcile-pipeline.js';
import { IndexPipeline } from '../src/lib/index-pipeline.js';

const FIXTURE_VAULT = join(import.meta.dirname, 'fixtures', 'vault');

// ---------------------------------------------------------------------------
// Manifest helpers (unit)
// ---------------------------------------------------------------------------
describe('Store — manifest table', () => {
  let store: Store;

  beforeEach(() => { store = new Store(':memory:'); });
  afterEach(() => { store.close(); });

  it('upserts and retrieves a manifest entry', () => {
    store.upsertManifest({ path: 'a.md', size: 42, sha256: 'abc', embedSha256: 'def' });
    const entry = store.getManifestEntry('a.md');
    expect(entry).toBeDefined();
    expect(entry!.sha256).toBe('abc');
    expect(entry!.embedSha256).toBe('def');
    expect(entry!.size).toBe(42);
  });

  it('updates an existing manifest entry', () => {
    store.upsertManifest({ path: 'a.md', size: 10, sha256: 'old', embedSha256: 'old-e' });
    store.upsertManifest({ path: 'a.md', size: 20, sha256: 'new', embedSha256: 'new-e' });
    const entry = store.getManifestEntry('a.md');
    expect(entry!.sha256).toBe('new');
    expect(entry!.size).toBe(20);
  });

  it('getAllManifestEntries returns all rows', () => {
    store.upsertManifest({ path: 'a.md', size: 1, sha256: 'h1', embedSha256: 'e1' });
    store.upsertManifest({ path: 'b.md', size: 2, sha256: 'h2', embedSha256: 'e2' });
    expect(store.getAllManifestEntries()).toHaveLength(2);
  });

  it('deleteNode also removes manifest entry', () => {
    store.upsertNode({ id: 'a.md', title: 'A', content: '', frontmatter: {} });
    store.upsertManifest({ path: 'a.md', size: 1, sha256: 'h', embedSha256: 'e' });
    store.deleteNode('a.md');
    expect(store.getManifestEntry('a.md')).toBeUndefined();
  });

  it('sha256File returns hex hash and byte size', () => {
    const { sha256, size } = Store.sha256File(
      join(FIXTURE_VAULT, 'People', 'Alice Smith.md')
    );
    expect(sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(size).toBeGreaterThan(0);
  });

  it('sha256Text is deterministic', () => {
    const h1 = Store.sha256Text('hello world');
    const h2 = Store.sha256Text('hello world');
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ---------------------------------------------------------------------------
// Reconcile pipeline (integration — uses tmp vault copy)
// ---------------------------------------------------------------------------
describe('ReconcilePipeline', () => {
  let embedder: Embedder;

  beforeAll(async () => {
    embedder = new Embedder();
    await embedder.init();
  }, 60000);

  afterAll(async () => {
    await embedder.dispose();
  });

  function makeTmpVault(): { dir: string; cleanup: () => void } {
    const dir = mkdtempSync(join(tmpdir(), 'kg-test-'));
    // Copy fixture files
    const copyDir = (src: string, dst: string) => {
      mkdirSync(dst, { recursive: true });
      const { readdirSync, statSync, copyFileSync } = require('fs');
      for (const name of readdirSync(src)) {
        const s = join(src, name);
        const d = join(dst, name);
        if (statSync(s).isDirectory()) copyDir(s, d);
        else copyFileSync(s, d);
      }
    };
    copyDir(FIXTURE_VAULT, dir);
    return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it('reconcile on a freshly-indexed vault reports zero changes', async () => {
    const { dir, cleanup } = makeTmpVault();
    try {
      const store = new Store(':memory:');
      const indexPipeline = new IndexPipeline(store, embedder);
      await indexPipeline.index(dir);

      const reconcilePipeline = new ReconcilePipeline(store, embedder);
      const stats = await reconcilePipeline.reconcile(dir);
      expect(stats.deleted).toBe(0);
      expect(stats.renamed).toBe(0);
      expect(stats.reindexed).toBe(0);
      store.close();
    } finally {
      cleanup();
    }
  }, 60000);

  it('reconcile detects a deleted file and removes its node', async () => {
    const { dir, cleanup } = makeTmpVault();
    try {
      const store = new Store(':memory:');
      const indexPipeline = new IndexPipeline(store, embedder);
      await indexPipeline.index(dir);

      // Delete a file from the vault
      const { unlinkSync } = require('fs');
      unlinkSync(join(dir, 'orphan.md'));

      const reconcilePipeline = new ReconcilePipeline(store, embedder);
      const stats = await reconcilePipeline.reconcile(dir);
      expect(stats.deleted).toBeGreaterThanOrEqual(1);
      expect(store.getNode('orphan.md')).toBeUndefined();
      store.close();
    } finally {
      cleanup();
    }
  }, 60000);

  it('reconcile detects a modified file and re-indexes it', async () => {
    const { dir, cleanup } = makeTmpVault();
    try {
      const store = new Store(':memory:');
      const indexPipeline = new IndexPipeline(store, embedder);
      await indexPipeline.index(dir);

      // Mutate orphan.md content
      writeFileSync(join(dir, 'orphan.md'), `---\ntitle: Orphan\n---\n\nUpdated content here.`);

      const reconcilePipeline = new ReconcilePipeline(store, embedder);
      const stats = await reconcilePipeline.reconcile(dir);
      expect(stats.reindexed).toBeGreaterThanOrEqual(1);

      const node = store.getNode('orphan.md');
      expect(node?.content).toContain('Updated content here.');
      store.close();
    } finally {
      cleanup();
    }
  }, 60000);

  it('reconcile ignores mtime — only sha256 triggers re-index', async () => {
    const { dir, cleanup } = makeTmpVault();
    try {
      const store = new Store(':memory:');
      const indexPipeline = new IndexPipeline(store, embedder);
      await indexPipeline.index(dir);

      // Touch mtime without changing content — reconcile should see no change
      const { utimesSync } = require('fs');
      const future = new Date(Date.now() + 100_000);
      utimesSync(join(dir, 'orphan.md'), future, future);

      const reconcilePipeline = new ReconcilePipeline(store, embedder);
      const stats = await reconcilePipeline.reconcile(dir);
      expect(stats.reindexed).toBe(0);
      store.close();
    } finally {
      cleanup();
    }
  }, 60000);
});
