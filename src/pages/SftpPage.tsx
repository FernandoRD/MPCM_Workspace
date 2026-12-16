import { useEffect, useState, useCallback, useRef } from "react";
import { useLocation, useParams, useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  Folder,
  FolderUp,
  File,
  FolderPlus,
  FileUp,
  FileDown,
  Pencil,
  Trash2,
  RefreshCw,
  ChevronRight,
  ChevronUp,
  ChevronDown,
  ChevronsUpDown,
  WifiOff,
  RotateCcw,
  Home,
  X,
  Terminal,
  Unplug,
} from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { useSessionsStore } from "@/store/sessions";
import { useHostsStore } from "@/store/hosts";
import { useCredentialsStore } from "@/store/credentials";
import { useSshKeysStore } from "@/store/sshKeys";
import { useSettingsStore } from "@/store/settings";
import { useConnectionLogsStore } from "@/store/connectionLogs";
import { Button } from "@/components/ui/Button";
import { logFrontendError } from "@/lib/logger";
import { describeHostKeyError } from "@/lib/hostKeyTrust";
import { launchTerminalSession } from "@/lib/sessionLauncher";
import { readSessionBootstrap, withStandaloneQuery } from "@/lib/windowMode";

interface SftpPageProps {
  embedded?: boolean;
  embeddedSessionId?: string;
  embeddedHostId?: string;
  embeddedHostAddress?: string;
  onClose?: () => void;
}

interface SftpEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified?: number;
}

interface TransferProgress {
  operation: "upload" | "download";
  fileName: string;
  bytesDone: number;
  bytesTotal: number;
}

interface PendingHostKey {
  host: string;
  port: number;
  fingerprint: string;
}

type Status = "connecting" | "connected" | "disconnected" | "error";
type SortField = "name" | "size" | "modified";
type SortDir = "asc" | "desc";

const SFTP_HOST_KEY_UNKNOWN_PREFIX = "SFTP_HOST_KEY_UNKNOWN:";

function parseUnknownHostKey(error: unknown): PendingHostKey | null {
  if (typeof error !== "string" || !error.startsWith(SFTP_HOST_KEY_UNKNOWN_PREFIX)) {
    return null;
  }

  try {
    const payload: unknown = JSON.parse(error.slice(SFTP_HOST_KEY_UNKNOWN_PREFIX.length));
    if (!payload || typeof payload !== "object") return null;

    const candidate = payload as Record<string, unknown>;
    if (
      typeof candidate.host !== "string" ||
      candidate.host.trim() === "" ||
      typeof candidate.port !== "number" ||
      !Number.isInteger(candidate.port) ||
      candidate.port < 1 ||
      candidate.port > 65535 ||
      typeof candidate.fingerprint !== "string" ||
      candidate.fingerprint.trim() === ""
    ) {
      return null;
    }

    return {
      host: candidate.host,
      port: candidate.port,
      fingerprint: candidate.fingerprint,
    };
  } catch {
    return null;
  }
}

function formatSize(bytes: number): string {
  if (bytes === 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function formatDate(ts?: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

function getPathBaseName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function SftpPage({
  embedded = false,
  embeddedSessionId,
  embeddedHostId,
  embeddedHostAddress,
  onClose,
}: SftpPageProps = {}) {
  const { t } = useTranslation();
  const { tabId: routeTabId } = useParams<{ tabId: string }>();
  const tabId = embeddedSessionId ?? routeTabId;
  const location = useLocation();
  const navigate = useNavigate();

  const tabs = useSessionsStore((s) => s.tabs);
  const ensureSession = useSessionsStore((s) => s.ensureSession);
  const updatePaneStatus = useSessionsStore((s) => s.updatePaneStatus);
  const closeSession = useSessionsStore((s) => s.closeSession);
  const sftpSnapshot = useSessionsStore((s) => (tabId ? s.sftpSnapshots[tabId] : undefined));
  const updateSftpSnapshot = useSessionsStore((s) => s.updateSftpSnapshot);
  const openSession = useSessionsStore((s) => s.openSession);
  const getHost = useHostsStore((s) => s.getHost);
  const setLastConnected = useHostsStore((s) => s.setLastConnected);
  const getCredential = useCredentialsStore((s) => s.getCredential);
  const getSshKey = useSshKeysStore((s) => s.getSshKey);
  const sshSettings = useSettingsStore((s) => s.settings.ssh);
  const sessionOpenMode = useSettingsStore((s) => s.settings.terminal.sessionOpenMode);
  const openLog = useConnectionLogsStore((s) => s.openLog);
  const closeLog = useConnectionLogsStore((s) => s.closeLog);
  const bootstrap = readSessionBootstrap(location.search);
  const standaloneWindow = embedded ? false : bootstrap.standalone;

  const tab = tabs.find((t) => t.id === (embedded ? routeTabId : tabId));
  const host = embeddedHostId ? getHost(embeddedHostId) : tab ? getHost(tab.hostId) : undefined;
  const hostAddress = embeddedHostAddress ?? tab?.hostAddress ?? "";
  const sessionId = tabId!;

  useEffect(() => {
    if (embedded || !tabId || tab || !bootstrap.standalone || !bootstrap.hostId) return;

    ensureSession({
      id: tabId,
      type: "sftp",
      hostId: bootstrap.hostId,
      hostLabel: bootstrap.hostLabel ?? "SFTP",
      hostAddress: bootstrap.hostAddress ?? bootstrap.hostLabel ?? "",
      status: "connecting",
      panes: [],
      splitDirection: "horizontal",
      createdAt: new Date().toISOString(),
    });
  }, [bootstrap.hostAddress, bootstrap.hostId, bootstrap.hostLabel, bootstrap.standalone, embedded, ensureSession, tab, tabId]);

  const [status, setStatus] = useState<Status>("connecting");
  const [currentPath, setCurrentPath] = useState(sftpSnapshot?.currentPath ?? "/");
  const [entries, setEntries] = useState<SftpEntry[]>(sftpSnapshot?.entries ?? []);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [transferProgress, setTransferProgress] = useState<TransferProgress | null>(null);
  const [pendingHostKey, setPendingHostKey] = useState<PendingHostKey | null>(null);
  const [sortField, setSortField] = useState<SortField>("name");
  const [sortDir, setSortDir] = useState<SortDir>("asc");

  // Rename state
  const [renamingPath, setRenamingPath] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);

  // New folder state
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const newFolderInputRef = useRef<HTMLInputElement>(null);

  // Delete confirm state
  const [deletingEntry, setDeletingEntry] = useState<SftpEntry | null>(null);

  const logIdRef = useRef<string | null>(null);

  const updateSftpStatus = useCallback((nextStatus: Status) => {
    if (!embedded) updatePaneStatus(sessionId, nextStatus);
  }, [embedded, sessionId, updatePaneStatus]);

  const loadDir = useCallback(async (path: string) => {
    setLoading(true);
    setError(null);
    try {
      const result = await invoke<SftpEntry[]>("sftp_read_dir", { sessionId, path });
      setEntries(result);
      setCurrentPath(path);
      updateSftpSnapshot(sessionId, { currentPath: path, entries: result });
    } catch (err) {
      const message = String(err);
      setError(message);
      logFrontendError("sftp.loadDir", "Falha ao listar diretório SFTP", err, {
        sessionId,
        path,
      });
    } finally {
      setLoading(false);
    }
  }, [sessionId, updateSftpSnapshot]);

  const connect = useCallback(async () => {
    if (!host) return;
    if (host.protocol !== "ssh") {
      const message = t("sftp.sshOnly");
      setStatus("error");
      setError(message);
      updateSftpStatus("error");
      return;
    }

    setStatus("connecting");
    setError(null);
    const connectedAt = new Date().toISOString();

    const credential = host.credentialId ? getCredential(host.credentialId) : undefined;
    const authMethod = credential?.authMethod ?? host.authMethod ?? "password";
    const username = credential?.username ?? host.username ?? "";
    const password = credential?.password ?? host.passwordRef ?? null;
    const sshKey = credential?.keyId ? getSshKey(credential.keyId) : undefined;
    const privateKeyContent = sshKey?.privateKeyContent ?? null;
    const privateKeyPassphrase = sshKey?.passphrase ?? null;

    // Resolve jump host (se configurado)
    const jumpHost = host.jumpHostId ? getHost(host.jumpHostId) : undefined;
    const jumpCredential = jumpHost?.credentialId
      ? getCredential(jumpHost.credentialId)
      : undefined;
    const jumpSshKey = jumpCredential?.keyId ? getSshKey(jumpCredential.keyId) : undefined;

    try {
      const sessionExists = await invoke<boolean>("sftp_session_exists", { sessionId });
      if (sessionExists) {
        setStatus("connected");
        setError(null);
        updateSftpStatus("connected");
        await loadDir(sftpSnapshot?.currentPath ?? currentPath ?? "/");
        return;
      }

      await invoke("sftp_connect", {
        sessionId,
        host: host.host,
        port: host.port,
        username,
        authMethod,
        password,
        privateKeyContent,
        privateKeyPassphrase,
        sshCompatPreset: host.sshCompat?.preset ?? "modern",
        keepaliveInterval: sshSettings?.keepAliveInterval ?? 60,
        connectionTimeout: sshSettings?.inactivityTimeout ?? 0,
        // Jump host (null quando não configurado)
        jumpHost: jumpHost?.host ?? null,
        jumpPort: jumpHost?.port ?? null,
        jumpUsername: jumpCredential?.username ?? jumpHost?.username ?? null,
        jumpAuthMethod: jumpCredential?.authMethod ?? jumpHost?.authMethod ?? null,
        jumpPassword: jumpCredential?.password ?? jumpHost?.passwordRef ?? null,
        jumpPrivateKeyContent: jumpSshKey?.privateKeyContent ?? null,
        jumpPrivateKeyPassphrase: jumpSshKey?.passphrase ?? null,
      });
      setStatus("connected");
      setLastConnected(host.id);
      updateSftpStatus("connected");
      logIdRef.current = openLog({
        hostId: host.id,
        hostLabel: host.label,
        hostAddress,
        sessionType: "sftp",
        connectedAt,
        status: "connected",
      });
      await loadDir("/");
    } catch (err) {
      const unknownHostKey = parseUnknownHostKey(err);
      if (unknownHostKey) {
        setPendingHostKey(unknownHostKey);
        setError(null);
        return;
      }

      const message = describeHostKeyError(err, t);
      setStatus("error");
      setError(message);
      updateSftpStatus("error");
      openLog({
        hostId: host.id,
        hostLabel: host.label,
        hostAddress,
        sessionType: "sftp",
        connectedAt,
        status: "error",
        message,
      });
      logFrontendError("sftp.connect", "Falha ao conectar sessão SFTP", err, {
        sessionId,
        hostId: host.id,
        host: host.host,
        port: host.port,
      });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentPath, host, hostAddress, loadDir, sessionId, sftpSnapshot?.currentPath, updateSftpStatus]);

  const handleTrustHost = useCallback(async (accepted: boolean) => {
    if (!pendingHostKey) return;

    if (!accepted) {
      setPendingHostKey(null);
      setStatus("error");
      updateSftpStatus("error");
      return;
    }

    try {
      await invoke("ssh_trust_host", {
        host: pendingHostKey.host,
        port: pendingHostKey.port,
        fingerprint: pendingHostKey.fingerprint,
      });
      setPendingHostKey(null);
      setStatus("connecting");
      updateSftpStatus("connecting");
      await connect();
    } catch (err) {
      const message = String(err);
      setPendingHostKey(null);
      setStatus("error");
      setError(message);
      updateSftpStatus("error");
      logFrontendError("sftp.hostKey", "Falha ao confiar na fingerprint SFTP", err, {
        sessionId,
        host: pendingHostKey.host,
        port: pendingHostKey.port,
      });
    }
  }, [connect, pendingHostKey, sessionId, updateSftpStatus]);

  // Conecta ao montar; ao desmontar apenas remove a UI local.
  useEffect(() => {
    void connect();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabId]);

  useEffect(() => {
    const handleBeforeUnload = () => {
      void invoke("sftp_disconnect", { sessionId }).catch(() => {});
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [sessionId]);

  // Listener de progresso de transferência
  useEffect(() => {
    const unlistenPromise = listen<{
      session_id: string;
      operation: string;
      file_name: string;
      bytes_done: number;
      bytes_total: number;
    }>("sftp-progress", (event) => {
      if (event.payload.session_id !== sessionId) return;
      setTransferProgress({
        operation: event.payload.operation as "upload" | "download",
        fileName: event.payload.file_name,
        bytesDone: event.payload.bytes_done,
        bytesTotal: event.payload.bytes_total,
      });
    });
    return () => {
      unlistenPromise.then((fn) => fn());
    };
  }, [sessionId]);

  // Focus rename input when it appears
  useEffect(() => {
    if (renamingPath && renameInputRef.current) renameInputRef.current.focus();
  }, [renamingPath]);

  // Focus new-folder input when it appears
  useEffect(() => {
    if (creatingFolder && newFolderInputRef.current) newFolderInputRef.current.focus();
  }, [creatingFolder]);

  const handleEntryClick = (entry: SftpEntry) => {
    if (entry.is_dir) loadDir(entry.path);
  };

  const handleDownload = async (entry: SftpEntry) => {
    const savePath = await save({ defaultPath: entry.name });
    if (!savePath) return;
    try {
      setTransferProgress({
        operation: "download",
        fileName: entry.name,
        bytesDone: 0,
        bytesTotal: 0,
      });
      await invoke("sftp_download", {
        sessionId,
        remotePath: entry.path,
        localPath: savePath,
      });
    } catch (err) {
      const message = String(err);
      setError(message);
      logFrontendError("sftp.download", "Falha ao baixar arquivo via SFTP", err, {
        sessionId,
        remotePath: entry.path,
        localPath: savePath,
      });
    } finally {
      setTransferProgress(null);
    }
  };

  const handleUpload = async (directory: boolean) => {
    const selection = await open({
      multiple: !directory,
      directory,
      recursive: directory,
    });
    if (!selection) return;
    const localPaths = Array.isArray(selection) ? selection : [selection];
    const fileName = localPaths.length === 1
      ? getPathBaseName(localPaths[0]) || "upload"
      : `${localPaths.length} ${t("sftp.files")}`;
    try {
      setTransferProgress({
        operation: "upload",
        fileName,
        bytesDone: 0,
        bytesTotal: 0,
      });
      await invoke("sftp_upload_items", { sessionId, localPaths, remoteBasePath: currentPath });
      await loadDir(currentPath);
    } catch (err) {
      const message = String(err);
      setError(message);
      logFrontendError("sftp.upload", "Falha ao enviar arquivo via SFTP", err, {
        sessionId,
        localPaths,
        remoteBasePath: currentPath,
      });
    } finally {
      setTransferProgress(null);
    }
  };

  const handleMkdir = async () => {
    if (!newFolderName.trim()) { setCreatingFolder(false); return; }
    const path = currentPath.endsWith("/")
      ? `${currentPath}${newFolderName.trim()}`
      : `${currentPath}/${newFolderName.trim()}`;
    try {
      await invoke("sftp_mkdir", { sessionId, path });
      setCreatingFolder(false);
      setNewFolderName("");
      await loadDir(currentPath);
    } catch (err) {
      const message = String(err);
      setError(message);
      logFrontendError("sftp.mkdir", "Falha ao criar diretório via SFTP", err, {
        sessionId,
        path,
      });
    }
  };

  const handleDelete = async (entry: SftpEntry) => {
    try {
      await invoke("sftp_delete", { sessionId, path: entry.path, isDir: entry.is_dir });
      setDeletingEntry(null);
      await loadDir(currentPath);
    } catch (err) {
      const message = String(err);
      setError(message);
      logFrontendError("sftp.delete", "Falha ao remover item via SFTP", err, {
        sessionId,
        path: entry.path,
        isDir: entry.is_dir,
      });
    }
  };

  const handleDisconnect = useCallback(async () => {
    setError(null);
    try {
      await invoke("sftp_disconnect", { sessionId });
    } catch (err) {
      logFrontendError("sftp.disconnect", "Falha ao desconectar sessão SFTP", err, {
        sessionId,
      });
    } finally {
      if (logIdRef.current) {
        closeLog(logIdRef.current, "disconnected");
        logIdRef.current = null;
      }
      if (embedded) {
        onClose?.();
        return;
      }
      closeSession(sessionId);
      navigate(withStandaloneQuery("/", bootstrap.standalone));
    }
  }, [bootstrap.standalone, closeLog, closeSession, embedded, navigate, onClose, sessionId]);

  const handleReconnect = useCallback(async () => {
    setError(null);
    setStatus("connecting");
    updateSftpStatus("connecting");
    try {
      await invoke("sftp_disconnect", { sessionId });
    } catch (err) {
      logFrontendError("sftp.reconnect", "Falha ao encerrar sessão SFTP antes de reconectar", err, {
        sessionId,
      });
    }
    if (logIdRef.current) {
      closeLog(logIdRef.current, "disconnected");
      logIdRef.current = null;
    }
    await connect();
  }, [closeLog, connect, sessionId, updateSftpStatus]);

  const handleRename = async (entry: SftpEntry) => {
    if (!renameValue.trim() || renameValue === entry.name) {
      setRenamingPath(null);
      return;
    }
    const parent = entry.path.split("/").slice(0, -1).join("/") || "/";
    const newPath = `${parent}/${renameValue.trim()}`;
    try {
      await invoke("sftp_rename", { sessionId, oldPath: entry.path, newPath });
      setRenamingPath(null);
      setRenameValue("");
      await loadDir(currentPath);
    } catch (err) {
      const message = String(err);
      setError(message);
      logFrontendError("sftp.rename", "Falha ao renomear item via SFTP", err, {
        sessionId,
        oldPath: entry.path,
        newPath,
      });
    }
  };

  // Breadcrumb segments
  const breadcrumbs = currentPath === "/"
    ? [{ label: "/", path: "/" }]
    : currentPath.split("/").filter(Boolean).reduce<{ label: string; path: string }[]>(
        (acc, segment) => {
          const prev = acc[acc.length - 1]?.path ?? "";
          return [...acc, { label: segment, path: `${prev}/${segment}` }];
        },
        [{ label: "/", path: "/" }]
      );

  if (!embedded && !tab && bootstrap.standalone && bootstrap.hostId) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-4">
        <p className="text-[var(--text-muted)]">{t("sftp.loadingSession")}</p>
      </div>
    );
  }

  if ((!embedded && !tab) || !host) {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-4">
        <WifiOff size={32} className="text-[var(--text-muted)]" />
        <p className="text-[var(--text-muted)]">{t("sftp.sessionNotFound")}</p>
        {!embedded && (
          <Button onClick={() => navigate(withStandaloneQuery("/", bootstrap.standalone))}>{t("common.back")}</Button>
        )}
      </div>
    );
  }

  if (pendingHostKey) {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--bg-primary)] p-4">
        <div className="flex w-full max-w-md flex-col gap-4 rounded-xl border border-[var(--border)] bg-[var(--bg-secondary)] p-6 shadow-2xl">
          <div className="flex flex-col gap-1">
            <p className="font-semibold text-[var(--text-primary)]">{t("terminal.hostKey.unknownTitle")}</p>
            <p className="text-sm text-[var(--text-muted)]">
              {t("terminal.hostKey.unknownDescription", {
                host: pendingHostKey.host,
                port: pendingHostKey.port,
              })}
            </p>
          </div>
          <div className="rounded-lg border border-[var(--border)] bg-[var(--bg-primary)] px-4 py-3">
            <p className="mb-1 text-xs text-[var(--text-muted)]">{t("terminal.hostKey.fingerprintLabel")}</p>
            <p className="select-all break-all font-mono text-xs text-[var(--text-primary)]">
              {pendingHostKey.fingerprint}
            </p>
          </div>
          <p className="text-xs text-[var(--text-muted)]">{t("terminal.hostKey.warning")}</p>
          <div className="flex justify-end gap-2">
            <button
              onClick={() => void handleTrustHost(false)}
              className="rounded-lg border border-[var(--border)] px-4 py-2 text-sm text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)]"
            >
              {t("terminal.hostKey.reject")}
            </button>
            <button
              onClick={() => void handleTrustHost(true)}
              className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm text-white transition-opacity hover:opacity-90"
            >
              {t("terminal.hostKey.trustAndConnect")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (status === "connecting") {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-3 text-[var(--text-muted)]">
        <RefreshCw size={24} className="animate-spin" />
        <p className="text-sm">{t("sftp.connecting")}</p>
      </div>
    );
  }

  if (status === "disconnected" || status === "error") {
    return (
      <div className="flex flex-col items-center justify-center h-full gap-4">
        <WifiOff size={32} className="text-[var(--danger)]" />
        <p className="text-sm text-[var(--text-primary)]">{t("sftp.disconnected")}</p>
        {error && <p className="text-xs text-[var(--danger)] max-w-xs text-center">{error}</p>}
        <Button size="sm" onClick={() => void handleReconnect()}>
          <RotateCcw size={13} />
          {t("sftp.reconnect")}
        </Button>
      </div>
    );
  }

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortField(field);
      setSortDir("asc");
    }
  };

  const sortedEntries = [...entries].sort((a, b) => {
    // Diretórios sempre primeiro
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1;
    let cmp = 0;
    if (sortField === "name") {
      cmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    } else if (sortField === "size") {
      cmp = (a.size ?? 0) - (b.size ?? 0);
    } else {
      cmp = (a.modified ?? 0) - (b.modified ?? 0);
    }
    return sortDir === "asc" ? cmp : -cmp;
  });

  // Percentual de progresso (0–100), null se tamanho desconhecido
  const progressPct =
    transferProgress && transferProgress.bytesTotal > 0
      ? Math.round((transferProgress.bytesDone / transferProgress.bytesTotal) * 100)
      : null;

  return (
    <div className="flex flex-col h-full overflow-hidden">
      {/* Toolbar */}
      <div className="flex items-center gap-2 px-3 py-2 border-b border-[var(--border)] bg-[var(--bg-secondary)] shrink-0">
        {/* Breadcrumb */}
        <div className="flex items-center gap-1 flex-1 min-w-0 text-sm overflow-x-auto scrollbar-hide">
          {breadcrumbs.map((crumb, idx) => (
            <span key={crumb.path} className="flex items-center gap-1 shrink-0">
              {idx > 0 && <ChevronRight size={12} className="text-[var(--text-muted)]" />}
              <button
                className={`hover:text-[var(--accent)] transition-colors ${
                  idx === breadcrumbs.length - 1
                    ? "text-[var(--text-primary)] font-medium"
                    : "text-[var(--text-muted)]"
                }`}
                onClick={() => loadDir(crumb.path)}
              >
                {idx === 0 ? <Home size={13} /> : crumb.label}
              </button>
            </span>
          ))}
        </div>

        {/* Action buttons */}
        <div className="flex items-center gap-1 shrink-0">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => handleUpload(false)}
            title={t("sftp.uploadFiles")}
            disabled={!!transferProgress}
          >
            <FileUp size={14} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => handleUpload(true)}
            title={t("sftp.uploadFolder")}
            disabled={!!transferProgress}
          >
            <FolderUp size={14} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => { setCreatingFolder(true); setNewFolderName(""); }}
            title={t("sftp.newFolder")}
            disabled={!!transferProgress}
          >
            <FolderPlus size={14} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => loadDir(currentPath)}
            title={t("sftp.refresh")}
            disabled={!!transferProgress}
          >
            <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => void handleReconnect()}
            title={t("sftp.reconnect")}
            disabled={!!transferProgress}
          >
            <RotateCcw size={14} />
          </Button>
          <div className="w-px h-4 bg-[var(--border)] mx-0.5" />
          <Button
            variant="ghost"
            size="sm"
            onClick={async () => {
              const route = await launchTerminalSession({
                hostId: host.id,
                hostLabel: host.label,
                hostAddress,
                openMode: sessionOpenMode,
                openSession,
                standaloneWindow,
              });
              if (route) navigate(route);
            }}
            title={t("sftp.openTerminal")}
            className="gap-1.5 text-xs"
            disabled={embedded}
          >
            <Terminal size={14} />
            {t("sftp.openTerminal")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={handleDisconnect}
            title={t("sftp.disconnect")}
            className="gap-1.5 text-xs text-[var(--danger)] hover:text-[var(--danger)]"
          >
            <Unplug size={14} />
            {t("sftp.disconnect")}
          </Button>
        </div>
      </div>

      {/* Barra de progresso de transferência */}
      {transferProgress && (
        <div className="px-3 py-2 bg-[var(--accent)]/10 border-b border-[var(--accent)]/20 shrink-0">
          <div className="flex items-center justify-between text-xs text-[var(--text-primary)] mb-1">
            <span>
              {transferProgress.operation === "upload" ? (
                <><FileUp size={11} className="inline mr-1" />{t("sftp.upload")}</>
              ) : (
                <><FileDown size={11} className="inline mr-1" />{t("sftp.download")}</>
              )}
              {" — "}{transferProgress.fileName}
            </span>
            <span className="text-[var(--text-muted)] tabular-nums">
              {progressPct !== null
                ? `${progressPct}%`
                : formatSize(transferProgress.bytesDone)}
            </span>
          </div>
          <div className="h-1 rounded-full bg-[var(--border)] overflow-hidden">
            {progressPct !== null ? (
              <div
                className="h-full bg-[var(--accent)] transition-all duration-150"
                style={{ width: `${progressPct}%` }}
              />
            ) : (
              <div className="h-full bg-[var(--accent)] animate-pulse w-1/3" />
            )}
          </div>
        </div>
      )}

      {/* Error banner */}
      {error && (
        <div className="flex items-center gap-2 px-3 py-2 bg-[var(--danger)]/10 border-b border-[var(--danger)]/20 text-[var(--danger)] text-xs shrink-0">
          <span className="flex-1">{error}</span>
          <button onClick={() => setError(null)}><X size={12} /></button>
        </div>
      )}

      {/* File list */}
      <div className="flex-1 overflow-y-auto min-h-0">
        {loading ? (
          <div className="flex items-center justify-center h-full gap-2 text-[var(--text-muted)]">
            <RefreshCw size={16} className="animate-spin" />
            <span className="text-sm">{t("sftp.loading")}</span>
          </div>
        ) : entries.length === 0 ? (
          <div className="flex items-center justify-center h-full text-[var(--text-muted)] text-sm">
            {t("sftp.emptyFolder")}
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="sticky top-0 bg-[var(--bg-secondary)] border-b border-[var(--border)]">
              <tr>
                <th className="text-left px-3 py-2 font-medium w-full">
                  <button
                    className="flex items-center gap-1 text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors select-none"
                    onClick={() => handleSort("name")}
                  >
                    {t("sftp.columns.name")}
                    {sortField === "name"
                      ? sortDir === "asc" ? <ChevronUp size={12} /> : <ChevronDown size={12} />
                      : <ChevronsUpDown size={12} className="opacity-40" />}
                  </button>
                </th>
                <th className="text-right px-3 py-2 font-medium whitespace-nowrap">
                  <button
                    className="flex items-center gap-1 ml-auto text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors select-none"
                    onClick={() => handleSort("size")}
                  >
                    {sortField === "size"
                      ? sortDir === "asc" ? <ChevronUp size={12} /> : <ChevronDown size={12} />
                      : <ChevronsUpDown size={12} className="opacity-40" />}
                    {t("sftp.columns.size")}
                  </button>
                </th>
                <th className="text-right px-3 py-2 font-medium whitespace-nowrap hidden md:table-cell">
                  <button
                    className="flex items-center gap-1 ml-auto text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors select-none"
                    onClick={() => handleSort("modified")}
                  >
                    {sortField === "modified"
                      ? sortDir === "asc" ? <ChevronUp size={12} /> : <ChevronDown size={12} />
                      : <ChevronsUpDown size={12} className="opacity-40" />}
                    {t("sftp.columns.modified")}
                  </button>
                </th>
                <th className="w-20 px-3 py-2" />
              </tr>
            </thead>
            <tbody>
              {/* New folder row */}
              {creatingFolder && (
                <tr className="border-b border-[var(--border)] bg-[var(--accent)]/5">
                  <td className="px-3 py-1.5" colSpan={4}>
                    <div className="flex items-center gap-2">
                      <Folder size={15} className="text-[var(--accent)] shrink-0" />
                      <input
                        ref={newFolderInputRef}
                        value={newFolderName}
                        onChange={(e) => setNewFolderName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") handleMkdir();
                          if (e.key === "Escape") setCreatingFolder(false);
                        }}
                        placeholder={t("sftp.newFolderPlaceholder")}
                        className="flex-1 bg-transparent border-b border-[var(--accent)] outline-none text-sm py-0.5"
                      />
                      <button
                        className="text-xs text-[var(--accent)] hover:underline"
                        onClick={handleMkdir}
                      >
                        OK
                      </button>
                      <button
                        className="text-xs text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        onClick={() => setCreatingFolder(false)}
                      >
                        <X size={12} />
                      </button>
                    </div>
                  </td>
                </tr>
              )}

              {sortedEntries.map((entry) => (
                <tr
                  key={entry.path}
                  className="border-b border-[var(--border)] hover:bg-[var(--bg-hover)] group transition-colors"
                >
                  {/* Name cell */}
                  <td className="px-3 py-1.5">
                    {renamingPath === entry.path ? (
                      <div className="flex items-center gap-2">
                        {entry.is_dir
                          ? <Folder size={15} className="text-[var(--accent)] shrink-0" />
                          : <File size={15} className="text-[var(--text-muted)] shrink-0" />
                        }
                        <input
                          ref={renameInputRef}
                          value={renameValue}
                          onChange={(e) => setRenameValue(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") handleRename(entry);
                            if (e.key === "Escape") setRenamingPath(null);
                          }}
                          className="flex-1 bg-transparent border-b border-[var(--accent)] outline-none text-sm py-0.5"
                        />
                        <button
                          className="text-xs text-[var(--accent)] hover:underline"
                          onClick={() => handleRename(entry)}
                        >
                          OK
                        </button>
                        <button
                          className="text-xs text-[var(--text-muted)]"
                          onClick={() => setRenamingPath(null)}
                        >
                          <X size={12} />
                        </button>
                      </div>
                    ) : (
                      <button
                        className="flex items-center gap-2 w-full text-left"
                        onClick={() => handleEntryClick(entry)}
                      >
                        {entry.is_dir
                          ? <Folder size={15} className="text-[var(--accent)] shrink-0" />
                          : <File size={15} className="text-[var(--text-muted)] shrink-0" />
                        }
                        <span className={`truncate ${entry.is_dir ? "font-medium" : ""}`}>
                          {entry.name}
                        </span>
                      </button>
                    )}
                  </td>

                  {/* Size */}
                  <td className="px-3 py-1.5 text-right text-[var(--text-muted)] whitespace-nowrap tabular-nums">
                    {entry.is_dir ? "—" : formatSize(entry.size)}
                  </td>

                  {/* Modified */}
                  <td className="px-3 py-1.5 text-right text-[var(--text-muted)] whitespace-nowrap hidden md:table-cell">
                    {formatDate(entry.modified)}
                  </td>

                  {/* Actions */}
                  <td className="px-3 py-1.5">
                    <div className="flex items-center justify-end gap-1 opacity-0 group-hover:opacity-100 transition-opacity">
                      {!entry.is_dir && (
                        <button
                          className="p-1 rounded hover:bg-[var(--bg-secondary)] text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
                          title={t("sftp.download")}
                          onClick={(e) => { e.stopPropagation(); handleDownload(entry); }}
                          disabled={!!transferProgress}
                        >
                          <FileDown size={13} />
                        </button>
                      )}
                      <button
                        className="p-1 rounded hover:bg-[var(--bg-secondary)] text-[var(--text-muted)] hover:text-[var(--text-primary)] transition-colors"
                        title={t("sftp.rename")}
                        onClick={(e) => {
                          e.stopPropagation();
                          setRenamingPath(entry.path);
                          setRenameValue(entry.name);
                        }}
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        className="p-1 rounded hover:bg-[var(--bg-secondary)] text-[var(--danger)] transition-colors"
                        title={t("sftp.delete")}
                        onClick={(e) => { e.stopPropagation(); setDeletingEntry(entry); }}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Delete confirm modal */}
      {deletingEntry && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
          <div className="bg-[var(--bg-primary)] border border-[var(--border)] rounded-lg p-5 w-80 shadow-xl">
            <h3 className="font-semibold text-[var(--text-primary)] mb-1">
              {t("sftp.confirmDelete", { name: deletingEntry.name })}
            </h3>
            <p className="text-sm text-[var(--text-muted)] mb-4">{t("sftp.confirmDeleteDesc")}</p>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" size="sm" onClick={() => setDeletingEntry(null)}>
                {t("common.cancel")}
              </Button>
              <Button
                size="sm"
                className="bg-[var(--danger)] hover:bg-[var(--danger)]/90 text-white"
                onClick={() => handleDelete(deletingEntry)}
              >
                {t("sftp.delete")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
