# MARIELA Backend

API REST (NestJS + MongoDB, runtime Bun) que sustenta o Backoffice administrativo e o MARIELA PDV da loja MARIELA.

## Requisitos

- [Bun](https://bun.sh) 1.x
- MongoDB 6+ acessível (local, container ou gerenciado)

## Configuração

Copie `.env.example` para `.env` e preencha os valores reais:

```bash
cp .env.example .env
```

Todas as variáveis aceitas são validadas na inicialização (`src/config/env.validation.ts`) — a aplicação **falha rápido e não sobe** se algo obrigatório estiver ausente, vazio ou mal formatado. Em particular:

- `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `PDV_JWT_ACCESS_SECRET`, `PDV_JWT_REFRESH_SECRET` nunca podem ser vazios/só espaços, em nenhum ambiente; em `NODE_ENV=production`, cada um precisa ter pelo menos 32 caracteres.
- ADMIN (Backoffice) e PDV (Vendedor) usam pares de segredos JWT **completamente distintos** — nunca reutilize um segredo do ADMIN para o PDV ou vice-versa; um vazamento de um nunca deve comprometer o outro domínio de identidade.

### Timezone

O processo fixa `TZ=America/Sao_Paulo` automaticamente na inicialização (`src/main.ts`) caso a variável de ambiente `TZ` não esteja definida — resolve, no nível de infraestrutura, a dependência que Dashboard/Vendas/Caixas/Coleções/Campanhas sempre tiveram do timezone do sistema operacional do host. Ainda assim, recomenda-se declarar `TZ=America/Sao_Paulo` explicitamente no ambiente/orquestrador (já presente em `.env.example` e no `Dockerfile`), para deixar essa decisão visível na configuração do host, não só implícita no código.

### Swagger (`/docs`, `/docs-json`)

Sempre habilitado fora de produção. Em `NODE_ENV=production`, fica **desabilitado por padrão** — habilite explicitamente com `SWAGGER_ENABLED=true` se houver necessidade real de consultar o schema da API em produção.

## Rodando localmente

```bash
bun install
bun run start:dev      # watch mode
```

## Testes

```bash
bun test                                        # suíte completa (integração com MongoDB real)
bun run typecheck                               # typecheck de src/ inteiro, inclusive *.spec.ts e test-utils
bunx nest build                                  # build de produção
```

A suíte é majoritariamente de integração e precisa de um MongoDB **descartável**, em replica set (transações), numa porta **diferente de 27017**. A porta 27017 é a da instância local com dados reais e é recusada sempre.

Não há destino padrão. `MONGODB_URI_TESTE` é **obrigatória**; sem ela, todo arquivo de teste que usa o banco falha na hora, com a causa. Exemplo com um `mongod` descartável na 27417:

```powershell
# terminal 1: mongod descartável (dbpath novo e vazio, só 127.0.0.1)
mongod --dbpath <pasta-vazia> --port 27417 --bind_ip 127.0.0.1 --replSet rs0tmp
# uma vez: rs.initiate({ _id: "rs0tmp", members: [{ _id: 0, host: "127.0.0.1:27417" }] })

# terminal 2
$env:NODE_ENV = "test"
$env:MONGODB_URI_TESTE = "mongodb://127.0.0.1:27417/mariela_test?replicaSet=rs0tmp"
bun --no-env-file test --preload ./src/test-utils/preload-nestjs.ts
```

Proteções (Fase 8.1; regras em `src/test-utils/destino-mongo-teste.ts`). O `bunfig.toml` carrega uma guarda global em todo `bun test`, que intercepta **toda** conexão do driver e **todo** `dropDatabase` antes de abrir qualquer socket. Ela recusa:
- `NODE_ENV` diferente de `test`;
- `mongodb+srv://`, hosts `*.mongodb.net` (Atlas) e URIs com usuário ou senha;
- hosts que não sejam locais (`127.0.0.1`, `localhost`, `::1`). Um serviço de CI só é aceito com `CI=true` e o nome exato em `MONGODB_TESTE_HOSTS_AUTORIZADOS`;
- a porta 27017, inclusive implícita (URI sem porta);
- bancos fora de `mariela_test*`, `mariela_ci_*` e `mariela_e2e_*`. Num `dropDatabase`, vale o nome do banco que seria apagado.

O CI do GitHub Actions sobe o MongoDB do runner na porta 27018 (`.github/workflows/ci.yml`).

Os contratos da Fase 8.1 estão em [`docs/contratos-fase-8-1.md`](docs/contratos-fase-8-1.md):
- exclusão de produto com estoque (409 `PRODUCT_HAS_STOCK`);
- `idempotencyKey` em `POST /produtos`;
- versão e commit no `/health`;
- `GET /estoque/movimentacoes`.

## Criar um administrador (interativo)

Criar ADMIN é operação **exclusiva do desenvolvedor**, na máquina local. Não existe rota HTTP, tela no Backoffice nem no PDV para isto, de propósito. O jeito simples:

```bash
bun run admin:criar
```

O comando pergunta, nesta ordem:

1. E-mail do novo ADMIN, nome, senha e a repetição da senha. A senha **não aparece na tela** (nem asteriscos). Cada campo tem até 3 tentativas e as regras são as mesmas do `seed:admin`: e-mail válido, nome de até 120 caracteres, senha de 8 a 200 caracteres.
2. Mostra o **nome do banco de destino** (nunca a URI), se ele é de teste ou **PROTEGIDO**, e de onde veio a configuração. Pede para digitar o nome do banco; num banco protegido (produção ou desconhecido), pede o nome **de novo**.
3. Faz uma consulta somente leitura. Se o e-mail já existe, avisa e termina sem alterar nada (código 1). Senão, mostra o resumo (e-mail, nome, perfil, código previsto, banco; a senha só como "definida") e pede para digitar `CRIAR`. Qualquer outra resposta cancela.

- **Cancelar:** Ctrl+C em qualquer pergunta, ou não digitar `CRIAR` no fim. Nada é gravado antes da confirmação final (código 4).
- **Não é preciso definir `ADMIN_EMAIL`, `ADMIN_NAME`, `ADMIN_PASSWORD` nem `ADMIN_SEED_CONFIRM`:** essas variáveis são ignoradas por este comando.
- **Banco:** usa a `MONGODB_URI` do terminal. Na falta dela, lê **somente** a chave `MONGODB_URI` do `.env` do backend; nenhuma outra chave do arquivo é carregada.
- **Proteções e criação:** as mesmas do `seed:admin`, com o mesmo serviço de criação:
  - recusa rodar a partir de `dist/`, com `NODE_ENV=production`, no Render ou em container;
  - recusa `mariela_dev_local`;
  - o nome digitado precisa ser exatamente o banco da URI;
  - banco protegido exige a segunda confirmação;
  - hash Argon2id;
  - não cria duplicado;
  - grava o evento `ADMIN_CREATED`.
- **Terminal:** exige um terminal interativo; entrada por arquivo ou pipe é recusada. Para automação, use o `seed:admin` abaixo.
- **Códigos de saída:** `0` criado, `1` já existe, `2` recusado, `3` falha, `4` cancelado.

## Primeiro administrador (seed, não interativo)

Não existe rota HTTP para criar usuário ADMIN, de propósito. Além do `admin:criar` acima, há o script não interativo:

```bash
# dry-run (padrão, somente leitura): diz se o e-mail já existe e qual seria o código USR-####
MONGODB_URI=... ADMIN_EMAIL=admin@mariela.com ADMIN_NAME="Administradora" bun run seed:admin --banco <banco-da-MONGODB_URI>

# cria — a confirmação repete o MESMO e-mail
MONGODB_URI=... ADMIN_EMAIL=admin@mariela.com ADMIN_NAME="Administradora" ADMIN_PASSWORD="uma-senha-forte" \
ADMIN_SEED_CONFIRM=admin@mariela.com bun run seed:admin --banco <banco> --apply [--confirmar-producao <banco>]
```

- **Não lê o `.env`** (`bun --no-env-file`): `MONGODB_URI` e as `ADMIN_*` vêm só do processo — uma senha esquecida num `.env` nunca é usada sem querer.
- Mesmas guardas de `admin:desativar`: `--banco` igual ao banco da URI, `mariela_dev_local` recusado, dry-run por padrão, `--confirmar-producao <nome-exato>` para escrever em banco protegido, recusa em `dist/`/`NODE_ENV=production`/Render/container.
- Contexto mínimo (Fase 60.4.3.2.1): só os models `usuarios`, `sequencias` e `eventos_auth`, sem `AppModule`, sem criar coleções nem índices (`autoIndex`/`autoCreate` desligados, nenhum `syncIndexes`). O `--apply` escreve só o incremento da sequência `usuario`, o documento do usuário e o evento de auditoria `ADMIN_CREATED` (origem e, se informado, `ADMIN_SEED_EXECUTOR` — nunca senha ou hash).
- Idempotente — com o e-mail já existente não altera nada (nem consome a sequência nem grava evento) e sai com **código 1**. Senha de 8 a 200 caracteres; nunca impressa. Códigos de saída: `0` criado (ou seria), `1` já existe, `2` recusado antes de conectar, `3` falha.

## Redefinir a senha de um administrador

Também sem rota HTTP. `bun run admin:reset-password` grava a nova senha (Argon2id), revoga **todas** as sessões (refresh tokens) do usuário e registra o evento `ADMIN_PASSWORD_RESET` em `eventos_auth` (origem, executor, sessões revogadas — nunca senha, hash ou token). Só altera `senhaHash`; só atua sobre ADMIN.

```bash
# dry-run (padrão, somente leitura): mostra o alvo, se está ativo e quantas sessões seriam revogadas
MONGODB_URI=... ADMIN_EMAIL=alvo@exemplo.com bun run admin:reset-password --banco <banco-da-MONGODB_URI>

# aplica — a confirmação repete o MESMO e-mail
MONGODB_URI=... ADMIN_EMAIL=alvo@exemplo.com ADMIN_PASSWORD="nova-senha-forte" ADMIN_RESET_CONFIRM=alvo@exemplo.com \
[ADMIN_RESET_EXECUTOR="quem executa"] bun run admin:reset-password --banco <banco> --apply [--confirmar-producao <banco>]
```

- Mesmas guardas de `seed:admin`/`admin:desativar`: não lê o `.env`, `--banco` igual ao banco da URI, `mariela_dev_local` recusado, dry-run por padrão, `--confirmar-producao <nome-exato>` para escrever em banco protegido, recusa em `dist/`/`NODE_ENV=production`/Render/container. Contexto mínimo (`usuarios`, `refresh_tokens`, `eventos_auth`), sem `AppModule` nem workers.
- Senha de 8 a 200 caracteres; nunca impressa. Repetir é seguro (mesmo estado final; cada execução fica auditada).
- Códigos de saída: `0` redefinida (ou seria), `1` alvo inexistente/não ADMIN ou sessões remanescentes, `2` recusado antes de conectar, `3` falha (a saída diz se a senha já foi gravada).
- **Limitação:** um access token JWT já emitido continua válido até expirar (`JWT_ACCESS_EXPIRES_IN`). Um ADMIN inativo recebe a senha nova, mas continua sem login.

## Desativar um administrador

Também sem rota HTTP. `bun run admin:desativar` grava `ativo: false`, revoga **todas** as sessões (refresh tokens) do usuário e registra o evento `ADMIN_DEACTIVATED` em `eventos_auth` (motivo, executor, sessões revogadas). O documento, a senha, o perfil e todo o histórico são preservados. Só desativa ADMIN.

```bash
# dry-run (padrão, somente leitura): mostra o estado e o que seria feito
ADMIN_EMAIL=alvo@exemplo.com bun run admin:desativar --banco <banco-da-MONGODB_URI>

# aplica — a confirmação repete o MESMO e-mail; o motivo é obrigatório
ADMIN_EMAIL=alvo@exemplo.com ADMIN_DEACTIVATE_CONFIRM=alvo@exemplo.com \
ADMIN_DEACTIVATE_REASON="motivo" [ADMIN_DEACTIVATE_EXECUTOR="quem executa"] \
  bun run admin:desativar --banco <banco> --apply [--confirmar-producao <banco>]
```

- Também não lê o `.env` (`bun --no-env-file`): `MONGODB_URI` e as `ADMIN_*` vêm só do processo.
- `--banco` precisa ser exatamente o banco da `MONGODB_URI`; `mariela_dev_local` é recusado; em banco protegido (produção ou não reconhecido como teste local) o `--apply` exige também `--confirmar-producao <nome-exato>`. Recusa rodar a partir de `dist/`, com `NODE_ENV=production`, no Render ou em container.
- Idempotente: reexecutar não duplica o evento; se o usuário já estava inativo, só revoga sessões remanescentes (evento `ADMIN_SESSIONS_REVOKED` quando houver alguma). Uma falha no meio é relatada com a etapa; reexecutar conclui.
- Login e renovação de sessão passam a ser recusados na hora. **Limitação:** um access token JWT já emitido continua válido até expirar (`JWT_ACCESS_EXPIRES_IN`, padrão 15 min) — o guard é stateless.
- Não há comando de reativação.

## Health check

`GET /health` (fora do prefixo `/api/v1`) — responde:

- `200` com `{ status: "ok", database: { status: "up" } }` quando a API e a conexão com o MongoDB estão operacionais;
- `503` com `{ status: "degradado", database: { status: "down" } }` quando o MongoDB está inacessível.

Adequado tanto como *liveness* (o processo respondeu) quanto *readiness* (o banco está acessível) num único endpoint — não há distinção entre os dois papéis além do código HTTP, deliberadamente simples para o estágio atual de operação (uma única instância).

## Deploy com Docker

```bash
docker compose up --build -d
```

Sobe a API (`Dockerfile`, multi-stage, usuário não-root, `HEALTHCHECK` embutido usando `/health`) e um MongoDB autenticado num único host — o cenário mais simples de implantação para a loja física. `docker-compose.yml` espera um `.env` já preenchido no diretório do projeto (`env_file: .env`), incluindo as 4 credenciais do MongoDB descritas em `.env.example` (usuário root administrativo + usuário de aplicação, escopado só ao banco `mariela` — ver comentários lá e em `docker/mongo-init/init-mariela-user.js`).

A porta do MongoDB (27017) é publicada só em `127.0.0.1` (loopback do próprio host) — suficiente para `mongosh`/`mongodump` administrativos locais, mas não alcançável pela rede; combinado com a autenticação, mesmo quem alcançar essa porta pelo host precisa de credencial válida.

> O `Dockerfile`/`docker-compose.yml` (incluindo a autenticação do MongoDB da Etapa 28) foram escritos e revisados mas **não foram validados com um build/subida reais** (ambiente de desenvolvimento sem Docker disponível) — valide `docker compose up --build` antes do primeiro uso em produção, prestando atenção especial à criação do usuário de aplicação (só acontece na primeira inicialização, com o volume vazio).

Para um deploy sem Docker, compile e rode diretamente:

```bash
bun run build
bun run start:prod
```

## Mídia (imagens e vídeos) — Cloudflare R2

O backend **não recebe arquivos**: ele autoriza o envio, confere o resultado no R2 e registra a mídia. O arquivo vai direto do Backoffice ao bucket por uma URL pré-assinada; o MongoDB guarda só metadados e URLs públicas.

- **Galeria por variante (Fase 7):**
  - cada variante tem a sua galeria de imagens (até 10, com ordem e principal próprias); o vídeo (1) é do produto;
  - a capa do produto é a principal da primeira variante com fotos;
  - endpoints em `/api/v1/produtos/:id/midias/*`, só `ADMIN`.
- **Exclusão:** o `DELETE` tira a mídia da galeria **e exclui o arquivo do R2**. Se o R2 falhar, a resposta traz `arquivoPendente: true` e a exclusão é retomada por novo `DELETE` ou por `bun run midias:limpar-abandonadas`.
- **Variáveis:** `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME`, `R2_PUBLIC_BASE_URL` (as cinco); `R2_CONNECTION_TIMEOUT_MS`, `R2_REQUEST_TIMEOUT_MS`, `R2_MAX_ATTEMPTS` (opcionais).
- **Comandos:**
  - `bun run midias:verificar-r2`: configuração, sem rede;
  - `bun run midias:limpar-abandonadas --banco <banco> [--apply]`: uploads abandonados e exclusões pendentes; `--apply` só em banco de teste local.

Estrutura, contratos, fluxo de upload, regras de segurança, CORS do bucket, homologação com o R2 real e diagnóstico: ver [`docs/galeria-midia.md`](docs/galeria-midia.md).
## Backup e recuperação do MongoDB

Produção roda no MongoDB Atlas, plano **Free (M0)** — que **não** oferece Cloud Backup/snapshots nativos (confirmado na documentação oficial da MongoDB, Fase 29-FI.1). O mecanismo em uso é `mongodump`/`mongorestore` agendado externamente, com script pronto e testado em `ops/backup/` (scripts operacionais, fora do backend — nunca uma dependência do projeto). Procedimento completo, política de retenção e checklist de validação de restore: ver [`docs/backup-mongodb.md`](docs/backup-mongodb.md).

Se o MongoDB de produção migrar para auto-hospedado (ex.: dentro do próprio `docker-compose.yml` acima) ou para um tier Atlas com Cloud Backup nativo (M10+/Flex), reavaliar se os scripts em `ops/backup/` continuam necessários ou se o backup nativo do provedor passa a ser suficiente.

## CI/CD

`.github/workflows/ci.yml` roda em todo Pull Request e todo push em `main`: instalação determinística (`bun install --frozen-lockfile`), typecheck, suíte completa (contra um MongoDB de serviço do próprio runner), build de produção e audit de dependências (`bun audit`). O audit roda completo, sem nenhuma exceção: qualquer advisory, de qualquer gravidade, reprova o workflow (a antiga exceção `GHSA-g3hv-75wg-m249` foi removida na Etapa 5.4.3). Não há deploy automático — esse é um passo manual/operacional separado (ver seção "Deploy com Docker" acima).

## Arquitetura

- **Backoffice** (`/auth/*`, demais rotas sob `/api/v1`): identidade `Usuario`, guard `JwtAuthGuard` + `RolesGuard`.
- **MARIELA PDV** (`/pdv/*`): identidade `Vendedor`, guard `PdvJwtAuthGuard` — domínio de autenticação **completamente isolado** do Backoffice (segredos JWT distintos, nunca compartilhados).
- MongoDB via Mongoose; cada módulo de domínio registra seus próprios schemas via `MongooseModule.forFeature`.
- Cadastro central de cores/tamanhos/categorias, unicidade case-insensitive, validação nos fluxos de Produtos/Estoque e o risco residual de concorrência (sem transações multi-documento, por decisão arquitetural): ver [`docs/configuracoes-cores-tamanhos.md`](docs/configuracoes-cores-tamanhos.md).
- Formas de pagamento: cinco códigos fechados (Fase 5.1), regras de adquirente/parcelas/FIADO/gaveta e filtro por todas as linhas (Fase 8.6): ver [`docs/formas-pagamento.md`](docs/formas-pagamento.md).
- Contratos da Fase 8.6 (vendas sempre paginadas, pendências de vendas, lote de tamanhos, fiado no caixa, contas a receber, troca de senha, `X-Request-Id`, mídia no `/health`): ver [`docs/contratos-fase-8-6.md`](docs/contratos-fase-8-6.md).
- Endereço do cliente (Etapa 6.1): formato, cidade/UF obrigatórias quando há endereço, CEP, remoção pelo `PUT` completo e erros: ver [`docs/clientes-endereco.md`](docs/clientes-endereco.md).
