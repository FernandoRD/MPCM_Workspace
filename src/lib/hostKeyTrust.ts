import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

const UNKNOWN = "HOST_KEY_UNKNOWN:";
const MISMATCH = "HOST_KEY_MISMATCH";

export class HostKeyCancelledError extends Error {}

export function parseUnknownHostKey(error: unknown): string | null {
  const msg = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return msg.startsWith(UNKNOWN) ? msg.slice(UNKNOWN.length) : null;
}

/** Mensagem traduzida para erros de host key; demais erros viram String(error). */
export function describeHostKeyError(error: unknown, t: (key: string) => string): string {
  if (error instanceof HostKeyCancelledError) return t("terminal.hostKey.cancelled");
  if (String(error).includes(MISMATCH)) return t("terminal.hostKey.mismatch");
  return String(error);
}

export interface HostKeyPrompt {
  host: string;
  port: number;
  fingerprint: string;
}

/**
 * Estado do modal de confirmação; `confirm` resolve true/false conforme a escolha do usuário.
 * Pedidos simultâneos entram numa fila FIFO (o modal mostra um por vez); no unmount todos resolvem false.
 */
export function useHostKeyPrompt() {
  const queue = useRef<Array<{ prompt: HostKeyPrompt; resolve: (ok: boolean) => void }>>([]);
  const [prompt, setPrompt] = useState<HostKeyPrompt | null>(null);
  const mounted = useRef(false);
  const confirm = useCallback(
    (p: HostKeyPrompt) =>
      new Promise<boolean>((resolve) => {
        if (!mounted.current) return resolve(false);
        queue.current.push({ prompt: p, resolve });
        if (queue.current.length === 1) setPrompt(p);
      }),
    [],
  );
  // Ignora respostas a um prompt que não está mais na cabeça (ex.: clique duplo confirmaria o seguinte).
  const answer = useCallback((p: HostKeyPrompt, ok: boolean) => {
    if (queue.current[0]?.prompt !== p) return;
    const head = queue.current.shift();
    head?.resolve(ok);
    setPrompt(queue.current[0]?.prompt ?? null);
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const pending = queue.current.splice(0);
      pending.forEach((e) => e.resolve(false));
    };
  }, []);
  return { prompt, confirm, answer };
}

/** Executa `run`; se o host for desconhecido, pede confirmação, confia e repete uma única vez. */
export async function withHostKeyTrust<T>(
  host: string,
  port: number,
  run: () => Promise<T>,
  confirm: (prompt: HostKeyPrompt) => Promise<boolean>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const fingerprint = parseUnknownHostKey(error);
    if (fingerprint === null) throw error;
    if (!(await confirm({ host, port, fingerprint }))) throw new HostKeyCancelledError();
    await invoke("ssh_trust_host", { host, port, fingerprint });
    return run();
  }
}
