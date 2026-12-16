# Internal RDP Client Prototype

Cliente RDP experimental em Rust, integrado ao aplicativo principal por meio do backend Tauri e empacotável como recurso do app.

## Objetivo

Este diretório existe para permitir experimentação técnica em paralelo ao app atual.

Escopo desta primeira base:

- modelagem de configuração de sessão RDP
- abstração de transporte mockável
- transporte TCP real para laboratório local
- serialização de `TPKT`
- serialização de `X.224 Connection Request`
- parsing de `X.224 Connection Confirm`
- máquina de estados inicial da sessão
- framebuffer simples para servir de base ao renderer futuro
- binário MVP para conexão real e captura de screenshot via RDP

## MVP atual

O protótipo já consegue:

- abrir conexão TCP real com um servidor RDP
- negociar a sessão usando a stack do `IronRDP`
- autenticar com usuário e senha
- processar a sessão ativa tempo suficiente para receber frames
- abrir uma janela local simples para visualizar o desktop remoto
- enviar input de teclado e mouse para a sessão remota, incluindo a tecla extra de teclados ABNT/ISO
- salvar um screenshot `.png` do desktop remoto
- ajustar resolução e profundidade de cor pelo CLI
- respeitar `fullscreen`, `width` e `height` vindos das settings do app, com override explícito por CLI
- usar um perfil de sessão mais leve por padrão para melhorar responsividade
- aplicar redraw parcial no viewer local para melhorar fluidez
- controlar preferências visuais/performance da sessão por configuração de perfil e flags de CLI
- carregar largura, altura e preferências do cliente interno a partir do contrato de settings do app ou de um backup `.sshvault`
- descobrir automaticamente o perfil espelhado pelo app quando `--settings-file` não for informado

Binário atual:

- `src/bin/screenshot_mvp.rs`
- `src/bin/viewer_mvp.rs`

Execução (a senha vai por stdin; `--password <PASSWORD>` no argv existe só para depuração manual, pois fica visível em `ps`):

```bash
printf '%s\n' "$PW" | cargo run --manifest-path clients/internal-rdp-client/Cargo.toml --bin screenshot_mvp -- \
  --host <HOST> \
  --username <USERNAME> \
  --password-stdin \
  --output clients/internal-rdp-client/out/screenshot.png
```

Viewer local:

```bash
printf '%s\n' "$PW" | cargo run --manifest-path clients/internal-rdp-client/Cargo.toml --bin viewer_mvp -- \
  --host <HOST> \
  --username <USERNAME> \
  --password-stdin \
  --fullscreen
```

Atalho via `package.json` na raiz do projeto:

```bash
printf '%s\n' "$PW" | npm run rdp:viewer -- \
  --host <HOST> \
  --username <USERNAME> \
  --password-stdin
```

Opções úteis para desempenho:

- `--width 1280 --height 720` é o default atual
- `--width 1024 --height 768` pode ajudar em máquinas mais lentas
- `--fullscreen` e `--windowed` permitem sobrescrever o modo de exibição vindo do app
- `--color-depth 16` é o default atual e reduz o volume de dados
- `--no-lossy` desliga a compressão com perda, priorizando fidelidade em vez de fluidez

O viewer também usa um loop de renderização adaptativo, orçamento de processamento por
tick e redraw parcial. Ao encerrar, emite uma linha `[viewer][metrics]` com os contadores
de frames apresentados, pixels convertidos e os tempos acumulados de decode, conversão
e apresentação. Esses dados ajudam a separar custo de rede/decode do custo de renderização.

O pipeline de apresentação usa `winit` + `wgpu` tanto em single-window quanto em fullscreen
multimonitor. O framebuffer já decodificado em RGBA é enviado à textura da GPU somente nas
regiões alteradas, eliminando conversões intermediárias; no modo multimonitor há uma surface
e uma textura por monitor, alimentadas pelos recortes correspondentes do desktop virtual.

Para uma execução otimizada e menor, use o perfil release:

```bash
printf '%s\n' "$PW" | cargo run --release --manifest-path clients/internal-rdp-client/Cargo.toml --bin viewer_mvp -- \
  --host <HOST> \
  --username <USERNAME> \
  --password-stdin
```

O perfil release aplica Thin LTO, um codegen unit e remoção de símbolos de debug, mantendo
um equilíbrio prudente entre desempenho, tamanho do binário e tempo de compilação.

Opções visuais configuráveis da sessão:

- `--show-wallpaper`
- `--hide-wallpaper`
- `--full-window-drag`
- `--no-full-window-drag`
- `--menu-animations`
- `--no-menu-animations`
- `--theming`
- `--no-theming`
- `--cursor-shadow`
- `--no-cursor-shadow`
- `--cursor-settings`
- `--no-cursor-settings`
- `--font-smoothing`
- `--no-font-smoothing`
- `--desktop-composition`
- `--no-desktop-composition`

Arquivo de settings reutilizável:

- `--settings-file <PATH>` aceita um JSON bruto com o shape de `AppSettings` do app, contendo `rdp`
- `--settings-file <PATH>` também aceita um backup exportado `.sshvault`, lendo `settings.rdp`
- sem `--settings-file`, o protótipo tenta usar `${data_dir}/mpcm-workspace/internal-rdp-client-settings.json`

Quando `--settings-file` é usado:

- `fullscreen`, `width` e `height` passam a vir desse arquivo por default
- as preferências de `internalClientPerformance` também passam a vir dele
- flags de CLI ainda podem sobrescrever pontualmente o valor carregado

Espelhamento automático do app:

- o app principal escreve um snapshot reduzido de `settings.rdp` em `internal-rdp-client-settings.json`
- esse arquivo fica no diretório de dados da aplicação e serve como fonte automática para o protótipo

Sem essas flags, o protótipo usa um perfil mais agressivo de responsividade, desabilitando os efeitos visuais para reduzir custo de render no host remoto.

## Limitações atuais do viewer experimental

- UI interativa embutida na janela React
- gerenciamento de reconexão e lifecycle de janela
- canais virtuais como clipboard, áudio e redirecionamentos
- controle fino de render incremental fora do pipeline do `IronRDP`
- mapeamento completo de todas as teclas especiais

## Contrato interno atual do protótipo

O laboratório já está dividido em quatro blocos mais claros:

- `mvp_runtime.rs`
  conexão, negociação, perfil de sessão, preferências visuais e loop ativo com coleta de regiões alteradas
- `viewer_winit_input.rs`
  tradução de teclado e mouse do `winit` para eventos FastPath do RDP
- `viewer_gpu.rs`, `viewer_winit.rs` e `viewer_winit_multimon.rs`
  apresentação GPU, janela única e composição fullscreen multimonitor com `wgpu`
- `bin/*.rs`
  composição final dos fluxos `viewer` e `screenshot`

Essa separação mantém um contrato interno claro. O app principal já localiza, inicia e empacota o viewer por meio do Tauri, mas a integração continua experimental e o viewer ainda tem as limitações listadas acima.

## Input suportado no viewer MVP

- teclado alfanumérico
- `Tab`, `Enter`, `Backspace`, `Space`, `Escape`
- setas, `Home`, `End`, `Insert`, `Delete`, `PageUp`, `PageDown`
- `Shift`, `Ctrl`, `Alt`, `Super`, `CapsLock`, `NumLock`, `ScrollLock`
- `F1` a `F12`
- teclado numérico
- movimento de mouse
- clique esquerdo, direito e botão do meio
- scroll vertical e horizontal do mouse/trackpad

Para encerrar o viewer, feche a janela local.

No Windows, o viewer mantém o cursor nativo visível. O desenho da forma do ponteiro remoto ainda não está implementado; essa escolha evita que o cursor desapareça ao entrar no desktop remoto. Em Linux e macOS, o comportamento do cursor segue o ciclo da janela do viewer.

## Estrutura

```text
clients/internal-rdp-client/
  Cargo.toml
  README.md
  src/
    bin/
      screenshot_mvp.rs
      viewer_mvp.rs
    config.rs
    framebuffer.rs
    lib.rs
    mvp_runtime.rs
    rdp_worker.rs
    session.rs
    settings_bridge.rs
    transport.rs
    viewer_gpu.rs
    viewer_metrics.rs
    viewer_winit.rs
    viewer_winit_input.rs
    viewer_winit_multimon.rs
    protocol/
      mod.rs
      tpkt.rs
      x224.rs
```

## Como validar

```bash
cargo test --manifest-path clients/internal-rdp-client/Cargo.toml
cargo build --release --manifest-path clients/internal-rdp-client/Cargo.toml --bin viewer_mvp
```

Para validar performance em uma sessão real, registre a linha `[viewer][metrics]` ao
encerrar o viewer e compare as métricas entre resoluções, profundidades de cor e perfis
de sessão equivalentes.

## Como gerar um screenshot real

```bash
mkdir -p clients/internal-rdp-client/out

printf '%s\n' "$PW" | cargo run --manifest-path clients/internal-rdp-client/Cargo.toml --bin screenshot_mvp -- \
  --host <HOST> \
  --username <USERNAME> \
  --password-stdin \
  --output clients/internal-rdp-client/out/screenshot.png
```

Atalho via `package.json` na raiz do projeto:

```bash
printf '%s\n' "$PW" | npm run rdp:screenshot -- \
  --host <HOST> \
  --username <USERNAME> \
  --password-stdin \
  --output clients/internal-rdp-client/out/screenshot.png
```

## Como abrir o viewer local

```bash
printf '%s\n' "$PW" | cargo run --manifest-path clients/internal-rdp-client/Cargo.toml --bin viewer_mvp -- \
  --host <HOST> \
  --username <USERNAME> \
  --password-stdin
```

## Próximos passos sugeridos

1. Renderizar a forma do ponteiro remoto.
2. Ampliar o mapeamento de teclas especiais e atalhos do viewer.
3. Refinar lifecycle de janela, shutdown e reconexão.
4. Consolidar uma API interna estável para sessão, input e render.
5. Refinar o contrato de integração com `src-tauri` e o lifecycle da janela.
