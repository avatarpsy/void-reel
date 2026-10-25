/**
 * The editor half of `inline-size.ts`: teaches the board's inline manager to
 * keep and draw `vsSize`. Kept apart from the attribute's pure helpers so the
 * markdown carriers (`inline-marks.ts`) do not drag lit and BlockSuite's std
 * into every module — and every test — that converts a document.
 */
import { html } from 'lit';
import { LifeCycleWatcher } from '@blocksuite/std';
import { DefaultInlineManagerExtension } from '@blocksuite/affine/inlines/preset';

import { INLINE_SIZE_ATTR, inlineSize } from './inline-size';

/** The PDF's body size; the canvas page's body is `--affine-font-base` (16px). */
const BODY_POINTS = 11;

export class InlineSizeExtension extends LifeCycleWatcher {
  static override key = 'voidspace-inline-size';

  override created() {
    let manager: any;
    try {
      manager = this.std.get(DefaultInlineManagerExtension.identifier as any);
    } catch {
      return; // no rich text in this scope — nothing to teach
    }
    if (!manager || manager.__vsInlineSize) return;
    manager.__vsInlineSize = true;

    /**
     * THE SCHEMA. `AttributeService.normalizeAttributes` is the only caller,
     * and it calls `safeParse` and nothing else — so the stock schema is
     * asked about everything else and the size is added back when valid.
     * Wrapped rather than extended because the board does not own a copy of
     * zod, and mixing two copies of it is how `instanceof` checks fail.
     */
    const baseSchema = manager.getSchema.bind(manager);
    manager.getSchema = () => {
      const inner = baseSchema();
      return {
        safeParse(value: any) {
          const size = inlineSize(value?.[INLINE_SIZE_ATTR]);
          const rest = value && typeof value === 'object' ? { ...value } : value;
          if (rest && typeof rest === 'object') delete rest[INLINE_SIZE_ATTR];
          const parsed = inner.safeParse(rest);
          if (!parsed.success || size === undefined) return parsed;
          return { ...parsed, data: { ...parsed.data, [INLINE_SIZE_ATTR]: size } };
        },
      };
    };

    /**
     * THE RENDERER. Whatever the stock renderer draws — bold, a link, a
     * colour — drawn inside a span at the run's size. In units of the page's
     * own body size, so 40pt in an 11pt document is 40/11 of the canvas body
     * whether the run is in a paragraph or a heading, as it is in the PDF.
     */
    const baseRenderer = manager.getRenderer.bind(manager);
    manager.getRenderer = () => {
      const inner = baseRenderer();
      return (props: any) => {
        const drawn = inner(props);
        const size = inlineSize(props?.delta?.attributes?.[INLINE_SIZE_ATTR]);
        if (size === undefined) return drawn;
        const scale = (size / BODY_POINTS).toFixed(4);
        return html`<span
          class="vs-inline-size"
          data-vs-size=${String(size)}
          style="font-size: calc(var(--affine-font-base, 16px) * ${scale}); line-height: 1.2;"
        >${drawn}</span>`;
      };
    };
  }
}
