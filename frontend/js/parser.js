/**
 * Ganga Medical Centre & Hospitals — Printed Discharge Summary (Page 1) Parser
 *
 * Tuned for real phone-camera OCR (including plastic file-sleeve artifacts on
 * the left margin and two-column header layouts).
 *
 * Extracts ONLY:
 *  - Patient ID (permanent unique matching key; NEVER uses IP Number)
 *  - Patient Name
 *  - Diagnosis (block between "Diagnosis" and "Procedure")
 *  - Procedure (block between "Procedure" and "History And Presenting Complaints")
 *  - Admitted On / Discharged On date (YYYY-MM-DD)
 *
 * Explicitly STOPS before "History And Presenting Complaints" and never saves
 * History, Guardian, Address, Phone, Pin Code, MLC, Ward/Room, or IP Number.
 */

export function stripHonorific(name) {
  return String(name || '')
    .replace(/^(mr\.?|me\.?|mf\.?|mrs\.?|ms\.?|miss|master|baby|dr\.?)\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function cleanSingleLine(text) {
  return String(text || '')
    .replace(/[|©®™•‘’“”]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[:;=\->"'`~_.\s]+|[:;=\->"'`~_\s]+$/g, '')
    .trim();
}

/**
 * Cleans multi-line OCR blocks by stripping common left-margin plastic-sleeve
 * artifacts (e.g. "i ", "| ", "a ", "LS, ") and fixing common OCR splits.
 */
function cleanBlockLines(block) {
  return String(block || '')
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*[|©®™•"'`~_\\/\-]+\s*/g, '')
        .replace(/^\s*(?:[a-z]|[A-Z]{1,2},)\s+(?=[0-9A-Z])/g, '')
        .replace(/\b[5$s]\/p\b/gi, 'S/P')
        .replace(/\bTYP[!|1lI]?\s*E\b/gi, 'TYPE')
        .trim()
    )
    .filter((line) => line.length > 1)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Converts a verbose discharge summary diagnosis into a short album-friendly
 * diagnosis (e.g. "Type IIIb Open Both Bone Leg Fracture" or "Type IIIb Open Tibia").
 * The full diagnosis is still preserved separately in the Google Sheet log.
 */
export function shortenDiagnosisForAlbum(fullDiagnosis) {
  let s = cleanSingleLine(fullDiagnosis);
  if (!s) return '';

  // Strip common hospital boilerplate prefixes
  s = s.replace(
    /^(?:\d+\s*(?:day|days|week|weeks|wk|wks|month|months|mo|mos|year|years|yr|yrs)\s+old\s+)?(?:(?:follow[\s-]*up|known|post[\s-]*op(?:erative)?|referred|alleged|old|new)\s+)*(?:case\s+of|h\/o|history\s+of)\s+/i,
    ''
  );

  // Drop secondary procedure/status clauses after S/P, WITH, FOR, SECONDARY TO, etc.
  s = s.split(/\b(?:s\/p|status\s+post|secondary\s+to|for\s+which)\b/i)[0];
  s = s.split(/[.;]\s+/)[0];
  s = cleanSingleLine(s);

  // Normalize Gustilo-Anderson open fracture grades (Type 3B -> Type IIIb, etc.)
  s = s
    .replace(/\bopen\s+type\s*3\s*([abc])\b/gi, (_, sub) => `Type III${sub.toLowerCase()} Open`)
    .replace(/\btype\s*3\s*([abc])\b/gi, (_, sub) => `Type III${sub.toLowerCase()}`)
    .replace(/\bopen\s+type\s*iii\s*([abc])\b/gi, (_, sub) => `Type III${sub.toLowerCase()} Open`)
    .replace(/\btype\s*iii\s*([abc])\b/gi, (_, sub) => `Type III${sub.toLowerCase()}`)
    .replace(/\bopen\s+type\s*2\b/gi, 'Type II Open')
    .replace(/\btype\s*2\b/gi, 'Type II')
    .replace(/\bopen\s+type\s*1\b/gi, 'Type I Open')
    .replace(/\btype\s*1\b/gi, 'Type I');

  // Tidy ALL-CAPS text into readable Title Case while preserving orthopedic acronyms
  const keepUpper = new Set([
    'II', 'III', 'IV', 'ORIF', 'CRIF', 'IMN', 'PTB', 'ACL', 'PCL', 'MCL', 'LCL',
    'THR', 'TKR', 'DHS', 'PFN', 'PFNA', 'LCP', 'DCP', 'B/L', 'R', 'L',
  ]);
  const words = s.split(/\s+/).map((w) => {
    if (/^Type$/i.test(w)) return 'Type';
    if (/^III[abc]$/i.test(w)) return 'III' + w.slice(3).toLowerCase();
    if (keepUpper.has(w.toUpperCase())) return w.toUpperCase();
    if (w === w.toUpperCase() && w.length > 1) {
      return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
    }
    return w;
  });
  s = words.join(' ');

  // Keep concise (~48 chars max at a word boundary)
  if (s.length > 48) {
    s = s.slice(0, 48).replace(/\s+\S*$/, '').trim();
  }
  return s;
}

/**
 * Converts DD/MM/YYYY or DD.MM.YYYY date strings into YYYY-MM-DD.
 */
export function parseHospitalDate(raw) {
  if (!raw) return '';
  const match = String(raw).match(/(\d{1,2})[./-](\d{1,2})[./-](\d{4})/);
  if (!match) return '';
  const day = match[1].padStart(2, '0');
  const month = match[2].padStart(2, '0');
  const year = match[3];
  return `${year}-${month}-${day}`;
}

export function parseDischargeSummaryText(rawText, barcodePatientId = '') {
  const fullText = String(rawText || '').replace(/\r/g, '');

  // Truncate immediately at "History And Presenting Complaints" (tolerating clipped "Hi")
  const historyStopMatch = fullText.search(
    /(?:hi)?story\s+and\s+presenting\s+complaints|presenting\s+complaints/i
  );
  const text = historyStopMatch >= 0 ? fullText.slice(0, historyStopMatch) : fullText;

  // --- Patient ID (permanent unique ID; never IP Number or Phone) ---
  let patientId = cleanSingleLine(barcodePatientId).replace(/[^0-9A-Za-z]/g, '');
  if (!patientId) {
    // 1. Direct match tolerating OCR clipping like "tient ID:" or "PatientID:"
    const idMatch =
      text.match(/(?:pa?tient|tient|pat|hosp(?:ital)?)\s*id\s*[:;=\->.\s]*([0-9]{6,14})/i) ||
      text.match(/\bID\s*[:;=\->]+\s*([0-9]{6,14})/i);
    if (idMatch) {
      patientId = idMatch[1].trim();
    }
  }

  // --- Patient Name ---
  let patientName = '';
  const nameMatch = text.match(
    /(?:pa?tient|tient)\s*name\s*[:;=\->©®•|.\s]*([^\n]+)/i
  );
  if (nameMatch) {
    let rawName = nameMatch[1];
    // Cut off before right-column fields on the same line
    rawName = rawName.replace(/\s+(?:pa?tient|tient|ae)?\s*id\b.*$/i, '');
    rawName = rawName.replace(/\s+\b(?:mlc|age|sex|phone)\b.*$/i, '');
    // Strip stray trailing OCR digits/symbols (e.g. "MAYILMURUGAN K 0")
    rawName = rawName.replace(/\s+[0-9]+\s*$/g, '');
    // Strip stray leading digits/symbols before honorifics (e.g. "1 Mr. MAYILMURUGAN")
    rawName = rawName.replace(/^\s*[0-9|©®™•"'‘’`~_.\s]+(?=(?:mr|me|mf|mrs|ms|miss|master|baby|dr)\b)/i, '');
    // Fix common OCR typo "ME." -> "Mr." and ensure space after "Mr."
    rawName = rawName.replace(/^\s*M[EF]\.\s*/i, 'Mr. ');
    rawName = rawName.replace(/^\s*(Mr|Mrs|Ms|Dr)\.(?=[A-Z])/i, '$1. ');
    patientName = cleanSingleLine(rawName);
  }

  // --- Admitted / Discharged Dates (for initial visit date) ---
  let dischargedOn = '';
  const discMatch = text.match(/Discharged\s*On\s*[:;=\->.\s]*(\d{1,2}[./-]\d{1,2}[./-]\d{4})/i);
  if (discMatch) dischargedOn = parseHospitalDate(discMatch[1]);

  let admittedOn = '';
  const admMatch = text.match(/(?:Admitted|Ramived|Admited)\s*On\s*[:;=\->.\s]*(\d{1,2}[./-]\d{1,2}[./-]\d{4})/i);
  if (admMatch) admittedOn = parseHospitalDate(admMatch[1]);

  // --- Diagnosis block (between "Diagnosis" and "Procedure") ---
  // Tolerates stray binder symbols/letters before the heading (e.g. "i Diagnosis", "| n Diagnosis")
  let diagnosis = '';
  const diagMatch = text.match(
    /(?:^|\n)[^\n]{0,12}\bDiagnosis\b[^\n]*\n+([\s\S]*?)(?=\n[^\n]{0,12}\bProcedure\b|$)/i
  );
  if (diagMatch) {
    diagnosis = cleanBlockLines(diagMatch[1]);
  }

  // --- Procedure block (between "Procedure" and truncated end before History) ---
  let procedure = '';
  const procMatch = text.match(
    /(?:^|\n)[^\n]{0,12}\bProcedure\b[^\n]*\n+([\s\S]*?)$/i
  );
  if (procMatch) {
    procedure = cleanBlockLines(procMatch[1]);
  }

  return {
    patientId,
    patientName,
    diagnosis,
    shortDiagnosis: shortenDiagnosisForAlbum(diagnosis),
    procedure,
    visitDate: dischargedOn || admittedOn || new Date().toISOString().slice(0, 10),
    usedBarcode: Boolean(barcodePatientId),
  };
}

export function buildAlbumTitle({ patientName, patientId, diagnosis, stripPrefix = true }) {
  const displayName = stripPrefix ? stripHonorific(patientName) : cleanSingleLine(patientName);
  const parts = [displayName, cleanSingleLine(patientId), cleanSingleLine(diagnosis)].filter(Boolean);
  return parts.join(', ');
}
