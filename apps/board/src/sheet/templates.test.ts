import { describe, expect, it } from 'vitest';

import { columnFor } from './post-rules';
import { templateTab } from './templates';

/**
 * A10 (founder, 12 Nov 2026): a video post needs its designed cover, so the
 * content calendar has a Cover column for it, named the way sheet-post reads it.
 */
describe('the content-calendar template', () => {
  it('has a Cover media column after Media, the column sheet-post reads as the cover', () => {
    const { tab } = templateTab('content-calendar');
    const names = tab.columns.map(c => c.name);
    expect(names.slice(names.indexOf('Media'), names.indexOf('Media') + 3)).toEqual(['Media', 'Cover', 'Status']);
    expect(tab.columns.find(c => c.name === 'Cover')?.type).toBe('media');
    expect(columnFor('cover', names)).toBe(names.indexOf('Cover'));
    expect(columnFor('media', names)).toBe(names.indexOf('Media'));
  });
});
