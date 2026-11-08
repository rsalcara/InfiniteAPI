# Chamadas de voz e vídeo — SDK do motor

## Arquitetura e limites

O `VoipClient` reutiliza a sessão WhatsApp e o engine de mídia Web/WASM embarcado.
Os datagramas do engine (STUN, DTLS/SRTP, RTP/RTCP) vão direto ao relay por UDP,
como no cliente nativo; não há túnel WebRTC no caminho padrão. O adaptador WebRTC
(`@roamhq/wrtc`) serve apenas para a ponte navegador↔servidor e pode ser ativado
como transporte alternativo com `CALL_RELAY_TRANSPORT=webrtc`.

```text
Aplicação → VoipClient → WASM
                  ↕ SignalingBridge → socket WhatsApp / sessões Signal
                  ↕ RelayRtcTransport → relays WhatsApp
```

O transporte WhatsApp usa `@roamhq/wrtc`, inclusive para chamadas cuja fonte é um
arquivo. Uma ponte WebRTC entre navegador e servidor é outra conexão: ela leva o
microfone/câmera até `pushAudio`/`pushVideo` e leva a mídia remota ao navegador.
Um SDP do navegador não deve ser enviado diretamente como uma oferta WhatsApp.

ACK, toque, atendimento e mídia reproduzida são marcos distintos. O evento
`connected` indica o estado ativo do engine; não comprova, sozinho, áudio ou vídeo
percebidos pelo destinatário. A aceitação de produção exige teste com dois lados.

## Dependências

- Node compatível com o pacote e assets WASM incluídos na distribuição.
- `@roamhq/wrtc` compatível com a plataforma/ABI do Node para o transporte de relay.
- `ffmpeg` no PATH para arquivos e reprodução audiovisual. Fontes live PCM não
  precisam passar pelo FFmpeg. Verificar dependências antes de discar.
- Câmera/microfone de navegador precisam de permissão e contexto seguro
  (`localhost` é permitido). A aplicação consumidora precisa de gateway próprio.
- Uso fora da rede local pode exigir ICE/TURN configurado no gateway navegador;
  isso não substitui as credenciais de relay do lado WhatsApp.

## Reutilizar a sessão existente

```ts
import { VoipClient } from 'baileys'

const voip = new VoipClient({ socket })
voip.on('incoming', incoming => {
  // Mostrar a oferta ao usuário; não atender automaticamente sem autorização.
})
await voip.connect()
const capabilities = voip.getCapabilities()
```

Use `{ socket }` quando a aplicação já mantém a conexão. `{ authDir }` é o modo
standalone, com autenticação própria; não criar uma sessão duplicada para ligar
pela mesma instância. Não usar `socket.offerCall()` isoladamente como substituto
da geração de chaves, sinalização e transporte de mídia do engine.

As capacidades são obtidas dos bindings disponíveis após inicialização. A
presença de uma string no arquivo WASM não é prova de binding operacional.
`videoInput`, `videoOutputFormats` e `acceptCall` descrevem a interface detectada;
`playback` indica suporte do SDK à reprodução, não a disponibilidade de FFmpeg.
Formato não suportado deve produzir falha explícita antes da discagem.

## Áudio e vídeo ao vivo

```ts
const call = await voip.call('5511999999999', {
  audioSource: { kind: 'live', maxBufferedMs: 400 },
  videoSource: { kind: 'live', format: 'i420', maxFps: 15 },
  video: { output: 'yuv420', maxFps: 15 },
  durationMs: 0
})

call.on('audio-config', config => configureRemotePlayback(config))
call.on('audio', pcm => consumeRemoteAudio(pcm))
call.on('video-frame', frame => consumeRemoteVideo(frame))
call.on('error', error => reportCallError(error))
call.on('ended', reason => releaseBrowserMedia(reason))
```

Omitir `video` e `videoSource` para voz. A escolha do formato de saída deve ser
compatível com `videoOutputFormats`; não há promessa de decoders opcionais
instalados automaticamente.

### Envio de frames

```ts
call.pushAudio({
  data: pcmFloat32,
  sampleRate: 48000,
  channels: 1
})

call.pushVideo({
  data: i420Bytes,
  format: 'i420',
  width: 640,
  height: 480,
  orientation: 0,
  timestamp: captureTimestampMicroseconds
})
```

- Áudio: PCM intercalado em `Float32Array`, taxa e canais explícitos. O buffer
  converte canais/taxa para a captura negociada e limita a latência em memória.
- Vídeo: I420 ou RGBA, buffer compatível com as dimensões e timestamp válido.
  Orientação pública é em graus; o adaptador traduz ao enum do binding.
- `false` significa frame não aceito, formato/capacidade indisponível ou descarte;
  não repetir indefinidamente um frame atrasado nem acumular filas ilimitadas.
- Captura e reprodução podem ter configurações diferentes. Usar a configuração
  de reprodução para o áudio remoto e não presumir 16 kHz mono em todo caminho.
- Nunca persistir PCM, frames, call keys ou tokens em logs para diagnosticar uma
  chamada. Métricas de quantidade/cadência são preferíveis.

## Reprodução automática após atendimento

```ts
const call = await voip.call('5511999999999', {
  durationMs: 0,
  playback: {
    source: '/diretorio-controlado/aviso.wav',
    endCallOnFinish: true
  }
})
call.on('media-ended', () => recordPlaybackCompletion(call.callId))
call.on('error', error => reportCallError(error))
await call.waitForEnd()
```

Para vídeo com áudio (basta o caminho — a geometria é derivada):

```ts
const call = await voip.call('5511999999999', {
  durationMs: 0,
  playback: {
    source: '/diretorio-controlado/apresentacao.mp4',
    endCallOnFinish: true
  }
})
call.on('error', error => reportCallError(error))
```

O SDK sonda o arquivo antes de discar: vídeo sem áudio falha com
`playback_video_requires_audio`, fonte sem áudio falha com
`playback_missing_audio`, e arquivos com vídeo recebem sozinhos a geometria
retrato (480×272, Rotate90) ou paisagem e `call.playbackDuration`. O campo
`playback.video` continua aceito como override explícito, mas o consumidor não
precisa conhecer dimensões, fps nem orientação. A normalização canônica do
arquivo (H.264/YUV420P + AAC, dims pares, 30 fps) é exportada como
`normalizePlaybackVideo` e deve rodar no upload, nunca a cada chamada.

A aplicação servidora deve resolver uma mídia autorizada para um arquivo local
controlado. Não expor `source`, filtros FFmpeg, protocolos ou caminhos arbitrários
como campos de uma API pública.

A reprodução aguarda atendimento e prontidão da captura. O tempo de toque não
consome a gravação. A conclusão corresponde a EOF **e drenagem** dos frames,
incluindo o último bloco parcial; a saída do processo de decodificação não é, por
si, reprodução concluída. Áudio e vídeo precisam de um relógio comum.

`endCallOnFinish` encerra ao final. Rejeição, ausência de resposta, erro de mídia e
encerramento remoto não devem iniciar repetição nem rediscagem automática. O
consumidor deve manter um timeout de toque separado do limite após atendimento.
O evento de conclusão local significa mídia enviada/drenada; confirmação de
reprodução no aparelho remoto depende de validação ponta a ponta.

## Vídeo: caminho codificado e orientação

O cliente oficial não envia I420 cru pela ponte: ele codifica H.264 no worker
(WebCodecs) e entrega o quadro pronto ao WASM por
`onEncodedVideoDataFromJsForStream(streamId, ptr, tamanho, largura, altura,
timestampMs, keyframe, rotação, orientação)`. A orientação usa o enum do app
(`Normal=1`, `Rotate90=2`, `Rotate180=3`, `Rotate270=4`), derivado de
`detectSensorOffset`/`computeVideoOrientation`.

O caminho padrão de produção é I420 quando o build não expõe o binding codificado; o binding H.264 fica disponível por capability/flag e ainda exige validação ponta a ponta. O arquivo é normalizado no upload do consumidor para H.264/YUV420/AAC antes de chegar ao worker. A reprodução usa a geometria normalizada e não aplica um giro adicional sobre uma matriz já aplicada. Nos dois caminhos, a reprodução de arquivo:

1. aplica a matriz de rotação nos pixels durante a normalização;
2. preserva a orientação retrato quando a fonte é retrato e usa dimensões pares;
3. usa 15 fps, keyframes e filas limitadas;
4. envia `timestamp` em milissegundos;
5. anuncia `<video state="1">` e só começa a enviar depois de o peer pedir o
   stream/keyframe (evento 163/164), com espera máxima de 3 s.

A orientação é representada uma única vez: nos pixels normalizados ou no enum do frame, nunca por dois giros acumulados.

### Orientação automática nos dois sentidos

- **Uplink live**: `videoSource: { portrait: true }` faz o SDK aplicar o
  pipeline oficial (crop central 9:16 + giro 90° CCW + Rotate90 anunciado). O
  consumidor empurra o quadro cru da câmera e não calcula geometria.
- **Downlink remoto**: frames do telefone chegam sem metadados de rotação; o
  SDK os gira em sentido anti-horário antes de emitir `video-frame`
  (`video.remoteOrientation`, padrão `'ccw'`, ambientável por
  `CALL_REMOTE_ROTATE`). O consumidor recebe o quadro já em pé.

## Ciclo de vida do engine (ManagedVoipClient)

`ManagedVoipClient` encapsula o `VoipClient` e absorve o comportamento do
engine: chamadas de playback **repetidas no mesmo engine travam o ingest do
encoder WASM**, então ao fim de cada playback o engine é aposentado e um
substituto é pré-aquecido fora do caminho da discagem. O antigo é desligado
após um intervalo de graça (o dreno do encoder precisa ceder antes do
`terminate()`; um terminate com as pthreads girando deixa threads presas).
`ready()` devolve o cliente vivo e `close()` encerra de vez; eventos
`recycled` e `warm-error` expõem o ciclo para log. O consumidor cria o wrapper
uma vez por sessão e disca por ele — nenhum saber de reciclagem fica na
aplicação.

## Receber, controlar e encerrar

```ts
voip.on('incoming', async incoming => {
  // Executar após a ação de atendimento do usuário.
  const call = await incoming.accept({
    audioSource: { kind: 'live' },
    durationMs: 0
  })
  call.on('error', error => reportCallError(error))
})

call.mute(true)
call.setVideoEnabled(false)
call.end()
const reason = await call.waitForEnd()
```

Rejeitar sem atender: `await incoming.reject('declined')`.
Manter no máximo uma chamada ativa por instância. `end()` é síncrono e idempotente;
`waitForEnd()` informa encerramento lógico, não confirmação de entrega remota de
um terminate. A aplicação deve também aguardar sua própria limpeza de peers,
tracks, arquivos temporários e streams.

`durationMs` limita o período após atendimento; `0` desativa esse limite. Não usar
o mesmo timer para toque, reprodução e tempo de conversa.

## Contrato HTTP da aplicação consumidora

Este pacote é um SDK, não um servidor REST. O consumidor `infinite.api.br`
implementa autorização, estados duráveis, upload e gateway do navegador:

- `POST /v1/calls` — `mode: live | playback`, instância e destino individuais;
- `GET /v1/calls/:callId` — consulta até estado terminal;
- `POST /v1/calls/:callId/answer`, `/reject`, `/end`;
- `POST /v1/calls/:callId/signal-token` e WebSocket de sinalização para live;
- upload autorizado + `objectId` para playback, sem navegador como fonte;
- `POST /v1/messages/call` preservado como contrato legado de iniciação.

O identificador REST durável não é o mesmo que o `callId` do engine. Um HTTP 202
significa solicitação admitida, não atendimento. SDP/ICE e controles passam pelo
WebSocket; áudio e vídeo não devem ser serializados em JSON/base64.

A chave de API deve usar Bearer e escopos adequados. Token curto de sinalização é
vinculado à organização, principal, instância, chamada e Origin, sem reutilização.
Não colocar chaves de API em URLs nem expor mídia de outra instância/organização.

## Fora do escopo de validação 1:1

Links e métodos de grupo existentes não são comprovação de mixer multiparte
funcional. Sua presença não deve ser usada para anunciar mídia de grupo testada.
Transferência entre dispositivos e compatibilidade de todos os codecs também
exigem validação própria.

## Verificação antes de declarar funcional

1. Confirmar pacote e assets efetivamente carregados pelo consumidor.
2. Inicializar o engine real e verificar bindings/callbacks e isolamento de sessão.
3. Executar testes determinísticos de PCM, vídeo, estado e conclusão de mídia.
4. Realizar voz bidirecional, vídeo em movimento nos dois lados e playback após
   atendimento com arquivo identificável e confirmação no destino.
5. Testar rejeição, timeout, desligamento local/remoto e continuidade de mensagens.
6. Registrar resultados e bloqueios: uma suíte mockada ou preview local não
   substitui evidência de chamada real.
