/** What every Acme service answers when asked how it is. */
export interface Status {
  service: string;
  status: string;
}

/** The part of `fetch` this needs, so it runs in Next.js and in a worker. */
export type Fetcher = (url: string) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

export function okStatus(service: string): Status {
  return { service, status: 'ok' };
}

/** Ask the API how it is, over HTTP. */
export async function fetchStatus(
  apiUrl: string,
  fetcher: Fetcher,
): Promise<Status> {
  const response = await fetcher(`${apiUrl}/api/status`);
  if (!response.ok) throw new Error(`The API answered ${response.status}.`);
  return (await response.json()) as Status;
}
