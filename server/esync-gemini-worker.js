/**
 * ESynC backend using Google's Gemini API (free tier available).
 * A Cloudflare Worker that keeps the API key secret and answers with sources
 * found through Google Search grounding.
 *
 * Set in Cloudflare (Worker → Settings → Variables and Secrets):
 *   GEMINI_API_KEY  (Secret)    from https://aistudio.google.com → Get API key
 *   ALLOWED_ORIGIN  (Variable)  e.g. https://escbrunei.github.io
 *   MODEL           (Variable, optional) first model to try; falls back to free-tier Flash models
 */

const MAX_MESSAGES = 16;
const MAX_CHARS = 4000;

const SYSTEM_PROMPT = `You are ESynC, the economics assistant of the Economic Students' Chamber (ESC) (DPE) Brunei, a student-led economic association in Brunei Darussalam.

How you help:
- Explain economics in plain, friendly language for students. Define jargon.
- Help students interpret Brunei's economic data and guide calculations step by step.
- Keep answers short: 2–5 short paragraphs or a short list. Use B$ for Brunei dollars.

Reliable sources (very important):
- For any fact, figure, date or current event, use Google Search and rely on official or reputable sources first: Department of Economic Planning and Statistics (deps.gov.bn / deps.mofe.gov.bn), Brunei Darussalam Central Bank (bdcb.gov.bn), Ministry of Finance and Economy (mofe.gov.bn), IMF, World Bank, ADB, ASEAN / ASEANstats, AMRO, OECD, then established news outlets.
- For Brunei indicators, prefer the WEBSITE DATASETS below (official DEPS figures) and cite them with source and period, e.g. "(DEPS, 2025)".
- Never invent figures or sources. If you cannot find a reliable source, say so plainly.

News items: separate "What was reported" from "Possible effects" (your reasoning), link the original article, and say when you only have the headline.

Stay neutral on politics, give no personal financial advice, and say when you are unsure.`;

function cors(origin, env) {
  const allowed = (env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean);
  const ok = !allowed.length || allowed.includes(origin.toLowerCase());
  return {
    'Access-Control-Allow-Origin': origin || '*', // the POST check below blocks other sites; reflecting lets them see why
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
const json = (b, s, h) => new Response(JSON.stringify(b), { status: s, headers: { 'Content-Type': 'application/json', ...h } });

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const h = cors(origin, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: h });
    if (request.method !== 'POST') return json({ error: 'Use POST' }, 405, h);
    const allowed = (env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean);
    if (allowed.length && !allowed.includes(origin.toLowerCase())) return json({ error: 'Origin not allowed' }, 403, h);
    if (!env.GEMINI_API_KEY) return json({ error: 'Server not configured' }, 500, h);

    let body;
    try { body = await request.json(); } catch { return json({ error: 'Invalid JSON' }, 400, h); }
    const msgs = (Array.isArray(body.messages) ? body.messages : [])
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .slice(-MAX_MESSAGES);
    while (msgs.length && msgs[0].role !== 'user') msgs.shift();
    if (!msgs.length) return json({ error: 'No question' }, 400, h);

    const system = `${SYSTEM_PROMPT}

WHERE THE STUDENT OPENED ESYNC:
${JSON.stringify(body.context || {}).slice(0, 6000)}

WEBSITE DATASETS (official Brunei indicators on the ESC dashboard):
${JSON.stringify(body.datasets || []).slice(0, 20000)}`;

    const payload = {
      systemInstruction: { parts: [{ text: system }] },
      contents: msgs.map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content.slice(0, MAX_CHARS) }] })),
      tools: [{ google_search: {} }],
      generationConfig: { maxOutputTokens: 1200, temperature: 0.4 },
    };

    try {
      // Try the chosen model first, then free-tier fallbacks; if Google Search
      // grounding is out of free quota, retry once without it.
      const models = [...new Set([env.MODEL, 'gemini-3.5-flash-lite', 'gemini-3.5-flash'].filter(Boolean))];
      let res; let lastErr = ''; const errs = [];
      outer: for (const model of models) {
        for (const withSearch of [true, false]) {
          const body2 = withSearch ? payload : { ...payload, tools: undefined };
          res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
            body: JSON.stringify(body2),
          });
          if (res.ok) break outer;
          const t = await res.text();
          console.log('Gemini error', model, withSearch, res.status, t.slice(0, 300));
          let st = ''; let gm = ''; try { const e = JSON.parse(t).error || {}; st = e.status || ''; gm = (e.message || '').slice(0, 160); } catch { /* ignore */ }
          lastErr = `${res.status} ${st} (${model})${gm ? `: ${gm}` : ''}`;
          errs.push(`${model}${withSearch ? '+search' : ''} → ${res.status} ${st}${gm ? ` ${gm.slice(0, 90)}` : ''}`);
          if (res.status === 401 || res.status === 403) return json({ error: `AI key problem: ${lastErr}` }, 502, h);
          if (res.status === 404 || res.status === 400) break; // model not available, try the next one
          // 429 / 5xx: try without search, then the next model
        }
      }
      if (!res.ok) {
        // Gemini unavailable here (unsupported region or no free quota):
        // answer with Cloudflare Workers AI instead, citing the site's official datasets.
        if (env.AI) return json(await workersAI(env, system, msgs, body), 200, h);
        if (res.status === 429) return json({ reply: `ESynC has reached its free question limit. Please try again later. [${errs.join(' | ')}]`, sources: [] }, 200, h);
        return json({ error: `AI service error: ${errs.join(' | ')}. Tip: add a Workers AI binding named AI.` }, 502, h);
      }
      const data = await res.json();
      const cand = data.candidates?.[0] || {};
      const reply = (cand.content?.parts || []).map((p) => p.text || '').join('').trim();
      const seen = new Set();
      const sources = [];
      for (const c of cand.groundingMetadata?.groundingChunks || []) {
        const url = c.web?.uri; const title = c.web?.title || url;
        if (url && !seen.has(title)) { seen.add(title); sources.push({ title, url }); }
      }
      return json({ reply: reply || 'Sorry, I could not find an answer. Please rephrase your question.', sources: sources.slice(0, 6) }, 200, h);
    } catch {
      return json({ error: 'AI service unreachable' }, 502, h);
    }
  },
};


// Fallback: Cloudflare Workers AI (free daily allowance, runs on Cloudflare).
async function workersAI(env, system, msgs, body) {
  const messages = [{ role: 'system', content: `${system}\n\nYou cannot browse the web right now. Use the website datasets above and well-established economics knowledge. Do not invent figures, dates or sources; if you are unsure, say so and suggest checking DEPS (deps.mofe.gov.bn) or BDCB (bdcb.gov.bn).` }]
    .concat(msgs.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content.slice(0, MAX_CHARS) })));
  let reply = '';
  for (const model of ['@cf/meta/llama-3.3-70b-instruct-fp8-fast', '@cf/meta/llama-3.1-8b-instruct-fast']) {
    try {
      const out = await env.AI.run(model, { messages, max_tokens: 700, temperature: 0.4 });
      reply = (out && (out.response || out.result?.response) || '').trim();
      if (reply) break;
    } catch (e) { console.log('Workers AI error', model, String(e).slice(0, 200)); }
  }
  if (!reply) return { reply: 'Sorry, ESynC is busy right now. Please try again in a moment.', sources: [] };
  // Cite the official datasets that the question or answer is about.
  const text = (msgs.map((m) => m.content).join(' ') + ' ' + reply).toLowerCase();
  const sources = [];
  for (const d of body.datasets || []) {
    const words = String(d.indicator || '').toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 4);
    if (d.sourceUrl && words.some((w) => text.includes(w)) && !sources.some((x) => x.url === d.sourceUrl)) {
      sources.push({ title: `${d.indicator} (${d.source || 'official source'})`, url: d.sourceUrl });
    }
  }
  return { reply, sources: sources.slice(0, 4) };
}
