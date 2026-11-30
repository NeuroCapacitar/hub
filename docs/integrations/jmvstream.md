---
status: canonical
owner: engineering
last_verified_commit: 4b3c9b8a80b3bf3628b53c983dfd56d7ebec5b8d
---

# JMVStream

## Responsabilidade

Hospedar vídeo, organizar galerias por Curso e fornecer player/thumbnail. O Hub persiste a sessão operacional e relaciona `video_hash` à Aula.

Contrato oficial consultado: [Public API JMVStream](https://jmvstream.com/en/developer), que documenta upload multipart direto e `gallery` opcional no complete. Em 2026-07-27, o recurso configurado autenticou e a consulta somente leitura retornou as três pastas reais. Em 2026-11-27, um envio controlado pelo servidor, com vídeo descartável, validou autenticação, criação de pasta, multipart de duas partes, complete com `gallery`, processamento e exclusão. O teste também comprovou os requisitos de navegador descritos em [Upload pelo navegador](#upload-pelo-navegador).

## Configuração correta

- `JMVSTREAM_API_BASE_URL`: default `https://api.jmvstream.com`.
- `JMVSTREAM_AUTH_RESOURCE`: UUID do recurso/aplicação enviado a `/v2/authenticate`; não é e-mail, senha nem JWT.
- `JMVSTREAM_API_TOKEN`: JWT opcional de fallback.
- `JMVSTREAM_PLAN_ID`: identificador usado em operações que exigem plano.
- `DEVELOPMENT_JMVSTREAM_USES_PRODUCTION`: confirmação explícita exigida quando
  o desenvolvimento local reutiliza o plano Production.

Preferir `JMVSTREAM_AUTH_RESOURCE`; `authenticateJmvstreamApi` renova token. `assertValidJmvstreamResource` rejeita valor que não pareça UUID e orienta quando recebeu JWT.

### Development compartilhando o plano Production

Por decisão operacional, o ambiente Development reutiliza o plano Production.
A API oficial autoriza upload por token e exclusão por `video_hash` mais Plan
ID; portanto, a credencial local possui capacidade de alterar ativos reais.

O preflight exige `DEVELOPMENT_JMVSTREAM_USES_PRODUCTION=true`. Essa confirmação
não cria isolamento técnico. Em Development:

- envie somente vídeos descartáveis, sem dados pessoais;
- não associe manualmente hashes de vídeos preexistentes;
- não teste deleção, movimentação ou retry com hashes que não foram criados
  pelo próprio ambiente Development;
- confira o hash antes de qualquer operação destrutiva;
- trate vazamento da credencial local como incidente Production.

## Modelo local

- `jmvstream_folders`: pasta por Curso/Módulo, estados `active`, `failed`, `needs_review`.
- `jmvstream_video_assets`: upload, player, thumbnail e deleção.
- estados de upload incluem sessão ativa, processamento, pronto e falha conforme enums de `src/db/schema.ts`.

O registro local não substitui o ativo externo; ambos precisam ser reconciliados.

## Upload multipart

1. `ensureJmvstreamCourseFolder` localiza/cria galeria do Curso.
2. `initJmvstreamUpload` valida arquivo, calcula partes e chama `/v2/upload/multipart/s3`.
3. O navegador executa `uploadFileParts` diretamente nas URLs assinadas.
4. Cada PUT retorna ETag; o cliente coleta `{ partNumber, etag }`.
5. `completeJmvstreamUpload` chama `/v2/upload/multipart/complete`.
6. `syncJmvstreamLessonPlayer` busca player/thumbnail e associa à Aula.

Parâmetros em `src/features/jmvstream/upload-config.ts`:

- chunk 64 MiB;
- concorrência 4;
- mínimo multipart 5 MiB;
- máximo 10.000 partes;
- máximo 5 TiB.

Arquitetura e racional: [ADR-0003](../adr/0003-jmvstream-direct-multipart-upload.md).

### Upload pelo navegador

O PUT de cada parte sai do navegador da operadora para `https://s3.jmvstream.com`. Dois controles precisam permitir essa origem:

- CSP do Hub: `buildContentSecurityPolicy` inclui `https://s3.jmvstream.com` em `connect-src`. Sem isso o navegador recusa a conexão antes de enviar a requisição.
- CORS do provedor: cada origem do Hub precisa estar cadastrada em **Domínios externos** do plano, no portal JMVStream. Origens cadastradas recebem `Access-Control-Allow-Origin` e `Access-Control-Expose-Headers: ETag`; as demais recebem preflight 204 sem cabeçalhos CORS, e o navegador bloqueia o PUT.

Origens esperadas: `https://app.neurocapacitar.com.br`, `https://preview.neurocapacitar.com.br` e, para upload em desenvolvimento local, `http://localhost:3000`. Um novo domínio do Hub exige cadastro antes do primeiro upload.

Para diagnosticar, envie um `OPTIONS` com `Origin` e `Access-Control-Request-Method: PUT` para qualquer caminho em `s3.jmvstream.com`; o preflight não exige URL assinada válida.

## Contrato `gallery`

`createJmvstreamClient.completeMultipartUpload` envia `gallery: input.galleryUuid`, com o UUID da pasta do Curso em `jmvstream_folders`. A documentação oficial define o campo como opcional.

Em 2026-11-27, o envio controlado confirmou que o vídeo concluído fica nessa pasta: a exclusão da pasta antes da exclusão do vídeo retornou `Folder is not empty`. `GET /v1/videos/:hash` não retorna `folder_uuid`; somente a listagem `GET /v1/videos/application` informa a pasta de cada vídeo.

## Contrato `moveVideo`

A documentação oficial define `PUT /v1/videos/moveVideo/:hash` com o campo `gallery`. O provedor responde 200 "Video successfully moved to the new folder." para esse campo, mas ignora o valor e grava o vídeo numa pasta que não aparece em `GET /v1/folders` (`03abc7fa-dce3-4471-8e3a-f88643f46a32` no plano atual). O campo `folder` tem o mesmo efeito. O campo aceito é `folder_uuid`, com o UUID da pasta; `createJmvstreamClient.moveVideo` envia esse campo.

Como a leitura individual do vídeo não devolve a pasta, `getJmvstreamVideoPlacement` sempre resulta em `move` depois que o vídeo fica visível. Com `folder_uuid`, mover para a pasta onde o vídeo já está é idempotente.

Verificado em 2026-11-27 com vídeo e pasta descartáveis, removidos ao final.

## Janela inicial de processamento

Por alguns segundos depois do complete, `GET /v1/videos/:hash` responde 404 `Video not found` e `GET /v1/videos/job-status/:hash` responde 404 `Job não encontrado para este vídeo`. A sincronização do player trata essas duas respostas como processamento pendente. Outros erros do job continuam propagando.

## Sincronização e limpeza

- cron `/api/cron/jmvstream` adquire o lease e chama
  `syncPendingJmvstreamPlayers` a cada trinta minutos; o worker expira sessões
  de upload stale uma vez antes de consultar os players pendentes;
- a execução adquire advisory lock de sessão; uma segunda invocação retorna
  `skipped` sem repetir chamadas externas;
- `expireStaleJmvstreamUploads` marca sessões abandonadas;
- remoções chamam funções por Aula/Módulo/Curso e persistem falha para retry;
- `retryJmvstreamAssetDelete` só deve operar após conferir o hash;
- Retry aceita somente exclusão `failed` ou `pending` e recusa hashes ainda
  referenciados por publicação `published` ou `retired`. A mesma proteção
  acompanha a limpeza de ativos substituídos.
- A identidade do player é persistida em `jmvstream_video_assets.player_url`.
  Exclusão protege também links manuais de publicações `published` e `retired`,
  inclusive de outro Curso. A comparação usa origem/path oficial normalizados;
  diferenças de query/fragment não autorizam excluir o player. Ativo legado sem
  identidade comprovada é preservado quando há link manual protegido.
- Salvamento, publicação, associação e claim de exclusão compartilham lock
  transacional global de ciclo de vida JMVStream, antes do lock de Curso. O
  claim grava `pending`; salvamento/publicação recusam essa identidade enquanto
  a chamada ao provider ocorre fora da transação.
  Uma identidade legada pendente/desconhecida também bloqueia referências
  manuais novas até a reconciliação, fechando a ordem inversa claim→publicação.
- Falha de upload só pode rebaixar `uploading`/`processing` sem publicação
  protegida. Descarte local exige `failed`, sem referência de Aula, incluindo
  rascunho. Um hash duplicado no início de upload nunca sobrescreve ativo antigo.
- O complete confere nome, tamanho, objeto e upload ID contra a sessão
  persistida. Após chamadas ao provider, associação e estado local são salvos
  numa transação curta com o lock de publicação do Curso e nova confirmação de
  rascunho. Se a publicação avançou, o banco não associa o vídeo; o ativo remoto
  permanece disponível para recuperação, sem exclusão compensatória.
- Sincronização de player revalida rascunho e hash atual nesse mesmo lock antes
  de salvar. Chamadas externas nunca permanecem dentro dessa transação.
- O cleanup após complete recebe somente os IDs antigos reservados pela própria
  transação; não consulta novamente todos os vídeos da Aula. Outra conclusão ou
  sessão de upload posterior não entra nessa exclusão. Falha de cleanup mantém
  o ativo pendente/falho para retry e não transforma a associação já commitada
  em falha de complete. Falha concorrente de complete só altera a sessão original
  se ela ainda estiver `uploading`, sem rebaixar um ativo concluído.
- upload manual por URL usa `syncManualJmvstreamVideoAsset`.

`getJmvstreamHealthSummary`, usado em Admin > Configurações, é somente leitura:
ele não expira uploads nem altera `jmvstream_video_assets`. A tela exibe apenas
pendências/falhas locais acionáveis e aponta a operadora para o portal JMVStream
quando a investigação pertence ao provider.

O portal JMVStream é a autoridade para processamento, conversão, armazenamento,
player, thumbnail e detalhes técnicos do ativo. O Hub é a autoridade para a
associação do ativo com a Aula, a publicação e o efeito de uma falha na
experiência do Aluno. A tela não deve reproduzir logs ou controles do provedor;
deve mostrar o estado local mínimo e encaminhar o detalhe externo ao portal.

## Falhas e recuperação

- 401/403 => conferir resource/token e autenticação, sem expor valores;
- CORS/ETag ausente => conferir a origem em **Domínios externos** do plano e a CSP `connect-src`, conforme [Upload pelo navegador](#upload-pelo-navegador);
- `not allowed` em `/v2/authenticate` => o provedor recusou o UUID do plano; a mesma resposta ocorre com plano suspenso, UUID regenerado ou UUID inexistente. Conferir a situação da conta no portal antes de trocar a variável;
- parte falhou => repetir a parte, preservando ETags válidos;
- complete falhou => não criar nova sessão até consultar estado da atual;
- player pendente => cron/manual sync;
- Aula com vídeo enviado e duração 0 => o cron grava a duração a partir de `time`; se a API não informar `time`, conferir o vídeo no portal;
- vídeo ausente da pasta do Curso no portal => conferir `folder_uuid` na listagem `GET /v1/videos/application`; vídeos movidos com o campo `gallery` ficaram numa pasta não listada e precisam de `moveVideo` com `folder_uuid`;
- "Minified React error #441" no painel de upload => uma Server Action lançou erro e o Next ocultou a mensagem em produção; investigar o erro no servidor;
- player com ativo local `failed` => a experiência do Aluno interrompe o polling e oferece suporte; não expor `last_error` do provedor;
- deleção falhou => manter registro `needs_review` e tentar pelo comando autorizado;
- hash já associado => `assertJmvstreamVideoHashAvailable` deve impedir duplicidade.

## Segurança

Requisições à API e leitura de HTML de player têm prazo de 15 segundos e corpo
máximo de 2 MiB; redirecionamentos são recusados. Upload direto e multipart
validam tamanho inteiro seguro antes de chamar o provider. O detector de duração
exige tanto a janela do iframe quanto a origem oficial, e usa destino exato em
`postMessage`.

URLs assinadas são temporárias; credenciais ficam server-only. Validar tipo/tamanho antes de iniciar. Não logar token, URLs assinadas completas ou payload com credenciais.

Todos os tipos de upload validam tamanho inteiro seguro e o limite de 5 TiB
antes das chamadas ao provider. API e leitura HTML do player têm timeout de
15 segundos e corpo limitado a 2 MiB, sem seguir redirects. Leitura de player
exige HTTPS no host oficial, sem credenciais ou porta alternativa. O detector
de duração aceita mensagens somente da janela e origem oficiais do iframe.

O cron JMVStream permanece ativo em Production para reconciliar vídeos que ainda
estão em processamento, mas não roda automaticamente em Staging. Em Staging,
use `Run Staging jobs` durante a homologação. A execução a cada trinta minutos
limita a janela normal de recuperação sem deixar vídeos pendentes até o dia seguinte.

## Retomada de reprodução

O Hub persiste a posição observada (`current_seconds`), a posição de retomada
(`resume_position_seconds`), a maior posição observada (`max_position_seconds`),
a fronteira linear validada (`validated_position_seconds`) e o tempo de
reprodução (`playing_time_seconds`). A abertura do player começa por um handshake
server-side que cria um token de sessão; a última sessão aberta vence e eventos
com token anterior são ignorados. Depois de receber um evento válido do player
em resposta a `jmvplayer-sync`, envia `jmvplayer-jump` com a posição de retomada
(`jump`) para restaurar a Aula sem iniciar nem concluir automaticamente. A
primeira resposta após o salto é descartada pela gravação de progresso para
impedir conclusão por reabertura.

O endpoint de progresso trata `current_seconds`, `duration_seconds` e o nome do
evento vindos do navegador como entrada não confiável: somente eventos OUT
reconhecidos são aceitos, a duração do player passa por validação de faixa e o
servidor usa a duração de vídeo persistida na Aula como autoridade. O valor do
navegador não substitui a duração persistida. `max_position_seconds` permanece
a posição máxima observada; `watched_percent`, para registros do tracking novo,
é a projeção da fronteira linear validada, enquanto registros antigos não são
tratados como validados. Nenhum desses valores prova atenção humana. Um `skip` não avança a fronteira linear nem
libera conclusão automática; a reprodução posterior pode aumentar o tempo
analítico, mas precisa retornar ao trecho pendente para continuar a fronteira.

Quando uma nova publicação materializa outra Aula, o watch só é projetado se
Curso, `curriculum_key`, provedor JMVStream e `video_external_id` não vazio forem
iguais. Tempo reproduzido, sessão e sequência não atravessam a publicação. Link
manual sem identificador começa do zero. Registros legados preservam a retomada,
mas não ganham validação retroativa: se a retomada estiver no meio, o player
explica que a conclusão automática exige reproduzir linearmente desde o início;
a conclusão manual continua disponível.

Vídeo JMVStream identificado só pode ser publicado com duração positiva
persistida. Link manual pode ser publicado sem duração, mas fica restrito à
conclusão manual até a duração ser sincronizada. A duração detectada pelo
player é somente uma proposta para a autoria; ela não substitui a decisão de
publicação nem a autoridade server-side.

### Duração do vídeo enviado

Para vídeo enviado (`video_external_id` preenchido), o servidor é a fonte da
duração. `GET /v1/videos/:hash` informa o comprimento convertido em `time`
(`HH:MM:SS.mmm`); `parseJmvstreamVideoTime` arredonda para segundos inteiros.

- O complete grava a duração lida logo depois do envio. Um vídeo novo zera a
  duração anterior quando o provedor ainda não informa `time`.
- `syncJmvstreamLessonPlayer` grava a duração junto com o player pronto. A fila
  do cron inclui vídeos `ready` cuja Aula em rascunho ainda está com duração 0,
  o que também recupera Aulas antigas.
- As duas gravações recalculam a carga horária do Curso na mesma transação, com
  o lock de publicação do Curso.
- O salvamento da Aula preserva a duração já persistida quando o vídeo é o
  mesmo, para que um formulário aberto antes da sincronização não grave 0.

O detector do navegador permanece como proposta para links manuais e para a
janela anterior à sincronização. Em 2026-11-30 ele se mostrou insuficiente
como fonte única: o player responde a `jmvplayer-sync` somente com o evento
`jmvplayerout-ready`, de forma irregular, e alguns vídeos não emitiram nenhum
evento em mais de 60 segundos, embora o HLS estivesse íntegro.

O comando é documentado na página oficial de eventos do player, marcada pelo próprio provedor como referência antiga; ele deve ser confirmado contra um player real antes de promover uma mudança de versão da integração.

## Evidências

- cliente: `src/features/jmvstream/client.ts`;
- upload browser: `src/features/jmvstream/upload.ts`;
- orquestração: `src/features/jmvstream/server.ts`;
- ações: `initJmvstreamUploadAction`, `completeJmvstreamUploadAction`;
- cron: `src/app/api/cron/jmvstream/route.ts`;
- testes: `src/features/jmvstream/*.test.ts`.
