export const TIPOS_DE_MIDIA = ["image", "video"] as const;
export type TipoMidia = (typeof TIPOS_DE_MIDIA)[number];

/**
 * MIME permitidos por tipo, com as extensões de nome de arquivo aceitas para cada um (a primeira é a canônica,
 * usada na chave do objeto). O tipo declarado pelo cliente NUNCA é confiado além disso: o R2 não verifica o
 * conteúdo, então o `Content-Type` e o `Content-Length` entram na assinatura (ver `R2PresignerProvider`).
 */
export const MIME_PERMITIDOS: Record<TipoMidia, Readonly<Record<string, readonly string[]>>> = {
  image: {
    "image/jpeg": ["jpg", "jpeg"],
    "image/png": ["png"],
    "image/webp": ["webp"],
    "image/gif": ["gif"],
  },
  video: {
    "video/mp4": ["mp4"],
  },
};

export const TODOS_OS_MIME_PERMITIDOS: readonly string[] = TIPOS_DE_MIDIA.flatMap((tipo) => Object.keys(MIME_PERMITIDOS[tipo]));

const MEGABYTE = 1024 * 1024;
export const TAMANHO_MAXIMO_BYTES: Record<TipoMidia, number> = {
  image: 5 * MEGABYTE,
  video: 15 * MEGABYTE,
};
export const ROTULO_TAMANHO_MAXIMO: Record<TipoMidia, string> = {
  image: "5 MB",
  video: "15 MB",
};

/** Validade da URL de upload — curta de propósito (10 minutos). */
export const EXPIRACAO_UPLOAD_SEGUNDOS = 600;

/**
 * Fase 60.4.1 — transporte das chamadas de rede ao R2 (`HeadObject`, `GetObject` com Range, `DeleteObject`; a
 * assinatura de URL é cálculo local e não usa nada disto). Valores PADRÃO, sobrescrevíveis por
 * `R2_CONNECTION_TIMEOUT_MS`, `R2_REQUEST_TIMEOUT_MS` e `R2_MAX_ATTEMPTS`. São decisões operacionais deste
 * projeto (não recomendações da Cloudflare): as respostas são minúsculas (cabeçalhos, 16 bytes, exclusão), então
 * 3 s para conectar + 10 s para responder (13 s por tentativa) já são folgados; 2 tentativas = uma única nova
 * tentativa para falha transitória, sem multiplicar a espera de quem está numa requisição HTTP.
 *
 * O prazo de cada tentativa (conexão + resposta) é aplicado pelo PRÓPRIO projeto, com `AbortSignal`: medido nesta
 * fase, no runtime Bun (o de produção) os timeouts do handler HTTP do SDK não interrompem uma requisição sem
 * resposta. Ver `R2PresignerProvider.enviar`.
 */
export const TRANSPORTE_R2_PADRAO = {
  timeoutConexaoMs: 3_000,
  timeoutRequisicaoMs: 10_000,
  maxTentativas: 2,
} as const;

/** Espera antes da N-ésima nova tentativa: N × este valor (250 ms, 500 ms, ...) — entra no prazo total da operação. */
export const ESPERA_ENTRE_TENTATIVAS_R2_MS = 250;

/**
 * Faixas aceitas para as variáveis de transporte (validadas no boot e pelo comando `midias:verificar-r2`): evitam
 * um prazo tão curto que corta toda chamada e uma espera que prenda a requisição HTTP por minutos.
 */
export const LIMITES_TRANSPORTE_R2 = {
  R2_CONNECTION_TIMEOUT_MS: { minimo: 100, maximo: 60_000 },
  R2_REQUEST_TIMEOUT_MS: { minimo: 100, maximo: 120_000 },
  R2_MAX_ATTEMPTS: { minimo: 1, maximo: 5 },
} as const;

/** Prefixo controlado pelo backend: o cliente nunca informa bucket nem chave. */
export const PREFIXO_CHAVE_PRODUTOS = "products";

/** Token da abstração de storage (`MediaStorage`: assinar, inspecionar, ler, gravar, excluir) — trocado por um falso nos testes. */
export const MEDIA_STORAGE = Symbol("MEDIA_STORAGE");

/**
 * Limite de mídias ATIVAS da galeria. Fase 7 — imagem: por VARIANTE (cada variante tem a sua galeria); vídeo: por
 * produto. Vale para o que AUMENTA a galeria (upload novo); a substituição troca uma mídia por outra do mesmo tipo
 * (e da mesma variante) e nunca consome vaga.
 */
export const LIMITE_MIDIAS_GALERIA: Record<TipoMidia, number> = {
  image: 10,
  video: 1,
};

/**
 * Fase 22.8.9.9 — limite de REQUISIÇÕES das operações de upload, por ADMIN autenticado (`sub` do JWT), em janela
 * fixa, em memória do processo (mesmo armazenamento do throttler global; sem Redis). Soma-se ao piso global por IP
 * (300 req/60 s), que continua valendo para todas as rotas.
 *   - `solicitacao`: `POST /produtos/:id/midias/uploads` (assina uma URL de envio ao R2). Cada uma cria um
 *     registro de 24 h e libera um PUT de até 15 MiB.
 *   - `confirmacao`: `POST /produtos/:id/midias/uploads/:uploadId/confirmacao` — a operação mais cara (lê o
 *     objeto inteiro do storage e roda a validação estrutural num subprocesso).
 * 30 por 60 s cada: preencher a galeria de uma variante (10 imagens) usa 10 de cada, então sobra margem para
 * substituições e novas tentativas sem que um laço do cliente ou um token vazado dispare centenas de URLs/validações.
 * Leitura e edição da galeria (GET, PUT principal/ordem, DELETE) não entram: só o piso global.
 */
export const OPERACOES_UPLOAD_LIMITADAS = ["solicitacao", "confirmacao"] as const;
export type OperacaoUploadLimitada = (typeof OPERACOES_UPLOAD_LIMITADAS)[number];
export const LIMITE_REQUISICOES_UPLOAD: Record<OperacaoUploadLimitada, { limite: number; janelaMs: number }> = {
  solicitacao: { limite: 30, janelaMs: 60_000 },
  confirmacao: { limite: 30, janelaMs: 60_000 },
};

/**
 * Cache dos objetos da GALERIA. Entra na assinatura do `PUT`, então o objeto nasce com ele (o R2 devolve o mesmo
 * `Cache-Control` gravado no objeto em toda leitura pública).
 *
 * Fase 7.1 — 5 minutos (antes: 1 ano + `immutable`). A chave nunca é reaproveitada, mas a foto EXCLUÍDA continuava
 * sendo servida pela borda da CDN pelo prazo do cache (medido na Fase 7: 200 na URL já consultada, 404 com query
 * nova). Com `max-age=300`, uma foto excluída deixa de ser servida em no máximo ~5 minutos sem depender de purge.
 * Objetos enviados ANTES desta fase mantêm o cabeçalho antigo gravado neles (o R2 não reescreve metadados).
 */
export const CACHE_CONTROL_MIDIA = "public, max-age=300";

/**
 * Prefixo das antigas cópias por venda (Fase 7.1, removidas nas Aquisições). Continua RESERVADO: nenhum prefixo de
 * ambiente pode começar por ele (objetos antigos de homologação podem existir).
 */
export const PREFIXO_CHAVE_SNAPSHOTS_VENDA = "sales-snapshots";

/**
 * Aquisições (spec v3, seção 13; ajuste A-1) — FOTO HISTÓRICA do produto excluído fisicamente:
 * `[prefixo/]historico/{produtoId}-v{versao}-{tentativa}.webp`. A versão (`__v` lido na exclusão) liga a imagem à versão
 * efetivamente excluída; a tentativa (aleatória) torna cada chave única — nunca regravada, nunca reaproveitada. A chave
 * efetiva fica em `fotos_historicas` (riscos 9.2/9.3 do relatório pré-release).
 */
export const PREFIXO_CHAVE_HISTORICO = "historico";

/** Cache das fotos históricas: cada chave é de UMA tentativa de UMA versão e nunca é regravada (chave única). */
export const CACHE_CONTROL_FOTO_HISTORICA = "public, max-age=31536000, immutable";

/**
 * Prazo do REGISTRO pendente em `uploads_midia` (24 h), distinto da validade da URL assinada
 * (`EXPIRACAO_UPLOAD_SEGUNDOS`): depois dele a confirmação é recusada e o registro fica elegível para a limpeza futura.
 */
export const PRAZO_LIMPEZA_UPLOAD_MS = 24 * 60 * 60 * 1000;

/** Bytes lidos do início do objeto para conferir a assinatura real do formato (WebP precisa de 12; MP4 de 8). */
export const BYTES_ASSINATURA_FORMATO = 16;

/**
 * Fase 60.3.1 — `confirmando` e `limpando` são RESERVAS transitórias, mutuamente exclusivas, adquiridas por
 * escrita condicional a partir de `pendente`: a confirmação só grava o produto segurando `confirmando`, e a limpeza
 * só exclui o objeto segurando `limpando`. Ver `UploadsMidiaRepository` e `limpar-uploads-abandonados.comando.ts`.
 */
export const ESTADOS_UPLOAD_MIDIA = ["pendente", "confirmando", "confirmado", "removido", "limpando", "descartado"] as const;
export type EstadoUploadMidia = (typeof ESTADOS_UPLOAD_MIDIA)[number];
