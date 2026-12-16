//! Utilitários SSH compartilhados entre `ssh.rs` e `sftp.rs`.

use std::borrow::Cow;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use russh::{cipher, client, compression, kex, mac, Preferred};
use russh_keys::key::PublicKey;

// ─── Algoritmos legado ────────────────────────────────────────────────────────

// KEX: inclui DH-Group14-SHA1 para servidores com OpenSSH ≤ 7
static LEGACY_KEX: &[kex::Name] = &[
    kex::CURVE25519,
    kex::CURVE25519_PRE_RFC_8731,
    kex::DH_G16_SHA512,
    kex::DH_G14_SHA256,
    kex::ECDH_SHA2_NISTP256,
    kex::ECDH_SHA2_NISTP384,
    kex::ECDH_SHA2_NISTP521,
    kex::DH_G14_SHA1,
];

// KEX muito legado: adiciona DH-Group1-SHA1 (CentOS 5, RHEL 5)
static VERY_LEGACY_KEX: &[kex::Name] = &[
    kex::CURVE25519,
    kex::CURVE25519_PRE_RFC_8731,
    kex::DH_G16_SHA512,
    kex::DH_G14_SHA256,
    kex::ECDH_SHA2_NISTP256,
    kex::ECDH_SHA2_NISTP384,
    kex::ECDH_SHA2_NISTP521,
    kex::DH_G14_SHA1,
    kex::DH_G1_SHA1,
];

static LEGACY_CIPHER: &[cipher::Name] = &[
    cipher::CHACHA20_POLY1305,
    cipher::AES_256_GCM,
    cipher::AES_256_CTR,
    cipher::AES_192_CTR,
    cipher::AES_128_CTR,
    cipher::AES_256_CBC,
    cipher::AES_192_CBC,
    cipher::AES_128_CBC,
];

static LEGACY_MAC: &[mac::Name] = &[
    mac::HMAC_SHA256_ETM,
    mac::HMAC_SHA512_ETM,
    mac::HMAC_SHA256,
    mac::HMAC_SHA512,
    mac::HMAC_SHA1_ETM,
    mac::HMAC_SHA1,
];

static LEGACY_KEY: &[russh_keys::key::Name] = &[
    russh_keys::key::ED25519,
    russh_keys::key::ECDSA_SHA2_NISTP256,
    russh_keys::key::ECDSA_SHA2_NISTP384,
    russh_keys::key::ECDSA_SHA2_NISTP521,
    russh_keys::key::RSA_SHA2_256,
    russh_keys::key::RSA_SHA2_512,
    russh_keys::key::SSH_RSA,
];

static LEGACY_COMPRESSION: &[compression::Name] = &[compression::NONE];

// ─── Configuração SSH ─────────────────────────────────────────────────────────

/// Constrói um `client::Config` com preset de compatibilidade, keepalive e timeout.
/// Compartilhado entre sessões SSH de terminal e SFTP.
pub fn build_ssh_config(
    preset: &str,
    keepalive_secs: u32,
    timeout_secs: u32,
) -> Arc<client::Config> {
    let mut config = client::Config::default();

    match preset {
        "legacy" => {
            config.preferred = Preferred {
                kex: Cow::Borrowed(LEGACY_KEX),
                key: Cow::Borrowed(LEGACY_KEY),
                cipher: Cow::Borrowed(LEGACY_CIPHER),
                mac: Cow::Borrowed(LEGACY_MAC),
                compression: Cow::Borrowed(LEGACY_COMPRESSION),
            };
        }
        "very-legacy" => {
            config.preferred = Preferred {
                kex: Cow::Borrowed(VERY_LEGACY_KEX),
                key: Cow::Borrowed(LEGACY_KEY),
                cipher: Cow::Borrowed(LEGACY_CIPHER),
                mac: Cow::Borrowed(LEGACY_MAC),
                compression: Cow::Borrowed(LEGACY_COMPRESSION),
            };
        }
        _ => {} // "modern" ou desconhecido → padrão seguro
    }

    if keepalive_secs > 0 {
        config.keepalive_interval = Some(Duration::from_secs(keepalive_secs as u64));
        config.keepalive_max = 3;
    }

    if timeout_secs > 0 {
        config.inactivity_timeout = Some(Duration::from_secs(timeout_secs as u64));
    }

    Arc::new(config)
}

// ─── Known hosts ───────────────────────────────────────────────────────────

fn known_hosts_path(data_dir: &Path) -> PathBuf {
    data_dir.join("known_hosts.json")
}

/// Lê `known_hosts.json`. Arquivo ausente = mapa vazio; arquivo ilegível ou
/// corrompido = erro (falha fechada), para nunca sobrescrever chaves confiáveis.
pub fn read_known_hosts(data_dir: &Path) -> Result<HashMap<String, String>, String> {
    let path = known_hosts_path(data_dir);
    match std::fs::read_to_string(&path) {
        Ok(content) => serde_json::from_str(&content).map_err(|e| {
            format!(
                "known_hosts.json is corrupted at {}: {e}. Rename or delete the file to start over (every host will ask for fingerprint confirmation again).",
                path.display()
            )
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
        Err(e) => Err(format!("Falha ao ler known_hosts ({}): {e}", path.display())),
    }
}

/// Grava de forma atômica: arquivo temporário no mesmo diretório + `rename`.
pub fn save_known_hosts(data_dir: &Path, hosts: &HashMap<String, String>) -> Result<(), String> {
    use std::io::Write;

    let path = known_hosts_path(data_dir);
    let json = serde_json::to_string_pretty(hosts).map_err(|e| e.to_string())?;
    let tmp = data_dir.join(format!(
        ".known_hosts.json.{}-{}.tmp",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or_default()
    ));
    let result = std::fs::File::create(&tmp)
        .and_then(|mut file| {
            file.write_all(json.as_bytes())?;
            file.sync_all()
        })
        .and_then(|_| std::fs::rename(&tmp, &path));
    if let Err(e) = result {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Falha ao gravar known_hosts ({}): {e}", path.display()));
    }
    Ok(())
}

// ─── Utilitários de string ────────────────────────────────────────────────────

pub fn trim_owned(value: String) -> String {
    value.trim().to_string()
}

pub fn trim_optional_owned(value: Option<String>) -> Option<String> {
    value.and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

pub fn format_host_key(host: &str, port: u16) -> String {
    format!("[{}]:{}", host, port)
}

// ─── Handler estrito para known_hosts ──────────────────────────────────────────

#[derive(Debug, PartialEq, Eq)]
enum HostKeyVerification {
    Trusted,
    Unknown,
    Mismatch,
}

fn classify_host_key(stored: Option<&str>, fingerprint: &str) -> HostKeyVerification {
    match stored {
        None => HostKeyVerification::Unknown,
        Some(stored) if stored == fingerprint => HostKeyVerification::Trusted,
        Some(_) => HostKeyVerification::Mismatch,
    }
}

/// Motivo pelo qual o handler estrito rejeitou a chave, com a fingerprint recebida.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostKeyRejection {
    Unknown(String),
    Mismatch(String),
}

pub type CapturedRejection = Arc<std::sync::Mutex<Option<HostKeyRejection>>>;

/// Erro de contrato com o frontend (`src/lib/hostKeyTrust.ts`):
/// `HOST_KEY_UNKNOWN:<fingerprint>` ou `HOST_KEY_MISMATCH:<fingerprint recebida>`.
pub fn host_key_rejection_error(captured: &CapturedRejection) -> Option<String> {
    let rejection = captured.lock().ok()?.clone()?;
    Some(match rejection {
        HostKeyRejection::Unknown(fingerprint) => format!("HOST_KEY_UNKNOWN:{fingerprint}"),
        HostKeyRejection::Mismatch(fingerprint) => format!("HOST_KEY_MISMATCH:{fingerprint}"),
    })
}

/// Handler russh que valida a chave apresentada contra `known_hosts`.
///
/// Rejeita hosts desconhecidos (sem TOFU) e chaves divergentes, registrando o motivo e a
/// fingerprint para o chamador pedir confirmação (`ssh_trust_host`) ou alertar sobre MITM.
pub struct KnownHostsHandler {
    pub host_key: String,
    pub known_hosts: Arc<std::sync::Mutex<HashMap<String, String>>>,
    rejection: CapturedRejection,
}

impl KnownHostsHandler {
    pub fn new_strict(
        host: &str,
        port: u16,
        known_hosts: Arc<std::sync::Mutex<HashMap<String, String>>>,
        rejection: CapturedRejection,
    ) -> Self {
        Self {
            host_key: format_host_key(host, port),
            known_hosts,
            rejection,
        }
    }
}

#[async_trait]
impl client::Handler for KnownHostsHandler {
    type Error = russh::Error;

    async fn check_server_key(
        &mut self,
        server_public_key: &PublicKey,
    ) -> Result<bool, Self::Error> {
        let fingerprint = server_public_key.fingerprint();
        let kh = self
            .known_hosts
            .lock()
            .expect("known_hosts mutex não pode ser envenenado");
        let rejection = match classify_host_key(kh.get(&self.host_key).map(String::as_str), &fingerprint) {
            HostKeyVerification::Trusted => return Ok(true),
            HostKeyVerification::Mismatch => {
                // Fingerprint diferente — possível MITM
                log::warn!(
                    "ssh: host key divergente para {} (recebida {fingerprint})",
                    self.host_key
                );
                HostKeyRejection::Mismatch(fingerprint)
            }
            HostKeyVerification::Unknown => HostKeyRejection::Unknown(fingerprint),
        };
        *self
            .rejection
            .lock()
            .expect("rejeição de host key mutex não pode ser envenenado") = Some(rejection);
        Err(russh::Error::WrongServerSig)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        classify_host_key, host_key_rejection_error, read_known_hosts, save_known_hosts,
        CapturedRejection, HostKeyRejection, HostKeyVerification,
    };
    use std::collections::HashMap;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "mpcm-known-hosts-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn missing_known_hosts_is_empty_and_corrupted_fails_closed() {
        let dir = temp_dir("parse");
        assert!(read_known_hosts(&dir).unwrap().is_empty());
        std::fs::write(dir.join("known_hosts.json"), "{ not json").unwrap();
        let error = read_known_hosts(&dir).unwrap_err();
        assert!(error.contains(&dir.join("known_hosts.json").display().to_string()));
        assert!(error.contains("Rename or delete"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn save_known_hosts_round_trips_without_leaving_temp_files() {
        let dir = temp_dir("save");
        let hosts = HashMap::from([("[h]:22".to_string(), "SHA256:abc".to_string())]);
        save_known_hosts(&dir, &hosts).unwrap();
        assert_eq!(read_known_hosts(&dir).unwrap(), hosts);
        let entries: Vec<_> = std::fs::read_dir(&dir).unwrap().collect();
        assert_eq!(entries.len(), 1, "somente known_hosts.json deve restar");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn classifies_unknown_host_without_trusting_it() {
        assert_eq!(
            classify_host_key(None, "SHA256:new"),
            HostKeyVerification::Unknown
        );
    }

    #[test]
    fn accepts_matching_fingerprint() {
        assert_eq!(
            classify_host_key(Some("SHA256:known"), "SHA256:known"),
            HostKeyVerification::Trusted
        );
    }

    #[test]
    fn rejection_errors_follow_frontend_contract() {
        let captured = CapturedRejection::default();
        assert_eq!(host_key_rejection_error(&captured), None);
        *captured.lock().unwrap() = Some(HostKeyRejection::Unknown("SHA256:new".into()));
        assert_eq!(
            host_key_rejection_error(&captured).as_deref(),
            Some("HOST_KEY_UNKNOWN:SHA256:new")
        );
        *captured.lock().unwrap() = Some(HostKeyRejection::Mismatch("SHA256:changed".into()));
        assert_eq!(
            host_key_rejection_error(&captured).as_deref(),
            Some("HOST_KEY_MISMATCH:SHA256:changed")
        );
    }

    #[test]
    fn rejects_mismatching_fingerprint() {
        assert_eq!(
            classify_host_key(Some("SHA256:known"), "SHA256:changed"),
            HostKeyVerification::Mismatch
        );
    }
}
