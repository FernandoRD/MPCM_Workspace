use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Instant, SystemTime};

use cfg_if::cfg_if;
use russh::client;
use russh_sftp::client::SftpSession;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

use crate::ssh_common::{
    build_ssh_config, host_key_rejection_error, read_known_hosts, trim_optional_owned, trim_owned,
    CapturedRejection, HostKeyRejection, KnownHostsHandler,
};
use crate::AppState;

const SFTP_HOST_KEY_UNKNOWN_PREFIX: &str = "SFTP_HOST_KEY_UNKNOWN:";

// ─── Eventos emitidos ao frontend ─────────────────────────────────────────────

#[derive(Clone, Serialize)]
pub struct SftpProgressEvent {
    pub session_id: String,
    /// "upload" | "download"
    pub operation: String,
    pub file_name: String,
    pub bytes_done: u64,
    /// 0 = desconhecido
    pub bytes_total: u64,
}

// ─── Tipos retornados ao frontend ─────────────────────────────────────────────

#[derive(Clone, Serialize)]
pub struct SftpEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size: u64,
    /// Unix timestamp (segundos)
    pub modified: Option<u64>,
}

#[derive(Serialize)]
struct SftpUnknownHostKeyPayload<'a> {
    host: &'a str,
    port: u16,
    fingerprint: &'a str,
}

// ─── Conexão SFTP ─────────────────────────────────────────────────────────────

struct SftpConnection {
    target_host: String,
    target_port: u16,
    username: String,
    auth_method: String,
    compat_preset: String,
    jump_host: Option<String>,
    /// Mantém a sessão SSH do host alvo viva
    _handle: client::Handle<KnownHostsHandler>,
    /// Mantém a sessão SSH do jump host viva (quando usado)
    _jump_handle: Option<client::Handle<KnownHostsHandler>>,
    sftp: SftpSession,
}

impl SftpConnection {
    fn context(&self, session_id: &str) -> String {
        match self.jump_host.as_deref() {
            Some(jump_host) => format!(
                "session={session_id} target={}@{}:{} auth={} preset={} jump={jump_host}",
                self.username,
                self.target_host,
                self.target_port,
                self.auth_method,
                self.compat_preset
            ),
            None => format!(
                "session={session_id} target={}@{}:{} auth={} preset={}",
                self.username,
                self.target_host,
                self.target_port,
                self.auth_method,
                self.compat_preset
            ),
        }
    }
}

// ─── Gerenciador ──────────────────────────────────────────────────────────────

pub struct SftpManager {
    sessions: HashMap<String, Arc<Mutex<SftpConnection>>>,
}

impl SftpManager {
    pub fn new() -> Self {
        Self {
            sessions: HashMap::new(),
        }
    }
}

// ─── Helper de autenticação ───────────────────────────────────────────────────

async fn authenticate(
    session: &mut client::Handle<KnownHostsHandler>,
    username: &str,
    auth_method: &str,
    password: Option<String>,
    private_key_content: Option<String>,
    private_key_passphrase: Option<String>,
    log_context: &str,
) -> Result<bool, String> {
    match auth_method {
        "password" => {
            log::info!("sftp: autenticando com senha {log_context}");
            let pwd = password.ok_or("Senha não informada")?;
            session
                .authenticate_password(username, pwd)
                .await
                .map_err(|e| log_error(format!("Erro ao autenticar com senha ({log_context})"), e))
        }
        "privateKey" => {
            log::info!("sftp: autenticando com chave privada {log_context}");
            let content = private_key_content.ok_or("Conteúdo da chave não informado")?;
            let key = russh_keys::decode_secret_key(&content, private_key_passphrase.as_deref())
                .map_err(|e| {
                    log_error(
                        format!("Falha ao decodificar chave privada ({log_context})"),
                        e,
                    )
                })?;
            session
                .authenticate_publickey(username, Arc::new(key))
                .await
                .map_err(|e| {
                    log_error(
                        format!("Erro ao autenticar com chave privada ({log_context})"),
                        e,
                    )
                })
        }
        "agent" => {
            log::info!("sftp: autenticando com SSH agent {log_context}");
            cfg_if! {
                if #[cfg(unix)] {
                    use russh_keys::agent::client::AgentClient;
                    let mut agent = AgentClient::connect_env()
                        .await
                        .map_err(|_| {
                            let message =
                                format!("Não foi possível conectar ao agente SSH ({log_context}).");
                            log::error!("{message}");
                            message
                        })?;
                    let ids = agent
                        .request_identities()
                        .await
                        .map_err(|e| {
                            log_error(
                                format!("Erro ao listar identidades do agente SSH ({log_context})"),
                                e,
                            )
                        })?;
                    log::info!(
                        "sftp: agente SSH retornou {} identidades {log_context}",
                        ids.len()
                    );
                    let mut ok = false;
                    for id in ids {
                        let (returned_agent, result) =
                            session.authenticate_future(username, id, agent).await;
                        agent = returned_agent;
                        if result.unwrap_or(false) {
                            ok = true;
                            break;
                        }
                    }
                    Ok(ok)
                } else {
                    let message =
                        format!("Agente SSH não suportado nesta plataforma ({log_context}).");
                    log::error!("{message}");
                    Err(message)
                }
            }
        }
        _ => {
            let message =
                format!("Método de autenticação desconhecido: {auth_method} ({log_context})");
            log::error!("{message}");
            Err(message)
        }
    }
}

fn log_error(context: String, error: impl std::fmt::Display) -> String {
    let message = format!("{context}: {error}");
    log::error!("{message}");
    message
}

fn unknown_host_key_error(host: &str, port: u16, fingerprint: &str) -> String {
    let payload = SftpUnknownHostKeyPayload {
        host,
        port,
        fingerprint,
    };
    let json =
        serde_json::to_string(&payload).expect("payload de fingerprint SFTP deve ser serializável");
    format!("{SFTP_HOST_KEY_UNKNOWN_PREFIX}{json}")
}

fn connection_error(
    host: &str,
    port: u16,
    context: String,
    error: impl std::fmt::Display,
    rejection: &CapturedRejection,
) -> String {
    match rejection.lock().ok().and_then(|captured| captured.clone()) {
        Some(HostKeyRejection::Unknown(fingerprint)) => {
            log::warn!("sftp: host desconhecido requer confirmação ({context})");
            unknown_host_key_error(host, port, &fingerprint)
        }
        Some(HostKeyRejection::Mismatch(_)) => {
            log::warn!("sftp: host key divergente ({context})");
            host_key_rejection_error(rejection).unwrap_or_else(|| log_error(context, error))
        }
        None => log_error(context, error),
    }
}

async fn get_connection(
    state: &State<'_, AppState>,
    session_id: &str,
) -> Result<Arc<Mutex<SftpConnection>>, String> {
    let mgr = state.sftp.lock().await;
    mgr.sessions.get(session_id).cloned().ok_or_else(|| {
        let message = format!("Sessão SFTP não encontrada: session={session_id}");
        log::warn!("sftp: {message}");
        message
    })
}

// ─── Delete recursivo ─────────────────────────────────────────────────────────

fn sftp_remove_recursive<'a>(
    sftp: &'a SftpSession,
    path: &'a str,
) -> Pin<Box<dyn Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(async move {
        let entries = sftp.read_dir(path).await.map_err(|e| {
            log_error(
                format!("Erro ao listar '{path}' durante delete recursivo"),
                e,
            )
        })?;

        for entry in entries {
            let name = entry.file_name().to_string();
            if name == "." || name == ".." {
                continue;
            }
            let child = if path.ends_with('/') {
                format!("{}{}", path, name)
            } else {
                format!("{}/{}", path, name)
            };
            if entry.metadata().is_dir() {
                sftp_remove_recursive(sftp, &child).await?;
            } else {
                sftp.remove_file(&child).await.map_err(|e| {
                    log_error(
                        format!("Erro ao remover '{child}' durante delete recursivo"),
                        e,
                    )
                })?;
            }
        }

        sftp.remove_dir(path).await.map_err(|e| {
            log_error(
                format!("Erro ao remover diretório '{path}' durante delete recursivo"),
                e,
            )
        })
    })
}

// ─── Comandos Tauri ───────────────────────────────────────────────────────────

#[tauri::command]
pub async fn sftp_connect(
    state: State<'_, AppState>,
    session_id: String,
    host: String,
    port: u16,
    username: String,
    auth_method: String,
    password: Option<String>,
    private_key_content: Option<String>,
    private_key_passphrase: Option<String>,
    ssh_compat_preset: Option<String>,
    keepalive_interval: Option<u32>,
    connection_timeout: Option<u32>,
    // Jump host (opcional)
    jump_host: Option<String>,
    jump_port: Option<u16>,
    jump_username: Option<String>,
    jump_auth_method: Option<String>,
    jump_password: Option<String>,
    jump_private_key_content: Option<String>,
    jump_private_key_passphrase: Option<String>,
) -> Result<(), String> {
    let host = trim_owned(host);
    let username = trim_owned(username);
    let jump_host = trim_optional_owned(jump_host);
    let jump_username = trim_optional_owned(jump_username);
    let data_dir = state
        .storage
        .lock()
        .map_err(|e| e.to_string())?
        .data_dir
        .clone();
    let known_hosts_map = read_known_hosts(&data_dir)?;
    let known_hosts = Arc::new(std::sync::Mutex::new(known_hosts_map));

    let preset = ssh_compat_preset.as_deref().unwrap_or("modern");
    let keepalive = keepalive_interval.unwrap_or(0);
    let timeout = connection_timeout.unwrap_or(30);
    let config = build_ssh_config(preset, keepalive, timeout);
    let connect_context = match jump_host.as_deref() {
        Some(jump_host) => format!(
            "session={session_id} target={}@{}:{} auth={} preset={} timeout={} keepalive={} jump={}{}",
            username,
            host,
            port,
            auth_method,
            preset,
            timeout,
            keepalive,
            jump_host,
            jump_port
                .map(|value| format!(":{value}"))
                .unwrap_or_else(|| ":22".to_string())
        ),
        None => format!(
            "session={session_id} target={}@{}:{} auth={} preset={} timeout={} keepalive={}",
            username,
            host,
            port,
            auth_method,
            preset,
            timeout,
            keepalive
        ),
    };

    log::info!("sftp: connect iniciado {connect_context}");

    // ─── Conecta ao host alvo (direto ou via jump host) ────────────────────────

    let (mut session, jump_handle) = if let Some(ref jhost) = jump_host {
        let jport = jump_port.unwrap_or(22);
        let jusername = jump_username.as_deref().unwrap_or(&username);
        let jauth = jump_auth_method.as_deref().unwrap_or("password");
        let jump_context = format!(
            "session={session_id} jump_target={}@{}:{} auth={}",
            jusername, jhost, jport, jauth
        );

        log::info!("sftp: conectando ao jump host {jump_context}");

        let unknown_jump_fingerprint = CapturedRejection::default();
        let mut jump_session = client::connect(
            config.clone(),
            format!("{}:{}", jhost, jport),
            KnownHostsHandler::new_strict(
                jhost,
                jport,
                known_hosts.clone(),
                unknown_jump_fingerprint.clone(),
            ),
        )
        .await
        .map_err(|e| {
            connection_error(
                jhost,
                jport,
                format!("Erro ao conectar ao jump host '{jhost}' ({jump_context})"),
                e,
                &unknown_jump_fingerprint,
            )
        })?;

        let ok = authenticate(
            &mut jump_session,
            jusername,
            jauth,
            jump_password,
            jump_private_key_content,
            jump_private_key_passphrase,
            &jump_context,
        )
        .await?;
        if !ok {
            let message = format!("Autenticação no jump host falhou ({jump_context}).");
            log::error!("{message}");
            return Err(message);
        }
        log::info!("sftp: jump host autenticado {jump_context}");

        // Abre túnel TCP para o host alvo através do jump host
        let channel = jump_session
            .channel_open_direct_tcpip(&host, port as u32, "127.0.0.1", 0)
            .await
            .map_err(|e| {
                log_error(
                    format!("Erro ao abrir túnel do jump host para {host}:{port} ({jump_context})"),
                    e,
                )
            })?;
        log::info!(
            "sftp: túnel via jump host estabelecido session={session_id} target={host}:{port}"
        );

        // Conecta o SSH do alvo através do túnel
        let unknown_target_fingerprint = CapturedRejection::default();
        let target_session = client::connect_stream(
            config.clone(),
            channel.into_stream(),
            KnownHostsHandler::new_strict(
                &host,
                port,
                known_hosts.clone(),
                unknown_target_fingerprint.clone(),
            ),
        )
        .await
        .map_err(|e| {
            connection_error(
                &host,
                port,
                format!("Erro ao conectar ao host via jump ({connect_context})"),
                e,
                &unknown_target_fingerprint,
            )
        })?;

        (target_session, Some(jump_session))
    } else {
        log::info!(
            "sftp: conectando diretamente ao host session={session_id} target={host}:{port}"
        );
        let unknown_target_fingerprint = CapturedRejection::default();
        let s = client::connect(
            config.clone(),
            format!("{}:{}", host, port),
            KnownHostsHandler::new_strict(
                &host,
                port,
                known_hosts.clone(),
                unknown_target_fingerprint.clone(),
            ),
        )
        .await
        .map_err(|e| {
            connection_error(
                &host,
                port,
                format!("Erro ao conectar ({connect_context})"),
                e,
                &unknown_target_fingerprint,
            )
        })?;
        (s, None)
    };

    // ─── Autentica no host alvo ────────────────────────────────────────────────

    let ok = authenticate(
        &mut session,
        &username,
        &auth_method,
        password,
        private_key_content,
        private_key_passphrase,
        &connect_context,
    )
    .await?;
    if !ok {
        let message = format!("Autenticação falhou. Verifique as credenciais ({connect_context}).");
        log::error!("{message}");
        return Err(message);
    }
    log::info!("sftp: autenticação concluída {connect_context}");

    // ─── Abre sessão SFTP ──────────────────────────────────────────────────────

    let channel = session
        .channel_open_session()
        .await
        .map_err(|e| log_error(format!("Erro ao abrir canal SFTP ({connect_context})"), e))?;

    channel.request_subsystem(true, "sftp").await.map_err(|e| {
        log_error(
            format!("Erro ao iniciar subsistema SFTP ({connect_context})"),
            e,
        )
    })?;

    let sftp = SftpSession::new(channel.into_stream()).await.map_err(|e| {
        log_error(
            format!("Erro ao iniciar sessão SFTP ({connect_context})"),
            e,
        )
    })?;

    let conn = Arc::new(Mutex::new(SftpConnection {
        target_host: host.clone(),
        target_port: port,
        username: username.clone(),
        auth_method: auth_method.clone(),
        compat_preset: preset.to_string(),
        jump_host: jump_host.clone(),
        _handle: session,
        _jump_handle: jump_handle,
        sftp,
    }));

    state.sftp.lock().await.sessions.insert(session_id, conn);

    log::info!("sftp: sessão conectada com sucesso {connect_context}");
    Ok(())
}

#[tauri::command]
pub async fn sftp_read_dir(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> Result<Vec<SftpEntry>, String> {
    let started = Instant::now();
    let conn_arc = get_connection(&state, &session_id).await?;
    let conn = conn_arc.lock().await;
    let context = conn.context(&session_id);
    log::info!("sftp: list_dir iniciado {context} path='{path}'");

    let entries = conn.sftp.read_dir(&path).await.map_err(|e| {
        log_error(
            format!("Erro ao listar diretório ({context}) path='{path}'"),
            e,
        )
    })?;

    let mut result: Vec<SftpEntry> = entries
        .into_iter()
        .filter_map(|entry| {
            let name = entry.file_name().to_string();
            if name == "." || name == ".." {
                return None;
            }
            let meta = entry.metadata();
            let full_path = if path.ends_with('/') {
                format!("{}{}", path, name)
            } else {
                format!("{}/{}", path, name)
            };
            let modified = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
                .map(|d| d.as_secs());

            Some(SftpEntry {
                is_dir: meta.is_dir(),
                size: meta.len(),
                modified,
                name,
                path: full_path,
            })
        })
        .collect();

    // Diretórios primeiro, depois arquivos, ambos em ordem alfabética
    result.sort_by(|a, b| match (a.is_dir, b.is_dir) {
        (true, false) => std::cmp::Ordering::Less,
        (false, true) => std::cmp::Ordering::Greater,
        _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
    });

    log::info!(
        "sftp: list_dir concluído {context} path='{}' entries={} elapsed_ms={}",
        path,
        result.len(),
        started.elapsed().as_millis()
    );
    Ok(result)
}

#[tauri::command]
pub async fn sftp_download(
    state: State<'_, AppState>,
    app: AppHandle,
    session_id: String,
    remote_path: String,
    local_path: String,
) -> Result<(), String> {
    state
        .rate_limiter
        .check("sftp_download", 30, std::time::Duration::from_secs(60))
        .map_err(|e| {
            log::warn!(
                "sftp: download bloqueado por rate limit session={} remote='{}': {}",
                session_id,
                remote_path,
                e
            );
            e
        })?;
    let started = Instant::now();
    let conn_arc = get_connection(&state, &session_id).await?;
    let conn = conn_arc.lock().await;
    let context = conn.context(&session_id);

    let file_name = remote_path
        .split('/')
        .next_back()
        .unwrap_or(&remote_path)
        .to_string();

    log::info!(
        "sftp: download iniciado {context} remote='{}' local='{}'",
        remote_path,
        local_path
    );

    // Obtém tamanho do arquivo remoto para barra de progresso
    let bytes_total = conn
        .sftp
        .metadata(&remote_path)
        .await
        .map(|m| m.len())
        .unwrap_or_else(|error| {
            log::warn!(
                "sftp: não foi possível obter tamanho do arquivo remoto ({context}) remote='{}': {}",
                remote_path,
                error
            );
            0
        });

    let mut remote_file = conn.sftp.open(&remote_path).await.map_err(|e| {
        log_error(
            format!("Erro ao abrir arquivo remoto ({context}) remote='{remote_path}'"),
            e,
        )
    })?;

    let mut local_file = tokio::fs::File::create(&local_path).await.map_err(|e| {
        log_error(
            format!("Erro ao criar arquivo local ({context}) local='{local_path}'"),
            e,
        )
    })?;

    let mut buf = vec![0u8; 65536];
    let mut bytes_done = 0u64;

    loop {
        let n = remote_file.read(&mut buf).await.map_err(|e| {
            log_error(
                format!("Erro ao ler arquivo remoto ({context}) remote='{remote_path}'"),
                e,
            )
        })?;
        if n == 0 {
            break;
        }
        local_file.write_all(&buf[..n]).await.map_err(|e| {
            log_error(
                format!("Erro ao gravar arquivo local ({context}) local='{local_path}'"),
                e,
            )
        })?;

        bytes_done += n as u64;
        let _ = app.emit(
            "sftp-progress",
            SftpProgressEvent {
                session_id: session_id.clone(),
                operation: "download".into(),
                file_name: file_name.clone(),
                bytes_done,
                bytes_total,
            },
        );
    }

    log::info!(
        "sftp: download concluído {context} remote='{}' local='{}' bytes={} elapsed_ms={}",
        remote_path,
        local_path,
        bytes_done,
        started.elapsed().as_millis()
    );
    Ok(())
}

fn join_remote_path(parent: &str, name: &str) -> String {
    format!("{}/{}", parent.trim_end_matches('/'), name)
}

fn validate_unique_upload_names(local_paths: &[PathBuf]) -> Result<(), String> {
    let mut remote_names = HashSet::new();
    for local_path in local_paths {
        let name = local_path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| format!("Caminho local inválido para upload: {}", local_path.display()))?;
        if !remote_names.insert(name) {
            return Err(format!(
                "Não é possível enviar itens com o mesmo nome para o mesmo diretório remoto: {name}"
            ));
        }
    }
    Ok(())
}

#[cfg(test)]
mod upload_path_tests {
    use std::path::PathBuf;

    use super::{join_remote_path, validate_unique_upload_names};

    #[test]
    fn joins_remote_paths_without_a_double_separator() {
        assert_eq!(join_remote_path("/tmp/", "archive"), "/tmp/archive");
        assert_eq!(join_remote_path("/", "archive"), "/archive");
    }

    #[test]
    fn rejects_upload_items_with_duplicate_remote_names() {
        let paths = vec![PathBuf::from("/tmp/first/report.csv"), PathBuf::from("/tmp/second/report.csv")];
        assert!(validate_unique_upload_names(&paths).is_err());
    }
}

async fn ensure_remote_dir(sftp: &SftpSession, path: &str, context: &str) -> Result<(), String> {
    if sftp.metadata(path).await.is_ok() {
        return Ok(());
    }

    sftp.create_dir(path).await.map_err(|e| {
        log_error(
            format!("Erro ao criar diretório remoto ({context}) path='{path}'"),
            e,
        )
    })
}

async fn upload_file(
    sftp: &SftpSession,
    app: &AppHandle,
    session_id: &str,
    local_path: &Path,
    remote_path: &str,
    context: &str,
) -> Result<(), String> {
    let local_path_display = local_path.to_string_lossy();
    let file_name = local_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or(&local_path_display)
        .to_string();

    log::info!(
        "sftp: upload iniciado {context} local='{}' remote='{}'",
        local_path_display,
        remote_path
    );

    let mut local_file = tokio::fs::File::open(local_path).await.map_err(|e| {
        log_error(
            format!("Erro ao abrir arquivo local ({context}) local='{local_path_display}'"),
            e,
        )
    })?;

    // Obtém tamanho do arquivo local para barra de progresso
    let bytes_total = local_file
        .metadata()
        .await
        .map(|m| m.len())
        .unwrap_or_else(|error| {
            log::warn!(
                "sftp: não foi possível obter tamanho do arquivo local ({context}) local='{}': {}",
                local_path_display,
                error
            );
            0
        });

    let mut remote_file = sftp.create(remote_path).await.map_err(|e| {
        log_error(
            format!("Erro ao criar arquivo remoto ({context}) remote='{remote_path}'"),
            e,
        )
    })?;

    let mut buf = vec![0u8; 65536];
    let mut bytes_done = 0u64;

    loop {
        let n = local_file.read(&mut buf).await.map_err(|e| {
            log_error(
                format!("Erro ao ler arquivo local ({context}) local='{local_path_display}'"),
                e,
            )
        })?;
        if n == 0 {
            break;
        }
        remote_file.write_all(&buf[..n]).await.map_err(|e| {
            log_error(
                format!(
                    "Erro ao enviar dados para o arquivo remoto ({context}) remote='{remote_path}'"
                ),
                e,
            )
        })?;

        bytes_done += n as u64;
        let _ = app.emit(
            "sftp-progress",
            SftpProgressEvent {
                session_id: session_id.to_string(),
                operation: "upload".into(),
                file_name: file_name.clone(),
                bytes_done,
                bytes_total,
            },
        );
    }

    log::info!(
        "sftp: upload concluído {context} local='{}' remote='{}' bytes={}",
        local_path_display,
        remote_path,
        bytes_done
    );
    Ok(())
}

async fn upload_path(
    sftp: &SftpSession,
    app: &AppHandle,
    session_id: &str,
    local_path: PathBuf,
    remote_path: String,
    context: &str,
) -> Result<(), String> {
    let metadata = tokio::fs::symlink_metadata(&local_path)
        .await
        .map_err(|e| {
            log_error(
                format!(
                    "Erro ao inspecionar caminho local ({context}) path='{}'",
                    local_path.display()
                ),
                e,
            )
        })?;

    if metadata.file_type().is_symlink() {
        return Err(format!(
            "Links simbólicos não são suportados no upload de pastas: {}",
            local_path.display()
        ));
    }
    if metadata.is_file() {
        return upload_file(sftp, app, session_id, &local_path, &remote_path, context).await;
    }
    if !metadata.is_dir() {
        return Err(format!(
            "Caminho local não é arquivo ou pasta: {}",
            local_path.display()
        ));
    }

    ensure_remote_dir(sftp, &remote_path, context).await?;
    let mut pending = vec![(local_path, remote_path)];
    while let Some((local_dir, remote_dir)) = pending.pop() {
        let mut entries = tokio::fs::read_dir(&local_dir).await.map_err(|e| {
            log_error(
                format!(
                    "Erro ao listar pasta local ({context}) path='{}'",
                    local_dir.display()
                ),
                e,
            )
        })?;
        while let Some(entry) = entries.next_entry().await.map_err(|e| {
            log_error(
                format!(
                    "Erro ao ler entrada da pasta ({context}) path='{}'",
                    local_dir.display()
                ),
                e,
            )
        })? {
            let entry_path = entry.path();
            let entry_name = entry.file_name().to_string_lossy().into_owned();
            let remote_entry_path = join_remote_path(&remote_dir, &entry_name);
            let entry_metadata = tokio::fs::symlink_metadata(&entry_path).await.map_err(|e| {
                log_error(
                    format!(
                        "Erro ao inspecionar entrada local ({context}) path='{}'",
                        entry_path.display()
                    ),
                    e,
                )
            })?;
            if entry_metadata.file_type().is_symlink() {
                return Err(format!(
                    "Links simbólicos não são suportados no upload de pastas: {}",
                    entry_path.display()
                ));
            }
            if entry_metadata.is_dir() {
                ensure_remote_dir(sftp, &remote_entry_path, context).await?;
                pending.push((entry_path, remote_entry_path));
            } else if entry_metadata.is_file() {
                upload_file(
                    sftp,
                    app,
                    session_id,
                    &entry_path,
                    &remote_entry_path,
                    context,
                )
                .await?;
            }
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_upload_items(
    state: State<'_, AppState>,
    app: AppHandle,
    session_id: String,
    local_paths: Vec<String>,
    remote_base_path: String,
) -> Result<(), String> {
    if local_paths.is_empty() {
        return Ok(());
    }
    let local_paths: Vec<PathBuf> = local_paths.into_iter().map(PathBuf::from).collect();
    validate_unique_upload_names(&local_paths)?;
    state
        .rate_limiter
        .check("sftp_upload", 30, std::time::Duration::from_secs(60))
        .map_err(|e| {
            log_error(
                format!("sftp: upload bloqueado por rate limit session={session_id}"),
                e,
            )
        })?;
    let started = Instant::now();
    let conn_arc = get_connection(&state, &session_id).await?;
    let conn = conn_arc.lock().await;
    let context = conn.context(&session_id);

    for local_path in local_paths {
        let name = local_path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or_else(|| {
                format!(
                    "Caminho local inválido para upload: {}",
                    local_path.display()
                )
            })?;
        let remote_path = join_remote_path(&remote_base_path, name);
        upload_path(
            &conn.sftp,
            &app,
            &session_id,
            local_path,
            remote_path,
            &context,
        )
        .await?;
    }
    log::info!(
        "sftp: upload de itens concluído {context} elapsed_ms={}",
        started.elapsed().as_millis()
    );
    Ok(())
}

#[tauri::command]
pub async fn sftp_upload(
    state: State<'_, AppState>,
    app: AppHandle,
    session_id: String,
    local_path: String,
    remote_path: String,
) -> Result<(), String> {
    state
        .rate_limiter
        .check("sftp_upload", 30, std::time::Duration::from_secs(60))
        .map_err(|e| {
            log_error(
                format!("sftp: upload bloqueado por rate limit session={session_id}"),
                e,
            )
        })?;
    let conn_arc = get_connection(&state, &session_id).await?;
    let conn = conn_arc.lock().await;
    let context = conn.context(&session_id);
    upload_file(
        &conn.sftp,
        &app,
        &session_id,
        Path::new(&local_path),
        &remote_path,
        &context,
    )
    .await
}

#[tauri::command]
pub async fn sftp_mkdir(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
) -> Result<(), String> {
    let conn_arc = get_connection(&state, &session_id).await?;
    let conn = conn_arc.lock().await;
    let context = conn.context(&session_id);
    log::info!("sftp: mkdir iniciado {context} path='{path}'");
    conn.sftp.create_dir(&path).await.map_err(|e| {
        log_error(
            format!("Erro ao criar diretório ({context}) path='{path}'"),
            e,
        )
    })?;
    log::info!("sftp: mkdir concluído {context} path='{path}'");
    Ok(())
}

#[tauri::command]
pub async fn sftp_delete(
    state: State<'_, AppState>,
    session_id: String,
    path: String,
    is_dir: bool,
) -> Result<(), String> {
    let conn_arc = get_connection(&state, &session_id).await?;
    let conn = conn_arc.lock().await;
    let context = conn.context(&session_id);
    log::info!(
        "sftp: delete iniciado {context} path='{}' is_dir={}",
        path,
        is_dir
    );
    if is_dir {
        // Delete recursivo: remove conteúdo antes do diretório
        sftp_remove_recursive(&conn.sftp, &path).await
    } else {
        conn.sftp.remove_file(&path).await.map_err(|e| {
            log_error(
                format!("Erro ao remover arquivo ({context}) path='{path}'"),
                e,
            )
        })
    }?;
    log::info!("sftp: delete concluído {context} path='{path}'");
    Ok(())
}

#[tauri::command]
pub async fn sftp_rename(
    state: State<'_, AppState>,
    session_id: String,
    old_path: String,
    new_path: String,
) -> Result<(), String> {
    let conn_arc = get_connection(&state, &session_id).await?;
    let conn = conn_arc.lock().await;
    let context = conn.context(&session_id);
    log::info!(
        "sftp: rename iniciado {context} from='{}' to='{}'",
        old_path,
        new_path
    );
    conn.sftp.rename(&old_path, &new_path).await.map_err(|e| {
        log_error(
            format!("Erro ao renomear ({context}) from='{old_path}' to='{new_path}'"),
            e,
        )
    })?;
    log::info!(
        "sftp: rename concluído {context} from='{}' to='{}'",
        old_path,
        new_path
    );
    Ok(())
}

#[tauri::command]
pub async fn sftp_disconnect(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let removed = state.sftp.lock().await.sessions.remove(&session_id);
    if let Some(conn_arc) = removed {
        let conn = conn_arc.lock().await;
        log::info!("sftp: sessão removida {}", conn.context(&session_id));
    } else {
        log::warn!("sftp: disconnect chamado para sessão inexistente session={session_id}");
    }
    Ok(())
}

#[tauri::command]
pub async fn sftp_session_exists(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<bool, String> {
    let exists = state.sftp.lock().await.sessions.contains_key(&session_id);
    log::debug!(
        "sftp: session_exists session={} exists={}",
        session_id,
        exists
    );
    Ok(exists)
}

#[cfg(test)]
mod tests {
    use super::{unknown_host_key_error, SFTP_HOST_KEY_UNKNOWN_PREFIX};

    #[test]
    fn unknown_host_key_error_identifies_host_port_and_fingerprint() {
        let error = unknown_host_key_error("jump\"host:internal", 2222, "SHA256:abc/def+ghi=");
        let json = error
            .strip_prefix(SFTP_HOST_KEY_UNKNOWN_PREFIX)
            .expect("prefixo SFTP ausente");
        let payload: serde_json::Value = serde_json::from_str(json).expect("payload SFTP inválido");

        assert_eq!(payload["host"], "jump\"host:internal");
        assert_eq!(payload["port"], 2222);
        assert_eq!(payload["fingerprint"], "SHA256:abc/def+ghi=");
    }
}
