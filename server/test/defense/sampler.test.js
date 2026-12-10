import { describe, it, expect } from 'vitest';
import { FrameSampler } from '../../src/defense/sampler.js';

describe('FrameSampler bounded queue and fps limit', () => {
  it('enforces max fps and drops stale frames when queue exceeds size 2', async () => {
    const processed = [];
    let releaseFirst;
    const firstBlocked = new Promise((r) => {
      releaseFirst = r;
    });

    const sampler = new FrameSampler({
      targetFps: 4, // 250ms min interval
      maxQueueSize: 2,
      onFrame: async (frame) => {
        processed.push(frame.id);
        if (frame.id === 'f1') await firstBlocked;
      },
    });

    // Too-close frames within 250ms should be skipped by fps gate
    expect(sampler.push({ id: 'f1' }, 0)).toBe(true);
    expect(sampler.push({ id: 'f-too-soon' }, 50)).toBe(false);

    // Push 3 more frames at 250ms spacing while f1 is still running:
    // Queue holds max 2, so f2 gets dropped in favor of latest f3 & f4.
    expect(sampler.push({ id: 'f2' }, 250)).toBe(true);
    expect(sampler.push({ id: 'f3' }, 500)).toBe(true);
    expect(sampler.push({ id: 'f4' }, 750)).toBe(true);

    releaseFirst();
    await sampler.flush();

    expect(processed).toEqual(['f1', 'f3', 'f4']);
    expect(sampler.droppedCount).toBe(1);
    sampler.close();
  });
});
