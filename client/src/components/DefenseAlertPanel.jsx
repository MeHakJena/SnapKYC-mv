import { useState } from 'react';
import { api } from '../lib/api.js';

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

export function DefenseAlertPanel({ sessionId, staffToken, alerts, onAlertsChange, report }) {
  const [dismissingId, setDismissingId] = useState(null);
  const [reason, setReason] = useState('');
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState('');
  const [showJson, setShowJson] = useState(false);

  let maxSeverity = 'none';
  for (const a of alerts) {
    if (a.status === 'dismissed') continue;
    if ((SEVERITY_RANK[a.severity] || 0) > SEVERITY_RANK[maxSeverity]) {
      maxSeverity = a.severity;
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
            <button type="button" className="btn link small" onClick={() => setShowJson(!showJson)}>
              {showJson ? 'Hide JSON' : 'Show JSON'}
            </button>
          </div>
          <p className="muted small">
            Events: {report.report.summary?.totalEvents ?? 0} · Flagged:{' '}
            {report.report.summary?.flaggedEvents ?? 0} · Alerts:{' '}
            {report.report.summary?.alertsCount ?? 0} · Max severity:{' '}
            <code>{report.report.summary?.maxSeverity || 'none'}</code>
          </p>
          {showJson && (
            <pre className="defense-json">{JSON.stringify(report.report, null, 2)}</pre>
          )}
        </div>
      )}
    </div>
  );
}
