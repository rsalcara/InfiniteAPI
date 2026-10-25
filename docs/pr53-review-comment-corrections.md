# PR53 - correcoes dos comentarios de auditoria

Base: `develop`, origem `949243d7433bfd17f421511f1c1a34f710fdf881`. Escopo desta rodada: comentarios `4343177041` e `4343177049`, sem alterar a formula nativa, o produtor automatico ainda parcial ou os contratos legados. Registro daquela rodada: descreve o candidato de entao; as contagens de testes e os SHAs de cada candidato ficam registrados na PR.

## Mapping PN/LID apos commit

O ledger acompanhava somente `lid-mapping.update`. A ponte normal do motor publica `lid-mapping.committed` depois da persistencia; USync e recebimento de stanza usam esse caminho. Um mapping aprendido depois dos recibos nao era imediatamente refletido no novo agregado.

A correcao reconcilia ambos os eventos pelo mesmo callback, preservando o evento legado e sem converter committed em update (isso reentraria no consumidor legado de persistencia). Tres testes reais de socket passaram no Node20: ponte real de commit atualiza getter/evento sem outro recibo, legado/duplicatas permanecem idempotentes e rollback nao publica mapping.

## Evidencias que sobreviviam ao clear/delete

A exclusao removia satelites por row ID, mas conservava as tabelas por `(chat_jid,from_me,key_id)`: `engine_message_ack_clock`, `engine_group_recipient_evidence` e `engine_group_receipt_state`. O agregado antigo permanecia consultavel depois da exclusao.

A correcao remove as tres evidencias na mesma transacao do conteudo, em lotes de ate 200 IDs de mensagem. Clear parcial remove apenas as chaves realmente selecionadas; somente o ramo full-chat autorizado remove todos os registros do chat, inclusive evidencias sem row de mensagem. Favoritos excluidos da selecao, outras direcoes/chats, aliases globais e orfaos nao selecionados permanecem. A matriz focada passou nos dois drivers suportados, incluindo 205 tuplas atraves da fronteira do lote e falha tardia que reverte conteudo e evidencias juntos.

O mesmo ID normalmente continua identificando a mesma mensagem logica no replay do historico: conservar ACK antigo nao prova por si so corrupcao entre mensagens distintas. A correcao trata consistencia da exclusao e evita herdar evidencia que a propria exclusao descartou; nao cria politica nova de tombstones nem proibe reconstruir evidencias legitimamente depois.

O helper duravel le os dados persistidos a cada consulta. Sua instancia previamente carregada e uma instancia nova devem retornar agregado vazio/desconhecido apos a exclusao confirmada. Modo apenas em memoria e separado, sem novo evento/callback de limpeza nesta rodada.

## Evidencia nativa e limites

As regras nativas continuam baseadas no Business `2.26.40.73` e consumer `2.26.42.2`, com caminhos/linhas/smali documentados em `engine-clear-delete-ranges.md` e `engine-group-aggregate.md`. As tabelas `engine_*` e a ligacao entre eventos sao implementacao propria do motor: nao sao apresentadas como tabelas nativas do aplicativo.

Nenhuma inferencia de nativeSortId/completude/denominador foi adicionada. Permanecem as guardas fail-closed e as limitacoes descritas no relatorio principal.

## Gate de publicacao

O candidato congelado daquela rodada passou nas suites completas com node:sqlite e better-sqlite3, sem falhas, com os mesmos skips e TODOs preexistentes; os casos novos foram acrescentados sem remover expectativas legadas. Lint/TypeScript e build passaram; nenhum arquivo TypeScript mudou durante os gates finais (fingerprints verificados).

Os novos testes comprovam commit real dos aliases, preservacao do legado, limpeza selecionada/full-chat autorizada, rollback atomico, getters duraveis atualizados e nao-heranca do ACK removido. O CI remoto de cada HEAD e gate separado, registrado na PR; resultados de um candidato anterior nao certificam um candidato posterior.

Sem merge, squash, deploy ou revendor da plataforma.
