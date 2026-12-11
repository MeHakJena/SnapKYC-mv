// Indian ID validation helpers:
// - Aadhaar 12-digit Verhoeff checksum
// - Masked Aadhaar extraction (XXXX XXXX 1234 / **** **** 1234)
// - PAN card format regex (^[A-Z]{5}[0-9]{4}[A-Z]$)
// - Basic OCR field extraction for name, DOB, PAN, Aadhaar

const D_TABLE = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

const P_TABLE = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

const INV_TABLE = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9];

/**
 * Verify a 12-digit Aadhaar number using the official Verhoeff checksum.
 * @param {string} raw
 * @returns {boolean}
 */
export function verifyVerhoeff(raw) {
  const digits = String(raw || '').replace(/[\s-]/g, '');
  if (!/^\d{12}$/.test(digits)) return false;
  let c = 0;
  const rev = digits.split('').reverse().map(Number);
  for (let i = 0; i < rev.length; i++) {
    c = D_TABLE[c][P_TABLE[i % 8][rev[i]]];
  }
  return c === 0;
}

/**
 * Compute Verhoeff check digit for an 11-digit prefix (helpful for test fixtures).
 * @param {string} prefix11
 * @returns {string}
 */
export function appendVerhoeffDigit(prefix11) {
  const digits = String(prefix11 || '').replace(/[\s-]/g, '');
  if (!/^\d{11}$/.test(digits)) throw new Error('Expected 11 digits');
  let c = 0;
  const rev = digits.split('').reverse().map(Number);
  for (let i = 0; i < rev.length; i++) {
    c = D_TABLE[c][P_TABLE[(i + 1) % 8][rev[i]]];
  }
  return `${digits}${INV_TABLE[c]}`;
}

export function isValidPan(raw) {
  return /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(String(raw || '').trim().toUpperCase());
}

export function parseMaskedAadhaar(text) {
  const m = String(text || '').match(/\b([Xx*]{4}[ \t-]?[Xx*]{4}[ \t-]?(\d{4}))\b/);
  if (!m) return null;
  return { masked: true, display: m[1], last4: m[2] };
}

/**
 * Extract structured Aadhaar / PAN fields from OCR text.
 */
export function extractIdFieldsFromText(rawText) {
  const text = String(rawText || '');
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const panMatch = text.toUpperCase().match(/\b([A-Z]{5}[0-9]{4}[A-Z])\b/);
  const fullAadhaarMatch = text.match(/\b(\d{4}[ \t-]?\d{4}[ \t-]?\d{4})\b/);
  const maskedAadhaar = parseMaskedAadhaar(text);
  const dobMatch = text.match(/(?:DOB|Date of Birth|Year of Birth|YOB)?\s*[:\-]?\s*(\d{2}[\/\-]\d{2}[\/\-]\d{4}|\d{4}[\/\-]\d{2}[\/\-]\d{2})/i);

  let name = null;
  const explicitName = text.match(/(?:Name|To)\s*[:\-]\s*([A-Za-z][A-Za-z .]{2,60})/i);
  if (explicitName) {
    name = explicitName[1].trim();
  } else {
    const candidate = lines.find(
      (l) =>
        /^[A-Za-z][A-Za-z .]{3,50}$/.test(l) &&
        !/government|india|income|tax|aadhaar|unique|authority|male|female|dob|birth|permanent|account/i.test(l)
    );
    if (candidate) name = candidate;
  }

  const aadhaarDigits = fullAadhaarMatch ? fullAadhaarMatch[1].replace(/[\s-]/g, '') : null;
  const idLast4 = aadhaarDigits ? aadhaarDigits.slice(-4) : maskedAadhaar ? maskedAadhaar.last4 : null;

  return {
    docType: panMatch ? 'pan' : aadhaarDigits || maskedAadhaar ? 'aadhaar' : 'unknown',
    pan: panMatch ? panMatch[1] : null,
    aadhaar: aadhaarDigits,
    maskedAadhaar,
    idLast4,
    dob: dobMatch ? dobMatch[1] : null,
    name,
    rawText: text.slice(0, 2000),
  };
}
