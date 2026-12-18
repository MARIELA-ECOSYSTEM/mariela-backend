# Galeria de mídia por variante e Cloudflare R2 (Fase 7)

O backend **não recebe arquivos**. Ele autoriza o envio, confere o resultado e registra a mídia. O arquivo vai
direto do Backoffice para o bucket do Cloudflare R2 por uma URL pré-assinada. O MongoDB guarda só metadados e URLs
públicas; nada de mídia fica no disco do servidor.

## 1. Estrutura definitiva

Cada **variante** tem a sua galeria de **imagens**; o **vídeo** é do produto. Tudo fica embutido no documento do
produto (uma escrita atômica por operação, concorrência otimista pelo `__v`).

```text
Produto
├── variantes[]
│   └── midiaPrincipalId: string | null    ← principal da galeria DESTA variante
└── midias[]                                ← todas as mídias ativas
    ├── _id        (= uploadId, UUID)
    ├── tipo       "image" | "video"
    ├── varianteId ObjectId (imagem: obrigatório) | null (vídeo)
    ├── ordem      posição dentro da galeria da própria variante
    ├── chave      products/{produtoId}/{uploadId}.{ext}
    ├── url        R2_PUBLIC_BASE_URL + "/" + chave
    ├── contentType, tamanho, nomeOriginal, criadoEm, criadoPor
```

Regras de leitura (`src/modules/produtos/utils/midias.util.ts`, única fonte):

- **Principal da variante:** `variante.midiaPrincipalId`, se for uma imagem dela; senão, a primeira imagem da variante
  pela ordem; `null` se ela não tem imagens.
- **Capa do produto:** a principal da primeira variante (na ordem das variantes) que tem imagens. É o `imagem` do PDV e o
  `foto` do Estoque.
- **Foto da variante:** é o `foto` de cada variante no PDV e a foto copiada no item da venda.

Ciclo de vida de cada arquivo em `uploads_midia` (um registro por chave assinada):

```text
pendente ──► confirmando ──► confirmado ──► removido (objetoExcluidoEm = data da exclusão no R2)
   │                                            └── objetoExcluidoEm = null → exclusão PENDENTE
   ├──► descartado   (assinatura falhou, ou abandonado e limpo)
   └──► limpando ──► descartado / pendente   (reserva da limpeza)
```

Campos eliminados na Fase 7 (não existem mais em schema, DTO, resposta, mock nem tela): `variante.foto`,
`variante.video`, `Produto.fotoPrincipalVarianteId`, `Produto.midiaPrincipalId`, `midia.origem` (e a origem
"legado"), o endpoint `POST /media/presigned-upload`, `PATCH /produtos/:id/foto-principal`,
`PATCH /produtos/:id/midias/:midiaId` (reassociação) e o comando `midias:migrar-legado`. Não há migração: o sistema
não tinha dados reais a preservar.

## 2. Endpoints (todos exigem `ADMIN` do Backoffice; o token do PDV é recusado com 401)

| Método e rota | Corpo | Resposta |
|---|---|---|
| `POST /produtos/:id/midias/uploads` | `{ fileName, contentType, kind, size, varianteId?, substituiMidiaId? }` | `200 { uploadId, uploadUrl, method: "PUT", headers, expiresIn: 600 }` |
| `POST /produtos/:id/midias/uploads/:uploadId/confirmacao` | `{ principal?, substituiMidiaId? }` | `201 { midia, midias, variantes }` |
| `GET /produtos/:id/midias` | — | `200 { midias, variantes }` |
| `PUT /produtos/:id/midias/principal` | `{ midiaId }` | `200 { midias, variantes }` |
| `PUT /produtos/:id/midias/ordem` | `{ varianteId, midiaIds }` | `200 { midias, variantes }` |
| `DELETE /produtos/:id/midias/:midiaId` | — | `200 { midias, variantes, arquivoPendente }` |

- `varianteId` é **obrigatório** para `kind: "image"` e **proibido** para vídeo. Ele é fixado na solicitação e a
  confirmação não o troca: o corpo da confirmação não aceita `varianteId`, e o whitelist global recusa com 400.
- `variantes` é a lista de **todas** as variantes do produto, na ordem delas, com a principal efetiva de cada uma:
  `[{ varianteId, midiaPrincipalId }]`.
- `midias` vem na ordem de exibição: imagens variante a variante, cada galeria pela sua `ordem`, e por último o vídeo.
- `PUT principal`: a imagem passa a ser a principal **da variante a que pertence**. Vídeo dá 400; mídia inexistente
  dá 404.
- `PUT ordem`: `midiaIds` precisa ser **exatamente** o conjunto atual de imagens daquela variante. Se faltar alguma,
  sobrar alguma, houver repetida, vídeo ou imagem de outra variante, a resposta é 400.
- `substituiMidiaId`: a nova mídia troca uma ativa do mesmo tipo e, se for imagem, da mesma variante. Ela herda a
  ordem e a principal e não consome vaga. O arquivo substituído é excluído do R2.
- **Remover variante com fotos** (`DELETE /produtos/:id/variantes/:varianteId`): 422 `VALIDATION_ERROR`. As fotos
  saem antes, pela galeria, que também exclui os arquivos.

## 3. Fluxo de upload

1. **Solicitação.** O backend valida o tipo, a extensão (pelo `fileName`), o tamanho, a variante e as vagas, contando
   as reservas de envios ainda não confirmados. Depois cria o registro `pendente` com a variante e devolve a URL
   assinada. A galeria não muda.
2. **`PUT uploadUrl`** direto ao R2, com **exatamente** os `headers` devolvidos (`Content-Type` e
   `Cache-Control: public, max-age=300` — Fase 7.1). O `Content-Length` precisa ser igual ao `size`. Os três estão
   na assinatura: qualquer diferença faz o R2 responder 403. A URL vale **10 minutos**.
3. **Confirmação.** O backend:
   - lê no R2 o `HeadObject` (existência, tamanho, tipo), os primeiros bytes (assinatura real do formato) e o objeto
     inteiro com `If-Match` no ETag;
   - valida a estrutura e decodifica o arquivo num subprocesso isolado;
   - reserva o registro (`confirmando`) e grava a mídia no produto numa escrita só, revalidando ali dentro a variante,
     o limite, a substituição e a principal.

   Repetir a confirmação é idempotente.

O nome original nunca entra na chave: ela é `products/{produtoId}/{UUID}.{extensão canônica}`. Isso impede colisão,
path traversal e chaves previsíveis. O cliente nunca informa bucket, chave nem URL; esses campos no corpo são
recusados com 400.

## 4. Exclusão e consistência

O produto é a fonte da verdade. A ordem de um `DELETE` é:

1. a mídia sai da galeria (e da principal da variante) numa escrita só do produto;
2. o registro vira `removido`;
3. o objeto é excluído do R2 e `objetoExcluidoEm` é registrado.

Se o passo 3 falhar, a resposta é `200` com `arquivoPendente: true`. Nada fica silencioso:

- a mídia já saiu da galeria e o registro fica `removido` com `objetoExcluidoEm: null`;
- repetir o `DELETE` da mesma mídia retoma a exclusão (é idempotente: com o arquivo já excluído, responde 200 sem
  excluir de novo);
- `bun run midias:limpar-abandonadas --banco <banco> [--apply]` também conclui as exclusões pendentes. Fase 8.6
  (B-04): fora do banco local de testes, `--apply` só roda com `--confirmar-producao <banco>` repetindo exatamente o
  nome do banco; sem isso o comando recusa (simular, sem `--apply`, continua livre);
- **manutenção automática da galeria (Fase 8.6, B-05):** o próprio Backend retoma as exclusões pendentes a cada
  10 minutos (primeira rodada 60 s após subir), em lotes de 50, um ciclo por vez por processo. Não roda nos testes
  (`NODE_ENV=test`) nem sem o R2 configurado.

**Exclusão do produto (Fase 8.6, B-14).** Excluir um produto (exige estoque zero, Fase 8.1) também remove as fotos e
vídeos dele do R2: a mesma manutenção acima procura produtos excluídos que ainda têm mídias (lotes de 20), retira as
mídias do documento, marca os uploads como `removido` e exclui os objetos, com as mesmas proteções de chave abaixo. O
antigo plano de expurgo após 30 dias foi descartado (decisão do usuário). As cópias reduzidas guardadas nas vendas
(seção 9) não são afetadas.

Proteções:

- só são excluídas chaves sob `products/{produtoId}/` do próprio produto; outra chave é recusada e fica pendente,
  para análise;
- a limpeza preserva o arquivo se algum produto ainda referenciar a mídia;
- foto copiada numa venda **não** impede a exclusão de uma mídia que o usuário removeu. Desde a Fase 7.1 a venda
  guarda a própria cópia reduzida (seção 9), fora da galeria: a exclusão do original não a afeta.

**Cache da CDN (Fase 7.1).** Os objetos da galeria são gravados com `Cache-Control: public, max-age=300` (5 minutos),
assinado no `PUT` — o R2 devolve esse mesmo cabeçalho em toda leitura pública. Antes da Fase 7.1 era
`public, max-age=31536000, immutable`: medido na Fase 7, uma URL **já acessada** continuava respondendo 200 pela borda
da Cloudflare depois do `DELETE` (o objeto já tinha saído do bucket) e a mesma URL com outra query string respondia 404.

Com 5 minutos, uma foto excluída deixa de ser servida pela borda em no máximo ~5 minutos, **sem purge** (nenhum token
de zona da Cloudflare é usado). Medição da Fase 7.1 com o R2 real (objeto sintético em `homologacao-fase71/`):

| Momento | `HeadObject` no R2 | GET da URL pública já acessada |
|---|---|---|
| antes de excluir | existe (`Cache-Control: public, max-age=300` gravado no objeto) | 200, `cf-cache-status` MISS → HIT |
| logo após o `DeleteObject` | 404 (excluído de fato) | 200 HIT (conteúdo servido pela borda) |
| mesma URL com query nova | — | 404 |
| ~60 s a ~240 s | 404 | 200 HIT (`age` 67 → 247) |
| ~300 s | 404 | **404** (`cf-cache-status: EXPIRED`) |

A borda respeitou os 300 s. **Mas** a resposta pública chega ao navegador com `cache-control: public, max-age=14400`
(4 h), não 300: é a configuração **Browser Cache TTL** da zona da Cloudflare, que reescreve o cabeçalho enviado ao
navegador quando o do objeto é menor. Um navegador (ou o WebView do app) que já tinha carregado a foto pode reusar a
cópia LOCAL por até 4 h. Correção (configuração de produção, fora do código, exige autorização): em Caching →
Configuration da zona de `media.mariela.app`, Browser Cache TTL = **Respect Existing Headers**. Fase 8.6: item
operacional C da auditoria — a conferência no painel depende do usuário; o resultado fica no relatório da fase.

- Objetos enviados **antes** da Fase 7.1 mantêm o cabeçalho antigo gravado neles (o R2 não reescreve metadados de
  objetos existentes); só uploads novos e substituições usam 5 minutos.
- As cópias da venda (seção 9) usam outra política, de propósito.

Órfãos:

- um upload solicitado e nunca confirmado fica `pendente`; depois de 24 h (mais 15 min de margem), a limpeza exclui
  o objeto (se existir) e marca o registro `descartado`, com reserva atômica excludente com a confirmação;
- uma assinatura que falhou vira `descartado` na hora;
- registros de `uploads_midia` nunca são apagados.

## 5. Limites e formatos

| | Imagem | Vídeo |
|---|---|---|
| Tipos aceitos pelo backend | `image/jpeg`, `image/png`, `image/webp`, `image/gif` | `video/mp4` |
| Oferecidos pelo Backoffice | JPEG, PNG, WebP | MP4 (até 30 s) |
| Tamanho máximo | 5 MB | 15 MB |
| Quantidade | **10 por variante** | 1 por produto |

Limite de requisições, por ADMIN, em janela de 60 s: 30 solicitações e 30 confirmações. O excesso recebe `429` com
`Retry-After`.

## 6. Configuração do R2

Variáveis (opcionais para o boot; sem elas a mídia responde `503 STORAGE_NOT_CONFIGURED`):

| Variável | Conteúdo |
|---|---|
| `R2_ACCOUNT_ID` | id da conta Cloudflare (endpoint `https://<id>.r2.cloudflarestorage.com`) |
| `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` | token R2 com leitura e escrita de objetos, restrito ao bucket |
| `R2_BUCKET_NAME` | bucket |
| `R2_PUBLIC_BASE_URL` | base pública de leitura (ex.: `https://media.mariela.app`), apontando para a raiz do bucket |
| `R2_CONNECTION_TIMEOUT_MS` / `R2_REQUEST_TIMEOUT_MS` / `R2_MAX_ATTEMPTS` | transporte: padrões 3000 / 10000 / 2 |
| `R2_KEY_PREFIX` | Fase 7.6.2 — prefixo de AMBIENTE das chaves (seção 10). **Vazio em produção** |

Configuração externa, feita no Cloudflare:

- leitura pública do bucket pelo domínio da base;
- **CORS do bucket** com:
  - as origens do Backoffice (`http://tauri.localhost` no Windows empacotado; `http://localhost:8081` em
    desenvolvimento);
  - o método `PUT`;
  - os cabeçalhos `content-type` e `cache-control`.

Os valores nunca são logados nem devolvidos: os logs do storage registram só a operação e o nome do erro, nunca a URL
assinada.

**CORS verificado na Fase 7.1** (o token do backend não lê a configuração do bucket — `GetBucketCors` → 403 —, então a
verificação foi pelo comportamento): preflight `OPTIONS` à URL assinada (estilo virtual-host) com `PUT` e
`content-type, cache-control` → 204 para `http://tauri.localhost`, `http://localhost:8081` e `http://localhost:8080`
(`Allow-Methods: GET, HEAD, PUT`, `Allow-Headers: content-type, cache-control`, `Max-Age: 3600`, origem ecoada, sem
`*`); 403 para `https://tauri.localhost`, `tauri://localhost` e uma origem não autorizada. No Chrome real (motor do
WebView2), uma página servida em `http://tauri.localhost` fez o `PUT` (200, ETag legível); outra origem foi bloqueada
pelo CORS. O app empacotado em si não foi executado nessa verificação. Nenhuma origem precisou ser adicionada.

`bun run midias:verificar-r2` confere sem rede se as variáveis existem e têm formato válido.

## 7. Homologação com o R2 real

Use sempre um MongoDB descartável (nunca o 27017), um backend local apontado para ele e o bucket configurado, com
`R2_KEY_PREFIX` definido (Fase 7.6.2, seção 10): os objetos ficam sob
`<prefixo>/products/{produtoId de um produto sintético}/` e `<prefixo>/sales-snapshots/…`. O ciclo é:

1. criar um produto e variantes sintéticos;
2. enviar imagens pelo Backoffice;
3. conferir o objeto no R2 (`HeadObject`) e o registro `confirmado` no MongoDB;
4. consultar a galeria;
5. definir a principal e reordenar;
6. abrir a URL pública e conferir o hash;
7. excluir uma imagem e conferir o R2 (404) e o banco (`removido` com `objetoExcluidoEm`);
8. conferir que as imagens das outras variantes continuam intactas;
9. remover só os objetos sintéticos com `midias:limpar-prefixo` (seção 10), que lista o prefixo outra vez para provar
   a limpeza.

## 8. Diagnóstico

| Sintoma | Causa provável |
|---|---|
| `503 STORAGE_NOT_CONFIGURED` | alguma das 5 variáveis `R2_*` ausente (a mensagem cita só os nomes) |
| `503 STORAGE_UNAVAILABLE` | R2 indisponível, credencial recusada ou prazo esgotado (ver log: operação e nome do erro) |
| `PUT` ao R2 com 403 | cabeçalhos diferentes dos assinados, `Content-Length` ≠ `size`, ou URL vencida (10 min) |
| `PUT` bloqueado no navegador (CORS) | origem fora do CORS do bucket, ou `cache-control` não permitido |
| Confirmação 400 "não foi encontrado" | o `PUT` não aconteceu ou falhou |
| Confirmação 400 `arquivo` | conteúdo corrompido, animado, com dados extras ou codec não aceito |
| Confirmação 409 "variante não existe mais" | a variante foi removida depois da solicitação; solicite de novo |
| `409` limite | 10 imagens na variante (contando envios em andamento) ou 1 vídeo no produto |
| `DELETE` com `arquivoPendente: true` | o R2 falhou ao excluir; repita o `DELETE` ou rode a limpeza |
| `422` ao remover variante | a variante ainda tem fotos na galeria |
| Foto excluída ainda abre pela URL pública | cache de borda da Cloudflare (ver seção 4); o objeto já não está no bucket |

## 9. Foto preservada na venda (Fase 7.1)

Excluir ou substituir uma foto da galeria **não** apaga a representação visual de um produto já vendido. Cada item
vendido com foto guarda uma **cópia reduzida** da principal da variante vendida, gravada no R2 fora da galeria.

**Quando e como.** Na criação da venda (dentro da transação F04), o item recebe `fotoSnapshot` com `estado: "pendente"`
e a ORIGEM fixada: a chave da principal da variante **naquele momento** (nunca a de outra variante, nunca uma foto
posterior). Sem foto na variante, `fotoSnapshot` é `null`. Depois da transação **confirmada**, o backend gera a cópia
em segundo plano — a resposta do PDV não espera o R2, e nenhuma falha da geração afeta a venda:

1. lê o original no R2 (`GetObject`, até 5 MiB);
2. reduz com o `Bun.Image` do runtime (sem dependência nova): orientação EXIF aplicada, maior lado 640 px, proporção
   preservada, sem ampliar, **WebP qualidade 60**;
3. remove do WebP todo chunk de metadados (`ICCP`, `EXIF`, `XMP `) — medido: o `Bun.Image` copia o perfil ICC do
   original. Consequência aceita: foto em espaço de cor amplo (ex.: Display P3) aparece como sRGB na miniatura;
4. grava com `PutObject` em **`sales-snapshots/{vendaId}/{itemId}.webp`** (`Content-Type: image/webp`);
5. só então marca o item `gerada`, com `url`, `largura`, `altura`, `tamanho` e `geradaEm` — escrita condicional ao item
   ainda `pendente` com a mesma origem, sem alterar `__v` nem `atualizadoEm` da venda.

O original nunca é alterado. Tamanho: o alvo de ~50–80 KB é uma expectativa, não garantia; medido com fotos reais do
projeto (1024×1024 a 1920×1080), as cópias ficaram entre 11 e 19 KB.

**Estados de `fotoSnapshot`.**

| Estado | Significado | URL |
|---|---|---|
| `null` | item sem foto, ou venda anterior à Fase 7.1 (sem migração; nenhuma cópia é inventada) | — |
| `pendente` | origem fixada; cópia em geração ou aguardando retentativa (`tentativas`, `ultimoErro`) | `null` |
| `gerada` | o arquivo existe no R2 | preenchida |
| `falhou` | definitivo: origem ausente (`origem_ausente`), ilegível (`origem_invalida`), transformação impossível (`transformacao:*`) ou 5 tentativas esgotadas | `null` |

`origemChave` e `chave` são internos (não saem no JSON da API). `ultimoErro` é só um código curto.

**Falhas e retentativa.** R2 indisponível (leitura ou gravação) ou storage não configurado são falhas passageiras: o
item continua `pendente` e o log registra `fotos_venda.adiada vendaId=… itemId=… motivo=… tentativas=…`. Um ciclo em
segundo plano (`FotosVendaService`, a cada 10 minutos, `setInterval` com `unref`, só com o storage configurado; o
primeiro ciclo nunca roda no boot) retenta os pendentes parados há mais de 2 minutos, um por vez. Com 5 tentativas o
item vira `falhou`. Falhas definitivas não são retentadas. Índice parcial novo em `vendas`
(`itens.fotoSnapshot.atualizadoEm`, só itens `pendente`), criado no boot pelo `autoIndex`; começa vazio.

**Idempotência.** A chave é uma por item: regravar substitui o mesmo objeto, nunca cria outro. Uma geração para um
item que já não está `pendente` não lê nem grava nada. Duas chamadas simultâneas no mesmo processo compartilham a
mesma execução; entre instâncias, a escrita condicional garante uma única referência.

**O que nunca toca nas cópias.** O `DELETE` e a substituição da galeria só excluem chaves sob
`products/{produtoId}/`; `midias:limpar-abandonadas` trabalha a partir de `uploads_midia` e também só exclui chaves sob
`products/`. Nenhum fluxo da aplicação exclui objetos de `sales-snapshots/`; a única exceção é a limpeza de um
prefixo de AMBIENTE (`midias:limpar-prefixo`, seção 10), que nunca roda sem prefixo, ou seja, nunca em produção. A
cópia não entra em `uploads_midia` nem na galeria.

**Cache das cópias.** `Cache-Control: public, max-age=31536000, immutable` — diferente da galeria, de propósito: cada
chave é de um único item, gravada uma vez e nunca excluída nem trocada por outra foto.

**Telas.** Backoffice, detalhe da venda: miniatura 64×64 da cópia; o clique abre a ampliação da **mesma cópia** (até
640×640), nunca o original. `pendente`/`falhou`/sem foto/erro de carga → fallback. Vendas anteriores à Fase 7.1
continuam mostrando a URL da galeria gravada no item (`foto`), como antes, com fallback se o arquivo não existir mais,
e sem ampliação. A listagem de vendas não tem itens (contrato de resumo) e não mostra fotos. O PDV não exibe fotos de
vendas registradas (o comprovante e o pós-venda não têm imagem) e não foi alterado.


### 9.1 Fechamento operacional (Fase 7.2)

**CI — execuções reais no GitHub Actions** (corrige o relatório da Fase 7.1, que tratava o CI como pendente de push;
as execuções já estavam verdes):

| Repositório | Commit | Execução | Resultado |
|---|---|---|---|
| Backend | `e0e62d7` (Fase 7) | [49411273273](https://github.com/MARIELA-ECOSYSTEM/mariela-backend/actions/runs/49411273273) | success (job único: typecheck, testes, build, audit) |
| Backend | `9f462fd` (Fase 7.1) | [49425438050](https://github.com/MARIELA-ECOSYSTEM/mariela-backend/actions/runs/49425438050) | success |
| Backoffice | `239e85a` (Fase 7) | [49411399199](https://github.com/MARIELA-ECOSYSTEM/mariela-backoffice/actions/runs/49411399199) | success (2 jobs) |
| Backoffice | `4d16324` (Fase 7.1) | [49425518329](https://github.com/MARIELA-ECOSYSTEM/mariela-backoffice/actions/runs/49425518329) | success (2 jobs; o passo novo "foto preservada na venda" rodou e passou) |
| PDV | `982c1bb` (Fase 7; a 7.1 não alterou o PDV) | [49411441969](https://github.com/MARIELA-ECOSYSTEM/mariela-pdv/actions/runs/49411441969) | success |

Os totais de testes do CI estão nos logs dos jobs, que a API só entrega autenticada; a verificação sem credencial
confirma o resultado de cada job e passo, não as contagens. Os dois testes pulados no CI do Backoffice são os
`describe.if(naWindows)` de `tests/unit/ler-credencial-isolada.test.ts` (só rodam no Windows; intencionais).

**Pendências operacionais** (estado em 16/12/2026):

- Browser Cache TTL da zona `media.mariela.app`: o cliente ainda recebe `cache-control: public, max-age=14400` num
  objeto sintético gravado com `public, max-age=300` (medição de 16/12/2026 13:16 GMT). Falta mudar para
  **Respect Existing Headers** no painel (Caching → Configuration) e medir de novo — esperado `public, max-age=300`.
- Permissão de exclusão do token R2 do Render: não verificada (exige os painéis do Render e da Cloudflare).
- Upload pelo Backoffice desktop instalado: não homologado — a versão instalada (0.1.6, tag `v0.1.6`, de 26/11/2026)
  é anterior à Fase 7 e não corresponde ao código homologado (0.1.8 no repositório).

## 10. Prefixo de ambiente das chaves (Fase 7.6.2)

Para homologar com o bucket real sem misturar objetos sintéticos com os de produção, todas as chaves podem ficar sob
um prefixo de ambiente, `R2_KEY_PREFIX`. A resolução é única (`src/modules/media/chaves-r2.ts`, classe `ChavesR2`):
a galeria, a cópia da venda, as travas de exclusão e a limpeza montam e conferem as chaves por ela.

| | Produção (`R2_KEY_PREFIX` vazio) | Homologação (`R2_KEY_PREFIX=homologacao-fase76`) |
|---|---|---|
| Galeria (imagem da variante, vídeo) | `products/{produtoId}/{uploadId}.{ext}` | `homologacao-fase76/products/{produtoId}/{uploadId}.{ext}` |
| Foto preservada da venda | `sales-snapshots/{vendaId}/{itemId}.webp` | `homologacao-fase76/sales-snapshots/{vendaId}/{itemId}.webp` |
| URL pública | `R2_PUBLIC_BASE_URL/<chave>` | a mesma regra, com a chave prefixada |

Sem a variável, as chaves de produção são **exatamente** as de antes; nenhum contrato HTTP muda.

**Validação.** De 1 a 3 segmentos separados por uma barra, com minúsculas, dígitos e hífen (ex.:
`homologacao-fase76`). Uma barra final é removida. São recusados: barra inicial, barras duplicadas, `.`/`..`,
maiúsculas, espaços, outros caracteres e os nomes reservados `products` e `sales-snapshots`. Um valor inválido
impede o boot.

**Travas.**

- Os identificadores que entram na chave (produto, upload, venda, item) precisam ser um único segmento
  (`[A-Za-z0-9_-]`). Nenhum ID consegue sair do prefixo nem trocá-lo.
- O provider R2 confere toda chave **antes** de assinar ou chamar a rede (assinatura do PUT, `HeadObject`,
  `GetObject`, `PutObject`, `DeleteObject`, listagem). Chave fora do prefixo, ou malformada, resulta em
  `ChaveR2ForaDoEscopoError` e nada sai da máquina.
- O `DELETE` da galeria e `midias:limpar-abandonadas` só excluem chaves do próprio produto, dentro do prefixo.
  Uma chave fora do prefixo fica pendente, para análise.
- A cópia da venda cuja origem está fora do prefixo não é lida: o item vai a `falhou` com
  `ultimoErro: "origem_fora_do_escopo"`, sem retentativa.
- A listagem exige prefixo configurado. Sem ele (produção), nada lista o bucket.

**Limpeza dos objetos sintéticos** (`bun run midias:limpar-prefixo --prefixo <R2_KEY_PREFIX> [--apply]`, com
`--no-env-file`):

- Recusa antes de conectar:
  - execução fora da máquina do operador;
  - `R2_KEY_PREFIX` vazio ou inválido;
  - `--prefixo` diferente do configurado;
  - storage não configurado.
- Lista `<prefixo>/` paginado e relata cada objeto. No dry-run, nada é excluído.
- Com `--apply`:
  - exclui um a um, conferindo de novo cada chave;
  - lista outra vez para confirmar que o prefixo ficou vazio.
- Qualquer falha de listagem, exclusão ou confirmação dá código 3, nunca sucesso.
- É idempotente: sem objetos, termina com sucesso sem excluir nada.

**CSP do Backoffice de homologação.** O PUT assinado vai para a origem *virtual-host* do bucket,
`https://<bucket>.<id da conta>.r2.cloudflarestorage.com`. A configuração versionada da homologação não libera
nenhum R2. A origem exata entra só no build (`bun run tauri:homologacao -- --r2-origem=<origem>`), e as travas do
`build.rs` recusam curinga, mais de uma origem ou qualquer outro formato. A CSP de produção não mudou.
