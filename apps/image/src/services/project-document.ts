import type { Project } from '../types/project';

/** Undo retains old assets in memory. A saved document only needs the assets
 * referenced by its layers, and the whole picture behind a cut out one; copying them must not modify the live undo state. */
export function compactProjectDocument(project: Project): Project {
  const used = new Set(Object.values(project.layers)
    .flatMap(layer => layer.type === 'image' ? [layer.sourceId] : []));
  for (const id of [...used]) {
    const whole = project.assets[id]?.cutout?.of;
    if (whole) used.add(whole);
  }
  const assets = Object.fromEntries(Object.entries(project.assets).filter(([id]) => used.has(id)));
  return { ...project, assets };
}
