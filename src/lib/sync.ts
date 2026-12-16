/**
 * SSH Vault — Sincronização Remota
 *
 * Formato do pacote de sync (vault.json no provider):
 * {
 *   "app": "ssh-vault",
 *   "version": 1,
 *   "syncedAt": "ISO 8601",
 *   "hosts": [...],            // metadados dos hosts (sem senhas)
 *   "credentials": [...],      // metadados das credenciais (sem password/passphrase)
 *   "settings": { themeId, locale, terminal },
 *   "encryptedSecrets": {      // presente se syncCredentials=true
 *     "version": 1,
 *     "salt": "<base64>",
 *     "nonce": "<base64>",
 *     "ciphertext": "<base64>" // JSON cifrado de { credId: { password?, passphrase? } }
 *   }
 * }
 */

import { invoke } from "@tauri-apps/api/core";
import {
  AppSettings,
  Credential,
  EncryptedCredentials,
  HostEntry,
  SshKey,
} from "@/types";
import {
  buildPortableSettings,
  buildTransferSecretsPayload,
  DeepPartial,
  hydrateCredentials,
  hydrateHosts,
  hydrateSshKeys,
  mergePortableSettings,
  PortableSyncSettings,
  sanitizeCredentials,
  sanitizeHosts,
  sanitizeSshKeys,
  TransferSecretsPayload,
} from "@/lib/portableState";
import {
  parseEncryptedCredentialsJson,
  parsePortableStateFile,
  parseTransferSecretsPayload,
} from "@/lib/portableStateSchema";
import { PortableStateSnapshot } from "@/lib/portableStatePersistence";

// ─── Tipos ────────────────────────────────────────────────────────────────────

export interface SyncFile {
  app: "ssh-vault";
  version: 1;
  syncedAt: string;
  hosts: HostEntry[];
  /** Tombstones de hosts removidos, por id -> ISO date */
  deletedHosts?: Record<string, string>;
  /** Credenciais sem segredos sensíveis */
  credentials: Credential[];
  /** Chaves SSH sem material privado */
  sshKeys: SshKey[];
  /**
   * Blocos e subcampos ausentes no JSON remoto (arquivo de versão antiga) ficam
   * `undefined`: o merge mantém o local em vez de aplicar os padrões do schema.
   */
  settings: DeepPartial<PortableSyncSettings>;
  /** Presente quando segredos foram exportados com criptografia (senha mestra) */
  encryptedSecrets?: EncryptedCredentials;
}

export interface SyncResult {
  hostsAdded: number;
  hostsUpdated: number;
  credentialsAdded: number;
  credentialsUpdated: number;
  sshKeysAdded: number;
  sshKeysUpdated: number;
  /**
   * true se o estado mesclado contém algo que o remoto não tem (item só local, local
   * mais novo, tombstone diferente): o remoto precisa receber um push.
   */
  divergesFromRemote: boolean;
  /** `localSyncContentHash` do snapshot efetivamente gravado pelo commit. */
  contentHash: string;
}

const TOMBSTONE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

function timestamp(value: string | undefined): number {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeDeletedHosts(
  deletedHosts: Record<string, string> | undefined,
  now = Date.now()
): Record<string, string> {
  const entries = Object.entries(deletedHosts ?? {}).filter(([id, deletedAt]) => {
    const deletedTs = timestamp(deletedAt);
    return Boolean(id) && deletedTs > 0 && now - deletedTs <= TOMBSTONE_RETENTION_MS;
  });

  return Object.fromEntries(entries);
}

function mergeDeletedHosts(
  localDeletedHosts: Record<string, string> | undefined,
  remoteDeletedHosts: Record<string, string> | undefined
): Record<string, string> {
  const merged = normalizeDeletedHosts(localDeletedHosts);
  for (const [id, deletedAt] of Object.entries(normalizeDeletedHosts(remoteDeletedHosts))) {
    if (timestamp(deletedAt) > timestamp(merged[id])) {
      merged[id] = deletedAt;
    }
  }
  return merged;
}

function shouldDeleteHost(host: HostEntry | undefined, deletedAt: string | undefined): boolean {
  if (!deletedAt) return false;
  if (!host) return true;
  return timestamp(deletedAt) >= timestamp(host.updatedAt || host.createdAt);
}

/** Mantém o local só quando ambos têm `updatedAt` válido e o local é mais recente; senão o remoto vence (comportamento anterior). */
function localIsNewer(local: { updatedAt?: string } | undefined, remote: { updatedAt?: string }): boolean {
  const localTs = timestamp(local?.updatedAt);
  const remoteTs = timestamp(remote.updatedAt);
  return localTs > 0 && remoteTs > 0 && localTs > remoteTs;
}

function mergeById<T extends { id: string; updatedAt?: string }>(local: T[], remote: T[]) {
  const byId = new Map(local.map((item) => [item.id, item]));
  let added = 0;
  let updated = 0;
  for (const remoteItem of remote) {
    const localItem = byId.get(remoteItem.id);
    if (localIsNewer(localItem, remoteItem)) continue;
    if (localItem) updated++;
    else added++;
    byId.set(remoteItem.id, remoteItem);
  }
  return { items: Array.from(byId.values()), added, updated };
}

/**
 * Settings para montar um push: tombstones locais explícitos + os já publicados
 * no remoto (exclusões explícitas de outros dispositivos). Nunca infere exclusão.
 */
export function withRemoteTombstones(settings: AppSettings, remote: SyncFile): AppSettings {
  return {
    ...settings,
    sync: {
      ...settings.sync,
      deletedHosts: mergeDeletedHosts(
        settings.sync.deletedHosts,
        remote.deletedHosts ?? remote.settings?.sync?.deletedHosts
      ),
    },
  };
}

// ─── Remoto inexistente / última versão vista ────────────────────────────────

/** Prefixo estável emitido por src-tauri/src/sync.rs (HTTP 404 ou vault.json ausente no Gist). */
export const SYNC_REMOTE_NOT_FOUND = "SYNC_REMOTE_NOT_FOUND";

export function isRemoteNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.startsWith(SYNC_REMOTE_NOT_FOUND);
}

/**
 * Corpo vazio, `null` ou `{}` (endpoints custom sem arquivo ainda) não contém
 * hosts nem tombstones: sobrescrevê-lo não perde dados, então equivale a remoto
 * inexistente. Qualquer outro conteúdo passa pela validação normal.
 */
export function isEmptyRemotePayload(text: string): boolean {
  if (text.trim() === "") return true;
  try {
    const value: unknown = JSON.parse(text);
    return value === null || (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0);
  } catch {
    return false;
  }
}

/** Identifica o destino de sync (sem segredos). Mudou o destino, muda a chave. */
export function syncTargetKey(sync: AppSettings["sync"]): string {
  switch (sync.provider) {
    case "githubGist":
      return `githubGist:${sync.gist?.gistId ?? ""}`;
    case "s3":
      return `s3:${sync.s3?.endpoint ?? ""}|${sync.s3?.region ?? ""}|${sync.s3?.bucket ?? ""}`;
    case "webdav":
      return `webdav:${sync.webdav?.url ?? ""}|${sync.webdav?.path || "vault.json"}`;
    case "custom":
      return `custom:${sync.custom?.url ?? ""}`;
    default:
      return "";
  }
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** JSON com chaves ordenadas: a ordem de inserção das stores não altera o hash. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : v
  );
}

function sortById<T extends { id: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * SHA-256 do conteúdo público local que um push publicaria (o mesmo que vai em
 * texto claro no arquivo), sem `syncedAt` e sem segredos: nenhum segredo entra no hash.
 * Listas ordenadas por `id`: a ordem em memória após merge difere da ordem do banco.
 * shortcut: mudança só em segredos de settings (tokens de sync, verificationPayload)
 * não altera o hash nem dispara push automático; senhas/chaves/TOTP alteram `updatedAt`.
 * shortcut: `lastConnectedAt` (uso local) fica fora do hash, então só viaja junto com
 * outra mudança; se virar dado que precisa sincronizar sozinho, inclua-o de volta.
 */
export function localSyncContentHash(
  hosts: HostEntry[],
  credentials: Credential[],
  sshKeys: SshKey[],
  settings: AppSettings
): Promise<string> {
  return sha256Hex(
    canonicalJson({
      hosts: sortById(sanitizeHosts(hosts)).map(({ lastConnectedAt: _lastConnectedAt, ...host }) => host),
      deletedHosts: normalizeDeletedHosts(settings.sync.deletedHosts),
      credentials: sortById(sanitizeCredentials(credentials)),
      sshKeys: sortById(sanitizeSshKeys(sshKeys)),
      settings: portableSettingsForHash(settings),
    })
  );
}

/**
 * Só o que um pull aplica do remoto: o bloco `sync` (destino, auto-sync, intervalo)
 * e `rdp.certificateMode` não são importados no merge, então mudá-los não pode
 * disparar push. Os tombstones entram à parte, já normalizados (sem expirados).
 */
function portableSettingsForHash(settings: AppSettings) {
  const { sync: _sync, rdp, ...rest } = buildPortableSettings(settings);
  const { certificateMode: _certificateMode, ...rdpForHash } = rdp;
  return { ...rest, rdp: rdpForHash };
}

// Só local (fora de AppSettings e do arquivo exportado). O destino é guardado como
// SHA-256 (sem URLs em claro): ao trocar provider/gistId/URL/bucket/endpoint o valor
// deixa de valer. Formato antigo (target em texto) é descartado.
const LAST_SEEN_REMOTE_KEY = "mpcm.sync.lastSeenRemote";
// Marca "backup restaurado, ainda sem push/pull manual": só muda o texto da pausa.
const RESTORED_FROM_BACKUP_KEY = "mpcm.sync.restoredFromBackup";

export interface LastSeenRemote {
  /** `syncedAt` exato do último arquivo remoto lido (pull) ou enviado (push) por este dispositivo. */
  syncedAt: string;
  /** `localSyncContentHash` do estado local logo após esse pull/push. */
  contentHash?: string;
}

export async function getLastSeenRemote(sync: AppSettings["sync"]): Promise<LastSeenRemote | undefined> {
  let stored: { target?: unknown; syncedAt?: unknown; contentHash?: unknown } | null;
  try {
    stored = JSON.parse(localStorage.getItem(LAST_SEEN_REMOTE_KEY) ?? "null");
  } catch {
    stored = null;
  }
  if (!stored || typeof stored.target !== "string" || !/^[0-9a-f]{64}$/.test(stored.target)) {
    // Só descarta o formato inválido: não é invalidação, não avança a geração.
    localStorage.removeItem(LAST_SEEN_REMOTE_KEY);
    return undefined;
  }
  if (stored.target !== (await sha256Hex(syncTargetKey(sync))) || typeof stored.syncedAt !== "string") {
    return undefined;
  }
  return {
    syncedAt: stored.syncedAt,
    ...(typeof stored.contentHash === "string" ? { contentHash: stored.contentHash } : {}),
  };
}

// Incrementa a cada clearLastSeenRemote (ex.: restore de backup): um sync que começou
// antes não pode gravar lastSeen nem apagar o marcador de restore ao terminar.
let lastSeenGeneration = 0;

/** Capture no início do sync e passe a `setLastSeenRemote`. */
export function lastSeenRemoteGeneration(): number {
  return lastSeenGeneration;
}

/** Sem efeito se `generation` for informada e `clearLastSeenRemote` rodou depois dela. */
export async function setLastSeenRemote(
  sync: AppSettings["sync"],
  syncedAt: string,
  contentHash?: string,
  generation?: number
): Promise<void> {
  const target = await sha256Hex(syncTargetKey(sync));
  if (generation !== undefined && generation !== lastSeenGeneration) return;
  localStorage.setItem(LAST_SEEN_REMOTE_KEY, JSON.stringify({ target, syncedAt, contentHash }));
  localStorage.removeItem(RESTORED_FROM_BACKUP_KEY);
}

/** Exige push/pull manual antes do próximo sync automático (ex.: após restaurar backup). */
export function clearLastSeenRemote(afterBackupRestore = false): void {
  lastSeenGeneration++;
  localStorage.removeItem(LAST_SEEN_REMOTE_KEY);
  if (afterBackupRestore) localStorage.setItem(RESTORED_FROM_BACKUP_KEY, "1");
}

/** true se um backup foi restaurado e ainda não houve push/pull manual depois. */
export function restoredFromBackupPending(): boolean {
  return localStorage.getItem(RESTORED_FROM_BACKUP_KEY) !== null;
}

/**
 * Igualdade estrita, sem comparar relógios de dispositivos diferentes: o remoto
 * só é "o mesmo" se for exatamente a versão que este dispositivo leu/enviou.
 */
export function remoteMatchesLastSeen(remote: SyncFile, lastSeenSyncedAt: string | undefined): boolean {
  return lastSeenSyncedAt !== undefined && remote.syncedAt === lastSeenSyncedAt;
}

// ─── Build payload ────────────────────────────────────────────────────────────

/**
 * Serializa o estado local em um JSON para upload.
 * - Segredos (passwords, chaves privadas, TOTP, tokens de sync) são SEMPRE
 *   removidos das entidades em texto claro via sanitize*.
 * - Se masterPassword + settings.security.syncCredentials estiverem ativos,
 *   os segredos vão cifrados em `encryptedSecrets` (Argon2id + AES-256-GCM).
 * - Metadados de hosts, credenciais e chaves sempre viajam em texto claro.
 */
export async function buildSyncPayload(
  hosts: HostEntry[],
  credentials: Credential[],
  sshKeys: SshKey[],
  settings: AppSettings,
  masterPassword: string | null
): Promise<string> {
  const cleanHosts = sanitizeHosts(hosts);
  const exportedCredentials = sanitizeCredentials(credentials);
  const exportedSshKeys = sanitizeSshKeys(sshKeys);
  const deletedHosts = normalizeDeletedHosts(settings.sync.deletedHosts);
  let encryptedSecrets: EncryptedCredentials | undefined;

  // Só cifra os segredos quando a flag syncCredentials está habilitada E uma
  // senha mestra foi fornecida. Verificar os dois garante que: (a) a função se
  // comporta corretamente independente do call site, e (b) nenhum segredo é
  // cifrado em push manual com syncCredentials=false.
  if (masterPassword && settings.security.syncCredentials) {
    const secretsPayload = buildTransferSecretsPayload(hosts, credentials, sshKeys, settings);
    if (secretsPayload) {
      const payloadJson = await invoke<string>("encrypt_credentials", {
        credentialsJson: JSON.stringify(secretsPayload),
        masterPassword,
      });
      encryptedSecrets = parseEncryptedCredentialsJson(payloadJson, "encryptedSecrets");
    }
  }

  const file: SyncFile = {
    app: "ssh-vault",
    version: 1,
    syncedAt: new Date().toISOString(),
    hosts: cleanHosts,
    ...(Object.keys(deletedHosts).length > 0 ? { deletedHosts } : {}),
    credentials: exportedCredentials,
    sshKeys: exportedSshKeys,
    settings: buildPortableSettings(settings),
    ...(encryptedSecrets ? { encryptedSecrets } : {}),
  };

  return JSON.stringify(file);
}

// ─── Parse + apply payload ────────────────────────────────────────────────────

export function parseSyncFile(json: string): SyncFile {
  const file = parsePortableStateFile(json);
  if (!file.syncedAt) {
    throw new Error("Payload inválido: campo 'syncedAt' é obrigatório");
  }
  return {
    app: file.app,
    version: file.version,
    syncedAt: file.syncedAt,
    hosts: file.hosts,
    credentials: file.credentials,
    sshKeys: file.sshKeys,
    settings: withoutAbsentSettings(file.settings, json),
    ...(file.deletedHosts ? { deletedHosts: file.deletedHosts } : {}),
    ...(file.encryptedSecrets ? { encryptedSecrets: file.encryptedSecrets } : {}),
  };
}

/**
 * O schema preenche padrões (`[]`, valores default) para blocos e subcampos ausentes,
 * o que zeraria grupos/snippets/túneis/workspaces e preferências locais num pull de
 * arquivo antigo. Remove do resultado validado o que não existe no JSON bruto (já
 * validado); presente, mesmo vazio (`[]`), é intenção explícita e substitui o local.
 */
function withoutAbsentSettings(settings: PortableSyncSettings, json: string): DeepPartial<PortableSyncSettings> {
  const raw = (JSON.parse(json) as { settings?: Record<string, unknown> }).settings ?? {};
  const result: DeepPartial<PortableSyncSettings> = withoutAbsentKeys(settings, raw);
  // Blocos presentes são objetos (o schema rejeita outro tipo): filtra os subcampos também.
  if (result.dashboard) result.dashboard = withoutAbsentKeys(settings.dashboard, raw.dashboard);
  if (result.terminal) result.terminal = withoutAbsentKeys(settings.terminal, raw.terminal);
  if (result.ssh) result.ssh = withoutAbsentKeys(settings.ssh, raw.ssh);
  if (result.security) result.security = withoutAbsentKeys(settings.security, raw.security);
  if (result.productivity) result.productivity = withoutAbsentKeys(settings.productivity, raw.productivity);
  if (result.rdp) {
    const rawRdp = raw.rdp as Record<string, unknown>;
    const { internalClientPerformance, ...rdp } = withoutAbsentKeys(settings.rdp, rawRdp);
    result.rdp = internalClientPerformance
      ? { ...rdp, internalClientPerformance: withoutAbsentKeys(internalClientPerformance, rawRdp.internalClientPerformance) }
      : rdp;
  }
  return result;
}

/** Cópia rasa de `validated` só com as chaves presentes em `raw`; a lista vem do validado. */
function withoutAbsentKeys<T extends object>(validated: T, raw: unknown): Partial<T> {
  const present = (raw ?? {}) as Record<string, unknown>;
  const result: Partial<T> = { ...validated };
  for (const key of Object.keys(result) as Array<keyof T & string>) {
    if (present[key] === undefined) delete result[key];
  }
  return result;
}

// Exclusão mútua entre push/pull manuais e o sync automático (mesma janela/módulo).
let syncInProgress = false;

/** false se já houver sync em andamento; se true, chame `endSync` num `finally`. */
export function tryBeginSync(): boolean {
  if (syncInProgress) return false;
  syncInProgress = true;
  return true;
}

export function endSync(): void {
  syncInProgress = false;
}

/** Um backup foi restaurado (`clearLastSeenRemote`) depois que o sync começou. */
export class SyncRestoredDuringOperationError extends Error {
  constructor() {
    super("SYNC_RESTORED_DURING_OPERATION");
    this.name = "SyncRestoredDuringOperationError";
  }
}

/** Lança `SyncRestoredDuringOperationError` se a geração mudou desde `generation`. */
export function assertLastSeenGeneration(generation: number): void {
  if (generation !== lastSeenGeneration) throw new SyncRestoredDuringOperationError();
}

export interface ApplySyncPayloadOptions {
  /** `lastSeenRemoteGeneration()` do início do sync: aborta antes do commit se mudou. */
  generation?: number;
  /**
   * Lê as settings como a store as guardou após o commit (normalizadas). Chamada de
   * forma síncrona logo após o commit; o `contentHash` usa esse valor.
   */
  committedSettings?: () => AppSettings;
}

/**
 * Aplica um pacote remoto às stores locais.
 * Modo "merge": adiciona/atualiza sem remover o que está local.
 * Modo "replace": substitui tudo.
 *
 * `readLocal` lê o estado local atual (ex.: `getState()` das stores). É chamado depois
 * da decifragem e sem `await` até o envio do commit: edições feitas durante o fetch e a
 * decifragem entram no merge em vez de serem apagadas pelo commit (DELETE + reinserção).
 *
 * Retorna um resumo das alterações, se o resultado diverge do remoto e o hash
 * do snapshot gravado.
 */
export async function applySyncPayload(
  file: SyncFile,
  masterPassword: string | null,
  mode: "merge" | "replace",
  readLocal: () => PortableStateSnapshot,
  commitState: (snapshot: PortableStateSnapshot) => Promise<unknown>,
  { generation, committedSettings }: ApplySyncPayloadOptions = {}
): Promise<SyncResult> {
  let secretsPayload: TransferSecretsPayload = {};
  if (file.encryptedSecrets && masterPassword) {
    const credJson = await invoke<string>("decrypt_credentials", {
      encryptedPayloadJson: JSON.stringify(file.encryptedSecrets),
      masterPassword,
    });
    secretsPayload = parseTransferSecretsPayload(credJson);
  }

  // Daqui até `commitState` não há `await`: o merge e a hidratação de segredos locais
  // (por id) usam exatamente o estado que o commit substituirá.
  const {
    hosts: currentHosts,
    credentials: currentCredentials,
    sshKeys: currentSshKeys,
    settings: currentSettings,
  } = readLocal();
  const remoteHosts = hydrateHosts(file.hosts ?? [], secretsPayload.hosts, currentHosts);
  const remoteCredentials = hydrateCredentials(file.credentials ?? [], secretsPayload.credentials, currentCredentials);
  const remoteSshKeys = hydrateSshKeys(file.sshKeys ?? [], secretsPayload.sshKeys, currentSshKeys);
  const remoteDeletedHosts = normalizeDeletedHosts(file.deletedHosts ?? file.settings?.sync?.deletedHosts);
  const mergedDeletedHosts = mergeDeletedHosts(currentSettings.sync.deletedHosts, remoteDeletedHosts);

  let finalHosts: HostEntry[];
  let finalCredentials: Credential[];
  let finalSshKeys: SshKey[];
  let hostsAdded = 0;
  let hostsUpdated = 0;
  let credentialsAdded = 0;
  let credentialsUpdated = 0;
  let sshKeysAdded = 0;
  let sshKeysUpdated = 0;

  if (mode === "replace") {
    finalHosts = remoteHosts;
    finalCredentials = remoteCredentials;
    finalSshKeys = remoteSshKeys;
    hostsAdded = remoteHosts.length;
    credentialsAdded = remoteCredentials.length;
    sshKeysAdded = remoteSshKeys.length;
  } else {
    const localHostsById = new Map(currentHosts.map((h) => [h.id, h]));
    for (const remoteHost of remoteHosts) {
      // Local mais recente vence; o tombstone dele é avaliado no laço abaixo.
      if (localIsNewer(localHostsById.get(remoteHost.id), remoteHost)) continue;
      const deletedAt = mergedDeletedHosts[remoteHost.id];
      if (shouldDeleteHost(remoteHost, deletedAt)) {
        localHostsById.delete(remoteHost.id);
        continue;
      }

      if (localHostsById.has(remoteHost.id)) {
        hostsUpdated++;
      } else {
        hostsAdded++;
      }
      localHostsById.set(remoteHost.id, remoteHost);
    }
    for (const [hostId, deletedAt] of Object.entries(mergedDeletedHosts)) {
      const host = localHostsById.get(hostId);
      if (shouldDeleteHost(host, deletedAt)) {
        localHostsById.delete(hostId);
      } else {
        delete mergedDeletedHosts[hostId];
      }
    }
    finalHosts = Array.from(localHostsById.values());

    const mergedCredentials = mergeById(currentCredentials, remoteCredentials);
    finalCredentials = mergedCredentials.items;
    credentialsAdded = mergedCredentials.added;
    credentialsUpdated = mergedCredentials.updated;

    const mergedSshKeys = mergeById(currentSshKeys, remoteSshKeys);
    finalSshKeys = mergedSshKeys.items;
    sshKeysAdded = mergedSshKeys.added;
    sshKeysUpdated = mergedSshKeys.updated;
  }

  const nextSettings = mergePortableSettings(currentSettings, file.settings, secretsPayload.settings);
  const snapshot: PortableStateSnapshot = {
    hosts: finalHosts,
    credentials: finalCredentials,
    sshKeys: finalSshKeys,
    settings: {
      ...nextSettings,
      sync: {
        ...nextSettings.sync,
        deletedHosts: mergedDeletedHosts,
        lastSyncAt: new Date().toISOString(),
      },
    },
  };
  if (generation !== undefined) assertLastSeenGeneration(generation);
  await commitState(snapshot);
  // Síncrono após o commit: o hash é o do estado normalizado que a store guardou.
  const settingsForHash = committedSettings?.() ?? snapshot.settings;

  return {
    divergesFromRemote: divergesFromRemote(snapshot, remoteHosts, remoteCredentials, remoteSshKeys, remoteDeletedHosts),
    contentHash: await localSyncContentHash(snapshot.hosts, snapshot.credentials, snapshot.sshKeys, settingsForHash),
    hostsAdded,
    hostsUpdated,
    credentialsAdded,
    credentialsUpdated,
    sshKeysAdded,
    sshKeysUpdated,
  };
}

/**
 * Os itens mesclados são o próprio objeto remoto (hidratado) ou o local: qualquer
 * item que não seja o remoto é só local ou local mais novo. Tombstone conta se o
 * remoto não o tem (ou tem outro instante). Tombstone remoto descartado no merge
 * (host mais novo que ele) não conta: o push o reincluiria via `withRemoteTombstones`
 * e cada pull voltaria a pedir push.
 */
export function divergesFromRemote(
  snapshot: PortableStateSnapshot,
  remoteHosts: HostEntry[],
  remoteCredentials: Credential[],
  remoteSshKeys: SshKey[],
  remoteDeletedHosts: Record<string, string>
): boolean {
  const keptLocal = <T extends { id: string }>(items: T[], remote: T[]) => {
    const remoteById = new Map(remote.map((item) => [item.id, item]));
    return items.some((item) => remoteById.get(item.id) !== item);
  };
  const deleted = snapshot.settings.sync.deletedHosts ?? {};
  return (
    keptLocal(snapshot.hosts, remoteHosts) ||
    keptLocal(snapshot.credentials, remoteCredentials) ||
    keptLocal(snapshot.sshKeys, remoteSshKeys) ||
    Object.entries(deleted).some(([id, at]) => timestamp(remoteDeletedHosts[id]) !== timestamp(at))
  );
}
