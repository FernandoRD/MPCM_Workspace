import { useEffect, useRef } from "react";
import { create } from "zustand";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useHostsStore } from "@/store/hosts";
import { useCredentialsStore } from "@/store/credentials";
import { useSshKeysStore } from "@/store/sshKeys";
import { useSettingsStore } from "@/store/settings";
import {
  buildSyncPayload,
  endSync,
  getLastSeenRemote,
  lastSeenRemoteGeneration,
  localSyncContentHash,
  remoteMatchesLastSeen,
  restoredFromBackupPending,
  setLastSeenRemote,
  SyncFile,
  tryBeginSync,
  withRemoteTombstones,
} from "@/lib/sync";
import { fetchRemoteSyncFile, GistNotFoundOnPushError, pushToProvider } from "@/lib/syncProviders";
import { notify } from "@/lib/notifications";
import { APP_NAME } from "@/lib/appInfo";
import { getSessionMasterPassword } from "@/lib/masterPasswordSession";
import { logFrontendEvent } from "@/lib/logger";
import { localVaultLoadFailed } from "@/lib/portableStatePersistence";
import i18n from "@/lib/i18n";

/** Motivo (chave i18n) da pausa atual do sync automático, exibido no card de Sync. Só em memória. */
export const useAutoSyncPauseStore = create<{ reason: string | null }>(() => ({ reason: null }));
const setPauseReason = (reason: string | null) => useAutoSyncPauseStore.setState({ reason });

/**
 * Gerencia o sync automático periódico.
 *
 * Comportamento:
 * - Roda apenas na janela `main`. Janelas standalone de sessão
 *   (`terminal-session-*`, `rdp-session-*`, ...) têm snapshot antigo das stores
 *   e não podem publicar estado.
 * - Só agenda depois que settings, hosts, credenciais e chaves terminaram de
 *   carregar (`initialized`), e recusa push se o vault local estiver vazio.
 * - Não roda se hosts, credenciais, chaves ou settings falharam ao carregar (`loadError`):
 *   a lista vazia não reflete o banco e não pode ser publicada nem usada no merge.
 * - Só inicia depois de existir um primeiro sync manual (`lastSyncAt`). Isso
 *   evita que uma instalação nova faça push de um vault vazio por acidente.
 * - Antes de cada push lê o remoto: se não puder ser lido/validado, aborta. Se
 *   existir e o `syncedAt` dele não for exatamente o último lido/enviado por este
 *   dispositivo (`getLastSeenRemote`), aborta e pede sync manual (não há
 *   merge automático aqui nem comparação de relógios entre dispositivos). Remoto
 *   inexistente (404 / vazio) é recriado.
 * - Se o remoto é o último visto e o conteúdo local não mudou desde o último
 *   pull/push (`localSyncContentHash`), não envia: um push sem mudança geraria
 *   novo `syncedAt` e pausaria o sync automático dos outros dispositivos.
 * - Só faz push (dados locais → provider) quando uma senha mestra foi
 *   configurada. Se o sync de credenciais estiver ativo, exige que a senha
 *   mestra tenha sido informada nesta sessão para cifrar os segredos.
 * - Notifica apenas em caso de erro/bloqueio (sucesso é silencioso); bloqueios
 *   persistentes (vault vazio, remoto alterado) notificam uma vez por mudança; o
 *   motivo da pausa fica em `useAutoSyncPauseStore` para o card de Sync.
 * - O intervalo reinicia automaticamente se as configurações mudarem.
 */
export function useAutoSync() {
  const sync = useSettingsStore((s) => s.settings.sync);
  const security = useSettingsStore((s) => s.settings.security);
  const settingsReady = useSettingsStore((s) => s.initialized);
  const hostsReady = useHostsStore((s) => s.initialized);
  const credentialsReady = useCredentialsStore((s) => s.initialized);
  const sshKeysReady = useSshKeysStore((s) => s.initialized);
  const storesReady = settingsReady && hostsReady && credentialsReady && sshKeysReady;
  // Hooks chamados incondicionalmente (sem curto-circuito entre eles).
  const hostsLoadError = useHostsStore((s) => s.loadError);
  const credentialsLoadError = useCredentialsStore((s) => s.loadError);
  const sshKeysLoadError = useSshKeysStore((s) => s.loadError);
  const settingsLoadError = useSettingsStore((s) => s.loadError);
  const storesLoadFailed = hostsLoadError || credentialsLoadError || sshKeysLoadError || settingsLoadError;
  // Último bloqueio notificado: evita repetir o mesmo aviso a cada intervalo.
  const lastNoticeRef = useRef<string | null>(null);

  useEffect(() => {
    if (getCurrentWindow().label !== "main") return;
    // Re-executa após sync manual (lastSyncAt muda): o motivo anterior pode não valer mais.
    setPauseReason(null);
    if (!storesReady) return;
    if (storesLoadFailed) {
      // Efeito só re-executa quando as deps mudam: um log por transição, sem notificar.
      void logFrontendEvent("warn", "sync.autoSync", "Sync automático desativado: falha ao carregar o vault local");
      if (sync.autoSync) setPauseReason("sync.autoSync.pausedLoadError");
      return;
    }
    if (!sync.autoSync || !sync.provider) return;
    if (!sync.lastSyncAt) return;
    if (!security.masterPasswordSet) {
      notify(APP_NAME, i18n.t("sync.autoSync.blockedNoMasterPassword"));
      return;
    }

    const intervalMs = (sync.autoSyncIntervalMinutes ?? 30) * 60_000;
    // Cleanup do efeito (settings mudaram, sync manual, desmontagem): um runSync em
    // andamento não pode mais publicar pausa nem iniciar push com o snapshot antigo.
    let cancelled = false;

    // `noticeKey` distingue ocorrências (ex.: cada versão remota nova avisa de novo).
    const notifyOnce = (messageKey: string, noticeKey = messageKey) => {
      setPauseReason(messageKey);
      if (lastNoticeRef.current === noticeKey) return;
      lastNoticeRef.current = noticeKey;
      notify(APP_NAME, i18n.t(messageKey));
    };

    const runSync = async () => {
      // Lê as stores no momento do disparo, nunca um snapshot capturado antes.
      const generation = lastSeenRemoteGeneration();
      const currentSettings = useSettingsStore.getState().settings;
      const { updateSync } = useSettingsStore.getState();
      if (localVaultLoadFailed()) return;
      const { hosts } = useHostsStore.getState();
      const { credentials } = useCredentialsStore.getState();
      const { sshKeys } = useSshKeysStore.getState();
      if (!currentSettings.sync.autoSync || !currentSettings.sync.provider) return;
      if (!currentSettings.sync.lastSyncAt) return;
      if (!currentSettings.security.masterPasswordSet) return;

      if (hosts.length === 0 && credentials.length === 0 && sshKeys.length === 0) {
        void logFrontendEvent("warn", "sync.autoSync", "Push automático recusado: vault local vazio");
        notifyOnce("sync.autoSync.emptyVaultNeedsManualPush");
        return;
      }

      const masterPassword = getSessionMasterPassword();
      if (currentSettings.security.syncCredentials && !masterPassword) {
        setPauseReason("sync.autoSync.blockedNeedsSessionPassword");
        notify(APP_NAME, i18n.t("sync.autoSync.blockedNeedsSessionPassword"));
        return;
      }

      // Push/pull manual em andamento: só pula este tick.
      if (!tryBeginSync()) return;
      try {
        // Falha de rede, 401/403 ou formato inválido propaga para o catch: nada é sobrescrito.
        const remote = await fetchRemoteSyncFile(currentSettings.sync);
        const lastSeen = await getLastSeenRemote(currentSettings.sync);
        if (cancelled || !useSettingsStore.getState().settings.sync.autoSync) return;
        if (remote && !remoteMatchesLastSeen(remote, lastSeen?.syncedAt)) {
          const reason = restoredFromBackupPending() ? "sync.autoSync.pausedAfterRestore" : "sync.autoSync.remoteNewer";
          notifyOnce(reason, `${reason}:${remote.syncedAt}`);
          return;
        }
        const localHash = await localSyncContentHash(hosts, credentials, sshKeys, currentSettings);
        if (cancelled) return;
        if (remote && lastSeen?.contentHash === localHash) {
          // Remoto e local iguais ao último sync: nada a enviar.
          lastNoticeRef.current = null;
          setPauseReason(null);
          updateSync({ lastSyncAt: new Date().toISOString() });
          return;
        }

        const payload = await buildSyncPayload(
          hosts,
          credentials,
          sshKeys,
          remote ? withRemoteTombstones(currentSettings, remote) : currentSettings,
          masterPassword
        );
        if (cancelled) return;
        // Backup restaurado durante o sync: não publica o snapshot anterior ao restore.
        if (generation !== lastSeenRemoteGeneration()) return;
        // Daqui em diante o push aconteceu: gistId e lastSeen são gravados mesmo se o
        // efeito for cancelado (senão o próximo tick pausaria pelo próprio push).
        const newGistId = await pushToProvider(currentSettings.sync, payload);
        const pushedSync = newGistId
          ? { ...currentSettings.sync, gist: { ...currentSettings.sync.gist!, gistId: newGistId } }
          : currentSettings.sync;
        if (newGistId) saveCreatedGistId(newGistId);
        await setLastSeenRemote(
          pushedSync,
          (JSON.parse(payload) as SyncFile).syncedAt,
          await localSyncContentHash(hosts, credentials, sshKeys, currentSettings),
          generation
        );
        if (!cancelled) {
          lastNoticeRef.current = null;
          setPauseReason(null);
        }
        updateSync({ lastSyncAt: new Date().toISOString() });
      } catch (e) {
        if (cancelled) return;
        if (e instanceof GistNotFoundOnPushError) {
          notifyOnce("sync.errors.gistNotFoundOnPush");
          return;
        }
        const message = e instanceof Error ? e.message : String(e);
        notify(APP_NAME, i18n.t("sync.autoSync.errorWithMessage", { error: message }));
      } finally {
        endSync();
      }
    };

    const elapsed = Date.now() - new Date(sync.lastSyncAt).getTime();

    let immediateTimer: ReturnType<typeof setTimeout> | null = null;
    if (elapsed >= intervalMs) {
      immediateTimer = setTimeout(runSync, 0);
    }

    const periodicId = setInterval(runSync, intervalMs);

    return () => {
      cancelled = true;
      if (immediateTimer !== null) clearTimeout(immediateTimer);
      clearInterval(periodicId);
    };
  }, [
    storesReady,
    storesLoadFailed,
    sync.autoSync,
    sync.provider,
    sync.autoSyncIntervalMinutes,
    sync.lastSyncAt,
    security.masterPasswordSet,
    security.syncCredentials,
  ]);
}

/**
 * Grava o gistId criado no `gist` ATUAL da store (não numa cópia de antes do POST,
 * que reverteria um token editado nesse meio-tempo) e só se ainda não houver um.
 */
export function saveCreatedGistId(gistId: string): void {
  const { settings, updateSync } = useSettingsStore.getState();
  const gist = settings.sync.gist;
  if (gist && !gist.gistId) updateSync({ gist: { ...gist, gistId } });
}
