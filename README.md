# MPCM Workspace

MPCM Workspace é um `Multi-Protocol Connection Manager` local-first para organizar conexões remotas e operar infraestrutura a partir de um único workspace.

Stack principal: `Tauri 2` + `Rust` + `React 19` + `TypeScript` + `Zustand` + `Tailwind CSS`.

## Versão atual

`0.5.4`

## Novidades da 0.5.4

- O host passa por uma lista de caracteres permitidos e o usuário por uma lista de proibidos (no RDP o usuário aceita espaço e `\`) (`remote_target` no backend, `isValidHost`/`isValidUsername` no frontend) antes de virarem argumentos de processo no terminal do sistema, VNC e RDP; o editor de host e o import CSV aplicam a mesma regra
- SSH, SFTP, túneis e `ssh_copy_id` exigem host key conhecida: hosts novos ou alterados pedem confirmação na UI antes de conectar
- O terminal do sistema usa `--` antes do alvo, chave temporária em diretório privado (`0700` em Unix) e, no Windows, não depende mais de `cmd /c start`
- RDP não passa mais a senha pelo argv (stdin no FreeRDP e no viewer interno; credencial `TERMSRV` no Windows); o padrão de certificado passou a confiar no primeiro uso ("Verificar certificado (confiar no primeiro uso)"; vale para FreeRDP e mstsc; o viewer interno experimental não valida certificado)
- Sync mais seguro: `pull` não altera o destino de sync nem o modo de certificado RDP, o auto-sync só envia quando o conteúdo muda e uma trava única impede push/pull/restore/CSV simultâneos
- Falha ao carregar o estado local bloqueia gravações sensíveis e mostra um banner com "Tentar recarregar" e "Redefinir configurações"
- Chave errada no `vault.db` não apaga mais o banco: os arquivos são renomeados para `.unreadable-<ts>`
- Em desenvolvimento, o binário empacotado do viewer RDP interno precisa de `npm run rdp:prepare-bundle` (o `tauri build` já executa esse passo)

## Novidades da 0.5.3

- Sync e backup passaram a projetar credenciais por uma lista positiva de metadados permitidos antes da exportação
- Campos legados como `privateKeyContent`, `passphrase` e `publicKeyContent` não vazam mais para a área em texto claro do payload portátil
- A validação de entrada continua bloqueando segredos em texto claro; backups ou payloads de sync produzidos com o defeito devem ser gerados novamente após a atualização

## Novidades da 0.5.1

- O viewer RDP interno passou a entregar eventos de teclado e mouse diretamente ao worker de rede, reduzindo filas de input no Windows
- Movimento bruto do dispositivo deixou de duplicar pacotes de mouse no Windows; o viewer usa as coordenadas absolutas de `CursorMoved`
- Teclados ABNT/ISO agora mapeiam a tecla adicional de barra invertida (`IntlBackslash`) para o scan code RDP correto
- Enquanto o viewer ainda não desenha o formato do ponteiro remoto, o cursor nativo permanece visível no Windows

## Novidades da 0.5.0

- O viewer RDP interno passou a usar `winit` + `wgpu`, com upload incremental das regiões alteradas do framebuffer para a GPU
- O modo fullscreen com múltiplos monitores mantém uma surface e textura por monitor; o modo janela continua exibindo o desktop virtual completo
- O cliente RDP ganhou worker de rede dedicado e métricas de leitura, processamento, decodificação, conversão e apresentação
- O viewer interno continua experimental; o launcher nativo permanece o caminho recomendado para RDP

## Novidades da 0.4.10

- Sync, restore, importação CSV e importação de `~/.ssh/config` agora validam o estado portátil e aplicam hosts, credenciais, chaves SSH e settings em uma única transação SQLite
- Dados externos passam por validação estrutural, com limites de tamanho/profundidade, rejeição de segredos em texto claro e proteção contra chaves de prototype pollution
- SFTP e jump hosts passaram a exigir confirmação explícita de fingerprints desconhecidas antes de persistir confiança; divergências continuam bloqueadas
- O lançamento no terminal do macOS passou a aplicar quoting POSIX em todos os argumentos e escape próprio para AppleScript

## Novidades da 0.4.9

- Abas abertas de hosts persistidos são restauradas ao reabrir o app, sempre desconectadas e exigindo reconexão explícita
- Reconexão de sessões passou a manter a aba ativa e evita tentativas duplicadas de conexão; o terminal também ignora redimensionamentos inválidos antes da conexão
- A pipeline dessa release passou a validar TypeScript, testes frontend, formatação, Clippy e testes Rust antes dos builds de distribuição
- Releases Linux incluem o arquivo `-standalone-linux.tar.gz`, que usa WebKit/GTK do sistema e serve como alternativa ao AppImage em ambientes com incompatibilidade de EGL/WebKit
- A publicação de releases passou a anexar somente os instaladores e executáveis standalone esperados, sem expor o binário interno do viewer RDP

## Novidades da 0.4.8

- Aviso discreto de nova versão: ao abrir a janela principal, o app consulta a última release no GitHub e mostra um cartão no canto inferior direito quando há atualização disponível
- Distribuição automatizada via GitHub Actions: push de tag `v*` compila Linux, Windows e macOS e publica a release com todos os artefatos
- Windows passou a ter três formatos: instalador `.msi`, instalador `-setup.exe` (NSIS) e executável `-standalone.exe`
- O GitHub mantém apenas as duas releases mais recentes; as anteriores são removidas junto com suas tags

## Novidades da 0.4.7

- No modo copiar/colar rápido, a seleção de texto no terminal copia automaticamente para o clipboard (comportamento PuTTY), sem precisar do clique direito para copiar
- Clique direito em modo copiar/colar rápido sempre cola o clipboard na sessão, sem mais verificar se há seleção
- Colagem de texto com múltiplas linhas em editores remotos (`nano`, `vim`, etc.) passou a usar `xterm.paste()` com suporte a bracketed paste, impedindo que as linhas coladas se misturem com o conteúdo existente no editor

## Novidades da 0.4.6

- Campos de senha baseados no componente `Input` agora exibem um botão de visibilidade com ícone de olho, cobrindo credenciais, chaves SSH, senha de deploy, copy-id e confirmação de senha mestra
- `Quick Connect` ganhou o mesmo controle de visibilidade para senhas `SSH`, `RDP`, `VNC` e passphrase de chave privada
- O botão de visibilidade preserva o foco do campo e alterna corretamente entre senha oculta e texto visível

## Novidades da 0.4.5

- Sincronização remota agora propaga remoções de hosts usando tombstones (`deletedHosts`), evitando que hosts apagados voltem ao importar/mesclar de outro dispositivo
- Push manual passa a inferir remoções quando o host existe no remoto mas já não existe localmente, ajudando a limpar registros apagados antes desta correção
- Links detectados no terminal `SSH`/`Telnet` agora abrem pelo plugin `opener` do Tauri, em vez de depender do comportamento padrão do WebView
- Configurações de terminal ganharam escolha para o botão direito: manter o menu de contexto ou usar copiar/colar rápido
- No modo copiar/colar rápido, clique direito copia a seleção; sem seleção, tenta colar o clipboard na sessão usando clipboard nativo com fallback do WebView

## Novidades da 0.4.4

- Sessões `SSH` e `Telnet` ganharam botão de reconectar na tela do terminal, mantendo a aba aberta em falhas para permitir nova tentativa
- Encerramento limpo de terminal por `exit` ou `Ctrl+D` volta a fechar a aba/janela da sessão; em splits, panes secundários fecham individualmente
- O botão `Abrir SFTP` em uma sessão `SSH` pode abrir o SFTP lado a lado na mesma aba, com alternativa configurável para abrir em nova aba
- Divisões entre terminais e entre terminal/SFTP agora são redimensionáveis arrastando a região de divisão
- Dashboard ganhou modo de cards `completo` ou `compacto`, com escolha persistida nas configurações e cards de tamanho fixo em grid responsivo
- Configurações portáveis foram ampliadas para sincronizar/restaurar preferências de dashboard e comportamento de abertura do SFTP
- Auditoria de localização corrigiu textos visíveis que ainda estavam fora do i18n em terminal, SFTP, backup, sync, notificações e estado inicial da aplicação

## Novidades da 0.4.3

- Menus de subgrupos no dashboard agora fecham com atraso breve no hover, facilitando mover o mouse do grupo pai até um subgrupo sem a lista sumir
- Tela `Logs` ganhou filtros de visualização por texto, nível (`error`, `warn`, `info`, `debug`, `trace`) e opção de diferenciar maiúsculas/minúsculas, com contador de linhas filtradas
- A criação/edição de host agora abre o gerenciamento de credenciais em modal sobre a própria tela, evitando perder o formulário do host ao criar, editar, selecionar ou remover credenciais
- O formulário de credencial foi extraído para um componente reutilizável e continua alimentando tanto a rota dedicada de credenciais quanto o novo modal no editor de host

## Novidades da 0.4.2

- Filtros de grupos do dashboard ficaram mais compactos: a faixa principal mostra apenas grupos raiz e expande subgrupos em menu flutuante ao passar o mouse ou focar o grupo pai
- Seleção de subgrupo continua filtrando com herança, e o grupo pai fica destacado quando algum descendente está ativo
- Auto-sync agora é bloqueado sem senha mestra configurada, com aviso direto na tela de sincronização
- Auto-sync não dispara mais push inicial em instalações novas sem `lastSyncAt`, evitando sobrescrever um repositório remoto existente com um vault vazio
- Quando o sync de credenciais está ativo, a senha mestra informada no sync manual fica apenas em memória da sessão e é reutilizada pelo auto-sync para gerar payload cifrado

## Novidades da 0.4.1

- Suporte a grupos hierárquicos com subgrupos, usando caminhos como `Produção/Web/API` para organizar melhor a árvore de hosts
- Tela `Groups` reformulada para criar subgrupos, renomear ramos inteiros e excluir um grupo pai junto com sua hierarquia
- Filtros do dashboard e seleção de grupos agora entendem hierarquia: ao escolher um grupo pai, os hosts dos subgrupos entram automaticamente no resultado
- Campo de grupo no editor de host passou a aceitar e sugerir caminhos hierárquicos, mantendo compatibilidade com grupos simples já existentes

## Novidades da 0.4.0

- Modo "janela separada" para `SSH` e `Telnet` migrado de WebviewWindow para terminal do sistema: ao abrir em janela separada, o app detecta e lança o emulador de terminal instalado (`gnome-terminal`, `konsole`, `xfce4-terminal`, `alacritty`, `wezterm`, `kitty`, `xterm`, `uxterm`, `rxvt` no Linux; `Terminal.app` no macOS; `wt` ou console novo (`cmd.exe /k`) no Windows) com o comando `ssh` ou `telnet` correto
- Chaves privadas exportadas para o terminal do sistema são convertidas automaticamente para o formato nativo OpenSSH (`-----BEGIN OPENSSH PRIVATE KEY-----`), resolvendo o erro `error in libcrypto: unsupported` que ocorria com chaves geradas no formato PKCS#8
- Arquivos de chave temporários são escritos com permissão `0600` e limpos automaticamente na próxima inicialização do app
- Diretório `experiments/` renomeado para `clients/` em todo o projeto (código, configs e documentação)
- Log persistente do app em `mpcm-workspace/logs/ssh_vault.log`, com rotação simples para `ssh_vault.log.1`
- Erros globais do frontend e falhas de SFTP agora entram no mesmo arquivo de log com contexto de host, sessão e operação
- O `Connection Log` passou a armazenar e exibir a mensagem do erro quando uma sessão falha
- Instrumentação de logs ampliada para `SSH`, `Telnet`, `RDP` e `VNC` nos fluxos principais de conexão, erro e lifecycle
- Nova tela `Logs` no app, com visualização dos arquivos de log, troca do diretório de saída e reset para o caminho padrão da plataforma
- O `stderr` do viewer RDP interno também passa a usar o diretório de logs configurado no app

## Novidades da 0.3.8

- Suporte a múltiplos monitores no viewer RDP interno experimental: o servidor renderiza um único desktop cobrindo todos os monitores e o viewer fatia por tela
- Modo janela com multimon usa uma única janela escalada para o tamanho configurado, sem necessidade de clicar para o mouse aparecer
- Modo fullscreen com multimon abre uma janela por monitor; no Windows as janelas são posicionadas automaticamente, no Linux/Wayland o posicionamento manual é necessário (limitação do protocolo xdg_toplevel)
- Estado de mouse isolado por janela, eliminando oscilação de cursor entre janelas sobrepostas
- Redirecionamento de stderr do viewer para `/tmp/ssh_vault_viewer.log` facilitando diagnóstico de falhas de inicialização

## Novidades da 0.3.7

- Rate limiter de conexões SSH agora opera por host individual em vez de global, evitando que um único alvo sobrecarregue outros
- Código compartilhado de SSH e SFTP extraído para módulo `ssh_common`, eliminando ~300 linhas de duplicação entre `ssh.rs` e `sftp.rs`
- Logging estruturado com crate `log`: `eprintln!` substituídos por `log::warn!`/`log::error!`, com `log::info!` em eventos operacionais chave (conexão SSH e operações de sync)
- Semáforo de sincronização remota: múltiplas chamadas simultâneas de sync são recusadas imediatamente com mensagem clara em vez de ficar enfileiradas
- Validação de payload de sync: `push` rejeita dados com campos sensíveis em texto claro, exigindo criptografia com senha mestra antes de sincronizar
- Auto-prune de logs de conexão: a tabela `connection_logs` mantém automaticamente apenas os 1000 registros mais recentes, impedindo crescimento ilimitado
- Features do tokio reduzidas de `full` para a lista exata usada pelo projeto, diminuindo tamanho do binário e tempo de compilação incremental

## Novidades da 0.3.6

- Barra de abas das sessões agora permite reorganização por drag and drop, facilitando ajustar a ordem de trabalho sem fechar e reabrir conexões
- Bump de versão e documentação atualizados para refletir o comportamento novo das abas

## Novidades da 0.3.5

- Edição manual do inventário `known_hosts` interno da aplicação pela tela `Health`, com criação, atualização e remoção de entradas
- Tratamento explícito de entradas órfãs no inventário de fingerprints, facilitando revisão e limpeza do estado local
- Health page agora diferencia melhor o inventário interno do app em `known_hosts.json`, sem confundir com o `~/.ssh/known_hosts` do sistema

## Novidades da 0.3.4

- Viewer `RDP` interno experimental integrado ao app principal como modo opcional de abertura, sem substituir o launcher nativo como caminho oficial recomendado
- Empacotamento do viewer interno no build desktop atual, com ponte de configurações entre o app e o binário experimental
- Página e configurações de `RDP` atualizadas para refletir melhor o modo ativo de abertura e as limitações específicas do viewer interno
- Campo de busca do dashboard agora tem ação rápida para limpar o filtro atual

## Novidades da 0.3.3

- Consolidação da frente `RDP`, com checklist técnico de fechamento, matriz de compatibilidade por launcher e cobertura de testes para geração de argumentos e serialização `.rdp`
- Preferências visuais de sessão RDP agora documentadas com clareza por nível de suporte, incluindo `Melhor com FreeRDP` e `Somente viewer interno`
- Ajuste do texto do modo experimental do viewer interno para uma mensagem mais objetiva na UI

## Novidades da 0.3.2

- Importação em massa de hosts via `.csv`, com template, exemplo, preview por linha e aplicação controlada
- Novo fluxo de criação com `split button` em `+ Nova Conexão`, mantendo o cadastro individual rápido e adicionando atalhos para importações
- Tela dedicada para importação em massa por CSV, com modos `Adicionar novos` e `Atualizar existentes`
- Centralização prática do versionamento: `package.json` passou a ser a fonte principal e o projeto agora inclui um script de sincronização para `Cargo.toml`, `Cargo.lock` e `package-lock.json`
- Cliente RDP interno em `clients/internal-rdp-client`, com viewer local, screenshot, input de teclado e mouse, renderização GPU incremental e métricas de desempenho
- Decisão atual de produto para RDP: o launcher nativo continua sendo o caminho oficial recomendado; o viewer interno também pode ser empacotado junto com o app compilado

## Novidades da 0.3.0

- Suporte nativo a `RDP` com abertura por launcher externo, mantendo `SSH` e `Telnet` no mesmo workspace
- `Quick Connect` para `rdp://usuario@host:porta`, além dos fluxos já existentes para `SSH` e `Telnet`
- Seleção de cliente RDP no Linux entre `Automático`, `xfreerdp`, `wlfreerdp`, `Remmina` e `KRDC`
- Opções globais de sessão RDP para resolução, fullscreen, multimonitor, clipboard, áudio e política de certificado
- Integração com `mstsc` no Windows e tentativa de pré-carregar credenciais antes da abertura da sessão
- Migração automática do diretório de dados legado `ssh-vault` para `mpcm-workspace`

## O que o app faz hoje

- Cadastro de hosts com protocolo `SSH`, `Telnet`, `RDP` ou `VNC`, além de `grupos`, `tags`, `notas`, `cores`, `jump host` e presets de compatibilidade SSH
- Credenciais reutilizáveis separadas dos hosts
- Chaves SSH próprias, com geração de fingerprint e vínculo por credencial
- Terminal integrado com `xterm.js`, múltiplas abas com reorganização por drag and drop, split panes redimensionáveis, reconexão manual, links clicáveis, comportamento configurável para botão direito (incluindo cópia automática ao selecionar no modo PuTTY e bracketed paste para editores remotos) e fechamento automático em encerramento limpo
- Página dedicada para sessões `RDP` e `VNC`, com monitoramento completo para clientes gerenciados pelo app e comportamento explícito quando a sessão é repassada para um launcher externo
- SFTP integrado para hosts `SSH`, com navegação remota, upload de um ou vários arquivos na mesma seleção, envio recursivo de uma pasta inteira, download, rename, delete e mkdir; pode abrir em aba própria ou lado a lado com o terminal SSH conforme preferência do usuário. Pastas preservam a estrutura relativa no destino, enquanto links simbólicos locais são rejeitados. A primeira fingerprint do destino e de jump hosts exige confirmação explícita
- `Quick Connect` na command palette para conexões temporárias `SSH`, `Telnet`, `RDP` e `VNC` sem salvar host
- Opção para abrir sessões na `mesma janela` ou no `terminal do sistema` (SSH/Telnet) e em `janelas dedicadas` (RDP/VNC)
- Dashboard com filtros compactos por grupo/subgrupo, tag, ordenação, modo de cards completo/compacto e edição em massa de `credencial`, `grupo` e `tags`
- Importação em massa de hosts via `.csv`, com template/export de exemplo, preview e merge controlado
- Acesso às importações direto pelo `+ Nova Conexão`, sem atrapalhar o fluxo principal de cadastro individual
- Operações com snippets, túneis e workspaces com compatibilidade por protocolo
- `Health check` de hosts e inventário de fingerprints salvas para hosts `SSH`, com edição manual do `known_hosts` interno do app
- Backup/restore com arquivo `.sshvault`, preservando o protocolo de cada host e validando o conteúdo antes da aplicação
- Sincronização remota com `GitHub Gist`, `S3/MinIO`, `WebDAV/Nextcloud` ou endpoint customizado; pull e restore aplicam o estado portátil de forma transacional
- Auto-sync periódico de estado portátil, bloqueado até existir senha mestra configurada e uma primeira sincronização manual
- MFA/TOTP por host `SSH`
- Interface traduzida para `pt-BR` e `en-US`, com a localização aplicada também em mensagens de backup, sync, terminal, SFTP e notificações principais

Hoje o app já opera como `Multi-Protocol Connection Manager`, com `SSH` e `Telnet` compartilhando a infraestrutura de terminal, `RDP` usando uma rota própria para abrir o launcher nativo da plataforma ou o viewer interno empacotado com o app, e `VNC` usando um fluxo dedicado para acionar clientes externos com transparência sobre o que o app consegue ou não monitorar.

O cliente RDP interno está em [clients/internal-rdp-client/README.md](clients/internal-rdp-client/README.md). Esse cliente já consegue conectar, autenticar, renderizar a sessão remota, enviar input e capturar screenshots, e pode ser acionado pelo app principal quando o modo de abertura interno está ativo. No Windows, mantém temporariamente o cursor nativo visível enquanto o desenho da forma do ponteiro remoto não é implementado.

## Escopo por protocolo

- `SSH`
  Terminal completo com splits redimensionáveis e reconexão, SFTP em aba ou lado a lado, snippets remotos, batch execution, túneis, health check, inventário de fingerprints com edição manual do `known_hosts` interno do app, MFA/TOTP, import de `~/.ssh/config`, importação em massa via `.csv`, jump host e presets de compatibilidade. SFTP confirma explicitamente fingerprints ainda não confiadas, inclusive de jump hosts.
- `Telnet`
  Terminal interativo com múltiplas abas, splits redimensionáveis, reconexão, quick connect, workspaces, preservação de sessão entre trocas de aba e suporte ao cadastro/import em massa via `.csv`.
- `RDP`
  Sessão gráfica via launcher nativo ou viewer interno experimental, quick connect, abertura em aba ou janela dedicada, escolha de cliente no Linux para o modo nativo, opções globais de resolução, fullscreen, multimonitor, clipboard, áudio e certificado, além de suporte ao cadastro/import em massa via `.csv`.
- `VNC`
  Sessão gráfica via launcher externo, quick connect, abertura em aba ou janela dedicada, escolha de cliente preferido no Linux, opções globais de fullscreen e view-only, além de indicação explícita quando o cliente foi apenas delegado ao sistema e não pode ser monitorado pelo app.
- `SFTP`
  Continua sendo um recurso derivado de `SSH`, então não aparece para hosts `Telnet`. O modo padrão abre o navegador lado a lado com o terminal, mas o usuário pode voltar ao comportamento de nova aba nas configurações.

## Arquitetura em alto nível

- `Frontend`
  React Router organiza as páginas, Zustand mantém estado local e persistido, e a UI roda dentro do WebView do Tauri. O terminal do frontend foi neutralizado para servir `SSH` e `Telnet` com a mesma infraestrutura visual, incluindo splits redimensionáveis e reconexão. `SFTP` pode ser renderizado como painel embutido ao lado do terminal ou como aba própria, enquanto `RDP` usa uma página de sessão própria para orquestrar o launcher nativo ou o viewer interno experimental. Os fluxos de onboarding agora incluem cadastro único, importação de `~/.ssh/config` e importação em massa por `.csv`.
- `Backend`
  O backend em Rust expõe comandos Tauri para terminal `SSH`/`Telnet`, SFTP, `RDP`, sync, criptografia, TOTP e persistência.
- `Persistência`
  Hosts, credenciais, chaves SSH, logs e settings ficam em SQLite; o host persiste o `protocol`; estado volátil de sessão fica em memória por janela; arquivos temporários `.rdp` e metadados de sessão ficam no diretório de dados da aplicação.
- `Segredos`
  Segredos sensíveis podem ser exportados/sincronizados de forma cifrada com senha mestra usando `Argon2id + AES-256-GCM`.

## Branding e compatibilidade

- O nome visível do produto é `MPCM Workspace`
- A classificação usada na documentação é `Multi-Protocol Connection Manager`
- O diretório de dados atual é `mpcm-workspace`, com migração automática do legado `ssh-vault`
- Identificadores internos legados como `name`, `identifier` e alguns marcadores de compatibilidade continuam preservados para evitar quebra de instalações e dados existentes

## Diagnóstico e logs

- O arquivo principal de diagnóstico do app fica dentro do diretório de dados local em `logs/ssh_vault.log`
- Quando o arquivo principal passa de ~5 MB, ele é rotacionado para `logs/ssh_vault.log.1`
- Eventos do backend em Rust, erros globais do frontend e falhas de `SSH`, `SFTP`, `Telnet`, `RDP` e `VNC` passam pelo mesmo logger persistente
- O diretório de logs pode ser alterado pela tela `Logs`; o padrão continua sendo o diretório de dados local do sistema operacional
- A visualização de logs permite filtrar o conteúdo carregado por termo livre, nível e sensibilidade a maiúsculas/minúsculas sem alterar os arquivos no disco
- O viewer RDP interno grava em `ssh_vault_viewer.log` dentro do mesmo diretório configurado
- O `Connection Log` da interface continua mostrando o histórico de sessões, agora com a mensagem do erro quando aplicável

## Sync e backup

### Sync

- O payload de sync inclui hosts, credenciais, chaves SSH e configurações portáveis
- O protocolo do host viaja no payload portátil e é restaurado em import, restore e sync
- Preferências portáveis incluem idioma, tema, modo de cards do dashboard, comportamento de abertura do SFTP, terminal, SSH, RDP, VNC, grupos, produtividade e tombstones de hosts removidos
- O `push` publica o snapshot local atual no provider
- O `pull` importa/mescla o conteúdo remoto no estado local, sem alterar o destino de sync, suas credenciais nem o `certificateMode` RDP (o restore de backup ainda importa o destino)
- Merge por `updatedAt`; campos ausentes no remoto mantêm o valor local e tombstones só são criados por remoção explícita
- Auto-sync roda só na janela principal, lê o remoto antes do push e só envia quando o conteúdo local mudou desde o último estado visto
- Antes de hidratar o estado, sync e backup validam a estrutura, timestamps, identificadores, envelopes criptografados e limites do payload; segredos em texto claro são rejeitados
- Na exportação, credenciais são reconstruídas somente com os metadados permitidos; isso também elimina campos sensíveis remanescentes de registros criados por versões antigas
- A aplicação do estado portátil usa uma única transação SQLite: hosts, credenciais, chaves SSH e settings só substituem o estado local após o commit
- Remoções de hosts viajam como `deletedHosts`, preservando o merge de hosts novos locais sem ressuscitar hosts já apagados em outro dispositivo
- Auto-sync faz `push` em background sem prompt de senha mestra, então segredos cifrados dependentes da senha não entram nesse fluxo

### Backup

- Exporta para arquivo `.sshvault`
- Preserva o protocolo de cada host no backup
- Pode incluir segredos cifrados quando a senha mestra é informada
- Restore preserva IDs de hosts, credenciais e chaves, evitando quebrar vínculos internos

## Estrutura principal

```text
src/
  components/
    NewConnectionSplitButton.tsx
  hooks/
  lib/
    csvHostImport.ts
    hostKeyTrust.ts
  locales/
  pages/
    CsvImportPage.tsx
    RdpPage.tsx
  store/
  themes/
  types/
src-tauri/
  src/
    app_clipboard.rs
    app_logging.rs
    credentials.rs
    crypto.rs
    database.rs
    rdp.rs
    remote_target.rs
    sftp.rs
    ssh.rs
    ssh_config.rs
    storage.rs
    sync.rs
    rate_limit.rs
    session_bootstrap.rs
    ssh_common.rs
    system_terminal.rs
    telnet.rs
    totp.rs
    updates.rs
    vnc.rs
scripts/
  sync-version.mjs
clients/
  internal-rdp-client/
    README.md
    src/
      bin/
        screenshot_mvp.rs
        viewer_mvp.rs
      mvp_runtime.rs
      viewer_gpu.rs
      viewer_winit.rs
      viewer_winit_input.rs
      viewer_winit_multimon.rs
```

## Rodando o projeto

### Requisitos

- `Node.js ^20.19.0 || >=22.12.0` (faixa exigida pelo Vite 7; o CI usa Node.js 20)
- `Rust stable`
- Dependências nativas exigidas pelo Tauri para a sua plataforma

Para executar o `AppImage` final em Debian, Ubuntu, Zorin OS e derivados, instale o suporte a FUSE usado pelo formato AppImage:

```bash
sudo apt install libfuse2
```

Em bases mais novas que renomearam a ABI do pacote, use:

```bash
sudo apt install libfuse2t64
```

Para executar o `AppImage` final em Arch Linux, Manjaro, EndeavourOS e derivados:

```bash
sudo pacman -S --needed fuse2
```

O `AppImage` já empacota as bibliotecas GTK/WebKit principais exigidas pelo Tauri, incluindo `libwebkit2gtk-4.1`, `libjavascriptcoregtk-4.1`, `libgtk-3`, `libsoup-3.0` e dependências gráficas auxiliares. Ainda assim, o sistema precisa ter um ambiente gráfico X11 ou Wayland funcional, `dbus` em execução e `glibc` compatível com a distribuição usada no build.

Para recursos opcionais que dependem de programas do sistema, instale os clientes externos necessários.

Debian, Ubuntu, Zorin OS e derivados:

```bash
sudo apt install openssh-client telnet xdg-utils gnome-keyring freerdp3-x11 remmina krdc tigervnc-viewer vinagre
```

Arch Linux, Manjaro, EndeavourOS e derivados:

```bash
sudo pacman -S --needed openssh inetutils xdg-utils gnome-keyring freerdp remmina krdc tigervnc
```

Para executar o binário cru gerado em `src-tauri/target/release/ssh-vault`, fora do `AppImage`, as bibliotecas Tauri/WebKit precisam existir no sistema.

Debian, Ubuntu, Zorin OS e derivados:

```bash
sudo apt install libwebkit2gtk-4.1-0 libjavascriptcoregtk-4.1-0 libgtk-3-0 libsoup-3.0-0 libsecret-1-0
```

Arch Linux, Manjaro, EndeavourOS e derivados:

```bash
sudo pacman -S --needed webkit2gtk-4.1 gtk3 libsoup3 libsecret
```

Para compilar o projeto no `Zorin OS 18.1`, além de instalar `Rust` e `Node.js`, instale as dependências nativas de build com:

```bash
sudo apt install libgtk-3-dev libglib2.0-dev pkg-config libsoup-3.0-dev libjavascriptcoregtk-4.1-0 libjavascriptcoregtk-4.1-dev gir1.2-javascriptcoregtk-4.1 libwebkit2gtk-4.1-dev build-essential curl wget libssl-dev libayatana-appindicator3-dev librsvg2-dev
```

Para compilar em Arch Linux e derivados:

```bash
sudo pacman -S --needed nodejs npm rust base-devel pkgconf curl wget file openssl appmenu-gtk-module gtk3 libappindicator-gtk3 librsvg webkit2gtk-4.1 xdotool
```

### Instalação

```bash
npm install
```

### Desenvolvimento web

```bash
npm run dev
```

### Desenvolvimento desktop com Tauri

```bash
npm run tauri dev
```

### Build do frontend

```bash
npm run build
```

### Build desktop

```bash
npm run tauri build
```

### Distribuição automatizada (GitHub Actions)

O workflow [.github/workflows/build.yml](.github/workflows/build.yml) compila o app nas três plataformas em paralelo (`ubuntu-22.04`, `windows-latest`, `macos-latest`).

Gatilhos:

- **push de tag `v*`** (ex: `v0.5.4`): compila todas as plataformas e publica uma GitHub Release com os artefatos.
- **execução manual** (`workflow_dispatch`, na aba *Actions*): compila e disponibiliza os artefatos, sem criar Release.

A cada release publicada, o workflow mantém apenas as **2 releases mais recentes** no GitHub — as anteriores são apagadas junto com suas tags.

Artefatos gerados por plataforma:

| Plataforma | Formatos |
| --- | --- |
| Linux | `.deb`, `.rpm`, `.AppImage`, `-standalone-linux.tar.gz` |
| Windows | `.msi` (instalador), `-setup.exe` (instalador NSIS), `-standalone.exe` (executável standalone) |
| macOS | `.dmg`, `.app` |

> O `-standalone.exe` é o binário direto do app (sem instalador). Ele depende do **WebView2 Runtime** já presente no sistema (padrão no Windows 10/11 atualizados). Os instaladores `.msi` e `-setup.exe` embutem o WebView2 offline e funcionam mesmo sem o runtime instalado.

> O `-standalone-linux.tar.gz` contém a árvore instalada do pacote Linux e usa o WebKit/GTK disponível no sistema. É a alternativa indicada quando o AppImage encontrar incompatibilidade com o runtime gráfico da distribuição.

### Aviso de nova versão no app

Ao abrir a janela principal, o app consulta a última release publicada no GitHub (`/releases/latest`) e, se houver versão mais nova, exibe um aviso **discreto** no canto inferior direito com link para as novidades. A checagem roda no backend (Rust + `reqwest`), falha silenciosamente sem rede e pode ser dispensada por sessão.

## Versionamento

O projeto agora usa o [package.json](package.json) como fonte principal da versão da aplicação.

Arquivos sincronizados a partir dele:

- [package-lock.json](package-lock.json)
- [src-tauri/Cargo.toml](src-tauri/Cargo.toml)
- [src-tauri/Cargo.lock](src-tauri/Cargo.lock)
- [src-tauri/tauri.conf.json](src-tauri/tauri.conf.json) já aponta para o `package.json`
- [src/lib/appInfo.ts](src/lib/appInfo.ts) lê a versão direto do `package.json`

Fluxo recomendado para atualizar a versão:

1. Edite o campo `version` em [package.json](package.json).
2. Rode `npm run version:sync`.
3. Se quiser validar o pacote final, rode `npm run build`.

## Arquivos de referência

- [README.md](README.md)
- [TECHNICAL_REFERENCE.md](TECHNICAL_REFERENCE.md)
- [clients/internal-rdp-client/README.md](clients/internal-rdp-client/README.md)

## Situação atual

O projeto já cobre o núcleo operacional multi-protocolo atual e inclui:

- Quick Connect
- janelas dedicadas de sessão
- suporte consolidado a `Telnet`
- suporte a `RDP` via launcher nativo e viewer interno experimental
- SFTP lado a lado com SSH ou em aba própria, conforme configuração
- Upload SFTP de múltiplos arquivos e de pastas inteiras com preservação da hierarquia
- cards do dashboard em modo completo ou compacto
- splits de terminal/SFTP redimensionáveis
- importação em massa via `.csv`
- fluxo de `+ Nova Conexão` com menu de ações
- seleção de cliente RDP no Linux
- opções globais de sessão RDP
- health check, inventário de fingerprints e edição manual do `known_hosts` interno
- edição em massa de hosts
- sync/backup alinhados com hosts, credenciais, chaves SSH, protocolo e settings portáveis
- localização aplicada em `pt-BR` e `en-US` nos fluxos principais de UI, sync, backup e sessão
- página `About` com identidade e posicionamento do produto
- aviso discreto de nova versão consultando as releases do GitHub
- build e releases automatizados por GitHub Actions (Linux, Windows e macOS), com executável standalone no Windows

## Licença

Uso interno / conforme a política do repositório.
