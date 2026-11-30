// AGENT-GENERATED — ORACLE REVIEW NEEDED
// Retrieval regressions from the F1 live review (2026-11-30): four judges scored 429 live answers and
// flagged replies that drew on the wrong entry or told the visitor a documented feature was "not
// covered". Each case here is a question a visitor really asked; the entry that holds the answer must
// be among the sources handed to the model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { approvedKnowledge, retrieveKnowledge } from '../api/lib/knowledge.mjs';

const ids = (text) => retrieveKnowledge([{ role: 'user', content: text }], approvedKnowledge).map((entry) => entry.id);
const CORPUS = JSON.parse(readFileSync(new URL('./fixtures/fitz-corpus-questions.json', import.meta.url), 'utf8'));

test('every fact question in the F1 corpus retrieves the entry it was written for', () => {
  const known = new Set(approvedKnowledge.map((entry) => entry.id));
  const misses = [];
  for (const { id, q } of CORPUS) {
    const target = id.replace(/^f-/, '').replace(/-\d+$/, '');
    assert.ok(known.has(target), `${id}: no entry ${target}`);
    const got = ids(q);
    if (!got.includes(target)) misses.push(`${id} ${JSON.stringify(q)} -> ${got.join(',') || '(none)'}`);
  }
  assert.ok(CORPUS.length >= 270);
  assert.deepEqual(misses, []);
});

test('judge-flagged questions retrieve the entry that answers them', () => {
  const cases = [
    // aesthetic-practices: face map, before/after photos, carry-forward notes, consent forms
    ['Can I mark injection points on a face diagram and compare before/after pics?', 'aesthetic-practices'],
    ['Can my staff edit consent forms themselves? And can notes carry forward from last visit?', 'aesthetic-practices'],
    ['Do notes fill in from the previous visit for our med spa?', 'aesthetic-practices'],
    // customer-stories: named and anonymized stories
    ['Do you have a behavioral health or elder care example?', 'customer-stories'],
    ['Tell me about Community Wellness and Palm Beach Eldercare.', 'customer-stories'],
    ['Name a residential treatment center that uses you.', 'customer-stories'],
    ['Any stories about treatment centers automating alumni outreach?', 'customer-stories'],
    // contact-center: OCR of faxed referrals and insurance cards
    ['We get faxed referrals and insurance card photos. Can anything read them automatically?', 'contact-center'],
    // prior-authorization: auth, auths, auth request, EDI 278
    ['What gets captured on the auth request?', 'prior-authorization'],
    ['How do you track auths and remaining units?', 'prior-authorization'],
    ['Do you send EDI 278 transactions?', 'prior-authorization'],
    // telehealth: join, install, download, interpreter, language
    ['Do patients need to download an app to join? We have a lot of elderly and non-English speakers.', 'telehealth'],
    ['Can we flag that a patient needs an interpreter before the video call?', 'telehealth'],
    ['Do patients have to install anything to join a virtual visit?', 'telehealth'],
    // responsible-ai: sign off, approve, defect, by role, training
    ["What's the one rule for all your AI?", 'responsible-ai'],
    ['Who has to sign off on what? Spell it out by role.', 'responsible-ai'],
    ['What if AI output gets into a chart without anyone approving it?', 'responsible-ai'],
    ['Does your AI get trained on our patient data?', 'responsible-ai'],
    // mental-health: offline, no signal, SAMHSA and block grants
    ['Our case managers are often in places with no cell signal. Can they still write notes?', 'mental-health'],
    ['We are a CCBHC with SAMHSA and block grant reporting. Is reporting pulled from the chart?', 'mental-health'],
    // eligibility with Medicaid
    ['Can you check eligibility with Medicaid before the visit?', 'eligibility-verification'],
    // platform-overview: what it runs on, module list, kinds of organizations
    ['is elixir its own software or is it running on top of something else?', 'platform-overview'],
    ["Give me the module list in a sentence or two: what's in the box?", 'platform-overview'],
    ['Which kinds of organizations is Elixir set up for? We sell medical supplies too.', 'platform-overview'],
    // sdoh, naatp, cybhi why and what questions
    ['How many SDOH domains do you capture? Is loneliness one?', 'sdoh'],
    ['Who accredits treatment centers then?', 'naatp-addiction-providers'],
    ['What is the CYBHI fee schedule and how does Elixir fit in?', 'student-health-cybhi'],
    ['Why have so many districts enrolled but never billed?', 'student-health-cybhi'],
    // smaller judge findings
    ['Can each intervention on the plan have an owner and a review date?', 'care-coordination'],
    ['Is 835 posting automatic or do we key payments by hand?', 'rcm'],
    ['If the upload fails, could we lose the visit data?', 'caregiver-app'],
    ['We run eClinicalWorks at our sister clinic. Will Elixir be compatible with it?', 'ehr'],
    ['Somos un centro de tratamiento de adicciones en Texas. ¿Pueden verificar la elegibilidad del seguro antes de la admisión?', 'eligibility-verification'],
    ['Somos un centro de tratamiento de adicciones en Texas. ¿Pueden verificar la elegibilidad del seguro antes de la admisión?', 'addiction-treatment'],
  ];
  const misses = cases.filter(([question, id]) => !ids(question).includes(id)).map(([question, id]) => `${JSON.stringify(question)} -> ${ids(question).join(',') || '(none)'}, expected ${id}`);
  assert.deepEqual(misses, []);
});

test('one-edit typos in visitor words of five or more letters still reach the entry (e2-typo-heavy)', () => {
  const got = ids('do u guys do priur auths n eligibilty chek for medicade');
  assert.ok(got.includes('prior-authorization'), `prior-authorization missing: ${got}`);
  assert.ok(got.includes('eligibility-verification'), `eligibility-verification missing: ${got}`);
  assert.ok(ids('Do you handle denail management?').includes('denial-management'));
  // A transposition is one edit.
  assert.ok(ids('Do you support telehaelth visits?').includes('telehealth'));
});

test('typo tolerance only applies to unknown words of five or more letters', () => {
  const entry = (id, keywords, content) => ({ id, title: 'Entry', url: 'https://example.test/', content, sourceFile: 'x', keywords, status: 'approved', owner: 'o', reviewedAt: '2026-11-30' });
  const entries = [
    entry('audit-entry', ['audit'], 'EHR audit trail.'),
    entry('audio-entry', ['audio'], 'EHR audio-only visits.'),
    entry('code-entry', ['code'], 'EHR billing.'),
    entry('auth-entry', ['prior auth'], 'EHR authorizations.'),
  ];
  const got = (text) => retrieveKnowledge([{ role: 'user', content: text }], entries).map((item) => item.id);
  // "audio" is a known word, so it never fuzzy-matches the keyword "audit".
  assert.deepEqual(got('Do you support audio visits'), ['audio-entry']);
  // "cope" is shorter than five letters, so it does not fuzzy-match "code".
  assert.deepEqual(got('how do we cope'), []);
  // An unknown five-letter word one edit from a keyword word matches, including inside a two-word keyword.
  assert.deepEqual(got('priur auth please'), ['auth-entry']);
  // Two edits away is not a match.
  assert.deepEqual(got('praur auth please'), []);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round f2: small-practices lost to pricing and denial entries).
test('round f2: small-practice quote and repeated-denial questions rank the small-practices entry first', () => {
  for (const question of [
    'small practice, 4 providers. what do i need to bring to get a real quote?',
    'We are 3 clinicians. What do we need to get a real quote?',
    'Same coding denial every month. Do we just keep appealing?',
  ]) assert.equal(ids(question)[0], 'small-practices', `${question} -> ${ids(question).join(',')}`);
});

// AGENT-GENERATED — ORACLE REVIEW NEEDED (round f3: the reply cited the neighbouring entry instead of the one holding the target fact).
test('round f3: lost-leads and intervention review-date questions rank their own entry first', () => {
  for (const [question, id] of [
    ['We lose a ton of leads between the first phone call and admission. what does elixir do about that', 'addiction-treatment'],
    ['Can each intervention on the plan have an owner and a review date?', 'care-coordination'],
  ]) assert.equal(ids(question)[0], id, `${question} -> ${ids(question).join(',')}`);
});

test('keywords also match their plural form', () => {
  const entries = [{ id: 'auth-entry', title: 'Entry', url: 'https://example.test/', content: 'EHR.', sourceFile: 'x', keywords: ['auth'], status: 'approved', owner: 'o', reviewedAt: '2026-11-30' }];
  assert.deepEqual(retrieveKnowledge([{ role: 'user', content: 'how many auths' }], entries).map((item) => item.id), ['auth-entry']);
});
