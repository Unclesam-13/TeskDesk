'use strict';
/* 任务台 前端：数据由本机 server.py 保存在 data/tasks.json */

const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');

let S = null;          // 全部数据
let K = {};            // 设置（不含明文 Key）
let filter = 'all';
let showDone = false;
let undoSnap = null;
let busy = false;

/* ------------------------------------------------------------ api */
async function api(path, body) {
  const opt = body === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-TaskDesk': '1' },
    body: JSON.stringify(body),
  };
  let res;
  try { res = await fetch(path, opt); }
  catch { const e = new Error('连不上任务台程序，它是不是被关掉了？重新运行启动文件就好。'); e.status = 0; throw e; }
  let j = {};
  try { j = await res.json(); } catch { /* ignore */ }
  if (!res.ok) { const e = new Error(j.error || ('出错了（' + res.status + '）')); e.status = res.status; throw e; }
  return j;
}

/* ------------------------------------------------------------ save */
let saveTimer = null, saving = false, saveAgain = false;
function scheduleSave() { clearTimeout(saveTimer); saveTimer = setTimeout(save, 250); }
async function save() {
  if (saving) { saveAgain = true; return; }
  saving = true;
  try {
    const { rev } = await api('/api/state', { rev: S.rev, state: S });
    S.rev = rev;
    $('#saveState').hidden = true;
  } catch (e) {
    if (e.status === 409) {
      S = await api('/api/state'); normalize(); render();
      toast('别的窗口改过任务，已经刷新成最新的。');
    } else {
      $('#saveState').hidden = false;
      toast('没保存上：' + e.message, null, { ms: 9000, err: true });
    }
  } finally {
    saving = false;
    if (saveAgain) { saveAgain = false; save(); }
  }
}

/* ------------------------------------------------------------ helpers */
const TOOL_COLORS = { Claude: '#B0701A', ChatGPT: '#12806A', DeepSeek: '#3E5BD6', '自己': '#8A4FB5' };
const PALETTE = ['#B0701A', '#12806A', '#3E5BD6', '#8A4FB5', '#C2414F', '#3D8A2E', '#2D7FA3', '#9A5B2E'];
function toolColor(name) {
  if (!name) return '#9AA5B1';
  if (TOOL_COLORS[name]) return TOOL_COLORS[name];
  let h = 0; for (const c of name) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return PALETTE[h % PALETTE.length];
}
const isOpen = t => !t.deleted && t.status !== 'done';
const byOrder = (a, b) => a.order - b.order || a.created - b.created;
const findTask = id => S.tasks.find(t => t.id === id);
const openTasks = () => S.tasks.filter(isOpen).sort(byOrder);
function minOrder() { const o = S.tasks.filter(isOpen); return o.length ? Math.min(...o.map(t => t.order)) : 0; }
const slim = t => ({ id: t.id, title: t.title, project: t.project, tool: t.tool, status: t.status });
const defaultProject = () => (filter !== 'all' && filter !== '__none') ? filter : '';

function partOfDay(h) { return h < 5 ? '凌晨' : h < 8 ? '早上' : h < 11 ? '上午' : h < 13 ? '中午' : h < 18 ? '下午' : h < 23 ? '晚上' : '深夜'; }
function dayLabel(ts) {
  const d = new Date(ts), n = new Date();
  const a = new Date(d.getFullYear(), d.getMonth(), d.getDate()), b = new Date(n.getFullYear(), n.getMonth(), n.getDate());
  const diff = Math.round((b - a) / 864e5);
  if (diff === 0) return '今天';
  if (diff === 1) return '昨天';
  if (diff === 2) return '前天';
  const wd = '日一二三四五六'[d.getDay()];
  return `${d.getMonth() + 1}月${d.getDate()}日 周${wd}`;
}
const hm = ts => { const d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
const periodName = p => dayLabel(p.start) + partOfDay(new Date(p.start).getHours());
const periodRange = p => hm(p.start) + '–' + hm(p.end || p.start);

/* ------------------------------------------------------------ periods */
const curPeriod = () => S.periods[S.periods.length - 1] || null;
const eventsIn = pid => S.events.filter(e => e.p === pid);

function ensurePeriod(force) {
  const now = Date.now();
  const gap = (Number(S.prefs.gapHours) || 3) * 3600e3;
  const p = curPeriod();
  if (!force && p && now - (S.lastActive || p.end || p.start) <= gap) return false;
  // 上一个时段什么都没做，就不留它
  if (p && !eventsIn(p.id).length) S.periods.pop();
  S.periods.push({ id: 'p' + (++S.pseq), start: now, end: now, open: S.tasks.filter(isOpen).map(t => ({ id: t.id, title: t.title })) });
  if (S.periods.length > 500) S.periods.splice(0, S.periods.length - 500);
  S.lastActive = now;
  return true;
}
function touch() { const now = Date.now(); S.lastActive = now; const p = curPeriod(); if (p) p.end = now; }

function log(a, t, extra) {
  const p = curPeriod();
  S.events.push({ t: Date.now(), p: p.id, a, id: t.id, title: t.title, ...(extra || {}) });
  if (S.events.length > 5000) S.events.splice(0, S.events.length - 5000);
  t.updated = Date.now();
  t.reviewedIn = p.id;
}

/* 改数据都走这里：自动接上时段、保存、刷新、可撤销 */
function commit(label, fn, opt = {}) {
  ensurePeriod();
  const snap = JSON.stringify(S);
  fn();
  touch();
  if (!opt.keepUndo) undoSnap = snap;
  scheduleSave();
  render();
  if (label) toast(label, opt.noUndo ? null : doUndo, opt);
}
function doUndo() {
  if (!undoSnap) return;
  const rev = S.rev;
  S = JSON.parse(undoSnap); S.rev = rev; undoSnap = null;
  scheduleSave(); render();
  toast('已撤销');
}

/* ------------------------------------------------------------ task operations */
function opAdd({ title, project = '', tool = '', status = 'todo' }) {
  const now = Date.now();
  const t = { id: 't' + (++S.seq), title: String(title).trim().slice(0, 120), project, tool, status: status === 'doing' ? 'doing' : 'todo', order: minOrder() - 1, created: now, updated: now, doneAt: 0, deleted: false };
  S.tasks.push(t);
  log('add', t, { project, tool, status: t.status });
  return t;
}
function opDone(t) { t.status = 'done'; t.doneAt = Date.now(); log('done', t); }
function opReopen(t) { t.status = 'todo'; t.doneAt = 0; t.order = minOrder() - 1; log('reopen', t); }
function opDelete(t) { t.deleted = true; t.deletedAt = Date.now(); log('delete', t); }
function opRestore(t) { t.deleted = false; if (t.status !== 'done') t.order = minOrder() - 1; log('restore', t); }
function opAssign(t, tool) { t.tool = tool || t.tool || ''; t.status = 'doing'; log('doing', t, { tool: t.tool }); }
function opStop(t) { t.status = 'todo'; log('todo', t); }
function opProject(t, p) { t.project = p; log('project', t, { project: p }); }
function opRename(t, title) { const old = t.title; t.title = title; log('rename', t, { old }); }
function opPin(t) { t.order = minOrder() - 1; t.reviewedIn = curPeriod().id; }

/* ------------------------------------------------------------ render */
function render() {
  renderHeader();
  renderFilters();
  renderCheckin();
  renderLists();
}

function renderHeader() {
  const p = curPeriod();
  $('#periodChip').textContent = p ? `本时段：${periodName(p)} ${hm(p.start)} 起` : '本时段';
}

function renderFilters() {
  const open = S.tasks.filter(isOpen);
  const chips = [['all', '全部', open.length]];
  for (const p of S.prefs.projects) chips.push([p, p, open.filter(t => t.project === p).length]);
  const none = open.filter(t => !t.project || !S.prefs.projects.includes(t.project)).length;
  if (none) chips.push(['__none', '未分类', none]);
  if (!chips.some(c => c[0] === filter)) filter = 'all';
  $('#filters').innerHTML = chips.map(([k, label, n]) =>
    `<button class="chip" type="button" data-filter="${esc(k)}" aria-pressed="${k === filter}">${esc(label)}<span class="n">${n}</span></button>`).join('');
}

function inFilter(t) {
  if (filter === 'all') return true;
  if (filter === '__none') return !t.project || !S.prefs.projects.includes(t.project);
  return t.project === filter;
}

const CHECK_SVG = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>';

function toolTag(t) {
  if (t.status === 'doing') return `<button class="tag tool on" type="button" data-act="tool" title="换工具或改回待办"><i class="dot"></i>${esc(t.tool ? t.tool + ' 在做' : '在做')}</button>`;
  if (t.tool) return `<button class="tag tool set" type="button" data-act="tool" title="开始做"><i class="dot"></i>${esc(t.tool)}，还没开始</button>`;
  return `<button class="tag tool off" type="button" data-act="tool" title="交给哪个 AI 或自己做">交给…</button>`;
}

function rowHTML(t) {
  const done = t.status === 'done';
  const meta = done
    ? `<span class="when">完成于 ${esc(dayLabel(t.doneAt))} ${hm(t.doneAt)}</span>${t.tool ? `<span class="when">${esc(t.tool)}</span>` : ''}`
    : toolTag(t);
  return `<li class="task ${t.status}" data-id="${t.id}" style="--tool:${toolColor(t.tool)}">
    <button class="check" type="button" data-act="toggle" aria-label="${done ? '改回没做完' : '标记完成'}：${esc(t.title)}">${CHECK_SVG}</button>
    <div class="body">
      <div class="title" data-act="edit" title="点一下改名">${esc(t.title)}</div>
      <div class="meta">
        <button class="tag proj ${t.project ? '' : 'unset'}" type="button" data-act="project" title="换项目">${esc(t.project || '选项目')}</button>
        ${meta}
      </div>
    </div>
    <div class="acts">
      ${done ? '' : '<button type="button" data-act="pin" title="放到最前面">置顶</button>'}
      <button type="button" data-act="delete" title="删除（可在历史里恢复）">删除</button>
    </div>
  </li>`;
}

function renderLists() {
  const vis = S.tasks.filter(t => !t.deleted && inFilter(t));
  const doing = vis.filter(t => t.status === 'doing').sort(byOrder);
  const todo = vis.filter(t => t.status === 'todo').sort(byOrder);
  const weekAgo = Date.now() - 7 * 864e5;
  const done = vis.filter(t => t.status === 'done' && t.doneAt > weekAgo).sort((a, b) => b.doneAt - a.doneAt).slice(0, 60);

  $('#list-doing').innerHTML = doing.map(rowHTML).join('');
  $('#list-todo').innerHTML = todo.map(rowHTML).join('');
  $('#list-done').innerHTML = done.map(rowHTML).join('');
  $('#g-doing').hidden = !doing.length;
  $('#g-todo').hidden = !todo.length;
  $('#g-done').hidden = !done.length;
  $('#g-doing .count').textContent = doing.length;
  $('#g-todo .count').textContent = todo.length;
  $('#g-done .count').textContent = done.length;
  $('#list-done').hidden = !showDone;
  $('#toggleDone').setAttribute('aria-expanded', String(showDone));

  const empty = $('#empty');
  if (!doing.length && !todo.length) {
    const any = S.tasks.some(isOpen);
    let keys = '';
    if (!K.hasOpenAI || !K.hasDeepSeek) {
      const need = [!K.hasOpenAI && '语音要用 OpenAI Key', !K.hasDeepSeek && 'AI 整理和排序要用 DeepSeek Key'].filter(Boolean).join('，');
      keys = `<div class="keys">${need}，<button type="button" data-act="open-settings">去设置里填</button>。不填也能手动加任务。</div>`;
    }
    empty.innerHTML = any && filter !== 'all'
      ? `<strong>这个项目下没有没做完的任务</strong>在下面写一句，回车就加到“${esc(filter === '__none' ? '未分类' : filter)}”里。`
      : `<strong>还没有任务</strong>按左下角的麦克风说一句，比如：“让 Claude 写论文第三节，我自己修一下游戏的存档 bug”。也可以在下面直接写一句，回车添加。${keys}`;
    empty.hidden = false;
  } else empty.hidden = true;
}

/* ------------------------------------------------------------ check-in（新时段接续） */
function checkinTasks() {
  const p = curPeriod();
  if (!p || S.periods.length < 2) return [];
  return S.tasks.filter(t => isOpen(t) && t.created < p.start && t.reviewedIn !== p.id).sort(byOrder);
}
function renderCheckin() {
  const box = $('#checkin');
  const list = checkinTasks();
  if (!list.length) { box.hidden = true; box.innerHTML = ''; return; }
  const prev = S.periods[S.periods.length - 2];
  const when = prev ? `${periodName(prev)} ${periodRange(prev)}` : '上次';
  box.innerHTML = `
    <div class="ci-head"><strong>上次（${esc(when)}）还有 ${list.length} 件没做完</strong><span>点一下更新，或者按麦克风直接说哪些做完了</span></div>
    <ul class="ci-list">${list.map(t => `
      <li class="ci-item" data-id="${t.id}">
        <span class="t">${esc(t.title)}<small>${esc([t.project, t.status === 'doing' && t.tool ? t.tool + ' 在做' : ''].filter(Boolean).join('，'))}</small></span>
        <span class="ci-btns">
          <button type="button" class="b-done" data-act="ci-done">做完了</button>
          <button type="button" data-act="ci-keep">还在做</button>
          <button type="button" class="b-del" data-act="ci-del">删掉</button>
        </span>
      </li>`).join('')}
    </ul>
    <div class="ci-foot"><button type="button" class="ghost small" data-act="ci-all">剩下的都还在做</button></div>`;
  box.hidden = false;
}

/* ------------------------------------------------------------ board clicks */
$('#board').addEventListener('click', e => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;
  const row = btn.closest('[data-id]');
  const t = row && findTask(row.dataset.id);
  switch (act) {
    case 'toggle':
      if (t.status === 'done') commit('已改回没做完：' + t.title, () => opReopen(t));
      else commit('完成：' + t.title, () => opDone(t));
      break;
    case 'delete': commit('已删除：' + t.title, () => opDelete(t)); break;
    case 'pin': commit(null, () => opPin(t)); break;
    case 'edit': if (t.status !== 'done') startEdit(btn, t); break;
    case 'project': projectMenu(btn, t); break;
    case 'tool': toolMenu(btn, t); break;
    case 'ci-done': commit('完成：' + t.title, () => opDone(t)); break;
    case 'ci-del': commit('已删除：' + t.title, () => opDelete(t)); break;
    case 'ci-keep': commit(null, () => { t.reviewedIn = curPeriod().id; }, { keepUndo: true }); break;
    case 'ci-all': commit(null, () => checkinTasks().forEach(x => { x.reviewedIn = curPeriod().id; }), { keepUndo: true }); break;
    case 'open-settings': openSettings(); break;
  }
});

function startEdit(el, t) {
  const input = document.createElement('input');
  input.className = 'title-edit';
  input.value = t.title;
  el.replaceWith(input);
  input.focus(); input.select();
  let done = false;
  const finish = ok => {
    if (done) return; done = true;
    const v = input.value.trim();
    if (ok && v && v !== t.title) commit('已改名', () => opRename(t, v));
    else render();
  };
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) finish(true);
    if (e.key === 'Escape') finish(false);
  });
  input.addEventListener('blur', () => finish(true));
}

/* ------------------------------------------------------------ menus */
const menu = $('#menu');
let menuAnchor = null;
function openMenu(anchor, html, onPick) {
  closeMenu();
  menu.innerHTML = html;
  menu.hidden = false;
  menuAnchor = anchor;
  const r = anchor.getBoundingClientRect();
  const mh = menu.offsetHeight, mw = menu.offsetWidth;
  let top = r.bottom + 6;
  if (top + mh > innerHeight - 100) top = Math.max(8, r.top - mh - 6);
  menu.style.top = top + 'px';
  menu.style.left = Math.min(r.left, innerWidth - mw - 8) + 'px';
  menu.onclick = e => { const b = e.target.closest('[data-v]'); if (!b) return; closeMenu(); onPick(b.dataset.v); };
  const first = menu.querySelector('.mi');
  if (first) first.focus({ preventScroll: true });
}
function closeMenu() { menu.hidden = true; menu.onclick = null; if (menuAnchor && document.contains(menuAnchor)) menuAnchor.focus({ preventScroll: true }); menuAnchor = null; }
document.addEventListener('pointerdown', e => { if (!menu.hidden && !menu.contains(e.target) && !(menuAnchor && menuAnchor.contains(e.target))) { menuAnchor = null; closeMenu(); } });
menu.addEventListener('keydown', e => {
  const items = [...menu.querySelectorAll('.mi')];
  const i = items.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
  if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
});

function projectMenu(anchor, t) {
  const html = '<div class="lbl">归到哪个项目</div>' + S.prefs.projects.map(p =>
    `<button class="mi ${p === t.project ? 'cur' : ''}" type="button" data-v="${esc(p)}">${esc(p)}</button>`).join('') +
    `<hr><button class="mi ${!t.project ? 'cur' : ''}" type="button" data-v="">不分类</button>`;
  openMenu(anchor, html, v => { if (v !== t.project) commit(null, () => opProject(t, v)); });
}

function toolMenu(anchor, t) {
  let html = `<div class="lbl">${t.status === 'doing' ? '换给' : '交给谁做'}</div>` + S.prefs.tools.map(n =>
    `<button class="mi ${t.status === 'doing' && n === t.tool ? 'cur' : ''}" type="button" data-v="${esc(n)}"><i class="dot" style="background:${toolColor(n)}"></i>${esc(n)}</button>`).join('');
  if (t.status === 'doing') html += '<hr><button class="mi" type="button" data-v="__stop">停下，改回待办</button>';
  openMenu(anchor, html, v => {
    if (v === '__stop') commit(null, () => opStop(t));
    else commit(`${t.title} 交给 ${v}`, () => opAssign(t, v), { ms: 3500 });
  });
}

$('#periodChip').addEventListener('click', e => {
  const p = curPeriod();
  const html = (p ? `<div class="lbl">${esc(periodName(p))} ${esc(periodRange(p))}</div>` : '') +
    '<button class="mi" type="button" data-v="new">开始新时段</button><button class="mi" type="button" data-v="history">看历史</button>';
  openMenu(e.currentTarget, html, v => {
    if (v === 'history') openHistory();
    if (v === 'new') { ensurePeriod(true); scheduleSave(); render(); toast('新时段开始了，上次没做完的列在最上面。'); }
  });
});

/* ------------------------------------------------------------ filters & done toggle */
$('#filters').addEventListener('click', e => {
  const b = e.target.closest('[data-filter]');
  if (!b) return;
  filter = b.dataset.filter;
  try { localStorage.setItem('taskdesk.filter', filter); } catch { /* ignore */ }
  render();
});
$('#toggleDone').addEventListener('click', () => { showDone = !showDone; render(); });

/* ------------------------------------------------------------ toast */
const toastEl = $('#toast');
let toastTimer = null;
function toast(msg, undoFn, opt = {}) {
  clearTimeout(toastTimer);
  toastEl.innerHTML = `<div class="txt">${opt.heard ? `<div class="heard">你说：「${esc(opt.heard)}」</div>` : ''}<div class="msg">${esc(msg)}</div></div>` +
    (undoFn ? '<button type="button" class="undo">撤销</button>' : '') + '<button type="button" class="x" aria-label="关闭提示">×</button>';
  toastEl.classList.toggle('err', !!opt.err);
  toastEl.hidden = false;
  const u = toastEl.querySelector('.undo');
  if (u) u.onclick = () => { hideToast(); undoFn(); };
  toastEl.querySelector('.x').onclick = hideToast;
  toastEl.onmouseenter = () => clearTimeout(toastTimer);
  toastEl.onmouseleave = () => { toastTimer = setTimeout(hideToast, 2500); };
  toastTimer = setTimeout(hideToast, opt.ms || (undoFn ? 6000 : 4000));
}
function hideToast() { clearTimeout(toastTimer); toastEl.hidden = true; }

/* ------------------------------------------------------------ add / AI */
const addInput = $('#addInput');
$('#addForm').addEventListener('submit', e => {
  e.preventDefault();
  const v = addInput.value.trim();
  if (!v) return;
  addInput.value = '';
  commit('已添加：' + v, () => opAdd({ title: v, project: defaultProject() }), { ms: 3000 });
});
$('#aiBtn').addEventListener('click', () => {
  const v = addInput.value.trim();
  if (!v) { toast('先在框里写一句，比如“论文图表做完了，删掉旧的登录页任务”。'); addInput.focus(); return; }
  addInput.value = '';
  handleText(v, false);
});
$('#sortBtn').addEventListener('click', () => aiSort(false));

function setBusy(on, msg, heard) {
  busy = on;
  const dock = $('#dock'), vs = $('#voiceStatus');
  dock.classList.toggle('busy', on);
  document.body.classList.toggle('vs-on', on);
  $('#aiBtn').disabled = on; $('#sortBtn').disabled = on;
  if (on && msg) { vs.innerHTML = `<div>${esc(msg)}</div>${heard ? `<div class="heard">你说：「${esc(heard)}」</div>` : ''}`; vs.hidden = false; }
  else vs.hidden = true;
}

async function handleText(text, fromVoice) {
  if (!K.hasDeepSeek) {
    commit('整句加成了一条任务。在设置里填 DeepSeek Key，就能自动拆分、标完成和删除。',
      () => opAdd({ title: text.slice(0, 120), project: defaultProject() }), { heard: text, ms: 9000 });
    return;
  }
  setBusy(true, 'AI 整理中…', text);
  try {
    const open = openTasks();
    const recentDone = S.tasks.filter(t => !t.deleted && t.status === 'done').sort((a, b) => b.doneAt - a.doneAt).slice(0, 15);
    const r = await api('/api/ai/interpret', {
      text, tasks: open.map(slim), recentDone: recentDone.map(slim),
      projects: S.prefs.projects, tools: S.prefs.tools,
    });
    const added = applyAI(r, text);
    setBusy(false);
    if (added && S.prefs.autoSort && openTasks().length > 1) await aiSort(true);
  } catch (e) {
    toast(e.message, null, { ms: 10000, err: true, heard: text });
  } finally {
    setBusy(false);
  }
}

function applyAI(r, heard) {
  const n = r.add.length + r.done.length + r.delete.length + r.reopen.length + r.update.length;
  if (!n) { toast('清单没有变化。' + (r.say || ''), null, { ms: 9000, heard }); return 0; }
  commit(null, () => {
    for (const u of r.update) {
      const t = findTask(u.id); if (!t || !isOpen(t)) continue;
      if (u.title && u.title !== t.title) opRename(t, u.title);
      if ('project' in u && u.project !== t.project) opProject(t, u.project);
      if (u.status === 'doing') opAssign(t, u.tool || t.tool);
      else if (u.status === 'todo') { if (u.tool) t.tool = u.tool; if (t.status === 'doing') opStop(t); else log('tool', t, { tool: t.tool }); }
      else if (u.tool && u.tool !== t.tool) { if (t.status === 'doing') opAssign(t, u.tool); else { t.tool = u.tool; log('tool', t, { tool: u.tool }); } }
    }
    for (const id of r.done) { const t = findTask(id); if (t && isOpen(t)) opDone(t); }
    for (const id of r.reopen) { const t = findTask(id); if (t && !t.deleted && t.status === 'done') opReopen(t); }
    for (const id of r.delete) { const t = findTask(id); if (t && !t.deleted) opDelete(t); }
    for (const a of r.add) opAdd({ ...a, project: a.project || defaultProject() });
  });
  const parts = [];
  if (r.add.length) parts.push(`新增 ${r.add.length}`);
  if (r.done.length) parts.push(`完成 ${r.done.length}`);
  if (r.delete.length) parts.push(`删除 ${r.delete.length}`);
  if (r.reopen.length) parts.push(`重新打开 ${r.reopen.length}`);
  if (r.update.length) parts.push(`更新 ${r.update.length}`);
  toast(parts.join('，') + '。' + (r.say ? ' ' + r.say : ''), doUndo, { ms: 10000, heard });
  return r.add.length;
}

async function aiSort(silent) {
  if (!K.hasDeepSeek) { toast('AI 排序要用 DeepSeek Key，在设置里填。'); return; }
  const open = openTasks();
  if (open.length < 2) { if (!silent) toast('任务不到两件，不用排。'); return; }
  const sb = $('#sortBtn'); const label = sb.textContent;
  sb.disabled = true; sb.textContent = '排序中…';
  try {
    const { order } = await api('/api/ai/sort', { tasks: open.map(slim) });
    commit(silent ? null : '排好了，最该先做的在最上面。', () => {
      order.forEach((id, i) => { const t = findTask(id); if (t && isOpen(t)) t.order = i; });
    }, { keepUndo: silent });
  } catch (e) {
    if (!silent) toast(e.message, null, { ms: 9000, err: true });
  } finally {
    sb.textContent = label; sb.disabled = busy;
  }
}

/* ------------------------------------------------------------ voice */
let rec = null, starting = false;
const bars = $('#bars');
bars.innerHTML = '<i></i>'.repeat(22);
const barEls = [...bars.children];

$('#mic').addEventListener('click', () => { if (busy || starting) return; rec ? stopRec(false) : startRec(); });
$('#recCancel').addEventListener('click', () => stopRec(true));

async function startRec() {
  if (!K.hasOpenAI) { toast('语音要先在设置里填 OpenAI API Key。'); openSettings(); return; }
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') { toast('这个浏览器不支持录音，换 Chrome 或 Edge 试试。', null, { err: true }); return; }
  let stream;
  starting = true;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
  catch { toast('没拿到麦克风权限。点地址栏左边的图标，允许使用麦克风。', null, { ms: 9000, err: true }); return; }
  finally { starting = false; }
  const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'].find(m => MediaRecorder.isTypeSupported?.(m)) || '';
  const mr = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const r = { mr, stream, chunks: [], start: Date.now(), cancel: false, mime: mr.mimeType || mime || 'audio/webm', raf: 0, ctx: null, hist: [] };
  mr.ondataavailable = e => { if (e.data && e.data.size) r.chunks.push(e.data); };
  mr.onstop = () => finishRec(r);
  try {
    r.ctx = new (window.AudioContext || window.webkitAudioContext)();
    const an = r.ctx.createAnalyser(); an.fftSize = 1024;
    r.ctx.createMediaStreamSource(stream).connect(an);
    const buf = new Float32Array(an.fftSize);
    const loop = () => {
      an.getFloatTimeDomainData(buf);
      let sum = 0; for (const v of buf) sum += v * v;
      const lvl = Math.min(1, Math.sqrt(sum / buf.length) * 6);
      r.hist.push(lvl); if (r.hist.length > barEls.length) r.hist.shift();
      barEls.forEach((b, i) => { const v = r.hist[i - (barEls.length - r.hist.length)] || 0; b.style.height = (4 + v * 26) + 'px'; });
      $('#mic').style.setProperty('--lvl', lvl.toFixed(2));
      r.raf = requestAnimationFrame(loop);
    };
    loop();
  } catch { /* 没有音量条也能录 */ }
  rec = r;
  mr.start(250);
  $('#dock').classList.add('recording');
  $('#addForm').hidden = true; $('#recPanel').hidden = false;
  $('#mic').setAttribute('aria-label', '结束说话');
  r.timer = setInterval(() => {
    const s = Math.floor((Date.now() - r.start) / 1000);
    $('#recTime').textContent = Math.floor(s / 60) + ':' + pad(s % 60);
    if (s >= 180) stopRec(false); // 最长 3 分钟
  }, 250);
  $('#recTime').textContent = '0:00';
}

function stopRec(cancel) {
  if (!rec) return;
  rec.cancel = cancel;
  if (rec.mr.state !== 'inactive') rec.mr.stop();
}

function resetRecUI() {
  $('#dock').classList.remove('recording');
  $('#addForm').hidden = false; $('#recPanel').hidden = true;
  $('#mic').setAttribute('aria-label', '开始说话（空格键也可以）');
  $('#mic').style.removeProperty('--lvl');
}

async function finishRec(r) {
  clearInterval(r.timer);
  cancelAnimationFrame(r.raf);
  r.stream.getTracks().forEach(tr => tr.stop());
  try { r.ctx && r.ctx.close(); } catch { /* ignore */ }
  rec = null;
  resetRecUI();
  if (r.cancel) return;
  if (Date.now() - r.start < 700) { toast('太短了。点一下麦克风开始说，说完再点一下。'); return; }
  const blob = new Blob(r.chunks, { type: r.mime });
  setBusy(true, '识别中…');
  let text = '';
  try {
    const audio = await blobToB64(blob);
    ({ text } = await api('/api/transcribe', { audio, mime: r.mime, keywords: keywordHints() }));
  } catch (e) {
    setBusy(false);
    toast(e.message, null, { ms: 10000, err: true });
    return;
  }
  setBusy(false);
  if (!text) { toast('没听清，再说一次。'); return; }
  await handleText(text, true);
}

function blobToB64(blob) {
  return new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => res(String(fr.result).split(',')[1] || '');
    fr.onerror = rej;
    fr.readAsDataURL(blob);
  });
}
function keywordHints() {
  return [...S.prefs.tools, ...S.prefs.projects, ...openTasks().slice(0, 25).map(t => t.title)];
}

/* ------------------------------------------------------------ keyboard */
document.addEventListener('keydown', e => {
  const typing = e.target.closest('input, textarea, select, [contenteditable]');
  if (e.key === 'Escape') {
    if (!menu.hidden) return closeMenu();
    if (rec) return stopRec(true);
    if (!$('#drawer').hidden) return closeDrawer();
  }
  if (e.code === 'Space' && !typing && !e.target.closest('button') && $('#drawer').hidden && !e.repeat) {
    e.preventDefault();
    if (!busy && !starting) rec ? stopRec(false) : startRec();
  }
});

/* ------------------------------------------------------------ drawer */
function openDrawer(title, html) {
  closeMenu();
  $('#drawerTitle').textContent = title;
  $('#drawerBody').innerHTML = html;
  $('#drawer').hidden = false; $('#scrim').hidden = false;
  $('#closeDrawer').focus();
}
function closeDrawer() { $('#drawer').hidden = true; $('#scrim').hidden = true; }
$('#closeDrawer').addEventListener('click', closeDrawer);
$('#scrim').addEventListener('click', closeDrawer);

/* ---------- history ---------- */
const VERB = { add: '新增', done: '完成', reopen: '重新打开', delete: '删除', restore: '恢复', doing: '开始', todo: '改回待办', project: '换项目', rename: '改名', tool: '定工具' };
function eventText(e) {
  if (e.a === 'doing') return e.tool ? `${e.title}（交给 ${e.tool}）` : e.title;
  if (e.a === 'project') return `${e.title} → ${e.project || '不分类'}`;
  if (e.a === 'rename') return `${e.old} → ${e.title}`;
  if (e.a === 'tool') return `${e.title}（${e.tool}）`;
  if (e.a === 'add' && (e.tool || e.project)) return `${e.title}（${[e.project, e.tool && (e.status === 'doing' ? e.tool + ' 在做' : e.tool)].filter(Boolean).join('，')}）`;
  return e.title;
}
function renderHistory() {
  const cur = curPeriod();
  const byP = new Map();
  for (const e of S.events) { if (!byP.has(e.p)) byP.set(e.p, []); byP.get(e.p).push(e); }
  const periods = S.periods.filter(p => byP.has(p.id) || p === cur).reverse();
  if (!periods.length) return '<div class="h-empty">还没有记录。</div>';
  return periods.map(p => {
    const evs = byP.get(p.id) || [];
    const cnt = a => evs.filter(e => e.a === a).length;
    const sum = [['add', '新增'], ['done', '完成'], ['delete', '删除']].map(([a, l]) => cnt(a) ? `${l} ${cnt(a)}` : '').filter(Boolean).join('，');
    const open = (p.open || []).length;
    const shown = evs.slice(-80).reverse();
    return `<section class="h-period">
      <header><strong>${esc(periodName(p))}</strong><span>${esc(periodRange(p))}</span>${p === cur ? '<em>现在</em>' : ''}</header>
      <p class="h-sum">${open ? `开始时有 ${open} 件没做完。` : ''}${sum ? sum + '。' : '还没有变动。'}</p>
      <ul class="h-list">${shown.map(e => {
        const t = findTask(e.id);
        const canRestore = e.a === 'delete' && t && t.deleted;
        return `<li><span class="v ${e.a}">${VERB[e.a] || e.a}</span><span class="tt">${esc(eventText(e))}</span>${canRestore ? `<button type="button" data-restore="${t.id}">恢复</button>` : ''}<span class="tm">${hm(e.t)}</span></li>`;
      }).join('')}</ul>
      ${evs.length > 80 ? `<div class="h-more">只显示最近 80 条，共 ${evs.length} 条</div>` : ''}
    </section>`;
  }).join('');
}
function openHistory() { openDrawer('历史', renderHistory()); }
$('#openHistory').addEventListener('click', openHistory);
$('#drawerBody').addEventListener('click', e => {
  const b = e.target.closest('[data-restore]');
  if (!b) return;
  const t = findTask(b.dataset.restore);
  if (t) { commit('已恢复：' + t.title, () => opRestore(t)); $('#drawerBody').innerHTML = renderHistory(); }
});

/* ---------- settings ---------- */
const splitList = s => [...new Set(String(s).split(/[,，、;；\n]+/).map(x => x.trim()).filter(Boolean))];
function openSettings() {
  const gap = Number(S.prefs.gapHours) || 3;
  openDrawer('设置', `
  <form id="setForm" autocomplete="off">
    <div class="set-sec">
      <h3>语音识别（OpenAI）</h3>
      <label class="field">API Key
        <input type="password" name="openai_key" placeholder="${esc(K.hasOpenAI ? '已保存 ' + K.openaiKeyHint + '，要换就重新填' : 'sk-…')}"></label>
      <div class="key-row"><button type="button" data-test="openai">保存并测试</button>${K.hasOpenAI ? '<button type="button" data-clear="openai_key">清除</button>' : ''}<span class="msg" id="msg-openai"></span></div>
    </div>
    <div class="set-sec">
      <h3>AI 整理和排序（DeepSeek）</h3>
      <label class="field">API Key
        <input type="password" name="deepseek_key" placeholder="${esc(K.hasDeepSeek ? '已保存 ' + K.deepseekKeyHint + '，要换就重新填' : 'sk-…')}"></label>
      <div class="key-row"><button type="button" data-test="deepseek">保存并测试</button>${K.hasDeepSeek ? '<button type="button" data-clear="deepseek_key">清除</button>' : ''}<span class="msg" id="msg-deepseek"></span></div>
    </div>
    <div class="set-sec">
      <h3>分类</h3>
      <label class="field">项目（用逗号隔开）<input name="projects" value="${esc(S.prefs.projects.join('，'))}"></label>
      <label class="field">AI 工具（用逗号隔开）<input name="tools" value="${esc(S.prefs.tools.join('，'))}"></label>
    </div>
    <div class="set-sec">
      <h3>时段</h3>
      <label class="field">离开多久，再回来就算新时段
        <select name="gapHours">${[1, 2, 3, 4, 6, 8, 12].map(h => `<option value="${h}" ${h === gap ? 'selected' : ''}>${h} 小时</option>`).join('')}</select></label>
      <label class="check-line"><input type="checkbox" name="autoSort" ${S.prefs.autoSort ? 'checked' : ''}> 用 AI 加了新任务后，自动重新排序</label>
    </div>
    <details class="adv">
      <summary>高级（一般不用改）</summary>
      <label class="field">OpenAI 地址<input name="openai_base" value="${esc(K.openai_base)}"></label>
      <label class="field">语音模型<input name="transcribe_model" value="${esc(K.transcribe_model)}"></label>
      <label class="field">DeepSeek 地址<input name="deepseek_base" value="${esc(K.deepseek_base)}"></label>
      <label class="field">DeepSeek 模型<input name="deepseek_model" value="${esc(K.deepseek_model)}"></label>
      <label class="field">网络代理（可留空，例如 http://127.0.0.1:7890）<input name="proxy" value="${esc(K.proxy)}"></label>
    </details>
    <div class="set-sec">
      <h3>程序</h3>
      <p>数据保存在：${esc(K.dataDir || 'data 文件夹')}</p>
      <div class="key-row"><button type="button" data-quit>退出任务台</button><span class="msg">退出后，再双击任务台图标就能打开</span></div>
    </div>
    <div class="form-foot"><button type="submit" class="primary">保存</button><span class="msg" id="msg-save"></span></div>
  </form>`);
  const form = $('#setForm');
  form.addEventListener('submit', async e => { e.preventDefault(); if (await saveSettings(form)) { closeDrawer(); toast('设置已保存。'); } });
  form.addEventListener('click', async e => {
    const tb = e.target.closest('[data-test]'), cb = e.target.closest('[data-clear]');
    if (e.target.closest('[data-quit]')) { await quitApp(); return; }
    if (tb) {
      const which = tb.dataset.test, msg = $('#msg-' + which);
      msg.className = 'msg'; msg.textContent = '测试中…';
      if (!(await saveSettings(form))) { msg.textContent = ''; return; }
      try { const r = await api('/api/test', { which }); msg.className = 'msg ok'; msg.textContent = r.msg; }
      catch (err) { msg.className = 'msg bad'; msg.textContent = err.message; }
    }
    if (cb) {
      K = await api('/api/settings', { [cb.dataset.clear]: '' });
      openSettings(); render();
    }
  });
}

async function quitApp() {
  clearTimeout(saveTimer);
  try { await save(); } catch { /* ignore */ }
  try { await api('/api/quit', {}); } catch { /* 已经关了 */ }
  document.body.innerHTML = '<div class="page"><div class="empty"><strong>任务台已退出</strong>可以关掉这个页面了。要再用，双击任务台图标就能打开。</div></div>';
}

async function saveSettings(form) {
  const f = new FormData(form);
  const body = {};
  for (const k of ['openai_key', 'deepseek_key']) { const v = String(f.get(k) || '').trim(); if (v) body[k] = v; }
  for (const k of ['openai_base', 'transcribe_model', 'deepseek_base', 'deepseek_model', 'proxy']) body[k] = String(f.get(k) || '').trim();
  const projects = splitList(f.get('projects')), tools = splitList(f.get('tools'));
  if (!projects.length || !tools.length) { $('#msg-save').textContent = '项目和工具至少各留一个。'; return false; }
  try { K = await api('/api/settings', body); }
  catch (e) { $('#msg-save').textContent = e.message; return false; }
  for (const k of ['openai_key', 'deepseek_key']) { const i = form.querySelector(`[name="${k}"]`); if (i && i.value) { i.value = ''; i.placeholder = '已保存'; } }
  const prefs = { projects, tools, gapHours: Number(f.get('gapHours')) || 3, autoSort: f.get('autoSort') === 'on' };
  if (JSON.stringify(prefs) !== JSON.stringify(S.prefs)) { S.prefs = prefs; scheduleSave(); }
  render();
  return true;
}
$('#openSettings').addEventListener('click', openSettings);

/* ------------------------------------------------------------ boot */
function normalize() {
  S.tasks ||= []; S.periods ||= []; S.events ||= [];
  S.prefs ||= {};
  S.prefs.projects = S.prefs.projects?.length ? S.prefs.projects : ['科研', '游戏', 'APP', '其他'];
  S.prefs.tools = S.prefs.tools?.length ? S.prefs.tools : ['Claude', 'ChatGPT', 'DeepSeek', '自己'];
  S.prefs.gapHours ||= 3;
  if (S.prefs.autoSort === undefined) S.prefs.autoSort = true;
  S.seq ||= 0; S.pseq ||= 0;
  for (const t of S.tasks) { if (typeof t.order !== 'number') t.order = 0; t.project ||= ''; t.tool ||= ''; }
}

// 离开一阵子再回来（切回窗口、点页面），检查是不是该开新时段
let lastCheck = 0;
function maybeNewPeriod(e) {
  if (!S || Date.now() - lastCheck < 20000) return;
  lastCheck = Date.now();
  if (!ensurePeriod()) return;
  scheduleSave();
  // 点击时晚一点再刷新，免得点的按钮被换掉
  if (e && e.type === 'pointerdown') setTimeout(render, 300); else render();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) maybeNewPeriod(); });
window.addEventListener('focus', () => maybeNewPeriod());
document.addEventListener('pointerdown', maybeNewPeriod, true);

async function boot() {
  try {
    [S, K] = await Promise.all([api('/api/state'), api('/api/settings')]);
  } catch (e) {
    document.body.innerHTML = `<div class="page"><div class="empty"><strong>打不开数据</strong>${esc(e.message)}</div></div>`;
    return;
  }
  normalize();
  try { filter = localStorage.getItem('taskdesk.filter') || 'all'; } catch { /* ignore */ }
  ensurePeriod();
  touch();
  lastCheck = Date.now();
  scheduleSave();
  render();
}
boot();
