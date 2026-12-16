//! Validação de alvos remotos (host / usuário) antes de virarem argumentos de
//! processos externos (ssh, telnet, clientes VNC/RDP). Os valores podem vir de
//! sync, backup, CSV ou ssh_config, então são tratados como não confiáveis.

/// Limite de tamanho do host: 253 é o máximo de um FQDN e também cobre com folga
/// IPv6 com colchetes e zone id (ex.: `[fe80::1%enp0s31f6]`).
const MAX_HOST_LEN: usize = 253;

const USERNAME_FORBIDDEN: &[char] = &[
    '&', '|', '<', '>', '^', '"', '\'', ';', '`', '$', '(', ')', '%', '!', '*', '?', '{', '}',
];

/// Aceita hostname, IPv4 e IPv6 (com ou sem colchetes, com `%zone`).
pub fn validate_host(host: &str) -> Result<(), String> {
    if host.is_empty() {
        return Err("host is empty".to_string());
    }
    if host.len() > MAX_HOST_LEN {
        return Err(format!("host is longer than {MAX_HOST_LEN} characters"));
    }
    if host.starts_with('-') {
        return Err("host must not start with '-'".to_string());
    }
    if let Some(c) = host
        .chars()
        .find(|c| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '%' | '[' | ']' | '-')))
    {
        return Err(format!("host contains forbidden character {c:?}"));
    }
    // `%` só como zone id IPv6: `%VAR%` seria expandido por cmd.exe / Windows Terminal.
    if let Some((addr, zone)) = host.split_once('%') {
        let zone = if addr.starts_with('[') {
            zone.strip_suffix(']').unwrap_or(zone)
        } else {
            zone
        };
        let zone_ok = !zone.is_empty()
            && zone
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
        if !addr.contains(':') || !zone_ok {
            return Err("'%' is only allowed as an IPv6 zone id".to_string());
        }
    }
    Ok(())
}

/// Usuário vazio é aceito (usuário opcional). Permite `DOMÍNIO\user` e `user@realm`.
pub fn validate_username(username: &str) -> Result<(), String> {
    if username.starts_with('-') {
        return Err("username must not start with '-'".to_string());
    }
    if let Some(c) = username
        .chars()
        .find(|c| c.is_control() || c.is_whitespace() || USERNAME_FORBIDDEN.contains(c))
    {
        return Err(format!("username contains forbidden character {c:?}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{validate_host, validate_username};

    #[test]
    fn rejects_malicious_hosts() {
        for host in [
            "",
            "-oProxyCommand=x",
            "x&calc&",
            "a\nb",
            "host;id",
            "\"q\"",
            "host name",
            "$(id)",
            "a\tb",
            "host%x",
            "%PATH%",
            "fe80::1%ProgramFiles%",
            "fe80::1%",
            "fe80::1%eth0]",
            "[fe80::1%eth0%x]",
        ] {
            assert!(validate_host(host).is_err(), "should reject {host:?}");
        }
        assert!(validate_host(&"a".repeat(254)).is_err());
    }

    #[test]
    fn accepts_valid_hosts() {
        for host in [
            "example.com",
            "my_host.local",
            "10.0.0.1",
            "2001:db8::1",
            "fe80::1%eth0",
            "[2001:db8::1]",
            "[fe80::1%eth0]",
            "srv-01",
        ] {
            assert!(validate_host(host).is_ok(), "should accept {host:?}");
        }
    }

    #[test]
    fn rejects_malicious_usernames() {
        for user in [
            "-oProxyCommand=x",
            "x&calc&",
            "a\nb",
            "a\rb",
            "a\tb",
            "a b",
            "host;id",
            "\"q\"",
            "'q'",
            "a|b",
            "a`id`",
            "$USER",
            "%PATH%",
            "a!b",
            "a*",
            "a?",
            "{a}",
            "(a)",
            "a<b>",
            "a^b",
        ] {
            assert!(validate_username(user).is_err(), "should reject {user:?}");
        }
    }

    #[test]
    fn accepts_valid_usernames() {
        for user in ["", "root", "first.last", "svc_user-1", "DOMAIN\\user", "user@realm"] {
            assert!(validate_username(user).is_ok(), "should accept {user:?}");
        }
    }

    #[test]
    fn error_does_not_echo_whole_value() {
        let err = validate_host("secret-part;id").unwrap_err();
        assert!(!err.contains("secret-part"));
    }
}
