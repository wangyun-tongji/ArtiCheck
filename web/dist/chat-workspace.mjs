import {sessionCapability} from './online-core.mjs';

const MAX_CONTEXT_BYTES = 100000;
const MAX_CONTEXT_MESSAGES = 56;
const encoder = new TextEncoder();

const SUGGESTIONS = [
 ['book', '解读论文方法', '请帮我梳理 Transformer 论文（Attention Is All You Need）的核心方法：自注意力是怎么计算的？相比 RNN 的优势在哪里？'],
 ['grid', '解释统计概念', 'p 值和置信区间有什么区别？审稿人说我的结果“显著但效应量很小”，我该怎么理解和回应？'],
 ['activity', '设计消融实验', '我的模型在图像分类任务上比基线高 1.2 个点，应该设计哪些消融实验来证明每个模块的贡献？'],
 ['edit', '润色学术摘要', '请帮我把这句摘要润色成更地道的学术英文：“本文提出了一种新的方法，效果很好，超过了很多基线。”'],
 ['refresh', '排查复现问题', '我复现一篇论文时指标比报告值低 3 个点，可能的原因有哪些？应该按什么顺序排查？'],
 ['shield', '组织审稿回复', '审稿人质疑我的数据集太小、结论不可靠，我该如何组织 rebuttal？请给我一个回复框架。']
];

function inline(s) {
 const codes = [];
 s = s.replace(/`([^`\n]+)`/g, (m, c) => { codes.push(c); return '\u0001' + (codes.length - 1) + '\u0001'; });
 s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
 s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
 s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
 s = s.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
 return s.replace(/\u0001(\d+)\u0001/g, (m, i) => '<code>' + codes[+i] + '</code>');
}

export function markdown(source, esc) {
 const fences = [];
 const text = String(source ?? '').replace(/```([^\n`]*)\n?([\s\S]*?)(?:```|$)/g, (m, lang, code) => {
  fences.push({ lang: lang.trim(), code });
  return '\u0002' + (fences.length - 1) + '\u0002';
 });
 const lines = text.split('\n');
 let html = '', i = 0, para = [];
 const flush = () => { if (para.length) { html += '<p>' + inline(esc(para.join('\n')).replace(/\n/g, '<br>')) + '</p>'; para = []; } };
 const listRe = /^\s*([-*+]|\d+[.)])\s+/;
 while (i < lines.length) {
  const line = lines[i];
  const fence = line.match(/^\u0002(\d+)\u0002\s*$/);
  if (fence) {
   flush();
   const f = fences[+fence[1]];
   html += '<div class="md-code"><div class="md-code-head"><span>' + esc(f.lang || 'code') + '</span><button type="button" class="md-copy" data-chat="copy-code" data-code="' + esc(f.code) + '">复制</button></div><pre><code>' + esc(f.code.replace(/\n$/, '')) + '</code></pre></div>';
   i++; continue;
  }
  if (/^\s*$/.test(line)) { flush(); i++; continue; }
  const heading = line.match(/^(#{1,4})\s+(.*)$/);
  if (heading) { flush(); const level = heading[1].length + 2; html += '<h' + level + ' class="md-h">' + inline(esc(heading[2])) + '</h' + level + '>'; i++; continue; }
  if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) { flush(); html += '<hr>'; i++; continue; }
  if (/^\s*>/.test(line)) {
   flush(); const buf = [];
   while (i < lines.length && /^\s*>/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
   html += '<blockquote>' + markdown(buf.join('\n'), esc) + '</blockquote>'; continue;
  }
  if (listRe.test(line)) {
   flush();
   const ordered = /^\s*\d+[.)]\s+/.test(line), items = [];
   while (i < lines.length && listRe.test(lines[i])) {
    items.push(lines[i].replace(listRe, '')); i++;
    while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !listRe.test(lines[i])) { items[items.length - 1] += '\n' + lines[i].trim(); i++; }
   }
   html += (ordered ? '<ol>' : '<ul>') + items.map(t => '<li>' + inline(esc(t).replace(/\n/g, '<br>')) + '</li>').join('') + (ordered ? '</ol>' : '</ul>');
   continue;
  }
  if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
   flush();
   const row = l => l.trim().replace(/^\||\|$/g, '').split('|').map(c => inline(esc(c.trim())));
   const head = row(line); i += 2; const rows = [];
   while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(row(lines[i])); i++; }
   html += '<div class="md-table-wrap"><table><thead><tr>' + head.map(c => '<th>' + c + '</th>').join('') + '</tr></thead><tbody>' + rows.map(r => '<tr>' + r.map(c => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
   continue;
  }
  para.push(line); i++;
 }
 flush();
 return html;
}

export class ChatWorkspace {
 constructor(h) {
  this.h = h;
  this.conversations = [];
  this.activeId = null;
  this.draft = '';
  this.busy = false;
  this.error = '';
  this.sideOpen = false;
  this.stickBottom = true;
  this.controller = null;
  this.userStop = false;
  this.reveal = null;
  this.busyStart = 0;
  this.storageKey = 'articheck:chat:v1:' + (h.accountId() || 'anon');
  this.load();
 }
 load() {
  try {
   const value = JSON.parse(localStorage.getItem(this.storageKey) || 'null');
   if (value && Array.isArray(value.conversations)) {
    this.conversations = value.conversations.filter(c => c && Array.isArray(c.messages)).slice(0, 50);
    this.activeId = this.conversations.some(c => c.id === value.activeId) ? value.activeId : (this.conversations[0]?.id || null);
   }
  } catch {}
 }
 save() {
  try { localStorage.setItem(this.storageKey, JSON.stringify({ conversations: this.conversations.slice(0, 50), activeId: this.activeId })); } catch {}
 }
 active() { return this.conversations.find(c => c.id === this.activeId) || null; }
 esc(v) { return this.h.esc(v); }
 icon(name) { return this.h.icon(name); }

 render() {
  const e = v => this.esc(v), conv = this.active();
  const list = this.conversations.map(c => `<div class="chat-conv ${c.id === this.activeId ? 'active' : ''}" role="button" tabindex="0" data-chat="select" data-id="${e(c.id)}" aria-current="${c.id === this.activeId}">
    ${this.icon('chat')}<span class="chat-conv-title">${e(c.title || '新对话')}</span>
    <button type="button" class="chat-conv-del" data-chat="delete" data-id="${e(c.id)}" aria-label="删除对话">${this.icon('trash')}</button>
   </div>`).join('');
  const side = `<aside class="chat-side ${this.sideOpen ? 'open' : ''}" aria-label="对话列表">
    <button type="button" class="btn primary chat-new" data-chat="new">${this.icon('plus')}新建对话</button>
    <div class="chat-conv-list">${list || '<p class="chat-side-empty">还没有对话记录。<br>提出第一个问题后会自动保存在此浏览器中。</p>'}</div>
    <p class="chat-side-note">对话仅保存在当前浏览器，不会上传云端归档。</p>
   </aside>`;
  const body = conv && conv.messages.length ? this.thread(conv) : this.welcome();
  const main = `<section class="chat-main">
    <div class="chat-main-head">
     <button type="button" class="icon-btn chat-side-toggle" data-chat="toggle-side" aria-label="打开对话列表">${this.icon('menu')}</button>
     <div class="chat-main-title"><strong>${e(conv?.title || '新的对话')}</strong><span class="chat-model-pill">${this.icon('bolt')}DeepSeek · deepseek-flash</span></div>
     ${conv && conv.messages.length ? `<button type="button" class="btn small" data-chat="export">${this.icon('download')}导出 Markdown</button>` : ''}
    </div>
    ${body}
    ${this.composer()}
   </section>`;
  return `<div class="chat-layout">${side}<button type="button" class="chat-side-scrim" data-chat="toggle-side" aria-label="关闭对话列表"></button>${main}</div>`;
 }
 welcome() {
  return `<div class="chat-thread chat-welcome" id="chat-thread">
   <div class="chat-hero">
    <img src="./mark.svg?v=3" alt="">
    <h2>文献问答</h2>
    <p>直接对话大模型：解读论文方法、解释概念公式、设计实验、润色学术写作。<br>回答由 DeepSeek 实时生成，重要结论请对照原文核实。</p>
   </div>
   <div class="chat-suggest-grid">${SUGGESTIONS.map(([icon, title, text]) => `<button type="button" class="chat-suggest" data-chat="suggest" data-text="${this.esc(text)}">${this.icon(icon)}<strong>${this.esc(title)}</strong><span>${this.esc(text)}</span></button>`).join('')}</div>
  </div>`;
 }
 thread(conv) {
  const e = v => this.esc(v);
  const lastAssistant = conv.messages.map(m => m.role).lastIndexOf('assistant');
  const rows = conv.messages.map((m, index) => {
   if (m.role === 'user') return `<article class="chat-msg user"><div class="chat-bubble">${e(m.content).replace(/\n/g, '<br>')}</div><span class="chat-avatar user-avatar" aria-hidden="true">我</span></article>`;
   if (m.cancelled) return `<article class="chat-msg assistant"><span class="chat-avatar bot-avatar" aria-hidden="true"><img src="./mark.svg?v=3" alt=""></span><div class="chat-msg-main"><p class="chat-cancelled">已停止生成。</p>${index === conv.messages.length - 1 && !this.busy ? `<div class="chat-msg-actions"><button type="button" class="btn small" data-chat="regen">${this.icon('refresh')}重新生成</button></div>` : ''}</div></article>`;
   const shown = this.reveal && this.reveal.convId === conv.id && this.reveal.index === index ? m.content.slice(0, this.reveal.shown) : m.content;
   const revealing = this.reveal && this.reveal.convId === conv.id && this.reveal.index === index;
   const meta = [];
   if (m.usage?.total_tokens) meta.push(m.usage.total_tokens + ' tokens');
   if (m.ts) meta.push(new Date(m.ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' }));
   return `<article class="chat-msg assistant">
    <span class="chat-avatar bot-avatar" aria-hidden="true"><img src="./mark.svg?v=3" alt=""></span>
    <div class="chat-msg-main">
     <div class="md chat-md" data-msg-body="${index}">${markdown(shown, e)}${revealing ? '<span class="chat-caret" aria-hidden="true"></span>' : ''}</div>
     ${!revealing ? `<div class="chat-msg-foot"><span class="chat-msg-meta">${e(meta.join(' · '))}</span><div class="chat-msg-actions"><button type="button" class="btn small" data-chat="copy-msg" data-index="${index}">${this.icon('copy')}复制</button>${index === lastAssistant && !this.busy ? `<button type="button" class="btn small" data-chat="regen">${this.icon('refresh')}重新生成</button>` : ''}</div></div>` : ''}
    </div>
   </article>`;
  }).join('');
  const thinking = this.busy ? `<article class="chat-msg assistant"><span class="chat-avatar bot-avatar" aria-hidden="true"><img src="./mark.svg?v=3" alt=""></span><div class="chat-msg-main"><div class="chat-thinking"><span class="chat-dots" aria-hidden="true"><i></i><i></i><i></i></span><span>正在思考 · <span id="chat-elapsed">0.0</span>s</span><button type="button" class="btn small" data-chat="stop">${this.icon('stop')}停止</button></div></div></article>` : '';
  const error = this.error ? `<div class="chat-error" role="alert">${this.icon('alert')}<span>${e(this.error)}</span><button type="button" class="btn small" data-chat="retry">${this.icon('refresh')}重试</button></div>` : '';
  return `<div class="chat-thread" id="chat-thread" aria-live="polite">${rows}${thinking}${error}</div>`;
 }
 composer() {
  const disabled = this.busy || this.reveal;
  return `<form class="chat-composer" id="chat-form">
   <div class="chat-input-wrap">
    <textarea id="chat-input" rows="1" maxlength="8000" placeholder="输入问题，Enter 发送，Shift+Enter 换行…" aria-label="输入问题">${this.esc(this.draft)}</textarea>
    <button type="submit" class="chat-send" id="chat-send" aria-label="发送" ${disabled && !this.busy ? 'disabled' : ''}>${this.icon(this.busy ? 'stop' : 'send')}</button>
   </div>
   <p class="chat-composer-note">模型回答仅供参考；涉及文献结论与数据请核对原文。${this.busy ? '正在生成回答，点击右侧按钮可停止。' : ''}</p>
  </form>`;
 }

 bind() {
  document.addEventListener('click', event => {
   const el = event.target.closest('[data-chat]');
   if (!el) return;
   const act = el.dataset.chat;
   if (act === 'select') { this.flushReveal(); this.activeId = el.dataset.id; this.error = ''; this.sideOpen = false; this.stickBottom = true; this.save(); this.h.render(); }
   else if (act === 'new') { this.flushReveal(); this.activeId = null; this.error = ''; this.draft = ''; this.sideOpen = false; this.stickBottom = true; this.save(); this.h.render(); document.getElementById('chat-input')?.focus(); }
   else if (act === 'delete') { event.stopPropagation(); this.confirmDelete(el.dataset.id); }
   else if (act === 'confirm-delete') { this.deleteConversation(el.dataset.id); }
   else if (act === 'suggest') { this.draft = el.dataset.text; this.send(); }
   else if (act === 'stop') { this.userStop = true; this.controller?.abort(); }
   else if (act === 'retry') { this.error = ''; const conv = this.active(); if (conv) this.requestAnswer(conv); }
   else if (act === 'regen') { this.regenerate(); }
   else if (act === 'copy-msg') { const m = this.active()?.messages[+el.dataset.index]; if (m) this.h.copy(m.content); }
   else if (act === 'copy-code') { this.h.copy(el.dataset.code); }
   else if (act === 'export') { this.exportConversation(); }
   else if (act === 'toggle-side') { this.sideOpen = !this.sideOpen; this.h.render(); }
  });
  document.addEventListener('keydown', event => {
   if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.target.id === 'chat-input') { event.preventDefault(); this.send(); }
   if (['Enter', ' '].includes(event.key) && event.target.classList?.contains('chat-conv')) { event.preventDefault(); this.activeId = event.target.dataset.id; this.error = ''; this.save(); this.h.render(); }
  });
  document.addEventListener('submit', event => {
   if (event.target.id === 'chat-form') { event.preventDefault(); if (this.busy) { this.userStop = true; this.controller?.abort(); } else this.send(); }
  });
 }
 afterRender() {
  if (!this.h.isOpen()) { this.flushReveal(); return; }
  const input = document.getElementById('chat-input');
  if (input) {
   const resize = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 180) + 'px'; };
   input.addEventListener('input', () => { this.draft = input.value; resize(); });
   resize();
   if (!this.busy && !this.reveal && input.value === this.draft) {
    const end = input.value.length;
    if (document.activeElement !== input && this.focusPending) { input.focus(); input.setSelectionRange(end, end); this.focusPending = false; }
   }
  }
  const thread = document.getElementById('chat-thread');
  if (thread && this.stickBottom) thread.scrollTop = thread.scrollHeight;
  if (thread) thread.addEventListener('scroll', () => { this.stickBottom = thread.scrollHeight - thread.clientHeight - thread.scrollTop <= 24; }, { passive: true });
  if (this.busy) this.startElapsed();
 }
 startElapsed() {
  clearInterval(this.elapsedTimer);
  this.elapsedTimer = setInterval(() => {
   const node = document.getElementById('chat-elapsed');
   if (!node || !this.busy) { clearInterval(this.elapsedTimer); return; }
   node.textContent = ((Date.now() - this.busyStart) / 1000).toFixed(1);
  }, 100);
 }

 send() {
  const text = this.draft.trim();
  if (!text || this.busy) return;
  this.flushReveal();
  let conv = this.active();
  if (!conv) {
   conv = { id: crypto.randomUUID(), title: text.slice(0, 30), created: Date.now(), messages: [] };
   this.conversations.unshift(conv);
   this.activeId = conv.id;
  }
  conv.messages.push({ role: 'user', content: text, ts: Date.now() });
  if (!conv.title) conv.title = text.slice(0, 30);
  this.draft = ''; this.error = ''; this.stickBottom = true; this.focusPending = true;
  this.save();
  this.requestAnswer(conv);
 }
 payload(conv) {
  const rows = conv.messages.filter(m => !m.cancelled && !m.error && m.content).map(m => ({ role: m.role, content: m.content }));
  const out = []; let bytes = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
   const size = encoder.encode(rows[i].content).length;
   if (out.length && (bytes + size > MAX_CONTEXT_BYTES || out.length >= MAX_CONTEXT_MESSAGES)) break;
   bytes += size; out.unshift(rows[i]);
  }
  return out;
 }
 async requestAnswer(conv) {
  this.busy = true; this.busyStart = Date.now(); this.userStop = false; this.error = '';
  this.h.render();
  const controller = new AbortController();
  this.controller = controller;
  const timer = setTimeout(() => controller.abort(), 115000);
  let session = ''; try { session = sessionCapability(); } catch {}
  try {
   const response = await fetch('/v1/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-ArtiCheck-Client': 'review-api', ...(session ? { 'X-ArtiCheck-Session': session } : {}) },
    body: JSON.stringify({ messages: this.payload(conv) }),
    credentials: 'same-origin', signal: controller.signal, redirect: 'error'
   });
   let value; try { value = await response.json(); } catch { throw Error('服务暂时没有返回有效响应，请稍后重试。'); }
   if (!response.ok) {
    if (response.status === 401) { location.assign('./login.html?next=' + encodeURIComponent(location.pathname + location.hash)); return; }
    throw Error(value.error?.message || '请求失败，请稍后重试。');
   }
   if (this.activeId !== conv.id) { this.busy = false; conv.messages.push({ role: 'assistant', content: value.answer, usage: value.usage, model: value.model, ts: Date.now() }); this.save(); return; }
   conv.messages.push({ role: 'assistant', content: value.answer, usage: value.usage, model: value.model, ts: Date.now() });
   this.busy = false; this.stickBottom = true;
   this.save();
   this.startReveal(conv, conv.messages.length - 1);
  } catch (err) {
   this.busy = false;
   if (err.name === 'AbortError') {
    if (this.userStop) { conv.messages.push({ role: 'assistant', content: '', cancelled: true, ts: Date.now() }); this.h.toast('已停止生成'); }
    else this.error = '等待回答超时，请重试。';
   } else this.error = err.message || '请求失败，请稍后重试。';
   this.save();
   if (this.h.isOpen()) this.h.render();
  } finally {
   clearTimeout(timer);
   clearInterval(this.elapsedTimer);
   if (this.controller === controller) this.controller = null;
  }
 }
 startReveal(conv, index) {
  const total = conv.messages[index].content.length;
  const duration = Math.min(2600, 350 + total * 2);
  this.reveal = { convId: conv.id, index, shown: 0, total, start: Date.now(), duration };
  this.h.render();
  clearInterval(this.revealTimer);
  this.revealTimer = setInterval(() => {
   const r = this.reveal;
   if (!r) { clearInterval(this.revealTimer); return; }
   const progress = Math.min(1, (Date.now() - r.start) / r.duration);
   r.shown = Math.ceil(r.total * progress);
   const message = this.conversations.find(c => c.id === r.convId)?.messages[r.index];
   if (!message) { this.flushReveal(); return; }
   if (progress >= 1) { this.flushReveal(); return; }
   const node = document.querySelector(`[data-msg-body="${r.index}"]`);
   if (node && this.h.isOpen() && this.activeId === r.convId) {
    node.innerHTML = markdown(message.content.slice(0, r.shown), v => this.esc(v)) + '<span class="chat-caret" aria-hidden="true"></span>';
    const thread = document.getElementById('chat-thread');
    if (thread && this.stickBottom) thread.scrollTop = thread.scrollHeight;
   }
  }, 32);
 }
 flushReveal() {
  if (!this.reveal) return;
  clearInterval(this.revealTimer);
  this.reveal = null;
  if (this.h.isOpen()) this.h.render();
 }
 regenerate() {
  const conv = this.active();
  if (!conv || this.busy) return;
  this.flushReveal();
  const last = conv.messages[conv.messages.length - 1];
  if (last?.role !== 'assistant') return;
  conv.messages.pop();
  this.error = ''; this.stickBottom = true;
  this.save();
  this.requestAnswer(conv);
 }
 confirmDelete(id) {
  const conv = this.conversations.find(c => c.id === id);
  if (!conv) return;
  this.h.modal('删除对话', `<p>确定删除「${this.esc(conv.title || '新对话')}」吗？该对话仅保存在此浏览器中，删除后无法恢复。</p>`,
   `<button class="btn" data-action="close-modal">取消</button><button class="btn danger" data-chat="confirm-delete" data-id="${this.esc(id)}">${this.icon('trash')}删除</button>`);
 }
 deleteConversation(id) {
  this.conversations = this.conversations.filter(c => c.id !== id);
  if (this.activeId === id) this.activeId = this.conversations[0]?.id || null;
  this.save();
  this.h.closeModal();
  this.h.render();
  this.h.toast('对话已删除');
 }
 exportConversation() {
  const conv = this.active();
  if (!conv) return;
  const text = '# 文献问答 · ' + (conv.title || '新对话') + '\n\n导出时间：' + new Date().toLocaleString('zh-CN') + '\n模型：DeepSeek deepseek-flash\n\n' +
   conv.messages.filter(m => m.content).map(m => (m.role === 'user' ? '## 问\n\n' : '## 答\n\n') + m.content).join('\n\n');
  this.h.download((conv.title || '文献问答').replace(/[\\/:*?"<>|]/g, '_').slice(0, 40) + '.md', text, 'text/markdown');
  this.h.toast('已导出 Markdown');
 }
}