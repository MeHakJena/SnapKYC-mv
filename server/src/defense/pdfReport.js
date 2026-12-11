// Zero-dependency pure-JS multi-page PDF 1.4 generator for SnapKYC Defense Reports.
// Uses built-in Helvetica / Helvetica-Bold fonts so Render free tier needs zero native/Chrome binaries.

function toAscii(str) {
  return String(str ?? '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapePdfText(str) {
  return toAscii(str).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function wrapLines(text, maxChars = 86) {
  const clean = toAscii(text);
  if (!clean) return [''];
  const words = clean.split(' ');
  const out = [];
  let line = '';
  for (const w of words) {
    if (!line) {
      line = w;
    } else if (line.length + 1 + w.length <= maxChars) {
      line += ` ${w}`;
    } else {
      out.push(line);
      line = w;
    }
  }
  if (line) out.push(line);
  return out;
}

/**
 * Build a multi-page PDF Buffer from a Phase 6 defense report JSON + report SHA-256 hash.
 * @param {object} report
 * @param {string} [sha256Hash]
 * @returns {Buffer}
 */
export function buildDefenseReportPdf(report, sha256Hash = '') {
  const lines = [];
  const push = (text, opts = {}) => lines.push({ text: toAscii(text), ...opts });
  const heading = (title) => {
    lines.push({ spacer: 6 });
    push(title, { bold: true, size: 12 });
  };

  push('SnapKYC V-CIP Fraud-Defense Audit Report', { bold: true, size: 16 });
  push(`Session: ${report.sessionId}  |  Generated: ${report.generatedAt || ''}`, { size: 9 });
  push(`TRUST TIER: ${(report.trustTier || 'web trust tier: no device attestation available').toUpperCase()}`, {
    bold: true,
    size: 9,
  });

  const ex = report.explainability || {};
  heading('1. Decision Support Summary');
  push(
    `Co-pilot Recommendation: ${String(ex.recommendation || 'review').toUpperCase()}   |   Risk Score: ${ex.riskScore ?? 0}/100 (${ex.riskTier || 'low'})`,
    { bold: true, size: 10 }
  );
  push(
    `Events: ${report.summary?.totalEvents ?? 0}   Flagged: ${report.summary?.flaggedEvents ?? 0}   Alerts: ${report.summary?.alertsCount ?? 0}   Max Severity: ${report.summary?.maxSeverity || 'none'}`
  );
  if (ex.hardFails?.length) {
    push(`Hard-Fail Triggers: ${ex.hardFails.map((h) => h.reasonCode).join(', ')}`, { bold: true });
  } else {
    push('Hard-Fail Triggers: None');
  }

  heading('2. Session & Officer Decision');
  const sd = report.sessionDetails || report.sessionInfo || {};
  const od = report.officerDecision || {};
  push(`Customer Name: ${sd.kycName || '-'}   ID Last4: XXXX ${sd.idLast4 || '----'}   Status: ${sd.status || '-'}`);
  push(`Location In India: ${sd.inIndia ? 'Yes' : 'No'}   Place: ${sd.locationPlace || 'Coordinates only'}`);
  push(
    `Agent (${sd.agentId || '-'}): ${od.agentDecision || sd.agentDecision || 'pending'}   |   Reviewer (${sd.reviewerId || '-'}): ${od.reviewerDecision || sd.reviewerDecision || 'pending'}`
  );
  if (od.agreedWithCopilot !== null && od.agreedWithCopilot !== undefined) {
    push(`Agreement with Co-pilot (${od.systemRecommendation}): ${od.agreedWithCopilot ? 'AGREED' : 'OVERRIDDEN'}`);
  }
  if (sd.reviewerReason) {
    for (const w of wrapLines(`Reviewer Reason: ${sd.reviewerReason}`)) push(w);
  }

  heading('3. Explainability (Top Risk Contributors)');
  const factors = ex.topFactors || [];
  if (!factors.length) {
    push('No feature contributions recorded.');
  } else {
    for (const f of factors) {
      const sign = f.shapValue >= 0 ? '+' : '';
      push(`- ${f.feature} (${f.layer}): score=${f.featureValue}, weight=${f.weight}, shap=${sign}${f.shapValue} [${f.reasonCode}]`);
    }
  }

  heading('4. Check-by-Check Detector Table');
  const table = ex.checkTable || report.checkTable || [];
  if (!table.length) {
    push('No detector checks recorded.');
  } else {
    for (const row of table) {
      const statusStr =
        row.status === 'not_evaluated' || row.passed === null
          ? 'NOT EVALUATED'
          : row.passed
          ? 'PASS'
          : 'FAIL';
      push(`- ${row.detector} (${row.layer}/${row.mode}, v${row.version}): ${statusStr} score=${row.score ?? 'n/a'} [${row.reasonCode}]`);
    }
  }

  heading('5. Flag Timeline & Liveness Challenges');
  const flags = report.flagTimeline || report.alerts || [];
  if (!flags.length) {
    push('No persistent flags raised.');
  } else {
    for (const fl of flags.slice(0, 20)) {
      for (const w of wrapLines(`[t=${fl.tOffsetMs ?? 0}ms] ${(fl.severity || 'info').toUpperCase()} ${fl.reasonCode}: ${fl.message}`)) {
        push(w);
      }
    }
  }
  const challenges = report.challenges || [];
  if (challenges.length) {
    for (const ch of challenges) {
      push(`Challenge ${ch.type}: ${ch.result?.passed ? 'PASSED' : 'FAILED'} (${ch.result?.reason || 'pending'}, latency=${ch.latencyMs ?? '-'}ms)`);
    }
  }

  heading('6. Identity & Document Checks');
  const docs = report.documentChecks || [];
  if (!docs.length) {
    push('No ID documents captured during call.');
  } else {
    for (const d of docs) {
      push(`Doc ${d.docType || 'ID'}: ${JSON.stringify(d.checks || {})}`);
    }
  }

  if (report.aiSummary?.text) {
    heading(`7. ${report.aiSummary.label || 'AI-generated summary'}`);
    for (const w of wrapLines(report.aiSummary.text)) push(w);
  }

  heading('Audit Integrity');
  const audit = report.audit || {};
  push(`Recording Key: ${audit.recordingKey || 'none'}`);
  push(`Recording SHA-256: ${audit.recordingSha256 || 'unavailable'}`);
  push(`Report JSON SHA-256: ${sha256Hash || audit.reportSha256 || '-'}`);

  // Paginate lines into PDF page content streams (Letter 612 x 792)
  const pages = [];
  let streamCmds = [];
  let y = 748;

  const flushPage = () => {
    pages.push(`BT\n${streamCmds.join('\n')}\nET`);
    streamCmds = [];
    y = 748;
  };

  for (const item of lines) {
    if (item.spacer) {
      y -= item.spacer;
      continue;
    }
    const fontSize = item.size || 9.5;
    const lineHeight = fontSize + 4;
    if (y - lineHeight < 48) flushPage();
    const fontRef = item.bold ? '/F2' : '/F1';
    streamCmds.push(`${fontRef} ${fontSize} Tf 1 0 0 1 48 ${y} Tm (${escapePdfText(item.text)}) Tj`);
    y -= lineHeight;
  }
  if (streamCmds.length || pages.length === 0) flushPage();

  // Assemble valid PDF 1.4 objects
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };

  const fontRegularId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const fontBoldId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  const pagesId = addObj(''); // placeholder, updated once page IDs exist
  const pageIds = [];

  for (const content of pages) {
    const contentLen = Buffer.byteLength(content, 'utf8');
    const contentId = addObj(`<< /Length ${contentLen} >>\nstream\n${content}\nendstream`);
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`
    );
    pageIds.push(pageId);
  }

  objects[pagesId - 1] = `<< /Type /Pages /Count ${pageIds.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`;
  const catalogId = addObj(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);

  const chunks = ['%PDF-1.4\n'];
  const offsets = [0];
  let bytePos = Buffer.byteLength(chunks[0], 'utf8');

  for (let i = 0; i < objects.length; i++) {
    offsets.push(bytePos);
    const objStr = `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    chunks.push(objStr);
    bytePos += Buffer.byteLength(objStr, 'utf8');
  }

  const xrefPos = bytePos;
  chunks.push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  for (let i = 1; i < offsets.length; i++) {
    chunks.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  chunks.push(`trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);

  return Buffer.from(chunks.join(''), 'utf8');
}
