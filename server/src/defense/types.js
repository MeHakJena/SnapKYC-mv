// JSDoc type definitions for the pluggable fraud-defense co-pilot layer.

/**
 * @typedef {"injection"|"pad"|"deepfake"|"document"|"biometric"|"data"|"context"} DefenseLayer
 * @typedef {"live"|"post_call"|"both"} DetectorMode
 * @typedef {"info"|"warning"|"critical"} Severity
 *
 * @typedef {Object} SessionContext
 * @property {string} sessionId
 * @property {number} startedAtMs
 * @property {string} [agentId]
 * @property {Object} [session]
 *
 * @typedef {Object} FrameSample
 * @property {"frame"} kind
 * @property {number} frameId
 * @property {number} width
 * @property {number} height
 * @property {Buffer|Uint8Array} rgb  // tightly packed RGB24 pixels (width * height * 3)
 * @property {number} timestampMs     // offset from call start
 *
 * @typedef {Object} AudioSample
 * @property {"audio"} kind
 * @property {Buffer|Int16Array} pcm
 * @property {number} sampleRate
 * @property {number} timestampMs
 *
 * @typedef {Object} MetadataSample
 * @property {"metadata"} kind
 * @property {Object} data
 * @property {number} timestampMs
 *
 * @typedef {Object} DetectorResult
 * @property {string} detector
 * @property {string} version
 * @property {number} score            // 0 = clean, 1 = certain attack
 * @property {boolean} passed
 * @property {Severity|null} severity
 * @property {string} reasonCode
 * @property {string} message
 * @property {string|null} suggestedAction
 * @property {Object} evidence
 * @property {number} timestampMs
 *
 * @typedef {Object} Detector
 * @property {string} name
 * @property {DefenseLayer} layer
 * @property {DetectorMode} mode
 * @property {string} version
 * @property {(ctx: SessionContext, sample: FrameSample|AudioSample|MetadataSample) => Promise<DetectorResult>} analyze
 *
 * @typedef {Object} AlertEvent
 * @property {string} sessionId
 * @property {string} alertId
 * @property {Severity} severity
 * @property {DefenseLayer} layer
 * @property {string} detector
 * @property {string} reasonCode
 * @property {string} message
 * @property {number} confidence
 * @property {string|null} suggestedAction
 * @property {string|null} evidenceThumbnailUrl
 * @property {number} tOffsetMs
 * @property {"open"|"acknowledged"|"dismissed"} status
 * @property {number} [occurrenceCount]
 */

export {};
