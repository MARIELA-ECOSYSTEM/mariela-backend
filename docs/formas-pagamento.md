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

## 3. Registros anteriores (leitura, sem migração)

Nenhum registro antigo é alterado. Uma camada de leitura apresenta os textos
livres gravados antes da Fase 5.1:

- texto histórico conhecido (comparado sem acento, maiúsculas e espaços:
  "Dinheiro", "Pix", "Débito"/"Cartão de débito", "Crédito"/"Cartão de
  crédito", "Fiado") sai como o **código** equivalente;
- texto desconhecido sai **como foi gravado**, marcado como antigo
  (`formaAntiga` nos pagamentos; `formaPagamentoAntiga` na venda, nas
  parcelas, nos movimentos de caixa e nos resumos de venda);
- o "Dinheiro" antigo continua compondo o dinheiro esperado da gaveta;
- filtrar vendas por um código também encontra as vendas antigas gravadas com
  o texto equivalente, e as opções do filtro agrupam por código;
- `PagamentoVenda.modalidade` dos registros antigos é preservada como está.

O campo `configuracoes.formasPagamento` (e o espelho normalizado) continua no
documento, sem uso. Uma remoção pendente antiga dessa lista é mantida intacta
e tratada como malformada (nunca processada).
