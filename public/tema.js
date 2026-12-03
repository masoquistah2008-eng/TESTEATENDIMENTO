// Aplica o tema salvo (ou o do sistema) antes de a página aparecer, para não piscar claro/escuro.
(function () {
  var t = null;
  try { t = localStorage.getItem('kiza_tema'); } catch (e) { /* sem acesso ao armazenamento */ }
  if (t !== 'dark' && t !== 'light') t = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  document.documentElement.setAttribute('data-theme', t);
})();
