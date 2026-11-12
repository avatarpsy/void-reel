/**
 * Presenting owns the keyboard.
 *
 * Present mode is an overlay on the editor's own window, so the editor's
 * shortcuts heard every key too. Backspace is "previous slide" to a presenter
 * and "delete the selected layer" to the editor — it did both, and autosave
 * kept the deletion.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useKeyboardShortcuts } from './keyboard-service';
import { useProjectStore } from '../stores/project-store';
import { useUIStore } from '../stores/ui-store';

function press(key: string) {
  act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
}

describe('editor shortcuts while presenting', () => {
  let layerId = '';

  beforeEach(() => {
    useProjectStore.setState({ project: null, selectedLayerIds: [], selectedArtboardId: null });
    useProjectStore.getState().createProject('Deck', { width: 1920, height: 1080 });
    layerId = useProjectStore.getState().addTextLayer('Keep me');
    useProjectStore.getState().selectLayers([layerId]);
    useUIStore.setState({ isPresenting: false, activeTool: 'select' } as any);
  });

  it('Backspace moves the slides, and never deletes the selected layer', () => {
    useUIStore.setState({ isPresenting: true } as any);
    renderHook(() => useKeyboardShortcuts());
    press('Backspace');
    press('Delete');
    expect(useProjectStore.getState().project!.layers[layerId]).toBeDefined();
  });

  it('letters do not switch tools behind the slides', () => {
    useUIStore.setState({ isPresenting: true } as any);
    renderHook(() => useKeyboardShortcuts());
    press('b');
    expect(useUIStore.getState().activeTool).toBe('select');
  });

  it('still deletes the selected layer while editing', () => {
    renderHook(() => useKeyboardShortcuts());
    press('Backspace');
    expect(useProjectStore.getState().project!.layers[layerId]).toBeUndefined();
  });
});
