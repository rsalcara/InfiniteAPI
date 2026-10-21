# Correcoes complementares da PR #52

Esta rodada adiciona a normalizacao de chave REVOKE no limite wire -> chave local, antes do hook de admissao, e reutiliza o mesmo resultado no processamento e replay. A chave original do protocolo e preservada; consumidores JSON recebem `WAMessage.normalizedRevokeTargetKey`. O helper `normalizeRevokeTargetKey(stanzaKey, protocolKey, meId, meLid?)` aceita a perspectiva bruta uma unica vez.

Casos testados: contato revogando mensagem propria em 1:1/grupo, admin sobre mensagem nossa/de terceiro, companion, status e identidades PN/LID. A matriz standard usa o controle de fluxo de `BtS.2.A00` do Messenger, nao o Java incorretamente decompilado. Nao se alega que todo handler nativo invoque diretamente esse helper nem que flags especiais nao mapeadas estejam cobertas.

O journal continua seguindo a ordem plaintext duravel antes do commit das chaves. Foram reproduzidos e corrigidos cinco defeitos da proposta inicial:

1. Timer de remocao de prekey sobrevivia a rollback de journal e apagava a prekey no close. Agendamento passou a ocorrer depois do commit.
2. Falha no commit da sessao era tratada como falha de decrypt e recuperada do journal como sucesso. Plaintext produzido nesta tentativa agora impede esse fallback.
3. Falha de leitura do journal era convertida em CIPHERTEXT/retry Signal. Erros de infraestrutura sao tipados e seguem para NACK.
4. `acked` tambem era verdadeiro para NACK; um stanza com filho malformado podia apagar plaintext de outro filho. Cleanup nao ocorre nesse NACK.
5. Repetir SKDM recuperado podia descartar o estado avancado e reabrir ciphertext antigo. Distribuicoes antigas equivalentes nao regridem a cadeia.

## Evidencia

- Resolver e cadeia de admissao: 12 suites/171 testes passaram na primeira validacao.
- Gate final journal/socket: 50/50 separadamente com node:sqlite e better-sqlite3, sem cache.
- Signal real: pkmsg, sessao msg estabelecida por handshake bidirecional, skmsg, erro de escrita seguido de close/reopen, commit falho, leitura falha e SKDM repetido.
- SQLite real: journal em arquivo e reabertura; nao confundir com teste de crash completo de processo/transport/auth.

## Limites

Recuperacao ainda depende da reentrega do servidor; nao existe drain autonomo de todo stanza no restart. Prazo de 30 dias e decisao do motor. A admissao duravel do consumidor continua sendo necessaria para confirmar entrega com garantia na fronteira posterior ao decrypt. Nenhum valor de AB prop foi inventado.

## Ordem de squash

1. #52 no develop do motor.
2. #87 no main da plataforma, usando o vendor exato revisado desta #52.
3. #88 atualizada sobre o main resultante da #87, conferir diff e checks novamente.

Nenhum squash ou deploy e executado automaticamente. CI verde nao prova aparelho real ou valores de configuracao remota ausentes.
