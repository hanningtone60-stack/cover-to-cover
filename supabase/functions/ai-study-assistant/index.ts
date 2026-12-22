// Supabase Edge Function: ai-study-assistant
// Fast, secure server-side AI study assistant proxy for Cover to Cover.
// Supports interactive quizzes, low-latency Gemini/OpenAI calls, and AI-assisted outline extraction.

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function json(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

const SYSTEM_PROMPT = [
  'You are the Cover to Cover AI Study Assistant, a clear, supportive medical and scientific tutor.',
  'Help students understand concepts deeply and efficiently.',
  'Guidelines:',
  '- Break down complex concepts step-by-step using clear headings and concise bullet points.',
  '- Define unfamiliar terminology in plain language alongside scientific precision.',
  '- When summarizing study material, highlight mechanisms, cause-and-effect links, and high-yield takeaways.',
  '- If document context is provided, ground your answer in that excerpt and distinguish document content vs general science.',
  '- Keep clinical explanations educational (you are a study tutor, not clinical advice).'
].join('\n');

const QUIZ_INSTRUCTION = [
  'INTERACTIVE QUIZ MODE:',
  'The user wants to be quizzed. Do NOT reveal answers before the user selects an option.',
  'Respond with a brief encouraging intro sentence followed immediately by a fenced JSON block tagged ```ctc-quiz containing 3 to 5 questions.',
  'Schema:',
  '```ctc-quiz',
  '{',
  '  "title": "Short quiz title",',
  '  "questions": [',
  '    {',
  '      "type": "mcq",',
  '      "question": "Clear question stem",',
  '      "options": ["Option A", "Option B", "Option C", "Option D"],',
  '      "correctIndex": 0,',
  '      "explanation": "Concise explanation of why the correct answer is right and why key distractors are wrong."',
  '    }',
  '  ]',
  '}',
  '```',
  'You may include a mix of "mcq" (4 options) and "tf" (2 options: ["True", "False"]) questions.',
  'IMPORTANT: Never print the answer key outside the JSON block. Output valid JSON inside ```ctc-quiz.'
].join('\n');

const OUTLINE_INSTRUCTION = [
  'LECTURE OUTLINE EXTRACTION MODE:',
  'Analyze the provided syllabus / lecture outline text and return ONLY a single valid JSON object (no markdown fences if avoidable, or ```json ... ```).',
  'Extract:',
  '- "semester": string (empty string if not mentioned)',
  '- "docTitle": string (empty string if not obvious)',
  '- "units": array of { "name": string, "topics": array of { "name": string, "subtopics": string[], "objectives": string[], "note": string } }',
  'CRITICAL RULES:',
  '1. Preserve the original unit/topic/subtopic hierarchy and prevent duplicate topics within the same unit.',
  '2. NEVER invent, fabricate, or pad missing lecture notes! Populate "note" ONLY with actual lecture content, definitions, or explanations explicitly present in the source text for that topic. If the outline only lists topic titles/subtopics without lecture notes, set "note" to "".',
  '3. Populate "objectives" only if learning objectives/outcomes are explicitly stated in the source text.',
  '4. Exclude boilerplate admin policies (grading rubrics, office hours, plagiarism, attendance) unless they are study topics.'
].join('\n');

interface ChatMsg {
  role: 'user' | 'assistant';
  content: string;
}

function isQuizIntent(mode: string, messages: ChatMsg[]): boolean {
  if (mode === 'quiz') return true;
  const last = messages[messages.length - 1]?.content || '';
  return /\b(quiz\s*me|test\s*me|multiple[\s-]choice|practice\s*questions?|mcq|flashcard\s*quiz)\b/i.test(last);
}

function buildUserContextPrompt(ctx: Record<string, unknown>, mode: string): string {
  const lines: string[] = [];
  if (ctx.unitName) lines.push(`Study Unit: ${String(ctx.unitName).slice(0, 120)}`);
  if (ctx.topicName) lines.push(`Topic: ${String(ctx.topicName).slice(0, 160)}`);
  if (ctx.docTitle) lines.push(`Document: ${String(ctx.docTitle).slice(0, 200)}`);
  if (ctx.docFormat) lines.push(`Format: ${String(ctx.docFormat).slice(0, 40)}`);
  if (ctx.pageLabel) lines.push(`Current Position: ${String(ctx.pageLabel).slice(0, 60)}`);
  if (mode && mode !== 'chat') lines.push(`Requested Study Mode: ${mode}`);
  const sharedText = typeof ctx.sharedText === 'string' ? ctx.sharedText.trim().slice(0, 14000) : '';
  if (sharedText) {
    lines.push('--- User-Selected Document Excerpt ---', sharedText, '--- End Excerpt ---');
  }
  return lines.join('\n');
}

async function callGemini(apiKey: string, model: string, systemPrompt: string, messages: ChatMsg[], maxTokens: number, disableThinking: boolean) {
  const contents = messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }]
  }));
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const generationConfig: Record<string, unknown> = {
    temperature: 0.35,
    maxOutputTokens: maxTokens
  };
  if (disableThinking && /gemini-2\.5/i.test(model)) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }
  const makeReq = async (cfg: Record<string, unknown>) => fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig: cfg
    })
  });

  let res = await makeReq(generationConfig);
  let data = await res.json().catch(() => ({}));
  if (!res.ok && generationConfig.thinkingConfig) {
    // Fallback cleanly if model rejects thinkingConfig
    delete generationConfig.thinkingConfig;
    res = await makeReq(generationConfig);
    data = await res.json().catch(() => ({}));
  }
  if (!res.ok) {
    const msg = data?.error?.message || `AI provider error (${res.status})`;
    throw new Error(msg);
  }
  const text = (data?.candidates?.[0]?.content?.parts || [])
    .map((p: { text?: string }) => p.text || '')
    .join('')
    .trim();
  if (!text) throw new Error('AI provider returned an empty response.');
  return text;
}

async function callOpenAiCompatible(apiKey: string, baseUrl: string, model: string, systemPrompt: string, messages: ChatMsg[], maxTokens: number) {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const res = await fetch(`${cleanBase}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      temperature: 0.35,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: systemPrompt },
        ...messages.map((m) => ({ role: m.role, content: m.content }))
      ]
    })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data?.error?.message || `AI provider error (${res.status})`;
    throw new Error(msg);
  }
  const text = String(data?.choices?.[0]?.message?.content || '').trim();
  if (!text) throw new Error('AI provider returned an empty response.');
  return text;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json(405, { ok: false, error: 'Method not allowed' });

  try {
    const geminiKey = (Deno.env.get('GEMINI_API_KEY') || '').trim();
    const openAiKey = (Deno.env.get('OPENAI_API_KEY') || '').trim();
    const preferredProvider = (Deno.env.get('AI_PROVIDER') || '').trim().toLowerCase();

    if (!geminiKey && !openAiKey) {
      return json(503, {
        ok: false,
        code: 'AI_NOT_CONFIGURED',
        error: 'AI study assistant is not configured on the server yet.'
      });
    }

    const body = await req.json();
    const mode = String(body.mode || 'chat').trim().slice(0, 32);
    const context = body.context && typeof body.context === 'object' ? (body.context as Record<string, unknown>) : {};
    const rawMsgs = Array.isArray(body.messages) ? body.messages : [];
    const messages: ChatMsg[] = rawMsgs
      .slice(-10)
      .map((m: { role?: unknown; content?: unknown }) => ({
        role: m?.role === 'assistant' ? 'assistant' : 'user',
        content: String(m?.content || '').trim().slice(0, 8000)
      }))
      .filter((m: ChatMsg) => m.content.length > 0);

    if (!messages.length) {
      return json(400, { ok: false, error: 'Please enter a study question or prompt.' });
    }

    const quizMode = mode !== 'extract-outline' && isQuizIntent(mode, messages);
    const ctxBlock = buildUserContextPrompt(context, mode);

    let fullSystemPrompt = SYSTEM_PROMPT;
    let maxTokens = 1400;
    if (mode === 'extract-outline') {
      fullSystemPrompt = OUTLINE_INSTRUCTION;
      maxTokens = 3200;
    } else {
      if (quizMode) {
        fullSystemPrompt += '\n\n' + QUIZ_INSTRUCTION;
        maxTokens = 2000;
      }
      if (ctxBlock) {
        fullSystemPrompt += '\n\nCurrent Study Context:\n' + ctxBlock;
      }
    }

    let reply = '';
    let providerUsed = '';
    if ((preferredProvider === 'openai' && openAiKey) || (!geminiKey && openAiKey)) {
      const model = (Deno.env.get('OPENAI_MODEL') || 'gpt-4o-mini').trim();
      const baseUrl = (Deno.env.get('OPENAI_BASE_URL') || 'https://api.openai.com/v1').trim();
      reply = await callOpenAiCompatible(openAiKey, baseUrl, model, fullSystemPrompt, messages, maxTokens);
      providerUsed = 'openai';
    } else {
      const model = (Deno.env.get('GEMINI_MODEL') || 'gemini-2.5-flash').trim();
      reply = await callGemini(geminiKey, model, fullSystemPrompt, messages, maxTokens, true);
      providerUsed = 'gemini';
    }

    return json(200, { ok: true, reply, provider: providerUsed, mode: quizMode ? 'quiz' : mode });
  } catch (err) {
    return json(502, {
      ok: false,
      error: err instanceof Error ? err.message : 'AI study assistant request failed.'
    });
  }
});
