const termCalendar = [
  {
    termName: 'First Term',
    sessionName: '2026/2027',
    nextTermBegins: '2027-01-04'
  }
];

function getNextTermBegins(termName, sessionName) {
  const normalizedTerm = String(termName || '').trim().toLowerCase();
  const normalizedSession = String(sessionName || '').trim();

  const entry = termCalendar.find(item =>
    item.termName.toLowerCase() === normalizedTerm && item.sessionName === normalizedSession
  );

  return entry?.nextTermBegins || null;
}

module.exports = { termCalendar, getNextTermBegins };
