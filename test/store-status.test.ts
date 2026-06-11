/**
 * Tests for status-aware search and schema migration.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Store } from '../src/lib/store.js';
import { TERMINAL_STATUSES } from '../src/lib/types.js';

describe('Store — status-aware search', () => {
  let store: Store;

  beforeEach(() => {
    store = new Store(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  // --- Schema -----------------------------------------------------------------

  it('nodes table has status, source_status, superseded_by columns', () => {
    const cols = (store.db.prepare(
      "SELECT name FROM pragma_table_info('nodes')"
    ).all() as any[]).map(r => r.name);
    expect(cols).toContain('status');
    expect(cols).toContain('source_status');
    expect(cols).toContain('superseded_by');
  });

  it('manifest table exists with expected columns', () => {
    const tables = (store.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table'"
    ).all() as any[]).map(r => r.name);
    expect(tables).toContain('manifest');
    const cols = (store.db.prepare(
      "SELECT name FROM pragma_table_info('manifest')"
    ).all() as any[]).map(r => r.name);
    expect(cols).toContain('path');
    expect(cols).toContain('size');
    expect(cols).toContain('sha256');
    expect(cols).toContain('embed_sha256');
  });

  // --- Upsert preserves status fields -----------------------------------------

  it('upsertNode extracts status from frontmatter', () => {
    store.upsertNode({
      id: 'test.md',
      title: 'Test',
      content: 'body',
      frontmatter: { status: 'superseded', superseded_by: '[[new.md]]' },
    });
    const node = store.getNode('test.md');
    expect(node?.status).toBe('superseded');
    expect(node?.supersededBy).toBe('[[new.md]]');
  });

  it('upsertNode extracts source_status from frontmatter', () => {
    store.upsertNode({
      id: 'raw.md',
      title: 'Raw',
      content: 'body',
      frontmatter: { source_status: 'retracted' },
    });
    const node = store.getNode('raw.md');
    expect(node?.sourceStatus).toBe('retracted');
  });

  // --- Full-text search status filtering --------------------------------------

  function seedNodes(s: Store) {
    s.upsertNode({ id: 'active.md',     title: 'Active',     content: 'resilient components',   frontmatter: { status: 'stable' } });
    s.upsertNode({ id: 'superseded.md', title: 'Superseded', content: 'resilient components old', frontmatter: { status: 'superseded', superseded_by: '[[active.md]]' } });
    s.upsertNode({ id: 'retracted.md',  title: 'Retracted',  content: 'resilient components raw', frontmatter: { source_status: 'retracted' } });
  }

  it('FTS search excludes superseded nodes by default', () => {
    seedNodes(store);
    const results = store.searchFullText('resilient components');
    const ids = results.map(r => r.nodeId);
    expect(ids).toContain('active.md');
    expect(ids).not.toContain('superseded.md');
  });

  it('FTS search excludes nodes with retracted source_status by default', () => {
    seedNodes(store);
    const results = store.searchFullText('resilient components');
    const ids = results.map(r => r.nodeId);
    expect(ids).not.toContain('retracted.md');
  });

  it('FTS search includes terminal nodes when includeTerminal=true', () => {
    seedNodes(store);
    const results = store.searchFullText('resilient components', true);
    const ids = results.map(r => r.nodeId);
    expect(ids).toContain('superseded.md');
    expect(ids).toContain('retracted.md');
  });

  it('FTS search result carries status and supersededBy fields', () => {
    seedNodes(store);
    const results = store.searchFullText('resilient components', true);
    const sup = results.find(r => r.nodeId === 'superseded.md');
    expect(sup?.status).toBe('superseded');
    expect(sup?.supersededBy).toBe('[[active.md]]');
  });

  // --- TERMINAL_STATUSES export -----------------------------------------------

  it('TERMINAL_STATUSES contains superseded and retracted', () => {
    expect(TERMINAL_STATUSES.has('superseded')).toBe(true);
    expect(TERMINAL_STATUSES.has('retracted')).toBe(true);
    expect(TERMINAL_STATUSES.has('stable')).toBe(false);
  });

  // --- Additive migration idempotence -----------------------------------------

  it('createSchema on existing DB does not throw (column already exists is swallowed)', () => {
    // A second Store on the same in-memory DB would re-run migrations —
    // but for an in-memory DB each Store is a new file, so we verify
    // the migration sql is safe by calling the private method a second time
    // via casting to any.
    expect(() => (store as any).migrateSchema()).not.toThrow();
  });
});
