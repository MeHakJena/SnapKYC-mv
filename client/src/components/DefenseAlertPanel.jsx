import { useState } from 'react';
import { api, API_BASE } from '../lib/api.js';

const SEVERITY_RANK = { none: 0, info: 1, warning: 2, critical: 3 };
const RISK_LABEL = {
  none: 'Clear (no alerts)',
  info: 'Low risk (info)',
  warning: 'Medium risk (warning)',
  critical: 'High risk (critical)',
};

function formatOffset(ms) {
  const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function DefenseAlertPanel({
  sessionId,
  staffToken,
  alerts,
  onAlertsChange,
  report,
  canTriggerChallenge = false,
  challengeStatus = null,
  onChallengeIssued,
  onCaptureId = null,
  captureDisabled = false,
  idCaptureResult = null,
}) {
  const [dismissingId, setDismissingId] = useState(null);
  const [reason, setReason] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [busyChallenge, setBusyChallenge] = useState(false);
  const [busyIdRequest, setBusyIdRequest] = useState(false);
  const [challengeType, setChallengeType] = useState('head_pose');
  const [idAttempt, setIdAttempt] = useState(1);
  const [busyCapture, setBusyCapture] = useState(false);
  const [busyPdf, setBusyPdf] = useState(false);
  const [error, setError] = useState('');
  const [showJson, setShowJson] = useState(false);
  const [showCheckTable, setShowCheckTable] = useState(false);

  const maxIdAttempts = 3;
  const idChallengeActive = challengeStatus?.type === 'id_capture' && challengeStatus?.passed == null;
  const idNeedsRetake = challengeStatus?.type === 'id_capture' && challengeStatus?.passed === false;

  async function requestGuidedId(nextAttempt) {
    setBusyIdRequest(true);
    setError('');
    try {
      const ch = await api(`/api/defense/sessions/${sessionId}/challenges`, {
        method: 'POST',
        token: staffToken,
        body: { type: 'id_capture', attempt: nextAttempt },
      });
      setIdAttempt(nextAttempt);
      onChallengeIssued?.(ch);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyIdRequest(false);
    }
  }

  let maxSeverity = 'none';
  for (const a of alerts) {
    if (a.status === 'dismissed') continue;
    if ((SEVERITY_RANK[a.severity] || 0) > SEVERITY_RANK[maxSeverity]) {
      maxSeverity = a.severity;
    }
  }

  async function triggerChallenge() {
    setBusyChallenge(true);
    setError('');
    try {
      const ch = await api(`/api/defense/sessions/${sessionId}/challenges`, {
        method: 'POST',
        token: staffToken,
        body: { type: challengeType },
      });
      onChallengeIssued?.(ch);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyChallenge(false);
    }
  }

  async function handleCaptureIdClick() {
    if (!onCaptureId) return;
    setBusyCapture(true);
    setError('');
    try {
      await onCaptureId();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyCapture(false);
    }
  }

  async function downloadPdf() {
    setBusyPdf(true);
    setError('');
    try {
      const res = await fetch(`${API_BASE}/api/defense/sessions/${sessionId}/report.pdf?download=1`, {
        headers: { Authorization: `Bearer ${staffToken}` },
      });
      if (!res.ok) throw new Error(`PDF download failed (${res.status})`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `snapkyc-defense-${sessionId.slice(0, 8)}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyPdf(false);
    }
  }

  async function handleAction(alertId, action, dismissReason = '') {
    setBusyId(alertId);
    setError('');
    try {
      const res = await api(`/api/defense/alerts/${alertId}/action`, {
        method: 'POST',
        token: staffToken,
        body: { sessionId, action, reason: dismissReason },
      });
      onAlertsChange((prev) =>
        prev.map((a) => (a.alertId === alertId ? { ...a, status: res.status } : a))
      );
      setDismissingId(null);
      setReason('');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="card defense-panel">
      <div className="row between">
        <h3>Fraud-Defense Co-pilot</h3>
        <span className={`risk-meter risk-${maxSeverity}`}>{RISK_LABEL[maxSeverity]}</span>
      </div>

      {(canTriggerChallenge || onCaptureId) && (
        <div className="defense-challenge-bar">
          <div className="defense-challenge-actions">
            {canTriggerChallenge && (
              <div className="defense-challenge-picker">
                <select
                  aria-label="Liveness challenge type"
                  className="defense-challenge-select"
                  value={challengeType}
                  disabled={busyChallenge}
                  onChange={(e) => setChallengeType(e.target.value)}
                >
                  <option value="head_pose">Head-Pose Turn</option>
                  <option value="closer_farther">Move Closer / Farther</option>
                  <option value="screen_flash">Screen-Flash Sync</option>
                  <option value="hand_occlusion">Hand Occlusion</option>
                  <option value="read_digits">Read Random Digits (Vosk ASR)</option>
                </select>
                <button
                  type="button"
                  className="btn small primary"
                  disabled={busyChallenge}
                  onClick={triggerChallenge}
                >
                  {busyChallenge ? 'Sending…' : 'Send Challenge'}
                </button>
              </div>
            )}
            {canTriggerChallenge && (
              <button
                type="button"
                className="btn small primary"
                disabled={busyIdRequest || idChallengeActive || (idNeedsRetake && idAttempt >= maxIdAttempts)}
                onClick={() => requestGuidedId(idNeedsRetake ? Math.min(maxIdAttempts, idAttempt + 1) : 1)}
              >
                {busyIdRequest
                  ? 'Requesting ID…'
                  : idChallengeActive
                  ? `Waiting for ID (${idAttempt}/${maxIdAttempts})…`
                  : idNeedsRetake
                  ? idAttempt >= maxIdAttempts
                    ? `Max retakes (${maxIdAttempts}) used`
                    : `Request Retake (${idAttempt + 1}/${maxIdAttempts})`
                  : 'Request ID'}
              </button>
            )}
            {onCaptureId && (
              <button
                type="button"
                className="btn small"
                disabled={captureDisabled || busyCapture}
                title={captureDisabled ? 'Wait for customer video to appear' : 'Fallback manual ID snapshot from officer view'}
                onClick={handleCaptureIdClick}
              >
                {busyCapture ? 'Capturing ID…' : 'Capture ID'}
              </button>
            )}
          </div>
          {challengeStatus && (
            <div className="muted small" style={{ marginTop: 6 }}>
              {challengeStatus.passed === true && (
                <span className="badge badge-approved">
                  {challengeStatus.type || 'Challenge'} passed
                  {challengeStatus.reasonCode ? ` · ${challengeStatus.reasonCode}` : ''}
                  {typeof challengeStatus.latencyMs === 'number'
                    ? ` (${(challengeStatus.latencyMs / 1000).toFixed(1)}s)`
                    : ''}
                  {typeof challengeStatus.correlation === 'number'
                    ? ` · corr ${challengeStatus.correlation} · lag ${challengeStatus.lagMs ?? 0}ms`
                    : ''}
                </span>
              )}
              {challengeStatus.passed === false && (
                <span className="badge badge-rejected">
                  {challengeStatus.type || 'Challenge'} failed ({challengeStatus.reasonCode || challengeStatus.reason})
                  {typeof challengeStatus.correlation === 'number'
                    ? ` · corr ${challengeStatus.correlation}`
                    : ''}
                </span>
              )}
              {challengeStatus.passed == null && (
                <span>
                  Prompt sent:{' '}
                  <strong>
                    {challengeStatus.payload?.directions?.join(' → ') ||
                      challengeStatus.payload?.sequence?.join(' → ') ||
                      challengeStatus.payload?.colors?.join(' → ') ||
                      challengeStatus.payload?.digits ||
                      challengeStatus.payload?.prompt ||
                      challengeStatus.type}
                  </strong>
                </span>
              )}
            </div>
          )}
        </div>
      )}

      {idCaptureResult && (
        <div className="defense-id-capture">
          <div className="row between">
            <strong>Captured ID Check</strong>
            {idCaptureResult.idDocumentUrl && (
              <a href={idCaptureResult.idDocumentUrl} target="_blank" rel="noreferrer" className="btn link small">
                View ID
              </a>
            )}
          </div>
          {idCaptureResult.idDocumentUrl && (
            <img src={idCaptureResult.idDocumentUrl} alt="Captured ID document" className="defense-id-preview" />
          )}
          <ul className="defense-check-list">
            {(idCaptureResult.results || []).map((r, idx) => (
              <li key={`${r.detector}-${idx}`} className="small">
                <span className={`badge ${r.passed ? 'badge-approved' : 'badge-rejected'}`}>
                  {r.passed ? 'PASS' : (r.severity || 'FAIL').toUpperCase()}
                </span>{' '}
                <code>{r.detector}</code>: {r.message}
              </li>
            ))}
          </ul>
        </div>
      )}

      {error && <div className="alert alert-error">{error}</div>}

      {alerts.length === 0 ? (
        <p className="muted small">
          Live video analysis active. Persistent anomalies (3 of 5 sampled frames) appear here.
        </p>
      ) : (
        <ul className="defense-alert-list">
          {alerts.map((a) => (
            <li key={a.alertId} className={`defense-alert defense-${a.severity} status-${a.status}`}>
              <div className="row between">
                <span className="defense-alert-head">
                  <strong className={`sev-pill sev-${a.severity}`}>{a.severity.toUpperCase()}</strong>{' '}
                  <code>{a.reasonCode}</code>
                  {a.occurrenceCount > 1 && <span className="muted small"> · x{a.occurrenceCount}</span>}
                </span>
                <span className="muted small mono">{formatOffset(a.tOffsetMs)}</span>
              </div>

              <p className="defense-alert-msg">{a.message}</p>
              {a.suggestedAction && (
                <p className="muted small">Suggested: {a.suggestedAction}</p>
              )}

              {a.evidenceThumbnailUrl && (
                <img
                  src={a.evidenceThumbnailUrl}
                  alt={`Evidence for ${a.reasonCode}`}
                  className="defense-thumb"
                />
              )}

              <div className="defense-alert-actions">
                {a.status === 'open' ? (
                  <>
                    <button
                      type="button"
                      className="btn small"
                      disabled={busyId === a.alertId}
                      onClick={() => handleAction(a.alertId, 'acknowledge')}
                    >
                      Acknowledge
                    </button>
                    <button
                      type="button"
                      className="btn small"
                      disabled={busyId === a.alertId}
                      onClick={() => setDismissingId(dismissingId === a.alertId ? null : a.alertId)}
                    >
                      Dismiss
                    </button>
                  </>
                ) : (
                  <span className="muted small">Status: <strong>{a.status}</strong></span>
                )}
              </div>

              {dismissingId === a.alertId && (
                <div className="defense-dismiss-box">
                  <input
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    placeholder="Reason for dismissing (required)"
                  />
                  <button
                    type="button"
                    className="btn small primary"
                    disabled={!reason.trim() || busyId === a.alertId}
                    onClick={() => handleAction(a.alertId, 'dismiss', reason)}
                  >
                    Confirm dismiss
                  </button>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {report?.report && (
        <div className="defense-report-box">
          <div className="row between">
            <strong>Post-call Defense Report</strong>
            <div className="row" style={{ gap: 6 }}>
              <button type="button" className="btn small" disabled={busyPdf} onClick={downloadPdf}>
                {busyPdf ? 'Preparing PDF…' : 'Download PDF'}
              </button>
              <button type="button" className="btn link small" onClick={() => setShowCheckTable(!showCheckTable)}>
                {showCheckTable ? 'Hide Checks' : 'Checks Table'}
              </button>
              <button type="button" className="btn link small" onClick={() => setShowJson(!showJson)}>
                {showJson ? 'Hide JSON' : 'Show JSON'}
              </button>
            </div>
          </div>

          {report.report.explainability && (
            <div className={`defense-rec-banner rec-${report.report.explainability.recommendation}`}>
              <div className="row between">
                <span>
                  Co-pilot suggests:{' '}
                  <strong>{String(report.report.explainability.recommendation || 'review').toUpperCase()}</strong>
                </span>
                <strong>
                  Risk: {report.report.explainability.riskScore ?? 0}/100 ({report.report.explainability.riskTier})
                </strong>
              </div>
              <div className="muted small" style={{ marginTop: 4 }}>
                {report.report.trustTier || 'web trust tier: no device attestation available'} · Officer makes final call
              </div>
              {report.report.explainability.hardFails?.length > 0 && (
                <div className="small" style={{ marginTop: 4, color: '#b42318' }}>
                  <strong>Hard-fail triggers:</strong>{' '}
                  {report.report.explainability.hardFails.map((h) => h.reasonCode).join(', ')}
                </div>
              )}
              {report.report.officerDecision?.agreedWithCopilot !== null &&
                report.report.officerDecision?.agreedWithCopilot !== undefined && (
                  <div className="small" style={{ marginTop: 4 }}>
                    Officer status:{' '}
                    <strong>
                      {report.report.officerDecision.agreedWithCopilot ? 'Agreed with co-pilot' : 'Overrode co-pilot'}
                    </strong>
                  </div>
                )}
            </div>
          )}

          <p className="muted small">
            Events: {report.report.summary?.totalEvents ?? 0} · Flagged:{' '}
            {report.report.summary?.flaggedEvents ?? 0} · Alerts:{' '}
            {report.report.summary?.alertsCount ?? 0} · Max severity:{' '}
            <code>{report.report.summary?.maxSeverity || 'none'}</code>
          </p>

          {report.report.explainability?.topFactors?.length > 0 && (
            <div className="defense-doc-summary small">
              <strong>Top Risk Factors (SHAP):</strong>
              <ul className="defense-check-list">
                {report.report.explainability.topFactors.map((f, i) => (
                  <li key={`${f.feature}-${i}`}>
                    <code>{f.feature}</code> ({f.layer}): {f.shapValue >= 0 ? '+' : ''}
                    {f.shapValue} · score={f.featureValue} [<code>{f.reasonCode}</code>]
                  </li>
                ))}
              </ul>
            </div>
          )}

          {report.report.aiSummary?.text && (
            <div className="defense-doc-summary small">
              <strong>{report.report.aiSummary.label || 'AI-generated summary'}:</strong>
              <p style={{ margin: '4px 0 0' }}>{report.report.aiSummary.text}</p>
            </div>
          )}

          {showCheckTable && Array.isArray(report.report.checkTable) && (
            <div className="defense-doc-summary small">
              <strong>Check-by-Check Table:</strong>
              <ul className="defense-check-list">
                {report.report.checkTable.map((row, idx) => (
                  <li key={`${row.detector}-${idx}`}>
                    <span
                      className={`badge ${
                        row.status === 'not_evaluated' || row.passed === null
                          ? 'badge-consented'
                          : row.passed
                          ? 'badge-approved'
                          : 'badge-rejected'
                      }`}
                    >
                      {row.status === 'not_evaluated' || row.passed === null
                        ? 'NOT EVALUATED'
                        : row.passed
                        ? 'PASS'
                        : 'FAIL'}
                    </span>{' '}
                    <code>{row.detector}</code> ({row.layer}, v{row.version}):{' '}
                    {row.score !== null && row.score !== undefined ? `score=${row.score}` : 'not evaluated'} [<code>{row.reasonCode}</code>]
                  </li>
                ))}
              </ul>
            </div>
          )}

          {Array.isArray(report.report.postCallAnalysis) && report.report.postCallAnalysis.length > 0 && (
            <div className="defense-doc-summary small">
              <strong>Post-call Deepfake Analysis:</strong>
              <ul className="defense-check-list">
                {report.report.postCallAnalysis.map((pc, i) => (
                  <li key={`${pc.detector}-${i}`}>
                    <span className={`badge ${pc.passed ? 'badge-approved' : 'badge-rejected'}`}>
                      {pc.passed ? 'CLEAR' : (pc.severity || 'FLAG').toUpperCase()}
                    </span>{' '}
                    <code>{pc.detector}</code> ({pc.score}) — {pc.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {Array.isArray(report.report.documentChecks) && report.report.documentChecks.length > 0 && (
            <div className="defense-doc-summary small">
              <strong>Identity &amp; Document Checks:</strong>{' '}
              {report.report.documentChecks.map((dc, i) => (
                <span key={dc.id || i} className="muted">
                  {dc.doc_type || dc.docType || 'ID'} ({dc.passed ? 'verified' : 'flagged'}
                  {typeof dc.retakeCount === 'number' ? `, retakes=${dc.retakeCount}` : ''}
                  {Array.isArray(dc.reasonCodes) && dc.reasonCodes.length > 0
                    ? `, codes=[${dc.reasonCodes.join(', ')}]`
                    : ''}
                  )
                  {i < report.report.documentChecks.length - 1 ? ', ' : ''}
                </span>
              ))}
            </div>
          )}
          {showJson && (
            <pre className="defense-json">{JSON.stringify(report.report, null, 2)}</pre>
          )}
        </div>
      )}
    </div>
  );
}
