/**
 * Fase 8.1 (DT-05) — guarda GLOBAL do MongoDB nos testes. Carregada antes de qualquer arquivo de teste pelo
 * `bunfig.toml` (`[test] preload`) — vale para `bun test` local e no CI, com ou sem o `--preload` do workflow.
 *
 * Por que no driver: todo acesso de rede ao MongoDB — `MongooseModule.forRoot`, `mongoose.createConnection`, um
 * `MongoClient` direto ou a autoconexão de uma operação — passa por `MongoClient.prototype.connect`. Interceptar ali
 * cobre também testes futuros que não usem `mongo-teste.util.ts`. A conferência acontece ANTES de qualquer socket:
 *   - `connect`: o destino que o DRIVER resolveu (hosts, portas, SRV, credenciais, banco) passa pelas mesmas regras
 *     de `destino-mongo-teste.ts`; recusado, a promessa rejeita e nada é aberto;
 *   - `dropDatabase`: além do destino do cliente, o NOME do banco que seria apagado precisa ser permitido — mesmo num
 *     host válido, `client.db("marielaDB").dropDatabase()` é recusado.
 *
 * Dublês que substituem `mongoose.createConnection` (ex.: `env.validation.conexao.spec.ts`) nunca chegam ao driver e
 * não são afetados. Processos filhos (comandos testados como subprocesso) não herdam o preload — esses testes não
 * conectam (validam recusas antes da conexão).
 */
import mongoose from "mongoose";
import {
  avaliarDestinoMongoTeste,
  DestinoMongoTesteRecusadoErro,
  type DestinoMongo,
  type ResultadoDestino,
} from "./destino-mongo-teste.js";

type ClienteMongo = InstanceType<typeof mongoose.mongo.MongoClient>;
type BancoMongo = InstanceType<typeof mongoose.mongo.Db>;

const MARCA = Symbol.for("mariela.guarda-mongo-teste");

/** Destino exatamente como o driver o resolveu a partir da URI e das opções do cliente. */
export function destinoDoCliente(cliente: ClienteMongo, banco?: string): DestinoMongo {
  const opcoes = cliente.options;
  return {
    esquema: opcoes.srvHost ? "mongodb+srv" : "mongodb",
    hosts: opcoes.hosts.map((endereco) => ({ host: String(endereco.host ?? endereco.socketPath ?? "").toLowerCase(), porta: Number(endereco.port) })),
    banco: banco ?? opcoes.dbName ?? null,
    temCredenciais: opcoes.credentials !== undefined,
  };
}

export function avaliarCliente(cliente: ClienteMongo, banco?: string): ResultadoDestino {
  return avaliarDestinoMongoTeste(destinoDoCliente(cliente, banco));
}

export function instalarGuardaMongoTeste(): void {
  const prototipoCliente = mongoose.mongo.MongoClient.prototype as ClienteMongo & { [MARCA]?: true };
  if (prototipoCliente[MARCA]) return;

  const conectarOriginal = prototipoCliente.connect;
  prototipoCliente.connect = async function conectarComGuarda(this: ClienteMongo) {
    const resultado = avaliarCliente(this);
    if (!resultado.ok) throw new DestinoMongoTesteRecusadoErro(resultado.motivo);
    return conectarOriginal.call(this);
  } as typeof conectarOriginal;

  const prototipoBanco = mongoose.mongo.Db.prototype as BancoMongo;
  const apagarOriginal = prototipoBanco.dropDatabase;
  prototipoBanco.dropDatabase = async function apagarComGuarda(this: BancoMongo, ...argumentos: Parameters<typeof apagarOriginal>) {
    const resultado = avaliarCliente(this.client, this.databaseName);
    if (!resultado.ok) throw new DestinoMongoTesteRecusadoErro(`dropDatabase: ${resultado.motivo}`);
    return apagarOriginal.apply(this, argumentos);
  } as typeof apagarOriginal;

  prototipoCliente[MARCA] = true;
}

instalarGuardaMongoTeste();
