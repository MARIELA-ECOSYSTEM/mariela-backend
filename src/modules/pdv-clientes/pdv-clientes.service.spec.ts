import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ConfigModule } from "@nestjs/config";
import { JwtModule } from "@nestjs/jwt";
import { getConnectionToken } from "@nestjs/mongoose";
import { Test, type TestingModule } from "@nestjs/testing";
import type { Connection } from "mongoose";
import configuration from "../../config/configuration.js";
import { validateEnv } from "../../config/env.validation.js";
import { mongooseModuloDeTeste } from "../../test-utils/mongo-teste.util.js";
import type { CriarClienteDto } from "../clientes/dto/criar-cliente.dto.js";
import { ClientesService } from "../clientes/clientes.service.js";
import { PdvClientesModule } from "./pdv-clientes.module.js";
import { PdvClientesService } from "./pdv-clientes.service.js";
import type { Sequencia } from "../sequencias/schemas/sequencia.schema.js";

// `ClientesController`/`VendedoresController` (importados transitivamente)
// usam `JwtAuthGuard` do ADMIN via `@UseGuards`, que precisa de um
// `JwtService` GLOBAL para resolver — nada a ver com a autenticação do PDV.
const JWT_ADMIN_MODULO_DE_TESTE = JwtModule.register({
  global: true,
  secret: "segredo-admin-de-teste",
  signOptions: { expiresIn: "15m" },
});

let contador = 0;
function sufixo(): string {
  contador += 1;
  return String(contador);
}

function telefoneUnico(): string {
  const s = sufixo();
  return `1191${s.padStart(6, "0")}`;
}

describe("PdvClientesService (integração — MongoDB real)", () => {
  let moduleRef: TestingModule;
  let service: PdvClientesService;
  let clientesService: ClientesService;
  let connection: Connection;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      imports: [
        mongooseModuloDeTeste(),
        ConfigModule.forRoot({ isGlobal: true, load: [configuration], validate: validateEnv }),
        JWT_ADMIN_MODULO_DE_TESTE,
        PdvClientesModule,
      ],
    }).compile();
    service = moduleRef.get(PdvClientesService);
    clientesService = moduleRef.get(ClientesService);
    connection = moduleRef.get(getConnectionToken());
  });

  afterAll(async () => {
    await connection.collection("clientes").deleteMany({});
    await connection.collection<Sequencia>("sequencias").deleteMany({ _id: { $in: ["cliente"] } });
    await moduleRef.close();
  });

  async function criarCliente(extra: Partial<CriarClienteDto> = {}) {
    const s = sufixo();
    const dto: CriarClienteDto = {
      nome: `Cliente PDV ${s}`,
      telefone: telefoneUnico(),
      ...extra,
    };
    return clientesService.criar(dto);
  }

  describe("listar", () => {
    it("cliente excluído não aparece na busca", async () => {
      const cliente = await criarCliente();
      await clientesService.excluir(cliente.id);

      const resultado = await service.listar({ busca: cliente.nome, page: 1, limit: 20 });
      expect(resultado.data.some((item) => item.id === cliente.id)).toBe(false);
    });

    it("busca por nome é case-insensitive e server-side", async () => {
      const cliente = await criarCliente({ nome: `Vitória Catálogo ${sufixo()}` });
      const resultado = await service.listar({ busca: cliente.nome.toUpperCase(), page: 1, limit: 20 });
      expect(resultado.data.some((item) => item.id === cliente.id)).toBe(true);
    });

    it("busca por telefone encontra o cliente", async () => {
      const cliente = await criarCliente();
      const resultado = await service.listar({ busca: cliente.telefone, page: 1, limit: 20 });
      expect(resultado.data.some((item) => item.id === cliente.id)).toBe(true);
    });

    it("paginação é real (server-side): meta reflete total/página/limite pedidos", async () => {
      const nomeBase = `Paginacao PDV Clientes ${sufixo()}`;
      await criarCliente({ nome: `${nomeBase} A` });
      await criarCliente({ nome: `${nomeBase} B` });
      await criarCliente({ nome: `${nomeBase} C` });

      const pagina1 = await service.listar({ busca: nomeBase, page: 1, limit: 2 });
      expect(pagina1.data).toHaveLength(2);
      expect(pagina1.meta).toEqual({ total: 3, page: 1, limit: 2, totalPages: 2 });

      const pagina2 = await service.listar({ busca: nomeBase, page: 2, limit: 2 });
      expect(pagina2.data).toHaveLength(1);
    });

    it("ordenação é sempre por nome/asc (contrato do PDV não expõe ordenação)", async () => {
      const nomeBase = `Ordenacao PDV Clientes ${sufixo()}`;
      await criarCliente({ nome: `${nomeBase} Zebra` });
      await criarCliente({ nome: `${nomeBase} Alfa` });

      const resultado = await service.listar({ busca: nomeBase, page: 1, limit: 20 });
      expect(resultado.data[0]!.nome.endsWith("Alfa")).toBe(true);
    });

    it("busca sem resultados retorna lista vazia paginada (nunca 404)", async () => {
      const resultado = await service.listar({ busca: `Inexistente ${sufixo()}`, page: 1, limit: 20 });
      expect(resultado.data).toHaveLength(0);
      expect(resultado.meta.total).toBe(0);
    });

    it("nunca expõe campos administrativos (compras, totalComprado, ultimaCompra, dataNascimento, observacao, telefoneNormalizado)", async () => {
      const cliente = await criarCliente({ observacao: "Prefere tons pastel", dataNascimento: "1990-05-10" });

      const resultado = await service.listar({ busca: cliente.nome, page: 1, limit: 20 });
      const item = resultado.data.find((p) => p.id === cliente.id)!;
      const bruto = JSON.stringify(item);
      expect(bruto).not.toContain("compras");
      expect(bruto).not.toContain("totalComprado");
      expect(bruto).not.toContain("ultimaCompra");
      expect(bruto).not.toContain("dataNascimento");
      expect(bruto).not.toContain("observacao");
      expect(bruto).not.toContain("telefoneNormalizado");
    });
  });

  describe("criar (Item 3 — cadastro pelo PDV)", () => {
    it("cria pelo ClientesService: código sequencial, persistência completa e resposta na projeção do PDV", async () => {
      const telefone = `(11) 9${telefoneUnico().slice(2, 6)}-${sufixo().padStart(4, "0")}`;
      const criado = await service.criar({
        nome: "  Cliente Cadastro PDV  ",
        telefone,
        dataNascimento: "1991-03-15",
        observacao: "  Prefere tons claros  ",
      });

      expect(Object.keys(criado).sort()).toEqual(["codigo", "foto", "id", "nome", "telefone"]);
      expect(criado.codigo).toMatch(/^CLI-\d+$/);
      expect(criado.nome).toBe("Cliente Cadastro PDV");
      expect(criado.telefone).toBe(telefone);
      expect(criado.foto).toBeNull();

      // Persistido como qualquer cadastro do Backoffice (mesmo documento, mesmos agregados zerados).
      const gravado = await clientesService.obterPorId(criado.id);
      expect(gravado.telefoneNormalizado).toBe(telefone.replace(/\D/g, ""));
      expect(gravado.observacao).toBe("Prefere tons claros");
      expect(gravado.dataNascimento?.toISOString().slice(0, 10)).toBe("1991-03-15");
      expect(gravado.endereco).toBeNull();
      expect(gravado.compras).toBe(0);
      expect(gravado.excluidoEm).toBeNull();
    });

    it("só nome e telefone: opcionais ficam vazios", async () => {
      const criado = await service.criar({ nome: `Mínimo PDV ${sufixo()}`, telefone: telefoneUnico() });
      const gravado = await clientesService.obterPorId(criado.id);
      expect(gravado.dataNascimento).toBeNull();
      expect(gravado.observacao).toBe("");
    });

    it("cliente criado aparece na busca do PDV (por nome e por telefone)", async () => {
      const criado = await service.criar({ nome: `Busca Pós Cadastro ${sufixo()}`, telefone: telefoneUnico() });
      const porNome = await service.listar({ busca: criado.nome, page: 1, limit: 20 });
      const porTelefone = await service.listar({ busca: criado.telefone, page: 1, limit: 20 });
      expect(porNome.data).toEqual([criado]);
      expect(porTelefone.data.some((c) => c.id === criado.id)).toBe(true);
    });

    it("telefone já cadastrado (mesmo com outra máscara) → 409 CONFLICT; nenhum cliente duplicado", async () => {
      const digitos = telefoneUnico();
      const original = await service.criar({ nome: `Original ${sufixo()}`, telefone: digitos });
      const mascarado = `(${digitos.slice(0, 2)}) ${digitos.slice(2, 6)}-${digitos.slice(6)}`;

      const erro = await service.criar({ nome: "Duplicada", telefone: mascarado }).then(
        () => null,
        (e: unknown) => e as { getStatus(): number; getResponse(): { code: string; message: string } },
      );
      expect(erro?.getStatus()).toBe(409);
      expect(erro?.getResponse()).toMatchObject({ code: "CONFLICT", message: "Já existe um cliente cadastrado com este telefone." });
      expect(await connection.collection("clientes").countDocuments({ telefoneNormalizado: digitos })).toBe(1);
      expect((await clientesService.obterPorId(original.id)).nome).toBe(original.nome);
    });

    it("duas criações simultâneas com o mesmo telefone: uma vence, a outra recebe 409", async () => {
      const telefone = telefoneUnico();
      const resultados = await Promise.allSettled([
        service.criar({ nome: "Concorrente A", telefone }),
        service.criar({ nome: "Concorrente B", telefone }),
      ]);
      expect(resultados.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const recusa = resultados.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect((recusa.reason as { getStatus(): number }).getStatus()).toBe(409);
      expect(await connection.collection("clientes").countDocuments({ telefoneNormalizado: telefone })).toBe(1);
    });

    it("telefone com dígitos insuficientes → 400 no campo telefone, nada gravado", async () => {
      const nome = `Telefone Curto ${sufixo()}`;
      const erro = await service.criar({ nome, telefone: "1234" }).then(
        () => null,
        (e: unknown) => e as { getStatus(): number; getResponse(): { errors: { field: string }[] } },
      );
      expect(erro?.getStatus()).toBe(400);
      expect(erro?.getResponse().errors.map((e) => e.field)).toEqual(["telefone"]);
      expect(await connection.collection("clientes").countDocuments({ nome })).toBe(0);
    });
  });
});
