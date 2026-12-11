// Context detector: IP geolocation, VPN/proxy/datacenter IP check, GPS-vs-IP distance,
// and outside-India IP check. Pluggable provider with deterministic STUB fallback when no API key is set.
import { config } from '../../config.js';
import { defenseConfig } from '../../../config/defense.config.js';

export function haversineKm(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function isPrivateIp(ip) {
  if (!ip) return true;
  const clean = ip.replace(/^::ffff:/, '');
  return (
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean.startsWith('10.') ||
    clean.startsWith('192.168.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(clean)
  );
}

/**
 * STUB IP intelligence provider (clearly labelled). Returns deterministic results when
 * no third-party IP_INTEL_API_KEY is configured.
 */
export async function stubIpLookup(ip, gpsLat = null, gpsLng = null) {
  const clean = String(ip || '').replace(/^::ffff:/, '');
  if (isPrivateIp(clean)) {
    return {
      provider: 'STUB_ip_context',
      stub: true,
      ip: clean || '127.0.0.1',
      countryCode: 'IN',
      city: 'Localhost',
      lat: gpsLat ?? 28.47,
      lng: gpsLng ?? 77.33,
      isVpn: false,
      isProxy: false,
      isDatacenter: false,
    };
  }
  return {
    provider: 'STUB_ip_context',
    stub: true,
    ip: clean,
    countryCode: 'IN',
    city: 'Stub City',
    lat: gpsLat ?? 28.47,
    lng: gpsLng ?? 77.33,
    isVpn: false,
    isProxy: false,
    isDatacenter: false,
  };
}

/**
 * Query real ipapi.co / ipinfo.io if configured; otherwise fall back to STUB.
 */
export async function defaultLookupIp(ip, gpsLat, gpsLng) {
  const provider = config.ipIntel?.provider || 'stub';
  const apiKey = config.ipIntel?.apiKey || '';
  const clean = String(ip || '').replace(/^::ffff:/, '');

  if (provider === 'stub' || !apiKey || isPrivateIp(clean)) {
    return stubIpLookup(clean, gpsLat, gpsLng);
  }

  const timeout = AbortSignal.timeout(defenseConfig.detectors.ipContext.providerTimeoutMs);
  if (provider === 'ipinfo') {
    const res = await fetch(`https://ipinfo.io/${encodeURIComponent(clean)}/json?token=${encodeURIComponent(apiKey)}`, {
      signal: timeout,
    });
    if (!res.ok) throw new Error(`ipinfo HTTP ${res.status}`);
    const d = await res.json();
    const [lat, lng] = String(d.loc || '').split(',').map(Number);
    return {
      provider: 'ipinfo',
      stub: false,
      ip: clean,
      countryCode: d.country || null,
      city: d.city || null,
      lat: Number.isFinite(lat) ? lat : null,
      lng: Number.isFinite(lng) ? lng : null,
      isVpn: Boolean(d.privacy?.vpn),
      isProxy: Boolean(d.privacy?.proxy || d.privacy?.tor),
      isDatacenter: Boolean(d.privacy?.hosting),
    };
  }

  // Default external HTTP provider: ipapi.co
  const res = await fetch(`https://ipapi.co/${encodeURIComponent(clean)}/json/?key=${encodeURIComponent(apiKey)}`, {
    signal: timeout,
  });
  if (!res.ok) throw new Error(`ipapi HTTP ${res.status}`);
  const d = await res.json();
  return {
    provider: 'ipapi',
    stub: false,
    ip: clean,
    countryCode: d.country_code || null,
    city: d.city || null,
    lat: Number.isFinite(Number(d.latitude)) ? Number(d.latitude) : null,
    lng: Number.isFinite(Number(d.longitude)) ? Number(d.longitude) : null,
    isVpn: Boolean(d.security?.vpn),
    isProxy: Boolean(d.security?.proxy),
    isDatacenter: Boolean(d.security?.hosting),
  };
}

/**
 * Create the ip_context Detector.
 */
export function createIpContextDetector({ lookupIp = defaultLookupIp } = {}) {
  const cfg = defenseConfig.detectors.ipContext;

  return {
    name: 'ip_context',
    layer: 'context',
    mode: 'live',
    sampleKinds: ['context'],
    version: '1.0.0',

    async analyze(ctx, sample) {
      if (!sample || sample.kind !== 'context') {
        throw new Error('ip_context expects a context sample');
      }

      const ip = sample.data?.ip || '';
      const gpsLat = ctx.session?.lat != null ? Number(ctx.session.lat) : sample.data?.lat ?? null;
      const gpsLng = ctx.session?.lng != null ? Number(ctx.session.lng) : sample.data?.lng ?? null;
      const timestampMs = sample.timestampMs || 0;

      let intel;
      try {
        intel = await lookupIp(ip, gpsLat, gpsLng);
      } catch (err) {
        console.warn('[defense:ip_context] lookup failed, using STUB:', err.message);
        intel = await stubIpLookup(ip, gpsLat, gpsLng);
      }

      const distanceKm =
        gpsLat != null && gpsLng != null && intel.lat != null && intel.lng != null
          ? Number(haversineKm(gpsLat, gpsLng, intel.lat, intel.lng).toFixed(1))
          : null;

      const evidence = {
        provider: intel.provider,
        stub: Boolean(intel.stub),
        ip: intel.ip,
        ipCountry: intel.countryCode,
        ipCity: intel.city,
        isVpn: intel.isVpn,
        isProxy: intel.isProxy,
        isDatacenter: intel.isDatacenter,
        gpsLat,
        gpsLng,
        ipLat: intel.lat,
        ipLng: intel.lng,
        gpsIpDistanceKm: distanceKm,
      };

      if (intel.isVpn || intel.isProxy || intel.isDatacenter) {
        return {
          detector: 'ip_context',
          version: '1.0.0',
          score: cfg.vpnScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'VPN_OR_PROXY_IP',
          message: `VPN, proxy, or datacenter IP detected (${intel.city || 'unknown location'})`,
          suggestedAction: 'Ask the customer to disconnect VPN/proxy and use standard mobile data or home Wi-Fi',
          evidence,
          timestampMs,
        };
      }

      if (intel.countryCode && intel.countryCode !== 'IN') {
        return {
          detector: 'ip_context',
          version: '1.0.0',
          score: cfg.outsideIndiaIpScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'OUTSIDE_INDIA_IP',
          message: `IP geolocation resolves outside India (${intel.countryCode})`,
          suggestedAction: 'Verify customer physical presence in India against GPS and surroundings',
          evidence,
          timestampMs,
        };
      }

      if (distanceKm !== null && distanceKm >= cfg.gpsIpDistanceCriticalKm) {
        return {
          detector: 'ip_context',
          version: '1.0.0',
          score: cfg.gpsIpCriticalScore,
          passed: false,
          severity: 'critical',
          reasonCode: 'GPS_IP_MISMATCH',
          message: `Large distance between GPS and IP location (${distanceKm} km)`,
          suggestedAction: 'Check for GPS spoofing or remote proxy routing',
          evidence,
          timestampMs,
        };
      }

      if (distanceKm !== null && distanceKm >= cfg.gpsIpDistanceWarnKm) {
        return {
          detector: 'ip_context',
          version: '1.0.0',
          score: cfg.gpsIpWarnScore,
          passed: false,
          severity: 'warning',
          reasonCode: 'GPS_IP_MISMATCH',
          message: `GPS location differs from IP city by ${distanceKm} km`,
          suggestedAction: 'Ask customer to confirm their current city',
          evidence,
          timestampMs,
        };
      }

      return {
        detector: 'ip_context',
        version: '1.0.0',
        score: 0.05,
        passed: true,
        severity: null,
        reasonCode: 'IP_CONTEXT_OK',
        message: intel.stub ? 'IP context check passed (STUB provider)' : 'IP context matches India GPS',
        suggestedAction: null,
        evidence,
        timestampMs,
      };
    },
  };
}
