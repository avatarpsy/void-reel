/**
 * Speaker notes while presenting from one laptop.
 *
 * The room sees exactly what the presenter sees, so notes must stay hidden
 * until asked for, follow the slide on screen, and never move the deck.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import { PresentMode, notesStripHeight } from './PresentMode';
import { useProjectStore } from '../../../stores/project-store';

function press(key: string) {
  act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
}

describe('speaker notes in Present mode', () => {
  beforeEach(() => {
    useProjectStore.setState({ project: null, selectedLayerIds: [], selectedArtboardId: null } as any);
    const store = useProjectStore.getState();
    store.createProject('Deck', { width: 1920, height: 1080 });
    const first = useProjectStore.getState().project!.artboards[0];
    useProjectStore.getState().updateArtboard(first.id, { notes: 'Say who we are.\nThen the journey.' });
    useProjectStore.getState().addArtboard('Pricing', { width: 1920, height: 1080 });
  });

  it('starts hidden, and S shows the notes for the slide on screen', () => {
    render(<PresentMode onClose={() => {}} />);
    expect(screen.queryByTestId('present-notes')).toBeNull();

    press('s');
    const strip = screen.getByTestId('present-notes');
    expect(strip.textContent).toContain('Say who we are.');
    expect(strip.textContent).toContain('Slide 1 of 2');
    expect(strip.textContent).toContain('Next: Pricing');

    press('S');
    expect(screen.queryByTestId('present-notes')).toBeNull();
  });

  it('follows the deck: the next slide shows its own notes, or says it has none', () => {
    render(<PresentMode onClose={() => {}} />);
    press('s');
    press('ArrowRight');
    const strip = screen.getByTestId('present-notes');
    expect(strip.textContent).toContain('Slide 2 of 2');
    expect(strip.textContent).toContain('No notes for this slide.');
    expect(strip.textContent).toContain('Last slide');
  });

  it('hides the notes behind a blanked screen too', () => {
    render(<PresentMode onClose={() => {}} />);
    press('s');
    press('b');
    expect(screen.queryByTestId('present-notes')).toBeNull();
  });
});

describe('notesStripHeight', () => {
  it('takes about a third of a laptop screen', () => {
    expect(notesStripHeight(1080)).toBe(346);
  });
  it('never shrinks to a postage stamp or swallows the slide', () => {
    expect(notesStripHeight(400)).toBe(190);
    expect(notesStripHeight(2400)).toBe(380);
  });
});
