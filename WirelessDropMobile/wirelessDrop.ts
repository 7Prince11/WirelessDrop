import { NativeModules } from 'react-native';

export const DEFAULT_PORT = 8765;
// Development identifier, shared with windows/discovery.py.
export const PROTOTYPE_SERVICE_TYPE = '_wirelessdrop._tcp.';

export type NearbyPc = { name: string; addresses: string[]; port: number };
export type Pc = { name: string; address: string; url: string };
export type SelectedFile = { uri: string; name: string; size: number | null };
export type Transfer = {
  id: string;
  status:
    | 'pending'
    | 'accepted'
    | 'receiving'
    | 'complete'
    | 'declined'
    | 'cancelled'
    | 'expired'
    | 'failed';
  savedName: string | null;
  message: string | null;
};

type AndroidAdapter = {
  scanDevices(type: string): Promise<NearbyPc[]>;
  pickFile(): Promise<SelectedFile | null>;
  sendFile(url: string, id: string, uri: string, size: number): Promise<string>;
};

export const android: AndroidAdapter | undefined =
  NativeModules.WirelessDropAndroid;

async function json<T>(url: string, options?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    let response: Response;
    try {
      response = await fetch(url, { ...options, signal: controller.signal });
    } catch {
      throw new Error(
        'Couldn’t reach the PC. Check that both devices are on the same Wi-Fi.',
      );
    }
    const body = await response.json().catch(() => null);
    if (!response.ok || !body) {
      throw new Error(
        body?.message ?? 'The PC didn’t return a WirelessDrop response.',
      );
    }
    return body as T;
  } finally {
    clearTimeout(timeout);
  }
}

export async function connectTo(pc: NearbyPc): Promise<Pc> {
  try {
    return await Promise.any(
      pc.addresses.map(async ip => {
        const address = `${ip}:${pc.port}`;
        const url = `http://${address}`;
        const status = await json<{
          app: string;
          protocol: number;
          device: string;
        }>(`${url}/`);
        if (status.app !== 'WirelessDrop' || status.protocol !== 1) {
          throw new Error(
            'This address is not running the current WirelessDrop receiver.',
          );
        }
        return { name: status.device, address, url };
      }),
    );
  } catch (error) {
    if (error instanceof AggregateError && error.errors[0] instanceof Error) {
      throw error.errors[0];
    }
    throw new Error('Couldn’t connect to this PC.');
  }
}

export function manualPc(value: string): NearbyPc {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?$/.exec(value.trim());
  const port = match?.[2] ? Number(match[2]) : DEFAULT_PORT;
  if (
    !match ||
    match[1].split('.').some(part => Number(part) > 255) ||
    port < 1 ||
    port > 65535
  ) {
    throw new Error('Enter the PC address shown in the Windows app.');
  }
  return {
    name: 'Windows PC',
    addresses: [match[1].split('.').map(Number).join('.')],
    port,
  };
}

export function createTransfer(pc: Pc, file: SelectedFile, sender: string) {
  return json<Transfer>(`${pc.url}/transfers`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: file.name, size: file.size, sender }),
  });
}

export function readTransfer(
  pc: Pc,
  id: string,
  method: 'GET' | 'DELETE' = 'GET',
) {
  return json<Transfer>(`${pc.url}/transfers/${id}`, { method });
}

export async function uploadTransfer(
  adapter: AndroidAdapter,
  pc: Pc,
  id: string,
  file: SelectedFile,
) {
  const result = await adapter.sendFile(
    `${pc.url}/transfers/${id}`,
    id,
    file.uri,
    file.size ?? -1,
  );
  return JSON.parse(result) as Transfer;
}

export function formatSize(size: number) {
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(1)} GB`;
  if (size >= 1024 ** 2) return `${(size / 1024 ** 2).toFixed(1)} MB`;
  if (size >= 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${size} B`;
}
