import { describe, it, expect } from 'vitest';
import { createFaceCountDetector, initFaceCountModel } from '../../src/defense/detectors/faceCount.js';

describe('face_count ONNX detector', () => {
  it('initializes ONNX session once with intraOpNumThreads=1 and flags blank frame as NO_FACE', async () => {
    const { session, loadMs } = await initFaceCountModel();
    expect(session).toBeTruthy();
    expect(typeof loadMs).toBe('number');

    const detector = createFaceCountDetector();
    expect(detector.name).toBe('face_count');
    expect(detector.layer).toBe('pad');
    expect(detector.mode).toBe('live');

    const blankRgb = Buffer.alloc(320 * 240 * 3, 24);
    const result = await detector.analyze(
      { sessionId: 'test-session', startedAtMs: 0 },
      { kind: 'frame', frameId: 1, width: 320, height: 240, rgb: blankRgb, timestampMs: 500 }
    );

    expect(result.detector).toBe('face_count');
    expect(result.passed).toBe(false);
    expect(result.reasonCode).toBe('NO_FACE');
    expect(result.severity).toBe('warning');
    expect(result.score).toBeGreaterThan(0.5);
    expect(result.evidence.faceCount).toBe(0);
    expect(result.timestampMs).toBe(500);
  });
});
