# Formas de pagamento: códigos fechados (Fase 5.1)

> Arquitetura vigente desde a Fase 5.1. Substitui, para formas de pagamento, o
> cadastro editável descrito em `configuracoes-cores-tamanhos.md` (Fase 55.2).
> Fonte única das regras: `src/modules/vendas/formas-pagamento.ts`.

## 1. Os cinco códigos

| Código | Rótulo | Adquirente | Parcelas | Troco | Gaveta |
|---|---|---|---|---|---|
| `DINHEIRO` | Dinheiro | não aceita | 1 | sim (calculado no PDV) | sim |
| `PIX` | PIX | não aceita | 1 | não | não |
| `CARTAO_DE_DEBITO` | Cartão de débito | obrigatória, ativa, com tarifa de débito | exatamente 1 | não | não |
| `CARTAO_DE_CREDITO` | Cartão de crédito | obrigatória, ativa, com tarifa de crédito para as parcelas | as configuradas na adquirente (teto 24) | não | não |
| `FIADO` | Fiado | não aceita | 1 a 12 | não | não |

Não existem sinônimos nem outras grafias. Forma, adquirente, tarifa e
parcelamento continuam sendo conceitos separados: a forma decide quais regras
valem; a adquirente (com a tabela de tarifas) continua sendo um cadastro
próprio, usado só pelos cartões.

A lista é publicada, com rótulos e regras, em `GET /pdv/pagamentos/formas`
(PDV) e `GET /configuracoes/formas-pagamento` (Backoffice, somente leitura).
`GET /configuracoes` devolve em `formasPagamento` os quatro códigos aceitos
fora da venda.

## 2. Regras

- **Venda (`POST /pdv/vendas`)** — as linhas de `pagamentos` somam
  **exatamente** o valor final da venda. O saldo que a cliente fica devendo é
  uma linha `FIADO` (no máximo uma, com cliente identificado, de 1 a 12
  parcelas em `parcelas`); `totalParcelas` deixou de existir. A linha FIADO não
  vira pagamento recebido: ela é o `valorPendente` e as `parcelas` da venda.
- **Recebimento posterior, baixa de parcela e movimentação manual do caixa** —
  aceitam os quatro códigos recebíveis; `FIADO` é recusado. A baixa de parcela
  exige `formaPagamento` (não existe mais "a forma já registrada na venda").
- **Modalidade** — o chamador não informa mais `modalidade`. O backend a deriva
  da forma e continua gravando `PagamentoVenda.modalidade` (`dinheiro`, `pix`,
  `debito`, `credito`), inclusive para a tarifa.
- **Gaveta** — só `DINHEIRO` entra no dinheiro físico esperado do fechamento.
- **Caixa** — FIADO nunca movimenta o caixa. O estorno de um cancelamento sai
  na forma principal da venda; numa venda inteiramente fiada, sai na forma do
  primeiro pagamento recebido depois.
- Qualquer valor fora dos códigos recebe **400**.

## 3. Registros anteriores (camada de leitura retirada na Fase 8.6)

A camada que apresentava os textos livres gravados antes da Fase 5.1 ("Dinheiro", "Pix", "Cartão de débito"…) como
códigos — com os marcadores `formaAntiga`/`formaPagamentoAntiga` e a expansão do filtro por texto histórico — foi
**removida** na Fase 8.6: o sistema ainda não foi usado pela loja, então não existem registros desse tipo a preservar
(decisão da fase: nada de migrações para dados históricos inexistentes). Um valor fora dos cinco códigos que porventura
exista no banco aparece como foi gravado (`rotuloDaForma` devolve o próprio texto) e não casa com nenhum filtro.

O campo `configuracoes.formasPagamento` deixou de ser declarado no schema e de sair na resposta de
`GET /configuracoes`.

## 4. Filtro e FIADO nas listas (Fase 8.6, C-04/C-10)

- O filtro `pagamento` de `GET /vendas` considera **todas** as linhas: uma forma recebível casa com `pagamentos[].forma`;
  `FIADO` casa com vendas que têm parcelas (o FIADO não é uma linha recebida). A busca livre também encontra vendas pelo
  rótulo ou código de qualquer forma.
- A 1ª parcela do FIADO vence 30 dias após a venda (a n-ésima, n × 30); a última parcela leva o resto da divisão em
  centavos. Ver `contratos-fase-8-6.md`.
