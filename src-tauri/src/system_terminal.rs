use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use base64::Engine;
use rand::Rng;
use russh_keys::key::KeyPair;
use serde::Serialize;
use zeroize::Zeroizing;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemTerminalLaunchResult {
    pub terminal: String,
    pub command_preview: String,
}

struct TerminalEmulator {
    name: String,
    exec_flag: Vec<String>,
}

// ─── Detecção de terminal ─────────────────────────────────────────────────────

fn find_in_path(name: &str) -> bool {
    let path_var = std::env::var("PATH").unwrap_or_default();
    let sep = if cfg!(windows) { ';' } else { ':' };
    path_var.split(sep).any(|dir| {
        let mut p = PathBuf::from(dir);
        p.push(name);
        #[cfg(windows)]
        p.set_extension("exe");
        p.is_file()
    })
}

#[cfg(target_os = "linux")]
fn detect_terminal() -> Option<TerminalEmulator> {
    if let Ok(terminal) = std::env::var("TERMINAL") {
        let terminal = terminal.trim().to_string();
        if !terminal.is_empty() && find_in_path(&terminal) {
            return Some(TerminalEmulator {
                name: terminal,
                exec_flag: vec!["-e".to_string()],
            });
        }
    }

    let candidates: &[(&str, &[&str])] = &[
        ("x-terminal-emulator", &["-e"]),
        ("gnome-terminal", &["--"]),
        ("konsole", &["-e"]),
        ("xfce4-terminal", &["-e"]),
        ("alacritty", &["-e"]),
        ("wezterm", &["start", "--"]),
        ("kitty", &["--"]),
        ("xterm", &["-e"]),
        ("uxterm", &["-e"]),
        ("rxvt", &["-e"]),
    ];

    for (name, flags) in candidates {
        if find_in_path(name) {
            return Some(TerminalEmulator {
                name: name.to_string(),
                exec_flag: flags.iter().map(|s| s.to_string()).collect(),
            });
        }
    }

    None
}

#[cfg(target_os = "macos")]
fn detect_terminal() -> Option<TerminalEmulator> {
    Some(TerminalEmulator {
        name: "Terminal.app".to_string(),
        exec_flag: vec![],
    })
}

#[cfg(windows)]
fn detect_terminal() -> Option<TerminalEmulator> {
    if find_in_path("wt") {
        return Some(TerminalEmulator {
            name: "wt".to_string(),
            exec_flag: vec!["--".to_string()],
        });
    }
    // Sem `wt`: o cliente (ssh/telnet) é iniciado diretamente num console novo.
    Some(TerminalEmulator {
        name: "console".to_string(),
        exec_flag: vec![],
    })
}

// ─── Codificação de chave no formato OpenSSH nativo ──────────────────────────
//
// O formato PKCS#8 gerado pelo app (-----BEGIN PRIVATE KEY-----) é rejeitado
// por algumas versões do OpenSSH com "error in libcrypto: unsupported".
// O formato nativo OpenSSH (-----BEGIN OPENSSH PRIVATE KEY-----) é aceito por
// todas as versões modernas do cliente ssh.

fn write_ssh_u32(buf: &mut Vec<u8>, v: u32) {
    buf.extend_from_slice(&v.to_be_bytes());
}

fn write_ssh_string(buf: &mut Vec<u8>, s: &[u8]) {
    write_ssh_u32(buf, s.len() as u32);
    buf.extend_from_slice(s);
}

fn encode_openssh_ed25519(signing_key: &ed25519_dalek::SigningKey) -> String {
    let seed = signing_key.to_bytes();
    let pub_bytes = signing_key.verifying_key().to_bytes();

    // Blob da chave pública (wire format SSH)
    let mut pub_blob = Vec::<u8>::new();
    write_ssh_string(&mut pub_blob, b"ssh-ed25519");
    write_ssh_string(&mut pub_blob, &pub_bytes);

    // Blob privado
    let checkint: u32 = rand::thread_rng().gen();
    let mut priv_blob = Vec::<u8>::new();
    write_ssh_u32(&mut priv_blob, checkint);
    write_ssh_u32(&mut priv_blob, checkint);
    write_ssh_string(&mut priv_blob, b"ssh-ed25519");
    write_ssh_string(&mut priv_blob, &pub_bytes);
    // 64 bytes: seed || public — formato exigido pelo OpenSSH para Ed25519
    let mut key64 = [0u8; 64];
    key64[..32].copy_from_slice(&seed);
    key64[32..].copy_from_slice(&pub_bytes);
    write_ssh_string(&mut priv_blob, &key64);
    write_ssh_string(&mut priv_blob, b""); // comment vazio

    // Padding até múltiplo de 8 (OpenSSH exige isso mesmo sem cifração)
    let mut pad = 1u8;
    while priv_blob.len() % 8 != 0 {
        priv_blob.push(pad);
        pad += 1;
    }

    // Blob completo
    let mut blob = Vec::<u8>::new();
    blob.extend_from_slice(b"openssh-key-v1\0"); // magic
    write_ssh_string(&mut blob, b"none"); // ciphername
    write_ssh_string(&mut blob, b"none"); // kdfname
    write_ssh_string(&mut blob, b""); // kdfoptions
    write_ssh_u32(&mut blob, 1); // nkeys = 1
    write_ssh_string(&mut blob, &pub_blob);
    write_ssh_string(&mut blob, &priv_blob);

    let b64 = base64::engine::general_purpose::STANDARD.encode(&blob);
    let lines = b64
        .as_bytes()
        .chunks(70)
        .map(|c| std::str::from_utf8(c).unwrap_or(""))
        .collect::<Vec<_>>()
        .join("\n");

    format!("-----BEGIN OPENSSH PRIVATE KEY-----\n{lines}\n-----END OPENSSH PRIVATE KEY-----\n")
}

/// Decodifica a chave privada (qualquer formato suportado) e re-serializa em
/// formato compatível com o cliente ssh do sistema.
fn normalize_private_key(content: &str, passphrase: Option<&str>) -> Result<String, String> {
    let pair = russh_keys::decode_secret_key(content, passphrase)
        .map_err(|e| format!("Falha ao decodificar chave privada: {e}"))?;

    match &pair {
        KeyPair::Ed25519(signing_key) => Ok(encode_openssh_ed25519(signing_key)),
        _ => {
            // RSA / ECDSA: PKCS#8 funciona na maioria dos sistemas modernos
            let mut buf = Vec::new();
            russh_keys::encode_pkcs8_pem(&pair, &mut buf)
                .map_err(|e| format!("Falha ao serializar chave: {e}"))?;
            String::from_utf8(buf).map_err(|e| e.to_string())
        }
    }
}

// ─── Arquivo de chave temporário ─────────────────────────────────────────────

/// Diretório legado (compartilhado em /tmp no Unix); só é limpo, nunca escrito.
fn legacy_temp_key_dir() -> PathBuf {
    std::env::temp_dir().join("ssh_vault_keys")
}

/// Unix: `$XDG_RUNTIME_DIR/mpcm-ssh-keys` ou `<data_dir>/mpcm-workspace/ssh-keys`,
/// ambos em área privada do usuário (nunca no /tmp compartilhado).
#[cfg(unix)]
fn temp_key_dir() -> Option<PathBuf> {
    dirs::runtime_dir()
        .map(|dir| dir.join("mpcm-ssh-keys"))
        .or_else(|| dirs::data_dir().map(|dir| dir.join("mpcm-workspace").join("ssh-keys")))
}

/// Windows: %TEMP% já é por usuário.
#[cfg(not(unix))]
fn temp_key_dir() -> Option<PathBuf> {
    Some(legacy_temp_key_dir())
}

/// Cria (se preciso) e verifica o diretório de chaves: diretório real, não symlink, modo 0700.
#[cfg(unix)]
fn ensure_private_dir(dir: &Path) -> io::Result<fs::Metadata> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    let meta = fs::symlink_metadata(dir)?;
    if meta.file_type().is_symlink() || !meta.is_dir() || meta.permissions().mode() & 0o777 != 0o700 {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "diretório de chaves temporárias inseguro (symlink, não-diretório ou modo diferente de 0700)",
        ));
    }
    Ok(meta)
}

fn write_temp_key(content: &str) -> io::Result<PathBuf> {
    use std::io::Write;

    let dir = temp_key_dir()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "diretório de dados indisponível"))?;
    #[cfg(unix)]
    let dir_meta = ensure_private_dir(&dir)?;
    #[cfg(not(unix))]
    fs::create_dir_all(&dir)?;

    let path = dir.join(format!("key_{}", uuid::Uuid::new_v4()));

    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&path)?;

    // Dono do diretório deve ser o usuário atual (= dono do arquivo que acabamos de criar)
    // antes de qualquer byte da chave ser gravado.
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if file.metadata()?.uid() != dir_meta.uid() {
            drop(file);
            let _ = fs::remove_file(&path);
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "diretório de chaves temporárias pertence a outro usuário",
            ));
        }
    }

    if let Err(error) = file.write_all(content.as_bytes()).and_then(|_| file.sync_all()) {
        drop(file);
        let _ = fs::remove_file(&path);
        return Err(error);
    }

    Ok(path)
}

/// Remove arquivos `key_*` de um diretório sem seguir symlinks.
fn remove_key_files(dir: &Path) {
    let is_real_dir = fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir());
    if !is_real_dir {
        return;
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let is_key_file = entry.file_name().to_string_lossy().starts_with("key_")
                && entry.file_type().is_ok_and(|kind| kind.is_file());
            if is_key_file {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

pub fn cleanup_old_temp_keys() {
    if let Some(dir) = temp_key_dir() {
        remove_key_files(&dir);
    }
    remove_key_files(&legacy_temp_key_dir());
}

/// shortcut: o ssh roda desacoplado num terminal externo e não há como saber quando
/// ele leu a chave; removemos após um atraso fixo (a chave é lida na autenticação,
/// logo após o connect). Se o usuário demorar mais que isso num prompt anterior
/// (ex.: confirmação de host key), a autenticação por chave falha. Se virar problema,
/// trocar por um ssh-agent efêmero. A limpeza no boot continua como rede de segurança.
const TEMP_KEY_TTL: std::time::Duration = std::time::Duration::from_secs(120);

fn schedule_temp_key_removal(path: PathBuf) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(TEMP_KEY_TTL).await;
        let _ = fs::remove_file(&path);
    });
}

// ─── Construção do comando SSH / Telnet ───────────────────────────────────────

fn build_connection_command(
    protocol: &str,
    host: &str,
    port: u16,
    username: &str,
    auth_method: &str,
    private_key_path: Option<&Path>,
) -> Vec<String> {
    if protocol == "telnet" {
        return vec!["telnet".to_string(), host.to_string(), port.to_string()];
    }

    let mut cmd = vec!["ssh".to_string()];

    if port != 22 {
        cmd.push("-p".to_string());
        cmd.push(port.to_string());
    }

    if auth_method == "privateKey" {
        if let Some(key_path) = private_key_path {
            cmd.push("-i".to_string());
            cmd.push(key_path.to_string_lossy().to_string());
        }
    }

    let target = if username.is_empty() {
        host.to_string()
    } else {
        format!("{username}@{host}")
    };
    // `--` encerra as opções: nada depois dele é interpretado como flag pelo ssh.
    cmd.push("--".to_string());
    cmd.push(target);

    cmd
}

// ─── Spawn no terminal do sistema ────────────────────────────────────────────

/// Quotes one argument as a single POSIX shell word.
///
/// Every argument is quoted, including values that currently contain only
/// "safe" characters. This avoids having to maintain an incomplete list of
/// shell metacharacters and preserves empty arguments as well.
#[cfg(any(target_os = "macos", test))]
fn quote_posix_shell_arg(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', "'\\''"))
}

#[cfg(any(target_os = "macos", test))]
fn build_posix_shell_command(cmd: &[String]) -> String {
    cmd.iter()
        .map(|arg| quote_posix_shell_arg(arg))
        .collect::<Vec<_>>()
        .join(" ")
}

/// Escapes arbitrary text for inclusion in an AppleScript string literal.
#[cfg(any(target_os = "macos", test))]
fn escape_applescript_string(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            '\n' => escaped.push_str("\\n"),
            '\r' => escaped.push_str("\\r"),
            '\t' => escaped.push_str("\\t"),
            _ => escaped.push(ch),
        }
    }
    escaped
}

#[cfg(any(target_os = "macos", test))]
fn build_terminal_applescript(cmd: &[String]) -> String {
    let cmd_str = build_posix_shell_command(cmd);
    format!(
        "tell application \"Terminal\"\n\
             do script \"{}\"\n\
             activate\n\
         end tell",
        escape_applescript_string(&cmd_str)
    )
}

#[cfg(not(any(target_os = "macos", windows)))]
fn spawn_in_terminal(terminal: &TerminalEmulator, cmd: &[String]) -> io::Result<()> {
    let mut all_args: Vec<&str> = terminal.exec_flag.iter().map(String::as_str).collect();
    all_args.extend(cmd.iter().map(String::as_str));

    Command::new(&terminal.name)
        .args(&all_args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;

    Ok(())
}

#[cfg(windows)]
fn spawn_in_terminal(terminal: &TerminalEmulator, cmd: &[String]) -> io::Result<()> {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

    if terminal.name == "wt" {
        // Args separados; `;` (separador do wt) já é rejeitado pela validação de host/usuário.
        Command::new("wt")
            .args(&terminal.exec_flag)
            .args(cmd)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        return Ok(());
    }

    if cmd.is_empty() {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "comando vazio"));
    }
    // `cmd /k` mantém o console aberto após o ssh/telnet sair (erros e alertas de host key
    // continuam visíveis). O comando vai numa variável lida por `!MPCM_CMD!` com expansão
    // atrasada (/v:on): ela ocorre depois que o cmd já reconheceu `& | < > ^ ( )` e `%VAR%`,
    // e o valor expandido não é reprocessado, então operadores, `%` e `!` nele são literais.
    // /d ignora o AutoRun do registro, que poderia alterar o ambiente antes do comando.
    // stdio herdado de propósito: num app GUI os handles são nulos e o processo usa o
    // console novo; Stdio::null() deixaria o ssh sem teclado.
    // O 1º token fica `ssh`/`telnet` (sem caminho); a resolução segura vem do PATH do filho,
    // que recebe o diretório absoluto do executável na frente.
    let path_var = std::env::var("PATH").unwrap_or_default();
    let child_path = path_with_exe_dir(&cmd[0], &path_var, ';', "exe");
    // Diretório seguro (existente) + NoDefaultCurrentDirectoryInExePath evitam binary planting.
    let safe_dir = dirs::home_dir()
        .filter(|d| d.is_dir())
        .or_else(|| {
            std::env::var_os("SystemRoot")
                .map(|r| PathBuf::from(r).join("System32"))
                .filter(|d| d.is_dir())
        });
    // Caminho absoluto: com PATH do filho alterado, a std buscaria cmd.exe nele antes do System32.
    let cmd_exe = cmd_exe_path(std::env::var_os("SystemRoot"));
    let launched = if cmd_exe.is_file() {
        let mut launcher = Command::new(&cmd_exe);
        launcher
            .args(["/d", "/v:on", "/k", "!MPCM_CMD!"])
            .env("MPCM_CMD", build_windows_command_line(cmd))
            .env("NoDefaultCurrentDirectoryInExePath", "1")
            .creation_flags(CREATE_NEW_CONSOLE);
        if let Some(p) = &child_path {
            launcher.env("PATH", p);
        }
        if let Some(dir) = &safe_dir {
            launcher.current_dir(dir);
        }
        launcher.spawn().map(|_| ())
    } else {
        Err(io::Error::new(
            io::ErrorKind::NotFound,
            format!("{} não encontrado", cmd_exe.display()),
        ))
    };
    match launched {
        Ok(()) => Ok(()),
        Err(error) => {
            // Cobre só falha de CreateProcess (AppLocker/SRP/cmd ausente). DisableCMD não falha o
            // spawn (o cmd abre e recusa o prompt): exige `wt` ou uso fora do terminal externo.
            // Sem cmd /k, o console fecha quando o programa termina.
            log::warn!("system_terminal: cmd.exe indisponível ({error}); abrindo o programa direto");
            let program = resolve_exe_in_path(&cmd[0], &path_var, ';', "exe").ok_or_else(|| {
                io::Error::new(
                    io::ErrorKind::NotFound,
                    format!("{}.exe não encontrado em nenhum diretório absoluto do PATH", cmd[0]),
                )
            })?;
            let mut direct = Command::new(program);
            direct.args(&cmd[1..]).creation_flags(CREATE_NEW_CONSOLE);
            if let Some(p) = &child_path {
                direct.env("PATH", p);
            }
            if let Some(dir) = &safe_dir {
                direct.current_dir(dir);
            }
            direct.spawn()?;
            Ok(())
        }
    }
}

/// `%SystemRoot%\System32\cmd.exe` (fallback `C:\Windows`); nunca depende do PATH.
#[cfg(any(windows, test))]
fn cmd_exe_path(system_root: Option<std::ffi::OsString>) -> PathBuf {
    let root = system_root
        .filter(|r| !r.is_empty())
        .unwrap_or_else(|| "C:\\Windows".into());
    PathBuf::from(root).join("System32").join("cmd.exe")
}

/// Procura `name.ext` em diretórios absolutos de `path_var`; relativos/vazios são ignorados.
#[cfg(any(windows, test))]
fn resolve_exe_in_path(name: &str, path_var: &str, sep: char, ext: &str) -> Option<PathBuf> {
    path_var.split(sep).map(PathBuf::from).filter(|d| d.is_absolute()).find_map(|d| {
        let p = d.join(name).with_extension(ext);
        p.is_file().then_some(p)
    })
}

/// PATH do filho com o diretório absoluto de `name.ext` na frente; `None` se não achar.
#[cfg(any(windows, test))]
fn path_with_exe_dir(name: &str, path_var: &str, sep: char, ext: &str) -> Option<String> {
    let exe = resolve_exe_in_path(name, path_var, sep, ext)?;
    Some(format!("{}{sep}{path_var}", exe.parent()?.display()))
}

/// Junta os argumentos numa linha que o CRT do Windows (CommandLineToArgvW) separa de volta
/// nos mesmos argumentos; ex.: caminho da chave com espaços fica entre aspas.
#[cfg(any(windows, test))]
fn build_windows_command_line(cmd: &[String]) -> String {
    cmd.iter()
        .map(|arg| quote_windows_arg(arg))
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(any(windows, test))]
fn quote_windows_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.contains(|c: char| matches!(c, ' ' | '\t' | '"')) {
        return arg.to_string();
    }
    let mut quoted = String::from("\"");
    let mut backslashes = 0;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
            continue;
        }
        // Barras antes de `"` são dobradas e a própria `"` é escapada.
        let count = if ch == '"' { backslashes * 2 + 1 } else { backslashes };
        quoted.extend(std::iter::repeat('\\').take(count));
        quoted.push(ch);
        backslashes = 0;
    }
    // Barras finais são dobradas para não escaparem a aspa de fechamento.
    quoted.extend(std::iter::repeat('\\').take(backslashes * 2));
    quoted.push('"');
    quoted
}

#[cfg(target_os = "macos")]
fn spawn_in_terminal(_terminal: &TerminalEmulator, cmd: &[String]) -> io::Result<()> {
    let script = build_terminal_applescript(cmd);

    Command::new("osascript")
        .arg("-e")
        .arg(&script)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;

    Ok(())
}

// ─── Comando Tauri ────────────────────────────────────────────────────────────

#[tauri::command]
pub fn ssh_launch_system_terminal(
    protocol: String,
    host: String,
    port: u16,
    username: String,
    auth_method: String,
    private_key_content: Option<String>,
    private_key_passphrase: Option<String>,
) -> Result<SystemTerminalLaunchResult, String> {
    let host = host.trim().to_string();
    let username = username.trim().to_string();
    crate::remote_target::validate_host(&host)?;
    crate::remote_target::validate_username(&username)?;

    let private_key_content = private_key_content.map(Zeroizing::new);
    let private_key_passphrase = private_key_passphrase.map(Zeroizing::new);

    let terminal = detect_terminal().ok_or_else(|| {
        "Nenhum emulador de terminal compatível encontrado.\n\
         Instale um dos seguintes: gnome-terminal, konsole, xfce4-terminal, xterm, alacritty."
            .to_string()
    })?;

    // Prepara arquivo de chave no formato OpenSSH nativo (se necessário)
    let temp_key_path = if auth_method == "privateKey" {
        match private_key_content.as_deref() {
            Some(content) => {
                let passphrase = private_key_passphrase.as_deref();
                let normalized = normalize_private_key(content, passphrase.map(|x| x.as_str()))?;
                let path = write_temp_key(&normalized)
                    .map_err(|e| format!("Falha ao gravar chave SSH temporária: {e}"))?;
                Some(path)
            }
            None => None,
        }
    } else {
        None
    };

    let cmd = build_connection_command(
        &protocol,
        &host,
        port,
        &username,
        &auth_method,
        temp_key_path.as_deref(),
    );

    let command_preview = cmd
        .iter()
        .map(|arg| {
            if arg.contains(' ') {
                format!("{arg:?}")
            } else {
                arg.clone()
            }
        })
        .collect::<Vec<_>>()
        .join(" ");

    let spawned = spawn_in_terminal(&terminal, &cmd);
    if let Some(path) = temp_key_path {
        if spawned.is_ok() {
            schedule_temp_key_removal(path);
        } else {
            let _ = fs::remove_file(&path);
        }
    }
    spawned.map_err(|e| format!("Falha ao abrir {}: {e}", terminal.name))?;

    Ok(SystemTerminalLaunchResult {
        terminal: terminal.name,
        command_preview,
    })
}

#[cfg(test)]
mod tests {
    use super::{
        build_connection_command, build_posix_shell_command, build_terminal_applescript,
        build_windows_command_line, path_with_exe_dir, quote_posix_shell_arg, resolve_exe_in_path,
    };

    #[test]
    fn cmd_exe_path_uses_system_root_or_fallback() {
        let sys32 = |r: &str| std::path::PathBuf::from(r).join("System32").join("cmd.exe");
        assert_eq!(super::cmd_exe_path(None), sys32("C:\\Windows"));
        assert_eq!(super::cmd_exe_path(Some("".into())), sys32("C:\\Windows"));
        assert_eq!(super::cmd_exe_path(Some("D:\\WIN".into())), sys32("D:\\WIN"));
    }

    #[test]
    fn resolve_exe_in_path_skips_relative_dirs_and_finds_absolute() {
        let tmp = std::env::temp_dir().join(format!("mpcm-path-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("ssh.exe"), b"").unwrap();
        let path = format!(".:{}", tmp.display());
        assert_eq!(resolve_exe_in_path("ssh", &path, ':', "exe"), Some(tmp.join("ssh.exe")));
        assert_eq!(resolve_exe_in_path("telnet", &path, ':', "exe"), None);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn child_path_prefixes_exe_dir_and_first_token_stays_bare() {
        let tmp = std::env::temp_dir().join(format!("mpcm-path2-{}", std::process::id()));
        std::fs::create_dir_all(&tmp).unwrap();
        std::fs::write(tmp.join("ssh.exe"), b"").unwrap();
        let path = format!("/other:{}", tmp.display());
        assert_eq!(
            path_with_exe_dir("ssh", &path, ':', "exe"),
            Some(format!("{}:{path}", tmp.display()))
        );
        assert_eq!(path_with_exe_dir("telnet", &path, ':', "exe"), None);
        let cmd = build_connection_command("ssh", "h", 22, "u", "password", None);
        assert!(build_windows_command_line(&cmd).starts_with("ssh "));
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn windows_command_line_quotes_only_when_needed() {
        let key = std::path::Path::new(r"C:\Users\John Doe\AppData\Local\Temp\mpcm\key_1");
        let cmd =
            build_connection_command("ssh", "fe80::1%eth0", 2222, "u", "privateKey", Some(key));
        assert_eq!(
            build_windows_command_line(&cmd),
            r#"ssh -p 2222 -i "C:\Users\John Doe\AppData\Local\Temp\mpcm\key_1" -- u@fe80::1%eth0"#
        );
    }

    #[test]
    fn windows_command_line_escapes_quotes_and_backslashes() {
        let args = [r"", r#"a"b"#, r"c d\", r#"e\"f g"#, r"x\y"].map(String::from);
        assert_eq!(
            build_windows_command_line(&args),
            r#""" "a\"b" "c d\\" "e\\\"f g" x\y"#
        );
    }

    #[test]
    fn posix_quotes_normal_and_empty_arguments() {
        assert_eq!(quote_posix_shell_arg("ssh"), "'ssh'");
        assert_eq!(quote_posix_shell_arg("example.com"), "'example.com'");
        assert_eq!(quote_posix_shell_arg(""), "''");
    }

    #[test]
    fn posix_quotes_spaces_and_single_quotes() {
        assert_eq!(quote_posix_shell_arg("two words"), "'two words'");
        assert_eq!(quote_posix_shell_arg("user'name"), "'user'\\''name'");
    }

    #[test]
    fn posix_quotes_shell_metacharacters_and_newline() {
        let arguments = [
            ("host;whoami", "'host;whoami'"),
            ("host|whoami", "'host|whoami'"),
            ("$HOME", "'$HOME'"),
            ("`whoami`", "'`whoami`'"),
            ("line1\nline2", "'line1\nline2'"),
        ];

        for (input, expected) in arguments {
            assert_eq!(quote_posix_shell_arg(input), expected);
        }
    }

    #[test]
    fn quotes_every_argument_in_complete_command() {
        let cmd = vec![
            "ssh".to_string(),
            "-p".to_string(),
            "2222".to_string(),
            "ordinary@example.com".to_string(),
        ];

        assert_eq!(
            build_posix_shell_command(&cmd),
            "'ssh' '-p' '2222' 'ordinary@example.com'"
        );
    }

    #[test]
    fn preserves_common_username_and_ipv6_host_as_one_quoted_argument() {
        let cmd =
            build_connection_command("ssh", "2001:db8::1", 22, "first.last", "password", None);

        assert_eq!(
            build_posix_shell_command(&cmd),
            "'ssh' '--' 'first.last@2001:db8::1'"
        );
    }

    #[test]
    fn ssh_target_comes_last_after_double_dash() {
        let key = std::path::Path::new("/k/key_1");
        let cmd = build_connection_command("ssh", "h", 2222, "u", "privateKey", Some(key));
        assert_eq!(cmd, ["ssh", "-p", "2222", "-i", "/k/key_1", "--", "u@h"]);

        let telnet = build_connection_command("telnet", "h", 23, "", "password", None);
        assert_eq!(telnet, ["telnet", "h", "23"]);
    }

    #[cfg(unix)]
    #[test]
    fn private_dir_rejects_loose_permissions_and_symlinks() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("mpcm-test-{}", uuid::Uuid::new_v4()));
        let dir = base.join("keys");
        assert!(super::ensure_private_dir(&dir).is_ok());
        let mode = std::fs::symlink_metadata(&dir).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o700);

        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(super::ensure_private_dir(&dir).is_err());

        let link = base.join("link");
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        std::os::unix::fs::symlink(&dir, &link).unwrap();
        assert!(super::ensure_private_dir(&link).is_err());

        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn temp_key_is_created_0600_with_content() {
        use std::os::unix::fs::PermissionsExt;
        let path = super::write_temp_key("secret").unwrap();
        let meta = std::fs::symlink_metadata(&path).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "secret");
        assert!(!path.starts_with(super::legacy_temp_key_dir()));
        std::fs::remove_file(&path).unwrap();
    }

    #[test]
    fn applescript_escapes_shell_command_as_string_literal() {
        let cmd = vec![
            "ssh".to_string(),
            "user\"name@host".to_string(),
            "path\\with\\slashes".to_string(),
            "line1\nline2".to_string(),
        ];

        let script = build_terminal_applescript(&cmd);

        assert_eq!(
            script,
            "tell application \"Terminal\"\n\
             do script \"'ssh' 'user\\\"name@host' 'path\\\\with\\\\slashes' 'line1\\nline2'\"\n\
             activate\n\
             end tell"
        );
    }
}
