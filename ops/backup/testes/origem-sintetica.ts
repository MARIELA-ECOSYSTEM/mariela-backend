import { MongoClient, ObjectId } from "mongodb";
import { COLECOES_BACKUP, COLECOES_EXCLUIDAS, COLECOES_HISTORICAS_AUDITORIA, COLECOES_HISTORICAS_WHATSAPP } from "../lib/politica.js";

/**
 * Fase 60.4.3.4.21.2 — SOMENTE TESTES. Prepara uma ORIGEM SINTÉTICA "marielaDB" numa instância MongoDB LOCAL e
 * descartável em 127.0.0.1:27119 (nunca outra porta/host). Dados fictícios, sem nenhuma pessoa real.
 *
 * Uso: bun --no-env-file ops/backup/testes/origem-sintetica.ts <cenario>
 *   base | escrita-recente | caixa-aberto | colecao-desconhecida | reconciliacao-pendente | outro-banco | contagens
 *   | volume [n]  (Fase 21.2.4: acrescenta n documentos sintéticos a movimentacoes_estoque, para alongar o mongorestore)
 *   | tipos       (Fase 21.2.6: documentos com todos os tipos BSON e `_id` de vários tipos em movimentacoes_estoque)
 */

const URI = "mongodb://127.0.0.1:27119/?directConnection=true";
const cenario = process.argv[2] ?? "base";
const antigo = new Date(Date.now() - 2 * 3600_000);

async function base(c: MongoClient): Promise<void> {
  const db = c.db("marielaDB");
  await db.dropDatabase();
  const ts = { criadoEm: antigo, atualizadoEm: antigo };
  const produtos = [1, 2, 3].map((n) => ({ _id: new ObjectId(), codProduto: `PROD-${String(n).padStart(4, "0")}`, nome: `Produto sintético ${n}`, variantes: [{ _id: new ObjectId(), codVariante: `PROD-${n}-A`, tamanhos: [] }], ...ts }));
  const caixas = [1, 2].map((n) => ({ _id: new ObjectId(), codigo: `CAIXA-${String(n).padStart(4, "0")}`, status: "fechado", ...ts }));
  const vendas = [1, 2].map((n) => ({
    _id: new ObjectId(),
    codigo: `VENDA-2026-11-09-${String(n).padStart(4, "0")}`,
    numero: String(n).padStart(6, "0"),
    status: "concluida",
    caixaId: caixas[0]!._id.toHexString(),
    itens: [{ _id: new ObjectId(), produtoId: produtos[n - 1]!._id.toHexString(), quantidade: 1 }],
    cancelamentos: [],
    idempotencyKey: `idem-${n}`,
    ...ts,
  }));
  await db.collection("produtos").insertMany(produtos);
  await db.collection("caixas").insertMany(caixas);
  await db.collection("vendas").insertMany(vendas);
  await db.collection("movimentos_caixa").insertMany(vendas.map((v) => ({ caixaId: caixas[0]!._id, vendaId: v._id.toHexString(), tipo: "venda", idempotencyKey: null, ...ts })));
  await db.collection("movimentacoes_estoque").insertMany(vendas.map((v, i) => ({ produtoId: produtos[i]!._id, vendaId: v._id.toHexString(), tipo: "saida", origem: "venda", ...ts })));
  await db.collection("uploads_midia").insertOne({ _id: "upl-1" as unknown as ObjectId, produtoId: produtos[0]!._id, chave: "products/x/1.jpg", estado: "confirmado", ...ts });
  for (const [chave, colecao, prefixo, valor] of [
    ["usuario", "usuarios", "USR", 1],
    ["cliente", "clientes", "CLI", 1],
    ["vendedor", "vendedores", "VEN", 1],
    ["fornecedor", "fornecedores", "FOR", 1],
    ["colecao", "colecoes", "COL", 1],
    ["campanha", "campanhas", "CAM", 1],
  ] as const) {
    await db.collection(colecao).insertOne({ codigo: `${prefixo}-0001`, nome: `Fictício ${prefixo}`, telefoneNormalizado: colecao === "usuarios" ? undefined : `1190000000${valor}`, email: colecao === "usuarios" ? "ficticio@exemplo.invalid" : undefined, ...ts });
    await db.collection("sequencias").insertOne({ _id: chave as unknown as ObjectId, valor });
  }
  await db.collection("sequencias").insertMany([
    { _id: "venda" as unknown as ObjectId, valor: 2 },
    { _id: "produto" as unknown as ObjectId, valor: 3 },
    { _id: "caixa" as unknown as ObjectId, valor: 2 },
    { _id: "aquisicao" as unknown as ObjectId, valor: 1 },
  ]);
  await db.collection("adquirentes").insertOne({ nome: "Adquirente fictício", nomeNormalizado: "ADQUIRENTE FICTICIO", excluidoEm: null, ...ts });
  await db.collection("configuracoes").insertOne({ _id: "loja" as unknown as ObjectId, tamanhos: ["P", "M"], cores: ["Azul"] }); // sem timestamps → hash
  // Coleções HISTÓRICAS do WhatsApp com documentos SINTÉTICOS (números fictícios +55 00 …, sem pessoa real). Fase 6: são
  // excluídas do backup; a origem sintética as mantém (com dados e índices), como podem estar no Atlas, para provar que
  // o backup as aceita na origem e que NÃO entram no archive.
  const clienteSintetico = new ObjectId();
  await db.collection("mensagens_whatsapp").insertMany([
    {
      idempotencyKey: "00000000-0000-4000-8000-000000000001",
      hashConteudo: "sintetico",
      destinatarioTipo: "CLIENTE",
      destinatarioId: clienteSintetico,
      telefoneE164: "+5500900000001",
      waId: "5500900000001",
      templateChave: "aniversario_v1",
      templateNomeMeta: "mariela_aniversario_v1",
      templateIdioma: "pt_BR",
      templateCategoria: "MARKETING",
      wamid: "wamid.sintetico.1",
      estado: "aceita",
      origem: "CAMPANHA_ANIVERSARIO",
      campanhaTipo: "ANIVERSARIO",
      campanhaAno: 2026,
      chaveDeduplicacao: `ANIVERSARIO:2026:${clienteSintetico.toHexString()}`,
      chaveDeduplicacaoLiberada: null,
      usuarioId: "usuario-sintetico",
      enviandoEm: antigo,
      aceitaEm: antigo,
      erroCodigo: null,
      anomalias: [],
      ...ts,
    },
    {
      idempotencyKey: "00000000-0000-4000-8000-000000000002",
      hashConteudo: "sintetico",
      destinatarioTipo: "CLIENTE",
      destinatarioId: clienteSintetico,
      telefoneE164: "+5500900000001",
      waId: null,
      templateChave: "aniversario_v1",
      templateNomeMeta: "mariela_aniversario_v1",
      templateIdioma: "pt_BR",
      templateCategoria: "MARKETING",
      wamid: null,
      estado: "falha",
      origem: "INDIVIDUAL",
      campanhaTipo: null,
      campanhaAno: null,
      chaveDeduplicacao: null,
      chaveDeduplicacaoLiberada: null,
      usuarioId: "usuario-sintetico",
      enviandoEm: antigo,
      falhaEm: antigo,
      erroCodigo: "SEM_WHATSAPP",
      anomalias: [],
      ...ts,
    },
  ]);
  await db.collection("whatsapp_bloqueios").insertMany([
    { chave: "+5500900000002", tipoChave: "E164", ativo: true, clienteId: null, origem: "PALAVRA_CHAVE", motivo: null, usuarioId: null, criadoEm: antigo, desbloqueadoEm: null },
    { chave: "+5500900000003", tipoChave: "E164", ativo: false, clienteId: clienteSintetico, origem: "ADMIN", motivo: "sintético", usuarioId: "usuario-sintetico", criadoEm: antigo, desbloqueadoEm: antigo, desbloqueadoPor: "usuario-sintetico", motivoDesbloqueio: "sintético" },
  ]);
  for (const ev of (["movimentacoes_estoque"] as const)) await db.collection(ev).insertOne({ tipo: "sintetico", criadoEm: antigo });
  // Aquisições (22/12/2026): as 12 eventos_* continuam existindo em bancos antigos (produção tem eventos_auth e
  // eventos_configuracao) — com documentos aqui, para provar que ficam FORA do archive.
  for (const ev of COLECOES_HISTORICAS_AUDITORIA) await db.collection(ev).insertOne({ tipo: "sintetico-historico", criadoEm: antigo });
  // Coleções novas da política: um documento e os índices únicos de cada uma (o restore confere índices e contagens).
  const produtoAq = new ObjectId();
  await db.collection("aquisicoes").insertOne({
    codAquisicao: "AQ-000001", situacao: "confirmada", data: antigo, local: "Local sintético", cidade: "Cidade", uf: "SP",
    valorOperacional: 10, itens: [{ produtoId: produtoAq, codProduto: "PROD-9001", nomeProduto: "Sintético", nomeNormalizado: "sintetico", categoria: "Vestidos", custoUnitario: 40, modoPreco: "percentual", percentualAcrescimo: 100, precoSugerido: 80, quantidadeTotal: 1, custoTotal: 40, receitaPotencial: 80, combinacoes: [] }],
    totalMercadorias: 40, desembolsoTotal: 50, quantidadeProdutos: 1, quantidadeUnidades: 1, receitaPotencial: 80, confirmadaEm: antigo, criadoEm: antigo, atualizadoEm: antigo, __v: 1,
  });
  await db.collection("aquisicoes").createIndex({ codAquisicao: 1 }, { unique: true, name: "codAquisicao_1" });
  await db.collection("aquisicoes").createIndex({ "itens.produtoId": 1 }, { unique: true, name: "itens_produtoId_unico", partialFilterExpression: { "itens.produtoId": { $exists: true } } });
  await db.collection("fotos_historicas").insertOne({ produtoId: new ObjectId(), chave: "historico/sintetico-v3.webp", url: "https://midia.exemplo.invalid/historico/sintetico-v3.webp", orfas: [], atualizadoEm: antigo });
  await db.collection("fotos_historicas").createIndex({ produtoId: 1 }, { unique: true, name: "produtoId_1" });
  for (const tok of COLECOES_EXCLUIDAS.filter((c) => c === "refresh_tokens" || c === "vendedor_refresh_tokens")) {
    await db.collection(tok).insertOne({ tokenHash: `hash-${tok}`, expiresAt: new Date(Date.now() + 86400_000), criadoEm: antigo });
    await db.collection(tok).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
    await db.collection(tok).createIndex({ tokenHash: 1 }, { unique: true });
  }
  // Fase 22.8.9.10.7.4 — janela de atendimento (excluída do backup), com a forma e os índices reais.
  await db.collection("whatsapp_janelas").insertOne({ phoneNumberId: "100000000000001", waId: "5500900000004", ultimaMensagemEm: antigo, criadoEm: antigo });
  await db.collection("whatsapp_janelas").createIndex({ phoneNumberId: 1, waId: 1 }, { unique: true, name: "contato_unico" });
  await db.collection("whatsapp_janelas").createIndex({ ultimaMensagemEm: 1 }, { name: "expiracao", expireAfterSeconds: 30 * 24 * 60 * 60 });
  // Índices representativos (únicos, parciais, esparsos) — os mesmos tipos da produção.
  await db.collection("produtos").createIndex({ codProduto: 1 }, { unique: true });
  await db.collection("produtos").createIndex({ "variantes.codVariante": 1 }, { unique: true, sparse: true });
  await db.collection("vendas").createIndex({ codigo: 1 }, { unique: true });
  await db.collection("vendas").createIndex({ numero: 1 }, { unique: true });
  await db.collection("vendas").createIndex({ idempotencyKey: 1 }, { unique: true, partialFilterExpression: { idempotencyKey: { $type: "string" } } });
  await db.collection("caixas").createIndex({ status: 1 }, { unique: true, partialFilterExpression: { status: "aberto" } });
  await db.collection("clientes").createIndex({ telefoneNormalizado: 1 }, { unique: true, partialFilterExpression: { excluidoEm: null } });
  await db.collection("uploads_midia").createIndex({ chave: 1 }, { unique: true });
  await db.collection("movimentos_caixa").createIndex({ caixaId: 1, dataHora: -1 });
  // Os mesmos índices das coleções históricas do WhatsApp (únicos e parciais), como foram criados pelo backend antigo.
  await db.collection("mensagens_whatsapp").createIndex({ idempotencyKey: 1 }, { unique: true, name: "idempotencyKey_unica" });
  await db.collection("mensagens_whatsapp").createIndex(
    { chaveDeduplicacao: 1 },
    { unique: true, name: "chaveDeduplicacao_unica", partialFilterExpression: { chaveDeduplicacao: { $type: "string" } } },
  );
  await db.collection("mensagens_whatsapp").createIndex({ wamid: 1 }, { unique: true, name: "wamid_unico", partialFilterExpression: { wamid: { $type: "string" } } });
  await db.collection("whatsapp_bloqueios").createIndex({ chave: 1 }, { unique: true, name: "chave_ativa_unica", partialFilterExpression: { ativo: true } });
  // Garante as 27 + 5 coleções (mesmo as que ficaram sem documento).
  const existentes = (await db.listCollections({}, { nameOnly: true }).toArray()).map((x) => x.name);
  for (const n of [...COLECOES_BACKUP, ...COLECOES_EXCLUIDAS]) if (!existentes.includes(n)) await db.createCollection(n);
}

async function principal(): Promise<void> {
  const c = new MongoClient(URI, { serverSelectionTimeoutMS: 10_000 });
  await c.connect();
  try {
    const db = c.db("marielaDB");
    switch (cenario) {
      case "base":
        await base(c);
        break;
      case "escrita-recente":
        await db.collection("vendas").updateOne({}, { $set: { atualizadoEm: new Date() } });
        break;
      case "caixa-aberto":
        await db.collection("caixas").updateOne({}, { $set: { status: "aberto" } });
        break;
      case "colecao-desconhecida":
        await db.createCollection("colecao_nao_prevista");
        break;
      case "reconciliacao-pendente":
        await db.collection("vendas").updateOne({}, { $set: { cancelamentos: [{ _id: new ObjectId(), itens: [{ itemId: "x", quantidade: 1, restaurado: false, estadoRestauracao: "pendente", proximaTentativaEm: null }] }] } });
        break;
      case "outro-banco":
        await c.db("outroDB").dropDatabase();
        await c.db("outroDB").collection("vendas").insertOne({ sintetico: true });
        break;
      case "volume": {
        // Fase 21.2.4: mais documentos (sintéticos) para que o mongorestore dure o bastante para os testes de concorrência.
        const ev = "movimentacoes_estoque";
        const n = Number(process.argv[3] ?? 200_000);
        for (let i = 0; i < n; i += 10_000) {
          await db.collection(ev).insertMany(Array.from({ length: Math.min(10_000, n - i) }, (_, k) => ({ tipo: "volume-sintetico", seq: i + k, carga: "x".repeat(64), criadoEm: antigo })), { ordered: false });
        }
        break;
      }
      case "tipos": {
        // Fase 21.2.6: documentos com TODOS os tipos BSON exigidos pela comparação canônica (e `_id` de vários tipos).
        const { Binary, Decimal128, Double, Int32, Long, Timestamp, UUID } = await import("mongodb");
        const ev = "movimentacoes_estoque";
        await db.collection(ev).insertMany([
          {
            _id: new ObjectId(),
            tipoTeste: "completo",
            s: "texto",
            i: new Int32(1),
            l: Long.fromNumber(2),
            d: new Double(1.0),
            dz: new Double(-0),
            dec: Decimal128.fromString("1.10"),
            dt: new Date(1700000000123),
            b: new Binary(Buffer.from([1, 2, 3]), 0),
            u: new UUID("0f8fad5b-d9cb-469f-a165-70867728950e"),
            ts: new Timestamp({ t: 5, i: 7 }),
            emb: { a: [1, { b: null }], c: "z" },
            arr: [1, 2, 3],
            n: null,
            criadoEm: antigo,
          },
          { _id: new ObjectId(), tipoTeste: "simples", v: 1, criadoEm: antigo },
          { _id: "id-texto" as unknown as ObjectId, tipoTeste: "id", criadoEm: antigo },
          { _id: new Int32(7) as unknown as ObjectId, tipoTeste: "id", criadoEm: antigo },
          { _id: new UUID("1b4e28ba-2fa1-11d2-883f-0016d3cca427") as unknown as ObjectId, tipoTeste: "id", criadoEm: antigo },
          { _id: Decimal128.fromString("9.99") as unknown as ObjectId, tipoTeste: "id", criadoEm: antigo },
          { _id: { composto: 1, parte: "a" } as unknown as ObjectId, tipoTeste: "id", criadoEm: antigo },
        ]);
        break;
      }
      case "contagens": {
        const r: Record<string, number> = {};
        for (const n of COLECOES_BACKUP) r[n] = await db.collection(n).countDocuments({});
        console.log(JSON.stringify(r));
        break;
      }
      default:
        throw new Error(`cenário desconhecido: ${cenario}`);
    }
    if (cenario !== "contagens") console.log(JSON.stringify({ ok: true, cenario }));
  } finally {
    await c.close();
  }
}

await principal();
