// Document OCR + format validation detector (PAN regex, Aadhaar Verhoeff checksum, masked Aadhaar).
import { defenseConfig } from '../../../config/defense.config.js';
import { runOcrInWorker } from './ocrWorker.js';
import { extractIdFieldsFromText, isValidPan, verifyVerhoeff } from './verhoeff.js';

/**
 * Create the doc_ocr Detector.
 */
export function createDocOcrDetector({ ocrFn = runOcrInWorker } = {}) {
  const cfg = defenseConfig.detectors.docOcr;

  return {
    name: 'doc_ocr',
    layer: 'document',
    mode: 'both',
    sampleKinds: ['document'],
    version: '1.0.0',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'document') {
        throw new Error('doc_ocr expects a document sample');
      }

      const timestampMs = sample.timestampMs || 0;
      let rawText = sample.data?.rawText ?? null;
      let ocrError = null;
      if (rawText === null && sample.data?.imageBuffer) {
        try {
          rawText = await ocrFn(sample.data.imageBuffer, cfg.ocrTimeoutMs);
        } catch (err) {
          ocrError = err.message;
          rawText = '';
        }
      }

      const fields = extractIdFieldsFromText(rawText || '');
      const checks = {
        panValid: fields.pan ? isValidPan(fields.pan) : null,
        aadhaarVerhoeffValid: fields.aadhaar ? verifyVerhoeff(fields.aadhaar) : null,
        maskedAadhaar: Boolean(fields.maskedAadhaar),
      };

      const evidence = {
        docType: fields.docType,
        idLast4: fields.idLast4,
        pan: fields.pan,
        dob: fields.dob,
        name: fields.name,
        checks,
        ...(ocrError ? { ocrError } : {}),
      };

      // Invalid full Aadhaar checksum
      if (fields.aadhaar && !checks.aadhaarVerhoeffValid) {
        return {
          detector: 'doc_ocr',
          version: '1.0.0',
          score: cfg.invalidFormatScore,
          passed: false,
          severity: 'critical',
          reasonCode: 'AADHAAR_CHECKSUM_INVALID',
          message: 'Captured Aadhaar number failed Verhoeff checksum validation',
          suggestedAction: 'Re-capture the ID clearly or inspect for tampered digits',
          evidence,
          timestampMs,
        };
      }

      // Explicit PAN candidate that fails PAN regex
      const rawPanAttempt = sample.data?.claimedPan;
      if (rawPanAttempt && !isValidPan(rawPanAttempt)) {
        return {
          detector: 'doc_ocr',
          version: '1.0.0',
          score: cfg.invalidFormatScore,
          passed: false,
          severity: 'critical',
          reasonCode: 'PAN_FORMAT_INVALID',
          message: 'Claimed PAN number does not match standard format',
          suggestedAction: 'Ask customer to show original PAN card clearly',
          evidence,
          timestampMs,
        };
      }

      // Masked Aadhaar is valid per RBI V-CIP, logged as info for officer clarity
      if (checks.maskedAadhaar) {
        return {
          detector: 'doc_ocr',
          version: '1.0.0',
          score: cfg.maskedAadhaarScore,
          passed: true,
          severity: 'info',
          reasonCode: 'MASKED_AADHAAR_DETECTED',
          message: `Masked Aadhaar detected (ending ${fields.idLast4})`,
          suggestedAction: null,
          evidence,
          timestampMs,
        };
      }

      return {
        detector: 'doc_ocr',
        version: '1.0.0',
        score: 0.05,
        passed: true,
        severity: null,
        reasonCode: 'DOC_OCR_OK',
        message: ocrError
          ? `ID captured (OCR skipped: ${ocrError})`
          : fields.docType === 'unknown'
          ? 'ID captured (no machine-readable ID number found)'
          : `${fields.docType.toUpperCase()} format validated`,
        suggestedAction: null,
        evidence,
        timestampMs,
      };
    },
  };
}
