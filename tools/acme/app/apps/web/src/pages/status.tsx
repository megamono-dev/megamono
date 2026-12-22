import { fetchStatus, type Status } from '@acme/api-client';
import { StatusLine } from '@acme/ui';

const apiUrl = process.env.ACME_API_URL ?? 'http://localhost:{{apiPort}}';

/** Ask the API on every visit, from the server. */
export async function getServerSideProps(): Promise<{ props: Status }> {
  try {
    return { props: await fetchStatus(apiUrl, fetch) };
  } catch {
    return { props: { service: 'api', status: 'not running' } };
  }
}

export default function StatusPage(status: Status) {
  return <StatusLine {...status} />;
}
