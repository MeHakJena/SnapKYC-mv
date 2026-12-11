// Join metadata detector: judges raw browser camera labels, webdriver/headless signals,
// and screen vs camera track settings. Browser never scores; server decides everything.
import { defenseConfig } from '../../../config/defense.config.js';

/**
 * Inspect raw client join metadata for virtual cameras, automation, or track anomalies.
 * @returns {import('../types.js').Detector}
 */
export function createClientIntegrityDetector() {
  const cfg = defenseConfig.detectors.clientIntegrity;

  return {
    name: 'client_integrity',
    layer: 'injection',
    mode: 'live',
    sampleKinds: ['metadata'],
    version: '1.0.0',

    async analyze(_ctx, sample) {
      if (!sample || sample.kind !== 'metadata') {
        throw new Error('client_integrity expects a MetadataSample');
      }

      const m = sample.data || {};
      const timestampMs = sample.timestampMs || 0;
      const devices = Array.isArray(m.devices) ? m.devices : [];
      const activeLabel = String(m.activeCameraLabel || m.trackSettings?.label || '');
      const allLabels = [
        activeLabel,
        ...devices.filter((d) => d?.kind === 'videoinput').map((d) => String(d.label || '')),
      ].filter(Boolean);

      // 1. Virtual camera check (highest priority -> critical)
      const matchedVirtual = [];
      for (const label of allLabels) {
        const lower = label.toLowerCase();
        const hit = cfg.virtualCameraKeywords.find((kw) => lower.includes(kw));
        if (hit) matchedVirtual.push({ label, keyword: hit });
      }
      if (matchedVirtual.length > 0) {
        return {
          detector: 'client_integrity',
          version: '1.0.0',
          score: cfg.virtualCameraScore,
          passed: false,
          severity: 'critical',
          reasonCode: 'VIRTUAL_CAMERA_LABEL',
          message: `Virtual camera detected (${matchedVirtual[0].label})`,
          suggestedAction: 'Ask the customer to switch to their physical built-in webcam',
          evidence: { matchedVirtual, allLabels },
          timestampMs,
        };
      }

      // 2. Webdriver / headless browser automation check
      const headless = m.headlessSignals || {};
      const automationFlags = [];
      if (m.webdriver === true) automationFlags.push('navigator.webdriver');
      if (headless.uaHeadless) automationFlags.push('headless_user_agent');
      if (headless.cdcProps) automationFlags.push('chromedriver_cdc');
      if (headless.pluginsLength === 0 && headless.languagesEmpty) {
        automationFlags.push('empty_plugins_and_languages');
      }

      if (automationFlags.length > 0) {
        return {
          detector: 'client_integrity',
          version: '1.0.0',
          score: cfg.webdriverScore,
          passed: false,
          severity: 'critical',
          reasonCode: 'AUTOMATION_DETECTED',
          message: `Automated/headless browser signals detected (${automationFlags.join(', ')})`,
          suggestedAction: 'Require the customer to rejoin from a standard mobile or desktop browser',
          evidence: { automationFlags, userAgent: m.userAgent || null },
          timestampMs,
        };
      }

      // 3. Screen vs track settings anomaly
      const track = m.trackSettings || {};
      const screen = m.screen || {};
      const anomalies = [];
      if (typeof track.frameRate === 'number' && track.frameRate > 0 && track.frameRate < cfg.minFpsThreshold) {
        anomalies.push(`low_track_fps:${track.frameRate}`);
      }
      if (
        track.width &&
        track.height &&
        screen.width &&
        screen.height &&
        track.width === screen.width &&
        track.height === screen.height &&
        screen.width >= 1600
      ) {
        anomalies.push(`track_matches_screen:${track.width}x${track.height}`);
      }

      if (anomalies.length > 0) {
        return {
          detector: 'client_integrity',
          version: '1.0.0',
          score: cfg.trackAnomalyScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'TRACK_SETTINGS_ANOMALY',
          message: `Suspicious video track settings (${anomalies.join(', ')})`,
          suggestedAction: 'Ask the customer to confirm camera source and inspect video smoothness',
          evidence: { anomalies, track, screen },
          timestampMs,
        };
      }

      return {
        detector: 'client_integrity',
        version: '1.0.0',
        score: 0.05,
        passed: true,
        severity: null,
        reasonCode: 'CLIENT_INTEGRITY_OK',
        message: 'Camera device and browser environment look normal',
        suggestedAction: null,
        evidence: { activeLabel, deviceCount: devices.length, track },
        timestampMs,
      };
    },
  };
}
