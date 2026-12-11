// STUB: Aadhaar Secure-QR / Offline eKYC XML signature verification.
// Real verification requires UIDAI's official X.509 signing certificate (uidai_auth_sign_prod.cer)
// to verify the RSA-SHA256 XMLDSig signature (or licensed KUA/AUA / DigiLocker API access).
// This stub implements the full Detector contract with deterministic mock verification so
// production certificate verification can drop in with zero interface changes.

/**
 * Create the STUB_aadhaar_ekyc Detector.
 * @returns {import('../types.js').Detector}
 */
export function createAadhaarEkycStubDetector() {
  return {
    name: 'STUB_aadhaar_ekyc',
    layer: 'document',
    mode: 'live',
    sampleKinds: ['ekyc'],
    version: '1.0.0-STUB',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'ekyc') {
        throw new Error('STUB_aadhaar_ekyc expects an ekyc sample');
      }

      const timestampMs = sample.timestampMs || 0;
      const { xml = '', qrPayload = '' } = sample.data || {};
      const hasXml = typeof xml === 'string' && xml.includes('<OfflinePaperlessKyc') && xml.includes('<Signature');
      const hasQr = typeof qrPayload === 'string' && qrPayload.trim().length >= 16;

      if (!hasXml && !hasQr) {
        return {
          detector: 'STUB_aadhaar_ekyc',
          version: '1.0.0-STUB',
          score: 0.75,
          passed: false,
          severity: 'warning',
          reasonCode: 'STUB_EKYC_MISSING_PAYLOAD',
          message: '[STUB] Missing valid Offline eKYC XML signature or Secure QR payload',
          suggestedAction: 'Request a valid UIDAI Offline eKYC XML or Secure QR code (production requires UIDAI public cert)',
          evidence: {
            stub: true,
            requiresProductionIntegration: 'UIDAI X.509 public key (uidai_auth_sign_prod.cer) / licensed AUA-KUA or DigiLocker',
            hasXml,
            hasQr,
          },
          timestampMs,
        };
      }

      return {
        detector: 'STUB_aadhaar_ekyc',
        version: '1.0.0-STUB',
        score: 0.1,
        passed: true,
        severity: 'info',
        reasonCode: 'STUB_EKYC_STRUCTURE_OK',
        message: '[STUB] Aadhaar eKYC payload shape valid (cryptographic UIDAI signature check is stubbed)',
        suggestedAction: null,
        evidence: {
          stub: true,
          requiresProductionIntegration: 'UIDAI X.509 public key (uidai_auth_sign_prod.cer) / licensed AUA-KUA or DigiLocker',
          mode: hasXml ? 'offline_xml' : 'secure_qr',
        },
        timestampMs,
      };
    },
  };
}
