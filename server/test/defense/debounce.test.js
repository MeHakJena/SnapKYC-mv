import { describe, it, expect } from 'vitest';
import { DebounceEngine } from '../../src/defense/debounce.js';

function makeResult(overrides = {}) {
  return {
    detector: 'face_count',
    version: '1.0.0-ultraface',
    score: 0.9,
    passed: false,
    severity: 'critical',
    reasonCode: 'SECOND_FACE',
    message: '2 faces detected',
    suggestedAction: 'Confirm alone',
    evidence: {},
    timestampMs: 1000,
    ...overrides,
  };
}

describe('DebounceEngine', () => {
  it('suppresses single spikes (under 3 of 5) and creates an alert on persistence', () => {
    const engine = new DebounceEngine({ windowSize: 5, requiredHits: 3, dedupWindowMs: 30000 });

    // 2 spikes: should NOT raise live alert
    expect(engine.process(makeResult({ timestampMs: 300 }), 'pad').type).toBe('none');
    expect(engine.process(makeResult({ timestampMs: 600 }), 'pad').type).toBe('none');

    // Clean frame in between
    expect(
      engine.process(makeResult({ passed: true, severity: null, reasonCode: 'FACE_OK', score: 0.05, timestampMs: 900 }), 'pad').type
    ).toBe('none');

    // 3rd failure within last 5 samples -> create alert
    const third = engine.process(makeResult({ timestampMs: 1200 }), 'pad');
    expect(third.type).toBe('create');
    expect(third.result.reasonCode).toBe('SECOND_FACE');
  });

  it('deduplicates same reasonCode within 30 s by updating instead of creating', () => {
    const engine = new DebounceEngine({ windowSize: 5, requiredHits: 3, dedupWindowMs: 30000 });

    engine.process(makeResult({ timestampMs: 1000 }), 'pad');
    engine.process(makeResult({ timestampMs: 1300 }), 'pad');
    const created = engine.process(makeResult({ timestampMs: 1600 }), 'pad');
    expect(created.type).toBe('create');
    engine.markAlertCreated('SECOND_FACE', 'alert-1', 1600);

    // 10 seconds later -> updates existing alert
    const updated = engine.process(makeResult({ timestampMs: 11600 }), 'pad');
    expect(updated.type).toBe('update');
    expect(updated.alertId).toBe('alert-1');
    expect(updated.occurrenceCount).toBe(2);

    // > 30 seconds later -> creates a fresh alert
    const afterWindow = engine.process(makeResult({ timestampMs: 45000 }), 'pad');
    expect(afterWindow.type).toBe('create');
  });
});
