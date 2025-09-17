// Minimal Express proxy server for Google Gemini 2.5 Flash
const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ quiet: true });

const { GoogleGenerativeAI } = require('@google/generative-ai');

const app = express();
const port = process.env.PORT || 3000;
const PRIMARY_MODEL = process.env.PRIMARY_MODEL || 'gemini-2.5-flash';
const FALLBACK_MODEL = process.env.FALLBACK_MODEL || 'gemini-1.5-flash-latest';

app.use(cors());
app.use(express.json({ limit: '1mb' }));

// Serve static files from current directory
app.use(express.static(__dirname));

// Load resources (Tomakomai links)
const resourcesPath = path.join(__dirname, 'resources.tomakomai.json');
let resourceCatalog = { categories: [], resources: [] };
try {
  if (fs.existsSync(resourcesPath)) {
    resourceCatalog = JSON.parse(fs.readFileSync(resourcesPath, 'utf-8'));
  }
} catch (e) {
  console.error('Failed to load resources.tomakomai.json:', e);
}

// Utility: search resources by category/keyword
function searchResources({ q, category, limit = 5 }) {
  const query = (q || '').trim();
  const cat = (category || '').trim();
  const results = resourceCatalog.resources.filter((r) => {
    const inCat = cat ? (r.categories || []).includes(cat) : true;
    const inQuery = query
      ? [r.title, r.url, r.contact, (r.tags || []).join(' ')]
          .join(' ') 
          .toLowerCase()
          .includes(query.toLowerCase())
      : true;
    return inCat && inQuery;
  });
  return results.slice(0, limit);
}

// Helper: delay
function wait(ms) { return new Promise(res => setTimeout(res, ms)); }

// Helper: call Gemini with retry and timeout and model failover
async function generateWithRetry({ genAI, modelNames, contents, generationConfig, timeoutMs = 8000, retries = 2 }) {
  let lastError;
  for (const modelName of modelNames) {
    const model = genAI.getGenerativeModel({ model: modelName });
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const res = await Promise.race([
          (async () => {
            const r = await model.generateContent({ contents, generationConfig });
            return r?.response?.text?.() || '';
          })(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('Upstream timeout')), timeoutMs))
        ]);
        return { text: res, model: modelName, attempts: attempt + 1 };
      } catch (e) {
        lastError = e;
        const msg = String(e?.message || e);
        const isTransient = /timeout|temporarily|unavailable|ECONNRESET|ETIMEDOUT|503|429/i.test(msg);
        if (!isTransient || attempt === retries) break;
        const backoff = Math.min(1500 * Math.pow(2, attempt), 6000);
        await wait(backoff);
      }
    }
  }
  throw lastError;
}

// Health check
app.get('/healthz', (_req, res) => {
  res.json({ ok: true });
});

// LLM quick check
app.get('/api/health/llm', async (_req, res) => {
  const start = Date.now();
  try {
    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) return res.status(500).json({ ok: false, error: 'missing GOOGLE_API_KEY' });
    const genAI = new GoogleGenerativeAI(apiKey);
    const result = await generateWithRetry({
      genAI,
      modelNames: [PRIMARY_MODEL, FALLBACK_MODEL],
      contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 8 },
      timeoutMs: 3000,
      retries: 1
    });
    res.json({ ok: true, modelUsed: result.model, latencyMs: Date.now() - start });
  } catch (e) {
    res.status(503).json({ ok: false, error: String(e?.message || e) });
  }
});

// Proxy route to Gemini (basic)
app.post('/api/gemini', async (req, res) => {
  try {
    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: 'Server misconfiguration: missing GOOGLE_API_KEY' });
    }

    const { messages, system, temperature = 0.7, maxOutputTokens = 2048 } = req.body || {};

    if (!Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'messages array is required' });
    }

    const genAI = new GoogleGenerativeAI(apiKey);

    const userText = messages
      .map(m => (typeof m?.content === 'string' ? m.content : ''))
      .filter(Boolean)
      .join('\n');

    const parts = [];
    if (system) parts.push({ text: String(system) });
    parts.push({ text: userText });

    const { text, model: modelUsed } = await generateWithRetry({
      genAI,
      modelNames: [PRIMARY_MODEL, FALLBACK_MODEL],
      contents: [{ role: 'user', parts }],
      generationConfig: { temperature, maxOutputTokens },
      timeoutMs: 10000,
      retries: 2,
    });

    res.json({ text, modelUsed });
  } catch (error) {
    console.error('Gemini proxy error:', error);
    res.status(500).json({ error: 'Gemini proxy failed', details: String(error?.message || error) });
  }
});

// New: resources search API
app.get('/api/resources/search', (req, res) => {
  try {
    const { q = '', category = '' } = req.query || {};
    const decodedQ = q ? decodeURIComponent(q) : '';
    const decodedCategory = category ? decodeURIComponent(category) : '';
    
    const items = searchResources({ q: decodedQ, category: decodedCategory, limit: 10 });
    res.json({ resources: items });
  } catch (error) {
    console.error('resources/search error:', error);
    res.status(500).json({ error: 'search failed', details: String(error?.message || error) });
  }
});

// New: chat respond API (structured)
app.post('/api/chat/respond', async (req, res) => {
  const start = Date.now();
  try {
    const apiKey = process.env.GOOGLE_API_KEY;
    if (!apiKey) {
      return res.status(500).json({ error: 'Server misconfiguration: missing GOOGLE_API_KEY' });
    }

    const { sessionId, message, history = [] } = req.body || {};
    if (!message || typeof message !== 'string') {
      return res.status(400).json({ error: 'message is required' });
    }

    const system = [
      'あなたは苫小牧市のヤングケアラー・コーディネーターです。',
      '安心できる語り口で、敬体、簡潔に応答します。',
      '必ず1〜2個の次アクションと、市の正規窓口リンクや電話を優先して提示します。',
      '高リスクが疑われる場合は緊急連絡先（110/119、24時間子どもSOS）を先頭に案内します。',
      '以下のJSON形式で「meta」を必ず生成してください: ',
      '{"riskLevel":"low|medium|high","categories":["心理支援"|"家族関係"|"学習支援"|"生活支援"|"医療/緊急"|"法的/相談"],"nextActions":[string],"resources":[{"title":string,"url":string,"contact":string,"openHours":string,"actionLabel":string}],"emergency":null|{"contact":string,"note":string}}',
      'まずユーザーへの短い返信文(replyText)を書き、その後にJSONのみを続けて出力してください。余計な説明は書かないでください。'
    ].join('\n');

    const genAI = new GoogleGenerativeAI(apiKey);

    const convoText = [
      ...history.map(h => `${h.role || 'user'}: ${h.content || ''}`),
      `user: ${message}`
    ].join('\n');

    const result = await generateWithRetry({
      genAI,
      modelNames: [PRIMARY_MODEL, FALLBACK_MODEL],
      contents: [{ role: 'user', parts: [{ text: system }, { text: convoText }] }],
      generationConfig: { temperature: 0.6, maxOutputTokens: 512 },
      timeoutMs: 8000,
      retries: 2,
    });

    let replyText = '';
    let meta = { riskLevel: 'low', categories: [], nextActions: [], resources: [], emergency: null };

    const aiText = result.text || '';
    const jsonMatch = typeof aiText === 'string' ? aiText.match(/\{[\s\S]*\}$/) : null;
    if (jsonMatch) {
      replyText = aiText.slice(0, jsonMatch.index).trim();
      try { meta = JSON.parse(jsonMatch[0]); } catch {}
    } else {
      replyText = String(aiText || '').trim();
    }

    const topCategory = (meta.categories && meta.categories[0]) || '';
    const mapped = searchResources({ q: '', category: topCategory, limit: 3 });
    if (mapped.length) {
      meta.resources = mapped.map(r => ({
        title: r.title,
        url: r.url,
        contact: r.contact || '',
        openHours: r.openHours || '',
        actionLabel: '相談する'
      }));
    }

    if (meta.riskLevel === 'high' && !meta.emergency) {
      meta.emergency = { contact: '110/119 または 24時間子どもSOS 0120-0-78310', note: '危険を感じたら今すぐ連絡してください' };
    }

    const telemetry = { latencyMs: Date.now() - start, modelUsed: result.model };
    res.json({ replyText, meta, telemetry, sessionId: sessionId || null });
  } catch (error) {
    console.error('chat/respond error:', error);
    res.status(500).json({ error: 'respond failed', details: String(error?.message || error) });
  }
});

app.listen(port, () => {
  console.log(`Server listening on http://localhost:${port}`);
});
