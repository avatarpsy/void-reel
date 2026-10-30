/** AFFiNE's icon buttons get a name from their own tooltip (QA 29 Oct). */
import { describe, expect, it } from 'vitest';

import { labelButtons, tooltipText } from './toolbar-labels';

describe('tooltipText', () => {
  it('reads a plain string', () => {
    expect(tooltipText(' Zoom in ')).toBe('Zoom in');
  });
  it('reads the tip out of a shortcut template', () => {
    // html`<affine-tooltip-content-with-shortcut data-tip="${'Eraser'}" data-shortcut="${'E'}">`
    expect(tooltipText({ strings: ['<a data-tip="', '" data-shortcut="', '">'], values: ['Eraser', 'E'] }))
      .toBe('Eraser');
  });
  it('gives nothing for nothing', () => {
    expect(tooltipText(undefined)).toBe('');
    expect(tooltipText({ values: [1, null] })).toBe('');
  });
});

describe('labelButtons', () => {
  it('names icon buttons inside shadow roots and leaves named ones alone', () => {
    const host = document.createElement('div');
    const toolbar = document.createElement('edgeless-zoom-toolbar');
    host.append(toolbar);
    const shadow = toolbar.attachShadow({ mode: 'open' });

    const fit = document.createElement('edgeless-tool-icon-button');
    (fit as unknown as { tooltip: string }).tooltip = 'Fit to screen';
    const named = document.createElement('edgeless-tool-icon-button');
    named.setAttribute('aria-label', 'Already named');
    (named as unknown as { tooltip: string }).tooltip = 'Other';
    const pct = document.createElement('button');
    pct.className = 'zoom-percent';
    pct.textContent = '100%';
    shadow.append(fit, named, pct);

    const walked = labelButtons(host);
    expect(walked).toContain(shadow);
    expect(fit.getAttribute('aria-label')).toBe('Fit to screen');
    expect(named.getAttribute('aria-label')).toBe('Already named');
    expect(pct.getAttribute('aria-label')).toBe('Zoom to 100%');
  });
});
