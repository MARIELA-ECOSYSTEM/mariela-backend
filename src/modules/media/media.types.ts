/** Parâmetros que o backend (e só ele) fornece ao presigner — nunca vêm direto do cliente. */
export interface AssinarUploadParams {
  key: string;
  contentType: string;
  contentLength: number;
  expiresInSeconds: number;
  /** Fase 60.1 — quando informado, o `Cache-Control` também entra na assinatura (o cliente precisa enviá-lo igual). */
  cacheControl?: string;
}


/** Resultado do `HeadObject`: ausência é um resultado normal (o cliente pode não ter enviado), não uma falha do storage. */
export type InspecaoObjeto = { existe: false } | { existe: true; tamanho: number | null; contentType: string | null; etag?: string };

/**
 * Fase 60.4.3.4.1 — leitura COMPLETA do objeto para a validação de conteúdo. `alterado` = o objeto não é mais a
 * versão inspecionada (ETag diferente, `If-Match` → 412) ou passou do tamanho esperado.
 */
export type LeituraObjeto = { estado: "ausente" } | { estado: "alterado" } | { estado: "lido"; bytes: Uint8Array };

export interface LerObjetoOpcoes {
  /** Bytes máximos aceitos (o tamanho registrado na solicitação); acima disso a leitura é `alterado`. */
  tamanhoMaximo: number;
  /** ETag do `HeadObject`: garante que o conteúdo validado é exatamente a versão inspecionada. */
  ifMatch?: string;
}

export interface GravarObjetoOpcoes {
  contentType: string;
  cacheControl: string;
}

/**
 * Fase 60.1 — abstração completa do storage de mídia. Toda falha do provedor (rede, credencial, erro do serviço)
 * é sinalizada como `ApiException.storageUnavailable` (`STORAGE_UNAVAILABLE`); objeto ausente nunca é erro.
 */
export interface MediaStorage {
  /** URL assinada para o `PUT` direto ao bucket (cálculo local, sem chamada de rede). */
  assinarUpload(params: AssinarUploadParams): Promise<string>;
  inspecionarObjeto(key: string): Promise<InspecaoObjeto>;
  /** Primeiros `quantidade` bytes do objeto (Range); `null` se o objeto não existe. */
  lerPrimeirosBytes(key: string, quantidade: number): Promise<Uint8Array | null>;
  /** Fase 60.4.3.4.1 — objeto inteiro (limitado a `tamanhoMaximo`), condicionado ao ETag quando informado. */
  lerObjeto(key: string, opcoes: LerObjetoOpcoes): Promise<LeituraObjeto>;
  /**
   * Fase 7.1 — grava o objeto pelo PRÓPRIO backend (`PutObject`), sobrescrevendo uma versão anterior da mesma chave.
   * Usado só pelas cópias reduzidas da venda (`sales-snapshots/`); os arquivos da galeria continuam entrando pelo `PUT`
   * assinado do cliente.
   */
  gravarObjeto(key: string, bytes: Uint8Array, opcoes: GravarObjetoOpcoes): Promise<void>;
  /**
   * Exclui o objeto (idempotente: objeto já ausente não é erro no S3/R2). Fase 7 — usado pelo `DELETE` da mídia, pela
   * substituição e pela retomada de exclusões pendentes; antes era só da limpeza de uploads abandonados.
   */
  excluirObjeto(key: string): Promise<void>;
  /**
   * Fase 7.6.2 — chaves de TODOS os objetos sob `prefixo` (paginado até o fim). Usado só pela limpeza de objetos
   * sintéticos de um ambiente (`midias:limpar-prefixo`); o prefixo precisa estar no escopo do ambiente e nunca vazio.
   */
  listarObjetos?(prefixo: string): Promise<string[]>;
}

/** Contrato de resposta de `POST /produtos/:id/midias/uploads` (Fase 60.1). Sem URL pública: a mídia só existe depois da confirmação. */
export interface UploadGaleriaAutorizado {
  uploadId: string;
  uploadUrl: string;
  method: "PUT";
  /** `Content-Type` e `Cache-Control` — ambos assinados; o `Content-Length` (também assinado) é o `size` declarado. */
  headers: Record<string, string>;
  expiresIn: number;
}
