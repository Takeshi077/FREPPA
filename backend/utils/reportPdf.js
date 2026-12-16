const fs = require('fs');
const pool = require('../config/db');
const { getNextTermBegins } = require('../config/reportCalendar');

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}
function calculateRemark(grade) {
  const map = { A: 'Distinction', B: 'Very Good', C: 'Good', D: 'Average', E: 'Pass', F: 'Fail' };
  return map[grade] || null;
}
function formatNextTermBegins(value) {
  if (!value) return '________________';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '________________' : date.toDateString();
}
function resolveNextTermBegins(meta, termName, sessionName) {
  return meta?.next_term_begins || getNextTermBegins(termName, sessionName);
}
function getPuppeteerExecutablePath() {
  const configured = process.env.PUPPETEER_EXECUTABLE_PATH || process.env.CHROME_PATH || process.env.CHROMIUM_PATH;
  if (configured) return configured;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome','/usr/bin/google-chrome-stable','/usr/bin/chromium','/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  ];
  return candidates.find(candidate => fs.existsSync(candidate)) || null;
}
async function getCurrentTermId() {
  const [rows] = await pool.query('SELECT id FROM terms WHERE is_current = 1 LIMIT 1');
  return rows[0]?.id || null;
}
async function getCurrentSessionId() {
  const [rows] = await pool.query('SELECT id FROM sessions WHERE is_current = 1 LIMIT 1');
  return rows[0]?.id || null;
}
function getTeacherRemark(avg) {
  if (avg >= 90) return 'Excellent result. Keep up the great work.';
  if (avg >= 75) return 'Very good result. You are doing well.';
  if (avg >= 60) return 'Good result. You can put in more effort.';
  if (avg >= 45) return 'Fair result. You need to work harder.';
  if (avg >= 40) return 'Average result. Put in more effort to improve.';
  return 'Unsatisfactory result. You need to work much harder.';
}
function getPromotionStatus(avg, termName) {
  if (!/third/i.test(termName || '')) return 'N/A';
  if (avg >= 90) return 'Promoted with Distinction';
  if (avg >= 40) return 'Promoted with Merit';
  return 'Advised to Repeat';
}
function safeFilenamePart(value, fallback = 'file') {
  const cleaned = String(value || '').replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '');
  return cleaned || fallback;
}

async function getReportData(studentId, termId, sessionId) {
  const finalTermId = termId || (await getCurrentTermId());
  const finalSessionId = sessionId || (await getCurrentSessionId());

  let [results] = await pool.query(`
    SELECT sub.subject_name, sub.subject_code, r.test1, r.test2, r.test3, r.ca_score, r.exam_score, r.total_score, r.grade, r.remarks
    FROM results r JOIN subjects sub ON r.subject_id = sub.id
    WHERE r.student_id = ? AND r.term_id = ? AND r.session_id = ? ORDER BY sub.subject_name
  `, [studentId, finalTermId, finalSessionId]);
  results = results.map(r => ({ ...r, remarks: r.remarks || calculateRemark(r.grade) }));

  const [domains] = await pool.query(`SELECT * FROM result_domains WHERE student_id = ? AND term_id = ? AND session_id = ?`, [studentId, finalTermId, finalSessionId]);
  const [studentInfo] = await pool.query(`
    SELECT s.admission_number, s.gender, u.full_name, c.class_name, c.section
    FROM students s JOIN users u ON s.user_id = u.id JOIN classes c ON s.class_id = c.id WHERE s.id = ?`, [studentId]);
  const [termInfo] = await pool.query('SELECT id, term_name FROM terms WHERE id = ?', [finalTermId]);
  const [sessionInfo] = await pool.query('SELECT id, session_name FROM sessions WHERE id = ?', [finalSessionId]);
  const [rankings] = await pool.query(`
      SELECT position, total_students FROM (
        SELECT s.id, RANK() OVER (ORDER BY SUM(r.total_score) DESC) AS position,
               COUNT(*) OVER () AS total_students
        FROM results r JOIN students s ON r.student_id = s.id
        WHERE s.class_id = (SELECT class_id FROM students WHERE id = ?) AND r.term_id = ? AND r.session_id = ?
        GROUP BY s.id
      ) ranked WHERE id = ?`, [studentId, finalTermId, finalSessionId, studentId]);
  const grandTotal = results.reduce((sum, r) => sum + parseFloat(r.total_score || 0), 0);
  const average = results.length > 0 ? (grandTotal / results.length) : 0;
  const [report] = await pool.query(`SELECT * FROM report_cards WHERE student_id = ? AND term_id = ? AND session_id = ?`, [studentId, finalTermId, finalSessionId]);
  const [attendance] = await pool.query(`
    SELECT SUM(CASE WHEN status = 'present' THEN 1 ELSE 0 END) AS present,
           SUM(CASE WHEN status = 'absent' THEN 1 ELSE 0 END) AS absent,
           SUM(CASE WHEN status = 'excused' THEN 1 ELSE 0 END) AS excused
    FROM attendance WHERE student_id = ? AND term_id = ? AND session_id = ?`, [studentId, finalTermId, finalSessionId]);
  const [attendanceSummary] = await pool.query(`SELECT present, absent, excused FROM attendance_summary WHERE student_id = ? AND term_id = ? AND session_id = ?`, [studentId, finalTermId, finalSessionId]);

  const student = studentInfo[0] || null;
  const term = termInfo[0] || null;
  const session = sessionInfo[0] || null;
  const domain = domains[0] || {};
  const att = attendanceSummary.length > 0
    ? { present: attendanceSummary[0].present || 0, absent: attendanceSummary[0].absent || 0, excused: attendanceSummary[0].excused || 0 }
    : { present: attendance[0]?.present || 0, absent: attendance[0]?.absent || 0, excused: attendance[0]?.excused || 0 };
  const meta = report[0] || {};
  if (!meta.class_position && rankings[0]?.position) meta.class_position = rankings[0].position;
  if (!meta.total_students && rankings[0]?.total_students) meta.total_students = rankings[0].total_students;

  return { student, term, session, results, domain, att, meta, grandTotal, average, finalTermId, finalSessionId };
}

function buildReportHtml(data) {
  const { student, term, session, results, domain, att, meta, grandTotal, average } = data;
  const domainFields = [
    { label: 'Punctuality', key: 'punctuality' }, { label: 'Attentiveness', key: 'attentiveness' },
    { label: 'Neatness', key: 'neatness' }, { label: 'Honesty', key: 'honesty' },
    { label: 'Politeness', key: 'politeness' }, { label: 'Self Control', key: 'self_control' },
    { label: 'Handwriting', key: 'handwriting' }, { label: 'Sports', key: 'sports' },
    { label: 'Drawing', key: 'drawing' }, { label: 'Verbal Fluency', key: 'verbal_fluency' },
    { label: 'Craft Skills', key: 'craft_skills' }, { label: 'Thinking Ability', key: 'thinking_ability' },
    { label: 'Social Skills', key: 'social_skills' },
  ];
  let domainRows = ''; let count = 0; let rowHtml = '<tr>';
  domainFields.forEach(f => { const val = escapeHtml(domain[f.key] || '-'); rowHtml += `<td>${f.label}: <strong>${val}</strong></td>`; count++; if (count % 3 === 0) { domainRows += rowHtml + '</tr>'; rowHtml = '<tr>'; } });
  if (count % 3 !== 0) { while (count % 3 !== 0) { rowHtml += '<td></td>'; count++; } domainRows += rowHtml + '</tr>'; }
  let rows = '';
  results.forEach((r, i) => { rows += `<tr><td>${i + 1}</td><td><strong>${escapeHtml(r.subject_name)}</strong></td><td>${escapeHtml(r.test1 ?? '-')}</td><td>${escapeHtml(r.test2 ?? '-')}</td><td>${escapeHtml(r.test3 ?? '-')}</td><td>${escapeHtml(r.ca_score ?? '-')}</td><td>${escapeHtml(r.exam_score ?? '-')}</td><td><strong>${escapeHtml(r.total_score ?? '-')}</strong></td><td><strong>${escapeHtml(r.grade || '-')}</strong></td><td>${escapeHtml(r.remarks || '-')}</td></tr>`; });
  const nextTerm = formatNextTermBegins(resolveNextTermBegins(meta, term?.term_name, session?.session_name));
  const teacherRemark = getTeacherRemark(average);
  const promotionStatus = getPromotionStatus(average, term?.term_name);
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
  @page { size: A4 portrait; margin: 0; } html, body { margin: 0; padding: 0; }
  body { font-family: Arial, 'Helvetica Neue', Helvetica, sans-serif; color: #111827; font-size: 11px; font-weight: 500; line-height: 1.18; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .sheet { box-sizing: border-box; width: 210mm; min-height: 297mm; padding: 12mm 12mm; }
  .head { display: flex; align-items: center; gap: 12px; padding-bottom: 8px; margin-bottom: 9px; border-bottom: 2.5px solid #1b6b1b; }
  .head-text { flex: 1; text-align: center; } .head h1 { margin: 0; font-size: 22px; font-weight: 700; letter-spacing: .8px; color: #1b6b1b; }
  .head p { margin: 2px 0 0; font-size: 11px; font-weight: 500; color: #334155; }
  .tag { padding: 5px 8px; border: 1px solid #1b6b1b; border-radius: 5px; color: #1b6b1b; font-size: 9.5px; font-weight: bold; text-align: center; line-height: 1.35; }
  .title { display: flex; justify-content: space-between; align-items: center; padding: 8px 12px; margin-bottom: 9px; border-radius: 6px; background: #1b6b1b; color: #fff; font-size: 16px; font-weight: bold; letter-spacing: 3px; }
  .title span { font-size: 11px; font-weight: normal; letter-spacing: 0; }
  .info { width: 100%; border-collapse: collapse; margin-bottom: 9px; background: #eef7ee; border: 1px solid #b9ccb9; }
  .info td { padding: 6.5px 8px; font-size: 11px; font-weight: 500; } .info .label { width: 100px; font-size: 9.5px; font-weight: bold; text-transform: uppercase; color: #334155; }
  .results { width: 100%; border-collapse: collapse; table-layout: fixed; } .results th { padding: 7.5px 4px; background: #1b6b1b; color: #fff; font-size: 10.5px; font-weight: bold; text-align: center; }
  .results td { padding: 6.5px 4px; border-bottom: 1px solid #dce7dc; font-size: 11px; font-weight: 500; text-align: center; } .results tr:nth-child(even) td { background: #f1f7f1; }
  .results th:nth-child(2), .results td:nth-child(2) { text-align: left; }
  .summary { display: flex; gap: 7px; margin: 9px 0; } .summary div { flex: 1; padding: 10px 3px; border: 1px solid #f0d9a8; border-radius: 6px; background: #fffaf0; text-align: center; }
  .summary b { display: block; font-size: 17px; color: #a16207; } .summary span { font-size: 9px; font-weight: bold; text-transform: uppercase; color: #334155; }
  .lower { width: 100%; border-collapse: separate; border-spacing: 7px 0; table-layout: fixed; } .lower td { width: 50%; vertical-align: top; padding: 12px; border: 1px solid #b9ccb9; border-radius: 6px; }
  .lower h2 { margin: 0 0 6px; padding-bottom: 3px; border-bottom: 1px solid #b9ccb9; color: #145014; font-size: 11.5px; font-weight: bold; text-transform: uppercase; letter-spacing: .8px; }
  .domains { width: 100%; border-collapse: collapse; table-layout: fixed; } .domains td { padding: 4.5px 4px; border-bottom: 1px solid #e3ebe3; font-size: 10.5px; } .domains strong { color: #145014; font-weight: bold; }
  .legend { margin-top: 5px; font-size: 9px; color: #334155; } .attendance { margin-top: 7px; padding-top: 4px; border-top: 1px solid #e3ebe3; font-size: 11px; }
  .remark { padding: 5.5px 0; border-bottom: 1px dashed #cbd5cb; font-size: 11px; } .remark:last-child { border-bottom: 0; } .remark b { display: inline-block; width: 112px; font-weight: bold; color: #334155; }
  .sign { display: flex; justify-content: space-between; margin-top: 13px; font-size: 10.5px; } .sign div { width: 46%; padding-bottom: 15px; border-bottom: 1px solid #94a394; } .sign div:last-child { text-align: right; }
  .foot { margin-top: 12px; padding-top: 8px; border-top: 1px solid #b9ccb9; font-size: 9.5px; text-align: center; color: #475569; }
  .sheet.dense { padding: 8mm 10mm; } .sheet.dense .head { padding-bottom: 5px; margin-bottom: 6px; } .sheet.dense .head h1 { font-size: 20px; } .sheet.dense .title { padding: 5px 9px; margin-bottom: 6px; }
  .sheet.dense .info td { padding: 4px 6px; } .sheet.dense .results th { padding: 4px 3px; } .sheet.dense .results td { padding: 3.5px 3px; } .sheet.dense .summary { margin: 6px 0; } .sheet.dense .summary div { padding: 5px 3px; }
  .sheet.dense .summary b { font-size: 15px; } .sheet.dense .lower td { padding: 7px 9px; } .sheet.dense .domains td { padding: 2.5px 3px; } .sheet.dense .remark { padding: 3px 0; } .sheet.dense .sign { margin-top: 8px; } .sheet.dense .sign div { padding-bottom: 9px; } .sheet.dense .foot { margin-top: 7px; padding-top: 5px; }
 </style></head><body><div class="sheet">
  <div class="head"><div class="head-text"><h1>FREPPA GROUP OF SCHOOLS</h1><p>19, Bethel Street, Aule Rd, Akure, Ondo</p><p>Phone: +234 806 905 2278 &nbsp;|&nbsp; Email: info@freppagroupofschools.edu</p></div><div class="tag">OFFICIAL<br>REPORT</div></div>
  <div class="title"><strong>REPORT CARD</strong><span>${escapeHtml(term?.term_name || '-')} &nbsp;&bull;&nbsp; ${escapeHtml(session?.session_name || '-')}</span></div>
  <table class="info"><tr><td class="label">Student</td><td>${escapeHtml(student?.full_name || '-')}</td><td class="label">Admission No.</td><td>${escapeHtml(student?.admission_number || '-')}</td></tr><tr><td class="label">Class</td><td>${escapeHtml(student?.class_name || '-')} - ${escapeHtml(student?.section || '-')}</td><td class="label">Gender</td><td>${escapeHtml(student?.gender || '-')}</td></tr><tr><td class="label">Term</td><td>${escapeHtml(term?.term_name || '-')}</td><td class="label">Session</td><td>${escapeHtml(session?.session_name || '-')}</td></tr></table>
  <table class="results"><colgroup><col style="width:4%"><col style="width:22%"><col style="width:7%"><col style="width:7%"><col style="width:7%"><col style="width:8%"><col style="width:8%"><col style="width:8%"><col style="width:6%"><col style="width:23%"></colgroup><thead><tr><th>#</th><th>Subject</th><th>T1<br>(10)</th><th>T2<br>(20)</th><th>T3<br>(20)</th><th>CA<br>(50)</th><th>Exam<br>(50)</th><th>Total<br>(100)</th><th>Grade</th><th>Remarks</th></tr></thead><tbody>${rows}</tbody></table>
  <div class="summary"><div><b>${results.length}</b><span>Subjects</span></div><div><b>${grandTotal.toFixed(2)}</b><span>Grand Total</span></div><div><b>${average.toFixed(2)}</b><span>Average</span></div><div><b>${escapeHtml(meta.class_position || '-')}/${escapeHtml(meta.total_students || '-')}</b><span>Position</span></div></div>
  <table class="lower"><tr><td><h2>Affective &amp; Psychomotor Domains</h2><table class="domains">${domainRows}</table><div class="legend">A = Excellent &nbsp; B = Very Good &nbsp; C = Good &nbsp; D = Fair &nbsp; E = Needs Improvement</div><div class="attendance"><strong>Attendance:</strong> Present: ${escapeHtml(att.present)} &nbsp; Absent: ${escapeHtml(att.absent)} &nbsp; Excused: ${escapeHtml(att.excused)}</div></td><td><h2>Remarks &amp; Promotion</h2><div class="remark"><b>Teacher's Remark</b>${escapeHtml(teacherRemark)}</div><div class="remark"><b>Promotion Status</b>${escapeHtml(promotionStatus)}</div><div class="remark"><b>Class Teacher</b>${escapeHtml(meta.teacher_remark || '____________________')}</div><div class="remark"><b>Principal's Remark</b>${escapeHtml(meta.principal_remark || '____________________')}</div><div class="remark"><b>Next Term Begins</b>${escapeHtml(nextTerm)}</div><div class="sign"><div>Class Teacher's Signature<br>Date: ______________</div><div>Principal's Signature<br>Date: ______________</div></div></td></tr></table>
  <div class="foot">This is a computer-generated report card from FREPPA Group of Schools Portal</div>
 </div></body></html>`;
}

async function createReportPdfRenderer() {
  const puppeteer = require('puppeteer');
  const executablePath = getPuppeteerExecutablePath();
  const browser = await puppeteer.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(60000);
  return {
    async render(studentId, termId, sessionId) {
      const data = await getReportData(studentId, termId, sessionId);
      const html = buildReportHtml(data);
      await page.setContent(html, { waitUntil: 'load', timeout: 60000 });
      let sheetHeight = await page.evaluate(() => document.querySelector('.sheet').getBoundingClientRect().height);
      if (sheetHeight > 1110) { await page.evaluate(() => document.querySelector('.sheet').classList.add('dense')); sheetHeight = await page.evaluate(() => document.querySelector('.sheet').getBoundingClientRect().height); }
      if (sheetHeight > 1110) { const scale = Math.max(0.5, 1110 / sheetHeight); await page.evaluate(s => { const sheet = document.querySelector('.sheet'); sheet.style.zoom = String(s); sheet.style.width = (210 / s) + 'mm'; }, scale); }
      const pdf = await page.pdf({ format: 'A4', preferCSSPageSize: true, printBackground: true, pageRanges: '1' });
      const buffer = Buffer.isBuffer(pdf) ? pdf : Buffer.from(pdf);
      const safeName = safeFilenamePart(data.student?.full_name || data.student?.admission_number || 'student');
      return { buffer, filename: `${safeName}.pdf`, student: data.student, term: data.term, session: data.session };
    },
    async close() { await browser.close().catch(() => {}); }
  };
}

async function buildReportPdfForStudent(studentId, termId, sessionId) {
  const renderer = await createReportPdfRenderer();
  try { return await renderer.render(studentId, termId, sessionId); }
  finally { await renderer.close(); }
}

module.exports = { buildReportPdfForStudent, createReportPdfRenderer, getCurrentTermId, getCurrentSessionId, safeFilenamePart };
