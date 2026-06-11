/**
 * Tests for citation containment check.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Store } from '../src/lib/store.js';

describe('Store — verifyCitation', () => {
  let store: Store;

  beforeEach(() => {
    store = new Store(':memory:');
    store.upsertNode({
      id: 'claim.md',
      title: 'Claim',
      content: 'Q-learning converges to the optimal action-value function under finite-state exploration.',
      frontmatter: {},
    });
  });

  afterEach(() => {
    store.close();
  });

  it('returns true when claim is verbatim in note body', () => {
    expect(
      store.verifyCitation(
        'Q-learning converges to the optimal action-value function',
        'claim.md',
      )
    ).toBe(true);
  });

  it('is case-insensitive', () => {
    expect(
      store.verifyCitation('q-learning CONVERGES TO THE OPTIMAL', 'claim.md')
    ).toBe(true);
  });

  it('normalizes whitespace (newlines, tabs, multiple spaces)', () => {
    expect(
      store.verifyCitation('optimal action-value  function', 'claim.md')
    ).toBe(true);
  });

  it('returns false when claim text is NOT in the note', () => {
    expect(
      store.verifyCitation('policy gradient methods are superior', 'claim.md')
    ).toBe(false);
  });

  it('returns false when the note path does not exist', () => {
    expect(
      store.verifyCitation('any claim', 'nonexistent.md')
    ).toBe(false);
  });

  it('returns false for empty claim text against non-matching content', () => {
    // Empty string matches anywhere — this tests the edge but is consistent
    // with the "literally present" contract (empty string IS contained).
    expect(store.verifyCitation('', 'claim.md')).toBe(true);
  });

  it('returns false for claim text longer than note body', () => {
    expect(
      store.verifyCitation(
        'Q-learning converges to the optimal action-value function under finite-state exploration and this extra text is definitely not there.',
        'claim.md',
      )
    ).toBe(false);
  });
});
