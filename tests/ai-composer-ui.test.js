'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const rootDir = path.resolve(__dirname, '..');
const indexSrc = fs.readFileSync(path.join(rootDir, 'www', 'index.html'), 'utf8');

function section(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  const end = endMarker ? src.indexOf(endMarker, start + startMarker.length) : -1;
  return end >= 0 ? src.slice(start, end) : src.slice(start);
}

test('AI composer: unified flex shell with integrated mic/send icons and removed grid/oversized Send', () => {
  const formBlock = section(indexSrc, '<form class="ai-form" id="ai-form"', '</form>');
  assert.match(formBlock, /<button type="button" class="ai-mic-btn" id="ai-mic-btn" data-act="ai-voice-toggle"[^>]*aria-label="Speak your question"[^>]*aria-pressed="false"/);
  assert.match(formBlock, /<textarea id="ai-input" rows="1"/);
  assert.match(formBlock, /<button type="submit" class="mdl-btn-primary ai-send-btn" id="ai-send-btn" title="Send message" aria-label="Send message"><svg /);
  assert.equal((formBlock.match(/id="ai-mic-btn"/g) || []).length, 1);
  assert.equal((formBlock.match(/id="ai-input"/g) || []).length, 1);
  assert.equal((formBlock.match(/id="ai-send-btn"/g) || []).length, 1);
  assert.equal(/>Send\s*<\/button>/.test(formBlock), false, 'old standalone text Send button must be gone');
  assert.match(formBlock, /<svg[^>]*aria-hidden="true"[\s\S]*<\/svg>/);

  const formCss = section(indexSrc, '.ai-form{display:flex;', '.ai-form textarea{flex:1 1 auto;');
  assert.match(formCss, /align-items:flex-end/);
  assert.match(formCss, /gap:4px/);
  assert.match(formCss, /min-width:0/);
  assert.match(formCss, /padding:5px/);
  assert.match(formCss, /border-radius:28px/);
  assert.match(formCss, /border:1px solid var\(--line\)/);
  assert.match(formCss, /background:var\(--input-bg\)/);
  assert.match(formCss, /\.ai-form:focus-within\{border-color:var\(--focus-in\);background:var\(--input-focus\)/);
  assert.equal(indexSrc.includes('.ai-form{display:grid;grid-template-columns:minmax(0,1fr) auto'), false, 'broken 3-child 2-column grid must be removed');
  assert.equal(indexSrc.includes('.ai-form .btn.small,.ai-form .mdl-btn-primary{height:48px'), false, 'oversized 48px Send override must be removed');

  const taCss = section(indexSrc, '.ai-form textarea{flex:1 1 auto;', '.ai-form textarea:focus{');
  assert.match(taCss, /flex:1 1 auto/);
  assert.match(taCss, /min-width:0/);
  assert.match(taCss, /min-height:44px/);
  assert.match(taCss, /height:44px/);
  assert.match(taCss, /max-height:160px/);
  assert.match(taCss, /resize:none/);
  assert.match(taCss, /overflow-y:auto/);
  assert.match(taCss, /overflow-wrap:anywhere/);
  assert.match(taCss, /border:0/);
  assert.match(taCss, /background:transparent/);

  const controlsCss = section(indexSrc, '.ai-mic-btn,.ai-send-btn{', '.ai-voice-status{');
  assert.match(controlsCss, /width:44px;height:44px;min-width:44px;min-height:44px;padding:0;border-radius:50%/);
  assert.match(controlsCss, /\.ai-mic-btn\{border:1px solid transparent;background:transparent;color:var\(--muted\)\}/);
  assert.match(controlsCss, /\.ai-send-btn,\.ai-form \.ai-send-btn\{border:0;background:#0D9488;color:#FFFFFF/);
  assert.match(controlsCss, /\.ai-send-btn:disabled,\.ai-form \.ai-send-btn:disabled\{opacity:\.42/);
  assert.match(controlsCss, /\.ai-mic-btn:focus-visible,\.ai-send-btn:focus-visible\{outline:2px solid var\(--focus-in\)/);
  assert.match(controlsCss, /\.ai-mic-btn\.is-listening\{/);
  assert.match(controlsCss, /:root\[data-theme="parchment"\] \.ai-mic-btn\.is-listening\{/);
  assert.match(controlsCss, /@keyframes micPulse/);
});

test('AI composer: anchored layout, independent message scroll, safe-area, stacking and mobile rules', () => {
  const drawerCss = section(indexSrc, '.ai-drawer{position:fixed;', '.ai-shell{');
  assert.match(drawerCss, /top:var\(--vvt,0px\)/);
  assert.match(drawerCss, /height:var\(--vvh,100dvh\)/);
  assert.match(drawerCss, /max-width:100vw/);
  assert.match(drawerCss, /overflow-x:hidden/);
  assert.match(drawerCss, /grid-template-rows:auto auto minmax\(0,1fr\) auto/);
  assert.equal(drawerCss.includes('padding-bottom:env(safe-area-inset-bottom'), false, 'bottom safe area belongs inside the footer background');

  const bodyWrapCss = section(indexSrc, '.ai-body-wrap{', '.ai-msgs{');
  assert.match(bodyWrapCss, /min-height:0/);
  assert.match(bodyWrapCss, /min-width:0/);
  assert.match(bodyWrapCss, /overflow:hidden/);

  const msgsCss = section(indexSrc, '.ai-msgs{', '.ai-msgs-inner{');
  assert.match(msgsCss, /flex:1 1 auto/);
  assert.match(msgsCss, /min-height:0/);
  assert.match(msgsCss, /min-width:0/);
  assert.match(msgsCss, /overflow-y:auto/);
  assert.match(msgsCss, /overflow-x:hidden/);
  assert.match(msgsCss, /overscroll-behavior:contain/);

  const footCss = section(indexSrc, '.ai-foot{', '.ai-form{');
  assert.match(footCss, /position:relative;z-index:2/);
  assert.match(footCss, /padding:8px max\(14px,env\(safe-area-inset-right,0px\)\) calc\(8px \+ env\(safe-area-inset-bottom,0px\)\) max\(14px,env\(safe-area-inset-left,0px\)\)/);
  assert.match(footCss, /\.ai-foot-inner\{max-width:860px;width:100%;min-width:0;margin-inline:auto;display:grid;gap:6px\}/);

  const mobileCss = section(indexSrc, '@media(max-width:600px){\n  .ai-msgs{', '}\n}\n.onb-steps');
  assert.match(mobileCss, /\.ai-foot\{padding:8px max\(10px,env\(safe-area-inset-right,0px\)\)/);
  assert.match(mobileCss, /\.ai-form\{gap:2px;padding:5px;border-radius:26px\}/);
  assert.match(mobileCss, /\.ai-form textarea\{font-size:1rem;padding:10px 2px/);
  assert.match(indexSrc, /@media\(max-width:600px\)\{[\s\S]*?\.ai-form textarea\{font-size:1rem/, 'mobile input font-size must stay 16px to avoid iOS focus zoom');
});

test('AI composer: existing submit/Enter/Shift+Enter/quiz/voice handlers are preserved', () => {
  assert.match(indexSrc, /\$\('#ai-form'\)\.addEventListener\('submit',e=>\{e\.preventDefault\(\);submitAiPrompt\(\)\}\);/);
  assert.match(indexSrc, /\$\('#ai-input'\)\.addEventListener\('keydown',e=>\{if\(e\.key==='Enter'&&!e\.shiftKey\)\{e\.preventDefault\(\);submitAiPrompt\(\)\}\}\);/);
  assert.match(indexSrc, /'ai-voice-toggle':async\(\)=>\{if\(aiVoice&&aiVoice\.active\)stopAiVoice\(\);else await startAiVoice\(\)\}/);
  assert.match(indexSrc, /'ai-quick':b=>\{[\s\S]*?quiz:'Quiz me on this material with interactive multiple-choice questions\.'[\s\S]*?submitAiPrompt\(prompts\[mode\]\|\|prompts\.explain,mode\)/);
  assert.match(indexSrc, /if\(sendBtn\)sendBtn\.disabled=aiBusy\|\|isOff;/);
});

function makeInputHarness(viewportHeight, mobile) {
  const input = {
    value: '',
    scrollHeight: 44,
    style: { height: '', overflowY: '' }
  };
  const ctx = {
    $: (sel) => (sel === '#ai-input' ? input : null),
    window: {
      innerHeight: viewportHeight,
      visualViewport: viewportHeight == null ? null : { height: viewportHeight }
    },
    console
  };
  vm.createContext(ctx);
  const block = section(indexSrc, 'function autoResizeAiInput(){', 'const AI_SELECTION_MAX_CHARS=12000;');
  vm.runInContext(block, ctx, { filename: 'ai-auto-resize.js' });
  return { input, ctx, mobile };
}

test('AI composer: auto-resize clamps height for single-line, growing, capped, and keyboard-shrunk viewports', () => {
  const h = makeInputHarness(800);
  h.input.scrollHeight = 38;
  h.ctx.autoResizeAiInput();
  assert.equal(h.input.style.height, '44px');
  assert.equal(h.input.style.overflowY, 'hidden');

  h.input.scrollHeight = 102;
  h.ctx.autoResizeAiInput();
  assert.equal(h.input.style.height, '102px');
  assert.equal(h.input.style.overflowY, 'hidden');

  h.input.scrollHeight = 400;
  h.ctx.autoResizeAiInput();
  assert.equal(h.input.style.height, '160px', 'desktop cap is 160px');
  assert.equal(h.input.style.overflowY, 'auto');

  // Visual viewport shrink (mobile keyboard open / landscape) lowers the cap so composer never fills viewport.
  const small = makeInputHarness(300);
  small.input.scrollHeight = 260;
  small.ctx.autoResizeAiInput();
  assert.equal(small.input.style.height, '88px', 'floor is 88px on very short viewports');
  assert.equal(small.input.style.overflowY, 'auto');

  const keyboard = makeInputHarness(430);
  keyboard.input.scrollHeight = 260;
  keyboard.ctx.autoResizeAiInput();
  assert.equal(keyboard.input.style.height, '120px', '28% of visual viewport height');
  assert.equal(keyboard.input.style.overflowY, 'auto');

  // No visualViewport (older webview) falls back to window.innerHeight.
  const fallback = makeInputHarness(null);
  fallback.ctx.window.innerHeight = 700;
  fallback.input.scrollHeight = 300;
  fallback.ctx.autoResizeAiInput();
  assert.equal(fallback.input.style.height, '160px');
});

test('AI composer: viewport sync updates --vvh/--vvt and resizes input on visualViewport resize/scroll', () => {
  const vars = {};
  const drawer = { hidden: false, style: { setProperty: (k, v) => { vars[k] = v; } } };
  let resizeCalls = 0;
  const ctx = {
    $: (sel) => (sel === '#ai-drawer' ? drawer : null),
    window: { innerHeight: 800, visualViewport: { height: 422.4, offsetTop: 18.6 } },
    autoResizeAiInput: () => { resizeCalls++; },
    console
  };
  vm.createContext(ctx);
  const block = section(indexSrc, 'function updateAiViewportHeight(){', 'function toggleAiDrawer(');
  vm.runInContext(block, ctx, { filename: 'ai-viewport-sync.js' });

  ctx.updateAiViewportHeight();
  assert.equal(vars['--vvh'], '422px');
  assert.equal(vars['--vvt'], '19px');
  assert.equal(resizeCalls, 1);

  drawer.hidden = true;
  ctx.updateAiViewportHeight();
  assert.equal(resizeCalls, 1, 'hidden drawer is not updated');

  assert.match(indexSrc, /if\(window\.visualViewport\)window\.visualViewport\.addEventListener\('resize',scheduleAiViewportSync\);/);
  assert.match(indexSrc, /if\(window\.visualViewport\)window\.visualViewport\.addEventListener\('scroll',scheduleAiViewportSync,\{passive:true\}\);/);
  assert.match(indexSrc, /window\.addEventListener\('resize',scheduleAiViewportSync\);/);
  assert.match(indexSrc, /window\.addEventListener\('orientationchange',scheduleAiViewportSync\);/);
});
