import { Injectable } from "@nestjs/common";
import { ApiException } from "../../common/exceptions/api.exception.js";
import type { ApiMeta } from "../../common/types/api-response.interface.js";
import { AdquirentesRepository } from "./adquirentes.repository.js";
import { PARCELAS_MAXIMO_CREDITO, PERCENTUAL_MAXIMO, ROTULO_BANDEIRA, type Bandeira, type ModalidadeTarifa } from "./adquirentes.constants.js";
import type { AtualizarAdquirenteDto } from "./dto/atualizar-adquirente.dto.js";
import type { CriarAdquirenteDto } from "./dto/criar-adquirente.dto.js";
import type { ListarAdquirentesQueryDto } from "./dto/listar-adquirentes-query.dto.js";
import type { TarifaConfigDto, TarifaPixDto } from "./dto/tarifa-config.dto.js";
import type { AdquirenteDocument } from "./schemas/adquirente.schema.js";
import type { TarifaConfigDados, TarifaPixDados } from "./adquirentes.types.js";
import { normalizarNomeAdquirente } from "./utils/normalizar-nome.util.js";

export interface TarifaConfigRespostaPublica extends TarifaConfigDados {
  id: string;
}

export interface AdquirenteRespostaPublica {
  id: string;
  nome: string;
  ativo: boolean;
  observacao: string | null;
  tabelaTarifas: TarifaConfigRespostaPublica[];
  /** Item 4 — tarifa PIX (ISENTO quando nunca configurada). */
  pix: TarifaPixDados;
  /** Item 4 — versão da configuração de tarifas (cartões + PIX). */
  versaoTabela: number;
  tabelaAtualizadaEm: Date | null;
  excluidoEm: Date | null;
  criadoEm: Date;
  atualizadoEm: Date;
}

export interface ResultadoListaAdquirentes {
  data: AdquirenteRespostaPublica[];
  meta: ApiMeta;
}

const invalido = (mensagem: string, campo = "tabelaTarifas") => ApiException.validation("Dados inválidos.", [{ field: campo, message: mensagem }]);

/** Forma canônica (ordenada) da configuração de tarifas — base da decisão "mudou de verdade → nova versão". */
function configuracaoCanonica(tabela: readonly TarifaConfigDados[], pix: TarifaPixDados): string {
  const linhas = tabela
    .map((t) => `${t.modalidade}|${t.bandeira ?? "PADRAO"}|${t.parcelas}|${Math.round(t.percentual * 100)}`)
    .sort();
  const pixCanonico = `${pix.tipo}|${pix.percentual === null ? "-" : Math.round(pix.percentual * 100)}|${pix.valorFixo === null ? "-" : Math.round(pix.valorFixo * 100)}`;
  return JSON.stringify({ linhas, pix: pixCanonico });
}

function pixDoDocumento(adquirente: AdquirenteDocument): TarifaPixDados {
  const pix = adquirente.pix;
  return { tipo: pix?.tipo ?? "ISENTO", percentual: pix?.percentual ?? null, valorFixo: pix?.valorFixo ?? null };
}

function tabelaDoDocumento(adquirente: AdquirenteDocument): TarifaConfigDados[] {
  return adquirente.tabelaTarifas.map((t) => ({ modalidade: t.modalidade, bandeira: t.bandeira ?? null, parcelas: t.parcelas, percentual: t.percentual }));
}

/**
 * CRUD administrativo de Adquirentes: nome, status, observação, tabela de tarifas de cartão e tarifa PIX. A APLICAÇÃO de
 * uma tarifa num pagamento é feita por `calcularTarifa` (`tarifas/resolver-tarifa.ts`), chamada pelo `VendasService` e
 * pelas prévias — este service só valida e guarda a configuração.
 */
@Injectable()
export class AdquirentesService {
  constructor(
    private readonly adquirentesRepository: AdquirentesRepository,
  ) {}

  async criar(dto: CriarAdquirenteDto): Promise<AdquirenteRespostaPublica> {
    const nomeNormalizado = normalizarNomeAdquirente(dto.nome);
    await this.garantirNomeDisponivel(nomeNormalizado);
    const tabelaTarifas = this.validarTabelaTarifas(dto.tabelaTarifas ?? []);
    const pix = this.validarPix(dto.pix);

    const adquirente = await this.adquirentesRepository.criar({
      nome: dto.nome.trim(),
      nomeNormalizado,
      ativo: dto.ativo ?? true,
      observacao: dto.observacao?.trim() || null,
      tabelaTarifas,
      pix,
      versaoTabela: 1,
      tabelaAtualizadaEm: new Date(),
      excluidoEm: null,
    });

    return this.paraRespostaPublica(adquirente);
  }

  async listar(query: ListarAdquirentesQueryDto): Promise<ResultadoListaAdquirentes> {
    const { itens, total } = await this.adquirentesRepository.listarAtivas(query.busca, query.page, query.limit);
    return {
      data: itens.map((item) => this.paraRespostaPublica(item)),
      meta: { total, page: query.page, limit: query.limit, totalPages: Math.max(1, Math.ceil(total / query.limit)) },
    };
  }

  /** Fase 59 — adquirentes ativas e não excluídas, para a consulta do PDV (`PdvPagamentosService`). Somente leitura. */
  async listarAtivasParaVenda(): Promise<AdquirenteRespostaPublica[]> {
    const itens = await this.adquirentesRepository.listarAtivasParaVenda();
    return itens.map((item) => this.paraRespostaPublica(item));
  }

  async obterPorId(id: string): Promise<AdquirenteRespostaPublica> {
    const adquirente = await this.adquirentesRepository.encontrarPorIdOuFalhar(id);
    return this.paraRespostaPublica(adquirente);
  }

  /**
   * PARCIAL de propósito (`PATCH`): só altera o que veio no DTO. `tabelaTarifas` e `pix`, quando enviados, substituem a
   * configuração correspondente inteira. Item 4 — a versão da tabela só sobe quando a configuração resultante é
   * DIFERENTE da gravada (comparada contra o documento fresco de cada tentativa da retentativa otimista).
   */
  async atualizar(id: string, dto: AtualizarAdquirenteDto): Promise<AdquirenteRespostaPublica> {
    let nomeNormalizado: string | undefined;
    if (dto.nome !== undefined) {
      nomeNormalizado = normalizarNomeAdquirente(dto.nome);
      await this.garantirNomeDisponivel(nomeNormalizado, id);
    }
    const tabelaTarifas = dto.tabelaTarifas !== undefined ? this.validarTabelaTarifas(dto.tabelaTarifas) : undefined;
    const pix = dto.pix !== undefined ? this.validarPix(dto.pix) : undefined;

    const adquirente = await this.adquirentesRepository.salvarComRetentativa(id, (documento) => {
      if (dto.nome !== undefined) {
        documento.nome = dto.nome.trim();
        documento.nomeNormalizado = nomeNormalizado!;
      }
      if (dto.ativo !== undefined) documento.ativo = dto.ativo;
      if (dto.observacao !== undefined) documento.observacao = dto.observacao?.trim() || null;
      if (tabelaTarifas !== undefined || pix !== undefined) {
        const antes = configuracaoCanonica(tabelaDoDocumento(documento), pixDoDocumento(documento));
        const depois = configuracaoCanonica(tabelaTarifas ?? tabelaDoDocumento(documento), pix ?? pixDoDocumento(documento));
        if (antes !== depois) {
          if (tabelaTarifas !== undefined) documento.tabelaTarifas = tabelaTarifas as never;
          if (pix !== undefined) documento.pix = pix;
          documento.versaoTabela = (documento.versaoTabela ?? 1) + 1;
          documento.tabelaAtualizadaEm = new Date();
        }
      }
    });

    return this.paraRespostaPublica(adquirente);
  }

  /**
   * Soft delete — nunca apaga fisicamente (a adquirente pode estar referenciada em vendas históricas, que guardam o
   * próprio snapshot). Uma adquirente já excluída não é encontrada por `encontrarPorIdOuFalhar` (404 na repetição).
   */
  async excluir(id: string): Promise<void> {
    const adquirente = await this.adquirentesRepository.encontrarPorIdOuFalhar(id);
    adquirente.excluidoEm = new Date();
    await adquirente.save();
  }

  /**
   * Item 4 — débito só em 1x; crédito de 1x a 12x (o intervalo genérico já é validado pelo DTO); percentual 0–100 (DTO);
   * e nenhuma combinação (modalidade, bandeira, parcelas) se repete — inclusive a tarifa PADRÃO (`bandeira` nula), que
   * é única por modalidade/parcelas. Validado aqui porque cruza os itens do próprio array embutido.
   */
  private validarTabelaTarifas(tarifas: TarifaConfigDto[]): TarifaConfigDados[] {
    const vistos = new Set<string>();
    for (const tarifa of tarifas) {
      if (tarifa.modalidade === "debito" && tarifa.parcelas !== 1) throw invalido("Débito só pode ter 1 parcela.");
      if (tarifa.parcelas > PARCELAS_MAXIMO_CREDITO) throw invalido(`Crédito vai de 1x a ${PARCELAS_MAXIMO_CREDITO}x.`);
      // Mesmo teto do DTO e do schema, garantido também para quem chama o serviço sem passar pelo DTO.
      if (!(tarifa.percentual >= 0 && tarifa.percentual <= PERCENTUAL_MAXIMO)) {
        throw invalido(`Percentual deve ser de 0 a ${PERCENTUAL_MAXIMO}%.`);
      }
      const bandeira = tarifa.bandeira ?? null;
      const chave = `${tarifa.modalidade}:${bandeira ?? "PADRAO"}:${tarifa.parcelas}`;
      if (vistos.has(chave)) {
        const modalidade = tarifa.modalidade === "credito" ? "crédito" : "débito";
        const alvo = bandeira ? ROTULO_BANDEIRA[bandeira] : "tarifa padrão";
        throw invalido(`Já existe uma tarifa para ${modalidade} em ${tarifa.parcelas}x (${alvo}).`);
      }
      vistos.add(chave);
    }

    return tarifas.map(
      (tarifa): TarifaConfigDados => ({
        modalidade: tarifa.modalidade as ModalidadeTarifa,
        bandeira: (tarifa.bandeira ?? null) as Bandeira | null,
        parcelas: tarifa.parcelas,
        percentual: tarifa.percentual,
      }),
    );
  }

  /**
   * Item 4 — exatamente UM tipo de tarifa PIX. Campo do tipo que não se aplica é RECUSADO (nunca guardado como resíduo
   * de outra modalidade): ISENTO sem valores; PERCENTUAL exige só `percentual`; FIXO exige só `valorFixo`. Ausente = ISENTO.
   */
  private validarPix(dto: TarifaPixDto | undefined): TarifaPixDados {
    if (!dto) return { tipo: "ISENTO", percentual: null, valorFixo: null };
    const temPercentual = dto.percentual !== undefined && dto.percentual !== null;
    const temFixo = dto.valorFixo !== undefined && dto.valorFixo !== null;
    if (dto.tipo === "ISENTO") {
      if (temPercentual || temFixo) throw invalido("PIX isento não aceita percentual nem valor fixo.", "pix");
      return { tipo: "ISENTO", percentual: null, valorFixo: null };
    }
    if (dto.tipo === "PERCENTUAL") {
      if (temFixo) throw invalido("PIX percentual não aceita valor fixo: escolha percentual OU valor fixo.", "pix");
      if (!temPercentual) throw invalido("Informe o percentual da tarifa PIX.", "pix");
      return { tipo: "PERCENTUAL", percentual: dto.percentual!, valorFixo: null };
    }
    if (temPercentual) throw invalido("PIX com valor fixo não aceita percentual: escolha percentual OU valor fixo.", "pix");
    if (!temFixo) throw invalido("Informe o valor fixo da tarifa PIX.", "pix");
    return { tipo: "FIXO", percentual: null, valorFixo: dto.valorFixo! };
  }

  private async garantirNomeDisponivel(nomeNormalizado: string, ignorarId?: string): Promise<void> {
    const existente = await this.adquirentesRepository.encontrarPorNomeNormalizado(nomeNormalizado, ignorarId);
    if (existente) {
      throw ApiException.conflict("Já existe uma adquirente cadastrada com este nome.");
    }
  }

  private paraRespostaPublica(adquirente: AdquirenteDocument): AdquirenteRespostaPublica {
    const json = adquirente.toJSON() as unknown as AdquirenteRespostaPublica;
    // Linhas e PIX anteriores ao Item 4: sem os campos novos — explicitamente padrão/isento na resposta.
    return {
      ...json,
      tabelaTarifas: json.tabelaTarifas.map((t) => ({ ...t, bandeira: t.bandeira ?? null })),
      pix: pixDoDocumento(adquirente),
      versaoTabela: adquirente.versaoTabela ?? 1,
      tabelaAtualizadaEm: adquirente.tabelaAtualizadaEm ?? null,
    };
  }
}
