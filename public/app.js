const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
let tab = 'conversas';
let pollTimer = null;

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch('/api' + path, {
    method,
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', 'x-requested-with': 'kiza' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== '/login' && (path !== '/senha' || data.erro === 'Não autenticado')) { showLogin(); throw new Error('Sessão expirada'); }
  if (res.status === 403 && data.trocarSenha) { showCreatePassword(); throw new Error(data.erro); }
  if (!res.ok) throw new Error(data.erro || `Erro ${res.status}`);
  return data;
}

// ---------- texto seguro ----------
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MOTOR = { google: 'Gemini', groq: 'Whisper' };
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
let eu = ''; // quem está logado (vem do servidor; não dá mais para escolher "quem sou eu")
function showLogin() {
  $('#app').classList.add('hidden'); $('#login').classList.remove('hidden'); clearInterval(pollTimer);
  $('#senha-form').classList.add('hidden'); $('#login-form').classList.remove('hidden');
  $('#usuario').value = $('#usuario').value || localStorage.getItem('kiza_usuario') || '';
  ($('#usuario').value ? $('#senha') : $('#usuario')).focus();
}
function showCreatePassword() {
  $('#app').classList.add('hidden'); $('#login').classList.remove('hidden'); clearInterval(pollTimer);
  $('#login-form').classList.add('hidden'); $('#senha-form').classList.remove('hidden');
  $('#sf-nome').textContent = eu || 'colega'; $('#sf-erro').textContent = ''; $('#sf-nova').focus();
}
async function showApp(usuario) {
  if (usuario) eu = usuario;
  $('#login').classList.add('hidden'); $('#app').classList.remove('hidden');
  api('/whatsapp/sincronizar', { method: 'POST' }).catch(() => {}); // confere o histórico em segundo plano ao abrir (sem precisar clicar em nada)
  await Promise.all([refreshStatus(), loadChatHistory(), loadTeam()]);
  await loadInbox(true).catch(() => {});
  clearInterval(pollTimer);
  pollTimer = setInterval(() => { refreshStatus().catch(() => {}); pollInbox().catch(() => {}); }, 3000);
}
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#login-erro').textContent = '';
  try {
    const r = await api('/login', { method: 'POST', body: { usuario: $('#usuario').value, senha: $('#senha').value } });
    $('#senha').value = ''; eu = r.usuario; localStorage.setItem('kiza_usuario', r.usuario);
    if (r.trocarSenha) showCreatePassword(); else await showApp(r.usuario);
  } catch (err) { $('#login-erro').textContent = err.message; }
});
$('#senha-form').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#sf-erro').textContent = '';
  if ($('#sf-nova').value !== $('#sf-rep').value) { $('#sf-erro').textContent = 'As duas senhas não são iguais.'; return; }
  try { await api('/senha', { method: 'POST', body: { nova: $('#sf-nova').value } }); $('#sf-nova').value = ''; $('#sf-rep').value = ''; await showApp(); }
  catch (err) { if (err.message !== 'Sessão expirada') $('#sf-erro').textContent = err.message; }
});
$('#sair').addEventListener('click', async () => { await api('/logout', { method: 'POST' }).catch(() => {}); showLogin(); });

// Carrega uma aba; se falhar, mostra o motivo e um botão para tentar de novo (antes a falha virava erro solto no console).
function runTab(name, fn) {
  const sec = $('#tab-' + name); if (!sec) return;
  sec.querySelector(':scope > .tab-erro')?.remove();
  Promise.resolve().then(fn).catch((e) => {
    if (e.message === 'Sessão expirada') return;
    const d = document.createElement('div'); d.className = 'tab-erro'; d.setAttribute('role', 'alert');
    d.innerHTML = `<span>Não consegui carregar: ${esc(e.message)}</span> <button class="ghost" type="button">Tentar de novo</button>`;
    d.querySelector('button').addEventListener('click', () => runTab(name, fn));
    sec.prepend(d);
  });
}

// ---------- menu lateral: completo ou só ícones (lembra a escolha neste navegador) ----------
function setMini(on) {
  $('#app').classList.toggle('side-mini', on); localStorage.setItem('kiza_side', on ? 'mini' : 'full');
  const b = $('#side-toggle'); const t = on ? 'Expandir menu' : 'Recolher menu';
  b.title = t; b.setAttribute('aria-label', t); $('i', b).textContent = on ? '»' : '«'; $('span', b).textContent = t;
}
$$('#tabs button').forEach((b) => { b.title = b.dataset.title; });
setMini(localStorage.getItem('kiza_side') === 'mini');
$('#side-toggle').addEventListener('click', () => setMini(!$('#app').classList.contains('side-mini')));

// ---------- abas ----------
$('#tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]'); if (!b) return;
  tab = b.dataset.tab;
  $$('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
  $$('.tab').forEach((s) => s.classList.toggle('hidden', s.id !== 'tab-' + tab));
  $('#top-title').textContent = b.dataset.title || b.textContent.trim();
  $('#top-sub').textContent = b.dataset.title || '';
  $('#top-kz').classList.toggle('hidden', tab !== 'conversas');
  if (tab === 'conversas') runTab('conversas', () => loadInbox());
  if (tab === 'kizalearn') runTab('kizalearn', loadKl);
  if (tab === 'aprendizado') runTab('aprendizado', loadLearning);
  if (tab === 'aprovacoes') runTab('aprovacoes', loadApprovals);
  if (tab === 'cerebro') runTab('cerebro', loadBrain);
  if (tab === 'whatsapp') runTab('whatsapp', refreshStatus);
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
  $('#top-wa').className = 'pill ' + (cls === 'ok' ? '' : cls); $('#top-wa').textContent = 'WhatsApp · ' + txt.replace('Aguardando leitura do QR Code', 'QR pendente');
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
    ['Transcrição de áudio', (s.transcricao || []).length ? s.transcricao.map((m) => MOTOR[m] || m).join(' → ') + (s.transcricao.includes('google') ? '' : ' (sem Gemini: falta GOOGLE_API_KEY)') : 'sem chave (GOOGLE_API_KEY ou GROQ_API_KEY)'],
    ['Rascunhos automáticos', s.rascunhosAuto ? 'ligados (você aprova)' : 'desligados'],
    ['Responde sozinha só a', (s.responderSomente || []).join(', ') || 'ninguém'],
    ['Histórico (sincronização)', s.sync ? (s.sync.rodando ? 'sincronizando…' : s.sync.ultima ? `${when(s.sync.ultima)} · ${s.sync.novas ?? 0} novas` : 'ainda não rodou') : '—'],
    ['Banco de dados', s.armazenamento ? (s.armazenamento.persistente ? 'guardado em volume (seguro)' : 'SEM volume: apaga a cada deploy') : '—'],
  ].map(([k, v]) => `<div class="stat">${esc(k)}<b>${esc(v)}</b></div>`).join('');
  const avisos = [wa.error, s.ia.aviso, s.armazenamento && !s.armazenamento.persistente ? 'O banco não está num Volume da Railway: cada deploy apaga as conversas guardadas (a sincronização traz de volta só os últimos dias). Monte um Volume em /data e defina DATA_DIR=/data.' : '', s.sync?.erro ? 'Última sincronização falhou: ' + s.sync.erro : ''].filter(Boolean);
  if (avisos.length) $('#wa-erro').textContent = avisos.join(' · ');
  $('#wa-dona-card').classList.toggle('hidden', !(s.donaNumeros || []).length);
  $('#wa-dona-num').textContent = (s.donaNumeros || []).join(', ');
  $('#wa-dona').checked = Boolean(s.donaComoCliente);
  $('#wa-dona-msg').textContent = s.donaComoCliente
    ? 'Ligado: suas mensagens aparecem em Conversas e entram no aprendizado. A Kiza não responde sozinha; qualquer resposta passa por aprovação.'
    : 'Desligado: seu número é a conversa pessoal com a Kiza (ela responde sozinha só a você, e nada disso aparece na caixa nem no aprendizado).';
}
$('#wa-dona').addEventListener('change', async (e) => {
  const box = e.target; box.disabled = true;
  try { await api('/whatsapp/dona', { method: 'POST', body: { comoCliente: box.checked } }); } catch (err) { $('#wa-erro').textContent = err.message; }
  box.disabled = false; refreshStatus().catch(() => {});
});
$('#wa-conectar').addEventListener('click', async () => {
  $('#wa-conectar').disabled = true;
  try { await api('/whatsapp/conectar', { method: 'POST' }); await refreshStatus(); } catch (e) { $('#wa-erro').textContent = e.message; }
  $('#wa-conectar').disabled = false;
});
$('#wa-importar').addEventListener('click', async () => {
  const b = $('#wa-importar'); b.disabled = true; $('#wa-imp-msg').className = 'muted small'; $('#wa-imp-msg').textContent = 'Importando… pode levar até 1–2 minutos, não feche a página.';
  try {
    const r = await api('/whatsapp/importar', { method: 'POST', body: { conversas: Number($('#wa-imp-n').value), porConversa: Number($('#wa-imp-m').value) } });
    $('#wa-imp-msg').textContent = `Pronto: ${r.conversas} conversas, ${r.novas} mensagens novas (de ${r.mensagens} lidas). Veja na aba Conversas.`;
    refreshStatus().catch(() => {});
  } catch (e) { $('#wa-imp-msg').className = 'erro'; $('#wa-imp-msg').textContent = e.message; }
  b.disabled = false;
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
const STATUS_APROV = { sent: ['Enviada', 'ok'], rejected: ['Recusada', ''], obsolete: ['Obsoleta', ''], error: ['Falhou ao enviar', 'bad'], sending: ['Enviando…', ''] };
async function loadHistory() {
  const items = (await api('/aprovacoes?status=historico')).slice(0, 30);
  $('#hist-aprov').innerHTML = items.map((o) => {
    const [txt, cls] = STATUS_APROV[o.status] || [o.status, ''];
    const quem = o.decided_by ? ` por ${esc(o.decided_by)}` : '';
    const motivo = o.error ? ` · ${esc(o.error)}` : '';
    return `<div class="hist-item"><span class="pill-st ${cls}">${txt}</span> <b>${esc(label({ name: o.name, phone: o.phone, id: o.chat_id }))}</b> <span class="muted small">${quem} · ${when(o.decided_at || o.created_at)}${motivo}</span>
      <div class="muted small hist-txt">${esc(String(o.text).replace(/\s+/g, ' ').slice(0, 160))}</div></div>`;
  }).join('') || '<p class="muted small">Ainda não há histórico.</p>';
}
async function loadApprovals() {
  loadHistory().catch(() => {});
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

// ---------- modo escuro ----------
function pintarTema() {
  const escuro = document.documentElement.dataset.theme === 'dark';
  $('#tema').textContent = escuro ? '☀️' : '🌙';
  $('#tema').title = escuro ? 'Voltar ao modo claro' : 'Modo escuro';
}
$('#tema').addEventListener('click', () => {
  const novo = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = novo;
  try { localStorage.setItem('kiza_tema', novo); } catch { /* sem armazenamento */ }
  pintarTema();
});
pintarTema();

// ---------- equipe / quem sou eu ----------
let equipe = [];
const initials = (n) => String(n || '').trim().split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]).join('').toUpperCase() || '?';
const nomesDoCampo = () => [...new Set($('#eq-nomes').value.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean))].slice(0, 10);
function paintMe() { $('#me-btn').textContent = eu ? initials(eu) : '?'; $('#me-btn').title = eu ? `Você: ${eu} (conta e equipe)` : 'Conta e equipe'; }
function openTeamDialog() { $('#eq-quem').textContent = eu; $('#eq-nomes').value = equipe.join(', '); $('#eq-erro').textContent = ''; if (!$('#dlg-equipe').open) $('#dlg-equipe').showModal(); }
async function loadTeam() {
  equipe = (await api('/equipe').catch(() => ({ nomes: [] }))).nomes;
  paintMe();
}
$('#eq-senha').addEventListener('click', () => { $('#dlg-equipe').close(); $('#sn-erro').textContent = ''; $('#sn-form').reset(); $('#dlg-senha').showModal(); $('#sn-atual').focus(); });
$('#sn-cancelar').addEventListener('click', () => $('#dlg-senha').close());
$('#sn-form').addEventListener('submit', async (e) => {
  e.preventDefault(); $('#sn-erro').textContent = '';
  if ($('#sn-nova').value !== $('#sn-rep').value) { $('#sn-erro').textContent = 'As duas senhas não são iguais.'; return; }
  try { await api('/senha', { method: 'POST', body: { atual: $('#sn-atual').value, nova: $('#sn-nova').value } }); $('#sn-form').reset(); $('#dlg-senha').close(); }
  catch (err) { if (err.message !== 'Sessão expirada') $('#sn-erro').textContent = err.message; }
});
$('#me-btn').addEventListener('click', openTeamDialog);
$('#eq-cancelar').addEventListener('click', () => $('#dlg-equipe').close());
$('#eq-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const nomes = nomesDoCampo();
  if (!nomes.length) { $('#eq-erro').textContent = 'Escreva pelo menos um nome.'; return; }
  try {
    equipe = (await api('/equipe', { method: 'PUT', body: { nomes } })).nomes;
    paintMe(); $('#dlg-equipe').close(); renderDetalhes();
  } catch (err) { $('#eq-erro').textContent = err.message; }
});

// ---------- conversas (caixa de entrada da equipe) ----------
const ib = { filtro: 'nao_lidos', q: '', limite: 80, itens: [], sel: null, last: '', marcadas: new Set(), conversa: null, ai: null };
const enc = encodeURIComponent;
const CORES = [['#fde8c8', '#92400e'], ['#dbeafe', '#1e40af'], ['#dcfce7', '#166534'], ['#fce7f3', '#9d174d'], ['#ede9fe', '#5b21b6'], ['#fee2e2', '#991b1b'], ['#cffafe', '#155e75']];
const cor = (s) => CORES[[...String(s)].reduce((a, c) => a + c.charCodeAt(0), 0) % CORES.length];
const fone = (p) => '+' + String(p).replace(/^(\d{2})(\d{2})(\d{4,5})(\d{4})$/, '$1 $2 $3-$4');
const nomeDe = (c) => c.name || (c.phone ? fone(c.phone) : c.id);
const iniciais = (c) => (c.name && /\p{L}/u.test(c.name) ? initials(c.name.replace(/[^\p{L}\p{N} ]/gu, '')) : String(c.phone || '??').slice(-2));
// foto de perfil por cima das iniciais; se a foto não carregar, ficam só as iniciais
const avatar = (c) => { const [bg, fg] = cor(c.id); return `<span class="av" style="background:${bg};color:${fg}">${esc(iniciais(c))}${c.has_photo ? `<img src="/api/foto/${enc(c.id)}" alt="" loading="lazy" decoding="async">` : ''}</span>`; };
document.addEventListener('error', (e) => { if (e.target.tagName === 'IMG' && e.target.closest('.av')) e.target.remove(); }, true);
const hora = (ts) => { const d = new Date(ts * 1000); const h = new Date(); return d.toDateString() === h.toDateString() ? d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('pt-BR', { day: '2-digit', month: '2-digit' }); };
const wpp = (s) => esc(s).replace(/\*([^*\n]+)\*/g, '<b>$1</b>');
// mídia: o texto guardado é só um rótulo ("[imagem]"); o arquivo vem do servidor quando a mensagem é aberta
const ROTULOS = { '[imagem]': '🖼 Imagem', '[áudio]': '🎤 Áudio', '[vídeo]': '🎬 Vídeo', '[documento]': '📄 Documento', '[figurinha]': '🏷 Figurinha' };
const previa = (t) => ROTULOS[t] || t;
const kb = (n) => (n >= 1048576 ? (n / 1048576).toFixed(1).replace('.', ',') + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
function transcricao(m) {
  if (!m.transcricao) return '<div class="trans"><button class="link" type="button" data-trans="' + esc(m.id) + '">🎤 Transcrever</button><span class="muted small trans-msg"></span></div>';
  const i = m.transcricao_info || {}; const outro = i.provedor === 'google' ? 'groq' : 'google';
  return `<div class="trans"><div>${wpp(m.transcricao)}</div><div class="muted small">${i.suspeito ? '⚠ pode estar inventada, confira o áudio · ' : ''}${MOTOR[i.provedor] || 'IA'} · pode ter erros · ${i.aviso ? esc(i.aviso) + ' · ' : ''}<button class="link" type="button" data-trans="${esc(m.id)}" data-refazer="${outro}">conferir com ${MOTOR[outro]}</button> · <button class="link" type="button" data-trans="${esc(m.id)}" data-refazer="${i.provedor || 'google'}">refazer</button><span class="trans-msg"></span></div></div>`;
}
function corpo(m, chatId) {
  const url = `/api/inbox/${enc(chatId)}/midia/${enc(m.id)}`; const x = m.meta || {};
  const legenda = ROTULOS[m.text] ? '' : wpp(m.text);
  let midia = '';
  if (m.kind === 'image') midia = `<a href="${url}" target="_blank" rel="noopener"><img class="mm mi" loading="lazy" alt="imagem" src="${url}"></a>`;
  else if (m.kind === 'sticker') midia = `<img class="mm ms" loading="lazy" alt="figurinha" src="${url}">`;
  else if (m.kind === 'audio') midia = `<audio class="mm" controls preload="none" src="${url}"></audio>${x.seconds ? `<span class="muted small"> ${mmss(x.seconds)}</span>` : ''}${transcricao(m)}`;
  else if (m.kind === 'video') midia = `<video class="mm mv" controls preload="none" playsinline src="${url}"></video>`;
  else if (m.kind === 'document') midia = `<a class="doc" href="${url}" target="_blank" rel="noopener"><span class="doc-i">📄</span><span><b>${esc(x.fileName || 'documento')}</b><br><span class="muted small">${esc([x.pageCount ? x.pageCount + ' pág.' : '', x.fileLength ? kb(x.fileLength) : ''].filter(Boolean).join(' · '))}</span></span></a><a class="small" href="${url}?baixar=1">baixar</a>`;
  else if (m.kind === 'call') return '📞 ' + wpp(m.text);
  return midia ? midia + (legenda ? `<div>${legenda}</div>` : '') : wpp(m.text);
}
document.addEventListener('error', (e) => {
  const t = e.target; if (!t.classList?.contains('mm')) return;
  const s = document.createElement('span'); s.className = 'mm-erro muted small'; s.textContent = 'Arquivo indisponível (a Uazapi só guarda por ~2 dias).'; t.replaceWith(s);
}, true);

function setUnread(n) {
  $('#badge-inbox').textContent = n; $('#badge-inbox').classList.toggle('hidden', !n);
  $('#ib-n').textContent = n; $('#ib-n').classList.toggle('hidden', !n);
}
async function loadInbox(primeira = false) {
  const r = await api(`/inbox?filtro=${ib.filtro}&q=${enc(ib.q)}&limit=${ib.limite}`);
  if (primeira && ib.filtro === 'nao_lidos' && !r.contagem.nao_lidos) { ib.filtro = 'todos'; syncFiltro(); return loadInbox(); }
  ib.itens = r.itens; ib.temMais = r.itens.length >= ib.limite;
  // a conversa aberta continua em "Não lidos" até você trocar de conversa (como no WhatsApp)
  if (ib.filtro === 'nao_lidos' && !ib.q && ib.sel && ib.pinned?.id === ib.sel && !ib.itens.some((c) => c.id === ib.sel)) ib.itens.unshift({ ...ib.pinned, unread: 0 });
  setUnread(r.contagem.nao_lidos); renderList();
}
function syncFiltro() { $$('#ib-tabs button').forEach((b) => b.classList.toggle('on', b.dataset.f === ib.filtro)); }
function renderList() {
  $('#ib-itens').innerHTML = ib.itens.map((c) => `
    <div class="ib-item ${c.unread ? 'unread' : ''} ${c.id === ib.sel ? 'sel' : ''}" data-id="${esc(c.id)}">
      <input type="checkbox" class="ck" ${ib.marcadas.has(c.id) ? 'checked' : ''} aria-label="Selecionar">
      ${avatar(c)}
      <div class="t"><b>${esc(nomeDe(c))}</b><span>${esc((c.last_from_me ? 'Você: ' : '') + previa((c.last_text || '').replace(/\s+/g, ' ')))}</span></div>
      <div class="r"><time>${hora(c.last_ts)}</time>${c.unread ? `<span class="n">${c.unread}</span>` : c.assigned_to ? `<span class="resp">${esc(c.assigned_to)}</span>` : ''}<span class="st ${c.starred ? 'on' : ''}" data-star title="Marcar">${c.starred ? '★' : '☆'}</span></div>
    </div>`).join('') || '<p class="muted small" style="padding:14px">Nenhuma conversa aqui.<br>Faltam as antigas? <button class="link" data-goto="whatsapp" type="button">Importar conversas antigas</button></p>';
  if (ib.temMais && ib.itens.length) $('#ib-itens').insertAdjacentHTML('beforeend', '<button class="link" data-mais type="button" style="margin:10px 14px">Carregar mais conversas</button>');
  $('#ib-lidas').classList.toggle('hidden', !ib.marcadas.size);
}
$('#ib-tabs').addEventListener('click', (e) => { const b = e.target.closest('button[data-f]'); if (!b) return; ib.filtro = b.dataset.f; ib.limite = 80; syncFiltro(); loadInbox().catch(() => {}); });
let buscaT;
$('#ib-busca').addEventListener('input', (e) => { clearTimeout(buscaT); buscaT = setTimeout(() => { ib.q = e.target.value; ib.limite = 80; if (ib.q && ib.filtro === 'nao_lidos') { ib.filtro = 'todos'; syncFiltro(); } loadInbox().catch(() => {}); }, 300); });
$('#ib-selall').addEventListener('change', (e) => { ib.marcadas = new Set(e.target.checked ? ib.itens.map((c) => c.id) : []); renderList(); });
$('#ib-lidas').addEventListener('click', async () => {
  await Promise.all([...ib.marcadas].map((id) => api(`/inbox/${enc(id)}/marcar`, { method: 'POST', body: { lida: true } }).catch(() => {})));
  ib.marcadas.clear(); $('#ib-selall').checked = false; loadInbox();
});
$('#ib-itens').addEventListener('click', async (e) => {
  if (e.target.dataset.goto) { $(`#tabs [data-tab="${e.target.dataset.goto}"]`).click(); return; }
  if (e.target.dataset.mais !== undefined) { ib.limite += 80; loadInbox().catch(() => {}); return; }
  const it = e.target.closest('.ib-item'); if (!it) return; const id = it.dataset.id;
  if (e.target.matches('.ck')) { e.target.checked ? ib.marcadas.add(id) : ib.marcadas.delete(id); $('#ib-lidas').classList.toggle('hidden', !ib.marcadas.size); return; }
  if (e.target.matches('[data-star]')) { const c = ib.itens.find((x) => x.id === id); await api(`/inbox/${enc(id)}/marcar`, { method: 'POST', body: { favorita: !c.starred } }); loadInbox(); if (id === ib.sel) openChat(id, { silencioso: true }); return; }
  openChat(id);
});

async function openChat(id, { silencioso = false } = {}) {
  ib.sel = id; if (!silencioso) { ib.last = ''; ib.ai = null; ib.pinned = ib.itens.find((c) => c.id === id) || ib.pinned; }
  $('#tab-conversas').classList.add('chat-open');
  $('#ib-vazio').classList.add('hidden'); $('#ib-chat').classList.remove('hidden');
  const r = await api('/inbox/' + enc(id));
  ib.conversa = r.conversa; renderChat(r.mensagens, !silencioso);
  if (!silencioso) {
    $('#kz-corpo').innerHTML = '<div id="kz-ai"></div><div id="kz-det"></div>'; renderDetalhes();
    runKiza(false);
    $('#ib-txt').focus();
  }
  await api(`/inbox/${enc(id)}/marcar`, { method: 'POST', body: { lida: true } }).catch(() => {});
  loadInbox().catch(() => {});
}
function renderChat(msgs, rolar) {
  const c = ib.conversa;
  $('#ch-av').outerHTML = avatar(c).replace('class="av"', 'id="ch-av" class="av"');
  $('#ch-nome').textContent = nomeDe(c); $('#ch-fone').textContent = c.name && c.phone ? fone(c.phone) : '';
  $('#ch-star').textContent = c.starred ? '★' : '☆';
  const box = $('#ib-msgs');
  const perto = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  let dia = ''; const out = [];
  for (const m of msgs) {
    const d = new Date(m.ts * 1000).toLocaleDateString('pt-BR', { day: '2-digit', month: 'long', year: 'numeric' });
    if (d !== dia) { dia = d; out.push(`<div class="dia">${d}</div>`); }
    out.push(`<div class="mb ${m.from_me ? 'me' : ''}">${corpo(m, c.id)}<span class="h">${new Date(m.ts * 1000).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })}</span></div>`);
  }
  box.innerHTML = out.join('');
  if (rolar || perto) box.scrollTop = box.scrollHeight;
  ib.grudado = Boolean(rolar || perto);
  const ult = msgs[msgs.length - 1];
  ib.last = ult ? `${ult.id}:${msgs.length}` : '';
  ib.ultDoCliente = Boolean(ult && !ult.from_me);
}
// "Transcrever" / "conferir com outro motor": só quando clica (o áudio daquela mensagem vai a um provedor gratuito)
$('#ib-msgs').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-trans]'); if (!b || !ib.sel) return;
  const msg = b.parentElement.querySelector('.trans-msg') || b; const rot = b.textContent;
  b.disabled = true; msg.textContent = ' transcrevendo… (pode levar até 1 minuto)';
  try {
    await api(`/inbox/${enc(ib.sel)}/transcrever/${enc(b.dataset.trans)}`, { method: 'POST', body: b.dataset.refazer ? { refazer: true, motor: b.dataset.refazer } : {} });
    await openChat(ib.sel, { silencioso: true });
  } catch (err) { b.disabled = false; msg.textContent = ' ' + err.message; b.textContent = rot; }
});
// imagens chegam depois do primeiro desenho: se a pessoa estava no fim da conversa, continua no fim
{
  const box = $('#ib-msgs');
  const fim = () => { if (ib.grudado) box.scrollTop = box.scrollHeight; };
  box.addEventListener('load', (e) => { if (e.target.classList?.contains('mm')) fim(); }, true);
  box.addEventListener('error', (e) => { if (e.target.classList?.contains('mm')) fim(); }, true);
  box.addEventListener('scroll', () => { ib.grudado = box.scrollHeight - box.scrollTop - box.clientHeight < 80; });
}
$('#ch-star').addEventListener('click', async () => { if (!ib.sel) return; const r = await api(`/inbox/${enc(ib.sel)}/marcar`, { method: 'POST', body: { favorita: !ib.conversa.starred } }); ib.conversa = r.conversa; $('#ch-star').textContent = r.conversa.starred ? '★' : '☆'; loadInbox(); });
$('#ch-unread').addEventListener('click', async () => { if (!ib.sel) return; await api(`/inbox/${enc(ib.sel)}/marcar`, { method: 'POST', body: { lida: false } }); loadInbox(); });
$('#ib-voltar').addEventListener('click', () => { $('#tab-conversas').classList.remove('chat-open'); });

$('#ib-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const texto = $('#ib-txt').value.trim(); if (!texto || !ib.sel) return;
  if (!eu) { openTeamDialog(); return; }
  $('#ib-erro').textContent = ''; $('#ib-enviar').disabled = true;
  try {
    await api(`/inbox/${enc(ib.sel)}/enviar`, { method: 'POST', body: { texto, assinar: $('#ib-assinar').checked } });
    $('#ib-txt').value = ''; await openChat(ib.sel, { silencioso: true });
    $('#ib-msgs').scrollTop = $('#ib-msgs').scrollHeight;
  } catch (err) { $('#ib-erro').textContent = err.message; }
  $('#ib-enviar').disabled = false; $('#ib-txt').focus();
});
$('#ib-txt').addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); $('#ib-form').requestSubmit(); } });

// atualização automática (a cada 3 s, só na aba Conversas)
let kzTimer;
async function pollInbox() {
  if (tab !== 'conversas' || document.hidden) return;
  await loadInbox();
  if (!ib.sel) return;
  const r = await api('/inbox/' + enc(ib.sel));
  const ult = r.mensagens[r.mensagens.length - 1];
  const marca = ult ? `${ult.id}:${r.mensagens.length}` : '';
  if (marca !== ib.last) {
    ib.conversa = r.conversa; renderChat(r.mensagens, false);
    api(`/inbox/${enc(ib.sel)}/marcar`, { method: 'POST', body: { lida: true } }).catch(() => {});
    if (ib.ultDoCliente) { clearTimeout(kzTimer); kzTimer = setTimeout(() => runKiza(true), 5000); } // cliente escreveu: a Kiza relê
  }
}

// ---------- painel da Kiza (sugestão + dados) ----------
async function runKiza(forcar) {
  const id = ib.sel; if (!id) return;
  const ai = $('#kz-ai'); if (!ai) return;
  if (!ib.ai || forcar === 'visivel') ai.innerHTML = '<p class="spin">Lendo a conversa…</p>';
  $('#kz-atualizar').disabled = true;
  try {
    const d = await api(`/inbox/${enc(id)}/kiza`, { method: 'POST', body: { forcar: forcar === true || forcar === 'visivel' } });
    if (ib.sel !== id) return;
    ib.ai = d; renderKiza(d);
  } catch (e) { if (ib.sel === id && $('#kz-ai')) $('#kz-ai').innerHTML = `<p class="erro">Não consegui ler agora: ${esc(e.message)}</p>`; }
  $('#kz-atualizar').disabled = false;
}
function renderKiza(d) {
  const dados = Object.entries(d.dados || {});
  $('#kz-ai').innerHTML = `
    <div class="kz-sec"><h4>O que o cliente quer</h4><div class="b">
      <span class="chip">${esc(d.rotulo || 'Não identificado')}</span>${d.precisa_pessoa ? ' <span class="chip warn">melhor uma pessoa resolver</span>' : ''}
      ${d.resumo ? `<p style="margin:8px 0 0">${esc(d.resumo)}</p>` : ''}</div></div>
    <div class="kz-sec"><h4>Sugestão de resposta</h4><div class="b">
      ${d.sugestao ? `<div class="kz-sug">${wpp(d.sugestao)}</div><div class="row"><button class="primary small" id="kz-usar" type="button">Usar na resposta</button><button class="ghost small" id="kz-copiar" type="button">Copiar</button></div>` : '<p class="muted small" style="margin:0">Sem resposta necessária por enquanto.</p>'}</div></div>
    ${dados.length ? `<div class="kz-sec"><h4>Dados</h4><div class="b"><dl class="kv">${dados.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('')}</dl></div></div>` : ''}
    ${d.faltando?.length ? `<div class="kz-sec"><h4>Falta pedir</h4><div class="b"><ul>${d.faltando.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div></div>` : ''}
    <p class="muted small">Atualizado ${when(d.atualizado_em)} · a Kiza pode errar, confira antes de enviar.</p>`;
}
function renderDetalhes() {
  const box = $('#kz-det'); if (!box || !ib.conversa) return;
  const c = ib.conversa;
  box.innerHTML = `<div class="kz-sec"><h4>Detalhes do contato</h4><div class="b">
    <dl class="kv"><dt>Telefone</dt><dd>${c.phone ? esc(fone(c.phone)) : '—'}</dd>
    <dt>Responsável</dt><dd><select id="kz-resp"><option value="">Não atribuído</option>${equipe.map((n) => `<option ${n === c.assigned_to ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></dd>
    ${ib.ai?.rotulo ? `<dt>Tag</dt><dd><span class="chip">${esc(ib.ai.rotulo)}</span></dd>` : ''}</dl></div></div>`;
}
$('#kz-corpo').addEventListener('click', async (e) => {
  if (e.target.id === 'kz-usar') { $('#ib-txt').value = ib.ai.sugestao; $('#ib-txt').focus(); $('#kz-panel').classList.remove('open'); }
  if (e.target.id === 'kz-copiar') { try { await navigator.clipboard.writeText(ib.ai.sugestao); e.target.textContent = 'Copiado'; } catch { /* sem permissão */ } }
});
$('#kz-corpo').addEventListener('change', async (e) => {
  if (e.target.id !== 'kz-resp' || !ib.sel) return;
  try { const r = await api(`/inbox/${enc(ib.sel)}/marcar`, { method: 'POST', body: { responsavel: e.target.value } }); ib.conversa = r.conversa; loadInbox(); } catch (err) { alert(err.message); }
});
$('#kz-atualizar').addEventListener('click', () => runKiza('visivel'));
$('#top-kz').addEventListener('click', () => $('#kz-panel').classList.toggle('open'));
$('#kz-fechar').addEventListener('click', () => $('#kz-panel').classList.remove('open'));

// ---------- Kiza-Learn ----------
let klAuto = false;
function klStats(s) {
  $('#kl-stats').innerHTML = [['Perguntas na fila', s.pending], ['Kiza acertou', s.certo], ['Corrigidas', s.corrigido], ['Puladas', s.pulado]].map(([k, v]) => `<div class="stat">${esc(k)}<b>${v}</b></div>`).join('');
}
async function loadKl() {
  $('#kl-erro').textContent = '';
  const r = await api('/kizalearn').catch((e) => { $('#kl-erro').textContent = e.message; return null; });
  if (!r) return;
  klStats(r.stats);
  if (r.cartas.length) { renderCarta(r.cartas[0]); return; }
  $('#kl-card').innerHTML = '<div class="card"><p class="muted">Nenhuma pergunta na fila.</p></div>';
  if (!klAuto) { klAuto = true; gerarKl(); }
}
async function gerarKl() {
  const b = $('#kl-gerar'); b.disabled = true; $('#kl-erro').textContent = ''; $('#kl-card').innerHTML = '<div class="card"><p class="spin">A Kiza está escolhendo conversas e pensando nas respostas…</p></div>';
  try {
    const r = await api('/kizalearn/gerar', { method: 'POST' });
    if (!r.criados) $('#kl-erro').textContent = 'Não achei conversas novas em que a equipe já tenha respondido.';
  } catch (e) { $('#kl-erro').textContent = e.message; }
  b.disabled = false; loadKl();
}
$('#kl-gerar').addEventListener('click', gerarKl);
function renderCarta(c) {
  const linhas = String(c.contexto).split('\n').map((l) => l.match(/^\[(.+?)\]\s*(Cliente|Atendimento):\s*(.*)$/)).filter(Boolean);
  $('#kl-card').innerHTML = `<div class="card" data-id="${c.id}">
    <div class="muted small">Conversa com ${esc(c.conversa || 'cliente')}</div>
    <div class="muted small">${linhas.length} mensagens de contexto · a última do cliente é a que eu respondo</div>
    <div class="kl-ctx" id="kl-ctx">${linhas.map((m, k) => `<div class="mb ${m[2] === 'Atendimento' ? 'me' : ''} ${k === linhas.length - 1 ? 'alvo' : ''}">${wpp(m[3]).replace(/ ⏎ /g, '<br>')}<span class="h">${esc(m[1])}</span></div>`).join('')}</div>
    <div class="kl-box"><b>Eu entendi:</b> ${esc(c.entendi || '—')}</div>
    <div class="kl-box"><b>Eu responderia:</b>\n${wpp(c.resposta || '—')}</div>
    ${c.real_reply ? `<details><summary>Como a equipe respondeu de verdade</summary><div class="kl-box real">${wpp(c.real_reply)}</div></details>` : ''}
    <p><b>Está certo?</b></p>
    <div class="row"><button class="primary" data-r="certo">✅ Está certo</button><button data-r="corrigir">✏️ Corrigir</button><button class="ghost" data-r="pular">Pular</button></div>
    <div id="kl-fix" class="hidden"><label for="kl-txt">Como seria a resposta certa?</label><textarea id="kl-txt" rows="4"></textarea><button class="primary" data-r="salvar">Salvar correção</button></div>
    <p class="erro" id="kl-e2"></p></div>`;
  $('#kl-txt').value = c.real_reply || '';
  const ctx = $('#kl-ctx'); if (ctx) ctx.scrollTop = ctx.scrollHeight; // abre já na mensagem que está sendo respondida (a última)
}
$('#kl-card').addEventListener('click', async (e) => {
  const r = e.target.dataset.r; const box = e.target.closest('[data-id]'); if (!r || !box) return;
  if (r === 'corrigir') { $('#kl-fix').classList.remove('hidden'); $('#kl-txt').focus(); return; }
  const body = { resultado: r === 'salvar' ? 'corrigir' : r };
  if (r === 'salvar') body.correcao = $('#kl-txt').value;
  try { await api(`/kizalearn/${box.dataset.id}/responder`, { method: 'POST', body }); loadKl(); }
  catch (err) { $('#kl-e2').textContent = err.message; }
});

// ---------- início ----------
(async () => {
  try {
    const s = await fetch('/api/sessao', { credentials: 'same-origin' }).then((r) => r.json());
    if (!s.autenticado) showLogin(); else if (s.trocarSenha) { eu = s.usuario; showCreatePassword(); } else await showApp(s.usuario);
  }
  catch { showLogin(); }
})();
