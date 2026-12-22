/* Cover to Cover — AI Tutor Client Module (Multi-Conversation History, Interactive Quizzes & Sync) */
(function (global) {
  'use strict';

  const LEGACY_KEY = 'reading-tracker.ai-chats.v1';
  const STORE_KEY = 'reading-tracker.ai-chats.v2';
  const MAX_CONVS = 60;
  const MAX_MSGS_PER_CONV = 50;

  function makeId(prefix = 'c-') {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return prefix + crypto.randomUUID();
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  function escHtml(s) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[c]));
  }

  function extractQuizFromReply(raw) {
    const src = String(raw || '');
    const m = /```(?:ctc-quiz|json)\s*([\s\S]*?)```/i.exec(src);
    let candidate = m ? m[1].trim() : '';
    if (!candidate && src.trim().startsWith('{') && src.includes('"questions"')) {
      candidate = src.trim();
    }
    let quiz = null;
    if (candidate) {
      try {
        const parsed = JSON.parse(candidate);
        if (parsed && Array.isArray(parsed.questions) && parsed.questions.length) {
          const questions = parsed.questions
            .filter((q) => q && (q.question || q.prompt) && Array.isArray(q.options) && q.options.length >= 2)
            .map((q, idx) => ({
              id: 'q-' + idx,
              type: q.type === 'tf' ? 'tf' : 'mcq',
              question: String(q.question || q.prompt).trim(),
              options: q.options.map((o) => String(o).trim()),
              correctIndex: Math.max(0, Math.min(q.options.length - 1, Number(q.correctIndex) || 0)),
              explanation: String(q.explanation || q.whyCorrect || '').trim(),
              distractorExplanations: Array.isArray(q.distractorExplanations)
                ? q.distractorExplanations.map((d) => String(d || '').trim())
                : (q.distractorExplanations && typeof q.distractorExplanations === 'object' ? q.distractorExplanations : null),
              selectedIndex: null
            }));
          if (questions.length) {
            quiz = {
              title: String(parsed.title || 'Practice Quiz').trim(),
              currentIndex: 0,
              questions
            };
          }
        }
      } catch (e) {}
    }
    const displayText = quiz && m
      ? src.replace(m[0], '').trim()
      : (quiz && !m ? '' : src);
    return { quiz, displayText };
  }

  function formatReplyHtml(raw) {
    const cleanRaw = String(raw || '').replace(/```(?:ctc-quiz)\s*[\s\S]*?```/gi, '').trim();
    if (!cleanRaw) return '';
    const lines = cleanRaw.replace(/\r\n/g, '\n').split('\n');
    const inline = (s) => {
      let h = escHtml(s);
      h = h.replace(/`([^`]+)`/g, '<code>$1</code>');
      h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      h = h.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      return h;
    };
    const out = [];
    let inList = false;
    let inCode = false;
    let codeBuf = [];
    const closeList = () => {
      if (inList) {
        out.push('</ul>');
        inList = false;
      }
    };
    for (const ln of lines) {
      const tr = ln.trim();
      if (tr.startsWith('```')) {
        closeList();
        if (inCode) {
          out.push(`<pre class="ai-code"><code>${escHtml(codeBuf.join('\n'))}</code></pre>`);
          codeBuf = [];
          inCode = false;
        } else {
          inCode = true;
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(ln);
        continue;
      }
      if (!tr) {
        closeList();
        continue;
      }
      const hm = /^#{1,4}\s+(.+)$/.exec(tr);
      if (hm) {
        closeList();
        out.push(`<div class="ai-h">${inline(hm[1])}</div>`);
        continue;
      }
      if (/^[-*•]\s+/.test(tr)) {
        if (!inList) {
          out.push('<ul>');
          inList = true;
        }
        out.push(`<li>${inline(tr.replace(/^[-*•]\s+/, ''))}</li>`);
        continue;
      }
      if (/^\d+[.)]\s+/.test(tr)) {
        if (!inList) {
          out.push('<ul>');
          inList = true;
        }
        out.push(`<li>${inline(tr)}</li>`);
        continue;
      }
      closeList();
      out.push(`<p>${inline(tr)}</p>`);
    }
    closeList();
    if (inCode && codeBuf.length) {
      out.push(`<pre class="ai-code"><code>${escHtml(codeBuf.join('\n'))}</code></pre>`);
    }
    return out.join('') || '<p></p>';
  }

  function migrateLegacyIfNeeded() {
    try {
      const existing = localStorage.getItem(STORE_KEY);
      if (existing) return;
      const legacyRaw = localStorage.getItem(LEGACY_KEY);
      if (!legacyRaw) return;
      const legacy = JSON.parse(legacyRaw);
      if (!legacy || typeof legacy !== 'object') return;
      const convs = {};
      for (const [fid, rec] of Object.entries(legacy)) {
        if (!rec || !Array.isArray(rec.messages) || !rec.messages.length) continue;
        const firstUser = rec.messages.find((m) => m && m.role === 'user');
        const id = makeId('conv-');
        convs[id] = {
          id,
          title: firstUser ? String(firstUser.content).slice(0, 48) : 'Study conversation',
          fileId: fid === '__general__' ? '' : fid,
          docName: '',
          unitId: '',
          createdAt: rec.updatedAt || Date.now(),
          updatedAt: rec.updatedAt || Date.now(),
          deletedAt: null,
          messages: rec.messages.slice(-MAX_MSGS_PER_CONV)
        };
      }
      localStorage.setItem(STORE_KEY, JSON.stringify(convs));
    } catch (e) {}
  }

  function readStore() {
    migrateLegacyIfNeeded();
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  function writeStore(map) {
    try {
      const entries = Object.entries(map || {});
      if (entries.length > MAX_CONVS) {
        entries.sort((a, b) => ((b[1] && b[1].updatedAt) || 0) - ((a[1] && a[1].updatedAt) || 0));
        map = Object.fromEntries(entries.slice(0, MAX_CONVS));
      }
      localStorage.setItem(STORE_KEY, JSON.stringify(map));
    } catch (e) {}
  }

  function listConversations(filterFileId) {
    const all = readStore();
    const list = Object.values(all).filter((c) => c && !c.deletedAt);
    if (filterFileId) {
      list.sort((a, b) => {
        const aMatch = a.fileId === filterFileId ? 1 : 0;
        const bMatch = b.fileId === filterFileId ? 1 : 0;
        if (aMatch !== bMatch) return bMatch - aMatch;
        return (b.updatedAt || 0) - (a.updatedAt || 0);
      });
    } else {
      list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    }
    return list;
  }

  function getConversation(convId) {
    if (!convId) return null;
    const all = readStore();
    const c = all[convId];
    return c && !c.deletedAt ? c : null;
  }

  function createConversation(opts) {
    const o = opts || {};
    const all = readStore();
    const id = makeId('conv-');
    const now = Date.now();
    const conv = {
      id,
      title: String(o.title || (o.docName ? `${o.docName.replace(/\.[^.]+$/, '').slice(0, 34)}` : 'New study chat')).trim(),
      fileId: String(o.fileId || ''),
      docName: String(o.docName || ''),
      unitId: String(o.unitId || ''),
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      messages: []
    };
    all[id] = conv;
    writeStore(all);
    return conv;
  }

  function getOrCreateForFile(fileId, docName, unitId) {
    const fid = String(fileId || '');
    const list = listConversations().filter((c) => (fid ? c.fileId === fid : !c.fileId));
    if (list.length) return list[0];
    return createConversation({ fileId: fid, docName, unitId });
  }

  function renameConversation(convId, newTitle) {
    const all = readStore();
    const c = all[convId];
    if (!c || c.deletedAt) return null;
    const clean = String(newTitle || '').trim().slice(0, 100);
    if (!clean) return c;
    c.title = clean;
    c.updatedAt = Date.now();
    writeStore(all);
    if (global.CtcSync && global.CtcSync.markDirty) global.CtcSync.markDirty('aiChats', convId);
    return c;
  }

  function deleteConversation(convId) {
    const all = readStore();
    if (!all[convId]) return;
    delete all[convId];
    writeStore(all);
    if (global.CtcSync && global.CtcSync.markDeleted) global.CtcSync.markDeleted('ai_conversations', convId);
  }

  function saveConversation(conv) {
    if (!conv || !conv.id) return;
    const all = readStore();
    all[conv.id] = {
      ...conv,
      messages: (Array.isArray(conv.messages) ? conv.messages : []).slice(-MAX_MSGS_PER_CONV),
      updatedAt: conv.updatedAt || Date.now()
    };
    writeStore(all);
    if (global.CtcSync && global.CtcSync.markDirty) global.CtcSync.markDirty('aiChats', conv.id);
  }

  function selectQuizAnswer(convId, msgId, qIdx, optionIdx) {
    const conv = getConversation(convId);
    if (!conv) return null;
    const msg = (conv.messages || []).find((m) => m.id === msgId);
    if (!msg || !msg.quiz || !Array.isArray(msg.quiz.questions) || !msg.quiz.questions[qIdx]) return null;
    if (msg.quiz.questions[qIdx].selectedIndex !== null && msg.quiz.questions[qIdx].selectedIndex !== undefined) {
      return conv;
    }
    msg.quiz.questions[qIdx].selectedIndex = optionIdx;
    msg.quiz.currentIndex = qIdx;
    conv.updatedAt = Date.now();
    saveConversation(conv);
    return conv;
  }

  function nextQuizQuestion(convId, msgId) {
    const conv = getConversation(convId);
    if (!conv) return null;
    const msg = (conv.messages || []).find((m) => m.id === msgId);
    if (!msg || !msg.quiz || !Array.isArray(msg.quiz.questions) || !msg.quiz.questions.length) return null;
    const curIdx = Number.isInteger(msg.quiz.currentIndex)
      ? msg.quiz.currentIndex
      : Math.max(0, msg.quiz.questions.findIndex((q) => q.selectedIndex === null || q.selectedIndex === undefined));
    msg.quiz.currentIndex = Math.min(msg.quiz.questions.length - 1, Math.max(0, curIdx) + 1);
    conv.updatedAt = Date.now();
    saveConversation(conv);
    return conv;
  }

  function resetQuiz(convId, msgId) {
    const conv = getConversation(convId);
    if (!conv) return null;
    const msg = (conv.messages || []).find((m) => m.id === msgId);
    if (!msg || !msg.quiz || !Array.isArray(msg.quiz.questions)) return null;
    msg.quiz.questions.forEach((q) => { q.selectedIndex = null; });
    msg.quiz.currentIndex = 0;
    conv.updatedAt = Date.now();
    saveConversation(conv);
    return conv;
  }

  function loadAllRaw() {
    return listConversations();
  }

  function mergeRemoteConversations(remoteRows, opts) {
    const all = (opts && opts.replace) ? {} : readStore();
    for (const rr of (remoteRows || [])) {
      if (!rr || !rr.id) continue;
      if (rr.deleted_at) {
        delete all[rr.id];
        continue;
      }
      const rMsgs = Array.isArray(rr.messages) ? rr.messages : [];
      const rUpd = rr.updated_at ? new Date(rr.updated_at).getTime() : Date.now();
      const ex = all[rr.id];
      if (!ex) {
        all[rr.id] = {
          id: rr.id,
          title: rr.title || 'Study conversation',
          fileId: rr.file_id || '',
          docName: '',
          unitId: rr.unit_id || '',
          createdAt: rUpd,
          updatedAt: rUpd,
          deletedAt: null,
          messages: rMsgs.slice(-MAX_MSGS_PER_CONV)
        };
      } else {
        const msgMap = new Map();
        for (const m of [...(ex.messages || []), ...rMsgs]) {
          if (m && m.id) msgMap.set(m.id, m);
        }
        const mergedMsgs = [...msgMap.values()].sort((a, b) => (a.at || 0) - (b.at || 0)).slice(-MAX_MSGS_PER_CONV);
        if (rUpd > (ex.updatedAt || 0) && rr.title) ex.title = rr.title;
        ex.messages = mergedMsgs;
        ex.updatedAt = Math.max(ex.updatedAt || 0, rUpd);
      }
    }
    writeStore(all);
  }

  // Legacy compatibility helpers
  function loadHistory(fileId) {
    const c = getOrCreateForFile(fileId);
    return c ? (c.messages || []) : [];
  }
  function clearHistory(convIdOrFileId) {
    const conv = getConversation(convIdOrFileId);
    if (conv) {
      deleteConversation(conv.id);
      return;
    }
    const list = listConversations().filter((c) => c.fileId === convIdOrFileId);
    list.forEach((c) => deleteConversation(c.id));
  }

  async function sendMessage(opts) {
    const prompt = String(opts.prompt || '').trim();
    const mode = String(opts.mode || 'chat');
    const context = opts.context || {};
    if (!prompt) throw new Error('Enter a question or choose a study action.');

    let conv = opts.convId ? getConversation(opts.convId) : null;
    if (!conv) {
      conv = createConversation({
        fileId: opts.fileId || '',
        docName: opts.docName || context.docTitle || '',
        unitId: opts.unitId || '',
        title: prompt.slice(0, 48)
      });
    }

    const prevMsgs = Array.isArray(conv.messages) ? conv.messages : [];
    const isFirstPrompt = prevMsgs.length === 0;
    const nextUserMsg = {
      id: makeId('m-'),
      role: 'user',
      content: prompt,
      mode,
      sharedChars: context.sharedText ? context.sharedText.length : 0,
      at: Date.now()
    };

    if (isFirstPrompt && (!conv.title || conv.title === 'New study chat' || (opts.docName && conv.title === opts.docName.replace(/\.[^.]+$/, '').slice(0, 34)))) {
      const prefix = context.docTitle ? context.docTitle.replace(/\.[^.]+$/, '').slice(0, 18) + ': ' : '';
      conv.title = (prefix + prompt).slice(0, 56);
    }

    conv.messages = [...prevMsgs, nextUserMsg].slice(-MAX_MSGS_PER_CONV);
    conv.updatedAt = Date.now();
    saveConversation(conv);
    if (typeof opts.onOptimistic === 'function') opts.onOptimistic(conv);

    const apiMessages = [
      ...prevMsgs.slice(-8).map((m) => ({ role: m.role, content: m.content })),
      { role: 'user', content: prompt }
    ];

    if (!global.CtcSync || typeof global.CtcSync.invokeAiAssistant !== 'function') {
      const err = new Error('AI Tutor connection is unavailable.');
      err.code = 'AI_NOT_CONFIGURED';
      throw err;
    }

    const res = await global.CtcSync.invokeAiAssistant({
      mode,
      context,
      messages: apiMessages
    }, { signal: opts.signal });

    const rawReply = String(res.reply || '').trim();
    const parsed = extractQuizFromReply(rawReply);

    const assistantMsg = {
      id: makeId('a-'),
      role: 'assistant',
      content: parsed.displayText || (parsed.quiz ? 'Here is a quick interactive quiz based on your study material:' : rawReply),
      ...(parsed.quiz ? { quiz: parsed.quiz } : {}),
      provider: res.provider || '',
      at: Date.now()
    };

    const latestConv = getConversation(conv.id) || conv;
    latestConv.messages = [...(latestConv.messages || []), assistantMsg].slice(-MAX_MSGS_PER_CONV);
    latestConv.updatedAt = Date.now();
    saveConversation(latestConv);
    return { conv: latestConv, history: latestConv.messages, reply: assistantMsg };
  }

  global.CtcAiAssistant = {
    listConversations,
    getConversation,
    createConversation,
    getOrCreateForFile,
    renameConversation,
    deleteConversation,
    selectQuizAnswer,
    nextQuizQuestion,
    resetQuiz,
    loadAllRaw,
    mergeRemoteConversations,
    loadHistory,
    clearHistory,
    sendMessage,
    formatReplyHtml,
    extractQuizFromReply
  };
})(window);
