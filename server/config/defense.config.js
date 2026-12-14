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
  maxPostCallFrames: Number(process.env.DEFENSE_MAX_POSTCALL_FRAMES || 12),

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
      variant: process.env.DEFENSE_PAD_VARIANT || 'minifasnet', // 'minifasnet' | 'mini128' | 'both'
      apiUrl: process.env.PAD_API_URL || '',
      apiTimeoutMs: Number(process.env.PAD_API_TIMEOUT_MS || 5000),
      apiToken: process.env.ML_API_TOKEN || '',
      modelPath: process.env.DEFENSE_PAD_MODEL_PATH || '',
      model27Path:
        process.env.DEFENSE_PAD_27_MODEL_PATH ||
        fileURLToPath(new URL('../models/local/2.7_80x80_MiniFASNetV2.onnx', import.meta.url)),
      model40Path:
        process.env.DEFENSE_PAD_40_MODEL_PATH ||
        fileURLToPath(new URL('../models/local/4_0_0_80x80_MiniFASNetV1SE.onnx', import.meta.url)),
      mini128Path:
        process.env.DEFENSE_PAD_MINI128_MODEL_PATH ||
        fileURLToPath(new URL('../models/local/minifas_128.onnx', import.meta.url)),
      scale27: 2.7,
      scale40: 4.0,
      mini128Scale: 1.5,
      mini128Size: 128,
      intraOpNumThreads: 1,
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
      asrProvider: process.env.DEFENSE_ASR_PROVIDER || 'stub', // 'vosk' | 'stub'
      asrApiUrl: process.env.ASR_API_URL || 'http://127.0.0.1:5055',
      asrTimeoutMs: Number(process.env.ASR_TIMEOUT_MS || 8000),
      apiToken: process.env.ML_API_TOKEN || '',
      grammarWords: ['zero', 'oh', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'],
      failScore: 0.9,
    },

    handOcclusion: {
      minConfidenceDropRatio: 0.25,
      minLumaDelta: 12,
      maxMissingRun: 12,
      failScore: 0.88,
    },

    deepfakeLive: {
      apiUrl: process.env.DEEPFAKE_API_URL || '',
      apiTimeoutMs: Number(process.env.DEEPFAKE_API_TIMEOUT_MS || 5000),
      apiToken: process.env.ML_API_TOKEN || '',
      modelPath:
        process.env.DEFENSE_DEEPFAKE_LIVE_MODEL_PATH ||
        process.env.DEFENSE_DEEPFAKE_EFFB4_MODEL_PATH ||
        fileURLToPath(new URL('../models/local/deepfakebench_effb4.onnx', import.meta.url)),
      threshold: Number(process.env.DEFENSE_DEEPFAKE_LIVE_THRESHOLD || 0.6),
      inputSize: 256,
      cropScale: 1.3,
      mean: [0.5, 0.5, 0.5],
      std: [0.5, 0.5, 0.5],
      intraOpNumThreads: 1,
      stubClearScore: 0.04,
    },

    deepfakePostCall: {
      apiUrl: process.env.DEEPFAKE_API_URL || '',
      apiTimeoutMs: Number(process.env.DEEPFAKE_API_TIMEOUT_MS || 15000),
      apiToken: process.env.ML_API_TOKEN || '',
      frameClassifierModelPath:
        process.env.DEFENSE_DEEPFAKE_FRAME_MODEL_PATH ||
        process.env.DEFENSE_DEEPFAKE_EFFB4_MODEL_PATH ||
        fileURLToPath(new URL('../models/local/deepfakebench_effb4.onnx', import.meta.url)),
      frameClassifierThreshold: Number(process.env.DEFENSE_DEEPFAKE_FRAME_THRESHOLD || 0.55),
      inputSize: 256,
      cropScale: 1.3,
      mean: [0.5, 0.5, 0.5],
      std: [0.5, 0.5, 0.5],
      intraOpNumThreads: 1,
      freqArtifactThreshold: 0.45,
      freqScore: 0.82,
      minMeanPairwiseCosine: Number(process.env.DEFENSE_ID_DRIFT_MIN_COSINE || 0.48),
      maxCosineStdDev: 0.22,
      driftScore: 0.86,
      minRppgBilateralCorr: 0.35,
      minRppgSnr: 0.08,
      rppgScore: 0.76,
    },

    idCapture: {
      // Normalized box centered at ~60% width with 1.59:1 card ratio on 16:9 / 4:3 frames
      box: { x1: 0.20, y1: 0.165, x2: 0.80, y2: 0.835, widthRatio: 0.60, aspectRatio: 1.59 },
      ttlMs: Number(process.env.DEFENSE_ID_CAPTURE_TTL_MS || 30000),
      maxAttempts: Number(process.env.DEFENSE_ID_CAPTURE_MAX_ATTEMPTS || 3),
      autoCaptureHoldMs: Number(process.env.DEFENSE_ID_AUTOCAPTURE_HOLD_MS || 1000),
      minCardBorderEdgeRatio: 0.18, // card boundary edge fill inside box margins
      minInteriorContrast: 10,      // prevents blank wall inside box passing as card
      minLaplacianVariance: 32,     // sharpness threshold inside box
      glarePixelThreshold: 245,     // near-saturated pixel threshold
      maxGlareRatio: 0.14,          // max fraction of glare pixels allowed
      minServerMatchSimilarity: 0.68, // anti-tamper similarity between upload crop & LiveKit crop
      maxServerMatchMae: 0.28,        // max normalized pixel MAE between upload crop & LiveKit crop
      mismatchScore: 0.96,            // critical alert score for ID_IMAGE_MISMATCH
      noPhotoScore: 0.72,             // warning alert score for ID_PHOTO_NOT_FOUND
    },
  },

  // Phase 6: Risk Fusion Engine, hard-fail overrides, and optional grounded LLM summary.
  riskEngine: {
    trustTierNotice: 'web trust tier: no device attestation available',
    approveMaxScore: 34, // 0..34 => approve, 35..69 => review, 70..100 => reject
    rejectMinScore: 70,
    intercept: -1.65,
    baselineFeatureScore: 0.1,
    defaultWeight: 1.4,
    hardFailReasonCodes: [
      'VIRTUAL_CAMERA_LABEL',
      'AUTOMATION_DETECTED',
      'FACE_MISMATCH',
      'WATCHLIST_HIT',
      'TEMPORAL_ID_DRIFT',
      'AADHAAR_CHECKSUM_INVALID',
      'PAN_FORMAT_INVALID',
      'ID_LAST4_MISMATCH',
      'HEAD_POSE_CHALLENGE_FAILED',
      'CLOSER_FARTHER_CHALLENGE_FAILED',
      'SCREEN_FLASH_SYNC_FAILED',
      'READ_DIGITS_FAILED',
      'HAND_OCCLUSION_FAILED',
      'OUTSIDE_INDIA_IP',
      'REPLAY_SUSPECTED',
      'ID_IMAGE_MISMATCH',
    ],
    weights: {
      client_integrity: 2.8,
      face_match_1to1: 3.1,
      identity_dedupe: 3.0,
      deepfake_identity_drift: 2.6,
      deepfake_live_effb4: 2.2,
      deepfake_postcall_effb4: 2.2,
      STUB_deepfake_live: 2.2,
      STUB_deepfake_frame_classifier: 2.2,
      deepfake_freq_artifacts: 1.8,
      deepfake_rppg_coherence: 1.5,
      screen_replay_heuristic: 1.8,
      passive_pad_minifasnet: 1.9,
      STUB_passive_pad: 1.9,
      head_pose: 2.2,
      closer_farther: 2.0,
      screen_flash: 2.4,
      hand_occlusion: 1.9,
      asr_vosk_digits: 1.8,
      STUB_asr_digits: 1.8,
      doc_ocr: 2.1,
      identity_data_match: 2.0,
      ip_context: 1.7,
      webrtc_stats: 1.4,
      face_count: 1.3,
      face_quality: 1.0,
    },
  },

  llmSummary: {
    enabled: process.env.LLM_SUMMARY_ENABLED === 'true',
    provider: process.env.LLM_SUMMARY_PROVIDER || (process.env.OPENAI_API_KEY ? 'openai' : 'gemini'),
    openaiApiKey: process.env.OPENAI_API_KEY || '',
    openaiModel: process.env.OPENAI_MODEL || 'gpt-4o-mini',
    geminiApiKey: process.env.GEMINI_API_KEY || '',
    geminiModel: process.env.GEMINI_MODEL || 'gemini-2.0-flash',
    timeoutMs: 6000,
  },
};
