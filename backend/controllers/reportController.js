const pool = require('../config/db');
const { buildReportPdfForStudent, createReportPdfRenderer, getCurrentTermId, getCurrentSessionId } = require('../utils/reportPdf');
const { makeZip } = require('../utils/simpleZip');
const { getNextTermBegins } = require('../config/reportCalendar');

function calculateRemark(grade) {
  const map = { A: 'Distinction', B: 'Very Good', C: 'Good', D: 'Average', E: 'Pass', F: 'Fail' };
  return map[grade] || null;
}
function resolveNextTermBegins(meta, termName, sessionName) {
  return meta?.next_term_begins || getNextTermBegins(termName, sessionName);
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

exports.getReportCard = async (req, res) => {
  try {
    const { term_id, session_id } = req.query;
    const [studentRows] = await pool.query('SELECT id, class_id FROM students WHERE user_id = ?', [req.user.id]);
    if (studentRows.length === 0) return res.status(404).json({ error: 'Student profile not found.' });
    const studentId = studentRows[0].id;
    const classId = studentRows[0].class_id;
    const termId = term_id || (await getCurrentTermId());
    const sessionId = session_id || (await getCurrentSessionId());

    let [results] = await pool.query(`
      SELECT sub.subject_name, sub.subject_code, r.test1, r.test2, r.test3, r.ca_score, r.exam_score, r.total_score, r.grade, r.remarks
      FROM results r JOIN subjects sub ON r.subject_id = sub.id
      WHERE r.student_id = ? AND r.term_id = ? AND r.session_id = ? ORDER BY sub.subject_name
    `, [studentId, termId, sessionId]);
    results = results.map(r => ({ ...r, remarks: r.remarks || calculateRemark(r.grade) }));

    const [domains] = await pool.query('SELECT * FROM result_domains WHERE student_id = ? AND term_id = ? AND session_id = ?', [studentId, termId, sessionId]);
    const [studentInfo] = await pool.query(`
      SELECT s.admission_number, s.gender, u.full_name, c.class_name, c.section, c.academic_year
      FROM students s JOIN users u ON s.user_id = u.id JOIN classes c ON s.class_id = c.id WHERE s.id = ?`, [studentId]);
    const [termInfo] = await pool.query('SELECT id, term_name FROM terms WHERE id = ?', [termId]);
    const [sessionInfo] = await pool.query('SELECT id, session_name FROM sessions WHERE id = ?', [sessionId]);
    const [rankings] = await pool.query(`
      SELECT position FROM (
        SELECT s.id, RANK() OVER (ORDER BY SUM(r.total_score) DESC) AS position
        FROM results r JOIN students s ON r.student_id = s.id
        WHERE s.class_id = ? AND r.term_id = ? AND r.session_id = ? GROUP BY s.id
      ) ranked WHERE id = ?`, [classId, termId, sessionId, studentId]);
    const [countResult] = await pool.query(`
      SELECT COUNT(DISTINCT s.id) AS count FROM results r JOIN students s ON r.student_id = s.id
      WHERE s.class_id = ? AND r.term_id = ? AND r.session_id = ?`, [classId, termId, sessionId]);
    const grandTotal = results.reduce((sum, r) => sum + parseFloat(r.total_score || 0), 0);
    const average = results.length > 0 ? (grandTotal / results.length) : 0;
    const [report] = await pool.query('SELECT * FROM report_cards WHERE student_id = ? AND term_id = ? AND session_id = ?', [studentId, termId, sessionId]);
    const [attendance] = await pool.query(`
      SELECT SUM(CASE WHEN status = 'present' THEN 1 ELSE 0 END) AS present,
             SUM(CASE WHEN status = 'absent' THEN 1 ELSE 0 END) AS absent,
             SUM(CASE WHEN status = 'excused' THEN 1 ELSE 0 END) AS excused
      FROM attendance WHERE student_id = ? AND term_id = ? AND session_id = ?`, [studentId, termId, sessionId]);
    const [attendanceSummary] = await pool.query('SELECT present, absent, excused FROM attendance_summary WHERE student_id = ? AND term_id = ? AND session_id = ?', [studentId, termId, sessionId]);
    const attendanceData = attendanceSummary.length > 0
      ? { present: attendanceSummary[0].present || 0, absent: attendanceSummary[0].absent || 0, excused: attendanceSummary[0].excused || 0 }
      : { present: attendance[0]?.present || 0, absent: attendance[0]?.absent || 0, excused: attendance[0]?.excused || 0 };

    res.json({
      student: studentInfo[0] || null, term: termInfo[0] || null, session: sessionInfo[0] || null,
      results, domains: domains[0] || null,
      summary: {
        grand_total: grandTotal.toFixed(2), subject_count: results.length, average: average.toFixed(2),
        position: rankings[0]?.position || null, total_students: countResult[0]?.count || 0,
        teacher_remark: getTeacherRemark(average),
        promotion_status: getPromotionStatus(average, termInfo[0]?.term_name),
        next_term_begins: resolveNextTermBegins(report[0], termInfo[0]?.term_name, sessionInfo[0]?.session_name),
      },
      attendance: attendanceData, report_meta: report[0] || null,
    });
  } catch (err) {
    console.error('Get report card error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
};

exports.getReportCardByChild = async (req, res) => {
  try {
    const { childId } = req.params;
    const { term_id, session_id } = req.query;
    const [studentRows] = await pool.query('SELECT id, user_id FROM students WHERE id = ? AND parent_id = ?', [childId, req.user.id]);
    if (studentRows.length === 0) return res.status(403).json({ error: 'You can only view reports for your own children.' });
    req.user.id = studentRows[0].user_id;
    req.query.term_id = term_id;
    req.query.session_id = session_id;
    return exports.getReportCard(req, res);
  } catch (err) {
    console.error('Get child report card error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
};

exports.getReportHistory = async (req, res) => {
  try {
    const [studentRows] = await pool.query('SELECT id FROM students WHERE user_id = ?', [req.user.id]);
    if (studentRows.length === 0) return res.status(404).json({ error: 'Student profile not found.' });
    const [reports] = await pool.query(`
      SELECT rc.id, rc.grand_total, rc.average, rc.class_position, rc.total_students, rc.is_finalized, rc.generated_at, t.term_name, s.session_name
      FROM report_cards rc JOIN terms t ON rc.term_id = t.id JOIN sessions s ON rc.session_id = s.id
      WHERE rc.student_id = ? ORDER BY s.id DESC, t.id DESC`, [studentRows[0].id]);
    res.json({ reports });
  } catch (err) {
    console.error('Get report history error:', err);
    res.status(500).json({ error: 'Internal server error.' });
  }
};

exports.getReportPDF = async (req, res) => {
  try {
    const { term_id, session_id } = req.query;
    const { childId } = req.params;
    let studentId;
    if (childId) {
      const [studentRows] = await pool.query('SELECT id FROM students WHERE id = ? AND parent_id = ?', [childId, req.user.id]);
      if (studentRows.length === 0) return res.status(403).json({ error: 'You can only view reports for your own children.' });
      studentId = studentRows[0].id;
    } else {
      const [studentRows] = await pool.query('SELECT id FROM students WHERE user_id = ?', [req.user.id]);
      if (studentRows.length === 0) return res.status(404).json({ error: 'Student profile not found.' });
      studentId = studentRows[0].id;
    }
    const { buffer, filename } = await buildReportPdfForStudent(studentId, term_id || (await getCurrentTermId()), session_id || (await getCurrentSessionId()));
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (err) {
    console.error('Get report PDF error:', err);
    res.status(503).json({ error: 'Failed to generate PDF. Please use Print and save as PDF.' });
  }
};

exports.downloadClassReportCardsZip = async (req, res) => {
  try {
    const { class_id, term_id, session_id } = req.query;
    const termId = term_id || (await getCurrentTermId());
    const sessionId = session_id || (await getCurrentSessionId());
    if (!termId || !sessionId) return res.status(400).json({ error: 'No active term or session set.' });

    let classRows = [];
    if (class_id) {
      const [rows] = await pool.query('SELECT id, class_name, section FROM classes WHERE id = ?', [class_id]);
      if (rows.length === 0) return res.status(404).json({ error: 'Class not found.' });
      classRows = rows;
    } else {
      const [rows] = await pool.query('SELECT id, class_name, section FROM classes ORDER BY class_name, section');
      classRows = rows;
    }
    if (classRows.length === 0) return res.status(404).json({ error: 'No classes found.' });

    const entries = [];
    const usedNames = new Map();
    const errors = [];
    const renderer = await createReportPdfRenderer();
    try {
      for (const classRow of classRows) {
        const [students] = await pool.query(`
          SELECT s.id, u.full_name, s.admission_number FROM students s JOIN users u ON s.user_id = u.id
          WHERE s.class_id = ? ORDER BY u.full_name`, [classRow.id]);
        const safeClass = ((classRow.class_name + (classRow.section ? ' ' + classRow.section : '')).replace(/[<>:\"/\\|?*\x00-\x1F]/g, ' ').replace(/\s+/g, ' ').trim() || 'class');
        for (const st of students) {
          try {
            const { buffer, filename } = await renderer.render(st.id, termId, sessionId);
            let outName = class_id ? filename : (safeClass + '/' + filename);
            const key = outName.toLowerCase();
            const n = (usedNames.get(key) || 0) + 1;
            usedNames.set(key, n);
            if (n > 1) outName = outName.replace(/\.pdf$/i, ` (${n}).pdf`);
            entries.push({ name: outName, data: buffer });
          } catch (e) {
            console.error('Skipping report card for student', st.id, st.full_name, e.message);
            errors.push(`${st.full_name}: ${e.message}`);
          }
        }
      }
    } finally {
      await renderer.close();
    }
    if (entries.length === 0) {
      const detail = errors[0] ? ` (${errors[0]})` : '';
      return res.status(404).json({ error: `No report card PDFs could be generated for the selected class(es).${detail}` });
    }

    const zip = makeZip(entries);
    const zipName = class_id
      ? (((classRows[0].class_name + (classRows[0].section ? ' ' + classRows[0].section : '')).replace(/[<>:\"/\\|?*\x00-\x1F]/g, ' ').replace(/\s+/g, ' ').trim() || 'class') + '-report-cards.zip')
      : 'all-classes-report-cards.zip';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${zipName}"`);
    res.setHeader('Content-Length', zip.length);
    res.send(zip);
  } catch (err) {
    console.error('Download class report cards zip error:', err);
    res.status(500).json({ error: 'Failed to generate class report cards ZIP. ' + (err.message || '') });
  }
};
