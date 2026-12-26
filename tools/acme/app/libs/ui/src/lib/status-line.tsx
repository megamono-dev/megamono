export interface StatusLineProps {
  service: string;
  status: string;
}

export function statusText({ service, status }: StatusLineProps): string {
  return `${service}: ${status}`;
}

/** One service and how it's doing. */
export function StatusLine(props: StatusLineProps) {
  return <p role="status">{statusText(props)}</p>;
}
