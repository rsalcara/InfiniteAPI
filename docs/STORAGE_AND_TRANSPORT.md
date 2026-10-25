# Armazenamento e Formas de Conexão

O InfiniteAPI separa dois conceitos:

1. **armazenamento de autenticação** — onde credenciais, chaves e estados são
   persistidos;
2. **transporte** — como a sessão se apresenta e negocia a conexão.

Escolher Native Android não cria um quarto banco. Escolher multi-banco não
obriga usar Native Android.

---

## Padrão atual

Sem variáveis de ambiente, o resolvedor da biblioteca usa:

```env
INFINITEAPI_CONNECTION_PRESET=web_windows_hybrid
INFINITEAPI_AUTH_STORAGE=multi_db_sqlite
```

Ou seja: **Web Windows híbrido + SQLite multi-banco**. A identidade observada
no cliente oficial é `WEB / WIN_HYBRID / UWP`, com QR usando UWP `8` e Pair
Code usando EDGE `2`.

Esse padrão preserva compatibilidade. Native Android só é ativado
explicitamente e nunca converte uma sessão Web já registrada.

---

## 1. Backends de armazenamento

### JSON — legado multi-arquivo

```ts
const { state, saveCreds } = await useMultiFileAuthState('./sessions/main')
```

Características:

- um conjunto de arquivos JSON por sessão;
- formato histórico e fácil de inspecionar;
- adequado para compatibilidade e ambientes pequenos;
- não possui espelhos relacionais por domínio;
- exige cuidado com grande quantidade de arquivos e atomicidade do filesystem.

Configuração:

```env
INFINITEAPI_AUTH_STORAGE=multifile
```

O alias histórico `json` continua aceito.

### SQLite único — mono-banco

```ts
const { state, saveCreds, close } = await useSqliteAuthState({
	dbPath: './sessions/main/auth.db'
})
```

Características:

- credenciais e chaves em um único arquivo SQLite;
- menos arquivos e transações locais;
- mantém o mesmo contrato público de auth state;
- não cria os bancos relacionais de domínio do multi-banco.

Configuração:

```env
INFINITEAPI_AUTH_STORAGE=sqlite
```

### SQLite multi-banco

```ts
const { state, saveCreds, close, store } = await useMultiDbSqliteAuthState({
	sessionDir: './sessions/main'
})
```

Características:

- separa credenciais, Signal, mensagens e domínios;
- permite transações e consultas específicas;
- mantém `signal_kv` como fallback de compatibilidade quando aplicável;
- inclui bancos como `creds.db`, `axolotl.db`, `msgstore.db`,
  `location.db`, `stickers.db` e outros;
- é o backend padrão do resolvedor atual.

Configuração:

```env
INFINITEAPI_AUTH_STORAGE=multidb-sqlite
```

Os aliases históricos `multi_db_sqlite` e `multidb` continuam aceitos.

### Driver SQLite: `better-sqlite3` e fallback `node:sqlite`

Os dois backends SQLite escolhem o driver na abertura, nesta ordem:

```text
better-sqlite3 (preferido) -> node:sqlite (fallback) -> erro com as duas causas
```

- `better-sqlite3` só é escolhido se o addon nativo realmente abrir um banco
  (`:memory:`). Um pacote instalado com binário incompatível (troca de versão
  do Node) cai no fallback em vez de falhar na primeira escrita.
- Ao cair no fallback, o motor registra um `warn` com o motivo da falha do
  `better-sqlite3` (`betterSqlite3Error`). Esse log indica um deploy com o
  addon nativo quebrado.
- `node:sqlite` exige **Node ≥ 22.16** (sem flag e com
  `DatabaseSync.isTransaction`). No Node 22 o módulo emite um
  `ExperimentalWarning`; no Node 24 é estável.
- O fallback reproduz o contrato do `better-sqlite3` usado pelo motor e pelos
  handles públicos (`store.handle()`): modos de transação, savepoints,
  `inTransaction`, `pragma()` (incluindo `{ simple: true }`), validação e tipos
  de parâmetros, INT64 lido como `number`, BLOB como `Buffer`, códigos de erro
  `SQLITE_*` estendidos e os mesmos `TypeError`/`RangeError`.

Fixar o driver (testes e diagnóstico de incidente):

```env
INFINITEAPI_SQLITE_DRIVER=better-sqlite3   # sem fallback
INFINITEAPI_SQLITE_DRIVER=node             # usa node:sqlite direto
```

Valor inválido gera `TypeError`, nunca um fallback silencioso.

Os dois backends aplicam `journal_size_limit = 67108864` (64 MiB), com
qualquer um dos drivers. A conexão de auth (`axolotl.db` no multi-db, o
arquivo único no single-db) abre em `synchronous = NORMAL`. Todo commit
atômico do journal de entrada roda em `synchronous = FULL`: o adapter eleva a
conexão antes do `BEGIN IMMEDIATE` de cada tentativa, e ela fica em FULL até
fechar. Na mesma checagem, antes de elevar o nível, ele lê o `journal_mode` e
recusa o commit sem gravar se o modo não tiver recuperação de crash: só WAL,
DELETE, TRUNCATE ou PERSIST valem num banco em arquivo; MEMORY vale só num banco
sem arquivo (em memória ou temporário), que não sobrevive ao processo; OFF nunca.
O adapter não muda o modo: um `extraPragmas` que ponha o arquivo em MEMORY faz
todo commit atômico falhar, e os dois adapters registram um `warn` ao abrir
nesse caso. Enquanto nenhum commit atômico roda nela (modos
`ordered` e `false` do journal), ela fica no nível de abertura: NORMAL, ou o de `extraPragmas`. Num handle aberto pelo próprio backend, as
estatísticas do planner (`sqlite_stat1`) são mantidas por
`multi-db-sqlite/planner-statistics.ts`:

- **Ao abrir:** as estatísticas gravadas (por um fechamento anterior ou por
  outro build) são limitadas. A média de linhas por prefixo de índice é
  mantida. Uma contagem abaixo da estimativa do SQLite sem estatística sobe
  para essa estimativa: 1.048.576 linhas para tabela e índice não parcial,
  524.288 para índice parcial (metade da tabela, o que o próprio SQLite
  assume para índice parcial sem estatística). A contagem medida fica na
  entrada como argumento final
  `measured=N`, que o planner ignora. As amostras `sqlite_stat4` são apagadas.
  Se algo mudou, a própria conexão já planeja com o valor novo: ela relê o
  schema e as estatísticas (`PRAGMA writable_schema = RESET`).
- **Ao fechar:** numa única transação, as contagens medidas voltam para o
  início da entrada. Em seguida roda `PRAGMA optimize`, como num build que não
  limita nada: ele analisa uma tabela que tem índice sem estatística e, entre
  as tabelas que as consultas da sessão planejaram com estatística, só aquelas
  cujo tamanho mudou dez vezes desde a medição. Por fim, as contagens são
  limitadas de novo. Essa manutenção nunca espera outra conexão: o
  `busy_timeout` fica em 0 desde antes do `BEGIN IMMEDIATE` até o fim da
  transação (COMMIT ou ROLLBACK) e só então é restaurado. Qualquer
  SQLITE_BUSY nesse intervalo pula a manutenção na hora: o `BEGIN IMMEDIATE`
  falha enquanto outra conexão tem o lock de escrita, e, nos modos de rollback
  journal (DELETE, TRUNCATE, PERSIST), o COMMIT também falha enquanto outra
  conexão tem uma transação de leitura aberta no arquivo. A transação é
  desfeita (nada é gravado) e o `close()` síncrono segue, em vez de travar por
  até 5 s por arquivo. As estatísticas ficam como a última manutenção deixou e
  o próximo fechamento tenta de novo.

Assim, uma tabela pequena no fechamento não é planejada como pequena na
sessão seguinte, quando já cresceu, e o fechamento não reanalisa a cada vez
uma tabela de tamanho estável. Com um handle injetado (`database:` do
`useSqliteAuthState`), as estatísticas são do chamador: o backend não as
reescreve ao abrir e não roda `PRAGMA optimize` ao fechar.

---

## 2. Perfis de conexão

O perfil define a identidade apresentada ao WhatsApp. O backend define somente
onde credenciais e estado são persistidos. São seletores independentes:

| Preset | Transporte | Identidade |
|---|---|---|
| `web_legacy` | Web | navegador Web genérico; novas seleções usam histórico reduzido |
| `web_windows_hybrid` | Web | Windows Desktop, WIN_HYBRID e histórico completo |
| `native_android_consumer` | Android nativo | WhatsApp Messenger / ANDROID |
| `native_android_business` | Android nativo | WhatsApp Business / SMB_ANDROID |

Configuração preferencial:

```env
INFINITEAPI_CONNECTION_PRESET=web_windows_hybrid
```

`INFINITEAPI_TRANSPORT` e `NATIVE_ANDROID_APP_VARIANT` continuam aceitos para
compatibilidade. Se forem usados junto com um preset contraditório, a aplicação
falha com erro explícito em vez de escolher uma identidade silenciosamente.

### Web legado

```env
INFINITEAPI_CONNECTION_PRESET=web_legacy
```

Mantém o formato Web genérico e não anuncia os recursos exclusivos do Windows
híbrido. Pode usar qualquer um dos três backends.

Quando `web_legacy` é escolhido explicitamente para uma sessão nova,
`syncFullHistory` é `false`. A migração automática de uma sessão Web antiga e
já registrada preserva tanto o tuple de browser quanto o valor histórico de
`syncFullHistory` (inclusive `true`) para não mudar a identidade ou o volume de
sincronização de uma sessão em produção. Essa exceção de compatibilidade fica
persistida na própria sessão; ela não altera o padrão das novas sessões.

### Web Windows híbrido — padrão

```env
INFINITEAPI_CONNECTION_PRESET=web_windows_hybrid
```

Ou diretamente:

```ts
makeWASocket({
	transportProfile: 'web',
	browser: ['Windows', 'Desktop', '10'],
	syncFullHistory: true,
	auth: state
})
```

Novas sessões usam a identidade capturada do WhatsApp Desktop. Sessões Web
existentes não são convertidas: o browser, o modo de sync e o preset escolhidos
são persistidos nas credenciais e reutilizados em cada reconexão.

No QR, o quinto campo anuncia UWP `8`. No Pair Code, a mesma sessão usa EDGE
`2` em `companion_hello`, pois o servidor rejeita UWP nesse call site. Essa
diferença é intencional e não altera o backend.

### Native Android — suportado e opt-in

```env
INFINITEAPI_CONNECTION_PRESET=native_android_business
```

O provider Node interno é carregado automaticamente. Opcionalmente, o diretório
da cadeia persistente pode ser definido:

```env
INFINITEAPI_NATIVE_ANDROID_STATE_DIR=./sessions/native-android-attestation
```

O consumidor/orquestrador deve escolher a variante antes de criar uma sessão:

```env
INFINITEAPI_CONNECTION_PRESET=native_android_business
```

ou:

```env
INFINITEAPI_CONNECTION_PRESET=native_android_consumer
```

| Variante | Aplicativo primário | Package | Client app ID |
|---|---|---|---|
| `business` | WhatsApp Business | `com.whatsapp.w4b` | `473039703209605` |
| `consumer` | WhatsApp Messenger | `com.whatsapp` | `994766073959253` |

O QR é vinculado à identidade escolhida. Um QR Business não pode ser lido pelo
Consumer e vice-versa. A API não recebe um evento confiável dizendo que o
aplicativo errado tentou ler; para trocar a variante é preciso encerrar a
tentativa não registrada e emitir um novo QR.

Native Android funciona com os três backends. O ciclo validado inclui QR,
reinício `515`, reconexão, mensagens, histórico, persistência e restart.

---

## 3. Matriz de combinações

| Perfil | Multifile | SQLite único | Multi-DB SQLite |
|---|---:|---:|---:|
| `web_legacy` | Sim | Sim | Sim |
| `web_windows_hybrid` | Sim | Sim | Sim |
| `native_android_business` | Sim | Sim | Sim |
| `native_android_consumer` | Sim | Sim | Sim |

As rotas públicas de envio e os eventos não mudam por causa dessa combinação.
Uma aplicação chama `sendMessage`, `messages.upsert`, recibos e demais APIs da
mesma forma.

O que muda:

- local e formato da persistência;
- identidade/negociação do transporte;
- recursos que o servidor permite a cada papel de dispositivo.

---

## 4. Resolver por ambiente

```ts
import { resolveInfiniteApiRuntimeProfile } from 'baileys'

const profile = resolveInfiniteApiRuntimeProfile(process.env)

console.log({
	preset: profile.connectionPreset,
	transport: profile.transportProfile,
	storage: profile.authStorage,
	browser: profile.browser,
	syncFullHistory: profile.syncFullHistory,
	appVariant: profile.nativeAndroidAppVariant
})
```

Exemplos completos:

### Compatibilidade máxima — Web + JSON

```env
INFINITEAPI_CONNECTION_PRESET=web_legacy
INFINITEAPI_AUTH_STORAGE=multifile
```

### Web + mono-banco

```env
INFINITEAPI_CONNECTION_PRESET=web_windows_hybrid
INFINITEAPI_AUTH_STORAGE=sqlite
```

### Padrão — Web + multi-banco

```env
INFINITEAPI_CONNECTION_PRESET=web_windows_hybrid
INFINITEAPI_AUTH_STORAGE=multidb-sqlite
```

### Native Android Business + multi-banco

```env
INFINITEAPI_CONNECTION_PRESET=native_android_business
INFINITEAPI_AUTH_STORAGE=multidb-sqlite
```

### Native Android Consumer + multi-banco

```env
INFINITEAPI_CONNECTION_PRESET=native_android_consumer
INFINITEAPI_AUTH_STORAGE=multidb-sqlite
```

Variáveis inválidas falham com erro de configuração acionável; não há fallback
silencioso de Native Android para Web.

---

## 5. Regras de sessão

1. Uma nova sessão escolhe preset e backend antes do QR.
2. A identidade completa é persistida.
3. Reinício ou reconexão reutiliza exatamente a identidade persistida.
4. Uma sessão Web nunca é convertida automaticamente para outro preset ou Native Android.
5. Business nunca muda silenciosamente para Consumer, nem o contrário.
6. O perfil de aparelho não é sorteado novamente enquanto a sessão existir.
7. Para mudar transporte ou variante, crie uma sessão nova.
8. Não abra o mesmo diretório de sessão em dois processos.

---

## 6. Migração e fallback

O utilitário de migração permite copiar o estado entre backends suportados, mas
a migração deve ocorrer com a sessão parada e ser validada antes de remover a
origem.

Quando a origem possui history sync durável, a migração também transfere a
fila pendente, checkpoints, marcadores pós-commit e o marcador de compatibilidade.
Se o destino não implementar essa capacidade e houver estado durável na origem,
a migração falha explicitamente em vez de descartar chunks silenciosamente.

No multi-banco:

- tabelas tipadas são usadas quando a operação possui mapeamento seguro;
- `signal_kv` preserva compatibilidade, migração e fallback;
- um fallback registra o motivo específico, em vez de apenas “erro genérico”;
- falha no espelho opcional não deve bloquear o caminho crítico.

Fallback de armazenamento não significa fallback de transporte. Se o provider
Native Android estiver ausente ou inválido, a configuração falha; ela não cria
uma sessão Web com identidade diferente.

---

## 7. Como escolher

| Necessidade | Recomendação |
|---|---|
| produção conservadora | `web_windows_hybrid` + multi-DB SQLite |
| compatibilidade com instalação antiga | `web_legacy` + multifile |
| um único arquivo local | `web_windows_hybrid` + SQLite único |
| usar identidade Business nativa | Native Android Business + multi-DB |
| usar identidade Consumer nativa | Native Android Consumer + multi-DB |
| consultas relacionais de mensagens/localização | multi-DB SQLite |

Veja também:

- [NATIVE_ANDROID_TRANSPORT.md](./NATIVE_ANDROID_TRANSPORT.md)
- [NATIVE_ANDROID_NODE_ATTESTATION.md](./NATIVE_ANDROID_NODE_ATTESTATION.md)
- [LOCATION_MESSAGES.md](./LOCATION_MESSAGES.md)
- [STICKER_PACKS.md](./STICKER_PACKS.md)
- [INTERACTIVE_MESSAGES.md](./INTERACTIVE_MESSAGES.md)
- [VIEW_ONCE_MESSAGES.md](./VIEW_ONCE_MESSAGES.md)
