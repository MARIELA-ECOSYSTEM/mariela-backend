import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Post, Put, UseGuards } from "@nestjs/common";
import { ApiBearerAuth, ApiOperation, ApiTags } from "@nestjs/swagger";
import { CurrentUser } from "../../common/decorators/current-user.decorator.js";
import { Roles } from "../../common/decorators/roles.decorator.js";
import { JwtAuthGuard } from "../../common/guards/jwt-auth.guard.js";
import { RolesGuard } from "../../common/guards/roles.guard.js";
import { ConfirmarUploadDto, DefinirMidiaPrincipalDto, ReordenarMidiasDto, SolicitarUploadGaleriaDto } from "./dto/galeria.dto.js";
import { GaleriaService } from "./galeria.service.js";
import { LimitarUploadMidia } from "./limite-upload-midia.js";

/**
 * Galeria de mídia do produto — Fase 7: uma galeria de IMAGENS por variante (ordem e principal próprias) e o vídeo do
 * produto. Só o Backoffice (`JwtAuthGuard` + `ADMIN`); o token do PDV é assinado com outro segredo e nunca é aceito.
 */
@ApiTags("Mídia — Galeria do produto")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles("ADMIN")
@Controller("produtos")
export class GaleriaController {
  constructor(private readonly galeriaService: GaleriaService) {}

  @Post(":id/midias/uploads")
  @HttpCode(HttpStatus.OK)
  @LimitarUploadMidia("solicitacao")
  @ApiOperation({
    summary: "Autoriza o envio de uma imagem (de uma variante) ou do vídeo do produto (URL pré-assinada de 10 min).",
    description:
      "Imagem exige `varianteId` (fixada aqui; a confirmação não a troca). Registra o upload como pendente e devolve `uploadId`, " +
      "`uploadUrl`, `method` e os `headers` que o `PUT` deve enviar exatamente assim (Content-Type e Cache-Control assinados; " +
      "Content-Length = `size`). A galeria não muda até a confirmação.",
  })
  async solicitarUpload(@Param("id") id: string, @Body() dto: SolicitarUploadGaleriaDto, @CurrentUser("sub") usuarioId: string) {
    return { data: await this.galeriaService.solicitarUpload(id, dto, usuarioId) };
  }

  @Post(":id/midias/uploads/:uploadId/confirmacao")
  @HttpCode(HttpStatus.CREATED)
  @LimitarUploadMidia("confirmacao")
  @ApiOperation({
    summary: "Confirma o upload: verifica o objeto no storage e inclui a mídia na galeria (idempotente).",
    description: "Opcional: `principal` (só imagem; principal da sua variante) e `substituiMidiaId` (só confirmatório).",
  })
  async confirmarUpload(@Param("id") id: string, @Param("uploadId") uploadId: string, @Body() dto: ConfirmarUploadDto, @CurrentUser("sub") usuarioId: string) {
    return { data: await this.galeriaService.confirmarUpload(id, uploadId, dto, usuarioId) };
  }

  @Get(":id/midias")
  @ApiOperation({ summary: "Galeria do produto: mídias (variante a variante, depois o vídeo) e a principal efetiva de cada variante." })
  async listar(@Param("id") id: string) {
    return { data: await this.galeriaService.listar(id) };
  }

  @Put(":id/midias/principal")
  @ApiOperation({ summary: "Define a imagem principal da variante a que a imagem pertence." })
  async definirPrincipal(@Param("id") id: string, @Body() dto: DefinirMidiaPrincipalDto) {
    return { data: await this.galeriaService.definirPrincipal(id, dto.midiaId) };
  }

  @Put(":id/midias/ordem")
  @ApiOperation({ summary: "Reordena a galeria de UMA variante: recebe `varianteId` e todas as imagens dela na nova ordem." })
  async reordenar(@Param("id") id: string, @Body() dto: ReordenarMidiasDto) {
    return { data: await this.galeriaService.reordenar(id, dto.varianteId, dto.midiaIds) };
  }

  @Delete(":id/midias/:midiaId")
  @ApiOperation({
    summary: "Remove a mídia da galeria e exclui o arquivo do storage.",
    description: "`arquivoPendente: true` = a mídia saiu da galeria mas a exclusão do arquivo falhou; repetir o DELETE retoma a exclusão.",
  })
  async remover(@Param("id") id: string, @Param("midiaId") midiaId: string) {
    return { data: await this.galeriaService.remover(id, midiaId) };
  }
}
