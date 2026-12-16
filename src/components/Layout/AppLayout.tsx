import { useEffect, useState } from "react";
import { Outlet, useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Modal } from "@/components/ui/Modal";
import { CommandPalette } from "@/components/CommandPalette";
import { Sidebar } from "@/components/Sidebar/Sidebar";
import { TabBar } from "@/components/TabBar/TabBar";
import { UpdateBanner } from "@/components/UpdateBanner";
import { isStandaloneWindow } from "@/lib/windowMode";
import { useUIStore } from "@/store/uiStore";
import { useHostsStore } from "@/store/hosts";
import { useCredentialsStore } from "@/store/credentials";
import { useSshKeysStore } from "@/store/sshKeys";
import { useSettingsStore } from "@/store/settings";

function shouldIgnoreCommandPaletteShortcut(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;

  if (
    target.isContentEditable ||
    target.closest("input, textarea, select, [contenteditable='true']") ||
    target.closest(".xterm")
  ) {
    return true;
  }

  return false;
}

/** Falha de carga do banco local: gravações e sync ficam bloqueados até recarregar ou redefinir. */
function LocalLoadErrorBanner() {
  const { t } = useTranslation();
  const hostsFailed = useHostsStore((s) => s.loadError);
  const credentialsFailed = useCredentialsStore((s) => s.loadError);
  const sshKeysFailed = useSshKeysStore((s) => s.loadError);
  const settingsFailed = useSettingsStore((s) => s.loadError);
  const [busy, setBusy] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  if (!hostsFailed && !credentialsFailed && !sshKeysFailed && !settingsFailed) return null;

  const retry = async () => {
    setBusy(true);
    // Cada init captura a própria falha e mantém loadError; o banner some só se todos carregarem.
    await Promise.all([
      hostsFailed && useHostsStore.getState().init(),
      credentialsFailed && useCredentialsStore.getState().init(),
      sshKeysFailed && useSshKeysStore.getState().init(),
      settingsFailed && useSettingsStore.getState().init(),
    ]);
    setBusy(false);
  };

  const resetSettings = async () => {
    setBusy(true);
    setResetError(null);
    try {
      await useSettingsStore.getState().resetSettingsAfterLoadFailure();
      setConfirmReset(false);
    } catch (error) {
      setResetError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      role="alert"
      className="flex items-start gap-3 border-b border-[var(--danger)]/30 bg-[var(--danger)]/5 px-4 py-2"
    >
      <AlertTriangle size={16} className="mt-0.5 shrink-0 text-[var(--danger)]" />
      <p className="flex-1 text-sm text-[var(--danger)]">{t("localLoadError.message")}</p>
      <div className="flex shrink-0 gap-2">
        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void retry()}>
          {t("localLoadError.retry")}
        </Button>
        {settingsFailed && (
          <Button variant="danger" size="sm" disabled={busy} onClick={() => setConfirmReset(true)}>
            {t("localLoadError.resetSettings")}
          </Button>
        )}
      </div>
      <Modal
        open={confirmReset}
        onClose={() => !busy && setConfirmReset(false)}
        title={t("localLoadError.resetSettingsTitle")}
        size="md"
      >
        <div className="flex flex-col gap-4">
          <p className="text-sm text-[var(--text-secondary)]">{t("localLoadError.resetSettingsDescription")}</p>
          {resetError && <p className="text-sm text-[var(--danger)]">{resetError}</p>}
          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setConfirmReset(false)}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" size="sm" disabled={busy} onClick={() => void resetSettings()}>
              {t("localLoadError.resetSettingsConfirm")}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

export function AppLayout() {
  const location = useLocation();
  const standalone = isStandaloneWindow(location.search);
  const commandPaletteOpen = useUIStore((s) => s.commandPaletteOpen);
  const openCommandPalette = useUIStore((s) => s.openCommandPalette);
  const closeCommandPalette = useUIStore((s) => s.closeCommandPalette);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const isShortcut =
        (event.ctrlKey || event.metaKey) &&
        event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "k";

      if (!isShortcut || shouldIgnoreCommandPaletteShortcut(event.target)) return;

      event.preventDefault();
      openCommandPalette();
    };

    window.addEventListener("keydown", onKeyDown, { capture: true });
    return () => window.removeEventListener("keydown", onKeyDown, { capture: true });
  }, [openCommandPalette]);

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--bg-primary)] text-[var(--text-primary)]">
      {!standalone && <Sidebar />}
      <div className="flex flex-1 flex-col min-w-0">
        <LocalLoadErrorBanner />
        <TabBar />
        <main className="flex-1 overflow-auto">
          <Outlet />
        </main>
      </div>
      <CommandPalette open={commandPaletteOpen} onClose={closeCommandPalette} />
      {!standalone && <UpdateBanner />}
    </div>
  );
}
