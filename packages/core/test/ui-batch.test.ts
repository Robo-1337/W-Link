import { describe, expect, it } from 'vitest'

import { colorDistance, colorOf, realRegion, runUiBatch, uiPixels, uiScreenshot, uiScreenWait } from '../src/ui-batch'

/** A fake node: records each request and answers like a node would. */
function fakeNode(answers: Partial<Record<string, (request: Record<string, unknown>) => unknown>> = {}) {
  const requests: Array<Record<string, unknown>> = []
  const call = async <T>(request: Record<string, unknown>): Promise<T> => {
    requests.push(request)
    const answer = answers[String(request.cmd)]
    if (answer)
      return answer(request) as T
    switch (request.cmd) {
      case 'kvm-input': return { mode: request.mode ?? 'post', action: request.action } as T
      case 'kvm-pixel': return { pixels: (request.points as Array<{ x: number, y: number }>).map(p => ({ ...p, color: '#ff0000' })), ms: 3 } as T
      case 'kvm-wait': return { met: true, ms: 120, polls: 4, color: '#00ff00' } as T
      case 'kvm-screenshot': return { png: 'iVBOR', width: 160, height: 120, scale: 4, originalWidth: 40, originalHeight: 30, originX: 0, originY: 0, region: request.region ? true : undefined } as T
      case 'ui-wait': return { met: true, seconds: 0.5, found: { text: 'OK' } } as T
      case 'ui-act': return { how: 'invoke', element: { id: '1' } } as T
      case 'kvm-topmost': return { hwnd: request.hwnd, topmost: request.on } as T
      default: throw new Error(`unexpected ${String(request.cmd)}`)
    }
  }
  return { call, requests }
}

describe('colours and regions', () => {
  it('normalizes colours and measures their distance', () => {
    expect(colorOf('#ABC')).toBe('#aabbcc')
    expect(colorOf('FF0000')).toBe('#ff0000')
    expect(() => colorOf('red')).toThrow(/not a colour/)
    expect(colorDistance('#102030', '#132a30')).toBe(10)
  })

  it('turns regions given in screenshot pixels into real pixels', () => {
    expect(realRegion({ x: 50, y: 25, width: 100, height: 40 }, 0.5)).toEqual({ x: 100, y: 50, width: 200, height: 80 })
    expect(realRegion(undefined, 2)).toBeUndefined()
  })
})

describe('the single tools\' coordinates', () => {
  it('pixel reads and waits divide by the screenshot scale and answer with the points as given', async () => {
    const { call, requests } = fakeNode()
    const read = await uiPixels(call, { hwnd: '0x1', points: [[100, 50], [10, 10]], scale: 0.5 })
    expect(requests[0]).toEqual({ cmd: 'kvm-pixel', hwnd: '0x1', points: [{ x: 200, y: 100 }, { x: 20, y: 20 }] })
    expect(read.pixels).toEqual([{ x: 100, y: 50, color: '#ff0000' }, { x: 10, y: 10, color: '#ff0000' }])
    await uiScreenWait(call, { kind: 'pixel', x: 10, y: 20, scale: 0.5, color: 'f00', timeoutMs: 2000 })
    expect(requests[1]).toMatchObject({ cmd: 'kvm-wait', kind: 'pixel', x: 20, y: 40, color: '#ff0000', timeoutMs: 2000 })
    await expect(uiScreenWait(call, { kind: 'pixel' })).rejects.toThrow(/needs x and y/)
    await expect(uiPixels(call, { points: [] })).rejects.toThrow(/Give x and y/)
  })

  it('a region screenshot refuses a node that ignored the region', async () => {
    const old = fakeNode({ 'kvm-screenshot': () => ({ png: 'x', width: 1280, height: 720, scale: 1, originalWidth: 1280, originalHeight: 720, originX: 0, originY: 0 }) })
    await expect(uiScreenshot(old.call, { region: { x: 0, y: 0, width: 10, height: 10 } })).rejects.toThrow(/too old to cut a region/)
    const shot = await uiScreenshot(old.call, {})
    expect(shot.width).toBe(1280)
  })
})

describe('a batch of UI steps (#7)', () => {
  it('runs every kind of step in order, with the batch\'s window, scale, and mode', async () => {
    const { call, requests } = fakeNode()
    const result = await runUiBatch(call, [
      { action: 'click', x: 10, y: 20 },
      { action: 'drag', x: 100, y: 400, x2: 100, y2: 100, durationMs: 500, holdMs: 100 },
      { action: 'key', key: 'enter', hwnd: '0x2', mode: 'post' },
      { action: 'sleep', ms: 30 },
      { action: 'wait', kind: 'pixel', x: 5, y: 6, color: '#00ff00' },
      { action: 'wait', kind: 'text', text: 'OK', timeoutMs: 2500 },
      { action: 'pixel', x: 1, y: 2, expect: '#ff0000', label: 'red?' },
      { action: 'screenshot', region: { x: 0, y: 0, width: 20, height: 15 }, zoom: 4 },
      { action: 'act', do: 'invoke', name: 'OK' },
      { action: 'topmost' },
    ], { defaults: { hwnd: '0x1', scale: 0.5, mode: 'send' } })
    expect(result.ok).toBe(true)
    expect(result.completed).toBe(10)
    expect(requests.map(r => r.cmd)).toEqual(['kvm-input', 'kvm-input', 'kvm-input', 'kvm-wait', 'ui-wait', 'kvm-pixel', 'kvm-screenshot', 'ui-act', 'kvm-topmost'])
    expect(requests[0]).toMatchObject({ hwnd: '0x1', action: 'click', mode: 'send', x: 10, y: 20, scale: 0.5 })
    expect(requests[1]).toMatchObject({ action: 'drag', x2: 100, y2: 100, durationMs: 500, holdMs: 100, scale: 0.5 })
    expect(requests[2]).toMatchObject({ hwnd: '0x2', mode: 'post' })
    expect(requests[3]).toMatchObject({ x: 10, y: 12, timeoutMs: 10_000 })
    expect(requests[4]).toMatchObject({ kind: 'text', text: 'OK', timeoutSec: 3 })
    expect(requests[6]).toMatchObject({ region: { x: 0, y: 0, width: 40, height: 30 }, zoom: 4 })
    expect(requests[7]).toMatchObject({ action: 'invoke', name: 'OK', hwnd: '0x1' })
    expect(result.steps[3]!.ms).toBeGreaterThanOrEqual(25)
    expect(result.steps[4]).toMatchObject({ met: true, waitedMs: 120 })
    expect(result.steps[6]).toMatchObject({ label: 'red?', color: '#ff0000', ok: true })
    expect(result.steps[7]).toMatchObject({ image: 1, scale: 4 })
    expect(result.images).toEqual([{ data: 'iVBOR', mimeType: 'image/png' }])
  })

  it('stops at a wait that ran out or a pixel of the wrong colour, unless told to go on', async () => {
    const { call } = fakeNode({ 'kvm-wait': () => ({ met: false, ms: 1000, polls: 30 }) })
    const stopped = await runUiBatch(call, [{ action: 'click', x: 1, y: 1 }, { action: 'wait', kind: 'change', timeoutMs: 1000 }, { action: 'click', x: 2, y: 2 }])
    expect(stopped).toMatchObject({ ok: false, completed: 2, total: 3, failedAt: 2 })
    expect(stopped.steps[1]!.error).toMatch(/not met within 1000 ms/)
    const going = await runUiBatch(call, [{ action: 'pixel', x: 1, y: 1, expect: '#0000ff', continueOnFail: true }, { action: 'click', x: 2, y: 2 }])
    expect(going).toMatchObject({ ok: false, completed: 2, failedAt: 1 })
    expect(going.steps[0]!.error).toMatch(/is #ff0000, not #0000ff/)
    const all = await runUiBatch(call, [{ action: 'wait', kind: 'stable' }, { action: 'click', x: 2, y: 2 }], { stopOnFail: false })
    expect(all.completed).toBe(2)
  })

  it('reports a node error in its step, and refuses a bad batch before running anything', async () => {
    const { call, requests } = fakeNode({ 'kvm-input': () => {
      throw new Error('There is no such window.')
    } })
    const failed = await runUiBatch(call, [{ action: 'click', x: 1, y: 1 }, { action: 'sleep', ms: 1 }])
    expect(failed.steps).toEqual([expect.objectContaining({ step: 1, ok: false, error: 'There is no such window.' })])
    await expect(runUiBatch(call, [])).rejects.toThrow(/at least one step/)
    await expect(runUiBatch(call, [{ action: 'click' }, { action: 'fly' as never }])).rejects.toThrow(/Step 2: action must be/)
    await expect(runUiBatch(call, Array.from({ length: 201 }, () => ({ action: 'sleep' as const, ms: 0 })))).rejects.toThrow(/200 at most/)
    expect(requests.length).toBe(1)
    const act = await runUiBatch(call, [{ action: 'act', name: 'x' }])
    expect(act.steps[0]!.error).toMatch(/act needs hwnd/)
  })
})
