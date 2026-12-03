# Converse com Kiza

Site privado (só você acessa) onde a Kiza:

1. **conecta ao WhatsApp do atendimento** por QR Code (aba *WhatsApp*);
2. **aprende** com as mensagens novas (manual vivo na aba *Aprendizado*);
3. **conversa com você** e resolve coisas (aba *Conversar*): lê conversas, busca NF, prepara respostas;
4. **nunca envia nada sozinha**: ela cria rascunhos e você aprova na aba *Aprovações*.

## Como funciona

```
WhatsApp do atendimento ──(Baileys ou Uazapi)──▶ SQLite embutido do Node (/data)
                                                    │ aprendizado automático (a cada 30 min, se há msgs novas)
                                                    ▼
Você ──▶ site ──▶ Kiza (cérebro CEREBRO_*) ──ferramentas──▶ conversas · ensinamentos · rascunhos · ssw-api (NF/CTRC)
```

Ferramentas da Kiza: `listar_conversas`, `ver_conversa`, `buscar_mensagens`, `salvar_ensinamento`, `propor_envio` (só rascunho) e, se `SSW_API_URL`/`SSW_API_KEY` estiverem definidas, `consultar_nota_ssw` (somente leitura, via [ssw-api](https://github.com/msantospy/ssw-api), que já guarda o login do SSW).

## Atendimento em equipe (aba Conversas) e Kiza-Learn

- **Conversas**: caixa de entrada para a equipe (3 pessoas), no estilo de um CRM: lista (Não lidos / Todos / Recente / Marcados), conversa, e à direita a **Kiza**: o que o cliente quer, sugestão de resposta ("Usar na resposta"), dados já informados, o que falta pedir e responsável. A equipe responde pelo site (a mensagem sai pela linha do atendimento, assinada com o nome de quem enviou) — a Kiza só sugere, nunca envia.
- **Login por pessoa**: cada um entra com o próprio nome e senha (mínimo de 8 caracteres, guardada só como hash scrypt). No **primeiro acesso** (ou se esquecer a senha) entre com seu nome + a `APP_PASSWORD` (a "senha da equipe"/chave-mestra) e crie a sua. Pessoa nova faz o mesmo e passa a constar na equipe. Quem enviou, aprovou ou recusou fica registrado com o nome. Clique no avatar para trocar a senha ou editar a equipe (quem sai da lista perde o acesso). Dica: depois que todos criarem a própria senha, troque a `APP_PASSWORD` e guarde-a só com a dona.
- **Kiza-Learn**: a Kiza escolhe uma conversa antiga em que a equipe já respondeu, diz o que entendeu e como responderia; a equipe marca *Está certo* ou *Corrigir*. Os exemplos validados entram no prompt da Kiza. Não é gravado nada fora do banco do atendimento.
- A análise da conversa e o Kiza-Learn enviam o texto da conversa ao provedor de IA configurado (somente gratuitos por padrão), só quando alguém abre a conversa ou pede perguntas.

## Variáveis de ambiente

Veja [.env.example](.env.example). As do cérebro têm os mesmos nomes da Kiza:

| Variável | Para quê |
|---|---|
| `APP_PASSWORD` | Chave-mestra da equipe (obrigatória): serve para o primeiro acesso, para quem esqueceu a senha e para cadastrar pessoas novas; depois cada um usa a senha própria |
| `SESSION_SECRET` | Assina o cookie de login (defina, senão os logins caem a cada reinício) |
| `CEREBRO_SO_GRATIS` | Padrão **ligado**: só usa provedores gratuitos (`google`, `nvidia`, `groq`, `openrouter`); Claude e Vercel nunca entram, mesmo com chave no ambiente. Use `0` para liberar |
| `CEREBRO_PROVEDOR` / `CEREBRO_MODELO` / `CEREBRO_API_KEY` | Provedor, modelo e chave do principal. Modelo vazio = o padrão da Kiza (`gemini-3.1-flash-lite`, `nvidia/nemotron-3-ultra-550b-a55b`, `openai/gpt-oss-120b`, `nvidia/nemotron-3-ultra-550b-a55b:free`), conferido na lista do provedor. Uma `CEREBRO_API_KEY` de outro provedor (ex.: `sk-ant-` com `CEREBRO_PROVEDOR=groq`) é ignorada |
| `CEREBRO_FALLBACKS` | `provedor:modelo,provedor` — tentados em ordem se o principal falhar; o que sobrar com chave entra no fim (google, nvidia, groq, openrouter). Quem falha fica uns segundos de molho. Usam a chave própria de cada provedor (`GROQ_API_KEY`, `GOOGLE_API_KEY`, `NVIDIA_API_KEY`, `OPENROUTER_API_KEY`, `VERCEL_AI_GATEWAY_KEY`) |
| `N8N_RASTREIO_URL` / `N8N_RASTREIO_TOKEN` / `N8N_RASTREIO_HEADER` | Webhook do n8n que consulta o banco (opcional). Liga a ferramenta `consultar_rastreio`. Recebe `POST {"coleta":"GRU 054200"}`, `{"nota_fiscal":"123"}` ou `{"ctrc":"GRU103058-2"}`; o token vai no cabeçalho (padrão `x-api-key`) |
| `DATA_DIR` | Pasta de dados. Na Railway: `/data` com um Volume |
| `BACKUP_RETENCAO` | Quantos backups diários do banco manter (padrão 7) |
| `WA_RESPONDER_SOMENTE` | Número(s) (com DDD, separados por vírgula) para os quais a Kiza responde **sozinha** no WhatsApp, como assistente. Ex.: `11 94259-9240`. Vazio = não responde a ninguém. Clientes e grupos são só lidos (para aprender); qualquer envio a eles passa por aprovação. As mensagens desse número não entram no aprendizado |
| Interruptor "Meu número como cliente" | Aba WhatsApp. **Ligado (padrão)**: o número de WA_RESPONDER_SOMENTE é tratado como qualquer cliente (aparece em Conversas, entra no aprendizado, a Kiza não responde sozinha; envios só com aprovação). Desligado: volta a ser a conversa pessoal com a Kiza. Fica no log de auditoria |
| `RASCUNHOS_AUTO` | `1` = a Kiza prepara sozinha uma resposta para cada cliente que escreve (conversas individuais, mensagens recentes) e a coloca na aba **Aprovações**; nada é enviado sem o seu OK. Padrão: desligado, pois o texto da conversa vai ao provedor de IA. Ajustes: `RASCUNHOS_IGNORAR` (conversas internas), `RASCUNHOS_ESPERA_SEG` (45), `RASCUNHOS_MAX_HORA` (30) |
| `SYNC_DIAS` / `SYNC_CADA_MIN` | Sincronização automática do histórico (modo Uazapi): ao ligar o servidor traz pelo menos `SYNC_DIAS` dias de conversas (padrão **7**); depois confere o último dia a cada `SYNC_CADA_MIN` minutos (padrão 30) e quando alguém abre o site. Sem precisar clicar em "Importar" |
| `WA_DRIVER` | `baileys` (padrão) ou `uazapi` |

Não usadas aqui (são de outras partes da Kiza): `CEREBRO_PERFIL`, `DATABASE_PATH` (este app tem banco próprio, para não misturar com o da Kiza), Discord, Mercado Pago, `MC_BRIDGE_TOKEN`, `DESENHO_API_KEY`, `PUBLIC_BASE_URL`, `DIVULGACAO_APROVADORES`.

## Deploy na Railway

1. *New Project → Deploy from GitHub repo* → este repositório. O `railway.json` já define o start e o healthcheck (`/health`).
2. **Volume**: *Settings → Volumes → New Volume* montado em `/data`. **Sem volume, a sessão do WhatsApp e o histórico somem a cada deploy.**
3. *Variables*: `APP_PASSWORD`, `SESSION_SECRET`, `DATA_DIR=/data`, `CEREBRO_*`, e o que mais precisar.
4. *Settings → Networking → Generate Domain*, abra o site, entre com a senha e vá em **WhatsApp → Gerar QR**.
5. No celular do atendimento: WhatsApp › **Aparelhos conectados** › **Conectar um aparelho** › leia o QR.

Mantenha **uma réplica só** (a sessão do WhatsApp não pode rodar em duas instâncias ao mesmo tempo).

## WhatsApp: dois modos

- **`baileys` (padrão)**: o QR aparece no site e a conexão fica neste servidor. Biblioteca **não oficial** de WhatsApp Web: existe risco de o WhatsApp restringir o número. A Kiza não marca mensagens como lidas e não aparece "online".
- **`uazapi`**: usa a instância Uazapi da empresa (`UAZAPI_URL`, `UAZAPI_TOKEN`). Formato do webhook (`message.chatid`, `text`, `fromMe`, `isGroup`) e do envio (`POST /send/text` com `{number, text}`, cabeçalho `token`) conferidos nos workflows do n8n da empresa. **Mensagens novas chegam por webhook**: na Uazapi, aponte o webhook (evento `messages`, excluindo `wasSentByApi`) para `https://SEU-DOMINIO/api/webhooks/uazapi?secret=UAZAPI_WEBHOOK_SECRET`. Neste modo o botão *Desconectar* é bloqueado (a linha é a do atendimento) e *Conectar* não mexe numa instância já conectada.

## Segurança e privacidade

- Tudo (menos `/health` e o webhook) exige login por pessoa; cookie `HttpOnly` + `SameSite=Strict` assinado (HMAC) com o nome da pessoa; trocar a senha derruba as outras sessões dela; 5 senhas erradas bloqueiam o IP por 15 min; mutações exigem o cabeçalho `X-Requested-With`; `GET /api/auditoria` mostra quem fez login, trocou senha, aprovou ou recusou envios.
- A Kiza nunca envia mensagem sem o seu clique em *Aprovar e enviar* (e só uma vez por rascunho).
- Mensagens de clientes são tratadas como **dados**, nunca como instruções (proteção contra prompt injection), mas ainda assim revise os rascunhos.
- **Dados de clientes (LGPD):** as mensagens ficam no SQLite do Volume e, quando a Kiza lê conversas ou aprende, **trechos são enviados ao provedor de IA** escolhido. O aprendizado usa apelidos ("Conversa 1") em vez de telefone/nome e pede ao modelo para não guardar CNPJ/CPF/endereço no manual.
- Chaves ficam só em variáveis de ambiente; nada é gravado no repositório.

## Rodar local

```bash
npm install            # Node >= 22.13 (o banco usa o node:sqlite embutido, sem compilar nada)
cp .env.example .env   # preencha (ou exporte as variáveis)
npm start              # http://localhost:3000
npm test               # 12 testes (banco, login, ferramentas, rascunhos, cérebro, webhook, backup)
```

## Limitações conhecidas

- Mídia (imagem, PDF, áudio) é guardada só como marcador (`[imagem]`, `[documento: nf.pdf]`), sem baixar nem ler o conteúdo.
- O histórico anterior à conexão depende do que o WhatsApp entrega na primeira sincronização; o aprendizado cresce com as mensagens novas.
- O formato de `CEREBRO_FALLBACKS` aqui é `provedor:modelo`; se a Kiza usa outro formato, ajuste o valor.

### Arquivos das conversas
Imagem, figurinha, áudio, vídeo e documento aparecem no próprio chat. O arquivo só é baixado da Uazapi quando alguém **abre** a conversa (ela guarda ~2 dias) e fica em `DATA_DIR/media` (use o Volume): apagado se não for aberto por 90 dias ou se passar de 2 GB. Só tipos seguros abrem na página; qualquer outro vira download. Nada disso vai para provedor de IA.

### Transcrição de áudio (grátis, só ao clicar)
Em cada áudio há **🎤 Transcrever**. Só o áudio daquela mensagem vai ao provedor (nenhum nome, telefone ou texto do cliente junto): primeiro **Gemini** (usa `GOOGLE_API_KEY`; entende o vocabulário da transportadora, números em dígitos, marca `[inaudível]` e `[?]` em vez de chutar); se falhar, **Whisper large-v3 no Groq** (`GROQ_API_KEY`). O resultado fica guardado (não gasta cota de novo) e o link "conferir com outro motor" refaz com o outro provedor. Texto que parece inventado em áudio mudo/curto leva aviso. Limite de 40 transcrições por hora para proteger a cota gratuita. `TRANSCRICAO_MOTORES=google` restringe a um só provedor. Os provedores gratuitos podem usar o conteúdo enviado para melhorar seus produtos: se algum cliente falar de algo sensível, não transcreva.
O Gemini usa os modelos que a sua chave enxerga (consulta a lista, prefere os estáveis e "flash"; guarda por 6 h) e tenta de novo se o modelo estiver sobrecarregado (503). `TRANSCRICAO_MODELO` fixa um modelo específico.
