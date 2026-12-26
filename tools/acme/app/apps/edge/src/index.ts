import { okStatus } from '@acme/api-client';

export default {
  async fetch(): Promise<Response> {
    return Response.json(okStatus('edge'));
  },
};
