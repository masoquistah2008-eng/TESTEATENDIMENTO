const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
let tab = 'conversar';
let pollTimer = null;

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch('/api' + path, {
    method,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'kiza' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login') { showLogin(); throw new Error('Sessão expirada'); }
  if (!res.ok) throw new Error(data.erro || `Erro ${res.status}`);
  return data;
}

// ---------- texto seguro ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
function md(text) {
  const out = []; let list = false;
  for (const line of String(text || '').split('\n')) {
    const h = line.match(/^(#{1,3})\s+(.*)/); const li = line.match(/^\s*[-*]\s+(.*)/);
    if (li) { if (!list) { out.push('<ul>'); list = true; } out.push(`<li>${inline(li[1])}</li>`); continue; }
    if (list) { out.push('</ul>'); list = false; }
    if (h) out.push(`<h${h[1].length + 1}>${inline(h[2])}</h${h[1].length + 1}>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (list) out.push('</ul>');
  return out.join('');
}
const when = (ts) => (ts ? new Date(ts * 1000).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—');
const label = (c) => c.name || (c.phone ? '+' + c.phone : c.id);

// ---------- login / sessão ----------
function showLogin() { $('#app').classList.add('hidden'); $('#login').classList.remove('hidden'); clearInterval(pollTimer); $('#senha').focus(); }
async function showApp() {
  $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  await Promise.all([refreshStatus(), loadChatHistory()]);
  clearInterval(pollTimer);
  pollTimer = setInterval(() => refreshStatus().catch(() => {}), 3000);
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#login-erro').textContent = '';
  try { await api('/login', { method: 'POST', body: { senha: $('#senha').value } }); $('#senha').value = ''; await showApp(); }
  catch (err) { $('#login-erro').textContent = err.message; }
});
$('#sair').addEventListener('click', async () => { await api('/logout', { method: 'POST' }).catch(() => {}); showLogin(); });

// ---------- abas ----------
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]'); if (!b) return;
  tab = b.dataset.tab;
  $$('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
  $$('.tab').forEach((s) => s.classList.toggle('hidden', s.id !== 'tab-' + tab));
  if (tab === 'aprendizado') loadLearning();
  if (tab === 'aprovacoes') loadApprovals();
  if (tab === 'cerebro') loadBrain();
  if (tab === 'whatsapp') refreshStatus();
});

// ---------- status (WhatsApp + selo de pendências) ----------
const STATE = {
  connected: ['Conectado', 'ok'], qr: ['Aguardando leitura do QR Code', 'wait'],
  connecting: ['Conectando…', 'wait'], disconnected: ['Desconectado', 'off'],
};
async function refreshStatus() {
  const s = await api('/status');
  const wa = s.whatsapp; const [txt, cls] = STATE[wa.state] || STATE.disconnected;
  $('#wa-dot').className = 'dot ' + (cls === 'ok' ? '' : cls);
  $('#wa-estado').textContent = txt + (wa.me ? ` · número final ${String(wa.me).slice(-4)}` : '');
  $('#wa-erro').textContent = wa.error || '';
  const showQr = wa.state === 'qr' && wa.qr;
  $('#wa-qr').classList.toggle('hidden', !showQr); $('#wa-passos').classList.toggle('hidden', !showQr);
  if (showQr && $('#wa-qr img').getAttribute('src') !== wa.qr) $('#wa-qr img').src = wa.qr;
  $('#wa-conectar').classList.toggle('hidden', wa.state === 'connected');
  $('#wa-desconectar').classList.toggle('hidden', wa.state === 'disconnected');
  const n = s.stats.pendentesAprovacao;
  $('#badge').textContent = n; $('#badge').classList.toggle('hidden', !n);
  const st = s.stats;
  $('#wa-stats').innerHTML = [
    ['Mensagens', st.mensagens], ['Conversas', st.conversas], ['Grupos', st.grupos],
    ['Última mensagem', when(st.ultimaMensagem)], ['Último aprendizado', when(st.ultimoAprendizado)],
    ['IA', s.ia.configurado ? s.ia.principal : 'não configurada'],
    ['Rascunhos automáticos', s.rascunhosAuto ? 'ligados (você aprova)' : 'desligados'],
    ['Responde sozinha só a', (s.responderSomente || []).join(', ') || 'ninguém'],
  ].map(([k, v]) => `<div class="stat">${esc(k)}<b>${esc(v)}</b></div>`).join('');
  if (s.ia.aviso) $('#wa-erro').textContent = (wa.error ? wa.error + ' · ' : '') + s.ia.aviso;
}
$('#wa-conectar').addEventListener('click', async () => {
  $('#wa-conectar').disabled = true;
  try { await api('/whatsapp/conectar', { method: 'POST' }); await refreshStatus(); } catch (e) { $('#wa-erro').textContent = e.message; }
  $('#wa-conectar').disabled = false;
});
$('#wa-desconectar').addEventListener('click', async () => {
  if (!confirm('Desconectar o WhatsApp do atendimento? A Kiza para de receber mensagens novas.')) return;
  try { await api('/whatsapp/desconectar', { method: 'POST', body: { confirmar: true } }); await refreshStatus(); } catch (e) { $('#wa-erro').textContent = e.message; }
});

// ---------- conversar ----------
function bubble(role, text) {
  const d = document.createElement('div'); d.className = 'bubble ' + role; d.textContent = text;
  $('#msgs').appendChild(d); $('#msgs').scrollTop = $('#msgs').scrollHeight; return d;
}
async function loadChatHistory() {
  $('#msgs').textContent = '';
  const h = await api('/chat/historico').catch(() => []);
  if (!h.length) bubble('kiza', 'Oi! Eu sou a Kiza. Me pergunte sobre as conversas do atendimento, peça para eu rascunhar uma resposta ou me ensine uma regra.');
  h.forEach((m) => bubble(m.role === 'user' ? 'user' : 'kiza', m.content));
}
$('#chat-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#chat-input'); const text = input.value.trim(); if (!text) return;
  input.value = ''; $('#chat-send').disabled = true; bubble('user', text);
  const wait = bubble('kiza typing', 'Kiza está pensando…');
  try { const r = await api('/chat', { method: 'POST', body: { mensagem: text } }); wait.remove(); bubble('kiza', r.resposta); refreshStatus().catch(() => {}); }
  catch (err) { wait.remove(); bubble('kiza', 'Não consegui responder: ' + err.message); }
  $('#chat-send').disabled = false; input.focus();
});
$('#chat-input').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#chat-form').requestSubmit(); } });
$('#limpar').addEventListener('click', async () => { if (confirm('Apagar o histórico desta conversa com a Kiza? (o que ela aprendeu continua)')) { await api('/chat/historico', { method: 'DELETE' }); loadChatHistory(); } });

// ---------- aprendizado ----------
async function loadLearning() {
  const [k, chats] = await Promise.all([api('/conhecimento'), api('/conversas')]);
  $('#manual').innerHTML = k.manual ? md(k.manual.content) : '<p class="muted">Ainda não aprendi nada. Assim que chegarem mensagens, o aprendizado roda sozinho — ou clique em "Aprender agora".</p>';
  $('#ap-info').textContent = `Mensagens guardadas: ${k.stats.mensagens}` + (k.manual ? ` · manual atualizado em ${when(k.manual.created_at)}` : '');
  $('#notas').innerHTML = k.notas.map((n) => `<li><div class="t"><b>${esc(n.title)}</b><span>${esc(n.content)}</span></div><button class="ghost danger" data-del="${n.id}">apagar</button></li>`).join('') || '<li class="muted">Nenhum ensinamento ainda.</li>';
  $('#conversas').innerHTML = chats.map((c) => `<li><div class="t"><b>${esc(label(c))}</b><span>${esc((c.last_from_me ? 'Você: ' : '') + (c.last_text || ''))}</span></div><button class="ghost" data-chat="${esc(c.id)}">abrir</button></li>`).join('') || '<li class="muted">Nenhuma conversa ainda. Conecte o WhatsApp na aba ao lado.</li>';
  $('#conversa-det').classList.add('hidden');
}
$('#aprender').addEventListener('click', async () => {
  $('#aprender').disabled = true; $('#ap-erro').textContent = ''; $('#ap-info').textContent = 'Estudando as conversas novas…';
  try { const r = await api('/conhecimento/aprender', { method: 'POST' }); $('#ap-info').textContent = r.mensagens ? `Aprendi com ${r.mensagens} mensagens novas.` : 'Nada novo para aprender.'; await loadLearning(); }
  catch (e) { $('#ap-erro').textContent = e.message; }
  $('#aprender').disabled = false;
});
$('#nota-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  await api('/notas', { method: 'POST', body: { titulo: $('#nota-titulo').value, conteudo: $('#nota-conteudo').value } });
  e.target.reset(); loadLearning();
});
$('#notas').addEventListener('click', async (e) => { const id = e.target.dataset.del; if (id) { await api('/notas/' + id, { method: 'DELETE' }); loadLearning(); } });
$('#conversas').addEventListener('click', async (e) => {
  const id = e.target.dataset.chat; if (!id) return;
  const r = await api('/conversas/' + encodeURIComponent(id) + '/mensagens');
  const box = $('#conversa-det'); box.classList.remove('hidden');
  box.innerHTML = `<h3>${esc(label(r.conversa))}</h3>` + r.mensagens.map((m) => `<p><b>${m.from_me ? 'Atendimento' : esc(m.sender_name || 'Cliente')}</b> <span class="muted small">${when(m.ts)}</span><br>${esc(m.text)}</p>`).join('');
  box.scrollIntoView({ behavior: 'smooth' });
});

// ---------- cérebro ----------
function showBrain(ia) {
  $('#ce-estado').textContent = ia.configurado ? `Em uso: ${ia.principal}` + (ia.fallbacks.length ? ` (reservas: ${ia.fallbacks.join(', ')})` : '') : (ia.aviso || 'Nenhuma IA configurada.');
}
async function loadBrain() {
  $('#ce-erro').textContent = '';
  const c = await api('/cerebro');
  showBrain(c.ia);
  const prov = $('#ce-prov');
  const cur = prov.value || c.escolha?.provider || '';
  prov.innerHTML = c.provedores.map((p) => `<option value="${esc(p.id)}" ${p.temChave ? '' : 'disabled'}>${esc(p.id)}${p.temChave ? '' : ' (sem chave)'}</option>`).join('');
  const first = c.provedores.find((p) => p.temChave)?.id;
  prov.value = c.provedores.some((p) => p.id === cur && p.temChave) ? cur : first || '';
  await loadModels();
}
async function loadModels() {
  const mod = $('#ce-mod'); const p = $('#ce-prov').value;
  if (!p) { mod.innerHTML = '<option value="">—</option>'; return; }
  mod.innerHTML = '<option value="">(carregando…)</option>';
  try {
    const list = await api('/cerebro/modelos?provedor=' + encodeURIComponent(p));
    mod.innerHTML = list.map((m) => `<option value="${esc(m.id)}">${esc(m.id)}${m.tools ? '' : ' (sem ferramentas)'}</option>`).join('') || '<option value="">(nenhum)</option>';
  } catch (e) { mod.innerHTML = '<option value="">—</option>'; $('#ce-erro').textContent = e.message; }
}
$('#ce-prov').addEventListener('change', loadModels);
$('#ce-usar').addEventListener('click', async () => {
  $('#ce-erro').textContent = '';
  try { const r = await api('/cerebro/escolher', { method: 'POST', body: { provedor: $('#ce-prov').value, modelo: $('#ce-mod').value } }); showBrain(r.ia); }
  catch (e) { $('#ce-erro').textContent = e.message; }
});
$('#ce-auto').addEventListener('click', async () => { const r = await api('/cerebro/automatico', { method: 'POST' }); showBrain(r.ia); });
$('#ce-procurar').addEventListener('click', async () => {
  const b = $('#ce-procurar'); b.disabled = true; $('#ce-erro').textContent = '';
  try { const r = await api('/cerebro/procurar', { method: 'POST' }); showBrain(r.ia); } catch (e) { $('#ce-erro').textContent = e.message; }
  b.disabled = false;
});
$('#ce-testar').addEventListener('click', async () => {
  const b = $('#ce-testar'); b.disabled = true; $('#ce-erro').textContent = ''; $('#ce-teste').innerHTML = '<p class="muted">Testando…</p>';
  try {
    const r = await api('/cerebro/testar', { method: 'POST' });
    $('#ce-teste').innerHTML = r.map((x) => `<p>${x.ok ? '✅' : '❌'} <b>${esc(x.provedor)}:${esc(x.modelo)}</b> <span class="muted small">${x.ms} ms</span><br><span class="small">${esc(x.ok ? x.resposta : x.erro)}</span></p>`).join('') || '<p class="muted">Nenhuma IA configurada.</p>';
  } catch (e) { $('#ce-erro').textContent = e.message; $('#ce-teste').innerHTML = ''; }
  b.disabled = false;
});

// ---------- aprovações ----------
async function loadApprovals() {
  const items = await api('/aprovacoes');
  $('#pendentes').innerHTML = items.map((o) => `
    <div class="draft" data-id="${o.id}">
      <div><b>Para: ${esc(label({ name: o.name, phone: o.phone, id: o.chat_id }))}</b> <span class="muted small">${when(o.created_at)}</span></div>
      ${o.reason ? `<div class="muted small">Motivo: ${esc(o.reason)}</div>` : ''}
      <textarea rows="4">${esc(o.text)}</textarea>
      <div class="row"><button class="primary" data-ok>Aprovar e enviar</button><button class="ghost danger" data-no>Recusar</button></div>
      <p class="erro"></p>
    </div>`).join('') || '<p class="muted">Nada aguardando aprovação.</p>';
}
$('#pendentes').addEventListener('click', async (e) => {
  const box = e.target.closest('.draft'); if (!box) return; const id = box.dataset.id;
  try {
    if (e.target.matches('[data-ok]')) {
      if (!confirm('Enviar esta mensagem agora para o cliente?')) return;
      e.target.disabled = true; await api(`/aprovacoes/${id}/aprovar`, { method: 'POST', body: { texto: $('textarea', box).value } });
    } else if (e.target.matches('[data-no]')) await api(`/aprovacoes/${id}/recusar`, { method: 'POST' });
    else return;
    loadApprovals(); refreshStatus().catch(() => {});
  } catch (err) { $('.erro', box).textContent = err.message; e.target.disabled = false; }
});

// ---------- início ----------
(async () => {
  try { const s = await fetch('/api/sessao', { credentials: 'same-origin' }).then((r) => r.json()); s.autenticado ? await showApp() : showLogin(); }
  catch { showLogin(); }
})();
