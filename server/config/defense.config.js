// Centralized thresholds and runtime settings for the real-time fraud-defense co-pilot.
// Nothing is hard-coded inside detectors or the debounce engine.
import { fileURLToPath } from 'node:url';

export const defenseConfig = {
  // Feature flag: must be explicitly set to "true" to activate the defense layer.
  enabled: process.env.DEFENSE_LAYER_ENABLED === 'true',

  // Sampling & memory bounds (kept low for Render 512 MB free tier).
  sampleFps: Number(process.env.DEFENSE_SAMPLE_FPS || 3.5),
  frameMaxWidth: Number(process.env.DEFENSE_FRAME_MAX_WIDTH || 320),
  frameMaxHeight: Number(process.env.DEFENSE_FRAME_MAX_HEIGHT || 240),
  workerQueueMaxSize: Number(process.env.DEFENSE_QUEUE_MAX_SIZE || 2),
  maxPostCallFrames: Number(process.env.DEFENSE_MAX_POSTCALL_FRAMES || 24),

  // Debounce & de-duplication rules.
  debounce: {
    windowSize: 5,       // examine last N samples per detector/reasonCode
    requiredHits: 3,     // raise alert when at least M of the last N samples failed
    dedupWindowMs: 30000 // update existing alert instead of creating a new one within 30 s
  },

  // Replay & token security rules.
  replay: {
    joinNonceTtlMs: Number(process.env.DEFENSE_JOIN_NONCE_TTL_MS || 15 * 60 * 1000), // 15 min
    clientTsSkewMs: Number(process.env.DEFENSE_CLIENT_TS_SKEW_MS || 30 * 1000),       // +/- 30 s
    livekitTokenTtl: '10m',                                                         // <= 10 min
    challengeTtlMs: Number(process.env.DEFENSE_CHALLENGE_TTL_MS || 60 * 1000),      // 60 s
  },

  // Live & metadata detectors configuration.
  detectors: {
    faceCount: {
      modelPath: fileURLToPath(new URL('../models/version-RFB-320.onnx', import.meta.url)),
      scoreThreshold: 0.65,   // minimum confidence for a detected face box
      iouThreshold: 0.3,      // NMS overlap threshold
      noFaceScore: 0.8,       // attack score emitted when 0 faces are found
      multiFaceScore: 0.92,   // attack score emitted when > 1 faces are found
      intraOpNumThreads: 1,   // limit ONNX threads to keep memory & CPU low on Render
    },

    clientIntegrity: {
      virtualCameraKeywords: [
        'obs',
        'manycam',
        'snap camera',
        'xsplit',
        'virtual',
        'camtwist',
        'droidcam',
        'iriun',
        'epoccam',
        'splitcam',
        'youcam',
        'chromacam',
        'mmhmm',
        'ndi',
      ],
      virtualCameraScore: 0.95,
      webdriverScore: 0.9,
      headlessScore: 0.85,
      trackAnomalyScore: 0.6,
      minFpsThreshold: 8,
    },

    webrtcStats: {
      fpsJumpRatio: 0.5,         // >= 50% sudden FPS swing triggers warning
      timingRegularityCvMin: 0.02, // artificially constant frame intervals (<2% CV) across samples
      resolutionJumpScore: 0.75,
      frameTimingScore: 0.65,
      minSamplesForTimingCheck: 4,
    },

    ipContext: {
      providerTimeoutMs: 2500,
      gpsIpDistanceWarnKm: 150,
      gpsIpDistanceCriticalKm: 500,
      vpnScore: 0.75,
      outsideIndiaIpScore: 0.8,
      gpsIpWarnScore: 0.7,
      gpsIpCriticalScore: 0.9,
    },

    faceQuality: {
      blurVarianceMin: 35,
      brightnessMin: 40,
      brightnessMax: 225,
      minFaceAreaRatio: 0.04,
      occlusionContrastRatioMin: 0.25,
      lowQualityScore: 0.65,
    },

    headPose: {
      modelPath: fileURLToPath(new URL('../models/fsanet-var.onnx', import.meta.url)),
      intraOpNumThreads: 1,
      yawDeg: 12,        // minimum absolute yaw (degrees) to count as left/right turn
      pitchDeg: 10,      // minimum absolute pitch (degrees) to count as up/down nod
      minMotionRangeDeg: 8, // static photos have near-zero yaw/pitch variance
      failScore: 0.9,
    },

    docOcr: {
      ocrTimeoutMs: 25000,
      invalidFormatScore: 0.85,
      maskedAadhaarScore: 0.15, // informational/warning note, masked Aadhaar is valid per RBI V-CIP
    },

    faceMatch: {
      modelPath: fileURLToPath(new URL('../models/w600k_mbf.onnx', import.meta.url)),
      intraOpNumThreads: 1,
      minCosineSimilarity: Number(process.env.DEFENSE_FACE_MATCH_THRESHOLD || 0.35),
      mismatchScore: 0.95,
      noIdFaceScore: 0.7,
    },

    identityMatch: {
      minNameSimilarity: 0.72,
      nameMismatchScore: 0.82,
      dobMismatchScore: 0.9,
      last4MismatchScore: 0.92,
    },

    dedupe: {
      minCosineSimilarity: Number(process.env.DEFENSE_DEDUPE_THRESHOLD || 0.55),
      duplicateScore: 0.85,
      watchlistScore: 0.98,
    },

    passivePad: {
      modelPath: process.env.DEFENSE_PAD_MODEL_PATH || '',
      threshold: Number(process.env.DEFENSE_PAD_THRESHOLD || 0.5),
      stubClearScore: 0.05,
    },

    screenReplay: {
      moirePeakRatioMin: 0.42, // periodic scanline/grid ratio above natural photo texture
      bezelLineDensityMin: 0.48, // straight edge ratio across outer border bands
      moireScore: 0.78,
      bezelScore: 0.72,
    },

    closerFarther: {
      expandRatioMin: 1.32,
      shrinkRatioMax: 0.80,
      minDynamicRange: 1.15,
      maxAspectDriftRatio: 0.4,
      failScore: 0.9,
    },

    screenFlash: {
      steps: 4,
      stepMs: 500,
      maxLagMs: 800,
      minCorrelation: 0.55,
      minColorSwing: 6,
      failScore: 0.9,
    },

    readDigits: {
      digitCount: 4,
      asrProvider: process.env.DEFENSE_ASR_PROVIDER || 'stub',
      asrApiUrl: process.env.ASR_API_URL || '',
      failScore: 0.9,
    },

    handOcclusion: {
      minConfidenceDropRatio: 0.25,
      minLumaDelta: 12,
      maxMissingRun: 12,
      failScore: 0.88,
    },

    deepfakeLive: {
      modelPath: process.env.DEFENSE_DEEPFAKE_LIVE_MODEL_PATH || '',
      threshold: Number(process.env.DEFENSE_DEEPFAKE_LIVE_THRESHOLD || 0.6),
      stubClearScore: 0.04,
    },

    deepfakePostCall: {
      frameClassifierModelPath: process.env.DEFENSE_DEEPFAKE_FRAME_MODEL_PATH || '',
      frameClassifierThreshold: Number(process.env.DEFENSE_DEEPFAKE_FRAME_THRESHOLD || 0.6),
      freqArtifactThreshold: 0.45,
      freqScore: 0.82,
      minMeanPairwiseCosine: Number(process.env.DEFENSE_ID_DRIFT_MIN_COSINE || 0.48),
      maxCosineStdDev: 0.22,
      driftScore: 0.86,
      minRppgBilateralCorr: 0.35,
      minRppgSnr: 0.08,
      rppgScore: 0.76,
    },
  },
};
