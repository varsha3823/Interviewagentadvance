// server.js
const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const multer = require('multer');
const pdfParse = require('pdf-parse');
const fs = require('fs');
const path = require('path');
const fetch = require('node-fetch');

const app = express();
const port = process.env.PORT || 3000;

app.use(cors());
app.use(bodyParser.json({ limit: '2mb' }));
app.use('/public', express.static(path.join(__dirname, 'public')));

// ensure uploads folder exists
const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir);
const upload = multer({ dest: uploadsDir });

// in-memory demo data
let questions = [
  { id: 1, type: 'open', title: 'Tell me about yourself.', description: 'Open-ended intro: look for structure, relevance to role, confidence.', expectedKeywords: ['experience','projects','team','skills'] },
  { id: 2, type: 'open', title: 'Describe a difficult problem you solved.', description: 'STAR format: situation, task, action, result.', expectedKeywords: ['problem','action','result','impact','challenge'] },
  { id: 3, type: 'open', title: 'How do you approach debugging a production issue?', description: 'Look for logical steps, monitoring, rollback, communication.', expectedKeywords: ['logs','replicate','monitor','rollback','communication'] }
];

let mcqs = [
  { id: 101, type: 'mcq', question: 'What is Git?', options: ['A database','A version control system','A programming language','An IDE'], answerIndex: 1 }
];

let interviews = []; // saved responses for summary

// login endpoint (demo)
app.post('/api/login', (req, res) => {
  const { name, password } = req.body || {};
  if (!name) return res.status(400).json({ error: 'name required' });
  if (name === 'admin' && password === 'admin') return res.json({ token: 'admin-token', role: 'admin' });
  const token = 'cand_' + Date.now();
  res.json({ token, role: 'candidate', name: name || 'Candidate' });
});

// read endpoints
app.get('/api/questions', (req, res) => res.json({ questions }));
app.get('/api/mcqs', (req, res) => res.json({ mcqs }));
app.get('/api/interviews', (req, res) => res.json({ interviews }));

// admin: add question
app.post('/api/admin/question', (req, res) => {
  const token = req.headers['token'];
  if (token !== 'admin-token') return res.status(403).json({ error: 'admin only' });
  const q = req.body;
  q.id = questions.length ? Math.max(...questions.map(x => x.id)) + 1 : 1;
  questions.push(q);
  res.json({ ok: true, q });
});

// basic rule-based evaluator
function ruleBasedEvaluate(q, answerText) {
  const text = (answerText || '').toLowerCase();
  const words = text.split(/\W+/).filter(Boolean);
  const lengthScore = Math.min(1, Math.log(1 + words.length) / Math.log(1 + 80));
  let matches = 0;
  if (q.expectedKeywords && q.expectedKeywords.length) {
    for (const kw of q.expectedKeywords) if (text.includes(kw.toLowerCase())) matches++;
  }
  const keywordScore = q.expectedKeywords && q.expectedKeywords.length ? (matches / q.expectedKeywords.length) : 0.5;
  const coherenceScore = (/[.!?]/.test(answerText) || /because|so|therefore|hence/.test(text)) ? 1 : 0.6;
  const score = Math.round(((0.45 * keywordScore) + (0.35 * lengthScore) + (0.20 * coherenceScore)) * 100);
  const feedback = [];
  if (words.length < 20) feedback.push('Short answer — add more detail.');
  if (keywordScore < 0.5 && q.expectedKeywords) feedback.push('Mention points like: ' + q.expectedKeywords.join(', '));
  if (!/[.!?]/.test(answerText)) feedback.push('Finish with a result/outcome sentence.');
  if (!feedback.length) feedback.push('Good answer.');
  return { score, feedback: feedback.join(' '), details: { length: words.length, keywordMatches: matches } };
}

// optional OpenAI evaluation (if OPENAI_API_KEY set). Fallback to rule-based.
async function aiEvaluateOpenAI(q, answerText) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) return null;
  const prompt = `You are an interviewer scoring a candidate.
Question: ${q.title}
Expected keywords: ${q.expectedKeywords ? q.expectedKeywords.join(',') : ''}
Answer: ${answerText}

Return a JSON: { "score": 0-100, "feedback": "short text", "highlights": "short" }`;
  try {
    const resp = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${key}` },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{role:'user', content: prompt}], max_tokens: 300 })
    });
    const data = await resp.json();
    const text = data?.choices?.[0]?.message?.content || '';
    const match = text.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    return JSON.parse(text);
  } catch (e) {
    console.error('OpenAI eval failed', e);
    return null;
  }
}

// evaluate endpoint (open + mcq)
app.post('/api/evaluate', async (req, res) => {
  const { questionId, answer, token } = req.body || {};
  const q = questions.find(x => x.id === questionId) || mcqs.find(x => x.id === questionId);
  if (!q) return res.status(400).json({ error: 'question not found' });

  if (q.type === 'mcq') {
    const correct = (typeof q.answerIndex === 'number') && (q.answerIndex === answer);
    const score = correct ? 100 : 0;
    const result = { score, feedback: correct ? 'Correct' : 'Incorrect', details: {} };
    interviews.push({ token, questionId, answer, result, when: Date.now() });
    return res.json(result);
  }

  // open question: try OpenAI, else rule-based
  let aiRes = null;
  try { aiRes = await aiEvaluateOpenAI(q, answer); } catch(e) { aiRes = null; }
  let result;
  if (aiRes && typeof aiRes.score === 'number') {
    result = { score: aiRes.score, feedback: aiRes.feedback || '', details: aiRes.highlights || {} };
  } else {
    result = ruleBasedEvaluate(q, answer);
  }
  interviews.push({ token, questionId, answer, result, when: Date.now() });
  res.json(result);
});

// resume upload
app.post('/api/uploadResume', upload.single('resume'), async (req, res) => {
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'file required' });
  const ext = path.extname(file.originalname).toLowerCase();
  let text = '';
  try {
    if (ext === '.pdf') {
      const data = fs.readFileSync(file.path);
      const parsed = await pdfParse(data);
      text = parsed.text;
    } else {
      text = fs.readFileSync(file.path, 'utf8');
    }
    const allKeywords = Array.from(new Set(questions.flatMap(q => q.expectedKeywords || [])));
    const lower = text.toLowerCase();
    const matches = allKeywords.filter(k => lower.includes(k.toLowerCase()));
    const score = Math.round((matches.length / Math.max(1, allKeywords.length)) * 100);
    res.json({ textSnippet: text.slice(0, 1000), matches, score });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'failed to parse resume' });
  } finally {
    try { fs.unlinkSync(file.path); } catch (e) {}
  }
});

app.listen(port, () => {
  console.log(`Interview Agent server running at http://localhost:${port}`);
});
