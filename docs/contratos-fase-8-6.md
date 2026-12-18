# Contratos da Fase 8.6 — conclusão do backlog histórico

Este documento registra os contratos HTTP novos ou modificados na Fase 8.6. Todas as rotas de negócio exigem ADMIN, exceto `/health`. Os erros seguem o envelope padrão da Fase 8.1. Consumidores: Backoffice (todas) e PDV (nenhuma rota nova; só a regra de vencimento do FIADO, item 6).

## 1. `GET /api/v1/vendas` — sempre paginado (G-06)

O contrato duplo da Etapa 18.25 deixou de existir. Antes, sem nenhum parâmetro, a rota devolvia o array completo de vendas, sem limite. Agora ela usa **sempre** o contrato paginado e facetado:

```
GET /vendas?page=1&limit=12&busca=pix&ordenarPor=data&ordem=desc&pagamento=PIX,FIADO&status=em_pagamento
200 { "data": [ …vendas completas… ], "meta": { "total": 37, "page": 1, "limit": 12, "totalPages": 4 }, "facets": { "status": [{ "valor": "concluida", "count": 20 }], … } }
```

- Sem parâmetros, valem os padrões: `page=1` e `limit=20`. `limit` aceita no máximo 100; acima disso, a resposta é `400`.
- Facetas aceitas: `status`, `periodo`, `vendedor`, `cliente`, `pagamento`, `caixa`, `valor`, `condicoes` e `financeiro`, cada uma em CSV.
- Regras das facetas:
  - `pagamento` considera **todas** as linhas da venda. `FIADO` significa que a venda tem parcelas (C-04).
  - `financeiro=parcelada` significa mais de uma parcela.
  - `periodo` usa dias civis de Brasília (o servidor roda com `TZ=America/Sao_Paulo`).
- A busca procura por código, número, cliente e vendedor, e também pelo rótulo ou código de qualquer forma de pagamento.
- **Ordem de publicação (corrigida na Fase 8.6.2):** o Backend vai primeiro. Ver a seção "Ordem de publicação da Fase 8.6", logo abaixo.

### Ordem de publicação da Fase 8.6

1. **Validar o CI do Backend** com o código da 8.6, antes de ele chegar a `main`. O CI do Backend roda em `pull_request` e em `push` para `main`.
2. **Publicar o Backend primeiro.** Pela evidência registrada em 07/11 (Fase 60.4.3.4.12), o Render publica automaticamente cada push em `main`, sem esperar o CI; um merge em `main` também é um push em `main`. Antes de publicar, confira no painel do Render se o `R2_PUBLIC_BASE_URL` começa com `https://`: em produção, a versão 8.6 não sobe sem isso.
3. **Publicar o Backoffice novo imediatamente depois**, de preferência por tag (`v*.*.*`, workflow `release.yml`, que gera um release em rascunho). O push do Backoffice em `main` só roda o CI; não publica nada.
4. **Publicar o PDV conforme a estratégia de release aprovada** (tag `v*`, workflow `release.yml`). As mudanças da 8.6 no PDV (instância única, texto das parcelas e mock) não dependem da versão do Backend, e o PDV já instalado continua compatível com o Backend 8.6.

**Não publique o Backoffice antes do Backend.** O Backoffice 8.6 depende de contratos que o Backend anterior não tem:

- o detalhe do caixa lê o novo campo `fiado`, que o Backend anterior não devolve, e a tela falha;
- Contas a receber (`GET /relatorios/contas-a-receber`), Pendências de vendas (`GET /vendas/efeitos-pendentes` e `POST …/efeitos-pendentes/conclusao`), o lote de tamanhos (`POST …/tamanhos/lote`) e a troca da própria senha (`POST /auth/senha`) chamam rotas inexistentes na versão anterior.

**Degradações temporárias do Backoffice antigo** (já instalado), na janela entre o deploy do Backend e a instalação do Backoffice novo:

- a lista de vendas mostra só as 20 vendas mais recentes, porque o Backoffice antigo chama `GET /vendas` sem parâmetros e esse pedido passou a devolver a primeira página;
- a ordenação dos caixas por faturamento ("Maior faturamento"/"Menor faturamento") perde a ordem, porque o Backoffice antigo soma `resumo.recebimentos`, campo removido na 8.6. Nada exibe valor errado na tela; só a ordem é afetada;
- as funcionalidades novas da 8.6 não aparecem até o Backoffice novo ser instalado.

Nenhuma dessas degradações altera dados. Elas terminam quando o Backoffice novo é instalado.

## 2. Pendências de vendas (C-08)

### `GET /api/v1/vendas/efeitos-pendentes`

Lista os efeitos de um cancelamento ou devolução que ficaram por fazer: o lançamento no `caixa`, os `agregados` (totais de cliente e vendedor) e a `auditoria`. A consulta é limitada às 100 vendas mais antigas com pendência.

```json
200 { "data": { "totalVendas": 1, "vendasListadas": 1, "itens": [
  { "vendaId": "…", "vendaCodigo": "VENDA-…", "vendaStatus": "cancelada", "clienteNome": "…", "eventoId": "…",
    "eventoTipo": "integral", "efeito": "caixa", "registradoEm": "2026-12-17T…" } ] } }
```

O campo `eventoTipo` vale `integral` para um cancelamento e `parcial` para uma devolução.

### `POST /api/v1/vendas/:id/efeitos-pendentes/conclusao`

Conclui os efeitos pendentes da venda sem precisar da chave de idempotência original.

- É idempotente: cada efeito é aplicado exatamente uma vez. Se não houver pendência, a rota devolve a venda sem alterar nada.
- Registra o evento `venda.efeitos_pendentes_concluidos`.
- Resposta: `200 { "data": <venda> }`.

As duas rotas já existentes, `GET /vendas/restauracoes-estoque/pendentes` e `POST /vendas/:id/restauracao-estoque/reconciliacao` (Fase 60.4.3.4.18), passam a ter tela no Backoffice: **Vendas → Pendências**.

## 3. Lote atômico de tamanhos (A-03)

### `POST /api/v1/produtos/:id/variantes/:varianteId/tamanhos/lote`

```json
{ "tamanhos": [{ "tamanho": "P", "quantidade": 2 }, { "tamanho": "M", "quantidade": 0 }] }
```

- O lote aceita de 1 a 20 tamanhos.
- Ou todos os tamanhos entram, ou nenhum entra. A operação roda numa transação, com uma linha no ledger (`origem: "cadastro"`) para cada quantidade positiva.
- As recusas usam o campo indexado, por exemplo `tamanhos.1.tamanho`. Os casos recusados são:
  - um tamanho repetido no lote;
  - um tamanho que não está cadastrado nas configurações;
  - um tamanho que já existe na variante;
  - a regra do tamanho `U`.
- A rota individual (`POST …/tamanhos`) continua disponível.

## 4. Caixa: vendas no fiado (C-09) e fim dos campos legados

`GET /api/v1/caixas/:id` passa a trazer:

```json
"fiado": { "quantidadeVendas": 2, "valorFinanciado": 450, "saldoEmAberto": 300 }
```

- `fiado` resume as vendas do caixa que têm parcelas, sem contar as canceladas. O valor financiado **não** é dinheiro recebido: nunca entra na gaveta nem nas formas.
- O detalhe passa a listar também as vendas 100% fiado, que antes ficavam de fora (O-01).

Campos removidos, que estavam sempre vazios ou eram derivados de textos antigos:

| Onde | Campos |
|---|---|
| Caixa | `recebimentos`, `estatisticas.recebimentosHoje`, `porFormaPagamento[].antiga`, `formaPagamentoAntiga` |
| Venda | `totalParcelas`, `parcelasPagas` |
| Configurações | `formasPagamento` |

As formas da venda saem de `pagamentos[]` e as parcelas, de `parcelas[]`.

## 5. Contas a receber (C-13)

### `GET /api/v1/relatorios/contas-a-receber`

Lista o FIADO em aberto das vendas não canceladas, agrupado por cliente.

- Uma parcela está **vencida** quando o vencimento é anterior ao dia de hoje em Brasília. Uma parcela que vence hoje ainda não está vencida.
- As somas são feitas em centavos.
- A ordem é: maior valor vencido primeiro, depois o vencimento mais próximo, depois o nome.

```json
200 { "data": { "geradoEm": "…", "resumo": { "totalEmAberto": 150, "totalVencido": 50, "clientes": 2, "parcelasEmAberto": 3, "parcelasVencidas": 1 },
  "clientes": [{ "clienteId": "…", "clienteNome": "…", "totalEmAberto": 100, "totalVencido": 50, "parcelasEmAberto": 2,
    "parcelasVencidas": 1, "proximoVencimento": "…", "vendas": [{ "vendaId": "…", "codigo": "…", "dataVenda": "…", "saldo": 100,
      "parcelas": [{ "numero": 1, "total": 2, "vencimento": "…", "valor": 50, "valorRecebido": 0, "saldo": 50, "situacao": "aberta", "vencida": true, "diasEmAtraso": 10 }] }] }] } }
```

## 6. Vencimento do FIADO (C-10)

A primeira parcela vence **30 dias** depois da venda. Antes, ela vencia no próprio dia da venda. A parcela de número `n` vence `n × 30` dias depois. O mock do PDV e o do Backoffice seguem a mesma regra. Vendas já gravadas não mudam; o sistema não tem dados reais, então não há migração.

## 7. Troca da própria senha (D-10)

### `POST /api/v1/auth/senha`

```json
{ "senhaAtual": "…", "novaSenha": "…" }
200 { "data": { "sessoesRevogadas": 2 } }
```

- A rota exige `JwtAuthGuard` de um ADMIN ativo e tem o mesmo limite de tentativas do login.
- A nova senha precisa ter de 8 a 200 caracteres.
- Recusas:
  - senha atual errada → `400`, campo `senhaAtual`;
  - nova senha igual à atual → `400`, campo `novaSenha`.
- Quando dá certo, **todos** os refresh tokens do usuário são revogados (o Backoffice encerra a sessão e pede novo login), e o evento `ADMIN_PASSWORD_CHANGED` é registrado.
- A senha das vendedoras passa a exigir no mínimo **8** caracteres. Antes eram 6. Vale para o cadastro e para a redefinição.
- O comando `admin:reativar` foi descartado por decisão do usuário.

## 8. Rastreio de requisições (F-08)

- Toda resposta traz o cabeçalho `X-Request-Id`, que também fica exposto no CORS.
  - Se a requisição enviar um id válido (`^[A-Za-z0-9._:-]{8,64}$`), ele é reaproveitado.
  - Se não enviar, o Backend gera um UUID.
- Cada requisição gera uma linha de log em JSON:

  ```json
  {"evento":"http.requisicao","requestId":"…","metodo":"GET","rota":"/api/v1/vendas","status":200,"duracaoMs":12}
  ```

  - A rota vai sem a query string, então não registra dados de busca.
  - Não há linha para `/health`.
- Os erros 5xx incluem `[requestId …]` no log do filtro de exceções.

## 9. `GET /health` — mídia (item operacional B)

```json
"midia": { "configurada": true, "origemPublica": "https://media.mariela.app" }
```

O campo mostra só a **origem** pública da mídia; nunca chaves, nem o bucket, nem o endpoint do R2. Ele serve para conferir no ar se o `R2_PUBLIC_BASE_URL` do Render é o esperado, sem abrir o painel. Em produção, a validação de ambiente recusa um `R2_PUBLIC_BASE_URL` que não comece com `https://`, e o valor nunca é impresso.

## 10. Configurações sem regravação na leitura (C-12)

`GET /configuracoes` não altera mais `atualizadoEm` a cada leitura. O documento único só é criado na primeira vez, com `$setOnInsert`.

## 11. Comandos

`bun run midias:limpar-abandonadas --banco <banco> --apply` só roda fora do banco local de testes com `--confirmar-producao <banco>`, que deve repetir exatamente o mesmo nome (B-04). Os detalhes da manutenção automática da galeria e da exclusão de mídias do produto excluído (B-05/B-14) estão em `galeria-midia.md`, seção 4.
