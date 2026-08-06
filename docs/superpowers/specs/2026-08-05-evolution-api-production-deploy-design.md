# Deploy do wacrm em produção + conexão com Evolution API existente

**Status:** Aprovado pelo usuário em 2026-08-05, pendente de execução.

**Autor:** planejado em colaboração com Claude (Sonnet 5).

## Contexto

O wacrm (CRM para WhatsApp, Next.js + Supabase) tem hoje suporte completo a
Evolution API como provedor de WhatsApp alternativo ao Meta Cloud API,
implementado na branch `feature/evolution-api` (14 commits à frente de
`main`, HEAD `84d8a9d`). O código não depende de nenhuma variável de
ambiente para Evolution — tudo é configurado por conta, via
Settings → WhatsApp, e persistido na coluna `evolution_config` (JSONB) da
tabela `whatsapp_config` (migration `037_evolution_provider.sql`).

O usuário é iniciante em deploy/infra e já tem:

- Uma VPS na Hostinger com EasyPanel (`187.77.226.88`), painel em
  `*.ilmdzk.easypanel.host`.
- Um projeto EasyPanel chamado **"wacrm"** contendo `evolution-api`,
  `evolution-api-db` (Postgres), `evolution-api-redis` e `n8n`, todos
  rodando. O Evolution API está publicado em
  `https://wacrm-evolution-api.ilmdzk.easypanel.host`.
- Uma instância Evolution **já conectada** a um WhatsApp real (confirmado
  pelo usuário: ele mesmo conectou pensando em usar no wacrm — não é usada
  por n8n nem outra automação). O manager mostra 1.073 contatos e 73.687
  mensagens de histórico.
- Um projeto Supabase já configurado localmente (`.env.local`), que será
  reaproveitado como banco de produção.
- Nenhum domínio próprio ainda — vai usar subdomínio gratuito do EasyPanel.
- O próprio app wacrm (Next.js) **ainda não está deployado** em lugar
  nenhum além da máquina local.

## Objetivo

Colocar o wacrm no ar, publicamente acessível, conectado ao Supabase de
produção e à instância Evolution API já existente, recebendo e enviando
mensagens reais do WhatsApp do cliente.

## Decisões

| Decisão | Escolha |
|---|---|
| Onde hospedar o app wacrm | Novo serviço no mesmo projeto EasyPanel "wacrm", usando o `Dockerfile` do repo |
| Qual instância Evolution usar | A já conectada (`wacrm-evolution-api.ilmdzk.easypanel.host`) — reaproveitar, não criar nova |
| Qual projeto Supabase | O mesmo já usado em desenvolvimento |
| Domínio | Subdomínio gratuito do EasyPanel |
| Branch de deploy | `main`, após merge de `feature/evolution-api` |

## Plano de execução (alto nível)

1. **Merge `feature/evolution-api` → `main`.** A feature está completa e
   commitada; produção deve rodar a partir de `main`.
2. **Aplicar migrations pendentes no Supabase de produção**
   (`npx supabase db push`), levando o schema até
   `037_evolution_provider.sql` (colunas `provider` / `evolution_config`
   em `whatsapp_config`). Sem isso a tela Settings → WhatsApp quebra em
   produção.
3. **Criar o serviço wacrm no EasyPanel** — novo app dentro do projeto
   "wacrm", tipo Dockerfile, source = repositório GitHub, branch `main`.
   Configurar as variáveis de ambiente mínimas (build-time
   `NEXT_PUBLIC_*` e runtime: `SUPABASE_SERVICE_ROLE_KEY`,
   `ENCRYPTION_KEY`, `META_APP_SECRET` — continuam obrigatórias mesmo
   usando só Evolution, pois protegem outras partes do app: fluxo de
   API pública, template de imagens, etc.). Gerar o domínio EasyPanel
   para o app.
4. **Recuperar credenciais da instância Evolution já conectada** —
   `server_url` (`https://wacrm-evolution-api.ilmdzk.easypanel.host`),
   `instance_name` e `api_key`, obtidos no manager do Evolution ou nas
   variáveis de ambiente do serviço `evolution-api` no EasyPanel.
5. **Configurar o provedor no wacrm** — Settings → WhatsApp → aba
   Evolution API → preencher `server_url` / `instance_name` / `api_key`
   + gerar um `webhook_secret` aleatório → salvar. Como a instância já
   está conectada, não deve pedir novo QR code (validado via
   `GET /instance/connectionState/:instance`).
6. **Configurar o webhook do lado do Evolution** — apontar para
   `https://<domínio-do-wacrm>/api/evolution/webhook`, enviando o header
   `x-webhook-secret` com o mesmo valor salvo no passo 5.
7. **Teste ponta a ponta** — mensagem do WhatsApp do cliente → deve
   aparecer no inbox do wacrm; resposta pelo wacrm → deve chegar no
   WhatsApp.

## Riscos e pontos de atenção

- **Histórico não migra automaticamente.** As 73k mensagens já existentes
  na instância Evolution não entram no wacrm — o webhook só dispara para
  eventos novos a partir da configuração. Avisar o usuário antes de
  seguir, para não achar que "sumiu" histórico.
- **Multi-instância.** Precisa confirmar, no passo 4, que a instância
  Evolution do projeto "wacrm" é única (não há ambiguidade de
  `instance_name`).
- **Execução manual em painéis web.** Boa parte dos passos 3, 4 e 6
  acontece na UI do EasyPanel / manager do Evolution, fora do alcance do
  Claude Code — vão ser guiados passo a passo, mas executados pelo
  usuário.
- **Variáveis obrigatórias não relacionadas a Evolution.** `ENCRYPTION_KEY`
  e `META_APP_SECRET` são exigidas pelo app mesmo sem usar Meta Cloud
  API; precisam ser geradas/definidas para o build não falhar.

## Fora de escopo

- Migrar o histórico de mensagens antigo da instância Evolution para o
  wacrm.
- Configurar domínio próprio (fica para uma iteração futura, se o
  usuário decidir comprar um).
- Multi-tenant / múltiplos clientes no mesmo Evolution API (só um
  cliente, uma instância, por ora).
