# PR53 - retomada da falha de CI e revisao das correcoes

Base obrigatoria: `InfiniteZAP/InfiniteAPI:develop`, `949243d7433bfd17f421511f1c1a34f710fdf881`. Registro da rodada que partiu do HEAD remoto `1562d4d0601452847234799cf8a96380ee8ec44c`: descreve aquele candidato, nao o HEAD atual da PR. Rodadas posteriores mudaram parte dos mecanismos abaixo; o comportamento atual esta em `engine-group-aggregate.md` e `engine-signal-journal-consistency.md`, e as contagens de testes e os SHAs de cada candidato ficam registrados na PR. Nenhum merge, squash ou deploy nesta rodada.

## Causa confirmada da falha do CI

O getter ja continha os dois recibos (delivered/read/played = 2/2/1), mas o teste consultava a ultima notificacao antes de a fila setImmediate publicar esse estado. A notificacao ainda mostrava 1/1/0. Isso nao demonstrava perda do recibo LID.

O teste agora aguarda uma notificacao com o estado esperado e igualdade com o getter. As contagens originais, a ausencia de mapping antes do commit e as assercoes de rollback foram preservadas. Uma reproducao deterministica retarda somente o turno de publicacao e comprova a ordem legado -> nova notificacao. O socket entra na limpeza imediatamente depois de construido, inclusive se o setup falhar. Cinco execucoes independentes passaram no Node20 e cinco no Node24.

## Defeitos adicionais confirmados e corrigidos

- Historico de aliases: preserva o PN anterior ou conflito antes de evictar o mapping ativo. Reaprender o mesmo PN pode recuperar a identidade; PN diferente ou conflito previo permanece conflito. Marcadores antigos sem PN nao recebem prova inventada. Aliases ativos e historico secundario sao limitados a 100000 cada.
- Degradacao global e identidade propria: versao persistida invalida publicacoes de todas as chaves quando necessario. A fila percorre paginas de 64 chaves e publica uma por turno. Registro local de self-LIDs permite invalidacao por um escritor independente sem selfJids configurados.
- Fila sob falha: backoff exponencial nao e reiniciado a cada chave republicada. Cursor confirmado retoma depois da pagina bem-sucedida, sem repetir indefinidamente as primeiras 64 notificacoes. Falhas de leitura retêm o trabalho; erros dos listeners nao repetem efeitos arbitrarios.
- Memoria: eviction de uma chave remove suas referencias reversas. Recibo recusado pelo teto marca a chave incompleta, como no modo duravel.
- SQLite: consultas de aliases evictados sao divididas em 256 parametros. Nesta rodada, affectedKeys usava lotes de 126 LIDs, no maximo 255 bindings por consulta; uma rodada posterior substituiu esse mecanismo (ver `engine-group-aggregate.md`). O COUNT de recibos ocorre apenas na inicializacao de uma chave legado sem touch, nao em todo ingest.
- Operacoes pendentes: removida a exclusao por idade de `engine_pending_range_delete`. Uma operacao ainda nao aplicada nao pode ser apagada por um coletor de evidencias de grupo.
- Helper: builder e calculador passaram a compor corretamente no ramo normal; JIDs malformados e phones apresentados como bots sao rejeitados. A0k ausente no ramo especial raw0 resulta desconhecido, nao falso.
- Journal: recuperacao organiza tarefas por chat antes de admitir novas mensagens. O guard indexado cobre pendencias fora da cota, self-sync e sufixos device/agent. Uma cabeca recuperada que falha impede a sucessora do mesmo chat; chats independentes continuam. Envelopes corrompidos conservam sua identidade persistida quando disponivel.

## Retestes independentes executados

Dois revisores sem alteracao do checkout reexecutaram os defeitos originais, em better-sqlite3 e node:sqlite, com SQLite real em memoria e arquivos temporarios.

1. Ledger/fila: degradacao global notifica chave LID nao relacionada; conflito self-only nao cria falsa conclusao; pagina 2 permanentemente falha preserva 64 publicacoes, respeita backoff e retoma a 65a depois da recuperacao; 20000 chaves em memoria deixam 10000 chaves e 10000 referencias; 128 LIDs percorrem 150 chaves ordenadas com 255 bindings no maximo.
2. Pressao/reabertura: 100000 aliases + 5000 mappings drenam 79 lotes; PN e conflitos sobrevivem a eviction, escritores independentes e reabertura. Operacao de clear com oito dias permanece e pode ser reexecutada apos receber proveniencia.
3. Journal: 12 casos novos independentes passaram. B:old com admissao falhada recebe500; C:new do mesmo chat nao e admitida/confirmada e ambas as linhas permanecem. Z independente progride. Chats fora da cota 256, self-sync, JSON corrompido e normalizacao 456_128:4 -> 456 foram verificados nos dois drivers.

Esses retestes sao limitados aos cenarios descritos; nao certificam ausencia absoluta de defeitos, power-cut fisico ou aparelho real.

## Limites que nao foram eliminados

- Fonte decompilado H: indisponivel nesta rodada. Validacao de tipos e composicao do helper e executavel, mas a polaridade !A0J e as demais afirmacoes nativas preservadas nao foram novamente autenticadas no APK. Ver `pr53nativeproof.md`.
- Denominador autoritativo automatico ainda depende de dados nativos completos que o socket nao produz. O helper nao transforma metadados atuais em prova historica.
- Watermarks de clear sem nativeSortId/completude comprovados continuam pendentes; nao se inventa ordem pela ingestao. Replay e explicito. Nao se declara full native clear entregue.
- Perda antiga e irrecuperavel de historico de identidade, ou overflow do historico secundario, exige estado global LID desconhecido para evitar falsa conclusao. A flag nao e apagada por conveniencia. Ela afeta toda chave que depende de alias LID: as que tem LID e tambem as somente-PN quando o PN proprio nao e conhecido e ha self-LID registrado (a exclusao do proprio usuario passa a depender desse alias). Chaves somente-PN com PN proprio conhecido nao sao afetadas.
- Invalidacoes entre escritores sao observadas no boot ou no proximo turno da fila, nao por servico de notificacao entre processos ociosos.
- Journals externos sem hasPendingForChat conservam fallback documentado e nao recebem a garantia SQLite fora da cota.
- Operacoes de clear pendentes e plaintext do journal nao sao apagados silenciosamente para cumprir limite de disco. Monitoramento e procedimento operacional continuam necessarios.

## Gates finais

Nesta rodada passaram TypeScript e ESLint completos (dois warnings, sem erros), o build pelo script npm e as suites completas em node:sqlite e better-sqlite3, sem falhas e com os mesmos skips e TODOs preexistentes. Os arquivos TypeScript alterados permaneceram iguais aos fingerprints do congelamento durante os retestes e as suites completas. Os retestes independentes de ledger/fila e journal passaram nos cenarios acima; o reteste adicional do journal executou 12 casos novos sem forceExit. As contagens de cada candidato e os checks remotos do commit publicado ficam registrados na PR. Nao reutilizar gates de snapshots anteriores.
