# MPCM Workspace — Referência Técnica

Documento de referência para desenvolvimento e manutenção do MPCM Workspace no estado atual do projeto.

## Sumário

1. Visão geral
2. Stack e dependências
3. Estrutura do projeto
4. Modelo de dados
5. Stores Zustand
6. Rotas React
7. Bibliotecas do frontend
8. Comandos Tauri
9. Sync e backup
10. Segurança e segredos
11. Fluxos importantes
12. Laboratório RDP interno
13. Empacotamento Linux
14. Distribuição e CI (GitHub Actions)
15. Versionamento

## 1. Visão geral

O MPCM Workspace é uma aplicação desktop Tauri com frontend React e backend Rust para gerenciar:

- hosts `SSH`, `Telnet`, `RDP` e `VNC`
- credenciais reutilizáveis
- chaves SSH
- sessões de terminal multi-protocolo, sessões gráficas `RDP`/`VNC`, SFTP e diagnóstico persistente
- barra de abas de sessão com reorganização manual por drag and drop
- splits redimensionáveis entre panes de terminal e entre terminal/SFTP embutido
- links clicáveis no terminal e modo configurável de botão direito para menu ou copiar/colar rápido
- modo de cards completo/compacto no dashboard
- snippets, túneis e workspaces
- sincronização remota
- backup/restore
- importação em massa via `.csv`
- health check, inventário de fingerprints e edição manual do inventário `known_hosts`

O posicionamento atual do produto é `Multi-Protocol Connection Manager` e isso já se reflete na arquitetura de sessão: `SSH` e `Telnet` compartilham a camada de terminal, `SFTP` pode ser aberto como painel embutido lado a lado em uma sessão `SSH` ou como aba própria, `RDP` usa uma rota e uma orquestração próprias para abrir o launcher nativo da plataforma ou, em modo experimental, o viewer interno empacotado com o app, e recursos específicos como `SFTP`, túneis, inventário de fingerprints, `~/.ssh/config` e MFA/TOTP continuam restritos a `SSH`.

No onboarding de hosts, o app agora combina três caminhos principais:

- cadastro individual pelo fluxo tradicional
- importação de `~/.ssh/config`
- importação em massa por `.csv` com preview e merge controlado

O app segue uma abordagem `local-first`:

- o estado principal vive localmente
- a UI usa Zustand e reidrata a partir do banco local
- sync e backup são fluxos explícitos de exportação/importação do estado portátil

## 2. Stack e dependências

### Frontend

- `React 19`
- `TypeScript`
- `React Router`
- `Zustand`
- `Tailwind CSS`
- `xterm.js`
- `react-i18next`

### Backend

- `Tauri 2`
- `Rust`
- `russh`
- `russh-sftp`
- `reqwest`
- `serde`
- `tokio`

### Integrações Tauri

- `@tauri-apps/api`
- `@tauri-apps/plugin-dialog`
- `@tauri-apps/plugin-fs`
- `@tauri-apps/plugin-notification`
- `@tauri-apps/plugin-opener`

## 3. Estrutura do projeto

```text
src/
  App.tsx
  components/
    CommandPalette.tsx
    CredentialForm.tsx
    Layout/AppLayout.tsx
    NewConnectionSplitButton.tsx
    Sidebar/Sidebar.tsx
    SshConfigImportModal.tsx
    TabBar/TabBar.tsx
    Terminal/TerminalPane.tsx
    TotpDisplay/TotpDisplay.tsx
    ui/
  hooks/
    useAutoSync.ts
  lib/
    backup.ts
    csvHostImport.ts
    health.ts
    hostKeyTrust.ts
    hostSearch.ts
    i18n.ts
    inputSanitizers.ts
    logger.ts
    masterPasswordSession.ts
    notifications.ts
    portableState.ts
    portableStatePersistence.ts
    portableStateSchema.ts
    productivity.ts
    secrets.ts
    sessionLauncher.ts
    sshConfigImport.ts
    sync.ts
    syncProviders.ts
    tagColors.ts
    utils.ts
    windowMode.ts
  locales/
  pages/
    Backup.tsx
    About.tsx
    CsvImportPage.tsx
    ConnectionLog.tsx
    CredentialEditor.tsx
    Credentials.tsx
    Dashboard.tsx
    Groups.tsx
    Health.tsx
    HostEditor.tsx
    LogsPage.tsx
    Operations.tsx
    RdpPage.tsx
    Settings.tsx
    SftpPage.tsx
    SshKeyEditor.tsx
    SshKeys.tsx
    Sync.tsx
    TerminalPage.tsx
    VncPage.tsx
  store/
    connectionLogs.ts
    credentials.ts
    hosts.ts
    sessions.ts
    settings.ts
    sshKeys.ts
    tunnelRuntime.ts
    updateStore.ts
    uiStore.ts
  themes/
  types/

src-tauri/
  src/
    app_clipboard.rs
    app_logging.rs
    credentials.rs
    crypto.rs
    database.rs
    lib.rs
    rate_limit.rs
    rdp.rs
    remote_target.rs
    sftp.rs
    session_bootstrap.rs
    ssh.rs
    ssh_common.rs
    ssh_config.rs
    storage.rs
    sync.rs
    system_terminal.rs
    telnet.rs
    totp.rs
    updates.rs
    vnc.rs

clients/
  internal-rdp-client/
    README.md
    src/
      bin/
        screenshot_mvp.rs
        viewer_mvp.rs
      config.rs
      framebuffer.rs
      lib.rs
      mvp_runtime.rs
      protocol/
        mod.rs
        tpkt.rs
        x224.rs
      rdp_worker.rs
      session.rs
      settings_bridge.rs
      transport.rs
      viewer_gpu.rs
      viewer_metrics.rs
      viewer_winit.rs
      viewer_winit_input.rs
      viewer_winit_multimon.rs
```

## 4. Modelo de dados

Arquivo-base: [index.ts](src/types/index.ts)

### Entidades principais

- `HostEntry`
  Host salvo no vault, com `protocol`, grupo hierárquico em formato de caminho, tags, notas, cor, TOTP, `jumpHostId`, preset SSH e vínculo opcional com `credentialId`.
- `Credential`
  Credencial reutilizável com `username`, `authMethod`, `password?` e `keyId?`.
- `SshKey`
  Chave SSH persistida separadamente com `privateKeyContent`, `publicKeyContent?` e `passphrase?`.
- `SessionTab`
  Estado volátil de sessão de terminal, SFTP ou RDP na janela atual. A ordem do array também define a ordem visual das abas e pode ser reorganizada pelo usuário.
- `TerminalPaneState`
  Estado de cada pane de terminal, compartilhado por sessões `SSH` e `Telnet`.
- `AppSettings`
  Tema, idioma, dashboard, terminal, SSH, RDP, VNC, segurança, sync, grupos e produtividade.

### AppSettings

`AppSettings` hoje inclui:

- `themeId`
- `locale`
- `dashboard`
  `cardMode`
- `terminal`
  `fontSize`, `fontFamily`, `cursorStyle`, `cursorBlink`, `scrollback`, `sessionOpenMode`, `rightClickBehavior`
- `ssh`
  `keepAliveInterval`, `inactivityTimeout`, `sftpOpenMode`
- `rdp`
  `launchMode`, `linuxClient`, `fullscreen`, `dynamicResolution`, `width`, `height`, `multimon`, `clipboard`, `audioMode`, `certificateMode`, `internalClientPerformance`
- `vnc`
  `linuxClient`, `fullscreen`, `viewOnly`
- `security`
  `masterPasswordSet`, `verificationPayload?`, `syncCredentials`
- `sync`
  `provider`, `autoSync`, `autoSyncIntervalMinutes?`, `lastSyncAt?`, `deletedHosts?`, configs por provider
- `groups`
  Lista persistida de grupos e subgrupos em formato de caminho, como `Produção/Web/API`
- `productivity`
  `snippets`, `tunnels`, `workspaces`

### Estado portátil

Arquivo-chave: [portableState.ts](src/lib/portableState.ts)

Esse módulo centraliza a conversão entre:

- estado persistido completo do app
- representação portátil para sync/backup
- segredos cifrados transportáveis

Ele sanitiza e reidrata:

- hosts
- credenciais
- chaves SSH
- settings portáveis
- segredos de sync e backup

`sanitizeCredentials` usa uma lista positiva: somente `id`, `label`, `username`, `authMethod`, `keyId`, `createdAt` e `updatedAt` podem entrar na parte aberta do estado portátil. A projeção impede que propriedades legadas ainda presentes em registros persistidos — incluindo `privateKeyContent`, `passphrase` e `publicKeyContent` — atravessem a fronteira de exportação. O material privado válido continua sendo transportado apenas no mapa de segredos cifrado associado a `sshKeys`.

O campo `protocol` do host é parte desse estado portátil e é preservado em sync, backup e restore.
As preferências `dashboard.cardMode`, `ssh.sftpOpenMode` e `terminal.rightClickBehavior` também fazem parte das settings portáveis, então viajam em sync/backup junto com idioma, tema, terminal, RDP, VNC, grupos e produtividade. Tombstones de hosts removidos (`sync.deletedHosts`) também viajam no sync para que exclusões sejam propagadas entre dispositivos sem transformar todo pull em replace destrutivo.

## 5. Stores Zustand

### Persistidos

- [hosts.ts](src/store/hosts.ts)
  CRUD de hosts e `replaceHosts`.
- [credentials.ts](src/store/credentials.ts)
  CRUD de credenciais e `replaceCredentials`.
- [sshKeys.ts](src/store/sshKeys.ts)
  CRUD de chaves e `replaceSshKeys`.
- [settings.ts](src/store/settings.ts)
  Inicialização, normalização, updates parciais e `replaceSettings`. Também aplica `i18n.changeLanguage` em `init`, `setLocale`, `replaceSettings` e `resetSettings`.
- [connectionLogs.ts](src/store/connectionLogs.ts)
  Histórico local de conexões.

### Voláteis

- [sessions.ts](src/store/sessions.ts)
  Abas/sessões abertas na janela atual, incluindo a ordem visual usada pela `TabBar`, a ação de reordenação manual, snapshots de terminal e snapshots de SFTP.
- [uiStore.ts](src/store/uiStore.ts)
  Busca, filtros do dashboard, ordenação e estado da command palette. Preferências portáveis do dashboard, como `cardMode`, vivem em `settings`.
- [tunnelRuntime.ts](src/store/tunnelRuntime.ts)
  Estado de túneis ativos em runtime.

## 6. Rotas React

Arquivo-base: [App.tsx](src/App.tsx)

Rotas atuais:

- `/`
- `/hosts/new`
- `/hosts/import/csv`
- `/hosts/:id`
- `/terminal/:tabId`
- `/rdp/:tabId`
- `/vnc/:tabId`
- `/sftp/:tabId`
- `/settings`
- `/sync`
- `/backup`
- `/credentials`
- `/credentials/new`
- `/credentials/:id`
- `/ssh-keys`
- `/ssh-keys/new`
- `/ssh-keys/:id`
- `/groups`
- `/connection-log`
- `/operations`
- `/health`
- `/logs`
- `/about`

## 7. Bibliotecas do frontend

### Sessões e janelas

- [sessionLauncher.ts](src/lib/sessionLauncher.ts)
  Decide entre abrir em aba ou janela dedicada para sessões de terminal, RDP e VNC. Mensagens de fallback usam o catálogo de i18n.
- [windowMode.ts](src/lib/windowMode.ts)
  Helpers para rotas e bootstrap de janelas standalone.
- [TerminalPage.tsx](src/pages/TerminalPage.tsx)
  Orquestra sessões `SSH`/`Telnet`, splits redimensionáveis, reconexão manual, fechamento em encerramento limpo e painel SFTP embutido quando `ssh.sftpOpenMode = "sameTab"`.
- [TerminalPane.tsx](src/components/Terminal/TerminalPane.tsx)
  Encapsula `xterm.js`, reanexação de saída, resize no backend, diálogo TOFU de fingerprint e reconexão controlada por `reconnectNonce`.
- [SftpPage.tsx](src/pages/SftpPage.tsx)
  Pode operar como rota independente (`/sftp/:tabId`) ou como painel embutido ao lado de uma sessão `SSH`.
  Os controles de upload usam o seletor nativo para escolher vários arquivos ou uma pasta. A seleção é enviada ao comando `sftp_upload_items`; arquivos são colocados diretamente no diretório remoto atual e pastas são percorridas recursivamente, preservando o nome da pasta e sua hierarquia. Links simbólicos locais não são aceitos.
- [RdpPage.tsx](src/pages/RdpPage.tsx)
  Orquestra a conexão RDP, exibe diagnósticos de launcher e acompanha o ciclo de vida da sessão.
- [VncPage.tsx](src/pages/VncPage.tsx)
  Orquestra a conexão VNC, exibe o contrato de capacidade da sessão e diferencia cliente gerenciado de launcher externo.
- [LogsPage.tsx](src/pages/LogsPage.tsx)
  Exibe os arquivos de diagnóstico, permite trocar o diretório de saída e facilita leitura sem sair da aplicação. A visualização do arquivo carregado tem filtros locais por texto, nível (`error`, `warn`, `info`, `debug`, `trace`) e sensibilidade a maiúsculas/minúsculas, sem alterar o arquivo em disco.

### Branding e identidade

- O branding visível do app foi atualizado para `MPCM Workspace`
- O subtítulo usado na documentação e na página `About` é `Multi-Protocol Connection Manager`
- O diretório de dados atual é `mpcm-workspace`, com migração automática a partir do legado `ssh-vault`
- Identificadores internos legados como `name` do pacote, `identifier` do bundle e alguns marcadores de compatibilidade continuam preservados para evitar migrações destrutivas de dados existentes

### Consciência de protocolo

- [productivity.ts](src/lib/productivity.ts)
  Centraliza capacidades por protocolo para snippets, workspaces, batch execution e túneis.
- [portableState.ts](src/lib/portableState.ts)
  Normaliza e preserva `protocol` durante import/export e sync.
- [sessionLauncher.ts](src/lib/sessionLauncher.ts)
  Lança janelas dedicadas de sessão usando fluxo compartilhado para terminal e RDP.
- [csvHostImport.ts](src/lib/csvHostImport.ts)
  Centraliza parsing, validação, matching, template e plano de aplicação para importação em massa por `.csv`.
- [logger.ts](src/lib/logger.ts)
  Centraliza logging persistente do frontend, incluindo erros globais de runtime e falhas das stores e páginas principais.
- [groups.ts](src/lib/groups.ts)
  Centraliza normalização, árvore hierárquica, flatten para UI e operações de rename/delete em cascata para grupos e subgrupos.
- [masterPasswordSession.ts](src/lib/masterPasswordSession.ts)
  Mantém a senha mestra somente em memória durante a sessão atual para fluxos que precisam cifrar segredos sem persistir a senha.

### RDP no app principal

- [rdp.rs](src-tauri/src/rdp.rs)
  Gera arquivos `.rdp` temporários, aplica opções de sessão, traduz preferências visuais para launchers compatíveis, aciona o launcher nativo apropriado por plataforma e também expõe o comando `rdp_launch_internal_viewer` para o modo experimental.
- [RdpPage.tsx](src/pages/RdpPage.tsx)
  Conecta a aba RDP ao backend, escolhe entre launcher nativo e viewer interno experimental conforme `launchMode`, e mostra launcher escolhido, preview dos argumentos e estado da sessão.
- [Settings.tsx](src/pages/Settings.tsx)
  Expõe preferências globais de `launchMode`, cliente Linux, resolução, fullscreen, multimonitor, clipboard, áudio, certificado e preferências visuais da sessão com indicação de compatibilidade.
- [internalRdpViewer.ts](src/lib/internalRdpViewer.ts)
  Ponte do frontend para o comando Tauri que abre o viewer interno.

### Base técnica do viewer RDP interno

- [clients/internal-rdp-client/README.md](clients/internal-rdp-client/README.md)
  Documento-base do cliente RDP interno, que serve como base técnica do viewer usado pelo app principal.
- [clients/internal-rdp-client/src/mvp_runtime.rs](clients/internal-rdp-client/src/mvp_runtime.rs)
  Contrato atual de conexão, perfil de sessão, loop ativo e coleta de regiões alteradas.
- [clients/internal-rdp-client/src/viewer_winit_input.rs](clients/internal-rdp-client/src/viewer_winit_input.rs)
  Tradutor de input local do `winit` para eventos FastPath do RDP.
- [clients/internal-rdp-client/src/viewer_gpu.rs](clients/internal-rdp-client/src/viewer_gpu.rs)
  Upload incremental do framebuffer RGBA para texturas `wgpu`.
- [clients/internal-rdp-client/src/viewer_winit.rs](clients/internal-rdp-client/src/viewer_winit.rs)
  Janela single-window e ciclo de eventos com `winit`/`wgpu`.
- [clients/internal-rdp-client/src/viewer_winit_multimon.rs](clients/internal-rdp-client/src/viewer_winit_multimon.rs)
  Composição fullscreen multimonitor, com uma surface GPU por monitor.
- [clients/internal-rdp-client/src/settings_bridge.rs](clients/internal-rdp-client/src/settings_bridge.rs)
  Ponte entre o payload vindo do app principal e as configurações efetivamente consumidas pelo viewer interno.
- [clients/internal-rdp-client/src/bin/viewer_mvp.rs](clients/internal-rdp-client/src/bin/viewer_mvp.rs)
  Viewer MVP para conexão real.
- [clients/internal-rdp-client/src/bin/screenshot_mvp.rs](clients/internal-rdp-client/src/bin/screenshot_mvp.rs)
  Captura de screenshot remoto.

### Sync / backup / estado portátil

- [sync.ts](src/lib/sync.ts)
  `buildSyncPayload`, `parseSyncFile`, `applySyncPayload`.
- [syncProviders.ts](src/lib/syncProviders.ts)
  Push/pull por provider.
- [backup.ts](src/lib/backup.ts)
  Export/import `.sshvault`.
- [portableState.ts](src/lib/portableState.ts)
  Sanitização, merge e reidratação.

As mensagens de erro dos helpers de sync/backup são resolvidas pelo i18n no frontend antes de chegar à UI, evitando textos fixos em português quando a aplicação está em `en-US`.

### Operações auxiliares

- [health.ts](src/lib/health.ts)
  Wrapper frontend para health check e inventário de fingerprints.
- [sshConfigImport.ts](src/lib/sshConfigImport.ts)
  Importação de `~/.ssh/config` e probe TCP simples.
- [csvHostImport.ts](src/lib/csvHostImport.ts)
  Importação de hosts via `.csv`, geração de template/exemplo e definição do comportamento de `add` vs `merge`.
- [productivity.ts](src/lib/productivity.ts)
  Resolução de snippets e lançamento de túneis.
- [tagColors.ts](src/lib/tagColors.ts)
  Cores consistentes para tags.
- [hostSearch.ts](src/lib/hostSearch.ts)
  Busca e utilitários de ordenação/último acesso.

## 8. Comandos Tauri

Arquivo-base: [lib.rs](src-tauri/src/lib.rs)

### Storage / crypto / TOTP

- `get_app_data_dir`
- `encrypt_credentials`
- `decrypt_credentials`
- `verify_master_password`
- `generate_totp_code`
- `verify_totp_code`
- `generate_totp_secret`
- `store_quick_connect_bootstrap`
- `get_quick_connect_bootstrap`

### SSH

- `ssh_connect`
- `ssh_send_input`
- `ssh_resize`
- `ssh_disconnect`
- `ssh_session_exists`
- `ssh_trust_host`
- `ssh_copy_id`
- `ssh_generate_key`
- `ssh_exec`
- `ssh_start_tunnel`
- `ssh_stop_tunnel`
- `ssh_list_known_hosts`
- `ssh_set_known_host`
- `ssh_delete_known_host`
- `ssh_health_check`

### Terminal do sistema

- `ssh_launch_system_terminal`

### Telnet

- `telnet_connect`
- `telnet_send_input`
- `telnet_resize`
- `telnet_disconnect`
- `telnet_session_exists`

### RDP

- `rdp_connect`
- `rdp_disconnect`
- `rdp_session_exists`
- `rdp_launch_internal_viewer`

O host é validado por `remote_target::validate_host` em RDP, VNC e terminal do sistema; o usuário é validado por `validate_username` somente no terminal do sistema. No RDP o usuário passa por `validate_rdp_target` (sem caractere de controle nem `;`; espaços permitidos). O VNC não usa usuário. Tudo isso ocorre antes de qualquer argv ou linha do `.rdp`. Erros de host key em SSH/SFTP seguem o contrato descrito na seção 10.

### SSH config

- `ssh_import_config`
- `ssh_apply_imported_config`
- `ssh_probe_host`

### SFTP

- `sftp_connect`
- `sftp_read_dir`
- `sftp_download`
- `sftp_upload`
- `sftp_upload_items`
- `sftp_mkdir`
- `sftp_delete`
- `sftp_rename`
- `sftp_disconnect`
- `sftp_session_exists`

### Eventos de terminal

- `terminal-output`
  Canal compartilhado de saída para sessões `SSH` e `Telnet`.
- `terminal-status`
  Canal compartilhado de status para sessões `SSH` e `Telnet`, usado para `connecting`, `connected`, `error` e `disconnected`.

### Banco

- `db_get_hosts`
- `db_save_host`
- `db_delete_host`
- `db_clear_hosts`
- `db_get_settings`
- `db_save_settings`
- `db_get_credentials`
- `db_save_credential`
- `db_delete_credential`
- `db_clear_credentials`
- `db_get_ssh_keys`
- `db_save_ssh_key`
- `db_delete_ssh_key`
- `db_clear_ssh_keys`
- `db_add_connection_log`
- `db_get_connection_logs`
- `db_clear_connection_logs`
- `db_apply_portable_state`

### Sync remoto

- `sync_gist_push`
- `sync_gist_pull`
- `sync_webdav_push`
- `sync_webdav_pull`
- `sync_s3_push`
- `sync_s3_pull`
- `sync_custom_push`
- `sync_custom_pull`

### Clipboard do terminal

- `terminal_clipboard_write`
- `terminal_clipboard_read`

## 9. Sync e backup

### Sync

Arquivos principais:

- [Sync.tsx](src/pages/Sync.tsx)
- [sync.ts](src/lib/sync.ts)
- [syncProviders.ts](src/lib/syncProviders.ts)

O pacote de sync atual inclui:

- `hosts`
- `credentials`
- `sshKeys`
- `settings` portáveis
- `deletedHosts?`
- `encryptedSecrets?`

O `protocol` de cada host faz parte desse pacote e é preservado durante `push`, `pull` e merge local.
Hosts removidos são propagados por `deletedHosts`, um mapa `hostId -> ISO date` mantido por tempo limitado. Durante merge, um tombstone remove o host local quando a data de remoção é igual ou posterior a `updatedAt`/`createdAt` do host; se o host local foi recriado/atualizado depois, o tombstone local é descartado.

Observações:

- `push` envia snapshot local atual; quando o remoto não existe, o backend devolve `SYNC_REMOTE_NOT_FOUND` e o frontend trata como remoto vazio
- `push` manual sobre remoto que mudou desde o último estado visto pede confirmação no modal "Sobrescrever remoto"
- `push` manual tenta inferir tombstones quando o host ainda existe no remoto e já não existe localmente; no merge, tombstones só nascem de remoção explícita
- `pull` importa/mescla conteúdo remoto nas stores locais por `updatedAt`; campos ausentes no remoto mantêm o valor local. Não altera destino nem credenciais de sync, nem `certificateMode` (o restore de backup ainda importa o destino)
- `autoSync` só faz push em background
- Estado local de "último remoto visto" (`mpcm.sync.lastSeenRemote`, `localStorage`): hash SHA-256 do destino, `syncedAt` do remoto e hash de conteúdo local (`localSyncContentHash`, que exclui `sync` e `certificateMode`). Gravado após push/pull; trocar o destino o invalida
- Trava única `tryBeginSync`/`endSync` ([sync.ts](src/lib/sync.ts)) compartilhada por push, pull, auto-sync, restore de backup e import CSV
- Contador de geração (`lastSeenRemoteGeneration`/`clearLastSeenRemote`): defesa adicional caso o restore ocorra fora da trava (restore e CSV já tomam `tryBeginSync`); restaurar um backup durante um sync em andamento aborta a operação (`SyncRestoredDuringOperationError`) e impede gravar `lastSeen`; após o restore, o auto-sync fica pausado até um push/pull manual
- `autoSync` não executa push inicial quando `lastSyncAt` ainda está vazio; uma instalação nova precisa de uma primeira ação manual para definir se deve importar ou enviar dados
- `autoSync` fica bloqueado se nenhuma senha mestra estiver configurada
- segredos cifrados dependem da senha mestra informada no fluxo manual
- erros de `loadError` nas stores bloqueiam push, pull, auto-sync e restore
- quando o sync de credenciais está ativo, a senha mestra validada no sync manual fica apenas em memória da sessão via [masterPasswordSession.ts](src/lib/masterPasswordSession.ts) e pode ser reutilizada pelo auto-sync para gerar `encryptedSecrets`

### Backup

Arquivos principais:

- [Backup.tsx](src/pages/Backup.tsx)
- [backup.ts](src/lib/backup.ts)

O arquivo `.sshvault` hoje pode transportar:

- hosts
- credenciais
- chaves SSH
- settings portáveis
- segredos cifrados opcionais

O campo `protocol` do host também é preservado no backup, então restores mantêm a diferenciação entre `SSH`, `Telnet` e `RDP`.

O restore preserva IDs e restaura entidades com `replace*`, evitando perder vínculos entre host, credencial e chave.

## 10. Segurança e segredos

### Onde vivem os segredos

- em memória durante uso
- no banco local para entidades persistidas
- cifrados em sync/backup quando o fluxo usa senha mestra

### O que é sanitizado antes de transportar

- `password` de credenciais e quaisquer campos extras/legados, por projeção explícita dos metadados permitidos
- `totpSecret` de hosts
- `privateKeyContent` e `passphrase` de chaves
- partes sensíveis da configuração de sync

O parser de entrada permanece estrito e rejeita `password`, `privateKeyContent` ou `passphrase` encontrados nas entidades em texto claro. Portanto, payloads produzidos anteriormente com campos legados expostos devem ser regenerados na versão corrigida, não aceitos por relaxamento da validação.

### Fingerprints

O backend mantém inventário TOFU em `known_hosts.json` e agora expõe leitura, criação, edição e remoção desse inventário, além do health check com comparação entre:

- fingerprint atual do host
- fingerprint armazenada localmente

Esse `known_hosts.json` é interno da aplicação e não substitui nem edita o arquivo `~/.ssh/known_hosts` do sistema operacional.

Esse fluxo continua sendo específico de `SSH`; hosts `Telnet` ficam fora do inventário e do health check de fingerprint.
Hosts `RDP` também ficam fora desse escopo.

Arquivo principal: [ssh.rs](src-tauri/src/ssh.rs)

Verificação estrita de host key: `ssh_connect`, `ssh_copy_id`, `ssh_exec`, `ssh_start_tunnel` e o SFTP rejeitam hosts desconhecidos ou alterados. Contrato de erro:

- `HOST_KEY_UNKNOWN:<fingerprint>`: host ainda não está no inventário
- `HOST_KEY_MISMATCH:<fingerprint recebida>`: fingerprint difere da armazenada
- `SFTP_HOST_KEY_UNKNOWN:{json}`: variante do SFTP para host desconhecido, com payload JSON

No frontend, [hostKeyTrust.ts](src/lib/hostKeyTrust.ts) atende `ssh_copy_id`, túneis e execução remota (fila de prompts; a operação é repetida após o aceite via `withHostKeyTrust`). `TerminalPane` e `SftpPage` têm diálogos próprios; todos os caminhos terminam em `ssh_trust_host`, que grava a fingerprint. `known_hosts.json` é gravado de forma atômica e um JSON corrompido falha fechado (a conexão é recusada, sem recriar o inventário).

### Validação de alvos remotos

[remote_target.rs](src-tauri/src/remote_target.rs) expõe `validate_host` e `validate_username` (host: lista de caracteres permitidos; usuário: lista de caracteres proibidos; no RDP o usuário aceita espaço e `\`). Rejeitam `-` inicial, caracteres de controle e metacaracteres de shell; `%` só é aceito como zone id IPv6. O host tem no máximo 253 caracteres e o usuário vazio é aceito. O espelho no frontend (`isValidHost`/`isValidUsername` em [inputSanitizers.ts](src/lib/inputSanitizers.ts)) é usado no editor de host e no import CSV; a validação do backend continua sendo a fronteira real, pois valores chegam também por sync, backup e `ssh_config`.

### Segredos fora do argv

A senha RDP não aparece no argv: FreeRDP recebe `/from-stdin:force` e o viewer interno `--password-stdin` (uma linha; limite de 511 bytes; senhas com quebra de linha são recusadas). No Windows, o `mstsc` usa credencial `TERMSRV/<host>`. O padrão de certificado `strict` é mapeado para `/cert:tofu` e `authentication level:i:2` (rótulo "Verificar certificado (confiar no primeiro uso)"). Arquivos `.rdp` temporários usam nome UUID. Limitação: o viewer interno experimental não valida o certificado TLS do servidor (aceita qualquer certificado, sem pin por host); `certificateMode` não se aplica a ele.

### Falha de carga local e banco

- Cada store (`hosts`, `credentials`, `sshKeys`, `settings`) expõe `loadError`. Enquanto estiver ativo, ficam bloqueados: gravação de settings, sync, backup, import CSV e exclusão de host. O banner global em [AppLayout.tsx](src/components/Layout/AppLayout.tsx) oferece "Tentar recarregar" e "Redefinir configurações".
- Se o SQLCipher não abre o `vault.db` (chave errada), o backend não apaga o arquivo: renomeia `vault.db`, `-wal` e `-shm` para `.unreadable-<timestamp>` (com rollback em caso de falha parcial) e inicia com um vault vazio.

### Módulo compartilhado SSH/SFTP

[ssh_common.rs](src-tauri/src/ssh_common.rs) centraliza o código compartilhado entre `ssh.rs` e `sftp.rs`:

- constantes de algoritmos legados (`LEGACY_KEX`, `LEGACY_CIPHER`, `LEGACY_MAC`, `LEGACY_KEY`, `LEGACY_COMPRESSION`)
- `build_ssh_config` — constrói a configuração `russh` por preset
- `KnownHostsHandler` — handler TOFU unificado para SSH e SFTP
- `load_known_hosts` / `save_known_hosts` — persistência do inventário de fingerprints
- utilitários: `trim_owned`, `trim_optional_owned`, `format_host_key`

### Rate limiting

[rate_limit.rs](src-tauri/src/rate_limit.rs) implementa um rate limiter de janela deslizante por chave dinâmica. A chave aceita qualquer `&str`, permitindo granularidade por operação e alvo — por exemplo, `"ssh_connect:192.168.1.1"` limita tentativas por host individualmente.

## 11. Fluxos importantes

### Quick Connect

- UI: [CommandPalette.tsx](src/components/CommandPalette.tsx)
- Abre sessão temporária para `SSH`, `Telnet`, `RDP` e `VNC`
- Não cria host salvo
- Campos sensíveis do Quick Connect usam um controle local de visibilidade (`QuickConnectPasswordInput`) para senhas `SSH`, `RDP`, `VNC` e passphrase de chave privada.

Para `RDP`, o formato suportado é `rdp://usuario@host:porta` e a sessão usa o mesmo fluxo dos hosts persistidos, respeitando o `launchMode` ativo entre launcher nativo e viewer interno experimental.

Para `VNC`, o fluxo reaproveita o bootstrap temporário da sessão gráfica e respeita o cliente preferido configurado no app.

### Sessões em janela separada / terminal do sistema

A configuração `sessionOpenMode` aceita `"tab"` ou `"window"`. O comportamento de `"window"` difere por protocolo:

**SSH e Telnet**

Ao invés de abrir uma `WebviewWindow` com a aplicação React completa, o app detecta o emulador de terminal instalado e lança um processo externo com o comando `ssh` ou `telnet` correto. Isso elimina os problemas anteriores de rota dupla (Dashboard aparecendo no logout) e de sessão reiniciada ao digitar `exit`.

- Módulo Rust: [system_terminal.rs](src-tauri/src/system_terminal.rs)
- Comando Tauri: `ssh_launch_system_terminal`
- Emuladores detectados (Linux): `$TERMINAL` env, `x-terminal-emulator`, `gnome-terminal`, `konsole`, `xfce4-terminal`, `alacritty`, `wezterm`, `kitty`, `xterm`, `uxterm`, `rxvt`
- Emuladores detectados (macOS): `Terminal.app` via AppleScript
- Emuladores detectados (Windows): `wt` (Windows Terminal) ou console novo (`cmd.exe /k`)
- Chaves privadas: decodificadas via `russh_keys`, re-serializadas para o formato nativo OpenSSH (`-----BEGIN OPENSSH PRIVATE KEY-----`) antes de gravar o arquivo temporário — resolve o erro `error in libcrypto: unsupported` de versões mais antigas do cliente OpenSSH
- Alvo: host/usuário validados por `remote_target`; o `ssh` recebe `--` antes do alvo
- Windows: sem `cmd /c start`; usa `cmd.exe` absoluto com `/d /v:on /k !MPCM_CMD!`, `PATH` do processo filho com o diretório do `ssh` resolvido e fallback para execução direta
- Arquivos temporários de chave: Unix: diretório `0700` (`$XDG_RUNTIME_DIR/mpcm-ssh-keys` ou `<data_dir>/mpcm-workspace/ssh-keys`); Windows: `%TEMP%\ssh_vault_keys` (sem modo `0700`); arquivo `0600` criado com `create_new`, removido após 120 s (TTL) e ao encerrar o app. Limitação: um prompt longo antes da autenticação (ex.: confirmação de host key ou senha) pode passar dos 120 s e a autenticação por chave falha. `cleanup_old_temp_keys()` também limpa o legado `/tmp/ssh_vault_keys` no Unix (só legado, nunca escrito)
- Encerramento limpo por `exit` ou `Ctrl+D` emite `disconnected` e fecha a aba ou janela da sessão. Falhas usam `error` e mantêm a tela aberta para permitir reconexão.
- Panes secundários em split fecham individualmente ao encerrar de forma limpa; a sessão principal só fecha quando o pane principal encerra ou quando não há outro pane aplicável.

### Terminal integrado: links e botão direito

- UI: [TerminalPane.tsx](src/components/Terminal/TerminalPane.tsx)
- Links: `@xterm/addon-web-links` detecta URLs; o handler customizado chama `openUrl` de `@tauri-apps/plugin-opener`, evitando dependência de `window.open` dentro do WebView.
- Preferência: `terminal.rightClickBehavior` aceita `"contextMenu"` ou `"copyPaste"`.
- Modo `"contextMenu"` preserva o menu nativo/contextual do WebView.
- Modo `"copyPaste"` (comportamento PuTTY):
  - `onSelectionChange` do xterm copia automaticamente qualquer seleção para o clipboard sem precisar de clique direito. O handler lê `rightClickBehaviorRef.current` para responder a mudanças de setting sem remontar o terminal.
  - Clique direito sempre cola o clipboard na sessão, usando `xterm.paste(text)` em vez de chamar `ssh_send_input`/`telnet_send_input` diretamente.
  - `xterm.paste()` respeita o estado interno de bracketed paste do xterm: quando o editor remoto (`vim`, `nano`, etc.) ativou bracketed paste mode via `\e[?2004h`, o texto é automaticamente envolvido em `\e[200~...\e[201~` antes de chegar ao backend, impedindo que linhas coladas se misturem com o conteúdo existente.
- Clipboard nativo: [app_clipboard.rs](src-tauri/src/app_clipboard.rs) expõe `terminal_clipboard_write` e `terminal_clipboard_read`. No Linux tenta `wl-copy`/`wl-paste`, `xclip` ou `xsel`; no macOS usa `pbcopy`/`pbpaste`; no Windows usa PowerShell `Set-Clipboard`/`Get-Clipboard`.
- Segurança de lifecycle: operações nativas de clipboard rodam em `spawn_blocking`; escrita não espera indefinidamente por utilitários como `wl-copy`, que podem permanecer vivos para servir o clipboard.

#### Split panes e SFTP embutido

- Página: [TerminalPage.tsx](src/pages/TerminalPage.tsx)
- Painel SFTP: [SftpPage.tsx](src/pages/SftpPage.tsx)
- A divisão de panes de terminal usa pesos locais (`paneWeights`) calculados pela página e pode ser ajustada por pointer drag no divisor.
- A divisão terminal/SFTP usa percentual local (`sftpPanelPercent`) e mantém mínimo visual para o painel SFTP.
- O modo `ssh.sftpOpenMode = "sameTab"` abre o SFTP ao lado do terminal; `ssh.sftpOpenMode = "newTab"` mantém o comportamento antigo de criar uma aba SFTP dedicada.
- O estado desse comportamento é normalizado em [inputSanitizers.ts](src/lib/inputSanitizers.ts), persistido em [settings.ts](src/store/settings.ts) e incluído no estado portátil via [portableState.ts](src/lib/portableState.ts).

**RDP e VNC**

Continuam usando `WebviewWindow` com a rota dedicada da sessão e o mecanismo de bootstrap por `quickConnectBootstrapId`.

- Configuração em [Settings.tsx](src/pages/Settings.tsx)
- Lançamento e bootstrap em [sessionLauncher.ts](src/lib/sessionLauncher.ts) e [windowMode.ts](src/lib/windowMode.ts)

### Sessões RDP nativas

- Página: [RdpPage.tsx](src/pages/RdpPage.tsx)
- Backend: [rdp.rs](src-tauri/src/rdp.rs)
- Linux:
  `auto`, `xfreerdp`, `wlfreerdp`, `remmina` e `krdc`
- Windows:
  `mstsc`, com a senha gravada como credencial genérica `TERMSRV/<host>[:porta]` (keyring/`CredWriteW`)
- macOS e outros ambientes:
  abertura do arquivo `.rdp` no app associado do sistema

#### Matriz de preferências visuais RDP

- `wallpaper`
  Melhor com `xfreerdp` e `wlfreerdp`; também é serializado no `.rdp` temporário para clientes externos que respeitem esse atributo.
- `fullWindowDrag`
  Melhor com `xfreerdp` e `wlfreerdp`; também é serializado no `.rdp` temporário.
- `menuAnimations`
  Melhor com `xfreerdp` e `wlfreerdp`; também é serializado no `.rdp` temporário.
- `theming`
  Melhor com `xfreerdp` e `wlfreerdp`; também é serializado no `.rdp` temporário.
- `cursorSettings`
  Melhor com `xfreerdp` e `wlfreerdp`; também é serializado no `.rdp` temporário.
- `fontSmoothing`
  Melhor com `xfreerdp` e `wlfreerdp`; também é serializado no `.rdp` temporário.
- `desktopComposition`
  Melhor com `xfreerdp` e `wlfreerdp`; também é serializado no `.rdp` temporário.
- `cursorShadow`
  No estado atual, tratado como `somente viewer interno`. Ainda não há mapeamento externo confiável no backend.

Regras práticas:

- `xfreerdp` e `wlfreerdp`
  Recebem flags explícitas de linha de comando e são os clientes externos com melhor aderência a essas preferências.
- `mstsc`, `Remmina`, `KRDC` e abertura do `.rdp` no app associado
  Podem aproveitar parte das preferências serializadas no arquivo `.rdp`, mas o comportamento depende do cliente e da plataforma.

#### Checklist de fechamento do RDP

- [x] Definir o destino de `cursorShadow`
  Tratado oficialmente como `somente viewer interno`. A UI já sinaliza essa limitação e o backend nativo não tenta mapear essa preferência para launchers externos.
- [ ] Validar a matriz de suporte em clientes reais
  Confirmar comportamento prático em `xfreerdp`, `wlfreerdp`, `mstsc`, `Remmina` e `KRDC` para fullscreen, resolução, clipboard, áudio e preferências visuais. Este item ainda depende de ambientes com esses clientes instalados.
- [x] Decidir o status de produto do viewer interno
  O viewer interno permanece experimental. O caminho oficial do produto continua sendo o launcher nativo por plataforma.
- [x] Fechar distribuição/empacotamento do viewer interno
  O viewer interno agora pode ser empacotado como recurso do app compilado para a plataforma atual. Mesmo assim, ele continua classificado como experimental e o launcher nativo segue como caminho oficial recomendado.
- [x] Ampliar cobertura de testes do backend RDP
  O backend agora tem builders testáveis para argumentos do FreeRDP e serialização do arquivo `.rdp`, com testes unitários cobrindo display, áudio, preferências visuais, preview sanitizado e clamps de dimensão.
- [x] Consolidar documentação final para usuário e manutenção
  A matriz de compatibilidade e a política do viewer interno foram consolidadas nesta referência técnica, no README e na UI de configurações.

### Sessões VNC nativas

- Página: [VncPage.tsx](src/pages/VncPage.tsx)
- Backend: [vnc.rs](src-tauri/src/vnc.rs)
- Linux:
  `auto`, `TigerVNC`, `Remmina`, `KRDC`, `Vinagre` e `system`
- Windows:
  abertura do esquema `vnc://` via opener (`ShellExecute`), sem passar por `cmd.exe`
- Host validado por `remote_target::validate_host` antes de montar a URI/argumentos
- macOS:
  abertura via `open vnc://...`

#### Matriz de preferências visuais VNC

- `fullscreen`
  Melhor com `TigerVNC`; nos demais clientes o app trata como melhor esforço ou apenas delega para o launcher externo.
- `viewOnly`
  Melhor com `TigerVNC`; nos demais clientes o comportamento depende do suporte do aplicativo externo.

Regras práticas atuais:

- `TigerVNC`, `Remmina`, `KRDC` e `Vinagre`
  Quando iniciados diretamente como processo filho do app, permitem monitoramento de ciclo de vida e tentativa de encerramento a partir da UI.
- `system` no Linux, associação no Windows e `open` no macOS
  Funcionam como launcher externo. O app consegue disparar o cliente, mas não consegue confirmar com segurança quando ele foi fechado nem encerrá-lo por você.
- `password`
  No estado atual, a senha VNC permanece como contexto local no app. Ela não é injetada automaticamente na maioria dos clientes externos, então o prompt de autenticação ainda pode reaparecer.
- `fullscreen` e `view-only`
  Têm melhor aderência no `TigerVNC`. Nos demais clientes, dependem do suporte e do comportamento do aplicativo externo.

#### Checklist de fechamento do VNC

- [x] Diferenciar processo gerenciado de launcher externo
  O contrato de sessão agora informa explicitamente quando o app consegue monitorar ou encerrar o cliente.
- [x] Expor a aderência das preferências visuais na UI
  A página VNC agora mostra o nível de suporte esperado para `fullscreen` e `view-only` conforme o cliente efetivamente usado.
- [x] Ampliar cobertura de testes do backend VNC
  O backend agora tem builders testáveis para argumentos e URIs de cada cliente, além de testes unitários cobrindo suporte por cliente e preview de comando.
- [ ] Validar a matriz em clientes reais
  Ainda falta confirmar em ambiente real o comportamento prático de `TigerVNC`, `Remmina`, `KRDC`, `Vinagre` e launchers associados do sistema.

### Health check e fingerprints

- Página: [Health.tsx](src/pages/Health.tsx)
- Backend: [ssh.rs](src-tauri/src/ssh.rs)
- Escopo atual: somente hosts `SSH`
- O inventário é persistido em `known_hosts.json` dentro do diretório de dados do app
- A UI permite criar, editar e excluir entradas manualmente
- Entradas órfãs, que já não correspondem a hosts cadastrados, são destacadas para revisão/limpeza
- O health check continua comparando a fingerprint lida no host com a fingerprint armazenada localmente

### Edição em massa de hosts

- Página: [Dashboard.tsx](src/pages/Dashboard.tsx)
- Escopo atual:
  - credencial
  - grupo hierárquico
  - tags (`replace`, `add`, `remove`)

### Dashboard

- Página: [Dashboard.tsx](src/pages/Dashboard.tsx)
- Preferência persistida: `settings.dashboard.cardMode`
- Modos:
  - `full`: card completo atual, com metadados e ações principais
  - `compact`: card reduzido com nome do host, ação de conectar e menu de opções
- Os cards mantêm largura fixa por modo e o grid muda a quantidade de colunas conforme o redimensionamento da janela.
- O estado do modo de card fica em `AppSettings.dashboard`, não no `uiStore`, para participar de sync, backup e restore.
- Badges de protocolo usam estilo consistente entre `SSH`, `Telnet`, `RDP` e `VNC`.

### Editor de hosts e credenciais

- Editor: [HostEditor.tsx](src/pages/HostEditor.tsx)
- Formulário reutilizável: [CredentialForm.tsx](src/components/CredentialForm.tsx)
- Rotas dedicadas: [CredentialEditor.tsx](src/pages/CredentialEditor.tsx) e [Credentials.tsx](src/pages/Credentials.tsx)
- O editor de host mantém o formulário em estado local enquanto abre o gerenciamento de credenciais em um modal sobreposto.
- No modal, é possível listar, criar, editar, selecionar e remover credenciais sem navegar para fora da criação/edição do host.
- Ao salvar uma credencial pelo modal, o host seleciona automaticamente a credencial quando ela é compatível com o protocolo atual; para `RDP` e `VNC`, apenas credenciais de senha são selecionáveis.
- As rotas `/credentials/new` e `/credentials/:id` usam o mesmo `CredentialForm`, mantendo validação e persistência em um único ponto.
- Campos `type="password"` que usam o componente compartilhado [Input.tsx](src/components/ui/Input.tsx) recebem automaticamente o botão de visibilidade com ícone de olho. Isso cobre credenciais, passphrases de chaves SSH, senha de deploy, copy-id e confirmação de senha mestra.

### Grupos hierárquicos

- Página: [Groups.tsx](src/pages/Groups.tsx)
- Filtro no dashboard: [Dashboard.tsx](src/pages/Dashboard.tsx)
- Utilitários: [groups.ts](src/lib/groups.ts)
- Modelo atual:
  grupos e subgrupos são representados como caminhos, por exemplo `Produção/Web/API`
- Comportamentos suportados:
  criação de grupos raiz e subgrupos, rename em cascata de um ramo inteiro, exclusão de um grupo pai junto com seus descendentes e filtro do dashboard com herança para filhos
- UI do dashboard:
  a faixa principal mostra apenas grupos raiz para economizar espaço; subgrupos aparecem em menus flutuantes no hover/foco do grupo pai e podem abrir submenus recursivos
- Ergonomia do hover:
  o fechamento dos menus de subgrupo usa atraso cancelável para permitir mover o ponteiro do grupo pai até o submenu sem ocultar a lista imediatamente
- Compatibilidade:
  grupos simples legados continuam válidos e são tratados como nós de primeiro nível

### Importação de `~/.ssh/config`

- UI: [SshConfigImportModal.tsx](src/components/SshConfigImportModal.tsx)
- Parser/probe: [sshConfigImport.ts](src/lib/sshConfigImport.ts) e [ssh_config.rs](src-tauri/src/ssh_config.rs)

### Importação em massa por CSV

- UI: [CsvImportPage.tsx](src/pages/CsvImportPage.tsx)
- Entrada principal: [NewConnectionSplitButton.tsx](src/components/NewConnectionSplitButton.tsx)
- Parser e plano de aplicação: [csvHostImport.ts](src/lib/csvHostImport.ts)

Fluxo atual:

- o CTA principal `+ Nova Conexão` continua abrindo `/hosts/new`
- o menu secundário expõe `Importar via CSV` e `Importar ~/.ssh/config`
- a tela CSV permite salvar template vazio, salvar exemplo preenchido e importar um arquivo
- o preview classifica linhas como `new`, `matched` ou `invalid`
- o usuário escolhe entre `add` e `merge` antes de aplicar

Regras da importação CSV:

- obrigatórios: `label`, `protocol`, `host`
- opcionais: `id`, `port`, `username`, `authMethod`, `group`, `tags`, `notes`, `color`, `keepAliveInterval`, `connectionTimeout`, `sshCompatPreset`
- `tags` aceitam `;` ou `,`
- defaults de porta: `22` para `ssh`, `23` para `telnet`, `3389` para `rdp`
- defaults de `authMethod`: `agent` para `ssh`, `password` para `telnet` e `rdp`
- matching de atualização:
  - primeiro por `id`, quando informado
  - depois por `protocol + host + port + username`
- segredos não entram no CSV v1:
  - senha
  - chave privada
  - passphrase
  - TOTP

### Auto-sync

- Hook: [useAutoSync.ts](src/hooks/useAutoSync.ts)
- UI: [Sync.tsx](src/pages/Sync.tsx)
- Memória de sessão da senha mestra: [masterPasswordSession.ts](src/lib/masterPasswordSession.ts)
- Roda apenas na janela `main` e espera as stores terminarem de carregar (sem `loadError`)
- Dispara push periódico com base nas settings atuais, mas somente depois de existir `lastSyncAt`
- Antes de enviar, lê o remoto: se o `syncedAt` difere do `lastSeen` o auto-sync pausa em vez de sobrescrever; se o hash de conteúdo local é igual ao do `lastSeen`, não envia. O motivo da pausa é exibido em [Sync.tsx](src/pages/Sync.tsx) (`useAutoSyncPauseStore`)
- O auto-sync recusa push com vault local vazio e recria o remoto quando ele não existe mais.
- Se `lastSyncAt` está vazio, o hook não faz push automático. Isso protege instalações novas contra sobrescrever um remoto existente com estado local vazio.
- Se não há senha mestra configurada, o auto-sync fica bloqueado e a UI mostra o aviso correspondente.
- Se `security.syncCredentials` está ativo, o auto-sync exige uma senha mestra já informada no sync manual da sessão atual para cifrar `encryptedSecrets`; sem ela, o disparo é ignorado e o usuário é notificado.

### Localização

- Configuração persistida: `settings.locale`
- Catálogos: [src/locales/pt-BR/translation.json](src/locales/pt-BR/translation.json) e [src/locales/en-US/translation.json](src/locales/en-US/translation.json)
- Inicialização: [settings.ts](src/store/settings.ts) aplica `i18n.changeLanguage` ao carregar settings do banco ou ao cair no default.
- Mutação: `setLocale`, `replaceSettings` e `resetSettings` também chamam `i18n.changeLanguage`, mantendo a UI sincronizada com settings importadas/restauradas.
- Áreas auditadas e alinhadas ao catálogo: loading inicial, terminal, SFTP, diálogo de fingerprint, sync automático, providers de sync, backup, launcher de sessão, editor de host e placeholder de S3.
- A tela `Operations` ainda mantém um dicionário PT/EN local no componente, mas escolhe o bloco correto a partir do locale atual.

## 12. Cliente RDP interno

O cliente RDP interno pode ser acionado pelo app principal como alternativa ao launcher nativo. O código fica em [clients/internal-rdp-client/README.md](clients/internal-rdp-client/README.md) como projeto Rust separado, permitindo evolução técnica contínua sem impacto no restante da aplicação.

Decisão atual de produto:

- o launcher RDP nativo continua sendo o caminho oficial recomendado
- o viewer interno é uma alternativa suportada, empacotável junto com o app
- o binário do protótipo pode ser incluído no app compilado por meio do empacotamento de recursos do Tauri
- o app principal pode abrir esse viewer quando `launchMode = internalExperimental`

Estado atual desse laboratório:

- conexão real com servidor RDP usando `IronRDP`
- autenticação com usuário e senha; o launcher entrega a senha por `--password-stdin` (`--password` no argv é só para debug manual)
- limitação: o viewer interno experimental não valida o certificado TLS do servidor (aceita qualquer certificado, sem pin por host); `certificateMode` não se aplica a ele
- sem SHA1 na negociação TLS; `KeyLogFile` (`SSLKEYLOGFILE`) só em builds de debug
- em desenvolvimento, `npm run rdp:prepare-bundle` gera o binário empacotado em `src-tauri/resources/internal-rdp-client` (o `tauri build` já executa)
- viewer local em janela nativa com `winit` e renderização `wgpu`
- screenshot remoto em `.png`
- input de teclado e mouse, com encaminhamento imediato ao worker de rede
- scroll vertical e horizontal
- input é encaminhado diretamente ao worker de rede; no Windows, o cursor nativo permanece visível enquanto o desenho do ponteiro remoto não é implementado
- redraw parcial e tuning de fluidez no loop de render
- parâmetros de resolução, profundidade de cor e compressão no CLI
- suporte a múltiplos monitores (multimon)

### Suporte a múltiplos monitores

O servidor recebe o layout de monitores via `--monitor left:top:width:height[:primary]` e renderiza um único desktop em bounding box cobrindo todos os monitores. O viewer fatia esse buffer por monitor, usando `ViewerBuffer::slice` para extrair as linhas de cada tela.

#### Modo janela com multimon

O viewer cria uma única janela no tamanho configurado pelo app (ou no tamanho do bounding box se não houver override). O mouse funciona imediatamente ao passar por cima, sem necessidade de clicar. A janela mostra o desktop completo; as coordenadas de mouse são mapeadas de volta para o espaço global do bounding box usando `normalize_mouse_position` com o offset de cada monitor.

#### Modo fullscreen com multimon

O viewer cria uma janela por monitor, cada uma no tamanho exato do respectivo monitor. As janelas recebem títulos com número do monitor e resolução para facilitar identificação.

- **Windows**: `set_position()` e `topmost()` são chamados após a criação de cada janela, posicionando-as automaticamente sobre os monitores físicos correspondentes.
- **Linux/Wayland**: o protocolo `xdg_toplevel` não suporta posicionamento explícito de janela; o compositor posiciona as janelas à sua escolha. O usuário precisa arrastar cada janela para o monitor correto manualmente.

#### Estado de mouse por janela

Cada janela mantém seu próprio `MouseInputState`, eliminando o problema de oscilação de cursor entre janelas sobrepostas que ocorria com estado compartilhado. No modo fullscreen, as janelas estão em monitores físicos separados, então não há sobreposição e o input de cada janela é processado independentemente.

#### Diagnóstico

O stderr do viewer é redirecionado para `ssh_vault_viewer.log` no diretório de logs configurado pela aplicação, em modo append. O viewer imprime no stderr:

- tamanho do desktop e número de monitores
- layout de cada monitor (posição, dimensões, primary)
- confirmação de criação de cada janela

Separação interna atual do protótipo:

- `mvp_runtime`
  conexão, handshake, perfil de sessão, loop ativo e resumo de regiões alteradas
- `viewer_winit_input`
  tradução de input local do `winit` para eventos FastPath; `normalize_mouse_position` escala coordenadas de display para buffer e aplica offset global de monitor. Inclui o scan code da tecla adicional ABNT/ISO.
- `rdp_worker`
  worker dedicado para rede RDP, que recebe input sem esperar o próximo tick de render e publica frames e métricas para a UI.
- `viewer_metrics`
  coleta tempos e contadores de rede, processamento RDP, decode, conversão e apresentação; o viewer registra o resumo em `[viewer][metrics]` ao encerrar.
- `viewer_gpu`, `viewer_winit` e `viewer_winit_multimon`
  pipeline único de apresentação `winit`/`wgpu`; `run_single_window` para janela única e `run_multi_window` para fullscreen multimon
- `bin/screenshot_mvp`
  composição do fluxo de captura

Essa separação mantém um contrato claro entre o viewer experimental e o app. O viewer já é acionado pelo backend Tauri e pode ser incluído como recurso empacotado; a integração permanece experimental e sujeita às limitações funcionais descritas acima.

## 13. Empacotamento Linux

O pacote Linux principal é gerado pelo Tauri como `AppImage`. O workflow também produz, desde a 0.4.9, um `-standalone-linux.tar.gz` para cenários em que o WebKit empacotado pelo AppImage não é compatível com o stack EGL/Mesa do sistema.

- `libwebkit2gtk-4.1.so.0`
- `libjavascriptcoregtk-4.1.so.0`
- `libgtk-3.so.0`
- `libsoup-3.0.so.0`
- `libsecret-1.so.0`
- dependências auxiliares de GTK, X11, Wayland, GStreamer, Pango, Cairo e GDK Pixbuf

O AppImage inclui o runtime gráfico principal; ainda precisa de suporte básico ao formato AppImage, ambiente gráfico funcional, `dbus` e `glibc` compatível com a máquina de build. O tarball standalone, em contraste, usa WebKit/GTK fornecidos pela distribuição e é indicado como alternativa quando o AppImage falhar na inicialização gráfica.

Requisito mínimo para executar o `AppImage` em Debian, Ubuntu, Zorin OS e derivados:

```bash
sudo apt install libfuse2
```

Em bases mais novas que usam o pacote com ABI `t64`:

```bash
sudo apt install libfuse2t64
```

Requisito mínimo para executar o `AppImage` em Arch Linux, Manjaro, EndeavourOS e derivados:

```bash
sudo pacman -S --needed fuse2
```

Dependências opcionais para integrações que chamam programas externos:

Debian, Ubuntu, Zorin OS e derivados:

```bash
sudo apt install openssh-client telnet xdg-utils gnome-keyring freerdp3-x11 remmina krdc tigervnc-viewer vinagre wl-clipboard xclip xsel
```

Arch Linux, Manjaro, EndeavourOS e derivados:

```bash
sudo pacman -S --needed openssh inetutils xdg-utils gnome-keyring freerdp remmina krdc tigervnc wl-clipboard xclip xsel
```

Se o binário cru `src-tauri/target/release/ssh-vault` for executado fora do `AppImage`, as bibliotecas dinâmicas do Tauri/WebKit precisam estar instaladas no host.

Debian, Ubuntu, Zorin OS e derivados:

```bash
sudo apt install libwebkit2gtk-4.1-0 libjavascriptcoregtk-4.1-0 libgtk-3-0 libsoup-3.0-0 libsecret-1-0
```

Arch Linux, Manjaro, EndeavourOS e derivados:

```bash
sudo pacman -S --needed webkit2gtk-4.1 gtk3 libsoup3 libsecret
```

Dependências de build documentadas para Debian, Ubuntu, Zorin OS e derivados:

```bash
sudo apt install libgtk-3-dev libglib2.0-dev pkg-config libsoup-3.0-dev libjavascriptcoregtk-4.1-0 libjavascriptcoregtk-4.1-dev gir1.2-javascriptcoregtk-4.1 libwebkit2gtk-4.1-dev build-essential curl wget libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

Dependências de build documentadas para Arch Linux, Manjaro, EndeavourOS e derivados:

```bash
sudo pacman -S --needed nodejs npm rust base-devel pkgconf curl wget file openssl appmenu-gtk-module gtk3 libappindicator-gtk3 librsvg webkit2gtk-4.1 xdotool
```

O viewer RDP interno empacotado em `src-tauri/resources/internal-rdp-client/viewer_mvp` tem dependências dinâmicas mínimas no Linux (`libgcc_s`, `libm`, `libc` e o loader ELF), então não adiciona uma cadeia gráfica externa além do que o app Tauri já carrega.

## 14. Distribuição e CI (GitHub Actions)

Workflow: [.github/workflows/build.yml](.github/workflows/build.yml)

### Gatilhos

- `push` de tag `v*` — compila as três plataformas e publica uma GitHub Release com os artefatos.
- `workflow_dispatch` — execução manual pela aba *Actions*; compila e sobe artefatos, sem criar Release.

### Matriz de build

Os três runners rodam em paralelo:

| Runner | Plataforma |
| --- | --- |
| `ubuntu-22.04` | Linux |
| `windows-latest` | Windows |
| `macos-latest` | macOS |

No Linux a compilação usa `NO_STRIP=1 APPIMAGE_EXTRACT_AND_RUN=1 npm run tauri build` e instala as dependências nativas (`libwebkit2gtk-4.1-dev`, `libgtk-3-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `patchelf`). Assinatura de updater via segredos `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`.

### Artefatos por plataforma

| Plataforma | Formatos | Origem |
| --- | --- | --- |
| Linux | `.deb`, `.rpm`, `.AppImage`, `-standalone-linux.tar.gz` | bundles do Tauri e `src-tauri/target/release/` |
| Windows | `.msi`, `-setup.exe` (NSIS), `-standalone.exe` | `bundle/msi/`, `bundle/nsis/` e o binário cru `src-tauri/target/release/` |
| macOS | `.dmg`, `.app` | `src-tauri/target/release/bundle/{dmg,macos}/` |

### Executável standalone do Windows

O passo *Prepare standalone executable (Windows)* copia o binário cru `src-tauri/target/release/ssh-vault.exe` (nome vindo do `[package] name` em `Cargo.toml`) para `MPCM-Workspace_<versão>_x64-standalone.exe`, lendo a versão do `package.json` via PowerShell. Esse arquivo entra no upload de artefatos e, em builds de tag, na Release.

Diferença em relação aos instaladores: o standalone depende do **WebView2 Runtime** já instalado no host (padrão no Windows 10/11 atualizados). Os instaladores `.msi` e `-setup.exe` usam `webviewInstallMode: offlineInstaller` no [tauri.conf.json](src-tauri/tauri.conf.json), embutindo o runtime offline. Não existe `.exe` único com o WebView2 embarcado; a única forma autossuficiente seria distribuir o *fixed version runtime* numa pasta ao lado do binário.

### Tarball standalone do Linux

O passo *Prepare Linux standalone (tarball)* extrai o `.deb` gerado pelo Tauri, preserva a árvore com binário e recursos, adiciona o launcher `MPCM-Workspace` e publica `MPCM-Workspace_<versão>_amd64-standalone-linux.tar.gz`. Diferente do AppImage, ele não carrega WebKit/GTK próprios: depende dos pacotes da distribuição descritos em [Empacotamento Linux](#13-empacotamento-linux).

### Release

O job `release` roda apenas para tags `v*` (`if: startsWith(github.ref, 'refs/tags/v')`), baixa os artefatos das três plataformas e publica via `softprops/action-gh-release@v2` com `generate_release_notes: true`.

**Retenção:** após publicar, o passo *Prune old releases* usa `gh release list` ordenado por data e mantém apenas as **2 releases mais recentes**; as anteriores são apagadas com `gh release delete --cleanup-tag` (remove release e tag no GitHub). A poda só afeta o GitHub — tags no remote `origin` (Gitea) não são tocadas.

### Aviso de nova versão no app

Módulo [src-tauri/src/updates.rs](src-tauri/src/updates.rs) expõe o comando `check_for_updates`, que consulta `https://api.github.com/repos/FernandoRD/MPCM_Workspace/releases/latest` via `reqwest` (a checagem precisa rodar no backend porque o CSP do webview bloqueia `connect-src` externo). O comando compara `tag_name` com `CARGO_PKG_VERSION` (`is_newer`, comparação numérica `MAJOR.MINOR.PATCH`) e retorna `UpdateInfo` (camelCase) com `updateAvailable`, `releaseUrl`, etc.

No frontend, [src/components/UpdateBanner.tsx](src/components/UpdateBanner.tsx) chama o comando uma vez na montagem e, havendo versão nova, mostra um cartão discreto no canto inferior direito (estado em [src/store/updateStore.ts](src/store/updateStore.ts)). O banner é renderizado pelo [AppLayout](src/components/Layout/AppLayout.tsx) apenas na janela principal (`!standalone`); falhas de rede são silenciosas e a dispensa vale por sessão.

## 15. Versionamento

Arquivos principais:

- [package.json](package.json)
- [scripts/sync-version.mjs](scripts/sync-version.mjs)
- [src-tauri/tauri.conf.json](src-tauri/tauri.conf.json)
- [src/lib/appInfo.ts](src/lib/appInfo.ts)

Estado atual:

- versão de referência atual do app: `0.5.4`
- `package.json` é a fonte principal da versão do app
- `tauri.conf.json` lê a versão a partir de `../package.json`
- o frontend lê a versão a partir de `package.json` via `appInfo.ts`
- `Cargo.toml`, `Cargo.lock` e `package-lock.json` continuam precisando de sincronização física no repositório

Fluxo recomendado para bump de versão:

1. Atualizar `version` em [package.json](package.json).
2. Rodar `npm run version:sync`.
3. Validar com `npm run build`.

O script [sync-version.mjs](scripts/sync-version.mjs) hoje sincroniza:

- [package-lock.json](package-lock.json)
- [src-tauri/Cargo.toml](src-tauri/Cargo.toml)
- [src-tauri/Cargo.lock](src-tauri/Cargo.lock)

---

Se este documento voltar a divergir do código, priorize sempre:

1. [App.tsx](src/App.tsx)
2. [index.ts](src/types/index.ts)
3. [lib.rs](src-tauri/src/lib.rs)
4. [sync.ts](src/lib/sync.ts)
5. [backup.ts](src/lib/backup.ts)
