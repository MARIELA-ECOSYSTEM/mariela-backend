# Contratos da Fase 8.1 — integridade do Backend

Este documento registra os contratos HTTP novos ou modificados na Fase 8.1. Todas as rotas de negócio exigem ADMIN, exceto `/health`. Os erros seguem o envelope padrão:

```json
{ "statusCode": 409, "code": "...", "message": "...", "errors": [{ "field": "...", "message": "..." }] }
```

## 1. `DELETE /api/v1/produtos/:id` — produto com estoque (DT-01)

A exclusão continua lógica (soft delete). Ela passa a ser **recusada** quando algum tamanho, de qualquer variante, tem saldo diferente de zero. A recusa acontece antes de qualquer alteração: o documento, as variantes, os tamanhos, o ledger e os eventos ficam intactos.

**Sucesso** (sem saldo), como antes:

```json
200 { "data": { "id": "6b2…" } }
```

**Recusa — saldo positivo:**

```json
409 {
  "statusCode": 409,
  "code": "PRODUCT_HAS_STOCK",
  "message": "Este produto ainda tem 5 peça(s) em estoque. Zere o estoque de todos os tamanhos com uma saída de estoque (com motivo) antes de excluir o produto.",
  "errors": [{ "field": "produtoId", "message": "(a mesma mensagem)" }]
}
```

**Recusa — saldo negativo** (só por dado inconsistente; o schema impede gravar): mesmo código, com a mensagem "O estoque deste produto está inconsistente (saldo negativo). Regularize o estoque antes de excluir o produto."

**Concorrência.** A checagem roda sobre o documento lido em cada tentativa, com concorrência otimista (`__v`):
- se uma entrada de estoque confirma entre a leitura e a gravação da exclusão, a exclusão é refeita e recusada;
- se a exclusão confirma primeiro, a entrada concorrente é refeita e responde 404 (produto não encontrado), sem saldo e sem linha no ledger.

**Compatibilidade com variante e tamanho (não alterados).** `DELETE /produtos/:id/variantes/:varianteId` e `DELETE …/tamanhos/:tamanhoId` continuam respondendo **422 `VALIDATION_ERROR`** quando há saldo (Fase 22.3), e também quando a variante ainda tem fotos (Fase 7). Unificar para 409 mudaria o contrato já consumido pelo Backoffice. A decisão fica com o revisor.

## 2. `POST /api/v1/produtos` com `idempotencyKey` (DT-02)

Novo campo **opcional** no corpo:

| Campo | Tipo | Regra |
|---|---|---|
| `idempotencyKey` | string | UUID (qualquer versão). Outro formato: 400 `VALIDATION_ERROR` no campo `idempotencyKey`. |

| Situação | Resposta |
|---|---|
| Sem chave | Comportamento anterior: cada chamada cria um produto. |
| Chave nova | 201 com o produto criado. |
| Mesma chave e mesmo corpo (após normalização) | 201 com o **mesmo** produto (mesmo `id` e `codProduto`). Nada é criado e nenhum código é consumido. |
| Mesma chave e corpo diferente | 409 `IDEMPOTENCY_KEY_CONFLICT`: "Esta idempotencyKey já foi usada para criar um produto com dados diferentes. Gere uma nova chave para este cadastro." |
| Mesma chave de um produto já excluído | 409 `IDEMPOTENCY_KEY_CONFLICT`: "O produto criado com esta idempotencyKey já foi excluído. Gere uma nova chave para cadastrar outro produto." |
| Chamadas simultâneas com a mesma chave | Um único produto. As demais recebem o mesmo produto, ou 409 se o corpo for diferente. |

O corpo é comparado depois da normalização usada na gravação: espaços nas pontas, referência vazia ou ausente e `ehNovidade` omitido ou `false` contam como o mesmo pedido. O usuário não entra na comparação.

O replay é verificado **antes** das validações de referência. Assim, um retry não falha se uma coleção, campanha ou categoria mudar depois da criação.

**Persistência.** A chave e a assinatura ficam no próprio produto (`idempotencyKey`, `idempotencyAssinatura`), **nunca serializadas** na resposta. A unicidade é garantida pelo índice único parcial `idempotencyKey_unico_parcial`, que só considera documentos com a chave. O índice é criado no boot, e os produtos existentes não têm o campo. Com chave, o código sequencial e o produto são gravados numa transação: uma colisão aborta tudo, e nenhum `PROD-xxxx` fica queimado.

`PUT /produtos/:id` **não** aceita `idempotencyKey` (400 pelo whitelist global).

Exemplo:

```http
POST /api/v1/produtos
{ "nome": "Vestido Midi", "categoria": "Vestidos", "precoCusto": 89.9, "precoVenda": 259.9,
  "idempotencyKey": "3fa85f64-5717-4562-b3fc-2c963f66afa6" }

201 { "data": { "id": "6b2…", "codProduto": "PROD-0042", … } }   ← 1ª chamada e qualquer repetição idêntica
```

## 3. `GET /health` com versão e commit (DT-06)

Dois campos novos no corpo. Os demais não mudam.

```json
200 { "data": { "status": "ok", "timestamp": "…", "uptime": 12.3,
                "versao": "0.1.0", "commit": "ca6ffc93d9a24c8b6c6e3bb5658f79067f09078e",
                "database": { "status": "up", "readyState": 1 } } }
```

- `versao` vem do `version` do `package.json`, lido uma vez. Fica `null` se o arquivo não puder ser lido.
- `commit` vem de `RENDER_GIT_COMMIT` (injetada pelo Render), só se for um SHA hexadecimal de 7 a 40 caracteres, em minúsculas. Fora do Render, ou com outro valor, é `null`.
- Nenhuma outra variável de ambiente é lida ou exposta.

## 4. `GET /api/v1/estoque/movimentacoes` (F-05)

Leitura do ledger `movimentacoes_estoque`. É **somente leitura**: nada é gravado nem reconstruído.

| Parâmetro | Regra |
|---|---|
| `produtoId`, `varianteId`, `tamanhoId` | ObjectId (24 hex) |
| `tipo` | `entrada` ou `saida` |
| `de`, `ate` | `AAAA-MM-DD`, dias civis de Brasília, inclusivos. Data inexistente ou `ate` < `de`: 400. |
| `page` | ≥ 1 (padrão 1) |
| `limit` | 1–100 (padrão 20) |

Todos os parâmetros são opcionais e combinados com E. Parâmetros desconhecidos dão 400. A ordem é `criadoEm` decrescente e, no empate, `_id` decrescente, estável entre páginas.

```json
200 {
  "data": [{
    "id": "6b2…", "produtoId": "6b2…", "varianteId": "6b2…", "tamanhoId": "6b2…",
    "tipo": "saida", "quantidade": 2, "saldoResultante": 3, "motivo": "Avaria",
    "usuarioId": "6b1…", "origem": "manual", "vendaId": null, "criadoEm": "2026-12-16T20:10:00.000Z"
  }],
  "meta": { "total": 1, "page": 1, "limit": 20, "totalPages": 1 }
}
```

- `origem` vale `manual`, `venda`, `cancelamento` ou `cadastro`. Registros anteriores à F04 sem o campo são lidos como `manual`.
- `motivo`, `usuarioId` e `vendaId` podem ser `null`.
- A chave e a assinatura de idempotência do ledger nunca saem.

**Índices** (só adicionados; nenhum documento muda):
- `criadoEm_id_desc` para a listagem geral;
- `produtoId_criadoEm_id_desc` para o filtro por produto.

Nos dois casos, o plano usa o índice já na ordem pedida, sem ordenação em memória.
