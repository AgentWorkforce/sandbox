import type { FreestyleFirewall, FreestyleRuntimeOptions } from "../config.js";
import { FREESTYLE_PUBLIC_EGRESS } from "../config.js";

export type FreestyleVmState =
  | "building"
  | "starting"
  | "running"
  | "stopping"
  | "suspending"
  | "suspended"
  | "stopped"
  | "lost"
  | string;

export interface FreestyleVmListItem {
  id: string;
  name?: string | null;
  state: FreestyleVmState;
  deleted?: boolean | null;
  createdAt?: string | null;
  lastNetworkActivity?: string | null;
  sizing?: {
    vcpuCount?: number;
    memSizeMib?: number;
    rootfsSizeMb?: number;
  } | null;
}

export interface FreestyleVmLike {
  readonly vmId?: string;
  start(options?: { idleTimeoutSeconds?: number | null }): Promise<unknown>;
  stop(): Promise<unknown>;
  exec(options: string | {
    command: string;
    terminal?: string;
    timeoutMs?: number;
  }): Promise<{
    stdout?: string | null;
    stderr?: string | null;
    statusCode?: number | null;
  }>;
  fs: {
    readFile(path: string): Promise<Buffer>;
    writeFile(path: string, content: Buffer): Promise<void>;
    readTextFile(path: string): Promise<string>;
    writeTextFile(path: string, content: string): Promise<void>;
  };
}

export interface FreestyleClientLike {
  readonly vms: {
    create(options?: {
      snapshotId?: string | null;
      name?: string | null;
      idleTimeoutSeconds?: number | null;
      persistence?: FreestyleRuntimeOptions["persistence"];
      firewall?: FreestyleFirewall;
    }): Promise<{ vm: FreestyleVmLike; vmId: string; domains?: string[] }>;
    list(): Promise<{ vms: FreestyleVmListItem[] }>;
    ref(options: { vmId: string }): FreestyleVmLike;
    get?(options: { vmId: string }): Promise<{ vm: FreestyleVmLike }>;
    delete(options: { vmId: string }): Promise<unknown>;
  };
}

export type FreestyleClientFactory = (
  requestTimeoutMs: number,
) => Promise<FreestyleClientLike> | FreestyleClientLike;

/** The vendor SDK 0.2 surface this adapter uses (the `/v5` API). */
interface SdkVmData {
  id: string;
  state: string;
  slug?: string | null;
  displayName?: string | null;
  createdAt?: string | null;
  lastNetworkActivity?: string | null;
  resources?: { cpu?: number; memory?: number; storage?: number } | null;
}
interface SdkVm {
  readonly id: string;
  start(): Promise<unknown>;
  stop(): Promise<unknown>;
  update(options: { idleTimeoutSeconds?: number }): Promise<unknown>;
  exec(options: string | { command: string; timeoutMs?: number; linuxUser?: string }): Promise<{
    stdout?: string | null;
    stderr?: string | null;
    statusCode?: number | null;
  }>;
  fs: {
    readFile(path: string): Promise<Uint8Array>;
    writeFile(path: string, content: string | Uint8Array): Promise<void>;
    readTextFile(path: string): Promise<string>;
    writeTextFile(path: string, content: string): Promise<void>;
  };
}
interface SdkClient {
  vms: {
    create(options: Record<string, unknown>): Promise<{ vm: SdkVm; vmId: string }>;
    list(options?: { limit?: number; offset?: number }): Promise<{ vms: SdkVmData[]; totalCount?: number }>;
    ref(vmIdOrSlug: string): SdkVm;
    delete(vmIdOrSlug: string): Promise<void>;
  };
}

/** `/v5` names a paused VM what the runtime calls suspended. */
function vmState(state: string): FreestyleVmState {
  switch (state) {
    case "pausing":
      return "suspending";
    case "paused":
      return "suspended";
    default:
      return state;
  }
}

function listItem(vm: SdkVmData): FreestyleVmListItem {
  return {
    id: vm.id,
    name: vm.displayName ?? vm.slug ?? null,
    state: vmState(vm.state),
    deleted: false,
    createdAt: vm.createdAt ?? null,
    lastNetworkActivity: vm.lastNetworkActivity ?? null,
    sizing: vm.resources
      ? { vcpuCount: vm.resources.cpu, memSizeMib: vm.resources.memory, rootfsSizeMb: vm.resources.storage }
      : null,
  };
}

function wrapVm(vm: SdkVm): FreestyleVmLike {
  return {
    vmId: vm.id,
    async start(options) {
      // `/v5` start takes no options; the idle timeout is a VM setting.
      // `null` (never idle) cannot be set by update, so it stays as created.
      const idle = options?.idleTimeoutSeconds;
      if (typeof idle === "number") await vm.update({ idleTimeoutSeconds: idle });
      return vm.start();
    },
    stop: () => vm.stop(),
    // `/v1` ran commands as root; `/v5` runs them as the image's default
    // user unless told otherwise. Keep root, which callers' setup relies on.
    exec: (options) => vm.exec(
      typeof options === "string"
        ? { command: options, linuxUser: EXEC_USER }
        : {
          command: options.command,
          linuxUser: EXEC_USER,
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        },
    ),
    fs: {
      readFile: async (path) => Buffer.from(await vm.fs.readFile(path)),
      writeFile: (path, content) => vm.fs.writeFile(path, content),
      readTextFile: (path) => vm.fs.readTextFile(path),
      writeTextFile: (path, content) => vm.fs.writeTextFile(path, content),
    },
  };
}

const LIST_PAGE = 100;
const EXEC_USER = "root";

/** Present the vendor SDK 0.2 (`/v5`) through the adapter's stable client shape. */
export function adaptFreestyleSdk(sdk: SdkClient): FreestyleClientLike {
  return {
    vms: {
      async create(options = {}) {
        // `/v5` has no persistence tiers: a VM lasts until it is deleted, so
        // `persistence` is validated by the runtime but not forwarded.
        const { vm, vmId } = await sdk.vms.create({
          firewall: options.firewall ?? FREESTYLE_PUBLIC_EGRESS,
          ...(options.name ? { displayName: options.name } : {}),
          ...(options.snapshotId ? { snapshotId: options.snapshotId } : {}),
          ...(options.idleTimeoutSeconds !== undefined ? { idleTimeoutSeconds: options.idleTimeoutSeconds } : {}),
        });
        return { vm: wrapVm(vm), vmId };
      },
      async list() {
        const vms: FreestyleVmListItem[] = [];
        for (let offset = 0; ; offset += LIST_PAGE) {
          const page = await sdk.vms.list({ limit: LIST_PAGE, offset });
          const items = Array.isArray(page?.vms) ? page.vms : [];
          vms.push(...items.map(listItem));
          const total = typeof page?.totalCount === "number" ? page.totalCount : vms.length;
          if (items.length < LIST_PAGE || vms.length >= total) break;
        }
        return { vms };
      },
      ref: ({ vmId }) => wrapVm(sdk.vms.ref(vmId)),
      delete: ({ vmId }) => sdk.vms.delete(vmId),
    },
  };
}

/** The only module that imports the vendor SDK. */
export async function createOfficialFreestyleClient(
  options: Pick<FreestyleRuntimeOptions, "apiKey" | "baseUrl">,
  requestTimeoutMs: number,
): Promise<FreestyleClientLike> {
  const { Freestyle } = await import("freestyle");
  // Keep one absolute signal for the lifetime of this short-lived client. The
  // official SDK retries some failures internally; creating a fresh timeout in
  // every retry would silently reset the caller's deadline.
  const deadlineSignal = AbortSignal.timeout(requestTimeoutMs);
  return adaptFreestyleSdk(new Freestyle({
    apiKey: options.apiKey,
    ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
    fetch: (url, init) => globalThis.fetch(url, {
      ...init,
      signal: init?.signal
        ? AbortSignal.any([init.signal, deadlineSignal])
        : deadlineSignal,
    }),
  }) as unknown as SdkClient);
}
