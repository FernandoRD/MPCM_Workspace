# MPCM Workspace — Guia de desenvolvimento

## Estado atual

- Versão: `0.5.4`
- Aplicação desktop local-first para conexões `SSH`, `Telnet`, `RDP` e `VNC`
- Frontend: React 19, TypeScript, Zustand, Tailwind CSS e Vite
- Backend: Tauri 2 e Rust
- Persistência: SQLite/SQLCipher; segredos do estado portátil são cifrados com a senha mestra
- O launcher RDP nativo é o caminho recomendado; o viewer interno em `clients/internal-rdp-client` permanece experimental
- O SFTP permite enviar vários arquivos de uma vez ou uma pasta inteira recursivamente, preservando a hierarquia remota; links simbólicos locais são rejeitados

## Comandos principais

```bash
npm install
npm run dev
npm run tauri dev
npm run build
npm run tauri build
npm run version:sync
```

Para o cliente RDP interno:

```bash
npm run rdp:viewer
npm run rdp:screenshot
npm run rdp:prepare-bundle   # binário empacotado do viewer em dev (tauri build já faz)
```

## Estrutura

- `src/components/`: UI reutilizável e terminal integrado
- `src/pages/`: telas e fluxos de produto
- `src/store/`: stores Zustand persistidas e de sessão
- `src/lib/`: sync, backup, estado portátil, validação, lançadores e integrações
- `src-tauri/src/`: comandos Tauri, banco, criptografia e protocolos remotos
- `clients/internal-rdp-client/`: viewer RDP experimental em Rust
- `.github/workflows/build.yml`: build multiplataforma e publicação por tag `v*`

Entry points: `src/main.tsx`, `src/App.tsx`, `src-tauri/src/main.rs` e `src-tauri/src/lib.rs`.

## Convenções

- Preserve alterações do usuário e evite mudanças oportunistas fora do pedido.
- Use os tipos compartilhados de `src/types/index.ts` e os sanitizadores existentes.
- Todo arquivo externo de sync/backup atravessa `src/lib/portableStateSchema.ts` antes de ser aplicado.
- Nunca relaxe a rejeição de segredos em texto claro para corrigir compatibilidade. Na exportação, use listas positivas de campos públicos; segredos pertencem ao envelope cifrado.
- Mudanças de estado portátil devem manter sync e backup consistentes e preservar os vínculos por ID entre hosts, credenciais e chaves SSH.
- O estado importado é persistido de forma transacional por `src/lib/portableStatePersistence.ts` e pelo backend SQLite.
- Valide host e usuário com `remote_target::validate_host`/`validate_username` (backend) e `isValidHost`/`isValidUsername` (`src/lib/inputSanitizers.ts`) antes de qualquer sink de processo (ssh, telnet, VNC, RDP).
- Falhas de host key seguem o contrato `HOST_KEY_UNKNOWN:<fp>` / `HOST_KEY_MISMATCH:<fp>` (SFTP desconhecido: `SFTP_HOST_KEY_UNKNOWN:{json}`); a UI confirma via `src/lib/hostKeyTrust.ts` (`ssh_copy_id`, túneis e execução remota; `TerminalPane` e `SftpPage` têm diálogos próprios; todos terminam em `ssh_trust_host`). Não crie caminho de conexão SSH que aceite host key sem verificação.
- Nunca passe segredos no argv de processos; use stdin, arquivo `0600` temporário ou o armazenamento do sistema.
- Operações que gravam estado portátil (sync, backup, CSV, exclusão de host, settings) devem respeitar `loadError` das stores e a trava de sync (`tryBeginSync`/`endSync` em `src/lib/sync.ts`).
- O `pull` de sync não importa destino/credenciais de sync nem `certificateMode`; só o restore de backup importa o destino.
- Mensagens visíveis devem existir em `pt-BR` e `en-US`.
- Registre falhas operacionais pelo logger compartilhado, sem incluir senhas, chaves ou tokens.

## Versionamento e validação

`package.json` é a fonte da versão. Após alterá-lo, execute `npm run version:sync` para sincronizar `package-lock.json`, `src-tauri/Cargo.toml` e `src-tauri/Cargo.lock`.

Antes de publicar, execute pelo menos:

```bash
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

Tags `v*` acionam o workflow que compila Linux, Windows e macOS e cria a GitHub Release com os artefatos.
