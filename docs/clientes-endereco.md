# Endereço do cliente (Etapa 6.1)

Endereço opcional no cadastro de clientes. Cliente sem endereço continua válido em todas as operações existentes
(vendas, consultas, PDV). Escrito pelo Backoffice; o PDV não lê nem escreve o endereço.

## Formato

Campo `endereco` do cliente: um objeto ou `null` (`null` = sem endereço; nunca um objeto vazio).

```json
{
  "endereco": {
    "cidade": "João Pessoa",
    "estado": "PB",
    "bairro": "Tambaú",
    "logradouro": "Av. Almirante Tamandaré",
    "numero": "100",
    "cep": "58039-010",
    "complemento": "Apto 201"
  }
}
```

| Campo | Obrigatório quando há endereço | Regra | Gravado como |
|---|---|---|---|
| `cidade` | sim | texto não vazio, até 80 caracteres | aparado |
| `estado` | sim | uma das 27 UFs (`src/common/constants/ufs.constant.ts`); aceita minúsculas | sigla em maiúsculas |
| `bairro` | não | até 80 | aparado ou `null` |
| `logradouro` | não | até 160 | aparado ou `null` |
| `numero` | não | até 20 (texto: aceita "s/n", "100A") | aparado ou `null` |
| `cep` | não | 8 dígitos, com ou sem hífen | `"00000-000"` ou `null` |
| `complemento` | não | até 80 | aparado ou `null` |

Nos campos opcionais, ausente, `null` e `""` significam "não informado". Cidade e estado são exigidos juntos: basta
enviar o objeto `endereco` para os dois passarem a ser obrigatórios.

## Operações

Não há rotas novas; o endereço faz parte do cadastro.

| Operação | Como |
|---|---|
| Incluir | `POST /clientes` ou `PUT /clientes/:id` com `endereco` preenchido |
| Alterar | `PUT /clientes/:id` com o endereço completo novo |
| Remover | `PUT /clientes/:id` com `endereco: null` **ou sem o campo** |
| Consultar | `GET /clientes`, `GET /clientes?page=…`, `GET /clientes/:id` devolvem `endereco` |

O `PUT /clientes/:id` recebe o cadastro **completo** (não é atualização parcial, ver `AtualizarClienteDto`): omitir
`endereco` remove o endereço gravado, como já acontece com `foto` e `observacao`. O único cliente que escreve
clientes é o Backoffice, que sempre envia o formulário inteiro.

`GET /pdv/clientes` **não** devolve o endereço: a projeção do PDV continua `id`, `codigo`, `nome`, `foto`,
`telefone` (`pdv-clientes.types.ts`).

## Erros

`400 VALIDATION_ERROR`, com `errors[].field` no caminho aninhado (`validationExceptionFactory`):

| Situação | `field` | `message` |
|---|---|---|
| cidade ausente/vazia | `endereco.cidade` | Cidade é obrigatória quando o endereço é informado. |
| estado ausente/vazio | `endereco.estado` | Estado é obrigatório quando o endereço é informado. |
| UF inexistente | `endereco.estado` | Estado deve ser uma UF válida (ex.: PB). |
| CEP fora do formato | `endereco.cep` | CEP inválido. Use 8 dígitos (ex.: 58000-000). |
| campo desconhecido | `endereco.<campo>` | rejeitado pelo whitelist global (`forbidNonWhitelisted`) |
| `endereco` não é objeto | `endereco` | Endereço deve ser um objeto. |

Payload inválido não grava nada; o endereço anterior permanece.

## Implementação

- Backend: `EnderecoClienteDto` (validação + trim/maiúsculas), `normalizarEndereco`/`normalizarCep`
  (`clientes/utils/normalizacao.util.ts`), subdocumento `endereco` em `cliente.schema.ts` (`default: null`).
- Backoffice: `src/utils/endereco-cliente.ts` (mesmas regras, usado pelo formulário e pelo Mock API), seção
  "Endereço" no diálogo de cliente (com "Remover endereço") e na ficha do cliente.
- Sem migração: documentos sem o campo são lidos como sem endereço (`default: null`).
