# Deploy do wacrm em produção + conexão com Evolution API — Plano de Execução

> **Nota sobre este plano:** este roteiro guia uma tarefa de **deploy/infraestrutura**, não uma feature de código. Por isso os passos de "teste" abaixo são verificações observáveis (ex: "a página deve carregar", "o status deve virar Connected") em vez de testes automatizados — não há testes automatizados a escrever aqui, porque não há lógica de aplicação nova sendo criada.

**Goal:** Colocar o wacrm no ar publicamente no EasyPanel, conectado ao Supabase de produção e à instância Evolution API já conectada ao WhatsApp do cliente.

**Architecture:** Merge da branch `feature/evolution-api` em `main` → deploy do wacrm como novo serviço Docker no projeto EasyPanel "wacrm" → configuração do provedor Evolution API via Settings UI do próprio wacrm (sem env vars) → webhook do Evolution apontando de volta para o wacrm.

**Tech Stack:** Next.js (Docker), Supabase (já em produção), Evolution API (já em produção), EasyPanel.

## Global Constraints

- Nunca commitar segredos (chaves, tokens, senhas) em arquivos do repositório — env vars sempre vão direto no painel do EasyPanel, nunca em `.env.local` versionado.
- O projeto Supabase de produção é o mesmo já usado localmente (ref `iwtjxtdfubtviybddnyh`) — confirmado: todas as migrations `001`–`037` já estão aplicadas nele (verificado via `npx supabase migration list`).
- A instância Evolution API já está conectada ao WhatsApp real do cliente — nenhum novo QR code deve ser necessário; se a UI do wacrm pedir QR code, algo está errado (nome de instância ou API key incorretos) e o passo deve ser interrompido para investigar, não repetido às cegas.
- `ENCRYPTION_KEY` em produção **deve ser idêntica** à do `.env.local` local, porque ambos apontam para o mesmo banco — uma chave diferente torna ilegível qualquer segredo já criptografado nas tabelas.

---

### Task 1: Merge da branch `feature/evolution-api` em `main`

**Files:** nenhum arquivo é editado — é uma operação de git.

- [ ] **Step 1: Confirmar working tree limpa**

```bash
git status
```
Esperado: `nothing to commit, working tree clean` (já commitamos o spec e o plano nesta branch).

- [ ] **Step 2: Trocar para `main` e atualizar**

```bash
git checkout main
git pull origin main
```

- [ ] **Step 3: Mergear `feature/evolution-api`**

```bash
git merge feature/evolution-api --no-edit
```
Esperado: merge sem conflitos (fast-forward ou merge commit automático).

- [ ] **Step 4: Push para o GitHub**

```bash
git push origin main
```

> **Confirmar com o usuário antes deste push** — é uma ação em estado compartilhado (branch `main` remota).

---

### Task 2: Confirmar que o banco de produção está em dia

**Files:** nenhum.

- [ ] **Step 1: Listar migrations aplicadas no projeto remoto**

```bash
npx supabase migration list
```
Esperado: todo par `{"local": "NNN", "remote": "NNN"}` — nenhuma linha com `remote` vazio ou diferente do `local`. (Já verificamos isso e está tudo aplicado até `037_evolution_provider.sql` — este passo é só uma reconfirmação antes de ir ao ar.)

---

### Task 3: Preparar as variáveis de ambiente de produção

**Files:** nenhum arquivo do repo é editado — os valores vão direto no painel do EasyPanel (Task 4). Este task só organiza os valores.

**Interfaces:**
- Consome: valores já existentes em `.env.local` (não versionado, só na sua máquina).
- Produz: uma lista de env vars prontas para colar no EasyPanel na Task 4.

- [ ] **Step 1: Abrir seu `.env.local` local e ter em mãos os valores de:**
  - `NEXT_PUBLIC_SUPABASE_URL`
  - `NEXT_PUBLIC_SUPABASE_ANON_KEY`
  - `SUPABASE_SERVICE_ROLE_KEY`
  - `ENCRYPTION_KEY` — **reaproveitar o valor existente, não gerar um novo** (ver Global Constraints).
  - `META_APP_SECRET` — reaproveitar o valor existente (não é usado pelo fluxo Evolution, mas o app espera a variável definida).

- [ ] **Step 2: Decidir o domínio de produção antes de gerar `NEXT_PUBLIC_SITE_URL`**

  O EasyPanel tende a nomear domínios automáticos como `<projeto>-<serviço>.ilmdzk.easypanel.host`. Como o novo serviço vai se chamar `app` dentro do projeto `wacrm`, o domínio esperado é:

  ```
  https://wacrm-app.ilmdzk.easypanel.host
  ```

  Use esse valor para `NEXT_PUBLIC_SITE_URL`. Se o EasyPanel sugerir um nome ligeiramente diferente na Task 4, ajuste esta variável para bater com o domínio real gerado.

- [ ] **Step 3: Definir `NEXT_PUBLIC_APP_LOCALE`**

  Já é `pt-BR` no seu `.env.local` — mantenha o mesmo valor em produção.

- [ ] **Step 4: Montar a lista final de env vars** (você vai colar isso no EasyPanel na Task 4 — troque `<...>` pelos valores reais do seu `.env.local`, exceto `NEXT_PUBLIC_SITE_URL` que já está definido acima):

```
NEXT_PUBLIC_SUPABASE_URL=<valor do seu .env.local>
NEXT_PUBLIC_SUPABASE_ANON_KEY=<valor do seu .env.local>
NEXT_PUBLIC_SITE_URL=https://wacrm-app.ilmdzk.easypanel.host
NEXT_PUBLIC_APP_LOCALE=pt-BR
SUPABASE_SERVICE_ROLE_KEY=<valor do seu .env.local>
ENCRYPTION_KEY=<valor do seu .env.local — o MESMO, não gerar novo>
META_APP_SECRET=<valor do seu .env.local>
```

---

### Task 4: Criar o serviço wacrm no EasyPanel

**Files:** nenhum — ação na interface web do EasyPanel.

**Interfaces:**
- Consome: lista de env vars da Task 3; repositório `https://github.com/tanelasjr-ux/wacrm`, branch `main` (pós-merge da Task 1).
- Produz: um app publicamente acessível em `https://wacrm-app.ilmdzk.easypanel.host` (ou domínio real gerado).

- [ ] **Step 1: Entrar no projeto "wacrm" no EasyPanel**

  No painel (`187.77.226.88` ou o domínio do seu EasyPanel), vá em **Projetos → wacrm** — o mesmo projeto onde já estão `evolution-api`, `evolution-api-db`, `evolution-api-redis` e `n8n`.

- [ ] **Step 2: Criar um novo serviço do tipo App**

  Clique no botão **+** (ao lado do nome do projeto, mesmo botão usado para adicionar `evolution-api`/`n8n`). Escolha o tipo **App**. Nomeie o serviço como `app` (assim o domínio automático fica `wacrm-app...`, batendo com a Task 3).

- [ ] **Step 3: Configurar a origem do código (Source)**

  Na aba **Source** do novo serviço, escolha **GitHub**, conecte sua conta (se ainda não estiver conectada) e selecione o repositório `tanelasjr-ux/wacrm`, branch `main`.

- [ ] **Step 4: Configurar o método de build**

  Escolha **Build Method: Dockerfile** (o repositório já tem um `Dockerfile` multi-stage na raiz — não precisa configurar Node version nem comandos de build manualmente).

- [ ] **Step 5: Colar as variáveis de ambiente**

  Na aba **Environment**, cole a lista de env vars montada na Task 3, Step 4 — uma por linha, no formato `CHAVE=valor`.

- [ ] **Step 6: Configurar a porta**

  Se o EasyPanel pedir a porta interna do container, use `3000` (é o que o `Dockerfile`/`docker-compose.yml` do projeto usam).

- [ ] **Step 7: Gerar/confirmar o domínio**

  Na aba **Domains**, confirme o domínio gerado automaticamente (deve ser algo como `wacrm-app.ilmdzk.easypanel.host`, seguindo o mesmo padrão dos domínios que você já tem para `evolution-api` e `n8n`, visível em **Domínios** no menu lateral). Se o domínio real for diferente do que você colocou em `NEXT_PUBLIC_SITE_URL` na Task 3, volte na aba **Environment** e corrija.

- [ ] **Step 8: Deploy**

  Clique em **Deploy**. Acompanhe os logs de build até finalizar. Isso pode levar alguns minutos (build do Next.js).

- [ ] **Step 9: Verificar que o app está no ar**

  Abra `https://wacrm-app.ilmdzk.easypanel.host` (ou o domínio real) no navegador. Esperado: a tela de login do wacrm carrega, sem erro 502/503.

---

### Task 5: Obter as credenciais da instância Evolution já conectada

**Files:** nenhum.

**Interfaces:**
- Produz: `server_url`, `instance_name`, `api_key` — usados na Task 6.

- [ ] **Step 1: Confirmar o `server_url`**

  Já sabemos, pelo painel de **Domínios** que você mostrou: `https://wacrm-evolution-api.ilmdzk.easypanel.host`.

- [ ] **Step 2: Encontrar o `instance_name`**

  No manager do Evolution (a tela com "Connected", Contacts/Chats/Messages que você mostrou), o nome da instância normalmente aparece no topo da página ou na URL do manager. Se não estiver visível ali, abra o serviço `evolution-api` no EasyPanel → aba **Environment** e procure por uma variável como `AUTHENTICATION_API_KEY` (é a API key global) — o nome da instância é o que você usou ao criá-la (verifique em **Instances** dentro do manager do Evolution, ou na aba de configuração do serviço).

- [ ] **Step 3: Encontrar a `api_key`**

  No serviço `evolution-api` do EasyPanel → aba **Environment**, copie o valor de `AUTHENTICATION_API_KEY` (essa é a API key global usada no header `apikey` de todas as chamadas — inclusive as que o wacrm vai fazer).

- [ ] **Step 4: Anotar os três valores** em um lugar seguro (gerenciador de senhas, não em texto puro num arquivo do repo) para usar na Task 6.

---

### Task 6: Conectar o wacrm à instância Evolution API

**Files:** nenhum arquivo de código — configuração feita pela própria UI do wacrm, persistida no banco.

**Interfaces:**
- Consome: `server_url`, `instance_name`, `api_key` da Task 5.
- Produz: linha em `whatsapp_config` com `provider = 'evolution'` e `evolution_config` preenchido; usado pela Task 7 (webhook) e por `src/lib/whatsapp/send-message.ts` no envio de mensagens.

- [ ] **Step 1: Logar no wacrm em produção**

  Acesse `https://wacrm-app.ilmdzk.easypanel.host` e entre com sua conta.

- [ ] **Step 2: Ir em Settings → WhatsApp**

  No menu do wacrm, vá em **Settings → WhatsApp**.

- [ ] **Step 3: Selecionar o provedor Evolution API**

  Nas abas de provedor ("Meta" / "Evolution API"), clique em **Evolution API**.

- [ ] **Step 4: Preencher o formulário**
  - **Server URL:** `https://wacrm-evolution-api.ilmdzk.easypanel.host`
  - **Instance Name:** o valor obtido na Task 5, Step 2
  - **API Key:** o valor obtido na Task 5, Step 3
  - **Webhook Secret:** gere uma string aleatória longa (ex: rode `node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"` no seu terminal local) e cole aqui. Guarde esse valor — vai ser reutilizado na Task 7.

- [ ] **Step 5: Salvar**

  Clique em **Salvar**. A tela deve indicar o status da conexão.

- [ ] **Step 6: Verificar que já está conectado (sem pedir QR code)**

  Como a instância já está com o WhatsApp conectado, o wacrm deve mostrar status **Connected** direto, sem abrir o modal de QR code. Se aparecer o QR code, pare aqui: significa que `instance_name` ou `api_key` estão errados (não bateram com a instância já conectada) — revise a Task 5 antes de continuar.

---

### Task 7: Apontar o webhook do Evolution para o wacrm

**Files:** nenhum.

**Interfaces:**
- Consome: `webhook_secret` definido na Task 6, Step 4; domínio do wacrm da Task 4.
- Produz: eventos `messages.upsert` do Evolution chegando em `POST https://wacrm-app.ilmdzk.easypanel.host/api/evolution/webhook`.

- [ ] **Step 1: Abrir a configuração de webhook da instância**

  No manager do Evolution (mesma tela do Step 2 da Task 5), procure a seção **Webhook** (ou **Settings** da instância).

- [ ] **Step 2: Definir a URL do webhook**

  ```
  https://wacrm-app.ilmdzk.easypanel.host/api/evolution/webhook
  ```
  (ajuste para o domínio real se diferente do gerado na Task 4).

- [ ] **Step 3: Habilitar o evento `MESSAGES_UPSERT`**

  Certifique-se de que o evento de mensagens recebidas está marcado para disparar o webhook (é o único evento que a rota `src/app/api/evolution/webhook/route.ts` processa hoje — outros eventos são ignorados com um 200 OK vazio).

- [ ] **Step 4: Adicionar o header do secret**

  Se o manager do Evolution permitir configurar um header customizado por webhook, adicione:
  ```
  x-webhook-secret: <o mesmo valor gerado na Task 6, Step 4>
  ```
  Se o Evolution não suportar headers customizados nessa versão, deixe o campo `webhook_secret` vazio no wacrm (Task 6) — a validação é opcional (só roda se o campo estiver preenchido).

- [ ] **Step 5: Salvar**

---

### Task 8: Teste ponta a ponta

**Files:** nenhum.

- [ ] **Step 1: Testar mensagem recebida**

  Do celular do cliente (o WhatsApp já conectado à instância), envie uma mensagem de teste para o próprio número.

  Esperado: a mensagem aparece no inbox do wacrm (**Conversas**) em poucos segundos, com um novo contato/conversa criado se for a primeira mensagem daquele número.

- [ ] **Step 2: Testar mensagem enviada**

  Pelo wacrm, abra a conversa criada no Step 1 e responda com uma mensagem de texto.

  Esperado: a mensagem chega no WhatsApp do celular do cliente.

- [ ] **Step 3: Confirmar que o histórico antigo não afeta nada**

  Não é esperado que as 73k mensagens antigas da instância apareçam no wacrm — isso é esperado e correto (o webhook só processa mensagens novas a partir de agora). Se quiser importar o histórico antigo, isso fica fora do escopo deste plano (ver spec, seção "Fora de escopo").

- [ ] **Step 4: Commit final (se algum ajuste de env var local foi necessário)**

  Se você precisou ajustar algo no `.env.local.example` ou em qualquer arquivo do repo durante o processo, commit e push normalmente. Caso contrário, este plano termina aqui — toda a configuração de produção vive no EasyPanel e no banco, não no git.

---

## Self-Review

### Spec coverage check

| Requisito do spec | Task |
|---|---|
| Merge para `main` | Task 1 |
| Migrations aplicadas em produção | Task 2 (confirmado já feito) |
| Deploy do wacrm no EasyPanel | Tasks 3, 4 |
| Reaproveitar instância Evolution já conectada | Tasks 5, 6 |
| Webhook configurado | Task 7 |
| Teste ponta a ponta | Task 8 |
| Aviso sobre histórico não migrar | Task 8, Step 3 |
| ENCRYPTION_KEY/META_APP_SECRET obrigatórias | Task 3 |
