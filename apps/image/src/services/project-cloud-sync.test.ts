import { beforeEach, expect, it, vi } from 'vitest';
const m = vi.hoisted(() => ({ put: vi.fn(async () => undefined), status: vi.fn() }));
vi.mock('./export-service', () => ({ exportArtboard: vi.fn() }));
vi.mock('./voidspace-storage', () => ({ getVoidspaceIdToken: async () => 'test-token' }));
vi.mock('./project-name', () => ({ projectDisplayName: (p: { name?: string }) => p.name || '' }));
vi.mock('./project-document', () => ({ compactProjectDocument: (p: unknown) => p }));
vi.mock('./project-cloud-status', () => ({ setCloudSaveStatus: m.status }));
vi.mock('@openreel/asset-browser', () => ({ sendToUploadSession: m.put }));
import { saveProjectDocument } from './project-cloud-sync';

beforeEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });
const project = (updatedAt: number) => ({ id: 'p', name: 'Deck', updatedAt, artboards: [{ id: 'a' }], layers: {}, assets: {} }) as any;
const reply = (body: unknown) => ({ ok: true, json: async () => body });

it('stores the document itself, never the request envelope, on a direct save', async () => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(reply({ ok: true, uploadUrl: 'https://upload.example', ticket: 't' }))
    .mockResolvedValueOnce(reply({ ok: true, bytes: 1, updatedAt: 40 }));
  vi.stubGlobal('fetch', fetcher);
  expect(await saveProjectDocument(project(40))).toBe(true);
  const blob = (m.put.mock.calls[0] as unknown[])[3] as Blob;
  const text = await new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(blob);
  });
  expect(JSON.parse(text)).toEqual(project(40));
  const start = JSON.parse(fetcher.mock.calls[0][1].body);
  expect(start).toEqual({ projectId: 'p', bytes: JSON.stringify(project(40)).length, updatedAt: 40 });
});

it('still sends the envelope to the one-request route when the tab is leaving', async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(reply({ ok: true, bytes: 1, updatedAt: 50 }));
  vi.stubGlobal('fetch', fetcher);
  expect(await saveProjectDocument(project(50), { leaving: true })).toBe(true);
  expect(fetcher.mock.calls[0][0]).toBe('/api/studio/image-doc');
  expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ projectId: 'p', doc: project(50), updatedAt: 50 });
});
