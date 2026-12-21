import { describe, expect, it } from 'vitest'
import { MAX_STRIP, MAX_TILES, outputFormat, pickMimeType, planRecording, type RecSource } from './recordingLayout'

const cam = (id: string): RecSource => ({ key: `${id}:camera`, identity: id, name: id, isScreen: false })
const scr = (id: string): RecSource => ({ key: `${id}:screen_share`, identity: id, name: id, isScreen: true })
const size = { width: 1280, height: 720 }
const inside = (r: { x: number; y: number; w: number; h: number }) =>
  r.x >= 0 && r.y >= 0 && r.x + r.w <= size.width && r.y + r.h <= size.height

describe('planRecording', () => {
  it('one person fills the frame', () => {
    expect(planRecording([cam('a')], size)).toEqual([{ key: 'a:camera', rect: { x: 0, y: 0, w: 1280, h: 720 }, role: 'full', speaking: false }])
  })

  it('1:1 is side by side, the speaker ringed', () => {
    const p = planRecording([cam('a'), cam('b')], { ...size, speakerIdentity: 'b' })
    expect(p).toHaveLength(2)
    expect(p[0]!.rect.y).toBe(p[1]!.rect.y)
    expect(p[0]!.rect.x).toBeLessThan(p[1]!.rect.x)
    expect(p.map(i => i.speaking)).toEqual([false, true])
    expect(p.every(i => inside(i.rect))).toBe(true)
  })

  it('a group is a grid that never overlaps', () => {
    const p = planRecording(['a', 'b', 'c', 'd'].map(cam), size)
    expect(p).toHaveLength(4)
    for (const a of p) for (const b of p) {
      if (a === b) continue
      const overlap = a.rect.x < b.rect.x + b.rect.w && b.rect.x < a.rect.x + a.rect.w && a.rect.y < b.rect.y + b.rect.h && b.rect.y < a.rect.y + a.rect.h
      expect(overlap).toBe(false)
    }
    expect(p.every(i => inside(i.rect))).toBe(true)
  })

  it('a big group keeps the speaker and the most recent speakers', () => {
    const people = Array.from({ length: 25 }, (_, i) => cam(`p${i}`))
    const p = planRecording(people, { ...size, speakerIdentity: 'p24', recentSpeakers: ['p23', 'p22'] })
    expect(p).toHaveLength(MAX_TILES)
    const keys = p.map(i => i.key)
    expect(keys).toContain('p24:camera')
    expect(keys).toContain('p23:camera')
  })

  it('a screen share takes the stage with a strip of cameras', () => {
    const p = planRecording([scr('a'), cam('a'), cam('b'), cam('c'), cam('d'), cam('e'), cam('f')], { ...size, speakerIdentity: 'f' })
    expect(p[0]!.role).toBe('stage')
    expect(p[0]!.key).toBe('a:screen_share')
    const strip = p.filter(i => i.role === 'strip')
    expect(strip).toHaveLength(MAX_STRIP)
    expect(strip[0]!.key).toBe('f:camera')
    expect(p.every(i => inside(i.rect))).toBe(true)
  })

  it('a share alone fills the frame', () => {
    expect(planRecording([scr('a')], size)[0]!.role).toBe('full')
  })

  it('nobody: nothing to draw', () => {
    expect(planRecording([], size)).toEqual([])
  })

  it('alone (pip): the screen fills the frame, the camera sits in the bottom-right corner', () => {
    const p = planRecording([scr('a'), cam('a')], { ...size, pip: true })
    expect(p.map(i => i.role)).toEqual(['full', 'pip'])
    const pip = p[1]!.rect
    expect(inside(pip)).toBe(true)
    expect(pip.x + pip.w).toBeGreaterThan(size.width * 0.9)
    expect(pip.y + pip.h).toBeGreaterThan(size.height * 0.9)
    expect(pip.w).toBeLessThan(size.width * 0.3)
  })

  it('a portrait frame with a screen uses the corner too', () => {
    const tall = { width: 1080, height: 1920 }
    const p = planRecording([scr('a'), cam('a')], tall)
    expect(p.map(i => i.role)).toEqual(['full', 'pip'])
    expect(p[1]!.rect.x + p[1]!.rect.w).toBeLessThanOrEqual(tall.width)
  })
})

describe('format', () => {
  it('720p for cameras, 1080p with a screen share', () => {
    expect(outputFormat({ screenShare: false })).toMatchObject({ width: 1280, height: 720 })
    expect(outputFormat({ screenShare: true })).toMatchObject({ width: 1920, height: 1080 })
  })

  it('other shapes keep the long side and even sizes', () => {
    expect(outputFormat({ screenShare: true, aspect: 9 / 16 })).toMatchObject({ width: 1080, height: 1920 })
    expect(outputFormat({ screenShare: false, aspect: 1 })).toMatchObject({ width: 1280, height: 1280 })
    const f = outputFormat({ screenShare: false, aspect: 4 / 5 })
    expect(f.width % 2).toBe(0)
    expect(f.height).toBe(1280)
  })

  it('prefers MP4, falls back to WebM', () => {
    expect(pickMimeType(t => t.startsWith('video/mp4'))!.ext).toBe('mp4')
    expect(pickMimeType(t => t.startsWith('video/webm'))!.ext).toBe('webm')
    expect(pickMimeType(() => false)).toBeNull()
  })
})
