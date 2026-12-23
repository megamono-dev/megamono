import type { DocsLayout } from '../../lib/docs-layout';

export interface DocsRelayoutExecutorSchema {
  readonly to?: DocsLayout;
  readonly yes?: boolean;
  readonly recover?: boolean;
  readonly config?: string;
}
